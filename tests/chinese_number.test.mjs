import assert from 'node:assert/strict';
import { loader } from './chat_loader.mjs';

// 公共数字转换：语音解析只需单向归一，搜索关键词需要双向变体。
const { chineseToNumber, normalizeChineseDigits, arabicToChineseNumberText } =
  loader()('../src/utils/chinese_number.ts');

// 语音转写/「第 N 首」用途：中文数字单向归一为阿拉伯数字，行为保持原样。
assert.equal(chineseToNumber('播放第十八首'), '播放第18首');
assert.equal(chineseToNumber('一百零五'), '105');
assert.equal(chineseToNumber('二零二六'), '2026');
assert.equal(chineseToNumber('九四六'), '946', '报号式读法逐字转写，不按加法算');
assert.equal(normalizeChineseDigits('九四六'), '946', '歌单名报号匹配仍是逐字转换');

// 搜索关键词用途：口令「十八」与专辑「18」双向互通。
assert.equal(chineseToNumber('十八'), '18');
assert.equal(arabicToChineseNumberText('18', true), '十八');
assert.equal(arabicToChineseNumberText('18', false), '一八');
assert.equal(chineseToNumber(arabicToChineseNumberText('18', true)), '18');

// 多位数同时保留逐字读法与口语读法，覆盖编号/年份与数量两种语境。
assert.equal(arabicToChineseNumberText('20', false), '二零');
assert.equal(arabicToChineseNumberText('20', true), '二十');
assert.equal(arabicToChineseNumberText('105', true), '一百零五');
assert.equal(arabicToChineseNumberText('2026', false), '二零二六');
assert.equal(arabicToChineseNumberText('2026', true), '二千零二十六');
assert.equal(chineseToNumber('二万五千'), '25000');
