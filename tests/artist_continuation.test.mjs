import assert from 'node:assert/strict';
import test from 'node:test';
import { loader, flush } from './chat_loader.mjs';

// 只验证「单曲播过半补同歌手在线歌曲」的装配条件，真实MusicCommandService + pm/搜索桩。
const load = loader({
  '../playback/voice_resume': {},
  '../playback/sleep_timer': {},
  '../config/manager': {},
  '../account/manager': {},
  '../service/service': {},
  '../player/manager': { resolvePlaylistResumeStart: async () => null },
  '../indexing/manager': {},
  '../group/coordinator': {},
  '../player/url_builder': { playbackOptionsOf: () => ({}), URLBuilder: { buildSongURL: async () => '' } },
  '../voicecmd/ai_analyzer': {},
  '../handlers/playlist': {},
  '../utils/http': { getHostAPIBaseUrl: async () => 'http://host', getHostBaseUrl: async () => 'http://host', callHostAPI: async () => ({}) },
  '../utils/favorites': {},
  '../memory': {},
  '../sleep_timer': {},
  '../conversation/query': {},
});
const { MusicCommandService } = load('../src/music/service.ts');

function fixture(t, lx) {
  const previous = { songloft: globalThis.songloft };
  t.after(() => { Object.assign(globalThis, previous); });
  globalThis.songloft = {
    log: { info() {}, warn() {}, error() {} },
    songs: { getById: async () => null },
  };
  const engine = Object.create(MusicCommandService.prototype);
  engine.configManager = { getConfig: async () => ({ lxserver: lx }) };
  const seed = { id: 0, title: '种子歌', artist: '某歌手', url: 'https://audio.test/seed.mp3', duration: 300 };
  let hook = null;
  const pm = {
    getCurrentSong: () => seed,
    setAnnounceOnSongChange() {},
    prepareForNewPlayback() {},
    playStandaloneSong: async () => true,
    getTotalSongs: () => 1,
    setArtistContinuationHook: (fn) => { hook = fn; },
    registerSongUrlResolver() {},
  };
  return { engine, pm, seed, hook: () => hook };
}

const offline = { enabled: false, host: '' };
const online = { enabled: true, host: 'http://lx.test:9527', artist_queue_enabled: false };

test('未启用在线时不装续播钩子（含配了地址但没开启的情况）', async t => {
  const h = fixture(t, offline);
  await h.engine.installArtistContinuation(h.pm, '某歌手');
  assert.equal(h.hook(), null);
});

test('在线未配置地址时不装续播钩子', async t => {
  const h = fixture(t, { enabled: true, host: '  ' });
  await h.engine.installArtistContinuation(h.pm, '某歌手');
  assert.equal(h.hook(), null);
});

test('启用在线即装钩子，不要求歌手队列开关；本地单曲同样走在线搜索', async t => {
  const h = fixture(t, online);
  let searched = '';
  h.engine.queueSearcher = {
    searchArtistQueue: async (name) => {
      searched = name;
      return { items: [{ title: '在线A', artist: name }], resolveUrl: async () => 'https://audio.test/a.mp3' };
    },
  };
  await h.engine.installArtistContinuation(h.pm, '某歌手');
  assert.equal(typeof h.hook(), 'function');
  const extra = await h.hook()('某歌手', () => true);
  assert.equal(searched, '某歌手');
  assert.deepEqual(extra.map(s => s.title), ['在线A']);
  assert.equal(extra[0].url, '', '直链留空，临播前再解析');
});

test('曲库里的本地单曲也装钩子，过半时用在线搜索补同歌手歌曲', async t => {
  const h = fixture(t, online);
  h.engine.queueSearcher = { searchArtistQueue: async () => null };
  const played = await h.engine.playStandaloneSong(
    { id: 42, title: '曲库歌', artist: '某歌手', url: 'http://host/song/42/play', type: 'remote', duration: 300 },
    h.pm,
  );
  assert.equal(played, true);
  await flush();
  assert.equal(typeof h.hook(), 'function');
  // 钩子内部不看种子歌来源，统一按歌手名走在线搜索。
  let searched = '';
  h.engine.queueSearcher.searchArtistQueue = async (name) => { searched = name; return null; };
  assert.deepEqual(await h.hook()('某歌手', () => true), []);
  assert.equal(searched, '某歌手');
});

test('歌手口令本地仅一首时先播本地歌，并补装在线续播钩子', async t => {
  const h = fixture(t, online);
  h.engine.cancelPendingResume = () => {};
  h.engine.playlistManagerMap = { getOrCreate: async () => h.pm };
  h.engine.indexingManager = {
    waitForPlaylistCache: async () => {},
    waitForReady: async () => true,
    resolveArtistSongs: async () => [{ id: 7, title: '唯一一首', artist: '某歌手', url: 'http://host/song/7/play', duration: 300 }],
    resolveArtistCredit: async () => '某歌手',
  };
  h.engine.queueSearcher = { searchArtistQueue: async () => null };
  h.engine.minaService = { textToSpeech: async () => {} };
  const onlySong = { ...h.seed, id: 7, title: '唯一一首' };
  h.pm.getCurrentSong = () => onlySong;
  let queued = 0;
  h.pm.playWithSongs = async () => { queued++; return true; };
  const played = await h.engine.executePlayArtist('某歌手', 'acct', 'dev');
  assert.equal(queued, 1, '本地一首也照常组队播放');
  assert.equal(played?.songName, '唯一一首');
  await flush();
  assert.equal(typeof h.hook(), 'function');
  let searched = '';
  h.engine.queueSearcher.searchArtistQueue = async (name) => { searched = name; return null; };
  await h.hook()('某歌手', () => true);
  assert.equal(searched, '某歌手', '钩子按歌手名走在线搜索');
});

test('在线搜索结果走 playSearchResult 后也会补装续播钩子', async t => {
  const h = fixture(t, online);
  h.engine.pending = true;
  h.engine.onlineSearcher = {
    playSearchResult: async () => { h.engine.pending = false; return true; },
  };
  h.engine.queueSearcher = { searchArtistQueue: async () => null };
  h.pm.getTotalSongs = () => 1;
  const candidate = { source: 'external_search', song: { title: '搜到的歌', artist: '某歌手' } };
  const played = await h.engine.playSongCandidate(candidate, h.pm, '搜到的歌', '搜到的歌', 'acct', 'dev');
  assert.equal(played.songName, '搜到的歌');
  await flush();
  assert.equal(typeof h.hook(), 'function', '外部搜索播放后应装上续播钩子');
});

test('整队接管为歌单播放时不覆盖续播钩子', async t => {
  const h = fixture(t, online);
  h.engine.onlineSearcher = { playSearchResult: async () => true };
  h.pm.getTotalSongs = () => 12;
  const originalSetHook = h.pm.setArtistContinuationHook;
  h.pm.setArtistContinuationHook = (fn) => { h.lastHookArg = fn; originalSetHook(fn); };
  const candidate = { source: 'external_search', song: { title: '搜到的歌', artist: '某歌手' } };
  await h.engine.playSongCandidate(candidate, h.pm, '搜到的歌', '搜到的歌', 'acct', 'dev');
  assert.equal(h.lastHookArg, undefined, '多曲队列不再额外装配续播钩子');
});

test('口令点歌命中本地索引时改走单曲歌手队列，播完可续播同歌手歌曲', async t => {
  const h = fixture(t, online);
  let fetchedId = 0;
  globalThis.songloft.songs.getById = async (id) => {
    fetchedId = id;
    return { id, title: '冻结', artist: '某歌手', url: 'http://host/song/9/play', duration: 289, type: 'remote' };
  };
  let standalone = null;
  h.pm.playStandaloneSong = async (song) => { standalone = song; return true; };
  h.pm.playPlaylistFromSong = async () => { throw new Error('不应再按原歌单位置播放'); };
  h.engine.queueSearcher = { searchArtistQueue: async () => null };

  const candidate = {
    source: 'local_index',
    loc: {
      songId: 9,
      songTitle: '冻结',
      artist: '某歌手',
      playlistId: 30,
      playlistName: '口令搜索',
      songIndex: 27,
    },
  };
  const played = await h.engine.playSongCandidate(candidate, h.pm, '冻结 某歌手', '冻结', 'acct', 'dev', true);

  assert.equal(fetchedId, 9, '按索引里的 songId 取完整歌曲');
  assert.equal(standalone?.title, '冻结');
  assert.equal(standalone?.artist, '某歌手');
  assert.equal(played?.songName, '冻结');
  await flush();
  assert.equal(typeof h.hook(), 'function', '本地命中的指定歌曲也要装续播钩子');
});

test('非显式点歌链路命中本地索引时仍按原歌单位置播放', async t => {
  const h = fixture(t, online);
  let playlistCall = null;
  h.pm.playPlaylistFromSong = async (playlistId, songId) => { playlistCall = { playlistId, songId }; return true; };
  h.pm.playStandaloneSong = async () => { throw new Error('不应改走临时歌手队列'); };

  const candidate = {
    source: 'local_index',
    loc: {
      songId: 9,
      songTitle: '冻结',
      artist: '某歌手',
      playlistId: 30,
      playlistName: '口令搜索',
      songIndex: 27,
    },
  };
  const played = await h.engine.playSongCandidate(candidate, h.pm, '冻结 某歌手', '冻结', 'acct', 'dev');

  assert.deepEqual(playlistCall, { playlistId: 30, songId: 9 });
  assert.equal(played?.songId, 9);
  assert.equal(played?.playlistId, 30);
});

test('保留契约：物理静音抢占开启时，口令点指定歌曲仍装配续播钩子并可追加同歌手在线歌曲', async t => {
  const h = fixture(t, online);
  // 模拟 dispatcher 已启动物理静音会话；续播装配与音量控制解耦，不应因静音而跳过。
  h.engine.minaService = { muteForTakeover: async () => 88, unmuteForTakeover: async () => true };
  const registered = [];
  h.pm.registerSongUrlResolver = (song, resolve) => registered.push([song.title, resolve]);
  h.engine.queueSearcher = {
    searchArtistQueue: async (name) => ({
      items: [
        { title: `${name}-在线1`, artist: name, url: '', duration: 200 },
        { title: `${name}-在线2`, artist: name, url: '', duration: 210 },
      ],
      resolveUrl: async () => 'https://audio.test/lazy.mp3',
    }),
  };
  const played = await h.engine.playStandaloneSong(
    { id: 42, title: '指定歌曲', artist: '某歌手', url: 'http://host/song/42/play', type: 'remote', duration: 300 },
    h.pm,
  );
  assert.equal(played, true);
  await flush();
  assert.equal(typeof h.hook(), 'function', '静音抢占不阻断续播钩子装配');
  const extra = await h.hook()('某歌手', () => true);
  assert.deepEqual(extra.map(s => s.title), ['某歌手-在线1', '某歌手-在线2'], '追加的同歌手在线歌曲正常返回');
  assert.ok(extra.every(s => s.url === ''), '追加歌曲 url 留空，临播前才解析');
  assert.equal(registered.length, 2, '每首追加歌曲都登记了逐曲解析器');
});
