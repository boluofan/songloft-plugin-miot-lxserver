import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

// 真实 MusicCommandService + 真实 LxQueueSearcher，只 mock 宿主侧依赖。
const load = loader({
  '../playback/voice_resume': {},
  '../playback/sleep_timer': {},
  '../config/manager': {},
  '../account/manager': {},
  '../service/service': {},
  '../player/manager': { resolvePlaylistResumeStart: async () => null },
  '../indexing/manager': {},
  '../group/coordinator': {},
  '../player/url_builder': {
    playbackOptionsOf: config => ({ forceMP3: config.force_mp3 }),
    URLBuilder: { buildSongURL: async song => `http://host${song.url}` },
  },
  '../voicecmd/ai_analyzer': {},
  '../handlers/playlist': {},
  '../utils/http': {
    getHostAPIBaseUrl: async () => 'http://host',
    getHostBaseUrl: async () => 'http://host',
    callHostAPI: async () => ({}),
  },
  '../utils/favorites': {},
  '../memory': {},
  '../sleep_timer': {},
});
const { MusicCommandService } = load('../src/music/service.ts');
const { OnlineSearcher } = load('../src/voicecmd/online_searcher.ts');
const { LxQueueSearcher } = load('../src/voicecmd/lx_queue_searcher.ts');

const jsonResp = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(data),
});

function fixture(t, { albumFound = false } = {}) {
  const previous = { songloft: globalThis.songloft, fetch: globalThis.fetch };
  t.after(() => { Object.assign(globalThis, previous); });
  const requests = [], speech = [], plays = [];
  const config = {
    search_priority: 'parallel',
    external_search_enabled: false,
    external_search_timeout: 2,
    external_search_sources: [],
    external_search_no_import: true,
    lxserver: {
      enabled: true, host: 'http://lx.test:9527', token: '', quality: '320k',
      allowQualityFallback: true, sources: ['wy'], searchTimeout: 6, urlTimeout: 12,
    },
  };
  globalThis.songloft = {
    log: { info() {}, warn() {}, error() {} },
    plugin: { getToken: async () => 'fixture-token' },
  };
  globalThis.fetch = async (url) => {
    requests.push(url);
    if (url.includes('/api/music/search')) {
      if (url.includes('type=album')) {
        return jsonResp(albumFound
          ? [{ name: '18', artistName: '邓紫棋', id: 'alb1', source: 'wy' }]
          : []);
      }
      return jsonResp([{ name: '邓紫棋', id: 'art1', source: 'wy', alias: ['G.E.M.'] }]);
    }
    if (url.includes('/api/music/artistSongs')) {
      return jsonResp([1, 2].map(i => ({
        name: `歌手曲${i}`, singer: '邓紫棋', source: 'wy', songmid: `s${i}`,
        interval: '04:00', types: [{ type: '320k' }],
      })));
    }
    if (url.includes('/api/music/albumSongs')) {
      return jsonResp({ list: [{ name: '专辑曲', singer: '邓紫棋', source: 'wy', songmid: 'a1', interval: '04:00', types: [{ type: '320k' }] }], total: 1 });
    }
    if (url.includes('/api/music/url')) return jsonResp({ url: 'https://audio.test/song.mp3', type: '320k' });
    return jsonResp([]);
  };
  const pm = {
    isPlaying: () => false,
    hasPlaylist: () => false,
    prepareForNewPlayback: () => {},
    setAnnounceOnSongChange() {},
    setSongUrlResolver() {},
    playWithSongs: async (...args) => { plays.push(args); return true; },
    getCurrentSong: () => ({ id: 0, title: '歌手曲1', artist: '邓紫棋' }),
  };
  const engine = Object.create(MusicCommandService.prototype);
  engine.cancelPendingResume = () => {};
  engine.configManager = { getConfig: async () => config };
  engine.playlistManagerMap = { get: () => pm, getOrCreate: async () => pm };
  engine.minaService = {
    stopPlay: async () => true,
    textToSpeech: async (_a, _d, text) => speech.push(text),
  };
  engine.onlineSearcher = new OnlineSearcher(engine.configManager);
  engine.queueSearcher = new LxQueueSearcher(engine.configManager);
  return { engine, requests, speech, plays };
}

test('play_album 只有歌手没专辑名：降级播该歌手的在线队列', async t => {
  const h = fixture(t);
  const played = await h.engine.executePlayAlbum('', '邓紫棋', 'account', 'speaker');
  assert.ok(played, '不应静默失败');
  assert.equal(played.artist, '邓紫棋');
  assert.ok(h.speech.includes('正在加载歌手邓紫棋的歌曲'), '给出明确提示');
  assert.equal(h.plays.length, 1);
  assert.equal(h.plays[0][3], '歌手: 邓紫棋');
  assert.ok(h.requests.some(url => url.includes('type=singer')), '确实走了歌手队列');
});

test('play_album 专辑没搜到但有歌手名：降级播该歌手的在线队列', async t => {
  const h = fixture(t, { albumFound: false });
  const played = await h.engine.executePlayAlbum('不存在名字', '邓紫棋', 'account', 'speaker');
  assert.ok(played, '专辑失败后仍应有声音');
  assert.ok(h.speech.includes('没找到专辑不存在名字'), '先如实告知专辑没找到');
  assert.ok(h.speech.includes('正在加载歌手邓紫棋的歌曲'));
  assert.equal(h.plays[0][3], '歌手: 邓紫棋');
});

test('play_album 专辑和歌手都没有：给出提示而不是静默失败', async t => {
  const h = fixture(t);
  assert.equal(await h.engine.executePlayAlbum('', '', 'account', 'speaker'), null);
  assert.ok(h.speech.includes('请告诉我专辑名'));
  assert.equal(h.plays.length, 0);
});
