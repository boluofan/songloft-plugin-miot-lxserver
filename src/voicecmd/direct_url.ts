// 在线直链的「音箱可播性」判定与代理 URL 构造。
//
// 音箱（player_play_url）只可靠播放 mp3：webm/opus/ogg/flac 等需服务端转码，
// 带临时签名参数的 CDN 链需服务端代拉。单曲直推（OnlineSearcher.playSearchResult）
// 与 lxserver 队列（LxQueueSearcher）共用这套判定，抽成模块级函数避免两处各自 drift。

/// <reference types="@songloft/plugin-sdk" />

import { getHostBaseUrl } from '../utils/http';

/**
 * 直链里的临时签名/鉴权参数名（小写）。命中即视为「签名链」：音箱端直连这些 CDN 常失败，
 * 需服务端 /api/v1/proxy 代拉。覆盖常见音源签名参数，新增音源只需往这里加名字。
 * 注意不放通用无意义参数（如 t/ts/_），避免误伤带普通时间戳的可直连裸链。
 */
const SIGNED_URL_PARAMS = new Set([
  'vkey', 'guid', 'authkey', 'auth_key', 'token', 'accesstoken', 'access_token',
  'sign', 'signature', 'secretkey', 'secret_key', 'uin',
  'expires', 'expire', 'expiretime', 'expire_time', 'deadline',
  'x-cos-security-token', 'x-amz-security-token', 'temp-token', 'tempkey',
]);

/**
 * 判断直链是否音箱可直接播放。音箱只可靠播放 mp3；
 * webm/opus/ogg/flac/mka/mkv/m4a/wav 等需经 songloft 转码代理（/proxy/transcode）。
 * 判据：URL 的 mime 查询参数（youtube CDN 带 mime=audio/webm）优先，否则看扩展名。
 */
export function isSpeakerPlayableUrl(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  const mime = (u.searchParams.get('mime') || '').toLowerCase();
  if (mime === 'audio/mpeg' || mime === 'audio/mp3') return true;
  if (mime.startsWith('audio/')) return false; // webm/opus/ogg/flac/mp4/aac/mka 等
  const ext = (u.pathname.split('.').pop() || '').toLowerCase();
  return ext === 'mp3'; // 无 mime（如 go-music-dl 的 .mp3 直链）→ 仅 .mp3 直推
}

/**
 * 直链是否带临时签名/鉴权参数。签名 CDN 直链（如 *.mp3?vkey=...&guid=...）在插件侧能解析、
 * 但音箱端直连往往拉不到（实测 status=2/position=0，与格式/会员无关），需交给服务端代拉。
 * 用「URL 含签名参数」而非音源别名做判据：同一音源不同 API 源返回的链形态不同（有的裸链可直连），
 * 且签名与否才是决定音箱能否直连的本质。
 */
export function hasSignedQuery(rawUrl: string): boolean {
  // 不用 searchParams.keys()：宿主 QuickJS 的 URLSearchParams polyfill 只实现了
  // get/set/has/getAll/toString，没有 keys/entries/Symbol.iterator。迭代器在运行时抛
  // TypeError，被 catch 吞掉后签名检测恒为 false，签名链会被当裸链直推导致音箱拉不到流。
  // 直接切 query string 取参数名，Node 与 QuickJS 行为一致。
  const q = rawUrl.indexOf('?');
  if (q < 0) return false;
  const hash = rawUrl.indexOf('#', q);
  const query = hash < 0 ? rawUrl.slice(q + 1) : rawUrl.slice(q + 1, hash);
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq < 0 ? part : part.slice(0, eq);
    let key = rawKey;
    try { key = decodeURIComponent(rawKey); } catch { /* 保留原样 */ }
    if (SIGNED_URL_PARAMS.has(key.toLowerCase())) return true;
  }
  return false;
}

/**
 * 解析 no-import 直推 URL，分三种情况：
 *   1. 格式不可播（webm/opus 等）→ /api/v1/proxy/transcode 服务端转码成 mp3；
 *   2. 格式可播（mp3）但带签名参数 → /api/v1/proxy 服务端纯转发（服务端代拉，绕开音箱直连 CDN 失败）；
 *   3. 裸 mp3 无签名 → 原样直推。
 *
 * 用 server_host（音箱可达地址）而非 loopback 的 getHostAPIBaseUrl。access_token 必须是首个
 * 查询参数——部分音箱固件会把 URL 里的 & 替换为空格，导致后续参数被合并进 token 值
 * （见 url_builder.ts 同款处理）。URLSearchParams 按 set 顺序输出，故先 set access_token；
 * url 值会被自动 percent-encode，签名直链里的 & 不会污染参数分隔。
 */
export async function resolveDirectPushUrl(directUrl: string, duration?: number): Promise<string> {
  const playable = isSpeakerPlayableUrl(directUrl);
  const signed = hasSignedQuery(directUrl);
  // 裸、可播、无签名：直推，不额外绕服务端
  if (playable && !signed) return directUrl;

  const base = await getHostBaseUrl(); // 音箱可达地址（server_host），非 loopback 的 getHostAPIBaseUrl
  if (!base) {
    // server_host 未配：无法构造代理 URL，回退原样（签名链大概率播不出，但不构造坏 URL）
    songloft.log.warn('[direct_url] server_host 未配置，无法走服务端代理，原样直推（可能无法播放）');
    return directUrl;
  }
  const token = await songloft.plugin.getToken();
  const params = new URLSearchParams();
  params.set('access_token', token); // 必须第一
  params.set('url', directUrl);
  if (!playable) {
    // 格式不可解码：ffmpeg 实时转码（不入库不落盘）
    params.set('format', 'mp3');
    if (duration && duration > 0) params.set('duration', String(duration));
    return `${base}/api/v1/proxy/transcode?${params.toString()}`;
  }
  // 格式可播但带签名：服务端纯转发代拉（保 mp3 原样，不转码）
  return `${base}/api/v1/proxy?${params.toString()}`;
}
