// lxserver 队列搜索器：歌手 / 榜单 / 专辑整队播放。
//
// 队列能力只依赖内置 lxserver：外部 topone 源只能单曲搜索，从不参与队列。
// 这里与 OnlineSearcher（单曲搜索 + 导入 + 播放）物理分离，避免一个类混两套不相干能力；
// 共用的直链代理判定抽在 direct_url.ts，provider 实例按配置签名缓存以保住鉴权态。

/// <reference types="@songloft/plugin-sdk" />

import { ConfigManager } from '../config/manager';
import { LxServerProvider } from '../lxserver/provider';
import type { LXAlbumQueue, LXArtistQueue, LXChartQueue, LXQueueItem } from '../lxserver/provider';
import { PLUGIN_ENTRY_PATH, buildSongRef } from '../lxserver/ref';
import { createProviderCache } from '../lxserver/provider_cache';
import { resolveDirectPushUrl } from './direct_url';
import type { OnlineSearchResult } from './online_searcher';

/**
 * 直推模式的直链缓存有效期。
 *
 * 直链是签名 CDN，解析那一刻开始倒计时（通常几分钟到半小时）。队列预解析 + lookahead 会把
 * 后几首的直链提前拿到手，若用户中途长时间暂停再恢复，手里那条可能已经过期，表现为「起播失败」。
 * 5 分钟是个保守值：既避免每次起播都重新解析，又不至于拿着将死的链接去播。
 */
export const DIRECT_URL_TTL_MS = 5 * 60_000;

/**
 * 歌手/榜单/专辑在线队列的统一形态（仅内置 lxserver）。
 *
 * 首播只等前 `preResolve` 首的直链：songs 元数据约 1.7~2s，逐首解析 10 首会把首播推迟到
 * 数秒，所以其余曲目先拿元数据占位，等真的快播到它们时再解析（见 resolveUrl 的 lookahead）。
 */
export interface OnlineArtistQueue {
  /** 实际命中的歌手名 */
  artistName: string;
  /** 该歌手在源上的可用歌曲总数（未按 limit 截断），仅用于日志 */
  total: number;
  /**
   * 队列形态：
   *   - 'push'   ：不入库直推，items 的 url 由 peekUrl/resolveUrl 按需补（懒解析）
   *   - 'import' ：入库成解析型，items 带 plugin_entry_path + source_data，播放时由宿主解析
   */
  mode: 'push' | 'import';
  /** 队列（顺序即热门度）。'push' 模式 url 不填充，走懒解析；'import' 模式 url 恒为空。 */
  items: OnlineSearchResult[];
  /** 已解析好的音箱可播 URL；未解析（或 'import' 模式）返回 '' */
  peekUrl: (index: number) => string;
  /** 懒解析第 index 首，返回音箱可播 URL（'import' 模式返回 ''，由宿主解析） */
  resolveUrl: (index: number) => Promise<string>;
}

export class LxQueueSearcher {
  private configManager: ConfigManager;
  /** 内置 lxserver provider 缓存：按配置签名重建，保留鉴权缓存（authUser/authPending） */
  private lxProviderCache = createProviderCache();

  constructor(configManager: ConfigManager) {
    this.configManager = configManager;
  }

  /**
   * 获取内置 lxserver provider（配置变化时重建实例）。
   * 注意：一个 token 一个实例，authUser/authPending 是实例私有状态，配置未变时必须复用。
   */
  private async getLxProvider(): Promise<LxServerProvider | null> {
    const cached = await this.lxProviderCache.get(this.configManager);
    return cached?.provider ?? null;
  }

  /**
   * 歌手在线歌曲：只用内置 lxserver 搜「该歌手的多首热门歌」，供「播放歌手X」在本地
   * 没有该歌手时整队播放。外部 topone 源不参与（保持原先 top-1 单曲语义）。
   *
   * 延迟策略（懒解析）：
   *   1. 歌手搜索 + artistSongs 一次拿全量元数据（~2s），只解析前 preResolve 首直链；
   *   2. 真正播放到第 N 首时才解析第 N 首，并顺势预解析下一首（lookahead，深度 1），
   *      于是每首的解析都藏在上一首的播放时间里，首播等待从「N 首之和」降到「2 首」。
   */
  async searchArtistQueue(
    artistName: string,
    opts?: { limit?: number; preResolve?: number; importMode?: boolean },
  ): Promise<OnlineArtistQueue | null> {
    const name = (artistName || '').replace(/\s+/g, ' ').trim();
    if (!name) return null;

    const provider = await this.getLxProvider();
    if (!provider || !provider.isConfigured()) return null;

    // importMode：整队入库成「解析型」，播放时宿主回调 /api/music/url 现解析。
    // 这种模式下不需要任何直链，所以 preResolve 强制为 0 —— 否则会白解析 10 首。
    const importMode = opts?.importMode === true;
    const limit = Math.max(1, Math.min(20, opts?.limit ?? 10));
    const preResolve = importMode ? 0 : Math.max(1, Math.min(limit, opts?.preResolve ?? 2));
    let queue: LXArtistQueue | null;
    try {
      queue = await provider.artistQueue(name, limit, preResolve);
    } catch (e) {
      songloft.log.warn('[LxQueueSearcher] lxserver artist queue error: ' + String(e));
      return null;
    }
    if (!queue || queue.items.length === 0) return null;

    return this.buildLxQueue(queue, {
      importMode,
      preResolve,
      label: queue.artistName,
      artistFallback: queue.artistName,
      kind: 'artist',
    });
  }

  /**
   * 在线队列的懒解析核心（歌手队列 / 榜单队列共用）。
   *
   * 直链是签名 CDN，解析那一刻开始倒计时：带解析时刻做 TTL 判定（过期必须重解析），
   * inflight 去重避免同一首并发解析，lookahead 解析 i 时只预取 i+1（不递归，避免预太早拿过期链）。
   * importMode 下不解析任何直链（宿主回调现取），首批失败返回 null 让上层回退。
   */
  private async createQueueResolver(
    items: LXQueueItem[],
    importMode: boolean,
    preResolve: number,
  ): Promise<{
    peekUrl: (index: number) => string;
    resolveUrl: (index: number) => Promise<string>;
    preResolved: number;
  } | null> {
    const provider = await this.getLxProvider();
    if (!provider) return null;
    const resolved = new Map<number, { url: string; at: number }>();
    const freshUrl = (index: number): string => {
      const entry = resolved.get(index);
      return entry && Date.now() - entry.at < DIRECT_URL_TTL_MS ? entry.url : '';
    };
    const inflight = new Map<number, Promise<string>>();
    const resolveOne = async (index: number, lookahead: boolean): Promise<string> => {
      if (index < 0 || index >= items.length) return '';
      const cached = freshUrl(index);
      if (cached) return cached;
      let pending = inflight.get(index);
      if (!pending) {
        pending = (async () => {
          const item = items[index];
          // 缓存直链可能已过期，但 raw songInfo 可复用，只需重新解析直链。
          const playable = await provider.resolveTrackUrl(item.track);
          item.playable = playable;
          const pushUrl = await resolveDirectPushUrl(playable.url, item.track.duration);
          resolved.set(index, { url: pushUrl, at: Date.now() });
          return pushUrl;
        })().finally(() => inflight.delete(index));
        inflight.set(index, pending);
      }
      const url = await pending;
      // 只预取下一首：签名直链 TTL 只有 5 分钟，预两首在长时间暂停后更容易拿到过期链接；
      // 深度 1 已足以把解析藏在上一首的播放时间里（播 N 时解析 N+1）。
      if (lookahead) {
        void resolveOne(index + 1, false).catch(() => undefined);
      }
      return url;
    };

    if (!importMode) {
      // 首批：provider 已解析直链，这里只补转码代理判定（不发网络请求）。
      await Promise.all(
        items.slice(0, preResolve).map(async (item, index) => {
          if (!item.playable) return;
          try {
            const pushUrl = await resolveDirectPushUrl(item.playable.url, item.track.duration);
            if (pushUrl) resolved.set(index, { url: pushUrl, at: Date.now() });
          } catch { /* 单首失败不影响队列 */ }
        }),
      );
      if (resolved.size === 0) return null;
    }

    return {
      peekUrl: freshUrl,
      resolveUrl: (index: number) => (importMode ? Promise.resolve('') : resolveOne(index, true)),
      preResolved: resolved.size,
    };
  }

  /**
   * 三种 lxserver 队列（歌手/榜单/专辑）的公共收尾：懒解析 + 曲目映射 + 组装返回。
   * 差异只在「实际命中的标签名 / 曲目缺歌手时的回退 / 日志字段」，由 shape 传入。
   */
  private async buildLxQueue(
    queue: LXArtistQueue | LXChartQueue | LXAlbumQueue,
    shape: {
      importMode: boolean;
      preResolve: number;
      /** 队列标签（歌手名/榜名/专辑名），播放链路据此生成队列名 */
      label: string;
      /** 曲目缺歌手名时的回退 */
      artistFallback: string;
      /** 日志用的队列种类 */
      kind: 'artist' | 'chart' | 'album';
      /** 日志补充字段（榜单的 source、专辑的 artist/source） */
      extraLog?: string;
      /** 专辑曲目缺 album 时的回退（仅专辑队列传） */
      albumFallback?: string;
    },
  ): Promise<OnlineArtistQueue | null> {
    const { importMode, preResolve } = shape;
    const resolver = await this.createQueueResolver(queue.items, importMode, preResolve);
    if (!resolver) {
      songloft.log.warn(`[LxQueueSearcher] lxserver ${shape.kind} queue: no playable url after pre-resolve`);
      return null;
    }

    const items: OnlineSearchResult[] = queue.items.map((item) => ({
      title: item.track.name,
      artist: item.track.singer || shape.artistFallback,
      album: item.track.album || shape.albumFallback || undefined,
      duration: item.track.duration || undefined,
      cover_url: item.track.cover || undefined,
      dedup_key: `lxserver:${item.track.source}:${item.track.id}`,
      // 一律带完整引用：'push' 模式用不上，但 'import' 模式靠它代替直链入库。
      // plugin_entry_path 必须和 source_data 同时给：宿主只认「url 或 (entryPath + source_data)」，
      // 少一个就整批 400（「第 1 条:必须提供 url 或 (plugin_entry_path + source_data)」），
      // 队列会因此整体退回单曲搜索。
      plugin_entry_path: PLUGIN_ENTRY_PATH,
      source_data: buildSongRef(item.track, item.playable?.type),
      hit_source: 'lxserver',
    }));

    songloft.log.info(
      `[LxQueueSearcher] lxserver ${shape.kind} queue "${shape.label}" ${shape.extraLog ?? ''}` +
      `total=${queue.total} take=${items.length} mode=${importMode ? 'import' : 'push'} ` +
      `preResolved=${resolver.preResolved}`,
    );

    return {
      artistName: shape.label,
      total: queue.total,
      mode: importMode ? 'import' : 'push',
      items,
      peekUrl: resolver.peekUrl,
      resolveUrl: resolver.resolveUrl,
    };
  }

  /**
   * 榜单在线歌曲：榜单名（如「热歌榜」）→ 整队播放。
   * 与歌手队列共用同一套懒解析 + lookahead + TTL + push/import 两态，仅曲目来源不同。
   */
  async searchChartQueue(
    chartName: string,
    opts?: { limit?: number; preResolve?: number; importMode?: boolean; source?: string },
  ): Promise<OnlineArtistQueue | null> {
    const name = (chartName || '').replace(/\s+/g, ' ').trim();
    if (!name) return null;

    const provider = await this.getLxProvider();
    if (!provider || !provider.isConfigured()) return null;

    const importMode = opts?.importMode === true;
    const limit = Math.max(1, Math.min(20, opts?.limit ?? 10));
    const preResolve = importMode ? 0 : Math.max(1, Math.min(limit, opts?.preResolve ?? 2));
    let queue: LXChartQueue | null;
    try {
      queue = await provider.chartQueue(name, limit, preResolve, opts?.source);
    } catch (e) {
      songloft.log.warn('[LxQueueSearcher] lxserver chart queue error: ' + String(e));
      return null;
    }
    if (!queue || queue.items.length === 0) return null;

    return this.buildLxQueue(queue, {
      importMode,
      preResolve,
      label: queue.chartName,
      artistFallback: queue.chartName,
      kind: 'chart',
      extraLog: `source=${queue.source} `,
    });
  }

  /**
   * 专辑在线歌曲：专辑名（+ 可选歌手名消歧）→ 整张专辑的曲目队列。
   * 只用内置 lxserver（type=album / albumSongs，仅 tx/wy 支持），与歌手/榜单队列共用
   * 同一套懒解析 + lookahead + TTL + push/import 两态。
   * 专辑曲目数比歌手热门榜多，limit 放宽到 50。
   */
  async searchAlbumQueue(
    albumName: string,
    opts?: { artist?: string; limit?: number; preResolve?: number; importMode?: boolean },
  ): Promise<OnlineArtistQueue | null> {
    const name = (albumName || '').replace(/\s+/g, ' ').trim();
    if (!name) return null;

    const provider = await this.getLxProvider();
    if (!provider || !provider.isConfigured()) return null;

    const importMode = opts?.importMode === true;
    const limit = Math.max(1, Math.min(50, opts?.limit ?? 30));
    const preResolve = importMode ? 0 : Math.max(1, Math.min(limit, opts?.preResolve ?? 2));
    let queue: LXAlbumQueue | null;
    try {
      queue = await provider.albumQueue(name, opts?.artist, limit, preResolve);
    } catch (e) {
      songloft.log.warn('[LxQueueSearcher] lxserver album queue error: ' + String(e));
      return null;
    }
    if (!queue || queue.items.length === 0) return null;

    return this.buildLxQueue(queue, {
      importMode,
      preResolve,
      // artistName 复用为「队列标签」，播放链路据此生成队列名（专辑名）
      label: queue.albumName,
      artistFallback: queue.artistName,
      albumFallback: queue.albumName,
      kind: 'album',
      extraLog: `artist="${queue.artistName}" source=${queue.source} `,
    });
  }
}
