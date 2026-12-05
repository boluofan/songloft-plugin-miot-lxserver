import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

// 真实 MusicCommandService 的仲裁逻辑 + 真实 IndexingManager 的判定方法，
// 只替换宿主侧依赖与索引数据。
const require = createRequire(import.meta.url);
const ts = require('typescript');

const load = loader({
  '../playback/voice_resume': {},
  '../playback/sleep_timer': {},
  '../config/manager': {},
  '../account/manager': {},
  '../service/service': {},
  '../player/manager': { resolvePlaylistResumeStart: async () => null },
  '../indexing/manager': {},
  '../group/coordinator': {},
  '../player/url_builder': {},
  '../voicecmd/ai_analyzer': {},
  '../handlers/playlist': {},
  '../utils/http': {},
  '../utils/favorites': {},
  '../memory': {},
  '../sleep_timer': {},
});
const { MusicCommandService, hasPlaylistCue } = load('../src/music/service.ts');

/** manager.ts 依赖较多，沿用 voice_index_matching.test.mjs 的转译加载方式 */
function loadSource(path, dependencies = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const exports = {};
  new Function('require', 'exports', outputText)(name => {
    if (name === './library_playlist' || name === '../player/library_playlist') {
      return loadSource('../src/player/library_playlist.ts', {});
    }
    if (name.endsWith('/song_match')) return load('../src/indexing/song_match.ts');
    assert.ok(Object.hasOwn(dependencies, name), `unexpected dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

const { IndexingManager } = loadSource('../src/indexing/manager.ts', {
  '../utils/chinese_number': load('../src/utils/chinese_number.ts'),
  './voice_index': load('../src/indexing/voice_index.ts'),
  './segmenter': loadSource('../src/indexing/segmenter.ts', {
    '../data/pinyin-map': loadSource('../src/data/pinyin-map.ts'),
  }),
  '../data/traditional-to-simplified-map': loadSource('../src/data/traditional-to-simplified-map.ts'),
  '../utils/http': { callHostAPI: async () => { throw new Error('host API not stubbed'); } },
});

globalThis.songloft = { log: { info() { }, warn() { }, error() { } } };

/** 用假数据搭一个只带索引字段的 IndexingManager */
function indexWith(songs = [], playlists = []) {
  const manager = Object.create(IndexingManager.prototype);
  manager.songs = songs;
  manager.playlists = playlists;
  return manager;
}

/** 与 manager.ts 的 normalizeForMatch 同口径：小写 + 去装饰标点（索引键就是这么建的） */
const norm = s => s.toLowerCase().replace(/[\s　《》【】「」『』〔〕〈〉（）()\[\]{}，,。.、·!！?？~～—\-_:：;；'"…]/g, '');

const song = (title, artist) => ({
  id: 1,
  title,
  artist,
  album: '',
  titleLower: norm(title),
  artistLower: norm(artist),
  albumLower: '',
  titlePinyin: '',
  artistPinyin: '',
  albumPinyin: '',
});

const playlist = (id, name, songCount = 10) => ({ id, name, nameLower: norm(name), songCount });

/** 用假索引搭一个只跑仲裁的 service 实例 */
function serviceWith(manager) {
  const engine = Object.create(MusicCommandService.prototype);
  engine.indexingManager = manager;
  return engine;
}

const intent = (action, params) => ({ action, params, confidence: 'high' });

test('歌单线索词只认明确说法', () => {
  assert.equal(hasPlaylistCue('放一下我的收藏'), true);
  assert.equal(hasPlaylistCue('播放歌单 轻柔'), true);
  assert.equal(hasPlaylistCue('放我喜欢的音乐'), true);
  assert.equal(hasPlaylistCue('播放邓紫棋'), false, '「我的」不算线索，纯歌手名不算');
  assert.equal(hasPlaylistCue('播放周杰伦的歌'), false);
});

test('无歌单线索 + AI 判成歌单 + 名字撞歌手 → 降级为按歌手播放', () => {
  const manager = indexWith([song('光年之外', 'G.E.M.邓紫棋')]);
  manager.findSongsByArtist = () => [{ songId: 1, playlistId: 0, songTitle: '光年之外', artist: 'G.E.M.邓紫棋' }];
  const engine = serviceWith(manager);

  const result = engine.arbitratePlaylistIntent('播放邓紫棋', intent('play_playlist', { playlist: '邓紫棋' }));
  assert.equal(result.action, 'play_artist');
  assert.equal(result.params.artist, '邓紫棋', '歌单名转成歌手名，不是播同名歌单');
});

test('无歌单线索 + 撞歌名但不撞歌手 → 降级为按歌名点歌', () => {
  const manager = indexWith([song('晴天', '周杰伦')]);
  manager.findSongsByArtist = () => [];
  const engine = serviceWith(manager);

  const result = engine.arbitratePlaylistIntent('播放晴天', intent('play_playlist', { playlist: '晴天' }));
  assert.equal(result.action, 'play_song');
  assert.equal(result.params.name, '晴天');
});

test('无歌单线索 + 名字与曲库无关 → 保留歌单（用户确实在说个性歌单名）', () => {
  const manager = indexWith([song('晴天', '周杰伦')]);
  const engine = serviceWith(manager);

  const result = engine.arbitratePlaylistIntent('播放轻柔', intent('play_playlist', { playlist: '轻柔' }));
  assert.equal(result.action, 'play_playlist');
  assert.equal(result.params.playlist, '轻柔');
});

test('用户明确说歌单时，即使与歌手同名也放行', () => {
  const manager = indexWith([song('光年之外', 'G.E.M.邓紫棋')]);
  const engine = serviceWith(manager);

  const result = engine.arbitratePlaylistIntent('播放歌单 邓紫棋', intent('play_playlist', { playlist: '邓紫棋' }));
  assert.equal(result.action, 'play_playlist');
});

test('有歌单线索 + AI 判成点歌 → 名字命中歌单时改判为播放歌单', () => {
  const manager = indexWith([], [playlist(5, '收藏', 12)]);
  const engine = serviceWith(manager);

  const result = engine.arbitratePlaylistIntent('放一下我的收藏', intent('play_song', { name: '我的收藏' }));
  assert.equal(result.action, 'play_playlist');
  assert.equal(result.params.playlist, '收藏', '用索引里的规范名，避免执行侧模糊匹配 miss 触发全量刷新');
});

test('已带 artist 的点歌不被改判成歌单', () => {
  const manager = indexWith([], [playlist(5, '收藏', 12)]);
  const engine = serviceWith(manager);

  const result = engine.arbitratePlaylistIntent('播放收藏的晴天', intent('play_song', { name: '收藏', artist: '周杰伦' }));
  assert.equal(result.action, 'play_song');
});

test('歌单名是歌手名或歌名时判为撞车（双向包含）', () => {
  const manager = indexWith([
    song('光年之外', 'G.E.M.邓紫棋'),
    song('晴天', '周杰伦'),
    song('Take Me Home', '8stops7'),
  ]);

  assert.equal(manager.isConfusableWithArtistOrSong('邓紫棋'), true, '歌单名比歌手短');
  assert.equal(manager.isConfusableWithArtistOrSong('周杰伦-Unknown Album'), true, '歌单名比歌手长');
  assert.equal(manager.isConfusableWithArtistOrSong('G.E.M.邓紫棋'), true, '精确同名');
  assert.equal(manager.isConfusableWithArtistOrSong('晴天'), true, '与歌名同名');
  assert.equal(manager.isConfusableWithArtistOrSong('轻柔'), false);
  assert.equal(manager.isConfusableWithArtistOrSong('AI 推荐'), false);
});

test('歌单纠偏有阈值：包含式命中才纠，编辑距离弱命中不纠，空歌单不纠', () => {
  const manager = indexWith([], [
    playlist(1, '收藏', 12),
    playlist(2, '轻柔', 3),
    playlist(3, '[lx] 菠萝丿饭喜欢的音乐', 200),
    playlist(4, '空歌单', 0),
  ]);

  assert.equal(manager.matchPlaylistName('我的收藏')?.name, '收藏');
  assert.equal(manager.matchPlaylistName('轻柔歌单')?.name, '轻柔');
  assert.equal(manager.matchPlaylistName('菠萝饭喜欢的音乐'), null, 'ASR 丢字只剩 17 分，不纠');
  assert.equal(manager.matchPlaylistName('空歌单'), null, '空歌单不纠');
});
