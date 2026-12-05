import { loader as dependencyLoader } from './chat_loader.mjs';
const loadDependency = dependencyLoader();
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');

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
    if (name.endsWith('/song_match')) return loadDependency('../src/indexing/song_match.ts');
    assert.ok(Object.hasOwn(dependencies, name), `unexpected dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

const defaults = loadSource('../src/voicecmd/defaults.ts');
const sleepTimer = loadSource('../src/sleep_timer/index.ts', {
  '../utils/chinese_number': loadDependency('../src/utils/chinese_number.ts'),
});
const { IndexingManager } = loadSource('../src/indexing/manager.ts', {
  '../utils/chinese_number': loadDependency('../src/utils/chinese_number.ts'),
  './voice_index': loadDependency('../src/indexing/voice_index.ts'),
  './segmenter': loadSource('../src/indexing/segmenter.ts', {
    '../data/pinyin-map': loadSource('../src/data/pinyin-map.ts'),
  }),
  '../data/traditional-to-simplified-map': loadSource('../src/data/traditional-to-simplified-map.ts'),
  // 歌手名名录走宿主 REST，本用例只关心口令路由，不需要真实 HTTP
  '../utils/http': {
    callHostAPI: async () => {
      throw new Error('host API not stubbed');
    },
  },
});
const { MusicCommandService: VoiceEngine } = loadSource('../src/music/service.ts', {
  '../conversation/query': loadSource('../src/conversation/query.ts'),
  './guards': loadSource('../src/music/guards.ts'),
  '../playback/voice_resume': loadSource('../src/playback/voice_resume.ts', {
    './device_state': loadSource('../src/playback/device_state.ts'),
  }),
  '../playback/sleep_timer': loadSource('../src/playback/sleep_timer.ts', { '../sleep_timer': sleepTimer }),
  '../config/manager': {},
  '../account/manager': {},
  '../service/service': {},
  '../player/manager': { resolvePlaylistResumeStart: async () => null },
  '../indexing/manager': {},
  '../group/coordinator': {},
  '../player/url_builder': {},
  '../voicecmd/ai_analyzer': {},
  '../voicecmd/online_searcher': {},
  '../voicecmd/lx_queue_searcher': {},
  '../handlers/playlist': {},
  '../utils/http': {},
  '../utils/favorites': {},
  '../memory': {},
  '../sleep_timer': sleepTimer,
  '../voicecmd/defaults': defaults,
});

globalThis.songloft = { log: { info() { }, warn() { }, error() { } } };

function createEngine(commands = defaults.getDefaultVoiceCommands()) {
  const actions = [];
  const engine = Object.create(VoiceEngine.prototype);
  engine.enabled = true;
  engine.configManager = {
    getVoiceCommands: async () => commands,
    getConfig: async () => ({ voice_memory_enabled: false }),
    getAIConfig: async () => ({ enabled: false }),
    getDevices: async () => [{ device_id: 'speaker' }],
  };
  engine.accountManager = { getAccounts: async () => [{ id: 'account' }] };
  engine.memoryService = { setMaxRecords: async () => { } };
  engine.onlineSearcher = { isExternalSearchConfigured: async () => false };
  engine.playlistManagerMap = { get: () => undefined, cancelHourlyResumes: () => { } };
  engine.indexingManager = {
    waitForReady: async () => true,
    findPlaylistByNameWithRefresh: async name => ({ name, songCount: 3 }),
    findSongByName: async () => null,
    findSongsByArtist: () => [],
  };
  engine.executePlayPlaylist = async name => { actions.push({ type: 'play_playlist', name }); };
  engine.executePlaySong = async name => { actions.push({ type: 'play_song', name }); return null; };
  engine.executePlayArtist = async name => { actions.push({ type: 'play_artist', name }); return null; };
  engine.executePlayAlbum = async (name, artist) => { actions.push({ type: 'play_album', name, artist }); return null; };
  engine.executePlayIndexNumber = async index => { actions.push({ type: 'play_index', index }); };
  engine.executeNext = async () => { actions.push({ type: 'next' }); };
  engine.executeStop = async () => { actions.push({ type: 'stop' }); };
  engine.executeResume = async () => { actions.push({ type: 'resume' }); };
  engine.executeSetPlayMode = async () => { actions.push({ type: 'set_play_mode' }); };
  engine.executeSleepTimer = async () => { actions.push({ type: 'sleep_timer' }); };
  return { engine, actions };
}

async function handleQuery(engine, query) {
  await engine.handleMessage({
    device_id: 'speaker',
    message: { response: { answer: [{ question: query }] } },
  });
}

for (const keyword of ['播放歌单', '播放列表', '放歌单']) {
  for (const name of ['第一周', '启蒙第一周', 'sss第二周', '第3周', '第三首', '第三']) {
    test(`playlist voice and test commands preserve the name: ${keyword}${name}`, async () => {
      const { engine, actions } = createEngine();
      await handleQuery(engine, `${keyword}${name}`);
      assert.deepEqual(actions, [{ type: 'play_playlist', name }]);
      const result = await engine.testCommand(`${keyword}${name}`, 'speaker');
      assert.equal(result.commandType, 'play_playlist');
      assert.equal(result.argument, name);
      assert.equal(result.search.found, true);
      assert.deepEqual(actions[1], { type: 'play_playlist', name });
    });
  }
}

test('song names containing ordinals reach song search', async () => {
  const { engine, actions } = createEngine();
  await handleQuery(engine, '播放歌曲第一天');
  assert.deepEqual(actions, [{ type: 'play_song', name: '第一天' }]);
});

test('invalid ordinal names fall through to a configured song keyword', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'play_song').keywords.push('播放');
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '播放第一周');
  assert.deepEqual(actions, [{ type: 'play_song', name: '第一周' }]);
});

for (const [query, index] of [
  ['播放第三首', 3],
  ['播放第300首', 300],
  ['请播放第一百二十首歌。', 120],
  ['跳到第 50 首', 50],
  ['切到第1首', 1],
  ['跳转到第500', 500],
  ['跳到第三百', 300],
]) {
  test(`valid index commands still execute through both entries: ${query}`, async () => {
    const { engine, actions } = createEngine();
    await handleQuery(engine, query);
    assert.deepEqual(actions, [{ type: 'play_index', index }]);
    const result = await engine.testCommand(query, 'speaker');
    assert.equal(result.commandType, 'play_index');
    assert.deepEqual(actions[1], { type: 'play_index', index });
  });
}

test('custom contiguous index keywords remain supported', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'play_index').keywords = ['定位到第'];
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '定位到第五首');
  assert.deepEqual(actions, [{ type: 'play_index', index: 5 }]);
});

test('index execution uses the matched command instead of an earlier ordinal', async () => {
  const { engine, actions } = createEngine();
  await handleQuery(engine, '第一周听过了，请播放第三首');
  assert.deepEqual(actions, [{ type: 'play_index', index: 3 }]);
});

for (const query of ['播放第几首', '播放第0首', '播放第1.5首', '播放第几首然后第三首']) {
  test(`invalid index commands do not execute: ${query}`, async () => {
    const { engine, actions } = createEngine();
    await handleQuery(engine, query);
    assert.deepEqual(actions, []);
    const result = await engine.testCommand(query, 'speaker');
    assert.equal(result.matched, false);
  });
}

test('disabled index commands do not execute', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'play_index').enabled = false;
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '播放第三首');
  assert.deepEqual(actions, []);
});

test('search commands retain fuzzy matching', async () => {
  const { engine, actions } = createEngine();
  await handleQuery(engine, '我今天想听晴天');
  assert.deepEqual(actions, [{ type: 'play_song', name: '晴天' }]);
});

for (const query of ['继续播放', '恢复播放', '继续', '接着播', '接着放', 'resume']) {
  test(`resume commands execute through the voice and test entries: ${query}`, async () => {
    const { engine, actions } = createEngine();
    await handleQuery(engine, query);
    assert.deepEqual(actions, [{ type: 'resume' }]);
    const result = await engine.testCommand(query, 'speaker');
    assert.equal(result.commandType, 'resume');
    assert.deepEqual(actions[1], { type: 'resume' });
  });
}

test('custom resume keywords remain supported', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'resume').keywords = ['接着听音乐'];
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '接着听音乐');
  await handleQuery(engine, '继续播放');
  assert.deepEqual(actions, [{ type: 'resume' }]);
});

test('disabled resume commands do not execute', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'resume').enabled = false;
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '继续播放');
  assert.deepEqual(actions, []);
  assert.equal((await engine.testCommand('继续播放', 'speaker')).matched, false);
});

test('resume is handled before memory and AI fallback', async () => {
  const { engine, actions } = createEngine();
  const fallbacks = [];
  engine.configManager.getConfig = async () => { fallbacks.push('memory'); return { voice_memory_enabled: false }; };
  engine.configManager.getAIConfig = async () => { fallbacks.push('AI'); return { enabled: false }; };
  await handleQuery(engine, '继续播放');
  assert.deepEqual(actions, [{ type: 'resume' }]);
  assert.deepEqual(fallbacks, []);
});

for (const [query, type] of [
  ['下一首', 'next'],
  ['停止播放', 'stop'],
  ['随机播放', 'set_play_mode'],
  ['30分钟后停止播放', 'sleep_timer'],
]) {
  test(`other fixed controls remain effective: ${query}`, async () => {
    const { engine, actions } = createEngine();
    await handleQuery(engine, query);
    assert.deepEqual(actions, [{ type }]);
  });
}

for (const [keyword, type] of [
  ['播放歌单', 'play_playlist'],
  ['放歌单', 'play_playlist'],
  ['播放列表', 'play_playlist'],
  ['播放歌曲', 'play_song'],
  ['播放歌手', 'play_artist'],
]) {
  for (const name of ['继续听', '恢复播放', '下一首', '暂停', '随机播放', '取消收藏歌曲', '30分钟后停止播放', '播放歌曲晴天']) {
    test(`explicit search protects control words in the name through both entries: ${keyword}${name}`, async () => {
      const { engine, actions } = createEngine();
      await handleQuery(engine, `${keyword}${name}`);
      assert.deepEqual(actions, [{ type, name }]);
      const result = await engine.testCommand(`${keyword}${name}`, 'speaker');
      assert.equal(result.commandType, type);
      assert.equal(result.argument, name);
      assert.deepEqual(actions[1], { type, name });
    });
  }
}

test('an overlapping resume prefix cannot intercept an explicit playlist request', async () => {
  const { engine, actions } = createEngine();
  await handleQuery(engine, '继续播放歌单某某');
  const result = await engine.testCommand('继续播放歌单某某', 'speaker');
  assert.equal(result.commandType, 'play_playlist');
  assert.equal(result.argument, '某某');
  assert.deepEqual(actions, [
    { type: 'play_playlist', name: '某某' },
    { type: 'play_playlist', name: '某某' },
  ]);
});

test('custom search keywords protect their argument from longer control keywords', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'play_playlist').keywords = ['听列表'];
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '请听列表30分钟后停止播放');
  const result = await engine.testCommand('请听列表30分钟后停止播放', 'speaker');
  assert.equal(result.commandType, 'play_playlist');
  assert.equal(result.argument, '30分钟后停止播放');
  assert.deepEqual(actions, [
    { type: 'play_playlist', name: '30分钟后停止播放' },
    { type: 'play_playlist', name: '30分钟后停止播放' },
  ]);
});

test('disabled search commands protect names from enabled controls on the live voice path', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'play_playlist').enabled = false;
  const { engine, actions } = createEngine(commands);
  // 白名单要求整句精确匹配：「继续听」不能截走「播放歌单继续听」这类长句。
  await handleQuery(engine, '播放歌单继续听');
  assert.deepEqual(actions, []);
  // 测试页的 testCommand 是独立预览路径，仍按原规则匹配返回，不影响真实口令行为。
  const result = await engine.testCommand('播放歌单继续听', 'speaker');
  assert.equal(result.commandType, 'resume');
});

test('built-in stop remains available through both entries when configured stop is disabled', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'stop').enabled = false;
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '暂停');
  const result = await engine.testCommand('暂停', 'speaker');
  assert.equal(result.commandType, 'stop');
  assert.deepEqual(actions, [{ type: 'stop' }, { type: 'stop' }]);
});

test('built-in stop does not intercept an enabled search command', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'stop').enabled = false;
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '播放歌单暂停');
  const result = await engine.testCommand('播放歌单暂停', 'speaker');
  assert.equal(result.commandType, 'play_playlist');
  assert.deepEqual(actions, [
    { type: 'play_playlist', name: '暂停' },
    { type: 'play_playlist', name: '暂停' },
  ]);
});

for (const name of ['继续听', '取消收藏歌曲', '不存在的歌单']) {
  test(`playlist voice request uses the real index and playback handler: ${name}`, async t => {
    const previousHost = globalThis.songloft;
    t.after(() => { globalThis.songloft = previousHost; });
    const warnings = [];
    const speech = [];
    const plays = [];
    globalThis.songloft = {
      log: { info() { }, warn: line => warnings.push(line), error() { } },
      playlists: {
        list: async () => [
          { id: 7, name: '继续听', song_count: 3 },
          { id: 8, name: '取消收藏歌曲', song_count: 4 },
        ],
        getSongs: async () => [],
      },
      songs: { list: async () => [] },
    };
    const index = new IndexingManager();
    assert.equal((await index.refresh()).success, true);
    assert.equal(await index.waitForPlaylistCache(), true);
    const { engine, actions } = createEngine();
    engine.indexingManager = index;
    delete engine.executePlayPlaylist;
    engine.playlistManagerMap.getOrCreate = async () => ({
      prepareForNewPlayback() { },
      getPrimary: () => ({ account_id: 'account', device_id: 'speaker' }),
      setAnnounceOnSongChange() { },
      play: async (...args) => { plays.push(args); return true; },
    });
    engine.minaService = {
      stopPlay: async () => true,
      textToSpeech: async (_account, _device, text) => { speech.push(text); },
    };
    await handleQuery(engine, `播放歌单${name}`);
    assert.deepEqual(actions, []);
    if (name === '不存在的歌单') {
      assert.deepEqual(plays, []);
      assert.deepEqual(speech, [`未找到歌单：${name}`]);
      assert.ok(warnings.includes(`[MusicCommandService] Playlist not found: ${name} (indexReady=true playlists=2 refreshing=false)`));
    } else {
      assert.deepEqual(plays, [[name === '继续听' ? 7 : 8, 0]]);
      assert.deepEqual(speech, []);
    }
  });
}

// ===== AI 口令解析优先于本地搜索口令 =====
function withAI(engine, analysis) {
  engine.configManager.getAIConfig = async () => ({ enabled: true, api_url: 'https://example.test/v1', api_key: 'k' });
  engine.aiAnalyzer = { analyze: async () => analysis };
}

test('AI analysis takes priority over a matching local search command', async () => {
  const { engine, actions } = createEngine();
  withAI(engine, { action: 'play_song', params: { name: '晴天FromAI' }, confidence: 'high', rawText: '晴天FromAI' });
  await handleQuery(engine, '播放歌曲晴天FromAI');
  assert.deepEqual(actions, [{ type: 'play_song', name: '晴天FromAI' }]);
});

test('low-confidence AI falls back to the local search command', async () => {
  const { engine, actions } = createEngine();
  withAI(engine, { action: 'unknown', params: {}, confidence: 'low', rawText: '' });
  await handleQuery(engine, '播放歌单启蒙第一周');
  assert.deepEqual(actions, [{ type: 'play_playlist', name: '启蒙第一周' }]);
});

test('AI returning null falls back to the local search command', async () => {
  const { engine, actions } = createEngine();
  withAI(engine, null);
  await handleQuery(engine, '播放歌曲晴天');
  assert.deepEqual(actions, [{ type: 'play_song', name: '晴天' }]);
});

test('fixed controls still run before AI analysis', async () => {
  const { engine, actions } = createEngine();
  let called = false;
  engine.configManager.getAIConfig = async () => { called = true; return { enabled: true, api_url: 'https://example.test/v1', api_key: 'k' }; };
  engine.aiAnalyzer = { analyze: async () => ({ action: 'next', params: {}, confidence: 'high' }) };
  await handleQuery(engine, '下一首');
  assert.deepEqual(actions, [{ type: 'next' }]);
  assert.equal(called, false);
});

test('AI cooldown skips analysis after repeated failures and uses local commands', async () => {
  const { engine, actions } = createEngine();
  let calls = 0;
  engine.configManager.getAIConfig = async () => ({ enabled: true, api_url: 'https://example.test/v1', api_key: 'k' });
  engine.aiAnalyzer = { analyze: async () => { calls++; return null; } };
  for (let i = 0; i < 4; i++) await handleQuery(engine, '播放歌曲晴天');
  assert.equal(calls, 3);
  assert.equal(actions.length, 4);
  assert.ok(actions.every(a => a.type === 'play_song'));
});

test('volume requests are not intercepted by local commands or AI', async () => {
  const { engine, actions } = createEngine();
  let called = false;
  engine.configManager.getAIConfig = async () => { called = true; return { enabled: true, api_url: 'https://example.test/v1', api_key: 'k' }; };
  engine.aiAnalyzer = { analyze: async () => { called = true; return { action: 'unknown', params: {}, confidence: 'high' }; } };
  await handleQuery(engine, '大声一点');
  assert.deepEqual(actions, []);
  assert.equal(called, true);
});

test('AI cooldown state is shared with current-scoped request copies', async () => {
  const { engine } = createEngine();
  engine.aiHealth = { failures: 0, cooldownUntil: 0 };
  const scoped = Object.create(engine);
  scoped.noteAIHealth(false);
  scoped.noteAIHealth(false);
  scoped.noteAIHealth(false);
  assert.equal(engine.aiHealth.failures, 0);
  assert.ok(engine.aiHealth.cooldownUntil > Date.now());
  assert.equal(engine.aiAnalysisAvailable({ enabled: true }), false);
  assert.equal(scoped.aiAnalysisAvailable({ enabled: true }), false);
});

// ===== 播放专辑口令（本地规则，AI 关闭时兜底） =====

for (const [query, album] of [
  ['播放专辑范特西', '范特西'],
  ['放专辑《叶惠美》', '叶惠美'],
  ['我想听专辑 11月的萧邦', '11月的萧邦'],
]) {
  test(`album voice command routes to play_album: ${query}`, async () => {
    const { engine, actions } = createEngine();
    await handleQuery(engine, query);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'play_album');
    assert.equal(actions[0].name, album);
  });
}

test('album keyword alone does not trigger a lookup', async () => {
  const { engine, actions } = createEngine();
  await handleQuery(engine, '播放专辑');
  assert.deepEqual(actions, [], '没有专辑名时不打 lxserver');
});
