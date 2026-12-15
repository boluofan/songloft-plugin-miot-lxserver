// MIoT 智能音箱插件 - AI 口令分析器
// 使用 LLM 泛化分析用户语音指令，提取操作类型和参数

/// <reference types="@songloft/plugin-sdk" />

import type { AIConfig, AIAnalysisResult, VoiceCommand } from '../types';
import { aiChatCompletionsUrl } from '../utils/ai_url';
import { requestAI } from '../utils/ai_request';
import { aiRequestHeaders } from '../utils/ai_headers';
import { canDisableDashScopeThinking } from '../utils/ai_thinking';
import { hasSleepTimerIntent, hasTimerDelay, shouldIgnoreTimerRequest } from './timer_intent';

const AI_ACTIONS = {
  play_song: 'name(歌曲名), artist(歌手名)',
  play_artist: 'artist(歌手名)',
  play_album: 'name(专辑名), artist(可选，歌手名)',
  play_chart: 'chart(榜单名)，source(可选，仅当用户点名平台时填 kw/kg/tx/wy/mg 之一)',
  play_playlist: 'playlist(歌单名)',
  play_index: 'index(整数,从1起,跳到当前歌单的第N首)',
  set_play_mode: 'mode=order|random|single|loop|singlePlay(播放模式，singlePlay 表示当前歌曲播完停止)',
  favorite: 'action=add|remove(收藏/取消收藏当前歌曲)',
  sleep_timer: 'duration(分钟数,整数)或songs_count(曲目数,整数)，两者只填一个。定时停止播放。',
  cancel_sleep_timer: '取消定时停止播放',
  query_sleep_timer: '查询定时停止播放的剩余时间',
  resume: '继续/恢复播放',
  next: '下一首',
  previous: '上一首',
  stop: '立即停止或暂停播放',
};

/** AI System Prompt */
const AI_SYSTEM_PROMPT = `从指令中提取出操作和音乐信息，返回JSON：{"action":"...","params":{...},"confidence":"high|medium|low"}

行为和参数（只允许使用以下参数，不要自定义新字段）：
- play_song: name(歌曲名), artist(歌手名)
- play_artist: artist(歌手名)
- play_album: name(专辑名), artist(可选，歌手名。用户提到歌手/演唱者时填，用于同名专辑消歧)
- play_chart: chart(榜单名，如热歌榜/飙升榜/新歌榜；用户说"排行榜"而未指明具体榜时用"热歌榜")，source(可选，仅当用户点名平台时填 kw/kg/tx/wy/mg 之一；未点名则不填)
- play_playlist: playlist(歌单名)
- play_index: index(整数,从1起,跳到当前歌单的第N首)
- set_play_mode: mode=order|random|single|loop|singlePlay(播放模式，singlePlay 表示当前歌曲播完停止)
- favorite: action=add|remove(收藏/取消收藏当前歌曲)
- sleep_timer: duration(分钟数,整数)或songs_count(曲目数,整数)，两者只填一个。定时停止播放。
- cancel_sleep_timer: 取消定时停止
- query_sleep_timer: 查询定时剩余时间
- resume: 继续/恢复播放
- next/previous/stop
- unknown: 非音乐口令或无法确定音乐意图，params={}

规则：
1. "XX的YY"中XX是歌手名则artist=XX,name=YY，否则整句为歌名（如"你的答案"→name）
2. 多歌手用逗号分隔。如"林俊杰、金莎的被风吹过的夏天"→name="被风吹过的夏天",artist="林俊杰,金莎"
3. 翻唱以演唱者（翻唱者）为artist，原唱忽略。如"陈奕迅翻唱周杰伦的淘汰"→name="淘汰",artist="陈奕迅"
4. "来一首"等同于"播放"，划入play_song
5. 明确high模糊low其余medium
6. 别名归一：若歌手/歌曲/专辑是广为人知的简称、昵称、谐音或外文名（如"周董"→"周杰伦"、"Jay"→"周杰伦"、"邓紫棋"→"邓紫棋"），填进 artist/name 时统一用最通用的正式中文名，避免曲库搜不到；拿不准或本就是正式名的保持原词，不要为了归一而改写
7. "播放XX的歌/歌曲/音乐"或"来几首XX"中，name为泛称（歌/歌曲/音乐/曲/曲子）或无name时→action=play_artist,artist=XX。name为具体歌名时仍为play_song
8. 含"榜"字的音乐请求（热歌榜/飙升榜/排行榜/榜单等）→action=play_chart，chart填榜单名；这与play_playlist(用户自己的歌单)不同。用户点名了平台时把 source 填成对应别名，并只把榜名填进 chart
9. 明确要听"专辑/整张专辑/这张专辑"或"XX的《YY》专辑"这类以专辑为单位的请求→action=play_album，name填专辑名；句中带歌手名时同时填 artist
10. 音量调节（大声/小声/音量调到X/静音等）由音响设备自身处理，不属于插件动作，返回action=unknown
11. 定时设置、取消和查询只针对停止播放。家居控制、闹钟、提醒与不明确的开关指令返回unknown。仅出现时长不足以判定为sleep_timer，延时请求也不能判为立即stop。

示例：
周杰伦的晴天→{"action":"play_song","params":{"name":"晴天","artist":"周杰伦"},"confidence":"high"}
邓紫棋翻唱周杰伦的龙卷风→{"action":"play_song","params":{"name":"龙卷风","artist":"邓紫棋"},"confidence":"high"}
播放周杰伦的歌→{"action":"play_artist","params":{"artist":"周杰伦"},"confidence":"high"}
播放周杰伦的范特西专辑→{"action":"play_album","params":{"name":"范特西","artist":"周杰伦"},"confidence":"high"}
播放专辑范特西→{"action":"play_album","params":{"name":"范特西"},"confidence":"high"}
来一张邓紫棋的启示录→{"action":"play_album","params":{"name":"启示录","artist":"邓紫棋"},"confidence":"medium"}
周董的七里香→{"action":"play_song","params":{"name":"七里香","artist":"周杰伦"},"confidence":"high"}
我想听林俊杰的歌曲→{"action":"play_artist","params":{"artist":"林俊杰"},"confidence":"high"}
来几首邓紫棋→{"action":"play_artist","params":{"artist":"邓紫棋"},"confidence":"high"}
播放热歌榜→{"action":"play_chart","params":{"chart":"热歌榜"},"confidence":"high"}
放个飙升榜→{"action":"play_chart","params":{"chart":"飙升榜"},"confidence":"high"}
点名平台的热歌榜→{"action":"play_chart","params":{"chart":"热歌榜","source":"kw"},"confidence":"high"}
随机播放→{"action":"set_play_mode","params":{"mode":"random"},"confidence":"high"}
收藏这首歌→{"action":"favorite","params":{"action":"add"},"confidence":"high"}
取消收藏→{"action":"favorite","params":{"action":"remove"},"confidence":"high"}
半小时后停止播放→{"action":"sleep_timer","params":{"duration":30},"confidence":"high"}
30分钟后关闭→{"action":"sleep_timer","params":{"duration":30},"confidence":"high"}
一个半小时后停→{"action":"sleep_timer","params":{"duration":90},"confidence":"high"}
再听3首就停→{"action":"sleep_timer","params":{"songs_count":3},"confidence":"high"}
5首歌后停止播放→{"action":"sleep_timer","params":{"songs_count":5},"confidence":"high"}
取消定时→{"action":"cancel_sleep_timer","params":{},"confidence":"high"}
还有多久停→{"action":"query_sleep_timer","params":{},"confidence":"high"}
继续播放→{"action":"resume","params":{},"confidence":"high"}
恢复播放→{"action":"resume","params":{},"confidence":"high"}
播放第300首→{"action":"play_index","params":{"index":300},"confidence":"high"}
跳到第五十首→{"action":"play_index","params":{"index":50},"confidence":"high"}
10分钟后关闭电视→{"action":"unknown","params":{},"confidence":"low"}
10分钟后关灯→{"action":"unknown","params":{},"confidence":"low"}
10分钟后叫我→{"action":"unknown","params":{},"confidence":"low"}`;

/**
 * AI 口令分析器
 * 调用 LLM API 分析用户语音指令，提取操作类型和参数
 */
export class AIAnalyzer {
  constructor(
    private getVoiceCommands: () => Promise<VoiceCommand[]>,
    private schedule?: (run: () => Promise<AIAnalysisResult>, current: () => boolean, scope: string) => Promise<AIAnalysisResult>,
  ) { }
  /**
   * 调用 AI 分析用户语音指令（静默模式，失败返回 null）
   * @param query 用户语音文本
   * @param config AI 配置
   * @returns 分析结果，超时或失败返回 null
   */
  async analyze(query: string, config: AIConfig, current = () => true, scope = ''): Promise<AIAnalysisResult | null> {
    if (!config.enabled || !config.api_url || !config.api_key) {
      return null;
    }

    try {
      const run = () => this.analyzeCommand(query, config);
      return this.schedule ? await this.schedule(run, current, scope) : await run();
    } catch (e) {
      songloft.log.warn(`[AIAnalyzer] AI analysis failed: ${String(e)}`);
      return null;
    }
  }

  /**
   * 调用 AI 分析用户语音指令（严格模式，失败则抛出异常）
   * 用于测试页面等需要显示具体错误原因的场景
   * @param query 用户语音文本
   * @param config AI 配置
   * @returns 分析结果
   */
  async strictAnalyze(query: string, config: AIConfig): Promise<AIAnalysisResult | null> {
    if (!config.enabled || !config.api_url || !config.api_key) {
      return null;
    }
    return await this.analyzeCommand(query, config);
  }

  private async analyzeCommand(query: string, config: AIConfig): Promise<AIAnalysisResult> {
    const unknown: AIAnalysisResult = { action: 'unknown', params: {}, confidence: 'low', rawText: query };
    if (shouldIgnoreTimerRequest(query)) return unknown;

    const result = await this.callAI(query, config);
    if (typeof result.action !== 'string' || !Object.prototype.hasOwnProperty.call(AI_ACTIONS, result.action)) return unknown;
    if (result.action === 'sleep_timer' && !hasSleepTimerIntent(query)) return unknown;
    if (result.action === 'stop' && hasTimerDelay(query)) return unknown;

    // 模型请求期间也可能保存口令表，收到结果后再检查当前开关。
    const param = result.action === 'set_play_mode' ? result.params.mode
      : result.action === 'favorite' ? (result.params.action || 'add')
        : undefined;
    const commands = await this.getVoiceCommands();
    const enabled = commands.some(command =>
      command.enabled && command.type === result.action && (command.param ?? '') === (param ?? ''));
    return enabled ? result : unknown;
  }

  /**
   * 调用 LLM API
   */
  private async callAI(query: string, config: AIConfig): Promise<AIAnalysisResult> {
    // 与模型列表端点共用同一套 /v1 归一化规则，避免两处对 api_url 的假设不一致
    const endpoint = aiChatCompletionsUrl(config.api_url);

    const messages = [
      { role: 'system', content: AI_SYSTEM_PROMPT },
      { role: 'user', content: `用户指令：${query}` },
    ];

    // 省略 token 上限和采样温度，由服务端使用默认值，兼容推理模型及各类代理。
    const body: Record<string, unknown> = {
      model: config.model,
      messages,
      response_format: { type: 'json_object' },
    };
    // reasoning_split 仅硅基流动（SiliconFlow）原生支持，用于分离推理链使 content 直接是干净 JSON；
    // 其它 OpenAI 兼容接口对未知字段或忽略或严格 400，故按 api_url 条件附加，避免误伤。
    if (/siliconflow/i.test(config.api_url || '')) {
      body.extra_body = { reasoning_split: true };
    }

    // 直接 fetch 的扩展参数必须放在 JSON 顶层；extra_body 是 Python SDK 的透传选项。
    // 口令提取不需要思考链，Qwen3.7-Flash 等默认思考会耗尽短超时预算（#122）。
    const thinkingDisabled = canDisableDashScopeThinking(endpoint, config.model);
    if (thinkingDisabled) body.enable_thinking = false;

    return requestAI(endpoint, {
      method: 'POST',
      headers: aiRequestHeaders(config),
      body: JSON.stringify(body),
    }, config.timeout, { kind: 'analysis', model: config.model, thinkingDisabled, queryChars: query.length }, async (resp, requestId) => {
      if (!resp.ok) {
        throw new Error(`API error: ${resp.status} ${await resp.text()}`);
      }

      const data = await resp.json();
      const message = data.choices?.[0]?.message;
      const content = message?.content as string | undefined;
      const finishReason = data.choices?.[0]?.finish_reason as string | undefined;
      const usage = data.usage;
      songloft.log.info(`[AIAnalyzer] id=${requestId} finish_reason=${finishReason ?? 'unavailable'} content_chars=${content?.length ?? 0} reasoning_chars=${message?.reasoning_content?.length ?? 0} prompt_tokens=${usage?.prompt_tokens ?? 'unavailable'} completion_tokens=${usage?.completion_tokens ?? 'unavailable'} reasoning_tokens=${usage?.completion_tokens_details?.reasoning_tokens ?? 'unavailable'}`);
      if (!content) {
        throw new Error('Empty response from AI API');
      }

      if (finishReason && finishReason !== 'stop') {
        songloft.log.warn(`[AIAnalyzer] id=${requestId} content may be truncated`);
      }

      const result = this.parseResponse(content);
      songloft.log.info(`[AIAnalyzer] id=${requestId} parsed=true confidence=${result.confidence}`);
      return result;
    });
  }

  /**
   * 解析 AI 返回的 JSON
   * reasoning_split=true 时 content 直接是干净 JSON，尝试直接解析
   * 解析失败则兜底：从内容中提取 JSON
   */
  parseResponse(content: string): AIAnalysisResult {
    const trimmed = content.trim();

    // 优先尝试直接解析（reasoning_split=true 时 content 直接是 JSON）
    try {
      const parsed = JSON.parse(trimmed);
      return {
        action: parsed.action || 'unknown',
        params: parsed.params || {},
        confidence: (parsed.confidence === 'high' || parsed.confidence === 'medium' || parsed.confidence === 'low')
          ? parsed.confidence
          : 'low',
      };
    } catch {
      songloft.log.warn(`[AIAnalyzer] Direct JSON parse failed, content_chars=${content.length}; trying fallback`);
    }

    // 兜底：去掉思考标签后再提取 JSON
    let cleaned = trimmed
      .replace(/<(?:think|thought)>[\s\S]*?<\/(?:think|thought)>/gi, '')
      .replace(/[\[\]<>/?]*(?:think|思考|THINK)[\[\]<>/?]*/gi, '')
      .trim();

    // 去掉外层 markdown 代码块包裹 (如 ```json ... ``` 或 ``` ... ```)
    cleaned = cleaned.replace(/^\`\`\`(?:json)?\s*/i, '').replace(/\s*\`\`\`\s*$/i, '').trim();

    const firstBrace = cleaned.indexOf('{');
    if (firstBrace === -1) {
      throw new Error('No JSON found in response');
    }

    let end = cleaned.lastIndexOf('}');
    let jsonStr = '';
    let parsed = null;

    while (end > firstBrace) {
      try {
        jsonStr = cleaned.slice(firstBrace, end + 1);
        parsed = JSON.parse(jsonStr);
        break;
      } catch {
        end = cleaned.lastIndexOf('}', end - 1);
      }
    }

    if (!parsed || typeof parsed !== 'object') {
      songloft.log.warn(`[AIAnalyzer] Fallback JSON parse also failed, extracted_chars=${jsonStr.length}`);
      throw new Error('Failed to parse AI response');
    }

    return {
      action: parsed.action || 'unknown',
      params: parsed.params || {},
      confidence: (parsed.confidence === 'high' || parsed.confidence === 'medium' || parsed.confidence === 'low')
        ? parsed.confidence
        : 'low',
    };
  }
}
