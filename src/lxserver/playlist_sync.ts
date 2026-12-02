// MIoT 智能音箱插件 - lxserver 用户歌单周期同步
//
// 把用户歌单（我的收藏 + 自建）周期性同步到宿主曲库：
//   - 一个 lxserver 歌单 → 宿主一个同名歌单（带 [lx] 前缀，避免和用户手动歌单重名）
//   - 曲目以「解析型引用」入库（url 留空，播放时宿主回调 /api/music/url 现取直链）
//   - 只增不删：每轮只补新歌；宿主侧用户手动加进来的歌不会被删除
//   - 心跳：setInterval + inFlight 互斥；配置变更即重启；onDeinit 清理
//
// 不复用 OnlineSearcher.importSongs 的原因：那个方法绑在语音搜索实例上，且失败语义是
// 「整批 null」；这里要逐歌单汇报、去重、并区分「已存在」和「新入库」。

/// <reference types="@songloft/plugin-sdk" />

import type { ConfigManager } from '../config/manager';
import { getHostAPIBaseUrl } from '../utils/http';
import { createProviderCache } from './provider_cache';
import { buildSongRef, PLUGIN_ENTRY_PATH } from './ref';
import type { LXTrack, LXUserPlaylist } from './types';

/** 宿主 songs.create 的入参/返回形态（由 SDK 声明推导，避免锁死具体版本） */
type CreateInput = Parameters<typeof songloft.songs.create>[0][number];
type CreateResult = Awaited<ReturnType<typeof songloft.songs.create>>[number];

/** 同步出来的宿主歌单名前缀：一眼可辨，也避免覆盖用户同名歌单 */
export const SYNC_PLAYLIST_PREFIX = '[lx] ';

/** 首次同步的延迟：让插件初始化（索引/鉴权）先跑完，不与启动争抢 API */
const FIRST_RUN_DELAY_MS = 3000;

export interface SyncRoundResult {
  ok: boolean;
  /** 本轮处理的歌单数 */
  playlists: number;
  /** 新写入宿主曲库的曲目数（按 dedup_key 去重后的净新增） */
  added: number;
  /** 跳过/失败的原因，写日志用 */
  errors: string[];
}

/** 宿主歌单最小结构（songloft.playlists.list 返回体） */
interface HostPlaylist {
  id: number;
  name: string;
}

interface RemoteSongResponse {
  songs?: Array<{ id?: number; url?: string }>;
}

export class PlaylistSyncService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private firstTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private stopped = false;
  /** 当前心跳签名（周期分钟数）；配置里其它字段变化不应重置定时器 */
  private heartbeatSig = '';
  private lastResult: SyncRoundResult | null = null;
  private providerCache = createProviderCache();

  constructor(private configManager: ConfigManager) {}

  /** 当前配置是否应该运行同步（未启用/未配置地址/未配 token 都不跑） */
  private async shouldRun(): Promise<boolean> {
    try {
      const cfg = (await this.configManager.getConfig()).lxserver;
      return cfg?.enabled === true && !!cfg.host?.trim() && cfg.playlist_sync_enabled === true;
    } catch {
      return false;
    }
  }

  /** 配置变更后调用：按最新开关与周期重启心跳；关闭则停掉 */
  async syncFromConfig(): Promise<void> {
    if (!await this.shouldRun()) {
      this.stop();
      return;
    }
    let minutes = 60;
    try {
      const cfg = (await this.configManager.getConfig()).lxserver;
      const n = Number(cfg?.playlist_sync_interval_minutes);
      if (Number.isFinite(n) && n >= 1) minutes = Math.min(1440, Math.floor(n));
    } catch {}
    // 心跳已在跑且周期没变时不要重启：保存音量/TTS 等无关配置也会走到这里，
    // 重启会把「首次同步延迟 3 秒」反复重置，用户连续改设置就永远等不到首轮同步。
    if (this.timer !== null && this.heartbeatSig === String(minutes)) return;
    this.start(minutes);
  }

  /** 启动心跳；重复调用只会重置定时器，不会叠加 */
  start(intervalMinutes: number): void {
    this.stop();
    this.stopped = false;
    const minutes = Math.min(1440, Math.max(1, Math.floor(intervalMinutes) || 60));
    this.heartbeatSig = String(minutes);
    songloft.log.info(`[LxPlaylistSync] heartbeat started, every ${minutes} min`);
    this.firstTimer = setTimeout(() => {
      this.firstTimer = null;
      void this.tick();
    }, FIRST_RUN_DELAY_MS);
    this.timer = setInterval(() => { void this.tick(); }, minutes * 60 * 1000);
  }

  stop(): void {
    this.stopped = true;
    this.heartbeatSig = '';
    if (this.firstTimer !== null) { clearTimeout(this.firstTimer); this.firstTimer = null; }
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
  }

  getLastResult(): SyncRoundResult | null { return this.lastResult; }

  /** 心跳入口：互斥，避免上一轮没跑完时叠加 */
  private async tick(): Promise<void> {
    if (this.inFlight || this.stopped) return;
    this.inFlight = true;
    try {
      if (!await this.shouldRun()) return;
      const result = await this.runOnce();
      this.lastResult = result;
      if (!result.ok) songloft.log.warn('[LxPlaylistSync] round finished with errors: ' + result.errors.join('; '));
    } catch (e) {
      songloft.log.warn('[LxPlaylistSync] heartbeat error: ' + String(e));
    } finally {
      this.inFlight = false;
    }
  }

  /** 跑一轮同步（供手动触发/测试直接调用，不受 inFlight 与开关限制） */
  async runOnce(): Promise<SyncRoundResult> {
    const errors: string[] = [];
    let playlists = 0;
    let added = 0;

    const cached = await this.providerCache.get(this.configManager);
    if (!cached || !cached.provider.isConfigured()) {
      return { ok: false, playlists: 0, added: 0, errors: ['lxserver 未启用或未配置地址'] };
    }

    let remote: LXUserPlaylist[];
    try {
      remote = await cached.provider.getClient().userPlaylists();
    } catch (e) {
      return { ok: false, playlists: 0, added: 0, errors: ['拉取用户歌单失败: ' + String(e)] };
    }
    if (remote.length === 0) {
      return { ok: true, playlists: 0, added: 0, errors: ['用户歌单为空或 token 无效'] };
    }

    // 宿主歌单列表只拉一次；按小写名匹配，避免每轮重复建同名歌单
    let hostPlaylists: HostPlaylist[] = [];
    try {
      hostPlaylists = ((await songloft.playlists.list()) ?? []) as HostPlaylist[];
    } catch (e) {
      songloft.log.warn('[LxPlaylistSync] list host playlists failed: ' + String(e));
    }

    for (const pl of remote) {
      if (this.stopped) break;
      try {
        const targetName = SYNC_PLAYLIST_PREFIX + pl.name;
        const pid = await this.ensureHostPlaylist(hostPlaylists, targetName);
        if (!pid) { errors.push(`歌单「${pl.name}」创建失败`); continue; }
        playlists++;

        const items = this.buildRemoteItems(pl.songs, cached.config.quality);
        if (items.length === 0) continue;

        const ids = await this.batchImport(items);
        if (ids.length === 0) { errors.push(`歌单「${pl.name}」入库失败`); continue; }

        const existing = await this.existingSongIds(pid);
        const fresh = ids.filter(id => id > 0 && !existing.has(id));
        if (fresh.length === 0) continue;

        if (!await this.appendToPlaylist(pid, fresh)) {
          errors.push(`歌单「${pl.name}」写入失败`);
          continue;
        }
        added += fresh.length;
      } catch (e) {
        errors.push(`歌单「${pl.name}」同步异常: ${String(e)}`);
      }
    }

    songloft.log.info(
      `[LxPlaylistSync] round done: playlists=${playlists} added=${added} errors=${errors.length}`,
    );
    return { ok: errors.length === 0, playlists, added, errors };
  }

  /**
   * 曲目 → 宿主 songs.create 入参：解析型引用，url 留空。
   * 字段是 camelCase（桥接契约），pluginEntryPath 由宿主自动填当前插件，无需传。
   */
  private buildRemoteItems(tracks: LXTrack[], quality: string): CreateInput[] {
    const items: CreateInput[] = [];
    const seen = new Set<string>();
    for (const track of tracks) {
      if (!track.name || !track.id) continue;
      const key = `${track.source}:${track.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        title: track.name,
        artist: track.singer || '',
        album: track.album || '',
        coverUrl: track.cover || '',
        duration: track.duration || 0,
        url: '',
        sourceData: JSON.stringify(buildSongRef(track, quality)),
        dedupKey: `lxserver:${key}`,
      });
    }
    return items;
  }

  /**
   * 批量入库；返回与入参对应的宿主歌曲 id（去重后）。
   *
   * 主路径走 JS 桥接 songs.create，并传 probeMetadata:false 关掉宿主的「导入即探测」：
   * 否则每轮同步都会让宿主把整份歌单逐首解析 URL + ffprobe，在 lxserver 侧放大成几百次
   * 解析请求。本插件 SDK 锁在 2.18.0，create 的类型签名只有一个参数，故照 navidrome
   * 插件的做法显式 cast 成带 options 的版本（宿主 2.13.10 起认这个字段）。
   *
   * 桥接不可用（老宿主没有 songs.create）或返回不完整时降级到 HTTP /songs/remote，
   * 并把 camelCase 入参转回该接口的 snake_case 契约。降级路径会重新触发探测，但老宿主
   * 本就没有关闭开关，行为与改造前一致，不会更差。
   */
  private async batchImport(items: CreateInput[]): Promise<number[]> {
    if (items.length === 0) return [];

    try {
      const createWithProbe = songloft.songs.create as (
        inputs: CreateInput[],
        options: { probeMetadata: boolean },
      ) => Promise<CreateResult[]>;
      const records = await createWithProbe(items, { probeMetadata: false });
      if (
        records.length === items.length &&
        records.every(r => r && Number.isSafeInteger(r.id) && r.id > 0)
      ) {
        return records.map(r => Number(r.id));
      }
      songloft.log.warn('[LxPlaylistSync] songs.create returned incomplete result, fallback to HTTP');
    } catch (e) {
      songloft.log.info('[LxPlaylistSync] songs.create bridge unavailable, fallback to HTTP: ' + String(e));
    }
    return this.batchImportHTTP(items);
  }

  /** HTTP 兜底：老宿主没有 songs.create 桥接时走 REST，字段用 snake_case 且需显式带音源标识 */
  private async batchImportHTTP(items: CreateInput[]): Promise<number[]> {
    try {
      const token = await songloft.plugin.getToken();
      const base = await getHostAPIBaseUrl();
      const body = items.map(s => ({
        title: s.title,
        artist: s.artist,
        album: s.album,
        cover_url: s.coverUrl,
        duration: s.duration,
        url: s.url,
        plugin_entry_path: PLUGIN_ENTRY_PATH,
        source_data: s.sourceData,
        dedup_key: s.dedupKey,
      }));
      const resp = await fetch(base + '/api/v1/songs/remote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      const text = await resp.text();
      if (!resp.ok) {
        songloft.log.warn(`[LxPlaylistSync] import failed status=${resp.status}: ${text}`);
        return [];
      }
      const parsed = JSON.parse(text) as RemoteSongResponse;
      return (parsed?.songs ?? []).map(s => Number(s?.id ?? 0)).filter(id => id > 0);
    } catch (e) {
      songloft.log.warn('[LxPlaylistSync] import error: ' + String(e));
      return [];
    }
  }

  /** 按名字找宿主歌单，找不到就新建；409 同名冲突时重新拉列表再找 */
  private async ensureHostPlaylist(list: HostPlaylist[], name: string): Promise<number | null> {
    const lower = name.toLowerCase();
    const hit = list.find(p => p.name && p.name.toLowerCase() === lower);
    if (hit) return Number(hit.id);
    try {
      const token = await songloft.plugin.getToken();
      const base = await getHostAPIBaseUrl();
      const resp = await fetch(base + '/api/v1/playlists', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name, type: 'normal' }),
      });
      const text = await resp.text();
      if (resp.ok) {
        const body = JSON.parse(text) as { id?: number };
        if (body?.id) {
          list.push({ id: Number(body.id), name });
          return Number(body.id);
        }
      }
      if (resp.status === 409) {
        const fresh = ((await songloft.playlists.list()) ?? []) as HostPlaylist[];
        const found = fresh.find(p => p.name && p.name.toLowerCase() === lower);
        if (found) { list.push(found); return Number(found.id); }
      }
      songloft.log.warn(`[LxPlaylistSync] create playlist failed: ${resp.status} ${text}`);
    } catch (e) {
      songloft.log.warn('[LxPlaylistSync] create playlist error: ' + String(e));
    }
    return null;
  }

  /** 歌单里已有的歌曲 id；老宿主没有 song-ids 接口时降级到 getSongs */
  private async existingSongIds(pid: number): Promise<Set<number>> {
    try {
      const token = await songloft.plugin.getToken();
      const base = await getHostAPIBaseUrl();
      const resp = await fetch(`${base}/api/v1/playlists/${pid}/song-ids`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.ok) {
        const body = JSON.parse(await resp.text()) as { ids?: number[] };
        if (Array.isArray(body?.ids)) return new Set(body.ids.map(Number));
      }
    } catch (e) {
      songloft.log.info('[LxPlaylistSync] song-ids unavailable, fallback to getSongs: ' + String(e));
    }
    try {
      const songs = await songloft.playlists.getSongs(pid, { limit: 100000 });
      return new Set((songs ?? []).map(s => Number(s.id)));
    } catch {
      return new Set();
    }
  }

  /** 只追加，不删除已有歌曲 */
  private async appendToPlaylist(pid: number, songIds: number[]): Promise<boolean> {
    try {
      const token = await songloft.plugin.getToken();
      const base = await getHostAPIBaseUrl();
      const resp = await fetch(`${base}/api/v1/playlists/${pid}/songs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ song_ids: songIds }),
      });
      if (!resp.ok) {
        songloft.log.warn(`[LxPlaylistSync] append songs failed: ${resp.status} ${await resp.text()}`);
        return false;
      }
      return true;
    } catch (e) {
      songloft.log.warn('[LxPlaylistSync] append songs error: ' + String(e));
      return false;
    }
  }
}
