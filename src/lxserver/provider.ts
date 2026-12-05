// MIoT 智能音箱插件 - lxserver 搜索源适配层
// 职责：把内置 lxserver 客户端的结果，转换为 MIoT 播放链路期望的 OnlineSearchResult。
// 这是「lxserver 数据结构变动只改一处」的收敛点：字段映射、候选匹配、直链解析都在此。

/// <reference types="@songloft/plugin-sdk" />

import { LxServerClient } from './client';
import { DEFAULT_LX_SOURCES } from './types';
import type { LXAlbum, LXArtist, LXLeaderboard, LXPlayableUrl, LXServerConfig, LXTrack } from './types';
import type { LXSongRef } from './ref';
import { buildSongRef } from './ref';
import { normalizeLyric } from './lyric';
import type { LyricPayload } from './lyric';
import type { OnlineSearchResult } from '../voicecmd/online_searcher';
import { arabicToChineseNumberText, chineseToNumber } from '../utils/chinese_number';

/** 与 online_searcher 的 hint 对齐 */
export interface LXSearchHint {
  title: string;
  artist?: string;
  duration?: number;
}

/** 文本归一化：去空格/大小写/括号/常见标点，用于候选匹配打分 */
function normalizeText(value: string): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s（）()\[\]【】「」『』,，。.!！?？:：;；\-_"'《》]/g, '');
}

/** 歌名匹配归一化：口令「十八」与歌名「18」按同一字符串比较；歌手名不参与归一 */
function normalizeSongText(value: string): string {
  return chineseToNumber(normalizeText(value));
}

/** 专辑候选匹配归一化，与歌名共用同一套数字口径 */
function normalizeAlbumText(value: string): string {
  return normalizeSongText(value);
}

/**
 * 搜索关键词双向变体：中文数字→阿拉伯数字，阿拉伯数字→逐字/口语两种中文读法。
 * 用于让「十八」搜到「18」、也让「18」搜到「十八」；名字里没有数字时只返回原文。
 */
function searchQueryVariants(value: string): string[] {
  const query = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!query) return [];
  const queries = [query];
  const arabicQuery = chineseToNumber(query);
  if (!queries.includes(arabicQuery)) queries.push(arabicQuery);
  for (const positional of [false, true]) {
    const chineseQuery = arabicToChineseNumberText(arabicQuery, positional);
    if (!queries.includes(chineseQuery)) queries.push(chineseQuery);
  }
  return queries;
}

/** 多关键词变体的结果合并：按变体顺序保留，同一 source+id 只留首次出现 */
function mergeTrackGroups(groups: LXTrack[][]): LXTrack[] {
  const out: LXTrack[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const track of group) {
      const key = `${track.source}:${track.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(track);
    }
  }
  return out;
}

/** 双向包含匹配（歌手名常有 "周杰伦 feat.XXX" 等形态） */
function includesLoose(actual: string, expected: string): boolean {
  const a = normalizeText(actual);
  const e = normalizeText(expected);
  if (!e) return true;
  if (!a) return false;
  return a.includes(e) || e.includes(a);
}

/** lxserver 能力矩阵：只有 tx/wy 支持 type=singer 与 artistSongs（kw/kg/mg 会返回 500） */
const ARTIST_SOURCES = new Set(['tx', 'wy']);

/** 专辑能力矩阵：只有 tx/wy 支持 type=album 与 albumSongs（其他源会返回 500） */
const ALBUM_SOURCES = new Set(['tx', 'wy']);

/** 搜索总预算：QuickJS 单线程，慢源不能把播放/状态推送堵在后面 */
const SEARCH_BUDGET_MS = 20_000;
/** 并发解析的候选数：同一首歌的跨源轮询由服务端负责，这里只并发选「哪首歌」 */
const PARALLEL_CANDIDATES = 3;
/** 单个候选的解析子预算，避免某首歌的音质阶梯吃满整段搜索预算 */
const PER_CANDIDATE_MS = 6_000;

/** 歌手名匹配分：精确名 > 包含名；同档再用专辑数体现流行度（避免选到同名小号） */
function artistMatchScore(artist: LXArtist, target: string): number {
  const names = [artist.name, ...artist.aliases].map(normalizeText).filter(Boolean);
  if (names.some((n) => n === target)) return 100;
  let score = 0;
  for (const n of names) {
    if (!n.includes(target) && !target.includes(n)) continue;
    // 包含匹配按「多出的字数」打折：「G.E.M.邓紫棋」应优于「邓紫棋粉丝团」，
    // 否则只按专辑数排序会选中粉丝号/翻唱号。
    const extra = Math.abs(n.length - target.length);
    score = Math.max(score, Math.max(10, 50 - extra * 2));
  }
  return score;
}

/** 候选匹配打分：优先歌名+歌手都吻合，其次仅歌名/仅歌手吻合；时长接近加分 */
function matchScore(track: LXTrack, hint: LXSearchHint | null): number {
  if (!hint) return 50;
  let score = 0;
  const titleHit = includesLoose(normalizeSongText(track.name), normalizeSongText(hint.title));
  // hint 没给 artist 时，关键词本身可能是歌手名（设置页测试/语音歌手兜底）。
  // 这时歌手字段也应算命中，否则「邓紫棋」会因歌名「唯一」不匹配而被阈值过滤。
  const singerAsTitleHit = !hint.artist && includesLoose(track.singer, hint.title);
  const artistHit = hint.artist ? includesLoose(track.singer, hint.artist) : false;
  if (titleHit || singerAsTitleHit) score += 40;
  if (artistHit) score += 40;
  if (hint.artist && titleHit && !artistHit) score -= 20; // 明确给了歌手却对不上，重罚
  if (hint.duration && hint.duration > 0 && track.duration > 0) {
    const diff = Math.abs(hint.duration - track.duration);
    if (diff <= 3) score += 10;
    else if (diff <= 15) score += 5;
  }
  return score;
}

/** 未命中原因：供设置页测试区分「源没结果」与「候选被过滤」 */
export type LXMissReason = 'no_candidates' | 'below_threshold' | 'no_playable_url' | 'error' | null;

/** 歌手队列条目：直链按需解析，playable 为空表示「还没解析」 */
export interface LXQueueItem {
  track: LXTrack;
  playable?: LXPlayableUrl;
}

/** 歌手在线歌曲解析结果 */
export interface LXArtistQueue {
  /** 实际命中的歌手名（lxserver 返回的，可能是别名/繁简差异） */
  artistName: string;
  /** 命中来源（tx/wy），仅用于日志定位 */
  source: string;
  /** 该歌手在源上可用的歌曲总数（未按 limit 截断） */
  total: number;
  items: LXQueueItem[];
}

/** 榜单在线歌曲解析结果（结构与歌手队列对齐，便于 online_searcher 复用同一套懒解析管线） */
export interface LXChartQueue {
  /** 实际命中的榜单名（lxserver boards 返回的 name） */
  chartName: string;
  /** 命中来源 */
  source: string;
  /** 榜单曲目总数（未按 limit 截断） */
  total: number;
  items: LXQueueItem[];
}

/** 专辑在线歌曲解析结果（结构与歌手/榜单队列对齐，复用同一套懒解析管线） */
export interface LXAlbumQueue {
  /** 实际命中的专辑名（lxserver type=album 返回的 name） */
  albumName: string;
  /** 专辑歌手（服务端 artistName，展示/日志用） */
  artistName: string;
  /** 命中来源 */
  source: string;
  /** 专辑曲目总数（未按 limit 截断） */
  total: number;
  items: LXQueueItem[];
}

/**
 * 榜单名匹配分：精确 > 双向包含；「热歌榜」这类短名要能命中「抖音热歌榜」等长名，
 * 但同档优先更短更贴切的那个（避免「热歌榜」被「欧美热歌榜」抢走）。
 */
function boardMatchScore(boardName: string, target: string): number {
  const actual = normalizeText(boardName);
  if (!actual || !target) return 0;
  if (actual === target) return 100;
  if (actual.includes(target) || target.includes(actual)) {
    return Math.max(10, 50 - Math.abs(actual.length - target.length) * 2);
  }
  return 0;
}

/**
 * 专辑名匹配分：精确 > 双向包含，数字写法归一后再比。
 * 专辑重名很常见（同名专辑、精选集、不同歌手同名专辑），给了歌手名提示时
 * 直接淘汰歌手对不上的候选：同名专辑不同歌手的曲目差异很大，降权保留仍会选错。
 * 源没返回歌手名时无法判定，保留候选按专辑名打分。
 */
function albumMatchScore(albumName: string, artistName: string, target: string, artistTarget: string): number {
  const actual = normalizeAlbumText(albumName);
  const expected = normalizeAlbumText(target);
  if (!actual || !expected) return 0;
  let score = 0;
  if (actual === expected) score = 100;
  else if (actual.includes(expected) || expected.includes(actual)) {
    score = Math.max(10, 50 - Math.abs(actual.length - expected.length) * 2);
  }
  if (score === 0) return 0;
  if (!artistTarget) return score;
  const actualArtist = normalizeText(artistName);
  if (!actualArtist) return score;
  if (!includesLoose(artistName, artistTarget)) return 0;
  return score + 200;
}

/** 直链可播性：音箱（player_play_url）只可靠播放 mp3；其余交给播放链路的转码代理。
 *  这里保留原样 URL，由 playSearchResult → resolveDirectPushUrl 统一处理转码。 */
export class LxServerProvider {
  private client: LxServerClient;
  private lastMissReason: LXMissReason = null;

  constructor(private cfg: LXServerConfig) {
    this.client = new LxServerClient(cfg);
  }

  /** 最近一次 search() 未命中的原因；命中或不可用时为 null */
  getLastMissReason(): LXMissReason {
    return this.lastMissReason;
  }

  /** 是否可用（配置了地址且启用） */
  isConfigured(): boolean {
    return this.cfg.enabled && !!this.cfg.host.trim();
  }

  /** 预热鉴权（可选，失败不影响搜索；惰性 auth 在请求内完成） */
  async warmup(): Promise<void> {
    if (!this.isConfigured()) return;
    await this.client.ensureAuthReady().catch(() => undefined);
  }

  /**
   * 单曲搜索：数字写法双向补搜。
   * 原文失败时让「十八」命中「18」、也让「18」命中「十八」；无数字时只发原文一次请求。
   * 各变体并发，原文失败仍按原语义抛错交给上层降级，补搜变体失败只记日志。
   */
  private async searchAggregateSmart(name: string, timeoutMs?: number): Promise<LXTrack[]> {
    const queries = searchQueryVariants(name);
    if (queries.length === 1) return this.client.searchAggregate(queries[0], undefined, timeoutMs);
    const groups = await Promise.all(queries.map(async (q, index) => {
      try {
        return await this.client.searchAggregate(q, undefined, timeoutMs);
      } catch (e) {
        if (index === 0) throw e;
        songloft.log.warn(`[LxServerProvider] digit variant search "${q}" failed: ${String(e)}`);
        return [];
      }
    }));
    return mergeTrackGroups(groups);
  }

  /** 搜索并返回最佳候选：多源聚合 → hint 打分排序 → 并发解析前几个 → 首个可播即返回 */
  async search(keyword: string, hint: LXSearchHint | null): Promise<OnlineSearchResult | null> {
    this.lastMissReason = null;
    if (!this.isConfigured()) return null;
    const clean = keyword.replace(/\s+/g, ' ').trim();
    if (!clean) return null;

    const deadlineAt = Date.now() + SEARCH_BUDGET_MS;
    try {
      return await this.withBudget(deadlineAt - Date.now(), async () => {
        let tracks: LXTrack[];
        try {
          // voice 点歌若在 search_priority=external_first 时 keyword 可能是 "歌手 歌名" 组合，
          // 先按原词搜；无结果再用 hint.title 兜底（对齐 lxbridge 的 searchWithFallback 思路）。
          tracks = await this.searchAggregateSmart(clean);
          if (tracks.length === 0 && hint?.title && normalizeSongText(hint.title) !== normalizeSongText(clean)) {
            tracks = await this.searchAggregateSmart(hint.title);
          }
        } catch (e) {
          this.lastMissReason = 'error';
          songloft.log.warn('[LxServerProvider] search failed: ' + String(e));
          return null;
        }
        if (tracks.length === 0) {
          this.lastMissReason = 'no_candidates';
          songloft.log.info('[LxServerProvider] no candidates for: ' + clean);
          return null;
        }

        // 打分排序；同分保持 lxserver 返回顺序（sources 优先级）
        const ranked = tracks
          .map((t) => ({ track: t, score: matchScore(t, hint) }))
          .sort((a, b) => b.score - a.score);

        // 有 hint 时过滤掉明显不相关的候选（分数过低）
        const threshold = hint ? 40 : 0;
        const candidates = ranked.filter((r) => r.score >= threshold).slice(0, 8);
        if (candidates.length === 0) {
          this.lastMissReason = 'below_threshold';
          songloft.log.info('[LxServerProvider] all candidates below threshold for: ' + clean);
          return null;
        }

        // 并发解析前 N 个候选：首个拿到直链即返回，其余结果丢弃。
        // 同一首歌的跨源轮询/重试由服务端 /api/music/url 内部完成，这里不重复做。
        const first = await this.firstPlayable(candidates, deadlineAt);
        if (!first) {
          this.lastMissReason = 'no_playable_url';
          songloft.log.warn('[LxServerProvider] no playable url for: ' + clean);
          return null;
        }
        const { track, playable } = first;
        songloft.log.info(
          `[LxServerProvider] hit ${track.source}/${track.name}-${track.singer} quality=${playable.type}`,
        );
        return {
          title: track.name,
          artist: track.singer,
          album: track.album || undefined,
          duration: track.duration || undefined,
          cover_url: track.cover || undefined,
          url: playable.url,
          dedup_key: `lxserver:${track.source}:${track.id}`,
          // 完整引用（平台 + id + 裁剪后的 songInfo）：入库模式下用它代替直链，
          // 播放时由宿主回调本插件的 /api/music/url 现解析。
          source_data: buildSongRef(track, playable.type),
        };
      }, '搜索');
    } catch (e) {
      if (this.lastMissReason === null) this.lastMissReason = 'error';
      songloft.log.warn('[LxServerProvider] search budget exceeded: ' + String(e));
      return null;
    }
  }

  /** 并发解析候选：谁先拿到可播直链就用谁，失败/超时的不阻塞其它候选 */
  private async firstPlayable(
    candidates: Array<{ track: LXTrack; score: number }>,
    deadlineAt: number,
  ): Promise<{ track: LXTrack; playable: LXPlayableUrl } | null> {
    const now = Date.now();
    const deadline = Math.min(deadlineAt, now + PER_CANDIDATE_MS);
    const tasks = candidates.slice(0, PARALLEL_CANDIDATES).map(async ({ track }) => {
      try {
        const playable = await this.withBudget(
          Math.max(1000, deadline - Date.now()),
          () => this.client.resolveUrlLadder(track.raw, deadline),
          '候选解析',
        );
        return { track, playable };
      } catch (e) {
        songloft.log.warn(
          `[LxServerProvider] url resolve failed for ${track.source}/${track.name}: ${String(e)}`,
        );
        return null;
      }
    });

    return new Promise((resolve) => {
      let pending = tasks.length;
      let settled = false;
      for (const task of tasks) {
        task.then(
          (result) => {
            if (result && !settled) {
              settled = true;
              resolve(result);
              return;
            }
            if (--pending === 0 && !settled) resolve(null);
          },
          () => {
            if (--pending === 0 && !settled) resolve(null);
          },
        );
      }
    });
  }

  /**
   * 歌词用候选搜索：只搜索 + 打分排序，不解析直链。
   * 歌词是独立的文本资源；直链解析失败（音源临时 404）不该让歌词也拿不到。
   */
  async findTracksForLyric(keyword: string, hint: LXSearchHint | null): Promise<LXTrack[]> {
    if (!this.isConfigured()) return [];
    const clean = keyword.replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    let tracks: LXTrack[];
    try {
      tracks = await this.searchAggregateSmart(clean);
      if (tracks.length === 0 && hint?.title && normalizeSongText(hint.title) !== normalizeSongText(clean)) {
        tracks = await this.searchAggregateSmart(hint.title);
      }
    } catch (e) {
      songloft.log.warn('[LxServerProvider] lyric candidate search failed: ' + String(e));
      return [];
    }
    const threshold = hint ? 40 : 0;
    return tracks
      .map((track) => ({ track, score: matchScore(track, hint) }))
      .filter((r) => r.score >= threshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map((r) => r.track);
  }

  /** 取歌词并归一化成宿主 LyricPayload；全空表示没找到 */
  async getTrackLyric(track: LXTrack): Promise<LyricPayload> {
    const raw = await this.client.getLyric(track.raw);
    return normalizeLyric(raw);
  }

  /**
   * 歌手在线歌曲：歌手名 → 该歌手热门歌曲列表。仅 tx/wy 支持（其他源调 type=singer 直接 500）。
   *
   * 只解析前 `preResolve` 首的直链：artistSongs 本身 1.7~2s，再逐首串行解析 /api/music/url
   * 会把首播推迟到数秒。其余曲目保持「未解析」交给播放链路临播前按需补
   * （见 LxQueueSearcher.searchArtistQueue 的 resolveUrl / 播放器懒解析钩子）。
   *
   * 未命中时把原因写进 lastMissReason，设置页/日志可据此区分「源不支持」「没有这个歌手」
   * 「找到了但解析不出直链」。
   */
  async artistQueue(name: string, limit = 10, preResolve = 2): Promise<LXArtistQueue | null> {
    this.lastMissReason = null;
    if (!this.isConfigured()) return null;
    // 源侧查询用原文（带标点/大小写的别名只有原文能搜到）；归一化值只用于本地打分。
    const query = name.replace(/\s+/g, ' ').trim();
    const target = normalizeText(query);
    if (!target) return null;

    // 只在支持歌手能力的源里找，保持用户配置的 sources 顺序（先配的源优先）。
    const sources = this.cfg.sources.filter((s) => ARTIST_SOURCES.has(s));
    if (sources.length === 0) {
      this.lastMissReason = 'no_candidates';
      songloft.log.info('[LxServerProvider] artist queue: no tx/wy source enabled, skip');
      return null;
    }

    let best: { artist: LXArtist; score: number } | null = null;
    let bestSongs: LXTrack[] = [];
    for (const source of sources) {
      let songs: LXTrack[] = [];
      let pick: { artist: LXArtist; score: number } | null = null;
      try {
        const artists = await this.client.searchSingers(source, query, 10);
        const ranked = artists
          .map((artist) => ({ artist, score: artistMatchScore(artist, target) }))
          .filter((r) => r.score > 0)
          // 同名档内用专辑数体现流行度，避免选中同名的翻唱号/小号
          .sort((a, b) => b.score - a.score || b.artist.albumSize - a.artist.albumSize);
        if (ranked.length > 0) {
          pick = ranked[0];
          songs = (await this.client.artistSongs(source, pick.artist.id, 'hot'))
            .filter((t) => !!t.id && !!t.name);
        }
      } catch (e) {
        songloft.log.warn(`[LxServerProvider] artist queue ${source} failed: ${String(e)}`);
        continue;
      }
      if (!pick || songs.length === 0) continue;
      // 精确同名歌手直接采纳，不再往下试源。
      if (!best || pick.score > best.score) {
        best = pick;
        bestSongs = songs;
      }
      if (pick.score >= 100) break;
    }

    if (!best || bestSongs.length === 0) {
      this.lastMissReason = 'no_candidates';
      songloft.log.info('[LxServerProvider] artist queue: no artist matched for ' + name);
      return null;
    }

    const take = Math.max(1, Math.min(50, limit));
    const picked = bestSongs.slice(0, take);
    const items: LXQueueItem[] = picked.map((track) => ({ track }));

    // 首批并发解析（失败隔离）：任何一首失败都不影响其余，未解析的临播时再补。
    // preResolve=0 表示「入库型」队列：压根不需要直链，播放时宿主自己回调解析，直接跳过。
    const plan = Math.max(0, Math.min(take, preResolve));
    if (plan > 0) {
      await Promise.all(
        items.slice(0, plan).map(async (item) => {
          try {
            item.playable = await this.client.resolveUrlLadder(item.track.raw);
          } catch (e) {
            songloft.log.warn(
              `[LxServerProvider] artist queue url failed for ${item.track.name}: ${String(e)}`,
            );
          }
        }),
      );
    }

    const playableCount = items.filter((i) => !!i.playable).length;
    if (plan > 0 && playableCount === 0) {
      // 一首都解析不出来说明源侧没可用音源（或自定义源未配），交给上层回退单曲兜底。
      this.lastMissReason = 'no_playable_url';
      songloft.log.warn('[LxServerProvider] artist queue: no playable url in first batch for ' + name);
      return null;
    }

    songloft.log.info(
      `[LxServerProvider] artist queue "${best.artist.name}" source=${best.artist.source} ` +
      `songs=${bestSongs.length} take=${items.length} preResolved=${playableCount}`,
    );
    return {
      artistName: best.artist.name,
      source: String(best.artist.source),
      total: bestSongs.length,
      items,
    };
  }

  /**
   * 榜单歌曲：榜单名 → 该榜的曲目列表。
   *
   * 榜单目录是服务端硬编码静态表（各源名不同、id 不同），所以别名匹配只走 boards 返回的
   * name，绝不硬编码 bangid。按用户配置的 sources 顺序逐源找，精确命中即停。
   *
   * 首批只解析 preResolve 首直链，其余交给播放链路临播前补（与歌手队列同款懒解析）。
   */
  async chartQueue(name: string, limit = 10, preResolve = 2, sourceHint?: string): Promise<LXChartQueue | null> {
    this.lastMissReason = null;
    if (!this.isConfigured()) return null;
    const query = name.replace(/\s+/g, ' ').trim();
    const target = normalizeText(query);
    if (!target) return null;

    // 指定了平台就只查该源（用户口语里点名的平台是硬约束，不能拿别的源代替）。
    // 未指定时才跨五源收集，按匹配分统一挑；同分按 sources 顺序。
    const hint = (sourceHint || '').trim();
    const sources = hint && DEFAULT_LX_SOURCES.includes(hint as typeof DEFAULT_LX_SOURCES[number])
      ? [hint]
      : this.cfg.sources;

    const candidates: Array<{ board: LXLeaderboard; source: string; score: number; order: number }> = [];
    let order = 0;
    for (const source of sources) {
      let boards: LXLeaderboard[];
      try {
        boards = await this.client.leaderboardBoards(source);
      } catch (e) {
        songloft.log.warn(`[LxServerProvider] chart queue boards ${source} failed: ${String(e)}`);
        continue;
      }
      for (const board of boards) {
        const score = boardMatchScore(board.name, target);
        if (score > 0) candidates.push({ board, source, score, order: order++ });
      }
    }
    if (candidates.length === 0) {
      this.lastMissReason = 'no_candidates';
      songloft.log.info('[LxServerProvider] chart queue: no board matched for ' + name);
      return null;
    }
    candidates.sort((a, b) => b.score - a.score || a.order - b.order);

    // 从最高分往下取曲目：命中但曲目为空/接口失败时继续试下一个候选。
    let best: { board: LXLeaderboard; source: string; score: number } | null = null;
    let bestTracks: LXTrack[] = [];
    for (const candidate of candidates.slice(0, 5)) {
      let tracks: LXTrack[];
      try {
        tracks = (await this.client.leaderboardList(candidate.source, candidate.board.bangid, 1))
          .filter((t) => !!t.id && !!t.name);
      } catch (e) {
        songloft.log.warn(`[LxServerProvider] chart queue list ${candidate.source}/${candidate.board.bangid} failed: ${String(e)}`);
        continue;
      }
      if (tracks.length > 0) {
        best = candidate;
        bestTracks = tracks;
        break;
      }
    }

    if (!best || bestTracks.length === 0) {
      this.lastMissReason = 'no_candidates';
      songloft.log.info('[LxServerProvider] chart queue: no board has songs for ' + name);
      return null;
    }

    const take = Math.max(1, Math.min(50, limit));
    const items: LXQueueItem[] = bestTracks.slice(0, take).map((track) => ({ track }));

    // preResolve=0 表示入库型：不需要直链，宿主播放时自己回调解析。
    const plan = Math.max(0, Math.min(take, preResolve));
    if (plan > 0) {
      await Promise.all(
        items.slice(0, plan).map(async (item) => {
          try {
            item.playable = await this.client.resolveUrlLadder(item.track.raw);
          } catch (e) {
            songloft.log.warn(
              `[LxServerProvider] chart queue url failed for ${item.track.name}: ${String(e)}`,
            );
          }
        }),
      );
    }

    const playableCount = items.filter((i) => !!i.playable).length;
    if (plan > 0 && playableCount === 0) {
      this.lastMissReason = 'no_playable_url';
      songloft.log.warn('[LxServerProvider] chart queue: no playable url in first batch for ' + name);
      return null;
    }

    songloft.log.info(
      `[LxServerProvider] chart queue "${best.board.name}" source=${best.board.source} ` +
      `songs=${bestTracks.length} take=${items.length} preResolved=${playableCount}`,
    );
    return {
      chartName: best.board.name,
      source: String(best.board.source),
      total: bestTracks.length,
      items,
    };
  }

  /**
   * 专辑歌曲：专辑名（可选歌手名）→ 该专辑的曲目列表。
   *
   * 只支持 tx/wy（其他源 type=album 会 500）。按用户配置的 sources 顺序逐源搜专辑，
   * 用专辑名 + 可选歌手名打分挑最贴近的一张，再取 albumSongs。
   * 首批只解析 preResolve 首直链，其余交给播放链路临播前补（与歌手/榜单队列同款懒解析）。
   */
  async albumQueue(
    name: string,
    artist?: string,
    limit = 30,
    preResolve = 2,
  ): Promise<LXAlbumQueue | null> {
    this.lastMissReason = null;
    if (!this.isConfigured()) return null;
    const query = name.replace(/\s+/g, ' ').trim();
    const target = normalizeAlbumText(query);
    if (!target) return null;
    const artistTarget = normalizeText(String(artist ?? '').trim());

    // 与单曲搜索共用同一套双向关键词变体：中文→阿拉伯、阿拉伯→逐字/口语中文。
    // 没有数字时只发原文一次请求，有数字时最多 4 个变体。
    const queries = searchQueryVariants(query);

    const sources = this.cfg.sources.filter((s) => ALBUM_SOURCES.has(s));
    if (sources.length === 0) {
      this.lastMissReason = 'no_candidates';
      songloft.log.info('[LxServerProvider] album queue: no tx/wy source enabled, skip');
      return null;
    }

    // 跨源收集候选，按分数挑；同分按配置源顺序（先配的先）。
    const candidates: Array<{ album: LXAlbum; source: string; score: number; order: number }> = [];
    const seen = new Set<string>();
    let order = 0;
    for (const source of sources) {
      for (const q of queries) {
        let albums: LXAlbum[];
        try {
          albums = await this.client.searchAlbums(source, q, 10);
        } catch (e) {
          songloft.log.warn(`[LxServerProvider] album queue search ${source} failed: ${String(e)}`);
          continue;
        }
        for (const album of albums) {
          const key = `${source}:${album.id}`;
          if (seen.has(key)) continue;
          const score = albumMatchScore(album.name, album.artistName, target, artistTarget);
          if (score > 0) {
            seen.add(key);
            candidates.push({ album, source, score, order: order++ });
          }
        }
      }
    }
    if (candidates.length === 0) {
      this.lastMissReason = 'no_candidates';
      songloft.log.info('[LxServerProvider] album queue: no album matched for ' + name);
      return null;
    }
    candidates.sort((a, b) => b.score - a.score || a.order - b.order);

    // 从最高分往下取曲目：命中但曲目为空/接口失败时继续试下一个候选。
    let best: { album: LXAlbum; source: string; score: number } | null = null;
    let bestTracks: LXTrack[] = [];
    for (const candidate of candidates.slice(0, 5)) {
      let tracks: LXTrack[];
      try {
        tracks = (await this.client.albumSongs(candidate.source, candidate.album.id))
          .filter((t) => !!t.id && !!t.name);
      } catch (e) {
        songloft.log.warn(
          `[LxServerProvider] album queue songs ${candidate.source}/${candidate.album.id} failed: ${String(e)}`,
        );
        continue;
      }
      if (tracks.length > 0) {
        best = candidate;
        bestTracks = tracks;
        break;
      }
    }

    if (!best || bestTracks.length === 0) {
      this.lastMissReason = 'no_candidates';
      songloft.log.info('[LxServerProvider] album queue: no album has songs for ' + name);
      return null;
    }

    const take = Math.max(1, Math.min(100, limit));
    const items: LXQueueItem[] = bestTracks.slice(0, take).map((track) => ({ track }));

    // preResolve=0 表示入库型：不需要直链，宿主播放时自己回调解析。
    const plan = Math.max(0, Math.min(take, preResolve));
    if (plan > 0) {
      await Promise.all(
        items.slice(0, plan).map(async (item) => {
          try {
            item.playable = await this.client.resolveUrlLadder(item.track.raw);
          } catch (e) {
            songloft.log.warn(
              `[LxServerProvider] album queue url failed for ${item.track.name}: ${String(e)}`,
            );
          }
        }),
      );
    }

    const playableCount = items.filter((i) => !!i.playable).length;
    if (plan > 0 && playableCount === 0) {
      this.lastMissReason = 'no_playable_url';
      songloft.log.warn('[LxServerProvider] album queue: no playable url in first batch for ' + name);
      return null;
    }

    songloft.log.info(
      `[LxServerProvider] album queue "${best.album.name}" artist="${best.album.artistName}" ` +
      `source=${best.album.source} songs=${bestTracks.length} take=${items.length} preResolved=${playableCount}`,
    );
    return {
      albumName: best.album.name,
      artistName: best.album.artistName,
      source: String(best.album.source),
      total: bestTracks.length,
      items,
    };
  }

  /** 按需解析单首直链（歌手/榜单队列懒解析用；失败由调用方跳过该首） */
  async resolveTrackUrl(track: LXTrack): Promise<LXPlayableUrl> {
    return this.client.resolveUrlLadder(track.raw);
  }

  /**
   * 带总时长预算的执行：QuickJS 是单线程调度器，一次解析卡太久会把插件的其它调用（含播放）
   * 全部堵在后面。宿主给 /music/url 的调度预算是 30s，这里留 5s 余量，超时就让宿主走 502 切源。
   */
  private async withBudget<T>(ms: number, run: () => Promise<T>, label = '解析'): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label}超时(>${Math.round(ms / 1000)}s)`)), ms);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * 解析型音源：按「引用」现取直链。宿主 POST /api/music/url 时调用。
   *
   * 两条路：
   *   1. source_data 里带着裁剪后的 songInfo → 直接解析（零额外请求，最常用）；
   *   2. raw 缺失（超限降级/老数据）或解析失败 → 按 platform + id 重搜拿回完整对象再解析。
   *      重搜可能命中不同版本，所以优先按 (platform, id) 精确匹配，其次才按歌名。
   */
  async resolveSongRef(ref: LXSongRef): Promise<LXPlayableUrl> {
    if (!this.isConfigured()) throw new Error('lxserver 未配置或未启用');
    const budget = Math.min(25_000, Math.max(5_000, this.cfg.urlTimeout * 1000 * 2));
    const deadline = Date.now() + budget;
    return this.withBudget(budget, () => this.resolveSongRefInner(ref, deadline));
  }

  private async resolveSongRefInner(ref: LXSongRef, deadline: number): Promise<LXPlayableUrl> {
    let lastErr: unknown = null;
    // 重搜与后续音质阶梯共用同一个 deadline，预算见底时不再发起新请求占并发槽。
    const searchTimeout = () => Math.max(1000, Math.min(this.cfg.searchTimeout * 1000, deadline - Date.now()));
    if (ref.raw) {
      try {
        return await this.client.resolveUrlLadder(ref.raw, deadline);
      } catch (e) {
        lastErr = e;
        songloft.log.warn(`[LxServerProvider] ref raw resolve failed ${ref.platform}/${ref.id}: ${String(e)}`);
      }
    }

    // singer+name 一起传，源侧更容易命中同歌手同名版本；命中后仍按 (platform,id) 精确挑。
    const keyword = [ref.singer, ref.name].filter(Boolean).join(' ').trim();
    if (keyword) {
      try {
        const tracks = ref.platform
          ? await this.client.searchSongs(ref.platform, keyword, 10, searchTimeout())
          : await this.client.searchAggregate(keyword, undefined, searchTimeout());
        const hit =
          tracks.find((t) => String(t.source) === ref.platform && t.id === ref.id) ||
          tracks.find((t) => t.id === ref.id) ||
          (ref.name ? tracks.find((t) => normalizeText(t.name) === normalizeText(ref.name || '')) : undefined);
        if (hit) return await this.client.resolveUrlLadder(hit.raw, deadline);
      } catch (e) {
        lastErr = e;
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(`解析失败:${ref.platform}/${ref.id} 无可用音源`);
  }

  /** 连通性测试：探活 + 鉴权态，供设置页调用 */
  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    if (!this.cfg.host.trim()) return { ok: false, detail: '地址未配置' };
    const status = await this.client.status();
    if (!status.reachable) return { ok: false, detail: status.detail || '无法连接' };
    const auth = await this.client.ensureAuthReady();
    if (auth.mode === 'invalid') return { ok: false, detail: 'Token 校验未通过（仅公开源可用）' };
    return {
      ok: true,
      detail: auth.mode === 'user' ? `已连接，用户 ${auth.user}` : '已连接，匿名（仅公开源）',
    };
  }

  /** 供后期扩展：直接访问底层客户端（歌词/歌单/多用户 tokenOverride） */
  getClient(): LxServerClient {
    return this.client;
  }
}
