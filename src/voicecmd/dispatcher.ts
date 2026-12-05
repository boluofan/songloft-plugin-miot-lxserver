import type { ConversationMessage } from '../types';
import type { ConfigManager } from '../config/manager';
import type { MusicCommandService } from '../music/service';
import type { AIChatService } from '../chat/service';
import type { PlaybackCoordinator } from '../playback/coordinator';
import { DEFAULT_CHAT_CONFIG, chatScope } from '../chat/types';
import {
  conversationQuery,
  hasExplicitMusicRequest,
  traceConversation,
} from '../conversation/query';
/** 监听只提交任务；每设备最新消息使旧分析失效。 */
export class VoiceDispatcher {
  private versions = new Map<string, number>();
  private seen = new Map<string, number>();
  private closed = false;
  constructor(private config: ConfigManager, private music: MusicCommandService, private chat: AIChatService, private playback: PlaybackCoordinator) {
    playback.setOnDeviceControl?.((account, device) => this.invalidateDevice(account, device));
  }
  invalidateDevice(account: string, device: string): void {
    for (const [scope, version] of this.versions) {
      const [a, d] = JSON.parse(scope);
      if (this.playback.sameScope?.(a, d, account, device) || a === account && d === device)
        this.versions.set(scope, version + 1);
    }
    this.music.cancelPendingResume(account, device);
  }
  submit(message: ConversationMessage): void {
    if (this.closed)
      return;
    const text = conversationQuery(message);
    if (!text)
      return;
    const scope = chatScope(message.account_id, message.device_id);
    const id = `${scope}:${message.message.request_id || `${message.message.timestamp_ms}:${text}`}`;
    if (this.seen.has(id))
      return;
    this.seen.set(id, Date.now());
    if (this.seen.size > 1000)
      this.seen.delete(this.seen.keys().next().value!);
    this.invalidateDevice(message.account_id, message.device_id);
    const version = (this.versions.get(scope) || 0) + 1;
    this.versions.set(scope, version);
    this.music.cancelPendingResume(message.account_id, message.device_id);
    const current = () => !this.closed && this.versions.get(scope) === version;
    // 物理静音抢占：拿到点歌请求的最早时刻就同步启动静音，与后续规则匹配/AI 分析并行；
    // 早一秒静音就少一秒官方回答。用 Promise 传代号给 dispatch，在所有退出路径兜底恢复。
    const mute = hasExplicitMusicRequest(text)
      ? this.startTakeoverMute(message.account_id, message.device_id, current)
      : Promise.resolve(0);
    void this.dispatch(message, text, current, mute).catch(error => songloft.log.warn(`[VoiceDispatcher] failed=${String(error)}`));
  }

  /** 启动物理静音抢占；开关关闭、无方法、失败时返回 0。 */
  private async startTakeoverMute(account: string, device: string, current: () => boolean): Promise<number> {
    try {
      const config = await this.config.getConfig();
      if (config.interrupt_mute_enabled === false || !this.music.muteForTakeover)
        return 0;
      const generation = await this.music.muteForTakeover(account, device, current);
      return generation;
    } catch (error) {
      songloft.log.warn(`[VoiceDispatcher] takeover_mute_failed=${String(error)}`);
      return 0;
    }
  }

  private async dispatch(message: ConversationMessage, text: string, current: () => boolean, mute: Promise<number>): Promise<void> {
    const account = message.account_id, device = message.device_id;
    try {
      await this.dispatchInner(message, text, current);
    } finally {
      // 所有退出路径兜底恢复音量：搜歌失败/未命中/聊天兜底/异常都不能留下永久静音。
      // 推歌成功时 preparePlayURL 已在真歌入队前恢复，这里幂等空操作。
      const generation = await (mute ?? Promise.resolve(0)).catch(() => 0);
      if (generation)
        await Promise.resolve(this.music.unmuteForTakeover?.(account, device, generation)).catch(error =>
          songloft.log.warn(`[VoiceDispatcher] takeover_unmute_failed=${String(error)}`));
    }
  }

  private async dispatchInner(message: ConversationMessage, text: string, current: () => boolean): Promise<void> {
    const account = message.account_id, device = message.device_id;
    const config = await this.config.getChatConfig().catch(error => {
      songloft.log.warn(`[VoiceDispatcher] chat_config_failed=${String(error)}`);
      return DEFAULT_CHAT_CONFIG;
    });
    if (!current())
      return;
    const active = this.chat.status(account, device);
    if (config.enabled && /^(停止回答|退出对话|结束对话)[。！!\s]*$/.test(text)) {
      await this.chat.cancel(account, device, true, true);
      return;
    }
    if (config.enabled && /^(停止|停止播放|暂停播放|暂停音乐|暂停|停一下|pause|stop)[。！!\s]*$/.test(text) && ['queued', 'preparing', 'generating', 'speaking', 'resuming'].includes(active.phase)) {
      await this.chat.cancel(account, device, true, false);
      if (current())
        await this.music.handleMessage(message, { deferResume: true, current });
      return;
    }
    if (!current())
      return;
    // 延时/条件控制与歌手多义表达先交给 AI，避免入口处被泛化控制词短路成立即执行。
    // 一次消息只匹配一次规则：结果透传给三个判定与 handleMessage，避免各判一遍。
    // 可选链兜底测试里的简化 music mock（无 matchRuleCommand 时结果为 undefined，下游自行匹配）。
    const ruleResult = await this.music.matchRuleCommand?.(text);
    if (!await this.music.shouldPreferAI?.(text, ruleResult)) {
      const fixed = await this.music.fixedControlType?.(text, config.enabled && ['queued', 'preparing', 'generating', 'speaking', 'resuming'].includes(active.phase), ruleResult);
      if (fixed || await this.music.hasFixedControl(text, ruleResult)) {
        traceConversation(message, `固定控制：${fixed || '规则匹配'}`);
        if (!current())
          return;
        await this.chat.cancel(account, device, true, false);
        await this.music.handleMessage(message, { deferResume: true, current, ruleResult });
        return;
      }
    }
    const trigger = config.trigger_words
      .filter((word) => text.startsWith(word))
      .sort((a, b) => b.length - a.length)[0];
    const musicRequest = hasExplicitMusicRequest(text);
    if (trigger && musicRequest)
      traceConversation(
        message,
        `明确点歌请求优先，跳过聊天前缀「${trigger}」`,
      );
    if (config.enabled && trigger && !musicRequest) {
      traceConversation(message, `聊天触发词：${trigger}`);
      if (!current()) return;
      const question = text
        .slice(trigger.length)
        .replace(/^[，,：:\s]+/, '')
        .trim();
      if (question)
        await this.chat.submit(account, device, question, true, current);
      return;
    }
    if (!current())
      return;
    // 新语音先停止旧回答，保留 followup 快照用于分流。
    const release = this.chat.interruptForRouting
      ? await this.chat.interruptForRouting(account, device)
      : await this.chat.cancel(account, device, false, false);
    try {
      if (!current())
        return;
      const canChatFallback = () => config.enabled && (config.fallback_enabled || config.followup_enabled && config.followup_seconds > 0 && active.followup_until > Date.now());
      const handled = await this.music.handleMessage(message, { deferResume: true, current, suppressAnalysisFailureHint: canChatFallback, ruleResult });
      if (!current() || handled)
        return;
      if (canChatFallback()) {
        traceConversation(message, '音乐未匹配，转入聊天（兜底或追问）');
        await this.chat.submit(account, device, text, true, current);
        return;
      }
      traceConversation(message, '未匹配，交还音箱原生处理');
      this.music.resumeUnmatched(account, device);
    }
    finally {
      if (release)
        await release();
    }
  }
  invalidate(): void { this.versions.clear(); this.playback.invalidate(); }
  close(): void { this.closed = true; this.invalidate(); }
}
