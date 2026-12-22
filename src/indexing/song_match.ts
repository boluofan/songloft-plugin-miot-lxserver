import { segmentQuery, toPinyin } from './segmenter';
import { traditionalToSimplifiedMap } from '../data/traditional-to-simplified-map';

/** Voice matching score, not a statistical probability. */
export const DEFAULT_SONG_MATCH_THRESHOLD = 70;

/** 单条语音搜索的本地候选扫描预算，防止大曲库在 QuickJS 里长时间阻塞。 */
export const VOICE_SEARCH_BUDGET_MS = 6000;

export function normalizeSongMatchThreshold(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(100, value)) : DEFAULT_SONG_MATCH_THRESHOLD;
}

function normalize(text: string): string {
  const digits: Record<string, string> = { '零': '0', '〇': '0', '一': '1', '二': '2', '两': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9' };
  return Array.from(text || '', ch => traditionalToSimplifiedMap[ch] ?? ch).join('')
    .toLowerCase().replace(/[零〇一二两三四五六七八九]/g, ch => digits[ch])
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

function similarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0;i < a.length;i++) {
    const next = [i + 1];
    for (let j = 0;j < b.length;j++) {
      next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (a[i] === b[j] ? 0 : 1)));
    }
    row = next;
  }
  return 1 - row[b.length] / Math.max(a.length, b.length);
}

/** 纯中文查询命中歌手名时的覆盖率约束：避免「传奇」误命中「凤凰传奇」。 */
const CJK_ONLY_RE = /^[㐀-䶿一-鿿豈-﫿]+$/;

/**
 * 歌手名包含查询词时是否允许命中。
 * 命中完整署名（周杰伦 / 王力宏 中的一位）或双语署名里的完整中文段（Jay周杰伦）仍算命中；
 * 否则要求查询覆盖歌手名不少于 2/3，避免短歌名只命中长歌手名的一部分。
 */
function artistContainmentOK(query: string, field: string, rawArtist: string): boolean {
  if (!CJK_ONLY_RE.test(query)) return true; // 英文/混合词保留原有包含匹配
  if (Array.from(query).length < 2) return true;
  // 原始署名按常见分隔符拆开，任一段完整等于查询即算命中。
  const segments = new Set<string>([field]);
  for (const part of (rawArtist || '').split(/[/,，、;；&＆]/u)) {
    const key = normalize(part);
    if (key) segments.add(key);
  }
  // 双语署名：从连续片段里提取中文段（Jay周杰伦 → 周杰伦）。
  for (const seg of [...segments]) {
    for (const run of seg.match(/[㐀-䶿一-鿿豈-﫿]+/gu) ?? []) {
      if (run) segments.add(run);
    }
  }
  for (const seg of segments) {
    if (seg === query) return true;
    if (seg.includes(query) && Array.from(query).length / Array.from(seg).length >= 2 / 3) return true;
  }
  return false;
}

function fieldScore(query: string, field: string, phonetics: Map<string, string[]>, artist = false, rawField = ''): number {
  if (!query || !field) return 0;
  if (query === field) return 100;
  if (field.includes(query)) return artist && !artistContainmentOK(query, field, rawField) ? 0 : 95;
  const q = Array.from(query), f = Array.from(field);
  // A returned short title must cover the requested title, rather than win by substring alone.
  if (query.includes(field)) return 90 * f.length / q.length;
  if (q.length < 2 || f.length < 2) return 0;
  const literal = similarity(q, f) * 100;
  // Compare syllables rather than letters so unrelated pinyin prefixes cannot inflate the score.
  const syllables = (text: string): string[] => {
    let value = phonetics.get(text);
    if (!value) { value = toPinyin(text).split(' '); phonetics.set(text, value); }
    return value;
  };
  const phonetic = similarity(syllables(query), syllables(field)) * 95;
  return Math.max(literal, phonetic);
}

export function prepareSongMatch(query: string): (title: string, artist: string) => number {
  const tokens = segmentQuery(query).map(normalize).filter(Boolean);
  const wholeQuery = normalize(query);
  const phonetics = new Map<string, string[]>();
  return (title, artist) => {
    if (!tokens.length) return 0;
    const t = normalize(title), a = normalize(artist);
    if (wholeQuery === t || (a && (wholeQuery === t + a || wholeQuery === a + t))) return 100;
    let total = 0;
    for (const token of tokens) {
      const combined = a && (token === t + a || token === a + t) ? 95 : 0;
      const score = token === t ? 100 : Math.max(fieldScore(token, t, phonetics), fieldScore(token, a, phonetics, true, artist) * 0.9, combined);
      if (score === 0 && Array.from(token).length >= 2) return 0;
      total += score;
    }
    return total / tokens.length;
  };
}

export function songMatchScore(query: string, title: string, artist: string = ''): number {
  return prepareSongMatch(query)(title, artist);
}

/** 最多尝试三个连接词位置；原始标题优先，保留“的”属于歌名的可能。 */
export function artistTitleQueries(text: string): { artist: string; title: string }[] {
  const result: { artist: string; title: string }[] = [];
  if (text.length > 120) return result;
  for (let i = 1; i < text.length - 1 && result.length < 3; i++) {
    if (text[i] !== '的') continue;
    const artist = text.slice(0, i).trim(), title = text.slice(i + 1).trim();
    if (artist && title) result.push({ artist, title });
  }
  return result;
}
