// 中文数字 ↔ 阿拉伯数字公共实现。两类用途要分清：
// 1. 语音转写/「第 N 首」序号解析：把中文数字单向归一成阿拉伯数字，供程序比较或取序号；
// 2. 搜索关键词：同一数字生成多种写法的查询变体，让「十八」能搜到「18」、反之亦然；
//    候选匹配时再把两边统一成阿拉伯数字比较，提高命中率。
// 原来 sleep_timer / indexing / lxserver 各自维护一套，这里收敛为公共基础转换。

/** 中文个位数字：包含语音常见的「〇」与「两」 */
const CN_DIGIT_VALUES: Record<string, number> = {
  '〇': 0, '零': 0, '一': 1, '二': 2, '两': 2, '三': 3,
  '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
};

const CN_UNIT_VALUES: Record<string, number> = {
  '十': 10, '百': 100, '千': 1000, '万': 10000, '亿': 100000000,
};

const ARABIC_DIGIT_NAMES = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/** 逐字转写：九四六 → 946、一九九九 → 1999、一八 → 18（歌单名/编号这类报号式读法） */
export function normalizeChineseDigits(text: string): string {
  return Array.from(String(text ?? ''))
    .map(ch => (CN_DIGIT_VALUES[ch] === undefined ? ch : String(CN_DIGIT_VALUES[ch])))
    .join('');
}

/**
 * 解析一段完整中文数字：含十/百/千/万/亿时按位值换算，无法解析返回 null。
 * 万/亿之前的部分先结算成小节，避免「二万五千」被算成 20000+5000 之外的错误值。
 */
function parseChineseSegment(seg: string): number | null {
  let total = 0;
  let section = 0;
  let current = 0;
  let hasUnit = false;
  for (const ch of seg) {
    if (CN_DIGIT_VALUES[ch] !== undefined) {
      current = CN_DIGIT_VALUES[ch];
    } else if (ch === '十') {
      section += (current === 0 ? 1 : current) * 10;
      current = 0;
      hasUnit = true;
    } else if (ch === '百' || ch === '千') {
      if (current === 0) return null;
      section += current * CN_UNIT_VALUES[ch];
      current = 0;
      hasUnit = true;
    } else if (ch === '万' || ch === '亿') {
      total += (section + current || 1) * CN_UNIT_VALUES[ch];
      section = 0;
      current = 0;
      hasUnit = true;
    } else {
      return null;
    }
  }
  const result = total + section + current;
  return result === 0 && !hasUnit ? null : result;
}

/**
 * 中文数字转阿拉伯数字（语音识别常见输出）。
 * 含位值单位的连续片段整体换算（十八→18、一百零五→105、二万五千→25000）；
 * 纯数字串逐字转写（九四六→946、一八→18），避免把报号误算成加法。
 */
export function chineseToNumber(text: string): string {
  const digitChars = '〇零一二两三四五六七八九';
  const segmentRe = new RegExp(`[${digitChars}十百千万亿]+`, 'g');
  return String(text ?? '').replace(segmentRe, (seg) => {
    if (!/[十百千万亿]/.test(seg)) return normalizeChineseDigits(seg);
    const parsed = parseChineseSegment(seg);
    return parsed === null ? seg : String(parsed);
  });
}

/**
 * 整数转中文口语读法（20→二十、105→一百零五、2026→二千零二十六），支持到「亿」。
 * 10~19 省略开头的「一」，与「第五十首」这类语音表述一致。
 */
export function integerToChineseNumber(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '';
  if (value === 0) return '零';
  if (value >= 10 && value < 20) {
    return '十' + (value % 10 ? ARABIC_DIGIT_NAMES[value % 10] : '');
  }
  const section = (n: number): string => {
    const units = ['', '十', '百', '千'];
    let out = '';
    let pendingZero = false;
    for (let i = 3; i >= 0; i--) {
      const digit = Math.floor(n / 10 ** i) % 10;
      if (digit === 0) {
        if (out) pendingZero = true;
      } else {
        if (pendingZero) out += '零';
        pendingZero = false;
        out += ARABIC_DIGIT_NAMES[digit] + units[i];
      }
    }
    return out;
  };
  if (value < 10000) return section(value);
  if (value < 100000000) {
    const wan = Math.floor(value / 10000);
    const rest = value % 10000;
    return section(wan) + '万' + (rest ? (rest < 1000 ? '零' : '') + section(rest) : '');
  }
  const yi = Math.floor(value / 100000000);
  const rest = value % 100000000;
  return section(yi) + '亿' + (rest ? (rest < 10000 ? '零' : '') + integerToChineseNumber(rest) : '');
}

/**
 * 阿拉伯数字反向转中文，用于专辑名本身是中文数字时补搜。
 * positional=false 逐字读（2026→二零二六，适合编号/年份）；
 * positional=true 按位读（20→二十、105→一百零五，适合数量/顺序）。
 */
export function arabicToChineseNumberText(value: string, positional = false): string {
  return String(value ?? '').replace(/\d+/g, (digits) => {
    if (!positional) return Array.from(digits).map(d => ARABIC_DIGIT_NAMES[Number(d)]).join('');
    const num = Number(digits);
    return Number.isSafeInteger(num) ? integerToChineseNumber(num) : digits;
  });
}
