import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

const jsonResp = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof data === 'string' ? data : JSON.stringify(data)),
});

function baseConfig(overrides = {}) {
  return {
    enabled: true,
    host: 'http://lx.test:9527',
    token: 'tk_test',
    quality: '320k',
    allowQualityFallback: true,
    sources: ['kw', 'kg', 'tx', 'wy', 'mg'],
    searchTimeout: 6,
    urlTimeout: 12,
    artist_queue_enabled: false,
    playlist_sync_enabled: true,
    playlist_sync_interval_minutes: 60,
    ...overrides,
  };
}

const songItem = (id, name, source = 'tx') => ({
  id: `${source}_${id}`,
  name,
  singer: '歌手甲',
  source,
  interval: '04:15',
  meta: {
    name,
    singer: '歌手甲',
    source,
    songmid: id,
    interval: '04:15',
    types: [{ type: '320k' }],
  },
});

/** provider 层返回的曲目形态：client.userPlaylists() 已把收藏条目转过一遍 */
const track = (id, name, source = 'tx') => ({
  id,
  name,
  singer: '歌手甲',
  album: '',
  duration: 255,
  cover: '',
  source,
  quality: '320k',
  raw: { songmid: id, name, singer: '歌手甲', source },
});

function installSongloft(t) {
  const prev = globalThis.songloft;
  globalThis.songloft = { log: { info() {}, warn() {}, error() {} } };
  t.after(() => { globalThis.songloft = prev; });
}

// ===== 客户端：GET /api/user/list =====

test('userPlaylists 只取收藏与自建歌单，跳过试听列表', async t => {
  installSongloft(t);
  const load = loader({ '../types': {} });
  const { LxServerClient } = load('../src/lxserver/client.ts');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    requests.push(u);
    if (u.includes('/api/user/auth/verify')) return jsonResp({ valid: true, username: 'tester' });
    return jsonResp({
      defaultList: [songItem('demo', '试听歌')],
      loveList: [songItem('a1', '收藏歌')],
      userList: [{ id: 'p1', name: '自建一', list: [songItem('b1', '自建歌', 'wy')] }],
    });
  });

  const lists = await new LxServerClient(baseConfig()).userPlaylists();
  assert.equal(lists.length, 2);
  assert.deepEqual(lists.map(p => p.name), ['我的收藏', '自建一']);
  assert.equal(lists[0].id, 'love');
  assert.equal(lists[0].system, true);
  assert.equal(lists[0].songs[0].id, 'a1');
  // raw 必须是完整 songInfo（直链解析要原样回传），且 id 去掉了平台前缀
  assert.equal(lists[0].songs[0].raw.songmid, 'a1');
  assert.equal(lists[1].songs[0].source, 'wy');
  assert.ok(requests.some(u => u.endsWith('/api/user/list')));
});

test('userPlaylists 封面：顶层 picUrl 会补进 meta（kg/wy 歌单条目形态）', async t => {
  installSongloft(t);
  const load = loader({ '../types': {} });
  const { LxServerClient } = load('../src/lxserver/client.ts');
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u.includes('/api/user/auth/verify')) return jsonResp({ valid: true, username: 'tester' });
    return jsonResp({
      // 歌单条目把封面放在顶层 picUrl，meta 里没有——只认 img 会整批丢封面
      loveList: [{ ...songItem('c1', '收藏歌', 'wy'), picUrl: 'http://p1.music.126.net/a.jpg' }],
    });
  });

  const lists = await new LxServerClient(baseConfig()).userPlaylists();
  assert.equal(lists[0].songs[0].cover, 'https://p1.music.126.net/a.jpg', 'picUrl 补位并升 https');
});

test('匿名 token 不请求用户歌单', async t => {
  installSongloft(t);
  const load = loader({ '../types': {} });
  const { LxServerClient } = load('../src/lxserver/client.ts');
  let called = false;
  t.mock.method(globalThis, 'fetch', async () => { called = true; return jsonResp({}); });
  const lists = await new LxServerClient(baseConfig({ token: '' })).userPlaylists();
  assert.deepEqual(lists, []);
  assert.equal(called, false);
});

test('userPlaylists 兼容老格式：无 loveList/userList 时回退 defaultList', async t => {
  installSongloft(t);
  const load = loader({ '../types': {} });
  const { LxServerClient } = load('../src/lxserver/client.ts');
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('/api/user/auth/verify')) return jsonResp({ valid: true, username: 'tester' });
    return jsonResp({ defaultList: [songItem('old', '老格式歌')] });
  });
  const lists = await new LxServerClient(baseConfig()).userPlaylists();
  assert.equal(lists.length, 1);
  assert.equal(lists[0].name, '我的收藏');
  assert.equal(lists[0].songs[0].name, '老格式歌');
});

// ===== 同步服务 =====

function syncFixture(t, opts = {}) {
  const cfg = {
    lxserver: baseConfig(opts.configOverrides),
  };
  const remote = opts.remote ?? [
    { id: 'love', name: '我的收藏', system: true, songs: [track('a1', '收藏歌')] },
    { id: 'p1', name: '自建一', system: false, songs: [track('b1', '自建歌', 'wy')] },
  ];
  const provider = {
    isConfigured: () => opts.configured !== false,
    getClient: () => ({ userPlaylists: async () => remote }),
  };
  const configManager = { getConfig: async () => cfg };
  const requests = [];
  const createCalls = [];
  let nextId = 100;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : null;
    requests.push({ url: u, method, body });
    if (u.endsWith('/api/v1/songs/remote')) {
      return jsonResp({ songs: (body ?? []).map(() => ({ id: nextId++, url: '' })) });
    }
    if (u.endsWith('/api/v1/playlists')) return jsonResp({ id: 9, name: 'created' });
    if (u.includes('/song-ids')) return jsonResp({ ids: opts.existingIds ?? [] });
    return jsonResp({});
  });
  const prev = globalThis.songloft;
  globalThis.songloft = {
    log: { info() {}, warn() {}, error() {} },
    plugin: { getToken: async () => 'ptok' },
    songs: {
      create: async (inputs, options) => {
        createCalls.push({ inputs, options });
        if (opts.bridgeError) throw new Error(opts.bridgeError);
        if (opts.bridgeIncomplete) return inputs.slice(0, -1).map(() => ({ id: nextId++ }));
        return inputs.map(() => ({ id: nextId++ }));
      },
    },
    playlists: {
      list: async () => opts.hostPlaylists ?? [],
      getSongs: async () => (opts.hostSongs ?? []).map(id => ({ id })),
    },
  };
  t.after(() => { globalThis.songloft = prev; });
  const load = loader({
    '../utils/http': { getHostAPIBaseUrl: async () => 'http://host.test' },
    './provider_cache': {
      createProviderCache: () => ({ get: async () => ({ config: cfg.lxserver, provider }) }),
    },
  });
  const mod = load('../src/lxserver/playlist_sync.ts');
  return { svc: new mod.PlaylistSyncService(configManager), requests, createCalls, cfg, ...mod };
}

test('runOnce 为每个歌单建宿主歌单，曲目以解析型引用经桥接批量入库', async t => {
  const f = syncFixture(t);
  const r = await f.svc.runOnce();
  assert.equal(r.ok, true);
  assert.equal(r.playlists, 2);
  assert.equal(r.added, 2);

  const creates = f.requests.filter(x => x.method === 'POST' && x.url.endsWith('/api/v1/playlists'));
  assert.deepEqual(creates.map(x => x.body.name), ['[lx] 我的收藏', '[lx] 自建一']);
  // 主路径走 songs.create 桥接，且必须关掉导入即探测，否则宿主会整份歌单逐首解析 URL
  assert.equal(f.createCalls.length, 2);
  assert.deepEqual(f.createCalls.map(c => c.options), [
    { probeMetadata: false }, { probeMetadata: false },
  ]);
  assert.equal(f.requests.some(x => x.url.endsWith('/api/v1/songs/remote')), false);
  const first = f.createCalls[0].inputs[0];
  assert.equal(first.url, '');
  assert.equal(first.coverUrl, '');
  assert.equal(first.dedupKey, 'lxserver:tx:a1');
  assert.equal(JSON.parse(first.sourceData).platform, 'tx');
  // 桥接由宿主自动填 entryPath，入参不再带 snake_case 字段
  assert.equal('plugin_entry_path' in first, false);
  assert.equal('source_data' in first, false);
});

test('songs.create 抛错时降级到 HTTP /songs/remote 仍完成入库', async t => {
  const f = syncFixture(t, { bridgeError: 'bridge not found' });
  const r = await f.svc.runOnce();
  assert.equal(r.ok, true);
  assert.equal(r.added, 2);
  assert.equal(f.createCalls.length, 2);
  const imports = f.requests.filter(x => x.url.endsWith('/api/v1/songs/remote'));
  assert.equal(imports.length, 2);
  const first = imports[0].body[0];
  // 兜底路径转回 snake_case，且显式带音源标识
  assert.equal(first.plugin_entry_path, 'miot');
  assert.equal(first.dedup_key, 'lxserver:tx:a1');
  assert.equal(JSON.parse(first.source_data).platform, 'tx');
  assert.equal('sourceData' in first, false);
});

test('songs.create 返回数量不符时降级到 HTTP，避免漏入库', async t => {
  const f = syncFixture(t, { bridgeIncomplete: true });
  const r = await f.svc.runOnce();
  assert.equal(r.ok, true);
  assert.equal(r.added, 2);
  assert.equal(f.requests.filter(x => x.url.endsWith('/api/v1/songs/remote')).length, 2);
});

test('只增不删：已有歌曲不重复追加，也不会删除宿主用户手动加的歌', async t => {
  const f = syncFixture(t, {
    hostPlaylists: [{ id: 1, name: '[lx] 我的收藏' }, { id: 2, name: '[lx] 自建一' }],
    existingIds: [100, 999],
  });
  const r = await f.svc.runOnce();
  assert.equal(r.added, 1);
  const creates = f.requests.filter(x => x.method === 'POST' && x.url.endsWith('/api/v1/playlists'));
  assert.equal(creates.length, 0);
  const appends = f.requests.filter(x => x.method === 'POST' && x.url.endsWith('/songs'));
  assert.deepEqual(appends[0].body.song_ids, [101]);
  assert.ok(!f.requests.some(x => x.method === 'DELETE'));
});

test('未启用 lxserver 时 runOnce 返回失败而不发请求', async t => {
  const f = syncFixture(t, { configured: false });
  const r = await f.svc.runOnce();
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /未启用/);
  assert.equal(f.requests.length, 0);
});

test('start 注册心跳与首次延迟，stop 清理两个定时器', async t => {
  const f = syncFixture(t);
  const orig = {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const intervals = [];
  const timeouts = [];
  globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length - 1; };
  globalThis.clearInterval = id => { if (intervals[id]) intervals[id].cleared = true; };
  globalThis.setTimeout = (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length - 1; };
  globalThis.clearTimeout = id => { if (timeouts[id]) timeouts[id].cleared = true; };
  t.after(() => Object.assign(globalThis, orig));

  f.svc.start(15);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 15 * 60 * 1000);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].ms, 3000);
  f.svc.stop();
  assert.equal(intervals[0].cleared, true);
  assert.equal(timeouts[0].cleared, true);
});

test('syncFromConfig 在开关关闭时不启动心跳', async t => {
  const f = syncFixture(t, { configOverrides: { playlist_sync_enabled: false } });
  const orig = { setInterval: globalThis.setInterval, setTimeout: globalThis.setTimeout };
  let timers = 0;
  globalThis.setInterval = () => { timers++; return 0; };
  globalThis.setTimeout = () => { timers++; return 0; };
  t.after(() => Object.assign(globalThis, orig));
  await f.svc.syncFromConfig();
  assert.equal(timers, 0);
});

test('周期没变时重复 syncFromConfig 不重置心跳（避免首次同步被反复推迟）', async t => {
  const f = syncFixture(t);
  const orig = {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  let registers = 0;
  globalThis.setInterval = () => { registers++; return 0; };
  globalThis.clearInterval = () => {};
  globalThis.setTimeout = () => { registers++; return 0; };
  globalThis.clearTimeout = () => {};
  t.after(() => Object.assign(globalThis, orig));

  await f.svc.syncFromConfig();
  const afterFirst = registers;
  assert.ok(afterFirst >= 2);
  // 模拟保存音量等无关配置后再次联动：周期未变，不应重新注册定时器
  await f.svc.syncFromConfig();
  assert.equal(registers, afterFirst);
  // 周期变化则应重启
  f.cfg.lxserver.playlist_sync_interval_minutes = 30;
  await f.svc.syncFromConfig();
  assert.ok(registers > afterFirst);
});
