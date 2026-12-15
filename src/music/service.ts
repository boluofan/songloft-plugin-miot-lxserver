import { guardedDevices, guardedPlayers } from './guards';
import { VoiceResumeCoordinator } from '../playback/voice_resume';
import { SleepTimerService } from '../playback/sleep_timer';
// MIoT 智能音箱插件 - 语音口令引擎
// 翻译自 Go 源码: plugins/songloft-plugin-xiaomi/voicecmd/engine.go
// 匹配用户语音指令并执行对应动作（播放歌单/歌曲、切歌、停止、播放模式）

/// <reference types="@songloft/plugin-sdk" />

import { ConfigManager } from '../config/manager';
import { AccountManager } from '../account/manager';
import { MinaService } from '../service/service';
import { PlaylistManagerMap, resolvePlaylistResumeStart } from '../player/manager';
import { normalizeSongMatchThreshold, songMatchScore, artistTitleQueries } from '../indexing/song_match';
import { IndexingManager } from '../indexing/manager';
import { GroupCoordinator } from '../group/coordinator';
import { URLBuilder } from '../player/url_builder';
import { AIAnalyzer } from '../voicecmd/ai_analyzer';
import { hasNonMusicTimerSuffix, hasTimerDelay, shouldIgnoreTimerRequest } from '../voicecmd/timer_intent';
import { OnlineSearcher } from '../voicecmd/online_searcher';
import { LxQueueSearcher } from '../voicecmd/lx_queue_searcher';
import { updateDeviceStatusCache } from '../handlers/playlist';
import { callHostAPI, getHostAPIBaseUrl } from '../utils/http';
import { findFavoritesPlaylist } from '../utils/favorites';
import { MemoryService } from '../memory';
import { parseTimeDuration, parseSongsCount, parseSongIndex, detectSleepTimerMode, formatRemaining } from '../sleep_timer';
import type { PlaylistManager } from '../player/manager';
import type { SongLocation, ArtistSongLocation } from '../indexing/manager';
import type { MemoryRecord } from '../memory';
import type { OnlineSearchResult } from '../voicecmd/online_searcher';
import type { OnlineArtistQueue } from '../voicecmd/lx_queue_searcher';
import type { ConversationMessage, VoiceCommand, PlayMode, AIConfig, AIAnalysisResult, SearchPriority } from '../types';
import { getDefaultVoiceCommands, normalizeChartSpeechName, parseSpeechSource, isIntercomCommandType } from '../voicecmd/defaults';
import { conversationQuery, traceConversation } from '../conversation/query';
export { getDefaultVoiceCommands } from '../voicecmd/defaults';

// ===== 类型定义 =====

/** 口令匹配结果 */
interface MatchResult {
  command: VoiceCommand;
  keyword: string;
  argument: string;
}

interface MessageOptions {
  deferResume?: boolean;
  current?: () => boolean;
  /** 聊天会接手未匹配消息时，由聊天链路反馈失败。 */
  suppressAnalysisFailureHint?: () => boolean;
  /** 入口已算好的规则匹配结果，供下游复用，避免一条消息重复跑 matchCommand。
   *  undefined 表示入口未预算（如测试 mock、直接调用），下游自行匹配。 */
  ruleResult?: MatchResult | null;
}

interface CommandContext {
  current?: () => boolean;
  nativeReply?: string;
}

/**
 * 独立歌曲候选：不在任何歌单里的歌，由 findStandaloneSongByName 经 songs.getById 拿到完整字段。
 * type 决定电台转码是否生效、duration 决定能否注册自动切歌定时器，两者都不能丢
 * （songloft-org/songloft-plugin-miot#62）。
 */
interface StandaloneSongCandidate {
  id: number;
  url: string;
  title: string;
  artist: string;
  album?: string;
  type?: string;
  duration?: number;
}

interface PlayedSong {
  songName: string;
  artist: string;
  songId?: number;
  playlistId?: number;
  playlistName?: string;
  songIndex?: number;
}

type SongSearchCandidate = { matchScore?: number; searchTerm?: string } & (
  | { source: 'local_index'; loc: SongLocation }
  | { source: 'remote_song'; song: StandaloneSongCandidate }
  | { source: 'external_search'; song: OnlineSearchResult });

/**
 * 并行搜歌竞速里的一个待 settle 任务。
 * slot 是任务在原数组里的下标：settle 后按 slot 精确剔除，保证同一个候选不会被试第二次。
 */
type PendingCandidateTask = {
  slot: number;
  promise: Promise<{ slot: number; candidate: SongSearchCandidate | null }>;
};

/**
 * 竞速一轮的产出：胜出候选 + **尚未 settle 的其余任务**。
 * rest 交回调用方，是为了让 parallel 模式在「胜出候选播不出来」时接着试别的源
 * （见 executePlaySongParallel 的注释）。
 */
type SongCandidateRaceResult = {
  candidate: SongSearchCandidate;
  rest: PendingCandidateTask[];
};

/** 口令测试结果（供设置页「口令测试」展示） */
export interface CommandTestResult {
  /** 是否匹配到口令 */
  matched: boolean;
  /** 匹配来源：ai 分析 / 规则匹配 / 未匹配 */
  source: 'ai' | 'rule' | 'none';
  /** AI 分析结果（AI 启用时带回，无论是否采用） */
  ai?: { action: string; confidence: string; params: any } | null;
  /** 命令类型（play_song/play_playlist/...） */
  commandType?: string;
  /** 命中的关键词（规则匹配时） */
  keyword?: string;
  /** 口令后提取出的搜索参数 */
  argument?: string;
  /** 搜索预览：将命中的歌曲/歌单 */
  search?: { kind: 'song' | 'playlist'; found: boolean; detail: string } | null;
  /** 是否已实际执行（投放到设备） */
  executed: boolean;
  /** 附加说明 */
  note?: string;
}

/** 口令类型优先级（数字越小优先级越高） */
const COMMAND_PRIORITY: Record<string, number> = {
  'play_artist': 1,
  'play_chart': 1,
  'play_album': 1,
  'play_song': 1,
  'play_playlist': 2,
  'play_index': 2,
  'set_play_mode': 3,
  'favorite': 5,
  'next': 6,
  'previous': 7,
  'sleep_timer': 7,
  'cancel_sleep_timer': 7,
  'query_sleep_timer': 7,
  'resume': 8,
  'stop': 8,
};

/** 跳字模糊匹配：关键词中间最多允许插入的字符数 */
const FUZZY_MAX_GAP = 4;

/** 跳字模糊匹配：关键词最小 rune 长度（2 字以内控制词如"停止/切歌"不参与，避免误触发） */
const FUZZY_MIN_KEYWORD_LEN = 3;

/**
 * 榜单口令的「榜」字校验：平台全称关键词（如「播放QQ音乐」）不能把
 * 「播放QQ音乐的歌」这类泛请求吃掉，必须有明确榜名才走 play_chart。
 */
function chartMatchHasBoardName(keyword: string, argument: string): boolean {
  return /榜/u.test(keyword) || /榜/u.test(argument);
}

/** 语音请求到达时给后台索引刷新的短等待窗口。 */
const INDEX_READY_WAIT_MS = 5000;

/** 本地独立歌曲 URL 健康检查超时（ms），利用 TTS 播报窗口期异步验证，不增加用户感知延迟。 */
const URL_HEALTH_CHECK_TIMEOUT_MS = 3000;

/** AI 口令解析连续失败上限；达到后短时降级到纯本地口令，避免每条指令都先等一次超时。 */
const AI_FAILURE_LIMIT = 3;
const AI_COOLDOWN_MS = 60_000;

// resume 必须进入真实语音消息的固定控制匹配，否则停止后的「继续播放」无法恢复自动切歌（songloft-org/songloft#490）。
const FIXED_CONTROL_COMMAND_TYPES = new Set(['set_play_mode', 'favorite', 'next', 'previous', 'resume', 'stop', 'sleep_timer', 'cancel_sleep_timer', 'query_sleep_timer', 'play_index']);
// 白名单：语义唯一、要求即时响应的短指令，其余口令一律先走 AI 解析。
const LOCAL_FIRST_COMMAND_TYPES = new Set(['next', 'previous', 'stop', 'resume', 'cancel_sleep_timer', 'query_sleep_timer']);
const normalizeCommandText = (text: string): string => text.trim().replace(/^[，,。！!？?\s]+|[，,。！!？?\s]+$/g, '');
const SEARCH_COMMAND_TYPES = new Set(['play_song', 'play_playlist', 'play_artist', 'play_chart', 'play_album']);
const BUILTIN_STOP_KEYWORDS = ['暂停播放', '停止播放', '暂停音乐', '停一下', 'pause', 'stop', '暂停'];

/**
 * 歌单意图线索词：出现这些词才认为用户明确在说「歌单」。
 * 用于语音意图仲裁的两条规则（见 arbitratePlaylistIntent）：
 * - 有线索时，允许把 AI 判成点歌的口令改判成歌单（救「放一下我的收藏」这类没关键词的口语）；
 * - 无线索时，AI 给出的 play_playlist 必须过「与歌手/歌名同名」检查才能生效。
 * 「我的」不算线索：「播放我的邓紫棋」依然是歌手意图。
 */
const PLAYLIST_CUE_PATTERN = /(歌单|列表|清单|收藏|喜欢的音乐|喜欢的歌|爱听的)/;

/** 口令里是否明确提到歌单。语音意图仲裁的入口判定，独立导出便于测试。 */
export function hasPlaylistCue(text: string): boolean {
  return PLAYLIST_CUE_PATTERN.test(text ?? '');
}


/** 只为有明确音乐请求线索的分析失败播报提示；未识别的普通请求仍交给小爱。 */
function hasMusicRequestCue(query: string): boolean {
  return /播放|点播|(?:听|播|放|来)[^，。！？!?]*(?:音乐|歌曲|歌单|专辑)|(?:来|放|播|听)(?:一|两|几|[0-9]+)首/.test(query);
}

/**
 * 有界跳字子序列匹配：在 query 的 rune 数组中按序查找关键词，允许中间插入有限字符。
 *
 * 对每个 `=== kwRunes[0]` 的位置作锚点各自贪心向后匹配（避免"最左锚点"漏掉更紧凑的匹配），
 * 命中后 inserted = (lastIdx - firstIdx + 1) - kwLen，仅当 inserted <= maxGap 视为候选，
 * 取 inserted 最小者返回。用于口令精确匹配零命中时的兜底（如"我想听" ⊇ "我今天想听"）。
 *
 * @returns 最佳候选的 { lastIdx, inserted }，无候选返回 null
 */
function fuzzySubseqMatch(qRunes: string[], kwRunes: string[], maxGap: number): { lastIdx: number; inserted: number } | null {
  const kwLen = kwRunes.length;
  if (kwLen < FUZZY_MIN_KEYWORD_LEN) return null;
  if (qRunes.length < kwLen) return null;

  let best: { lastIdx: number; inserted: number } | null = null;

  for (let start = 0; start <= qRunes.length - kwLen; start++) {
    if (qRunes[start] !== kwRunes[0]) continue;

    // 从 start 起贪心按序匹配关键词其余字符
    let ki = 1;
    let qi = start + 1;
    while (qi < qRunes.length && ki < kwLen) {
      if (qRunes[qi] === kwRunes[ki]) ki++;
      qi++;
    }
    if (ki < kwLen) continue; // 关键词未完整命中

    const lastIdx = qi - 1;
    const inserted = (lastIdx - start + 1) - kwLen;
    if (inserted > maxGap) continue;

    if (best === null || inserted < best.inserted) {
      best = { lastIdx, inserted };
    }
  }

  return best;
}

// ===== 默认口令配置 =====

/**
 * 获取默认语音口令配置（12 条）
 * 翻译自 Go 源码: plugins/songloft-plugin-xiaomi/config/manager.go GetDefaultVoiceCommands()
 */
// ===== MusicCommandService =====

/**
 * MusicCommandService - 语音口令引擎
 * 接收对话消息，匹配已配置的口令关键词，执行对应动作
 */
export class MusicCommandService {
  private configManager: ConfigManager;
  private accountManager: AccountManager;
  private minaService: MinaService;
  private playlistManagerMap: PlaylistManagerMap;
  private indexingManager: IndexingManager;
  private aiAnalyzer: AIAnalyzer;
  private onlineSearcher: OnlineSearcher;
  /** lxserver 队列搜索（歌手/榜单/专辑整队），与单曲搜索物理分离 */
  private queueSearcher: LxQueueSearcher;
  private memoryService: MemoryService;
  private groupCoordinator?: GroupCoordinator;
  private memoryInitialized: boolean = false;
  private enabled: boolean = false;
  private sleepTimerService?: SleepTimerService;
  // 用对象承载，带 current 的请求 Object.create(this) 派生时会共享同一引用，熔断跨请求生效。
  private aiHealth = { failures: 0, cooldownUntil: 0 };

  constructor(
    configManager: ConfigManager,
    accountManager: AccountManager,
    minaService: MinaService,
    playlistManagerMap: PlaylistManagerMap,
    indexingManager: IndexingManager,
    aiAnalyzer?: AIAnalyzer,
    memoryService?: MemoryService,
    groupCoordinator?: GroupCoordinator,
  ) {
    this.configManager = configManager;
    this.accountManager = accountManager;
    this.minaService = minaService;
    this.playlistManagerMap = playlistManagerMap;
    this.indexingManager = indexingManager;
    this.aiAnalyzer = aiAnalyzer || new AIAnalyzer(() => configManager.getVoiceCommands());
    this.groupCoordinator = groupCoordinator;
    this.onlineSearcher = new OnlineSearcher(configManager, groupCoordinator);
    this.queueSearcher = new LxQueueSearcher(configManager);
    this.memoryService = memoryService || new MemoryService();
  }

  // ===== 公开方法 =====

  /**
   * 物理静音抢占：收到明确点歌请求时立即把音箱音量压到 0（由 dispatcher 最早调用）。
   * 返回会话代号；0 表示未静音。必须在推歌前或失败时用 unmuteForTakeover 恢复。
   * 可选链兜底测试里的简化 mock。
   */
  muteForTakeover(accountId: string, deviceId: string, current?: () => boolean): Promise<number> {
    return this.minaService.muteForTakeover(accountId, deviceId, current);
  }

  /** 恢复物理静音抢占的音量；由 dispatcher 在所有退出路径兜底调用。 */
  unmuteForTakeover(accountId: string, deviceId: string, generation: number): Promise<boolean> {
    return this.minaService.unmuteForTakeover(accountId, deviceId, generation);
  }

  /** 启用/禁用语音口令引擎 */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.cancelPendingResume();
    songloft.log.info(`[MusicCommandService] ${enabled ? 'Enabled' : 'Disabled'}`);
  }

  /** 是否已启用 */
  isEnabled(): boolean {
    return this.enabled;
  }

  private getSleepTimers(): SleepTimerService { return this.sleepTimerService ||= new SleepTimerService(this.playlistManagerMap, this.minaService); }
  getSleepTimerState(accountId: string, deviceId: string): { active: boolean; mode: string; remaining: number; total: number } { return this.getSleepTimers().get(accountId, deviceId); }
  cancelSleepTimer(accountId: string, deviceId: string): boolean { return this.getSleepTimers().cancel(accountId, deviceId); }
  setSleepTimer(accountId: string, deviceId: string, mode: 'time' | 'songs', value: number): ReturnType<SleepTimerService['get']> { return this.getSleepTimers().set(accountId, deviceId, mode, value); }
  close(): void { this.cancelPendingResume(); this.sleepTimerService?.close(); }

  /**
   * 处理新对话消息（由 ConversationMonitor 回调触发）
   * @param msg - 对话消息
   */
  private traceSearch?: (detail: string) => void;

  async handleMessage(msg: ConversationMessage, options: MessageOptions = {}): Promise<boolean> {
    if (options.current) {
      this.getVoiceResume(); this.getSleepTimers();
      const request: MusicCommandService = Object.create(this);
      request.traceSearch = detail => { if (options.current?.() !== false) traceConversation(msg, detail); };
      request.playlistManagerMap = guardedPlayers(this.playlistManagerMap, options.current);
      request.minaService = guardedDevices(this.minaService, options.current);
      if (this.groupCoordinator) request.groupCoordinator = new GroupCoordinator(request.playlistManagerMap, request.minaService, this.configManager);
      request.onlineSearcher = new OnlineSearcher(this.configManager, request.groupCoordinator);
      return request.processMessage(msg, options);
    }
    return this.processMessage(msg, options);
  }

  private async processMessage(msg: ConversationMessage, options: MessageOptions): Promise<boolean> {
    // 从 AskMessage 中提取 query
    const query = this.extractQuery(msg);
    if (!query || query.trim() === '') {
      return false;
    }

    // 整点续播独立于语音口令开关；新对话仍须立即作废旧任务。
    this.playlistManagerMap.cancelHourlyResumes(msg.device_id);
    if (!this.enabled || options.current?.() === false) return false;

    // 不能等账号查询、规则匹配或 AI 请求结束后才取消语音恢复。
    this.cancelPendingResume(msg.account_id, msg.device_id);

    // 找到设备对应的 accountId
    const accountId = msg.account_id || await this.findAccountForDevice(msg.device_id);
    if (!accountId) {
      songloft.log.warn(`[MusicCommandService] No account found for device: ${msg.device_id}`);
      return false;
    }

    // 控制与搜索命令共同匹配，避免控制词截走歌名/歌单名；胜出的控制仍先于 memory 和 AI 执行。
    // 入口 dispatcher 已经匹配过一次并透传结果时直接复用（undefined 表示未预算，自行匹配）。
    const ruleResult = options.ruleResult !== undefined ? options.ruleResult : await this.matchRuleCommand(query);
    if (ruleResult) {
      songloft.log.info(`[MusicCommandService] [Rule] Matched: type=${ruleResult.command.type} keyword="${ruleResult.keyword}"`);
    }
    if (options.current?.() === false) return false;
    // AI 解析统一在下方唯一入口执行（固定控制 → 记忆 → AI → 本地规则兜底）。
    // 早先此处有一段「AI-first」分支，条件恒假从未生效，已删除；不要在此重新
    // 引入第二条 AI 调用链，否则一条消息会打两次模型、并把健康度计数算重。
    // AI 未给出明确结果时回退本地，但挡住泛化控制词的非整句命中：
    // 「我困了希望十分钟之后停止播放」里 stop 的「停止播放」不能生效；
    // 上游 delayed 过滤会把这类延时表述改成模糊命中 sleep_timer（keyword「分钟后停止播放」
    // 并不连续出现在句中），同样要先经 AI 仲裁。精确包含关键词的定时口令仍本地执行。
    const exactRule = ruleResult && normalizeCommandText(query) === normalizeCommandText(ruleResult.keyword);
    const exactTimer = ruleResult?.command.type === 'sleep_timer' && query.includes(ruleResult.keyword);
    const ambiguousControl = ruleResult && ['stop', 'next', 'previous', 'resume', 'sleep_timer'].includes(ruleResult.command.type) && !exactRule && !exactTimer;
    const localAllowed = ruleResult && !ambiguousControl;
    const fixedResult = localAllowed && ruleResult && FIXED_CONTROL_COMMAND_TYPES.has(ruleResult.command.type) ? ruleResult : null;
    if (fixedResult) {
      traceConversation(msg, `固定规则：${fixedResult.command.type} / ${fixedResult.keyword}`);
      songloft.log.info(`[MusicCommandService] [Rule] → Matched fixed control: type=${fixedResult.command.type} keyword="${fixedResult.keyword}" argument="${fixedResult.argument}"`);
      if (options.current?.() === false) return false;
      await this.executeCommand(fixedResult, accountId, msg.device_id, query, { current: options.current, nativeReply: msg.message.response.answer[0]?.content });
      return true;
    }

    let memoryEnabled = false;
    try {
      const pluginConfig = await this.configManager.getConfig();
      memoryEnabled = pluginConfig.voice_memory_enabled;
      await this.memoryService.setMaxRecords(pluginConfig.voice_memory_max_records);
      if (options.current?.() === false) return false;
      if (memoryEnabled) {
        const memoryHandled = await this.tryHandleMemory(query, accountId, msg.device_id);
        if (memoryHandled) {
          traceConversation(msg, "命中点歌记忆");
          return true;
        }
      } else {
        songloft.log.info('[VoiceMemoryV2] miss reason="disabled"');
      }
    } catch (error) {
      memoryEnabled = false;
      songloft.log.warn('[VoiceMemoryV2] error fallback stage="config_or_memory" error="' + String(error) + '"');
    }

    // AI 口令解析优先于本地搜索口令：固定控制与点歌记忆已在前面短路，不会被 AI 抢占。
    // 仅启用且不在熔断期才先解析；低置信度、未识别或请求失败都回退到本地搜索口令。
    const aiConfig = await this.configManager.getAIConfig();
    if (options.current?.() === false) return false;
    let aiAnalysisFailed = false;
    if (this.aiAnalysisAvailable(aiConfig)) {
      // AI 解析要等模型返回（可达数秒），与索引就绪无数据依赖：趁这段时间幂等预热索引。
      // waitForReady 只触发 refresh（内部有 pendingRefreshPromise 去重），不触碰歌单缓存闩锁，
      // 因此即使最终 action 不是点歌也无副作用；冷启动首批点歌时 executePlayArtist 里的
      // waitForReady 可直接命中已就绪的索引，省去串行等待。稳态索引已 ready 时为零成本。
      // 预热是 fire-and-forget，不阻塞主流程；mock 未实现时可选链跳过。
      void this.indexingManager?.waitForReady?.(INDEX_READY_WAIT_MS)?.catch(() => {});
      songloft.log.info(`[MusicCommandService] [AI] Analyzing query="${query}"`);
      const aiResult = await this.aiAnalyzer.analyze(query, aiConfig, options.current, JSON.stringify([accountId, msg.device_id]));
      if (options.current?.() === false) return false;
      if (aiResult) {
        this.noteAIHealth(true);
        traceConversation(msg, `AI 分析：${aiResult.action}（${aiResult.confidence}）；参数：${JSON.stringify(aiResult.params)}`);
        songloft.log.info(`[MusicCommandService] [AI] Done: action=${aiResult.action} confidence=${aiResult.confidence} params=${JSON.stringify(aiResult.params)}`);
        if (aiResult.confidence !== 'low' && aiResult.action !== 'unknown') {
          // 歌单/歌手同名会互相抢戏（曲库里大量歌单是自动生成的歌手歌单），
          // 执行前用本地索引做一次确定性仲裁，见 arbitratePlaylistIntent。
          const arbitrated = this.arbitratePlaylistIntent(query, aiResult);
          songloft.log.info(`[MusicCommandService] [AI] → Executing (action=${arbitrated.action})`);
          const playedSong = await this.executeAIResult(arbitrated, accountId, msg.device_id, { current: options.current, nativeReply: msg.message.response.answer[0]?.content });
          if (memoryEnabled && (arbitrated.action === 'play_song' || arbitrated.action === 'play_artist') && playedSong) {
            this.queueMemorySuccess(query, playedSong);
          }
          return true;
        }
        songloft.log.info(`[MusicCommandService] [AI] → Not accepted (action=${aiResult.action}, confidence=${aiResult.confidence}); falling back to local`);
      } else {
        this.noteAIHealth(false);
        aiAnalysisFailed = true;
        songloft.log.info(`[MusicCommandService] [AI] → analyze returned null; falling back to local`);
      }
    }

    // 本地搜索口令兜底：AI 关闭、熔断中、未达标或失败时才走到这里。
    songloft.log.info(`[MusicCommandService] [Rule] Matching search query="${query}"`);
    const result = ruleResult && SEARCH_COMMAND_TYPES.has(ruleResult.command.type) ? ruleResult : null;
    if (result) {
      traceConversation(msg, `点歌规则：${result.keyword}；参数：${result.argument}`);
      songloft.log.info(`[MusicCommandService] [Rule] → Matched search: type=${result.command.type} keyword="${result.keyword}" argument="${result.argument}"`);

      const playedSong = await this.executeCommand(result, accountId, msg.device_id);
      if (memoryEnabled && (result.command.type === 'play_song' || result.command.type === 'play_artist') && playedSong) {
        this.queueMemorySuccess(query, playedSong);
      }
      return true;
    }

    songloft.log.info(`[MusicCommandService] [Rule] No search match found`);

    // 只有明确音乐请求且 AI 本次确实调用失败才提示；未启用 AI 或低置信度都不误报。
    if (aiAnalysisFailed && aiConfig.api_url && aiConfig.api_key && hasMusicRequestCue(query) && !options.suppressAnalysisFailureHint?.()) {
      try {
        await this.minaService.textToSpeech(accountId, msg.device_id, '暂时没能识别这条指令，请再说一次', options.current);
      } catch (error) {
        songloft.log.warn(`[MusicCommandService] AI failure hint failed: ${String(error)}`);
      }
      if (options.current?.() === false) return false;
    }

    // 任何语音交互都会唤醒音箱并打断 URL 播放。
    // 立即挂起定时器（防止 AI 响应期间触发切歌），等小爱说完后重新推送歌曲 URL。
    if (options.deferResume) return false;
    const pm = this.playlistManagerMap.get(accountId, msg.device_id);
    if (pm && pm.isPlaying()) {
      pm.suspendForVoiceInteraction();
      songloft.log.info('[MusicCommandService] Unmatched command while playing, scheduling smart resume');
      this.scheduleSmartResume(pm, accountId, msg.device_id);
    }
    return false;
  }

  /**
   * AI 是否可用于本次解析：配置完整且未在失败熔断期。
   * 「已验证通过」没有持久化状态，改用配置完整性 + 运行时熔断保证失败时能回退本地。
   */
  /**
   * 白名单制：只有整句精确命中白名单口令才本地优先，其余一律先走 AI。
   * 入口与内部链路共用同一判据，避免两处口径不一致。
   */
  async shouldPreferAI(query: string, ruleResult?: MatchResult | null): Promise<boolean> {
    const result = ruleResult !== undefined ? ruleResult : await this.matchRuleCommand(query);
    if (!result || !LOCAL_FIRST_COMMAND_TYPES.has(result.command.type)) return true;
    return normalizeCommandText(query) !== normalizeCommandText(result.keyword);
  }

  private aiAnalysisAvailable(config: AIConfig): boolean {
    // api_url/api_key 的完整性仍由 AIAnalyzer.analyze 判定（缺配置时它返回 null，
    // 会走 noteAIHealth(false) 与本地兜底），这里只管开关和熔断，避免两处重复判定。
    // 测试用 Object.create(prototype) 构造实例时 aiHealth 可能缺失，用可选链兜底。
    return config.enabled && Date.now() >= (this.aiHealth?.cooldownUntil ?? 0);
  }

  /** 记录一次 AI 调用结果；连续失败达到上限后短时停用，避免每条指令都先等一次超时。 */
  private noteAIHealth(ok: boolean): void {
    const health = this.aiHealth ?? (this.aiHealth = { failures: 0, cooldownUntil: 0 });
    if (ok) {
      health.failures = 0;
      return;
    }
    health.failures += 1;
    if (health.failures >= AI_FAILURE_LIMIT) {
      health.cooldownUntil = Date.now() + AI_COOLDOWN_MS;
      health.failures = 0;
      songloft.log.warn(`[MusicCommandService] AI cooldown ${AI_COOLDOWN_MS}ms after ${AI_FAILURE_LIMIT} consecutive failures`);
    }
  }

  async fixedControlType(query: string, includeDisabled = false, ruleResult?: MatchResult | null): Promise<string | undefined> {
    if (!this.enabled && !includeDisabled) return undefined;
    const result = ruleResult !== undefined ? ruleResult : await this.matchRuleCommand(query);
    return result && FIXED_CONTROL_COMMAND_TYPES.has(result.command.type) ? result.command.type : undefined;
  }
  async hasFixedControl(query: string, ruleResult?: MatchResult | null): Promise<boolean> {
    if (!this.enabled) return false;
    const result = ruleResult !== undefined ? ruleResult : await this.matchRuleCommand(query);
    return !!result && FIXED_CONTROL_COMMAND_TYPES.has(result.command.type);
  }

  resumeUnmatched(accountId: string, deviceId: string): void {
    const manager = this.playlistManagerMap.get(accountId, deviceId);
    if (this.enabled && manager?.isPlaying()) { manager.suspendForVoiceInteraction(); this.scheduleSmartResume(manager, accountId, deviceId); }
  }

  private async ensureMemoryInitialized(): Promise<void> {
    if (this.memoryInitialized) return;
    if (this.memoryService.isInitialized()) {
      this.memoryInitialized = true;
      return;
    }
    await this.memoryService.init();
    this.memoryInitialized = this.memoryService.isInitialized();
  }

  private async tryHandleMemory(query: string, accountId: string, deviceId: string): Promise<boolean> {
    try {
      await this.ensureMemoryInitialized();
      if (!this.memoryInitialized) {
        songloft.log.info(`[VoiceMemoryV2] miss query="${query}" reason="memory_not_initialized"`);
        return false;
      }

      let record = this.memoryService.findByQuery(query);
      let matchMode: 'exact' | 'entity_hit' = 'exact';
      let canonicalKey: string | undefined;
      let score: number | undefined;
      let reason = 'v1_normalized_query';

      if (record) {
        songloft.log.info(`[VoiceMemoryV2] exact_hit query="${query}" id="${record.id}"`);
      } else {
        const resolved = this.memoryService.resolveEntity(query);
        if (resolved.status === 'ambiguous') {
          songloft.log.info(`[VoiceMemoryV2] ambiguous query="${query}" candidates=${resolved.candidateCount ?? 0} reason="${resolved.reason || 'ambiguous'}"`);
          void this.memoryService.recordAmbiguity(query, resolved).catch(error => {
            songloft.log.warn('[VoiceMemoryV3] error fallback stage="record_ambiguous" error="' + String(error) + '"');
          });
          return false;
        }
        if (resolved.status !== 'entity_hit' || !resolved.record) {
          songloft.log.info(`[VoiceMemoryV2] miss query="${query}" reason="${resolved.reason || 'no_candidate'}" score=${(resolved.score ?? 0).toFixed(2)}`);
          return false;
        }
        record = resolved.record;
        matchMode = 'entity_hit';
        canonicalKey = resolved.canonicalKey;
        score = resolved.score;
        reason = resolved.reason || 'entity_match';
      }

      if (record.type !== 'play_song') {
        songloft.log.info(`[VoiceMemoryV2] miss query="${query}" reason="unsupported_type_${record.type}"`);
        return false;
      }

      const playedSong = await this.executeMemorySong(record, query, accountId, deviceId);
      if (!playedSong) {
        void this.memoryService.recordFailure(query, record.id).catch(error => {
          songloft.log.warn('[VoiceMemoryV2] error fallback stage="record_failure" error="' + String(error) + '"');
        });
        songloft.log.warn(`[VoiceMemoryV2] fallback query="${query}" reason="play_failed" id="${record.id}"`);
        return false;
      }

      if (matchMode === 'entity_hit') {
        songloft.log.info(`[VoiceMemoryV2] entity_hit query="${query}" song="${playedSong.songName}" artist="${playedSong.artist}" score=${(score ?? 0).toFixed(2)} reason="${reason}" canonicalKey="${canonicalKey || ''}"`);
        this.queueMemorySuccess(query, playedSong, record.id, reason);
      } else {
        if (record.recordVersion !== 2 || !record.canonicalKey) {
          this.queueMemorySuccess(query, playedSong, record.id, 'v1_exact');
        } else {
          this.memoryService.queueHit(record.id, 'v1_exact');
        }
      }
      return true;
    } catch (error) {
      songloft.log.warn('[VoiceMemoryV2] error fallback stage="play" error="' + String(error) + '"');
      return false;
    }
  }

  private async executeMemorySong(record: MemoryRecord, query: string, accountId: string, deviceId: string): Promise<PlayedSong | null> {
    const songName = record.songName || query;
    const searchTerm = record.artist ? `${songName} ${record.artist}` : songName;

    if (typeof record.playlistId === 'number' && typeof record.songIndex === 'number') {
      const pm = await this.prepareMemoryPlayback(accountId, deviceId);
      const loc: SongLocation = {
        songId: record.songId,
        playlistId: record.playlistId,
        playlistName: record.playlistName || 'memory',
        songIndex: record.songIndex,
        songTitle: songName,
        artist: record.artist || '',
      };
      const playedLoc = await this.playIndexedSong(loc, pm, searchTerm, songName);
      return playedLoc ? this.playedSongFromLocation(playedLoc) : null;
    }

    if (typeof record.songId === 'number') {
      try {
        const song = await songloft.songs.getById(record.songId);
        if (!song || !song.url) {
          songloft.log.warn(`[VoiceMemory] error fallback: songId not playable id=${record.songId}`);
          return null;
        }
        const pm = await this.prepareMemoryPlayback(accountId, deviceId);
        // 展开完整 song 后再覆盖标题/歌手：type / duration 要留着，否则电台转码判定与
        // 自动切歌定时器都会失效（songloft-org/songloft-plugin-miot#62）。
        const standalone = {
          ...(song as any),
          id: song.id,
          url: song.url,
          title: song.title || songName,
          artist: song.artist || record.artist || '',
        };
        const played = await this.playStandaloneSong(standalone, pm);
        return played ? {
          songId: standalone.id,
          songName: standalone.title,
          artist: standalone.artist,
        } : null;
      } catch (error) {
        songloft.log.warn('[VoiceMemory] error fallback: get song by id failed: ' + String(error));
        return null;
      }
    }

    if (record.songName) {
      const playedSong = await this.executePlaySong(record.songName, accountId, deviceId, record.artist);
      return playedSong;
    }

    songloft.log.warn(`[VoiceMemory] error fallback: record has no playable id id=${record.id}`);
    return null;
  }

  private queueMemorySuccess(query: string, song: PlayedSong, matchedRecordId?: string, memoryHitReason?: string): void {
    songloft.log.info(`[VoiceMemoryV2] lazy_migrate queued query="${query}" song="${song.songName}"`);
    void this.memoryService.recordSuccess({
      query,
      type: 'play_song',
      songId: song.songId,
      songName: song.songName,
      artist: song.artist,
      playlistId: song.playlistId,
      playlistName: song.playlistName,
      songIndex: song.songIndex,
      matchedRecordId,
      memoryHitReason,
    }).then(saved => {
      if (saved) {
        songloft.log.info(`[VoiceMemoryV2] lazy_migrate done query="${query}"`);
      } else {
        songloft.log.warn(`[VoiceMemoryV2] lazy_migrate failed query="${query}" reason="save_returned_false"`);
      }
    }).catch(error => {
      songloft.log.warn(`[VoiceMemoryV2] error fallback stage="record_success" error="${String(error)}"`);
    });
  }

  private async prepareMemoryPlayback(accountId: string, deviceId: string): Promise<PlaylistManager> {
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    this.cancelPendingResume(accountId, deviceId);
    pm.prepareForNewPlayback();

    try {
      await this.minaService.stopPlay(accountId, deviceId);
    } catch (e) {
      songloft.log.warn('[VoiceMemory] error fallback: failed to interrupt broadcast: ' + String(e));
    }

    return pm;
  }

  /**
   * 测试口令：模拟收到一条语音指令，走现有 AI/规则诊断 + 执行逻辑，
   * 并返回诊断信息（匹配到的口令、搜索到的歌曲/歌单、是否执行）供设置页展示。
   * 与 handleMessage 不同：不经过 memory 和固定命令优先分支，且 query 直接给定、忽略引擎启停状态。
   *
   * @param query - 模拟的用户语音文本
   * @param deviceId - 目标设备（实际投放到该设备）
   * @param accountId - 可选，缺省时按 deviceId 反查
   */
  async testCommand(query: string, deviceId: string, accountId?: string): Promise<CommandTestResult> {
    const testStart = Date.now();
    const q = (query || '').trim();
    songloft.log.info(`[MusicCommandService] [Test] start query="${q}" deviceId=${deviceId}`);
    if (!q) {
      return { matched: false, source: 'none', executed: false, note: '查询为空' };
    }

    let acc = accountId;
    if (!acc) {
      acc = (await this.findAccountForDevice(deviceId)) || undefined;
    }
    if (!acc || !deviceId) {
      return { matched: false, source: 'none', executed: false, note: '未找到设备对应的账号，请先选择有效设备' };
    }

    // AI 路径（与 handleMessage 一致：高置信度且识别到有效 action 才执行）
    const aiConfig = await this.configManager.getAIConfig();
    if (aiConfig.enabled) {
      const aiStart = Date.now();
      const aiResult = await this.aiAnalyzer.analyze(q, aiConfig);
      songloft.log.info(`[MusicCommandService] [Test] AI analyze done in ${Date.now() - aiStart}ms → ${aiResult ? `action=${aiResult.action} confidence=${aiResult.confidence}` : 'null'}`);
      if (aiResult && aiResult.confidence !== 'low' && aiResult.action !== 'unknown') {
        const search = await this.previewForAI(aiResult);
        const execStart = Date.now();
        await this.executeAIResult(aiResult, acc, deviceId);
        songloft.log.info(`[MusicCommandService] [Test] AI execute done in ${Date.now() - execStart}ms (total ${Date.now() - testStart}ms)`);
        return {
          matched: true,
          source: 'ai',
          ai: { action: aiResult.action, confidence: aiResult.confidence, params: aiResult.params },
          commandType: aiResult.action,
          argument: aiResult.params?.name || aiResult.params?.playlist || aiResult.params?.artist || '',
          search,
          executed: true,
        };
      }
      // AI 未达标 → 回退规则匹配，同时把 AI 结果带回给前端展示
      const ruleRes = await this.testRule(q, acc, deviceId);
      ruleRes.ai = aiResult
        ? { action: aiResult.action, confidence: aiResult.confidence, params: aiResult.params }
        : null;
      if (!ruleRes.note) {
        ruleRes.note = 'AI 未达高置信度或未识别，已回退规则匹配';
      }
      return ruleRes;
    }

    return await this.testRule(q, acc, deviceId);
  }

  /** 规则匹配测试：匹配 + 执行 + 返回诊断 */
  private async testRule(query: string, accountId: string, deviceId: string): Promise<CommandTestResult> {
    const ruleStart = Date.now();
    const result = await this.matchRuleCommand(query);
    songloft.log.info(`[MusicCommandService] [Test] rule match done in ${Date.now() - ruleStart}ms → ${result ? `type=${result.command.type} keyword="${result.keyword}" argument="${result.argument}"` : 'no match'}`);
    if (!result) {
      return { matched: false, source: 'rule', executed: false, note: '未匹配到任何口令' };
    }
    const previewStart = Date.now();
    const search = await this.previewSearch(result.command.type, result.argument);
    songloft.log.info(`[MusicCommandService] [Test] previewSearch done in ${Date.now() - previewStart}ms`);
    const execStart = Date.now();
    await this.executeCommand(result, accountId, deviceId, query);
    songloft.log.info(`[MusicCommandService] [Test] executeCommand done in ${Date.now() - execStart}ms (total ${Date.now() - ruleStart}ms)`);
    return {
      matched: true,
      source: 'rule',
      commandType: result.command.type,
      keyword: result.keyword,
      argument: result.argument,
      search,
      executed: true,
    };
  }

  /** 搜索预览：按命令类型在本地索引查一遍，报告将命中的歌曲/歌单（不影响实际执行） */
  private async previewSearch(
    type: string,
    argument: string,
    artist?: string,
  ): Promise<{ kind: 'song' | 'playlist'; found: boolean; detail: string } | null> {
    if (type === 'play_song') {
      const term = artist && artist.trim() ? `${argument} ${artist.trim()}` : (argument || '');
      if (!term.trim()) {
        return { kind: 'song', found: false, detail: '（无歌名，将恢复上次播放）' };
      }
      if (!(await this.indexingManager.waitForReady(INDEX_READY_WAIT_MS))) {
        return { kind: 'song', found: false, detail: '索引未就绪，无法预览搜索结果' };
      }
      const threshold = normalizeSongMatchThreshold((await this.configManager.getConfig()).song_match_threshold);
      const loc = await this.indexingManager.findSongByName(term, threshold);
      if (loc) {
        const artistStr = loc.artist ? ` - ${loc.artist}` : '';
        return { kind: 'song', found: true, detail: `${loc.songTitle}${artistStr}（歌单：${loc.playlistName}）` };
      }
      return { kind: 'song', found: false, detail: `本地索引未命中「${term}」，将尝试独立歌曲/外部搜索` };
    }
    if (type === 'play_artist') {
      const cleanArtist = this.stripArtistSuffix(argument || '');
      if (!cleanArtist) {
        return { kind: 'song', found: false, detail: '（无歌手名）' };
      }
      if (!(await this.indexingManager.waitForReady(INDEX_READY_WAIT_MS))) {
        return { kind: 'song', found: false, detail: '索引未就绪，无法预览搜索结果' };
      }
      const locs = this.indexingManager.findSongsByArtist(cleanArtist, { includeLibrary: true });
      if (locs.length > 0) {
        return { kind: 'song', found: true, detail: `歌手「${cleanArtist}」共 ${locs.length} 首歌曲（随机播放）` };
      }
      return { kind: 'song', found: false, detail: `未找到歌手「${cleanArtist}」的本地歌曲，将尝试外部搜索` };
    }
    if (type === 'play_playlist') {
      if (!(argument || '').trim()) {
        return { kind: 'playlist', found: false, detail: '（无歌单名，将使用默认歌单/恢复播放）' };
      }
      if (!(await this.indexingManager.waitForReady(INDEX_READY_WAIT_MS))) {
        return { kind: 'playlist', found: false, detail: '索引未就绪，无法预览搜索结果' };
      }
      const pl = await this.indexingManager.findPlaylistByNameWithRefresh(argument);
      if (pl && pl.songCount > 0) {
        return { kind: 'playlist', found: true, detail: `${pl.name}（${pl.songCount} 首）` };
      }
      return { kind: 'playlist', found: false, detail: `歌单「${argument}」未命中或为空，将尝试外部搜索` };
    }
    return null;
  }

  /** AI 结果的搜索预览（与 executeAIResult 的传参口径一致） */
  private async previewForAI(
    aiResult: AIAnalysisResult,
  ): Promise<{ kind: 'song' | 'playlist'; found: boolean; detail: string } | null> {
    if (aiResult.action === 'play_song') {
      const name = aiResult.params?.name || '';
      const artist = aiResult.params?.artist || '';
      if (name && artist) {
        return this.previewSearch('play_song', name, artist);
      }
      return this.previewSearch('play_song', name || artist);
    }
    if (aiResult.action === 'play_artist') {
      return this.previewSearch('play_artist', aiResult.params?.artist || '');
    }
    if (aiResult.action === 'play_album') {
      const album = (aiResult.params?.name || '').trim();
      const artist = (aiResult.params?.artist || '').trim();
      if (!album) return { kind: 'song', found: false, detail: '（无专辑名）' };
      return {
        kind: 'song',
        found: true,
        detail: `专辑「${album}」${artist ? ` - ${artist}` : ''}（将从在线曲库加载）`,
      };
    }
    if (aiResult.action === 'play_playlist') {
      return this.previewSearch('play_playlist', aiResult.params?.playlist || '');
    }
    return null;
  }

  /**
   * 从 ConversationMessage 中提取用户 query
   */
  private extractQuery(msg: ConversationMessage): string {
    return conversationQuery(msg);
  }

  // ===== 私有方法 - 口令匹配 =====

  private matchBuiltinStopCommand(query: string): MatchResult | null {
    const normalizedQuery = query.toLowerCase();
    const keyword = BUILTIN_STOP_KEYWORDS
      .filter(item => normalizedQuery.includes(item))
      .sort((a, b) => Array.from(b).length - Array.from(a).length)[0];
    if (!keyword) return null;

    return {
      command: { type: 'stop', keywords: BUILTIN_STOP_KEYWORDS, enabled: true },
      keyword,
      argument: '',
    };
  }

  /** 真实语音与规则测试共用匹配；内置停止仅在所有已启用口令都未命中时兜底。
   *  公开给入口 dispatcher 复用：一次消息只跑一次匹配，结果通过 MessageOptions 透传。 */
  async matchRuleCommand(query: string): Promise<MatchResult | null> {
    if (shouldIgnoreTimerRequest(query)) return null;
    const delayed = hasTimerDelay(query);
    return await this.matchCommand(query, delayed) ?? (delayed ? null : this.matchBuiltinStopCommand(query));
  }

  /**
   * 匹配语音口令
   * 按优先级遍历所有已启用的口令，使用包含匹配
   * @param query - 用户说的话
   * @returns 匹配结果，null 表示未匹配
   */
  private async matchCommand(query: string, delayed: boolean): Promise<MatchResult | null> {
    const commands = await this.configManager.getVoiceCommands();
    if (commands.length === 0) {
      return null;
    }

    const enabledCommands = commands
      .filter(cmd => cmd.enabled && !isIntercomCommandType(cmd.type) && !(delayed && cmd.type === 'stop'))
      .map(cmd => ({
        cmd,
        priority: COMMAND_PRIORITY[cmd.type] ?? 99,
      }));

    if (enabledCommands.length === 0) {
      return null;
    }

    // 最早出现的搜索口令后面是名称参数，不能再把其中的文字当作新的控制/搜索命令。
    // 同一起点仍按最长关键词和业务优先级选择（如“播放”与“播放歌单”）。
    let searchStart = Infinity;
    let argumentStart = Infinity;
    let searchKeywordLen = 0;
    for (const { cmd } of enabledCommands) {
      if (!SEARCH_COMMAND_TYPES.has(cmd.type)) continue;
      for (const keyword of cmd.keywords) {
        if (!keyword) continue;
        const idx = query.indexOf(keyword);
        const kwLen = Array.from(keyword).length;
        if (idx >= 0 && (idx < searchStart || (idx === searchStart && kwLen > searchKeywordLen))) {
          searchStart = idx;
          argumentStart = idx + keyword.length;
          searchKeywordLen = kwLen;
        }
      }
    }

    // 跨优先级最长关键词匹配：遍历所有命令，取全局最长匹配，长度相同时高优先级优先。
    // 防止短关键词（如"播放"）窃取更长关键词（如"播放歌单"）的匹配。
    let bestMatch: MatchResult | null = null;
    let bestKeywordLen = 0;
    let bestPriority = 99;

    for (const item of enabledCommands) {
      for (const keyword of item.cmd.keywords) {
        if (!keyword) continue;
        const idx = query.indexOf(keyword);
        if (idx >= 0 && idx < argumentStart) {
          // 序号口令必须包含完整有效的序号，不能把“播放第一周”等名称当作跳播。
          if (item.cmd.type === 'play_index' && parseSongIndex(query.slice(idx)) <= 0) continue;
          if (item.cmd.type === 'play_chart' && !chartMatchHasBoardName(keyword, query.slice(idx + keyword.length))) continue;
          const kwLen = Array.from(keyword).length;
          if (kwLen > bestKeywordLen || (kwLen === bestKeywordLen && item.priority < bestPriority)) {
            const argument = query.slice(idx + keyword.length).trim();
            if (item.cmd.type === 'sleep_timer' && hasNonMusicTimerSuffix(keyword, argument)) continue;
            bestKeywordLen = kwLen;
            bestPriority = item.priority;
            bestMatch = {
              command: item.cmd,
              keyword,
              argument,
            };
          }
        }
      }
    }

    if (bestMatch) {
      return bestMatch;
    }

    // 第二趟：精确匹配零命中时，跑有界跳字子序列兜底（如"我想听" ⊇ "我今天想听"）。
    // tiebreak 与第一趟一致：最长关键词 > inserted 最小 > 高优先级。
    const qRunes = Array.from(query);
    let bestInserted = Infinity;

    for (const item of enabledCommands) {
      // “播放第”不能跨过“歌单/歌曲”等文字，否则会抢占名称中含“第N”的搜索口令。
      if (item.cmd.type === 'play_index') continue;
      for (const keyword of item.cmd.keywords) {
        const kwRunes = Array.from(keyword);
        const m = fuzzySubseqMatch(qRunes, kwRunes, FUZZY_MAX_GAP);
        if (!m) continue;
        if (item.cmd.type === 'play_chart') {
          const argument = qRunes.slice(m.lastIdx + 1).join('');
          if (!chartMatchHasBoardName(keyword, argument)) continue;
        }

        const kwLen = kwRunes.length;
        const better =
          kwLen > bestKeywordLen ||
          (kwLen === bestKeywordLen && m.inserted < bestInserted) ||
          (kwLen === bestKeywordLen && m.inserted === bestInserted && item.priority < bestPriority);
        if (better) {
          const argument = qRunes.slice(m.lastIdx + 1).join('').trim();
          if (item.cmd.type === 'sleep_timer' && hasNonMusicTimerSuffix(keyword, argument)) continue;
          bestKeywordLen = kwLen;
          bestInserted = m.inserted;
          bestPriority = item.priority;
          bestMatch = {
            command: item.cmd,
            keyword,
            argument,
          };
        }
      }
    }

    return bestMatch;
  }

  // ===== 私有方法 - 口令执行 =====

  /**
   * 执行匹配到的口令
   */
  private async executeCommand(result: MatchResult, accountId: string, deviceId: string, query?: string, context: CommandContext = {}): Promise<PlayedSong | null> {
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    const wasPlaying = pm?.isPlaying() ?? false;
    let playedSong: PlayedSong | null = null;

    switch (result.command.type) {
      case 'play_playlist':
        await this.executePlayPlaylist(result.argument, accountId, deviceId);
        break;
      case 'play_index':
        await this.executePlayIndex(`${result.keyword}${result.argument}`, accountId, deviceId);
        break;
      case 'play_song':
        playedSong = await this.executePlaySong(result.argument, accountId, deviceId);
        break;
      case 'play_artist':
        playedSong = await this.executePlayArtist(result.argument, accountId, deviceId);
        break;
      case 'play_album': {
        // 本地规则只给得出专辑名：关键词本身可能就是「播放专辑」（无参数），
        // 此时 argument 为空，交回原生处理，避免拿空名去打 lxserver。
        const albumText = (result.argument || '')
          .replace(/^(播放|放|听|来一张|来张)\s*/u, '')
          .replace(/[《》「」]/g, '')
          .trim();
        if (!albumText) {
          songloft.log.warn('[MusicCommandService] play_album: empty album name from local rule');
          break;
        }
        playedSong = await this.executePlayAlbum(albumText, '', accountId, deviceId);
        break;
      }
      case 'play_chart': {
        // 关键词本身含榜名（如「播放热歌榜」）时 argument 为空，用 keyword 剥掉播放动词兜底。
        // 平台全称可能落在 keyword（如「播放QQ音乐热搜榜」）或 argument（如「播放榜单QQ音乐热歌榜」）里。
        const kwHit = parseSpeechSource(result.keyword);
        const argHit = parseSpeechSource(result.argument);
        const chartText = argHit
          ? argHit.rest
          : (result.argument || result.keyword.replace(/^(播放|放|来(一)?(个|份|首)?)\s*/u, ''));
        playedSong = await this.executePlayChart(
          chartText,
          accountId,
          deviceId,
          kwHit?.source || argHit?.source,
        );
        break;
      }
      case 'set_play_mode':
        await this.executeSetPlayMode(accountId, deviceId, result.command.param || result.argument);
        break;
      case 'next':
        await this.executeNext(accountId, deviceId);
        break;
      case 'previous':
        await this.executePrevious(accountId, deviceId);
        break;
      case 'stop':
        await this.executeStop(accountId, deviceId);
        break;
      case 'resume':
        await this.executeResume(accountId, deviceId);
        break;
      case 'favorite':
        await this.executeFavorite(accountId, deviceId, result.command.param || 'add');
        break;
      case 'sleep_timer':
        await this.withSleepTimerResume(accountId, deviceId, () => this.executeSleepTimer(query || result.argument, accountId, deviceId, context.nativeReply), context.current);
        break;
      case 'cancel_sleep_timer':
        await this.withSleepTimerResume(accountId, deviceId, () => this.executeCancelSleepTimer(accountId, deviceId), context.current);
        break;
      case 'query_sleep_timer':
        await this.withSleepTimerResume(accountId, deviceId, () => this.executeQuerySleepTimer(accountId, deviceId), context.current);
        break;
      default:
        songloft.log.warn(`[MusicCommandService] Unknown command type: ${result.command.type}`);
    }

    this.tryResumePlayback(result.command.type, wasPlaying, pm, accountId, deviceId);
    return playedSong;
  }

  /**
   * 语音口令的「歌单 vs 歌手」意图仲裁。
   *
   * 本地规则路径不会误判：play_playlist 必须说「播放歌单/放歌单/播放列表」才进得来。
   * 风险只存在于 AI 路径——曲库里大量歌单与歌手同名（实测某曲库 20 个歌单里有 11 个
   * 是自动生成的歌手歌单），「播放邓紫棋」一旦被解析成 play_playlist 就只播一个歌单，
   * 而不是这位歌手的全部歌曲。
   *
   * 规则是确定性的，不依赖模型自觉：
   * 1. AI 说 play_playlist，但口令没有歌单线索，且名字与曲库歌手/歌名撞车 → 降级成点歌；
   * 2. 口令有歌单线索，AI 却判成不带 artist 的 play_song → 名字能以 40 分以上命中
   *    非空歌单时改判成 play_playlist。
   */
  private arbitratePlaylistIntent(query: string, result: AIAnalysisResult): AIAnalysisResult {
    const cue = hasPlaylistCue(query);

    if (result.action === 'play_playlist') {
      const name = String(result.params.playlist ?? '').trim();
      // 用户自己说了歌单 → 放行（此时「播放歌单 邓紫棋」就是要这个歌单）
      if (!name || cue) return result;
      if (!this.indexingManager?.isConfusableWithArtistOrSong?.(name)) return result;
      const asArtist = (this.indexingManager?.findSongsByArtist?.(name, { includeLibrary: true })?.length ?? 0) > 0;
      const action = asArtist ? 'play_artist' : 'play_song';
      songloft.log.info(`[MusicCommandService] [Arbitrate] play_playlist("${name}") → ${action}（口令无歌单线索，且与曲库歌手/歌名同名）`);
      return { action, params: asArtist ? { artist: name } : { name }, confidence: result.confidence };
    }

    // 只纠不带 artist 的 play_song：「播放周杰伦的晴天」这类已经给了歌手，不能改判成歌单
    if (cue && result.action === 'play_song' && !result.params.artist) {
      const name = String(result.params.name ?? '').trim();
      const playlist = name ? this.indexingManager?.matchPlaylistName?.(name) : null;
      if (playlist) {
        songloft.log.info(`[MusicCommandService] [Arbitrate] play_song("${name}") → play_playlist("${playlist.name}")（口令含歌单线索）`);
        return { action: 'play_playlist', params: { playlist: playlist.name }, confidence: 'high' };
      }
    }

    return result;
  }

  /**
   * 执行 AI 分析结果
   */
  private async executeAIResult(result: AIAnalysisResult, accountId: string, deviceId: string, context: CommandContext = {}): Promise<PlayedSong | null> {
    songloft.log.info(`[MusicCommandService] [AI] Executing action=${result.action} params=${JSON.stringify(result.params)}`);
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    const wasPlaying = pm?.isPlaying() ?? false;
    let playedSong: PlayedSong | null = null;

    switch (result.action) {
      case 'play_song': {
        const name = result.params.name || '';
        const artist = result.params.artist || '';
        if (!name && !artist) {
          songloft.log.warn('[MusicCommandService] [AI] play_song: no name or artist to play');
          return null;
        }
        // 歌名+歌手都有：歌名作主搜索词、歌手作辅助字段（多字段 cover 匹配）；
        // 只有其一：用非空者作主搜索词
        if (name && artist) {
          playedSong = await this.executePlaySong(name, accountId, deviceId, artist);
        } else {
          playedSong = await this.executePlaySong(name || artist, accountId, deviceId);
        }
        break;
      }
      case 'play_artist': {
        const artist = result.params.artist || result.params.name || '';
        if (!artist) {
          songloft.log.warn('[MusicCommandService] [AI] play_artist: no artist name');
          return null;
        }
        playedSong = await this.executePlayArtist(artist, accountId, deviceId);
        break;
      }
      case 'play_album': {
        const album = result.params.name || '';
        const artist = result.params.artist || '';
        if (!album) {
          songloft.log.warn('[MusicCommandService] [AI] play_album: no album name');
          return null;
        }
        playedSong = await this.executePlayAlbum(album, artist, accountId, deviceId);
        break;
      }
      case 'play_chart': {
        const chart = result.params.chart || result.params.name || '';
        if (!chart) {
          songloft.log.warn('[MusicCommandService] [AI] play_chart: no chart name');
          return null;
        }
        const speechSource = parseSpeechSource(chart);
        const aiSource = (result.params.source || '').trim();
        const sourceHint = aiSource
          ? parseSpeechSource(aiSource)?.source || aiSource
          : speechSource?.source;
        playedSong = await this.executePlayChart(
          speechSource && !aiSource ? speechSource.rest : chart,
          accountId,
          deviceId,
          sourceHint,
        );
        break;
      }
      case 'play_playlist': {
        const playlist = result.params.playlist || '';
        if (!playlist) {
          songloft.log.warn('[MusicCommandService] [AI] play_playlist: no playlist name');
          return null;
        }
        await this.executePlayPlaylist(playlist, accountId, deviceId);
        break;
      }
      case 'play_index': {
        const idx = result.params.index;
        if (!idx || idx <= 0) {
          songloft.log.warn('[MusicCommandService] [AI] play_index: invalid index');
          return null;
        }
        await this.executePlayIndexNumber(idx, accountId, deviceId);
        break;
      }
      case 'set_play_mode': {
        const mode = result.params.mode || '';
        if (!mode) {
          songloft.log.warn('[MusicCommandService] [AI] set_play_mode: no mode');
          return null;
        }
        await this.executeSetPlayMode(accountId, deviceId, mode);
        break;
      }
      case 'next':
        await this.executeNext(accountId, deviceId);
        break;
      case 'previous':
        await this.executePrevious(accountId, deviceId);
        break;
      case 'stop':
        await this.executeStop(accountId, deviceId);
        break;
      case 'resume':
        await this.executeResume(accountId, deviceId);
        break;
      case 'favorite':
        await this.executeFavorite(accountId, deviceId, result.params?.action || 'add');
        break;
      case 'sleep_timer':
        await this.withSleepTimerResume(accountId, deviceId, () => this.executeSleepTimerFromAI(result, accountId, deviceId, context.nativeReply), context.current);
        break;
      case 'cancel_sleep_timer':
        await this.withSleepTimerResume(accountId, deviceId, () => this.executeCancelSleepTimer(accountId, deviceId), context.current);
        break;
      case 'query_sleep_timer':
        await this.withSleepTimerResume(accountId, deviceId, () => this.executeQuerySleepTimer(accountId, deviceId), context.current);
        break;
      default:
        songloft.log.warn(`[MusicCommandService] [AI] Unknown action: ${result.action}`);
    }

    this.tryResumePlayback(result.action, wasPlaying, pm, accountId, deviceId);
    return playedSong;
  }

  /**
   * 非播放类命令执行后，尝试恢复被小爱语音唤醒中断的 URL 播放
   */
  private tryResumePlayback(commandType: string, wasPlaying: boolean, pm: import('../player/manager').PlaylistManager | null, accountId: string, deviceId: string): void {
    const isNonPlaybackCommand = commandType === 'set_play_mode' || commandType === 'favorite';
    if (!isNonPlaybackCommand || !wasPlaying || !pm) return;

    pm.suspendForVoiceInteraction();
    songloft.log.info('[MusicCommandService] Non-playback command while playing, scheduling smart resume');
    this.scheduleSmartResume(pm, accountId, deviceId);
  }

  /**
   * 执行播放歌单
   * 通过 IndexingManager 模糊匹配歌单名，然后调用 PlaylistManager 播放
   */
  private async executePlayPlaylist(playlistName: string, accountId: string, deviceId: string): Promise<void> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    playlistName = playlistName.trim();
    const hasExplicitName = playlistName.length > 0;

    // 空参数 + 有活跃歌单：直接恢复播放，无需搜索和打断
    if (!playlistName && pm.hasPlaylist()) {
      songloft.log.info('[MusicCommandService] Play playlist: resume last playback');
      const ok = await pm.next();
      return;
    }

    // 立即停止定时器和重置状态，防止后续异步操作期间旧定时器触发
    pm.prepareForNewPlayback();

    // 打断音箱当前播报
    await this.interruptBroadcast(accountId, deviceId);

    // 检查索引是否就绪，未就绪则尝试按需刷新
    if (!this.indexingManager.isIndexReady()) {
      songloft.log.warn('[MusicCommandService] Playlist index not ready, attempting on-demand refresh');
      const result = await this.indexingManager.refresh();
      if (!result.success || !this.indexingManager.isIndexReady()) {
        songloft.log.warn('[MusicCommandService] Playlist index refresh failed');
        if (hasExplicitName) {
          await this.playExternalFallback(playlistName, pm, accountId, deviceId, `未找到歌单：${playlistName}`);
        }
        return;
      }
      songloft.log.info(`[MusicCommandService] Playlist index refreshed on-demand: playlists=${result.playlistCount} songs=${result.songCount}`);
    }

    // 空参数处理：使用默认歌单
    if (!playlistName) {
      // 使用第一个歌单
      const playlists = this.indexingManager.searchPlaylist('');
      if (playlists.length === 0) {
        songloft.log.warn('[MusicCommandService] No playlists available');
        return;
      }
      playlistName = playlists[0].name;
      songloft.log.info(`[MusicCommandService] No name specified, using default playlist: ${playlistName}`);
    }

    // 模糊匹配歌单（miss 时按需刷新索引，捡回运行期间新建的歌单 #84）
    const matchedPlaylist = await this.indexingManager.findPlaylistByNameWithRefresh(playlistName);
    if (!matchedPlaylist) {
      const indexStatus = this.indexingManager.getStatus();
      songloft.log.warn(`[MusicCommandService] Playlist not found: ${playlistName} (indexReady=${indexStatus.ready} playlists=${indexStatus.playlist_count} refreshing=${indexStatus.is_refreshing})`);
      if (hasExplicitName) {
        await this.playExternalFallback(playlistName, pm, accountId, deviceId, `未找到歌单：${playlistName}`);
      } else {
        await this.minaService.textToSpeech(accountId, deviceId, `未找到歌单：${playlistName}`);
      }
      return;
    }

    if (hasExplicitName && matchedPlaylist.songCount === 0) {
      songloft.log.warn(`[MusicCommandService] Playlist is empty: ${playlistName}, trying external search`);
      await this.playExternalFallback(playlistName, pm, accountId, deviceId, `歌单${playlistName}为空，外部搜索未找到可播放歌曲`);
      return;
    }

    songloft.log.info(`[MusicCommandService] Matched playlist: ${matchedPlaylist.name} (id=${matchedPlaylist.id})`);

    // 起始位置查「每设备 × 每歌单」的进度表：中途切去别的歌单再切回来，这个歌单
    // 依然从自己上次那首接着播。按 song_id 定位，歌单排序变化/增删歌后不会串歌。
    const resume = await resolvePlaylistResumeStart(this.configManager, pm.getPrimary(), matchedPlaylist.id);
    const startIndex = resume ? resume.songIndex : 0;

    // 播放歌单
    pm.setAnnounceOnSongChange(true);
    const ok = resume && resume.songId > 0
      ? await pm.playPlaylistFromSong(matchedPlaylist.id, resume.songId, undefined, startIndex, undefined, resume.positionSec)
      : await pm.play(matchedPlaylist.id, startIndex);
    if (ok) {
      songloft.log.info(`[MusicCommandService] Play playlist success: ${matchedPlaylist.name} index=${startIndex}`);
      return;
    }

    // 播放失败且因歌单 ID 已失效：刷新索引后按名字重新查找并重试一次
    if (pm.isLastPlayNotFound()) {
      songloft.log.warn(`[MusicCommandService] Stale playlist ID ${matchedPlaylist.id} in playPlaylist, refreshing index and retrying`);
      await this.indexingManager.refresh();
      // 用已匹配到的规范歌单名精确重查（比原始模糊查询更稳，能命中改了 ID 的同名歌单）
      const newPlaylist = this.indexingManager.findPlaylistByName(matchedPlaylist.name);
      if (newPlaylist) {
        songloft.log.info(`[MusicCommandService] Re-matched playlist after refresh: ${newPlaylist.name} (id=${newPlaylist.id})`);
        pm.setAnnounceOnSongChange(true);
        const retryOk = await pm.play(newPlaylist.id, 0);
        if (retryOk) {
          songloft.log.info(`[MusicCommandService] Retry play playlist success: ${newPlaylist.name}`);
          return;
        }
      }
      songloft.log.error(`[MusicCommandService] Retry play playlist failed after index refresh: ${playlistName}`);
      return;
    }

    songloft.log.error(`[MusicCommandService] Play playlist failed: ${matchedPlaylist.name}`);
  }

  /**
   * 执行"播放第 N 首"：从原始 query 中解析序号后跳到当前歌单/临时列表的对应位置。
   * 序号从 1 起；无正在播放的歌单或越界则 TTS 提示，不改变播放状态。
   */
  private async executePlayIndex(query: string, accountId: string, deviceId: string): Promise<void> {
    const target = parseSongIndex(query);
    if (target <= 0) {
      songloft.log.warn(`[MusicCommandService] play_index: 无法识别序号 query="${query}"`);
      await this.minaService.textToSpeech(accountId, deviceId, '抱歉，无法识别序号');
      return;
    }
    await this.executePlayIndexNumber(target, accountId, deviceId);
  }

  /**
   * 按 1 起序号跳到当前歌单/临时列表的第 N 首。
   * 走既有 pm 而不 getOrCreate：跳位只对已在播的歌单有意义，从零态里创建一个空 pm 不合理。
   */
  private async executePlayIndexNumber(target: number, accountId: string, deviceId: string): Promise<void> {
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    if (!pm || !pm.hasPlaylist()) {
      songloft.log.warn('[MusicCommandService] play_index: 当前没有正在播放的歌单');
      await this.minaService.textToSpeech(accountId, deviceId, '当前没有正在播放的歌单，无法跳转');
      return;
    }
    const total = pm.getTotalSongs();
    if (target > total) {
      songloft.log.warn(`[MusicCommandService] play_index: 越界 target=${target} total=${total}`);
      await this.minaService.textToSpeech(accountId, deviceId, `歌单只有${total}首`);
      return;
    }
    this.cancelPendingResume(accountId, deviceId);
    await this.interruptBroadcast(accountId, deviceId);
    const ok = await pm.playAtIndex(target - 1);
    if (ok) {
      songloft.log.info(`[MusicCommandService] play_index success: index=${target} total=${total}`);
    } else {
      songloft.log.error(`[MusicCommandService] play_index failed: index=${target}`);
      await this.minaService.textToSpeech(accountId, deviceId, '跳转失败');
    }
  }

  /**
   * 执行播放歌曲
   * 通过 IndexingManager 模糊匹配歌曲名，获取所在歌单及索引，然后调用 PlaylistManager 播放
   * 翻译自 Go 版本: voicecmd/engine.go executePlaySong
   */
  private async executePlaySong(songName: string, accountId: string, deviceId: string, artist?: string): Promise<PlayedSong | null> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);

    // 本地多字段搜索用歌名+歌手（配合 cover 匹配提升命中）；在线 hint / TTS 文案仍用纯歌名
    const searchTerm = artist && artist.trim() ? `${songName} ${artist.trim()}` : songName;

    // 空参数处理：继续上次播放
    if (!songName) {
      if (pm.hasPlaylist()) {
        songloft.log.info('[MusicCommandService] Play song: resume last playback');
        const ok = await pm.next();
        return null;
      }
      songloft.log.warn('[MusicCommandService] No song name specified and no active playlist');
      return null;
    }

    // 立即停止定时器和重置状态，防止后续异步操作期间旧定时器触发
    pm.prepareForNewPlayback();

    // 打断音箱当前播报（停止播放），不在此处播放 TTS 提示
    try {
      await this.minaService.stopPlay(accountId, deviceId);
    } catch (e) {
      songloft.log.warn('[MusicCommandService] Failed to interrupt broadcast: ' + String(e));
    }

    const config = await this.configManager.getConfig();
    const hint = this.buildExternalSearchHint(songName, artist);
    const priority = this.normalizeSearchPriority(config.search_priority);
    // warn 级：这是搜歌链路的入口锚点。插件日志默认都是 info，而宿主 log level 常被设为
    // error/warn，导出的日志连一条插件记录都没有，问题完全不可定位
    // （songloft-org/songloft-plugin-miot#62 的排查就卡在这）。
    songloft.log.warn(`[MusicCommandService] Play song priority=${priority} keyword="${songName}" localTerm="${searchTerm}"`);

    // 搜索提示 TTS 与搜歌并行执行
    const ttsHintEnabled = config.interrupt_tts_hint_enabled;
    const ttsHintText = config.interrupt_tts_hint_text || '正在搜索，请稍候';
    const parallelStart = Date.now();

    const searchTask = async (): Promise<PlayedSong | null> => {
      const result = await (async () => {
        switch (priority) {
          case 'local_first':
            return this.executePlaySongLocalFirst(songName, searchTerm, hint, pm, accountId, deviceId);
          case 'external_first':
            return this.executePlaySongExternalFirst(songName, searchTerm, hint, pm, accountId, deviceId);
          case 'parallel':
          default:
            return this.executePlaySongParallel(songName, searchTerm, hint, pm, accountId, deviceId);
        }
      })();
      songloft.log.info(`[MusicCommandService] Parallel search done in ${Date.now() - parallelStart}ms result=${result !== null}`);
      return result;
    };

    const ttsTask = async (): Promise<void> => {
      if (!ttsHintEnabled) return;
      // 300ms 延迟在此处可能导致 TTS 晚于 play-url 到达音箱，
      // 使 TTS"正在搜索"覆盖歌曲播放。去掉可恢复正确时序，
      // 但打断后立即播 TTS 是否被吞需验证，原作者自行决策。
      // await new Promise(resolve => setTimeout(resolve, 300));
      try {
        await this.minaService.textToSpeech(accountId, deviceId, ttsHintText);
        songloft.log.info(`[MusicCommandService] Parallel TTS done in ${Date.now() - parallelStart}ms`);
      } catch (e) {
        songloft.log.warn('[MusicCommandService] Failed to play TTS hint: ' + String(e));
      }
    };

    const [playedSong] = await Promise.all([searchTask(), ttsTask()]);
    songloft.log.info(`[MusicCommandService] Parallel all done in ${Date.now() - parallelStart}ms played=${playedSong !== null} ttsEnabled=${ttsHintEnabled}`);

    if (playedSong) {
      return playedSong;
    }

    songloft.log.warn(`[MusicCommandService] Song not found or failed to play: ${songName}`);
    await this.minaService.textToSpeech(accountId, deviceId, `未找到歌曲：${songName}`);
    return null;
  }

  private stripArtistSuffix(argument: string): string {
    return argument
      .replace(/的?(歌曲|歌儿|歌|音乐|曲子|曲|所有歌|全部歌)\s*$/u, '')
      .trim();
  }

  private async executePlayArtist(artistName: string, accountId: string, deviceId: string): Promise<PlayedSong | null> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);

    const cleanArtist = this.stripArtistSuffix(artistName);
    if (!cleanArtist) {
      songloft.log.warn('[MusicCommandService] play_artist: empty artist name after cleanup');
      return null;
    }

    pm.prepareForNewPlayback();

    try {
      await this.minaService.stopPlay(accountId, deviceId);
    } catch (e) {
      songloft.log.warn('[MusicCommandService] Failed to interrupt broadcast: ' + String(e));
    }

    if (!(await this.indexingManager.waitForReady(INDEX_READY_WAIT_MS))) {
      songloft.log.warn('[MusicCommandService] Index not ready for play_artist');
      return this.playArtistExternalFallback(cleanArtist, pm, accountId, deviceId, `未找到歌手${cleanArtist}的歌曲`);
    }

    // findSongsByArtist 只遍历歌单歌曲缓存，缓存未就绪时必然返回空、被误报成
    // 「未找到该歌手的歌曲」（songloft-org/songloft-plugin-miot#62 的同源表现）。
    await this.indexingManager.waitForPlaylistCache();

    // 全曲库匹配歌手：优先走「宿主歌手名名录 + /songs?artist= 精确过滤」（不受 max_song_index 限制），
    // 老宿主缺这条路由时自动退回索引扫描（歌单缓存 + 全曲库索引，含不属于任何歌单的独立导入歌）。
    // 两条链路都没有结果才算「本地确实没这个歌手」，才去走在线搜索。
    const fullSongs: any[] = await this.indexingManager.resolveArtistSongs(cleanArtist);

    if (fullSongs.length === 0) {
      songloft.log.warn(`[MusicCommandService] play_artist: no playable songs for "${cleanArtist}" (playlistCacheReady=${this.indexingManager.isPlaylistCacheReady()})`);
      return this.playArtistExternalFallback(cleanArtist, pm, accountId, deviceId, `未找到歌手${cleanArtist}的歌曲`);
    }

    songloft.log.info(`[MusicCommandService] play_artist: found ${fullSongs.length} songs for "${cleanArtist}"`);

    const startIndex = Math.floor(Math.random() * fullSongs.length);

    // 播放历史的 context_key 用名录命中的规范署名，与宿主歌手页一致；名录不可用则回退口令原文。
    // 这一步只查缓存中的名录（命中时通常已在 resolveArtistSongs 里拉过），不额外打宿主接口。
    const catalogCredit = await this.indexingManager.resolveArtistCredit(cleanArtist);
    const artistCredit = catalogCredit || cleanArtist;

    pm.setAnnounceOnSongChange(true);
    const ok = await pm.playWithSongs(fullSongs as any, startIndex, 'random', '歌手: ' + cleanArtist, cleanArtist, undefined, undefined, artistCredit);
    if (ok && fullSongs.length === 1) {
      // 名录里只有一首：先播本地这首，播过半且用户没切歌时再用在线搜索补同歌手歌曲。
      // 复用单曲续播钩子（懒解析直链、切歌即失效）；在线未启用时 install 内部直接跳过。
      void this.installArtistContinuation(pm, cleanArtist);
    }
    if (!ok) {
      songloft.log.error(`[MusicCommandService] play_artist failed for "${cleanArtist}"`);
      return null;
    }

    songloft.log.info(`[MusicCommandService] play_artist success: "${cleanArtist}" ${fullSongs.length} songs, start=${startIndex}`);
    const currentSong = pm.getCurrentSong();
    return {
      songName: currentSong?.title || cleanArtist,
      artist: currentSong?.artist || cleanArtist,
    };
  }

  /** 本地歌手/歌单无结果时复用歌曲点播的外部搜索与播放路径，不重复打断音箱。 */
  private async playExternalFallback(
    keyword: string,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
    failureText: string,
  ): Promise<PlayedSong | null> {
    songloft.log.warn(`[MusicCommandService] Local artist/playlist unavailable, trying external search: "${keyword}"`);
    try {
      // 歌手/歌单名称仅作 keyword，不伪装成具体歌名 hint，避免限制 topone 的候选。
      const candidate = await this.findExternalSongCandidate(keyword, null);
      if (candidate) {
        const played = await this.playSongCandidate(candidate, pm, keyword, keyword, accountId, deviceId);
        if (played) return played;
      }
    } catch (e) {
      songloft.log.warn(`[MusicCommandService] External fallback failed for "${keyword}": ${String(e)}`);
    }
    await this.minaService.textToSpeech(accountId, deviceId, failureText);
    return null;
  }

  /**
   * 本地没有该歌手时的在线兜底（歌手语义专用）：
   *   1. 内置 lxserver 歌手在线歌曲（需开 artist_queue_enabled，仅 tx/wy 支持）→ 整队播放；
   *   2. 队列不可用 / 解析失败 → 回退原「只搜 top-1 单曲」逻辑，外部 topone 源行为不变。
   */
  private async playArtistExternalFallback(
    artistName: string,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
    failureText: string,
  ): Promise<PlayedSong | null> {
    const queued = await this.tryOnlineArtistQueue(artistName, pm, accountId, deviceId);
    if (queued) return queued;
    return this.playExternalFallback(artistName, pm, accountId, deviceId, failureText);
  }

  /**
   * 用内置 lxserver 播放该歌手的多首热门歌。
   *
   * 两种形态，由「直链不入库」开关决定：
   *   - 开（'push'）：临时队列、不入库。只有前 2 首带直链，其余靠 pm 的懒解析钩子临播前补，
   *     首播等待因此从「N 首解析之和」降到「歌手搜索 + 2 首解析」的量级。
   *   - 关（'import'）：整队入库成「解析型」（plugin_entry_path + source_data），播放时宿主
   *     回调本插件 /api/music/url 现解析。曲库条目永久有效、可收藏可重播，且 dedup_key 让
   *     同一首歌只占一行；代价是首播多一次解析往返。
   */
  private async tryOnlineArtistQueue(
    artistName: string,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
  ): Promise<PlayedSong | null> {
    let enabled = false;
    let noImport = true;
    try {
      const cfg = await this.configManager.getConfig();
      enabled = cfg.lxserver?.artist_queue_enabled === true;
      noImport = cfg.external_search_no_import === true;
    } catch (e) {
      songloft.log.warn('[MusicCommandService] read artist_queue_enabled failed: ' + String(e));
      return null;
    }
    if (!enabled) return null;

    songloft.log.warn(`[MusicCommandService] No local songs for artist "${artistName}", trying lxserver artist queue`);
    const started = Date.now();
    // 歌手搜索 + artistSongs 要 2s 上下：先出一句提示，避免用户以为没反应；
    // 与搜索并行（Promise.all），提示本身不多花时间。
    const ttsTask = this.minaService
      .textToSpeech(accountId, deviceId, `正在加载歌手${artistName}的歌曲`)
      .catch((e) => { songloft.log.warn('[MusicCommandService] artist queue TTS failed: ' + String(e)); });

    const [queue] = await Promise.all([
      this.queueSearcher.searchArtistQueue(
        artistName,
        noImport ? { limit: 10, preResolve: 2 } : { limit: 10, importMode: true },
      ),
      ttsTask,
    ]);
    if (!queue || queue.items.length === 0) {
      songloft.log.warn(`[MusicCommandService] lxserver artist queue empty for "${artistName}" (${Date.now() - started}ms)`);
      return null;
    }

    return this.playOnlineQueue(queue, `歌手: ${queue.artistName}`, artistName, pm, started);
  }

  /**
   * 把在线队列（歌手/榜单共用）投放到播放器。
   *   - 'import'：整队入库成解析型，播放时宿主回调本插件 /api/music/url 现解析；
   *   - 'push'  ：临时队列不入库，曲目 url 留空，临播前由 setSongUrlResolver 钩子补（直链有 TTL）。
   */
  private async playOnlineQueue(
    queue: OnlineArtistQueue,
    label: string,
    fallbackName: string,
    pm: PlaylistManager,
    started: number,
    kind = 'artist',
  ): Promise<PlayedSong | null> {
    // 入库形态：整队写进曲库（解析型），再按真实 id 起播——收藏/已播放/重播都能正常工作。
    if (queue.mode === 'import') {
      const imported = await this.onlineSearcher.importSongs(queue.items);
      if (!imported || imported.length === 0) {
        songloft.log.warn(`[MusicCommandService] ${kind} queue import failed for "${fallbackName}"`);
        return null;
      }
      const songs: any[] = [];
      queue.items.forEach((item, index) => {
        const row = imported[index];
        if (!row || !row.id) return; // 个别条目导入失败：跳过，不影响整队
        songs.push({
          id: row.id,
          title: item.title,
          artist: item.artist,
          album: item.album || '',
          duration: item.duration || 0,
          cover_url: item.cover_url || '',
          // 解析型歌曲：url 是宿主的统一播放端点，直链在播放时才由本插件解析
          url: row.url || `/api/v1/songs/${row.id}/play`,
          type: 'remote',
        });
      });
      if (songs.length === 0) return null;

      pm.setSongUrlResolver(null); // 入库形态不需要懒解析钩子，宿主会自己解析
      pm.setAnnounceOnSongChange(true);
      const ok = await pm.playWithSongs(songs, 0, 'order', label, '', undefined, false);
      if (!ok) {
        songloft.log.warn(`[MusicCommandService] ${kind} queue (import) playback failed for "${fallbackName}"`);
        return null;
      }
      const current = pm.getCurrentSong();
      songloft.log.info(
        `[MusicCommandService] lxserver ${kind} queue (import) playing: ${kind}="${queue.artistName}" ` +
        `total=${queue.total} queue=${songs.length} firstIn=${Date.now() - started}ms`,
      );
      return {
        songId: current?.id,
        songName: current?.title || fallbackName,
        artist: current?.artist || queue.artistName,
      };
    }

    const indexOf = new Map<any, number>();
    const songs: any[] = queue.items.map((item, index) => {
      const song: any = {
        id: 0, // 不入库的临时直链：不写曲库、也不发已播放/收藏请求
        title: item.title,
        artist: item.artist,
        album: item.album || '',
        duration: item.duration || 0,
        cover_url: item.cover_url || '',
        // 曲目一律留空，起播时才向钩子取 URL：直链有签名时效（DIRECT_URL_TTL_MS），
        // 若在这里就把预解析的直链写死，用户中途长时间暂停后再播就会拿到过期链接。
        url: '',
        type: 'remote',
      };
      indexOf.set(song, index);
      return song;
    });

    pm.setSongUrlResolver(async (song) => {
      const index = indexOf.get(song);
      return index === undefined ? '' : queue.resolveUrl(index);
    });

    pm.setAnnounceOnSongChange(true);
    const ok = await pm.playWithSongs(songs, 0, 'order', label, '', undefined, false);
    if (!ok) {
      songloft.log.warn(`[MusicCommandService] lxserver ${kind} queue playback failed for "${fallbackName}"`);
      pm.setSongUrlResolver(null);
      return null;
    }

    const current = pm.getCurrentSong();
    songloft.log.info(
      `[MusicCommandService] lxserver ${kind} queue playing: ${kind}="${queue.artistName}" ` +
      `total=${queue.total} queue=${songs.length} firstIn=${Date.now() - started}ms`,
    );
    return {
      songId: current?.id,
      songName: current?.title || fallbackName,
      artist: current?.artist || queue.artistName,
    };
  }

  /** 榜单播放：说「播放热歌榜」直接整队播放该榜曲目，无需本地曲库（榜单是纯在线能力）。 */
  private async executePlayChart(
    chartName: string,
    accountId: string,
    deviceId: string,
    sourceHint?: string,
  ): Promise<PlayedSong | null> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    const cleanName = normalizeChartSpeechName(chartName
      .replace(/^的\s*/u, '')
      .replace(/的?(歌曲|歌|音乐)\s*$/u, '')
      .replace(/\s+/g, ' ')
      .trim());
    if (!cleanName) {
      songloft.log.warn('[MusicCommandService] play_chart: empty chart name');
      return null;
    }

    pm.prepareForNewPlayback();
    try {
      await this.minaService.stopPlay(accountId, deviceId);
    } catch (e) {
      songloft.log.warn('[MusicCommandService] Failed to interrupt broadcast: ' + String(e));
    }

    let noImport = true;
    try {
      const cfg = await this.configManager.getConfig();
      noImport = cfg.external_search_no_import === true;
    } catch (e) {
      songloft.log.warn('[MusicCommandService] read external_search_no_import failed: ' + String(e));
    }

    const started = Date.now();
    const ttsTask = this.minaService
      .textToSpeech(accountId, deviceId, `正在加载榜单${cleanName}`)
      .catch((e) => { songloft.log.warn('[MusicCommandService] chart queue TTS failed: ' + String(e)); });

    const [queue] = await Promise.all([
      this.queueSearcher.searchChartQueue(
        cleanName,
        noImport
          ? { limit: 20, preResolve: 2, source: sourceHint }
          : { limit: 20, importMode: true, source: sourceHint },
      ),
      ttsTask,
    ]);
    if (!queue || queue.items.length === 0) {
      songloft.log.warn(`[MusicCommandService] lxserver chart queue empty for "${cleanName}" (${Date.now() - started}ms)`);
      await this.minaService.textToSpeech(accountId, deviceId, `没找到榜单${cleanName}`);
      return null;
    }

    return this.playOnlineQueue(queue, `榜单: ${queue.artistName}`, cleanName, pm, started, 'chart');
  }

  /**
   * 播放专辑：专辑名（+ 可选歌手名消歧）→ 整张专辑曲目队列。
   * 只用内置 lxserver 的 tx/wy 专辑能力；本地曲库没有「专辑集合」概念，不做本地优先。
   */
  private async executePlayAlbum(
    albumName: string,
    artistName: string,
    accountId: string,
    deviceId: string,
  ): Promise<PlayedSong | null> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    const cleanAlbum = albumName
      .replace(/^的\s*/u, '')
      .replace(/的?(专辑|大碟|唱片)\s*$/u, '')
      .replace(/[《》「」]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const cleanArtist = artistName
      .replace(/的\s*$/u, '')
      .replace(/\s+/g, ' ')
      .trim();

    pm.prepareForNewPlayback();
    try {
      await this.minaService.stopPlay(accountId, deviceId);
    } catch (e) {
      songloft.log.warn('[MusicCommandService] Failed to interrupt broadcast: ' + String(e));
    }

    let noImport = true;
    try {
      const cfg = await this.configManager.getConfig();
      noImport = cfg.external_search_no_import === true;
    } catch (e) {
      songloft.log.warn('[MusicCommandService] read external_search_no_import failed: ' + String(e));
    }

    const started = Date.now();
    // 只有歌手、没有专辑名（语音解析常见）：不再静默失败，直接播该歌手的在线队列。
    if (!cleanAlbum) {
      songloft.log.warn(`[MusicCommandService] play_album: missing album name, fallback to artist "${cleanArtist}"`);
      if (!cleanArtist) {
        await this.minaService.textToSpeech(accountId, deviceId, '请告诉我专辑名');
        return null;
      }
      return this.playAlbumArtistFallback(cleanArtist, pm, accountId, deviceId, noImport, started);
    }

    const ttsTask = this.minaService
      .textToSpeech(accountId, deviceId, `正在加载专辑${cleanAlbum}`)
      .catch((e) => { songloft.log.warn('[MusicCommandService] album queue TTS failed: ' + String(e)); });

    const [queue] = await Promise.all([
      this.queueSearcher.searchAlbumQueue(
        cleanAlbum,
        noImport
          ? { artist: cleanArtist, limit: 30, preResolve: 2 }
          : { artist: cleanArtist, limit: 30, importMode: true },
      ),
      ttsTask,
    ]);
    if (!queue || queue.items.length === 0) {
      songloft.log.warn(`[MusicCommandService] lxserver album queue empty for "${cleanAlbum}" (${Date.now() - started}ms)`);
      await this.minaService.textToSpeech(accountId, deviceId, `没找到专辑${cleanAlbum}`);
      // 有歌手名时降级为该歌手的歌曲，别让整条口令变成没声音的静默失败。
      if (cleanArtist) {
        return this.playAlbumArtistFallback(cleanArtist, pm, accountId, deviceId, noImport, started);
      }
      return null;
    }

    return this.playOnlineQueue(queue, `专辑: ${queue.artistName}`, cleanAlbum, pm, started, 'album');
  }

  /**
   * play_album 降级：只有歌手名（或专辑没搜到）时改播该歌手的在线队列。
   * 与歌手点歌不同，这里不检查 artist_queue_enabled —— 用户已经明确要求播这位歌手的作品。
   */
  private async playAlbumArtistFallback(
    artistName: string,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
    noImport: boolean,
    started: number,
  ): Promise<PlayedSong | null> {
    const ttsTask = this.minaService
      .textToSpeech(accountId, deviceId, `正在加载歌手${artistName}的歌曲`)
      .catch((e) => { songloft.log.warn('[MusicCommandService] album fallback TTS failed: ' + String(e)); });
    const [queue] = await Promise.all([
      this.queueSearcher.searchArtistQueue(
        artistName,
        noImport ? { limit: 10, preResolve: 2 } : { limit: 10, importMode: true },
      ),
      ttsTask,
    ]);
    if (!queue || queue.items.length === 0) {
      songloft.log.warn(`[MusicCommandService] play_album fallback artist queue empty for "${artistName}"`);
      await this.minaService.textToSpeech(accountId, deviceId, `没找到歌手${artistName}的歌曲`);
      return null;
    }
    return this.playOnlineQueue(queue, `歌手: ${queue.artistName}`, artistName, pm, started);
  }

  private normalizeSearchPriority(priority: unknown): SearchPriority {
    return priority === 'local_first' || priority === 'external_first' || priority === 'parallel'
      ? priority
      : 'parallel';
  }

  private buildExternalSearchHint(songName: string, artist?: string): { title: string; artist?: string; duration?: number } | null {
    const title = songName.trim();
    if (!title) return null;
    const artistName = artist?.trim();
    return artistName ? { title, artist: artistName } : { title };
  }

  private async executePlaySongLocalFirst(
    songName: string,
    searchTerm: string,
    hint: { title: string; artist?: string; duration?: number } | null,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
  ): Promise<PlayedSong | null> {
    const local = await this.findLocalSongCandidate(searchTerm);
    if (local) {
      return await this.playSongCandidate(local, pm, searchTerm, songName, accountId, deviceId, true);
    }

    songloft.log.warn(`[MusicCommandService] Song not found locally: ${songName}, trying online search`);
    const external = await this.findExternalSongCandidate(songName, hint);
    if (!external) {
      return null;
    }
    return await this.playSongCandidate(external, pm, searchTerm, songName, accountId, deviceId, true);
  }

  private async executePlaySongExternalFirst(
    songName: string,
    searchTerm: string,
    hint: { title: string; artist?: string; duration?: number } | null,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
  ): Promise<PlayedSong | null> {
    const external = await this.findExternalSongCandidate(songName, hint);
    if (external) {
      const played = await this.playSongCandidate(external, pm, searchTerm, songName, accountId, deviceId, true);
      if (played) {
        return played;
      }
      songloft.log.warn(`[MusicCommandService] External search found result but failed to play, falling back to local: ${songName}`);
    }

    const local = await this.findLocalSongCandidate(searchTerm);
    if (!local) {
      return null;
    }
    return await this.playSongCandidate(local, pm, searchTerm, songName, accountId, deviceId, true);
  }

  /** 并行获取两端候选，按匹配分降序播放；同分优先本地，播放失败复用剩余候选。 */
  private async executePlaySongParallel(
    songName: string,
    searchTerm: string,
    hint: { title: string; artist?: string; duration?: number } | null,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
  ): Promise<PlayedSong | null> {
    // Search once per source, then compare quality before any importing or playback side effects.
    const tasks = this.pendingCandidateTasks([
      this.findLocalSongCandidate(searchTerm),
      this.findExternalSongCandidate(songName, hint),
    ]);
    const results = await Promise.all(tasks.map(task => task.promise));
    const score = (candidate: SongSearchCandidate): number => candidate.matchScore ?? (candidate.source === 'local_index'
      ? songMatchScore(searchTerm, candidate.loc.songTitle, candidate.loc.artist)
      : songMatchScore(searchTerm, candidate.song.title, candidate.song.artist));
    const candidates = results.map(result => result.candidate).filter((candidate): candidate is SongSearchCandidate => !!candidate);
    candidates.sort((a, b) => score(b) - score(a)); // Stable ties retain local preference.
    let pending = this.pendingCandidateTasks(candidates.map(candidate => Promise.resolve(candidate)));

    // 上一个试过但播放失败的源；null 表示当前这次是首选而非回落。
    let failedSource: SongSearchCandidate['source'] | null = null;

    while (pending.length > 0) {
      const race = await this.firstSuccessfulSongCandidate(pending);
      if (!race) {
        break;
      }
      pending = race.rest;

      if (failedSource === null) {
        // warn 级：这一行直接回答「为什么播的是外部搜索结果而不是本地歌曲」。
        songloft.log.warn(`[MusicCommandService] Parallel search selected source=${race.candidate.source} score=${score(race.candidate).toFixed(1)}`);
      } else {
        // warn 级：回落必须能只凭 warn 日志看出「从哪个源换到哪个源、为什么换」。插件日志
        // 默认走 info，而宿主 log level 常被设成 error/warn，导出的日志里一条插件记录都没有
        // （songloft-org/songloft-plugin-miot#62 的排查就卡在这）。
        songloft.log.warn(`[MusicCommandService] Parallel fallback: source=${failedSource} found a candidate but failed to play, retrying with source=${race.candidate.source} keyword="${songName}"`);
      }

      const played = await this.playSongCandidate(race.candidate, pm, searchTerm, songName, accountId, deviceId, true);
      if (played) {
        return played;
      }
      failedSource = race.candidate.source;
    }

    if (failedSource !== null) {
      songloft.log.warn(`[MusicCommandService] Parallel search exhausted all sources, last failed source=${failedSource} keyword="${songName}"`);
    }
    return null;
  }

  /**
   * 把搜索任务包成带 slot 的竞速单元。搜索任务自身抛异常按「无候选」处理（只 warn 不上抛），
   * 否则一个源挂掉会连带另一个源已经拿到的候选一起丢掉。
   */
  private pendingCandidateTasks(
    tasks: Array<Promise<SongSearchCandidate | null>>,
  ): PendingCandidateTask[] {
    return tasks.map((task, slot) => ({
      slot,
      promise: task
        .then(candidate => ({ slot, candidate }))
        .catch(e => {
          songloft.log.warn('[MusicCommandService] Search task failed: ' + String(e));
          return { slot, candidate: null as SongSearchCandidate | null };
        }),
    }));
  }

  /**
   * 竞速取一个可用候选，并把尚未 settle 的其余任务随结果交回调用方（供播放失败时回落）。
   *
   * 不做成 async generator「按 settle 顺序逐个 yield」：URL 体检判死的候选是要**丢弃**而不是
   * yield 的（一次调用可能吃掉多个 settle），生成器表达这段就得把体检逻辑漏到调用方；
   * 而且 async generator 依赖 Symbol.asyncIterator，QuickJS 沙盒里不值得为此赌一把。
   * 传入/返回同一种 PendingCandidateTask[] 则可被反复调用，控制流全留在调用方一个 while 里。
   */
  private async firstSuccessfulSongCandidate(
    tasks: PendingCandidateTask[],
  ): Promise<SongCandidateRaceResult | null> {
    let pending = tasks;

    while (pending.length > 0) {
      const settled = await Promise.race(pending.map(p => p.promise));
      const rest = pending.filter(p => p.slot !== settled.slot);
      if (settled.candidate) {
        if (await this.isCandidateUrlHealthy(settled.candidate)) {
          return { candidate: settled.candidate, rest };
        }
        // URL 不健康：有其他候选在跑则继续等，没有则死马当活马医
        if (rest.length === 0) {
          songloft.log.warn(`[MusicCommandService] Candidate ${settled.candidate.source} URL unhealthy, no fallback available, will try anyway`);
          return { candidate: settled.candidate, rest };
        }
        songloft.log.warn(`[MusicCommandService] Candidate ${settled.candidate.source} URL unhealthy, waiting for other sources`);
      }
      pending = rest;
    }

    return null;
  }

  /**
   * 检查候选歌曲的 URL 是否有效——只对**外部直链**做，防止过期链接推送给音箱。
   * 本地索引歌曲（local_index）与指向自家服务端的 URL 都直接放行。
   *
   * 这个函数以前恒定返回 false，是「响应优先总是播外部搜索结果」的直接原因
   * （songloft-org/songloft-plugin-miot#62）。三个坑按顺序记下来，别再踩回去：
   *
   * 1. 不要用 AbortController：QuickJS 沙盒里没有这个全局（宿主 polyfill 只提供 fetch /
   *    setTimeout / URL 等，见 internal/jsruntime/polyfill.go）。`new AbortController()` 会抛
   *    ReferenceError，被本函数的 catch 吞掉后**恒定返回 false**，于是并行搜歌里每个
   *    remote_song 候选都被判死，不做体检的外部搜索结果无条件胜出。改用
   *    X-Fetch-Timeout-Ms 头 + Promise.race，与 online_searcher.ts 的带超时 fetch 同一套写法。
   *
   * 2. 不要探测自家服务端的 URL。后端 MarshalJSON 对所有类型都输出相对路径
   *    `/api/v1/songs/{id}/play`，所以库里的歌**永远**走这一支，探它有两个害处：
   *    - 未缓存的网络歌曲上，`Range: bytes=0-0` 会命中服务端的 206 分支并触发
   *      `go onCacheMiss()`（internal/handlers/proxy.go:388），把整首歌后台下载完——
   *      哪怕这个候选最终落败、这首歌根本没播；
   *    - 竞速是 await 体检的，慢源会把整整 3 秒加到语音响应延迟上。
   *    自家服务端能不能出声，交给真正播放时判断（playCurrent 失败会返回 false）。
   *
   * 3. 若将来真要探测，探针必须走本机 API 地址（getHostAPIBaseUrl）而不是给音箱用的
   *    server_host——外网部署下后者是一次 hairpin NAT 出网回环，容易失败或超过预算。
   *    并且探针不能带 format=mp3 / normalize=1，那会让服务端为一次探针启动 ffmpeg 冷启动。
   */
  private async isCandidateUrlHealthy(candidate: SongSearchCandidate): Promise<boolean> {
    if (candidate.source !== 'remote_song') return true;

    const rawUrl = candidate.song.url || '';
    if (!rawUrl) return false;

    // 指向自家服务端的相对路径：不探测，直接放行（见上面第 2 条）。
    if (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://')) {
      return true;
    }

    const started = Date.now();
    try {
      const resp = await Promise.race([
        fetch(rawUrl, {
          method: 'GET',
          headers: { Range: 'bytes=0-0', 'X-Fetch-Timeout-Ms': String(URL_HEALTH_CHECK_TIMEOUT_MS) },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('probe timeout')), URL_HEALTH_CHECK_TIMEOUT_MS)),
      ]);
      const ok = resp.ok || resp.status === 206;
      if (!ok) {
        songloft.log.warn(`[MusicCommandService] 外部直链体检不通过 status=${resp.status} (${Date.now() - started}ms): ${rawUrl.slice(0, 80)}`);
      }
      return ok;
    } catch (e) {
      // 外部直链超时/网络错就判死——本检查的原意就是防过期直链。
      songloft.log.warn(`[MusicCommandService] 外部直链体检异常 (${Date.now() - started}ms): ${String(e)} → 判为不健康`);
      return false;
    }
  }

  private async findLocalSongCandidate(searchTerm: string): Promise<SongSearchCandidate | null> {
    if (!(await this.indexingManager.waitForReady(INDEX_READY_WAIT_MS))) {
      songloft.log.warn('[MusicCommandService] Song index not ready after wait, skip local search');
      return null;
    }

    // 从索引中模糊匹配歌曲，获取歌单ID和歌曲索引（使用预加载缓存，纯内存操作）
    songloft.log.info(`[MusicCommandService] Searching local song: "${searchTerm}"`);
    const threshold = normalizeSongMatchThreshold((await this.configManager.getConfig()).song_match_threshold);
    this.traceSearch?.(`本地搜索：${searchTerm}`);
    const loc = await this.indexingManager.findSongByName(searchTerm, threshold);
    if (loc) {
      this.traceSearch?.(`本地命中：${loc.songTitle} / ${loc.artist}`);
      return { source: 'local_index', loc };
    }

    // 尝试查找独立远程歌曲（不在任何歌单中的外部导入歌曲）
    const standalone = await this.indexingManager.findStandaloneSongByName(searchTerm, threshold);
    if (standalone) {
      return { source: 'remote_song', song: standalone };
    }

    // 仅原始查询两条路径都未命中后尝试；分别验证歌手与标题，不能只删掉“的”。
    for (const candidate of artistTitleQueries(searchTerm)) {
      this.traceSearch?.(`原始查询未命中，拆分歌手：${candidate.artist}；歌名：${candidate.title}`);
      const query = `${candidate.title} ${candidate.artist}`;
      const match = await this.indexingManager.findSongByName(query, threshold);
      if (match && songMatchScore(candidate.title, match.songTitle, '') >= threshold &&
          songMatchScore(candidate.artist, '', match.artist) >= threshold) {
        this.traceSearch?.(`本地命中：${match.songTitle} / ${match.artist}`);
        return { source: 'local_index', loc: match, searchTerm: query, matchScore: songMatchScore(query, match.songTitle, match.artist) };
      }
      const remote = await this.indexingManager.findStandaloneSongByName(query, threshold);
      if (remote && songMatchScore(candidate.title, remote.title, '') >= threshold &&
          songMatchScore(candidate.artist, '', remote.artist) >= threshold) {
        this.traceSearch?.(`独立歌曲命中：${remote.title} / ${remote.artist}`);
        return { source: 'remote_song', song: remote, matchScore: songMatchScore(query, remote.title, remote.artist) };
      }
    }
    this.traceSearch?.('本地曲库未命中');
    return null;
  }

  private async findExternalSongCandidate(
    songName: string,
    hint: { title: string; artist?: string; duration?: number } | null,
  ): Promise<SongSearchCandidate | null> {
    if (!(await this.onlineSearcher.isExternalSearchConfigured())) {
      songloft.log.info('[MusicCommandService] External search not configured, skip online search');
      return null;
    }

    this.traceSearch?.(`进入在线搜索：${songName}（按搜索优先级或本地未命中）`);
    const song = await this.onlineSearcher.search(songName, hint);
    if (!song) {
      songloft.log.warn(`[MusicCommandService] Online search missed for: ${songName}`);
      return null;
    }

    // Only song requests have a title hint. Artist/playlist fallbacks retain their own semantics.
    if (hint) {
      const query = hint.artist ? `${hint.artist} ${hint.title}` : hint.title;
      const score = songMatchScore(query, song.title, song.artist);
      const threshold = normalizeSongMatchThreshold((await this.configManager.getConfig()).song_match_threshold);
      songloft.log.info(`[MusicCommandService] External candidate "${song.title}" score=${score.toFixed(1)} threshold=${threshold}`);
      if (score <= 0 || score < threshold) return null;
    }
    return { source: 'external_search', song };
  }

  private async playSongCandidate(
    candidate: SongSearchCandidate,
    pm: PlaylistManager,
    searchTerm: string,
    requestedSongName: string,
    accountId: string,
    deviceId: string,
    /** 显式点歌链路：本地命中也要走单曲歌手队列，保证播完续播同歌手歌曲。 */
    allowArtistQueue = false,
  ): Promise<PlayedSong | null> {
    pm.setAnnounceOnSongChange(true);

    switch (candidate.source) {
      case 'local_index': {
        if (allowArtistQueue && (candidate.loc.artist || '').trim()) {
          const playedStandalone = await this.playLocalIndexedSongAsStandalone(candidate.loc, pm);
          if (playedStandalone) return playedStandalone;
        }
        const playedLoc = await this.playIndexedSong(candidate.loc, pm, candidate.searchTerm ?? searchTerm, requestedSongName);
        return playedLoc ? this.playedSongFromLocation(playedLoc) : null;
      }
      case 'remote_song': {
        const played = await this.playStandaloneSong(candidate.song, pm);
        return played ? {
          songId: candidate.song.id,
          songName: candidate.song.title,
          artist: candidate.song.artist,
        } : null;
      }
      case 'external_search': {
        // 外部搜索播放成功后，由 playSearchResult 增量把这首歌加入索引（见 addImportedSong），
        // 后续可直接本地命中，无需为一首独立远程歌曲重建全部歌单缓存。
        // 传入 pm：若已配置导入歌单，接管为完整歌单播放，播完自动续播（issue #53）。
        const played = await this.onlineSearcher.playSearchResult(
          candidate.song, accountId, deviceId, this.minaService, this.indexingManager, pm,
        );
        if (played) {
          // playSearchResult 内部直接调 pm.playStandaloneSong，不会经过 playStandaloneSong 的
          // 续播装配：这里补装。整队接管（配置了导入歌单）时队列不止一首，交给宿主自动续播。
          // 桩对象可能没有 getTotalSongs，保守按单曲处理即可（装不上钩子也不会影响播放）。
          const total = typeof pm.getTotalSongs === 'function' ? pm.getTotalSongs() : 1;
          if (total === 1 && (candidate.song.artist || '').trim()) {
            void this.installArtistContinuation(pm, (candidate.song.artist || '').trim());
          }
          return {
            songName: candidate.song.title,
            artist: candidate.song.artist || '',
          };
        }
        return null;
      }
    }
  }

  private playedSongFromLocation(loc: SongLocation): PlayedSong {
    return {
      songId: loc.songId,
      songName: loc.songTitle,
      artist: loc.artist,
      playlistId: loc.playlistId,
      playlistName: loc.playlistName,
      songIndex: loc.songIndex,
    };
  }

  /**
   * 口令点歌命中本地索引时，改成临时单曲歌手队列播放。
   *
   * 原来的 playIndexedSong 会按命中歌单位置整队播放：点「冻结」落在「口令搜索」最后一首，
   * 播完就没有下一首，同歌手续播钩子（只认临时单曲队列）也不会装。这里先按 id 取回完整
   * 歌曲，交给 playStandaloneSong 组「命中歌曲 + 曲库同歌手歌曲」的临时队列；本地没有同
   * 歌手歌曲时，它还会补装在线续播钩子。取歌失败或不可播时回退到原来的歌单播放。
   */
  private async playLocalIndexedSongAsStandalone(
    loc: SongLocation,
    pm: PlaylistManager,
  ): Promise<PlayedSong | null> {
    const artist = (loc.artist || '').trim();
    if (!loc.songId || !artist) return null;
    try {
      const song: any = await songloft.songs.getById(loc.songId);
      if (!song || !song.url) {
        songloft.log.warn(`[MusicCommandService] Indexed song not playable standalone id=${loc.songId}`);
        return null;
      }
      const standalone: StandaloneSongCandidate = {
        id: song.id ?? loc.songId,
        url: song.url,
        title: song.title || loc.songTitle,
        artist: song.artist || artist,
        album: song.album,
        type: song.type,
        duration: song.duration,
      };
      const played = await this.playStandaloneSong(standalone, pm);
      if (!played) return null;
      songloft.log.info(`[MusicCommandService] Local song uses artist queue: "${standalone.title}" - ${standalone.artist} id=${standalone.id}`);
      return {
        songId: standalone.id,
        songName: standalone.title,
        artist: standalone.artist,
      };
    } catch (e) {
      songloft.log.warn(`[MusicCommandService] Build standalone from indexed song failed id=${loc.songId}: ${String(e)}`);
      return null;
    }
  }

  /**
   * 给临时单曲队列挂上「播过半补同歌手在线歌曲」的钩子。
   *
   * 只看内置 lxserver 是否真正可用（enabled + 配了地址）：没启用在线就什么都不做；
   * 启用后无论是在线搜到的单曲还是曲库里的本地单曲，都走在线搜索补同歌手歌曲。
   * 不复用 artist_queue_enabled —— 那个开关只管「歌手口令整队播放」，与续播无关。
   * 补歌走懒解析：钩子返回 url 留空的临时曲目，并为每首登记逐曲解析器，临播前才取直链
   * （签名链接有 TTL）。在线搜索/解析失败一律静默返回空，manager 保持原单曲播放不变。
   */
  private async installArtistContinuation(pm: PlaylistManager, artist: string): Promise<void> {
    const seedSong = pm.getCurrentSong?.();
    let onlineReady = false;
    try {
      const lx = (await this.configManager.getConfig()).lxserver;
      onlineReady = lx?.enabled === true && String(lx?.host || '').trim() !== '';
    } catch (e) {
      songloft.log.warn('[MusicCommandService] read lxserver config for continuation failed: ' + String(e));
    }
    // 读配置期间用户可能已点播新歌：此时不能再给新队列装上旧歌的钩子。
    if (pm.getCurrentSong?.() !== seedSong) return;
    // 换新队列时 PlaylistManager 自己会清钩子，这里不必（也不该对测试桩）主动写 null。
    if (!onlineReady || !artist || typeof pm.setArtistContinuationHook !== 'function') return;

    pm.setArtistContinuationHook(async (name, alive) => {
      const queue = await this.queueSearcher.searchArtistQueue(name, { limit: 10, preResolve: 0 });
      if (!alive() || !queue || queue.items.length === 0) return [];
      const songs: any[] = queue.items.map((item) => ({
        id: 0,
        title: item.title,
        artist: item.artist || name,
        album: item.album || '',
        duration: item.duration || 0,
        cover_url: item.cover_url || '',
        url: '', // 临播前才解析；签名直链有 TTL
        type: 'remote',
      }));
      songs.forEach((song, index) => {
        pm.registerSongUrlResolver(song, () => queue.resolveUrl(index));
      });
      return songs;
    });
  }

  /**
   * 播放一首独立歌曲（不在任何歌单里）。
   *
   * 交给 PlaylistManager 建立「点播歌曲在前」的临时歌手列表——playCurrent 已经把
   * 「读 config 拿 force_mp3/normalize → 构 URL → 分组扇出 → 注册切歌定时器 → 预热 → 更新
   * 播放状态」全做了。旧实现手写直推，漏掉 force_mp3 后音箱拿到不能解码的流就亮灯不出声
   * （songloft-org/songloft-plugin-miot#62），也不注册定时器、网页端看不到在播什么。
   */
  private async playStandaloneSong(
    standalone: StandaloneSongCandidate,
    pm: PlaylistManager,
  ): Promise<boolean> {
    const ok = await pm.playStandaloneSong(standalone as any, this.indexingManager);
    if (!ok) {
      songloft.log.error('[MusicCommandService] Failed to play standalone song: ' + standalone.title + ' - ' + standalone.artist);
      return false;
    }

    // 只有在本地没组到同歌手队列（临时队列仅一首）时，过半补歌才有意义。
    if (pm.getTotalSongs() === 1 && standalone.type !== 'radio' && (standalone.artist || '').trim()) {
      void this.installArtistContinuation(pm, (standalone.artist || '').trim());
    } else {
      pm.setArtistContinuationHook(null);
    }

    songloft.log.info(`[MusicCommandService] 独立歌曲接入临时歌手队列: "${standalone.title}" - ${standalone.artist} id=${standalone.id} type=${standalone.type}`);
    return true;
  }

  private async playIndexedSong(
    loc: SongLocation,
    pm: PlaylistManager,
    searchTerm: string,
    requestedSongName: string,
  ): Promise<SongLocation | null> {
    songloft.log.info(`[MusicCommandService] Matched song: ${loc.songTitle} - ${loc.artist} playlist="${loc.playlistName}" playlistId=${loc.playlistId} songIndex=${loc.songIndex}`);

    // 按 songId 定位播放：songIndex 来自缓存快照，歌单增删歌曲后会错位（#420）；
    // songId 是稳定标识，playPlaylistFromSong 在重新加载歌单后按 ID 精确定位。
    const ok = loc.songId
      ? await pm.playPlaylistFromSong(loc.playlistId, loc.songId, undefined, loc.songIndex)
      : await pm.play(loc.playlistId, loc.songIndex);
    if (ok) {
      songloft.log.info(`[MusicCommandService] Play song success: ${loc.songTitle} playlist="${loc.playlistName}" index=${loc.songIndex}`);
      return loc;
    }

    // 播放失败且因歌单 ID 已失效（扫描后 auto-create 歌单 ID 变化）：刷新索引后重试一次
    if (pm.isLastPlayNotFound()) {
      songloft.log.warn(`[MusicCommandService] Stale playlist ID ${loc.playlistId}, refreshing index and retrying`);
      await this.indexingManager.refresh();
      const threshold = normalizeSongMatchThreshold((await this.configManager.getConfig()).song_match_threshold);
      const newLoc = await this.indexingManager.findSongByName(searchTerm, threshold);
      if (newLoc) {
        songloft.log.info(`[MusicCommandService] Re-matched after refresh: ${newLoc.songTitle} playlist="${newLoc.playlistName}" playlistId=${newLoc.playlistId} songIndex=${newLoc.songIndex}`);
        const retryOk = newLoc.songId
          ? await pm.playPlaylistFromSong(newLoc.playlistId, newLoc.songId, undefined, newLoc.songIndex)
          : await pm.play(newLoc.playlistId, newLoc.songIndex);
        if (retryOk) {
          songloft.log.info(`[MusicCommandService] Retry play song success: ${newLoc.songTitle}`);
          return newLoc;
        }
      }
      songloft.log.error(`[MusicCommandService] Retry play song failed after index refresh: ${requestedSongName}`);
      return null;
    }

    songloft.log.error(`[MusicCommandService] Play song failed: ${loc.songTitle}`);
    return null;
  }

  /**
   * 执行设置播放模式
   * @param modeParam - 播放模式参数（来自 command.param 或 argument）
   */
  private async executeSetPlayMode(accountId: string, deviceId: string, modeParam: string): Promise<void> {
    if (!modeParam) {
      songloft.log.warn('[MusicCommandService] Set play mode: missing mode param');
      return;
    }

    // 尝试从参数中提取播放模式
    const modeMap: Record<string, PlayMode> = {
      '顺序': 'order',
      '顺序播放': 'order',
      '随机': 'random',
      '随机播放': 'random',
      '单曲循环': 'single',
      '单曲': 'single',
      '单曲播放': 'singlePlay',
      '只播放这首': 'singlePlay',
      '播完这首停止': 'singlePlay',
      '列表循环': 'loop',
      '循环': 'loop',
      'order': 'order',
      'random': 'random',
      'single': 'single',
      'singlePlay': 'singlePlay',
      'single_play': 'singlePlay',
      'loop': 'loop',
    };

    const playMode = modeMap[modeParam];
    if (!playMode) {
      songloft.log.warn(`[MusicCommandService] Unknown play mode: ${modeParam}`);
      return;
    }

    // 用 getOrCreate 解析到（分组则为共享）manager，保证分组下模式落到共享 manager 及其主设备配置，
    // 不会误写到非主成员的配置而丢失。
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    await pm.setPlayMode(playMode);


    songloft.log.info(`[MusicCommandService] Play mode set to: ${playMode}`);
  }

  /**
   * 执行下一首
   */
  private async executeNext(accountId: string, deviceId: string): Promise<void> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    // 设备回拨检测到「下一首」时已经推进过一次；迟到的云端口令不能再跳一首。
    // 只在刚自动推进过的短窗口内消费，且只消费一次。
    if (pm.consumeVoiceRestartAdvance?.()) {
      songloft.log.info('[MusicCommandService] Next song already applied by device restart detection, skipping late command');
      return;
    }
    pm.setAnnounceOnSongChange(true);
    const ok = await pm.next();
    if (ok) {
      songloft.log.info(`[MusicCommandService] Next song success`);
    } else {
      songloft.log.warn(`[MusicCommandService] Next song failed or no next`);
    }
  }

  /**
   * 执行上一首
   */
  private async executePrevious(accountId: string, deviceId: string): Promise<void> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    pm.setAnnounceOnSongChange(true);
    const ok = await pm.previous();
    if (ok) {
      songloft.log.info(`[MusicCommandService] Previous song success`);
    } else {
      songloft.log.warn(`[MusicCommandService] Previous song failed or no previous`);
    }
  }

  /**
   * 执行停止播放
   */
  private async executeStop(accountId: string, deviceId: string): Promise<void> {
    this.cancelPendingResume(accountId, deviceId);
    // 主动停止时清除 sleep timer
    this.cancelSleepTimer(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    await pm.stop();
    songloft.log.info(`[MusicCommandService] Playback stopped`);
  }

  /**
   * 恢复播放：paused/playing(voice suspended) 走 resumePlayback，
   * stopped 且有歌单走 playCurrent 重推当前歌曲（与 POST /player/toggle 同策略）。
   */
  private async executeResume(accountId: string, deviceId: string): Promise<void> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    if (!pm || !pm.hasPlaylist()) {
      songloft.log.warn('[MusicCommandService] Resume: no playlist loaded');
      await this.minaService.textToSpeech(accountId, deviceId, '没有正在播放的内容');
      return;
    }

    const status = pm.getStatus();

    if (status.state === 'paused' || status.state === 'playing') {
      const ok = await pm.resumePlayback();
      if (ok) {
        songloft.log.info('[MusicCommandService] Playback resumed');
        return;
      }
    }

    if (status.state === 'stopped' || status.state === 'paused') {
      pm.setAnnounceOnSongChange(false);
      const position = status.state === 'stopped'
        ? await pm.getSavedPositionForCurrentSong()
        : 0;
      const ok = await pm.replayCurrent(position);
      if (ok) {
        songloft.log.info('[MusicCommandService] Playback restarted from current song');
        return;
      }
    }

    songloft.log.warn('[MusicCommandService] Resume failed');
    await this.minaService.textToSpeech(accountId, deviceId, '恢复播放失败');
  }

  /**
   * 执行收藏/取消收藏当前歌曲
   */
  private async executeFavorite(accountId: string, deviceId: string, action: string): Promise<void> {
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    const song = pm?.getCurrentSong();
    if (!song) {
      songloft.log.warn('[MusicCommandService] Favorite: no song playing');
      await this.minaService.textToSpeech(accountId, deviceId, '当前没有播放歌曲');
      return;
    }

    try {
      const playlists = await songloft.playlists.list();
      const favPlaylist = findFavoritesPlaylist(playlists);
      if (!favPlaylist) {
        songloft.log.warn('[MusicCommandService] Favorite: built-in favorites playlist not found');
        await this.minaService.textToSpeech(accountId, deviceId, '未找到收藏歌单');
        return;
      }

      const songTitle = song.title || '未知歌曲';
      if (action === 'remove') {
        await songloft.playlists.removeSongs(favPlaylist.id, [song.id]);
        songloft.log.info(`[MusicCommandService] Unfavorited: ${songTitle} (id=${song.id})`);
        await this.minaService.textToSpeech(accountId, deviceId, `已取消收藏${songTitle}`);
      } else {
        await songloft.playlists.addSongs(favPlaylist.id, [song.id]);
        songloft.log.info(`[MusicCommandService] Favorited: ${songTitle} (id=${song.id})`);
        await this.minaService.textToSpeech(accountId, deviceId, `已收藏${songTitle}`);
      }
    } catch (e) {
      songloft.log.error(`[MusicCommandService] Favorite failed: ${String(e)}`);
      await this.minaService.textToSpeech(accountId, deviceId, '收藏操作失败');
    }
  }

  /** 关闭整点续播配置后，立即作废所有设备的恢复任务。 */
  cancelHourlyResumes(): void {
    this.playlistManagerMap.cancelHourlyResumes();
  }

  private voiceResume?: VoiceResumeCoordinator;
  private getVoiceResume(): VoiceResumeCoordinator {
    return this.voiceResume ||= new VoiceResumeCoordinator(this.configManager, this.minaService, () => this.enabled);
  }
  cancelPendingResume(accountId?: string, deviceId?: string): void { this.getVoiceResume().cancel(accountId, deviceId); }
  private scheduleSmartResume(pm: PlaylistManager, accountId: string, deviceId: string): void { this.getVoiceResume().schedule(pm, accountId, deviceId); }

  /**
   * 搜索前打断音箱正在播报的语音，可选播 TTS 提示
   */
  private async interruptBroadcast(accountId: string, deviceId: string): Promise<void> {
    songloft.log.info('[MusicCommandService] Interrupting speaker broadcast before search');
    try {
      await this.minaService.stopPlay(accountId, deviceId);
    } catch (e) {
      songloft.log.warn('[MusicCommandService] Failed to interrupt broadcast: ' + String(e));
    }

    const config = await this.configManager.getConfig();
    if (config.interrupt_tts_hint_enabled) {
      const text = config.interrupt_tts_hint_text || '正在搜索，请稍候';
      try {
        await new Promise(resolve => setTimeout(resolve, 300));
        await this.minaService.textToSpeech(accountId, deviceId, text);
      } catch (e) {
        songloft.log.warn('[MusicCommandService] Failed to play TTS hint: ' + String(e));
      }
    }
  }

  // ===== 辅助方法 =====

  /**
   * 从设备ID反查 accountId
   * 遍历所有账号的设备列表，找到包含该 deviceId 的账号
   */
  private async findAccountForDevice(deviceId: string): Promise<string | null> {
    const accounts = await this.accountManager.getAccounts();
    for (const acc of accounts) {
      const devices = await this.configManager.getDevices(acc.id);
      if (devices.some(d => d.device_id === deviceId)) {
        return acc.id;
      }
    }
    return null;
  }

  // ===== SleepTimer 相关方法 =====

  /** 定时控制只改停止计划；播报前保护当前流，播报后交给现有协调器确认续播。 */
  private async withSleepTimerResume(accountId: string, deviceId: string, execute: () => Promise<void>, current?: () => boolean): Promise<void> {
    if (current?.() === false) return;
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    const wasPlaying = pm?.isPlaying() ?? false;
    if (wasPlaying) pm!.suspendForVoiceInteraction();
    const revision = wasPlaying ? pm!.getPlaybackRevision() : undefined;
    try {
      await execute();
    } finally {
      // 到期停止、新暂停/切歌或新对话优先；TTS 失败仍需恢复被唤醒打断的歌曲。
      if (wasPlaying && pm && this.enabled && current?.() !== false && pm.isPlaying() && pm.getPlaybackRevision() === revision) {
        this.scheduleSmartResume(pm, accountId, deviceId);
      }
    }
  }

  private async confirmSleepTime(accountId: string, deviceId: string, minutes: number, nativeReply = ''): Promise<void> {
    // 只复用明确且参数相同的原生确认。复合时长、失败或不明回答仍由插件确认。
    const confirmed = nativeReply.trim().match(/^(?:好的?|没问题)[，,\s]*([0-9零一二两三四五六七八九十百千半个.]+(?:小时|分钟))后(?:我会|将会|将|会)?(?:自动)?(?:停止|暂停|关闭)播放[。！!\s]*$/);
    if (confirmed && parseTimeDuration(confirmed[1]) === minutes) {
      songloft.log.info('[MusicCommandService] [SleepTimer] Native confirmation matches; skipping duplicate TTS');
      return;
    }
    const desc = minutes >= 60
      ? (minutes % 60 === 0 ? `${minutes / 60}小时` : `${Math.floor(minutes / 60)}小时${minutes % 60}分钟`)
      : `${minutes}分钟`;
    await this.minaService.textToSpeech(accountId, deviceId, `好的，${desc}后将停止播放`);
  }

  private setupSleepTimer(accountId: string, deviceId: string, mode: 'time' | 'songs', value: number): void { this.setSleepTimer(accountId, deviceId, mode, value); }

  /**
   * 规则匹配路径：从原始 query 中提取时间/曲目参数并设置定时器
   * @param query 原始语音文本（如 "30分钟后停止播放"、"再听3首后停"）
   */
  private async executeSleepTimer(query: string, accountId: string, deviceId: string, nativeReply?: string): Promise<void> {
    const mode = detectSleepTimerMode(query);
    if (!mode) {
      songloft.log.warn(`[MusicCommandService] [SleepTimer] 无法识别定时模式 query="${query}"`);
      await this.minaService.textToSpeech(accountId, deviceId, '抱歉，无法识别定时时间');
      return;
    }

    if (mode === 'songs') {
      const count = parseSongsCount(query);
      if (count <= 0) {
        songloft.log.warn(`[MusicCommandService] [SleepTimer] 无法解析曲目数 query="${query}"`);
        await this.minaService.textToSpeech(accountId, deviceId, '抱歉，无法识别曲目数');
        return;
      }
      this.setupSleepTimer(accountId, deviceId, 'songs', count);
      songloft.log.info(`[MusicCommandService] [SleepTimer] 设置曲目定时: ${count}首后停止`);
      await this.minaService.textToSpeech(accountId, deviceId, `好的，再播${count}首后将停止播放`);
    } else {
      const minutes = parseTimeDuration(query);
      if (minutes <= 0) {
        songloft.log.warn(`[MusicCommandService] [SleepTimer] 无法解析时间 query="${query}"`);
        await this.minaService.textToSpeech(accountId, deviceId, '抱歉，无法识别定时时间');
        return;
      }
      this.setupSleepTimer(accountId, deviceId, 'time', minutes);
      songloft.log.info(`[MusicCommandService] [SleepTimer] 设置时间定时: ${minutes}分钟后停止`);
      await this.confirmSleepTime(accountId, deviceId, minutes, nativeReply);
    }
  }

  /**
   * AI 分析路径：从 AI 结果中提取参数并设置定时器
   */
  private async executeSleepTimerFromAI(result: AIAnalysisResult, accountId: string, deviceId: string, nativeReply?: string): Promise<void> {
    const { duration, songs_count } = result.params;

    if (songs_count && songs_count > 0) {
      this.setupSleepTimer(accountId, deviceId, 'songs', songs_count);
      songloft.log.info(`[MusicCommandService] [SleepTimer] [AI] 设置曲目定时: ${songs_count}首后停止`);
      await this.minaService.textToSpeech(accountId, deviceId, `好的，再播${songs_count}首后将停止播放`);
    } else if (duration && duration > 0) {
      this.setupSleepTimer(accountId, deviceId, 'time', duration);
      songloft.log.info(`[MusicCommandService] [SleepTimer] [AI] 设置时间定时: ${duration}分钟后停止`);
      await this.confirmSleepTime(accountId, deviceId, duration, nativeReply);
    } else {
      songloft.log.warn(`[MusicCommandService] [SleepTimer] [AI] 参数无效: ${JSON.stringify(result.params)}`);
      await this.minaService.textToSpeech(accountId, deviceId, '抱歉，无法识别定时时间');
    }
  }

  /**
   * 取消定时器
   */
  private async executeCancelSleepTimer(accountId: string, deviceId: string): Promise<void> {
    if (this.cancelSleepTimer(accountId, deviceId)) {
      songloft.log.info(`[MusicCommandService] [SleepTimer] 已取消定时停止`);
      await this.minaService.textToSpeech(accountId, deviceId, '已取消定时停止');
    } else {
      await this.minaService.textToSpeech(accountId, deviceId, '当前没有定时任务');
    }
  }

  /**
   * 查询定时器剩余
   */
  private async executeQuerySleepTimer(accountId: string, deviceId: string): Promise<void> {
    const state = this.getSleepTimers().get(accountId, deviceId);
    if (state.active) {
      const text = formatRemaining({ ...state, mode: state.mode as 'time' | 'songs', startedAt: 0 });
      await this.minaService.textToSpeech(accountId, deviceId, text);
    } else {
      await this.minaService.textToSpeech(accountId, deviceId, '当前没有定时任务');
    }
  }

}

// 音量口令已从插件移除：音量是音响端原生处理的通用设备控制，插件既不解析也不下发。
// 网页音量条、定时任务里的显式音量设置仍走各自的接口，不受此影响。
// 若将来需要恢复语音调音量，从 git 历史取回 executeSetVolume 及 extractNumber / parseChineseNumber 即可。
