import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { chatOf, load } from './chat_fixture.mjs';
import { deferred, flush } from './chat_loader.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');
function loadSource(path, dependencies) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const exports = {};
  new Function('require', 'exports', outputText)(name => {
    assert.ok(Object.hasOwn(dependencies, name), `unexpected dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

// ===== MinaService 层：静音/恢复的真实 UBus 时序 =====

const constants = loadSource('../src/mina/constants.ts', { '../data/tts-commands.json': {} });
const http = { fetchWithRedirects: async t => { throw new Error('unconfigured'); } };
const { MinaHTTPClient } = loadSource('../src/mina/client.ts', {
  '../playback/device_state': loadSource('../src/playback/device_state.ts', {}),
  '../utils/cookie': { CookieJar: class { } }, '../utils/http': http,
  '../utils/crypto': {}, '../utils/debug': { isDebugLog: () => false },
  './constants': constants, '../miio/client': {},
});
const { MinaService } = loadSource('../src/service/service.ts', {
  '../mina/auth': {}, '../mina/constants': constants,
});

function serviceHarness(t) {
  const requests = [];
  let fetcher = async req => {
    const volume = req.method === 'player_get_play_status'
      ? { info: JSON.stringify({ status: 1, volume: 42 }) }
      : {};
    return { response: { status: 200, text: () => JSON.stringify({ code: 0, data: volume }) } };
  };
  http.fetchWithRedirects = async (url, options) => {
    const params = new URLSearchParams(options.body);
    const req = { url, method: params.get('method'), device: params.get('deviceId'), message: params.get('message') ? JSON.parse(params.get('message')) : undefined };
    requests.push(req);
    return fetcher(req);
  };
  const previous = globalThis.songloft;
  globalThis.songloft = { log: { info() {}, warn() {}, error() {} } };
  const client = new MinaHTTPClient({
    user_id: 'test', device_id: 'test', services: { [constants.MINA_SID]: { service_token: 'test' } },
  });
  const service = new MinaService({ getMinaClient: () => client }, {});
  t.after(() => { globalThis.songloft = previous; http.fetchWithRedirects = async t => { throw new Error('unconfigured'); }; });
  return { service, requests, setFetch: fn => { fetcher = fn; } };
}

test('静音记录原音量并设 0，恢复时设回原音量', async t => {
  const { service, requests } = serviceHarness(t);
  const gen = await service.muteForTakeover('a', 'd');
  assert.ok(gen > 0, '建立了静音会话');
  const setVolume = requests.filter(r => r.method === 'player_set_volume');
  assert.equal(setVolume.length, 1);
  assert.equal(setVolume[0].message.volume, 0, '静音设 0');

  assert.equal(await service.unmuteForTakeover('a', 'd', gen), true);
  const setVolume2 = requests.filter(r => r.method === 'player_set_volume');
  assert.equal(setVolume2.length, 2);
  assert.equal(setVolume2[1].message.volume, 42, '恢复到原音量');
});

test('恢复是幂等的：重复调用只设回一次音量', async t => {
  const { service, requests } = serviceHarness(t);
  const gen = await service.muteForTakeover('a', 'd');
  await service.unmuteForTakeover('a', 'd', gen);
  await service.unmuteForTakeover('a', 'd', gen);
  assert.equal(requests.filter(r => r.method === 'player_set_volume').length, 2);
});

test('代号不匹配时旧请求不能解除新请求的静音', async t => {
  const { service, requests } = serviceHarness(t);
  const gen = await service.muteForTakeover('a', 'd');
  assert.equal(await service.unmuteForTakeover('a', 'd', gen - 12345), false);
  assert.equal(requests.filter(r => r.method === 'player_set_volume').length, 1, '音量仍为 0');
  assert.equal(await service.unmuteForTakeover('a', 'd', gen), true);
});

test('读不到原音量时放弃静音，避免留下永久静音', async t => {
  const { service, requests, setFetch } = serviceHarness(t);
  setFetch(req => ({ response: { status: 200, text: () => JSON.stringify({ code: 0, data: { info: 'not json' } }) } }));
  assert.equal(await service.muteForTakeover('a', 'd'), 0);
  assert.equal(requests.filter(r => r.method === 'player_set_volume').length, 0, '没有下发静音');
});

test('推歌前 restoreActiveMute 等待静音完成后才恢复，时序为 0 在前原音量在后', async t => {
  const { service, requests, setFetch } = serviceHarness(t);
  let releaseStatus;
  const statusGate = deferred();
  setFetch(req => {
    if (req.method === 'player_get_play_status') {
      return statusGate.promise.then(() => ({ response: { status: 200, text: () => JSON.stringify({ code: 0, data: { info: JSON.stringify({ status: 1, volume: 55 }) } }) } }));
    }
    return Promise.resolve({ response: { status: 200, text: () => JSON.stringify({ code: 0, data: {} }) } });
  });
  const mute = service.muteForTakeover('a', 'd'); // 停在读音量
  const restore = service.restoreActiveMute('a', 'd'); // 应先看到会话，等 ready
  await flush();
  assert.equal(requests.filter(r => r.method === 'player_set_volume').length, 0, '静音尚未完成');
  statusGate.resolve();
  const gen = await mute;
  await restore;
  const setVolume = requests.filter(r => r.method === 'player_set_volume');
  assert.deepEqual(setVolume.map(r => r.message.volume), [0, 55], '先静音后恢复');
  assert.equal(gen > 0, true);
});

// ===== dispatcher 层：最早静音 + 全路径兜底恢复 =====

const { VoiceDispatcher } = load('../src/voicecmd/dispatcher.ts');

function dispatcherHarness(t, options = {}) {
  const h = chatOf(t, { interrupt_mute_enabled: options.interrupt_mute_enabled });
  const calls = [];
  const music = {
    cancelPendingResume() {}, hasFixedControl: async () => false,
    matchRuleCommand: async () => undefined, shouldPreferAI: async () => false,
    fixedControlType: async () => undefined,
    muteForTakeover: async (account, device) => { calls.push(['mute', account, device]); return 77; },
    unmuteForTakeover: async (account, device, gen) => { calls.push(['unmute', account, device, gen]); return true; },
    handleMessage: async message => { calls.push(['music', message.message.response.answer[0].question]); return true; },
    resumeUnmatched() {},
  };
  const dispatcher = new VoiceDispatcher(h.config, music, {
    status: () => ({ phase: 'completed', followup_until: 0 }),
    interruptForRouting: async () => undefined,
    submit: async () => {}, cancel: async () => {},
  }, h.playback);
  t.after(() => dispatcher.close());
  return { dispatcher, calls };
}

test('明确点歌：最早静音，处理结束后兜底恢复', async t => {
  const { dispatcher, calls } = dispatcherHarness(t);
  dispatcher.submit({ account_id: 'a', device_id: 'd', message: {
    request_id: 'r1', response: { answer: [{ question: '播放十年', intention: { query: '十年' } }] },
  } });
  await flush();
  assert.deepEqual(calls[0], ['mute', 'a', 'd'], '静音最先发起');
  assert.ok(calls.some(c => c[0] === 'music'), '走了音乐处理');
  assert.ok(calls.some(c => c[0] === 'unmute' && c[3] === 77), '兜底恢复音量');
});

test('非点歌请求不静音', async t => {
  const { dispatcher, calls } = dispatcherHarness(t, { interrupt_mute_enabled: true });
  dispatcher.submit({ account_id: 'a', device_id: 'd', message: {
    request_id: 'r2', response: { answer: [{ question: '今天天气怎么样', intention: { query: '天气' } }] },
  } });
  await flush();
  assert.equal(calls.some(c => c[0] === 'mute'), false);
  assert.equal(calls.some(c => c[0] === 'unmute'), false);
});

test('开关关闭时不静音', async t => {
  const { dispatcher, calls } = dispatcherHarness(t, { interrupt_mute_enabled: false });
  dispatcher.submit({ account_id: 'a', device_id: 'd', message: {
    request_id: 'r3', response: { answer: [{ question: '播放十年', intention: { query: '十年' } }] },
  } });
  await flush();
  assert.equal(calls.some(c => c[0] === 'mute'), false);
});

test('音乐处理抛异常时仍兜底恢复音量', async t => {
  const { dispatcher, calls } = dispatcherHarness(t);
  // 覆盖 handleMessage 抛错：直接替换私有依赖
  dispatcher.music.handleMessage = async () => { throw new Error('boom'); };
  dispatcher.submit({ account_id: 'a', device_id: 'd', message: {
    request_id: 'r4', response: { answer: [{ question: '播放十年', intention: { query: '十年' } }] },
  } });
  await flush();
  assert.ok(calls.some(c => c[0] === 'unmute' && c[3] === 77), '异常路径仍恢复音量');
});
