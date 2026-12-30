// The window's decorative loops hold still while the user waits for the offline voice (renderer/js/
// offlinevoice.js voiceAwaited → hud.js yieldToVoice → body.fx-yield): they share the GPU process with it.
// The real offlinevoice.js on the real model host, with a stand-in worker.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { ROOT, tmpDir } = require('./helpers');

const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const dir = tmpDir('siren-voiceyield-');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
for (const f of ['offlinevoice.js', 'ttsjobs.js', 'modelhost.js', 'kokorotext.js', 'speechplan.js', 'mathtext.js', 'phrasecore.js', 'perfcore.js', 'perfcore.mjs']) fs.copyFileSync(path.join(ROOT, 'renderer/js', f), path.join(dir, f));
fs.mkdirSync(path.join(dir, 'faces'));
const standIns = {
  'package.json': '{"type":"module"}',
  'util.js': 'export const emitted = []; export const emit = (name) => emitted.push(name); export const toastError = () => {}; export const logEvent = () => {};',
  'state.js': "export const state = { settings: { voice: { engine: 'local', localVoice: 'af_heart', speed: 1 }, ui: {}, perf: {} }, voiceWorking: false, voiceAwaited: false };",
  'faces/env.js': 'export const env = { maxFps: () => 0 };',
  'perf.js': 'export const perfReady = Promise.resolve();',
  'voicecommon.js': 'export const ctx = () => ({ createBuffer: () => ({ copyToChannel() {} }) }); export const timers = { setTimeout, clearTimeout, now: () => 0 }; export const byProfile = () => "full";',
};
for (const [f, text] of Object.entries(standIns)) fs.writeFileSync(path.join(dir, f), text);

test('the loops yield only while a sentence the user waits for is out, never for a filler, the phone or the load', async () => {
  global.Worker = class {
    postMessage() {}
    terminate() {}
  };
  global.document = { querySelector: () => null, hasFocus: () => true, visibilityState: 'visible' };
  const at = (f) => import(pathToFileURL(path.join(dir, f)).href);
  const { localVoice } = await at('offlinevoice.js');
  const { state } = await at('state.js');
  const { emitted } = await at('util.js');
  const told = () => emitted.filter((n) => n === 'voice-awaited').length;
  const audio = (id) => localVoice.onMessage({ type: 'audio', id, samples: new Float32Array(1), timing: {} });

  const first = localVoice.speak('Hello there.');
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(state.voiceWorking, true);
  assert.strictEqual(state.voiceAwaited, false, 'a model that still loads (or downloads, for minutes) freezes nothing');
  localVoice.onMessage({ type: 'ready', device: 'webgpu' });
  assert.strictEqual(state.voiceAwaited, true, 'loaded: the waiting sentence is being made');
  audio(1);
  await first;
  assert.strictEqual(state.voiceAwaited, false);
  assert.strictEqual(told(), 2, 'told once per change');

  const others = [localVoice.speak('Hm.', { quiet: true }), localVoice.speak('For the phone.', { keep: true })];
  assert.strictEqual(state.voiceWorking, true);
  assert.strictEqual(state.voiceAwaited, false, 'nobody waits here for those');
  audio(2);
  audio(3);
  await Promise.all(others);

  const stopped = localVoice.speak('Never mind this.');
  assert.strictEqual(state.voiceAwaited, true);
  localVoice.cancelQueued();
  assert.strictEqual(await stopped, null);
  assert.strictEqual(state.voiceAwaited, false, 'a stop lets go');

  const lost = localVoice.speak('And this.');
  localVoice.unload();
  await assert.rejects(lost);
  assert.strictEqual(state.voiceAwaited, false, 'so does the worker going');
  clearInterval(localVoice.timer);
});

test('the window yields while she is silent, and entrances still run', () => {
  const hud = read('renderer/js/hud.js');
  assert.match(hud, /toggle\('fx-yield', state\.voiceAwaited && !state\.playing\)/);
  assert.match(hud, /on\('voice-awaited', yieldToVoice\)/);
  assert.match(hud, /on\('agent-state', [^\n]*yieldToVoice\(\)/, 'her voice starting or ending lets go or holds again');
  const css = read('renderer/styles.css');
  assert.match(css, /body:is\(\.fx-rest, \.fx-yield\) \*, [^{]*::before, [^{]*::after \{ animation-play-state: paused !important; \}/);
  assert.match(css, /body:is\(\.fx-rest, \.fx-yield\) :is\(\.view, \.msg, \.toast[^{]*body:is\(\.fx-rest, \.fx-yield\) \.hud-cascade \* \{ animation-play-state: running !important; \}/);
  assert.doesNotMatch(css, /\.fx-yield[^{]*\{ animation: none/, 'paused, never reset: the scene would jump');
});
