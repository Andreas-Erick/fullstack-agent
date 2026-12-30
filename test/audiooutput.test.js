// The voice follows the computer's audio output (renderer/js/voicecommon.js): a headset that connects
// after the AudioContext was opened used to leave every reply playing into the old output. Nothing failed
// (the clock ran, clips ended on time, the face spoke), there was just no sound. The stand-in context
// behaves like Chromium's: it stays on the device it opened, setSinkId to the sink it already has does
// nothing, and a swap leaves it suspended.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { ROOT, tmpDir } = require('./helpers');

const ESM = tmpDir('nexus-audioout-');
fs.writeFileSync(path.join(ESM, 'package.json'), '{"type":"module"}');
for (const f of ['voicecommon.js', 'audiooutput.js']) if (fs.existsSync(path.join(ROOT, 'renderer/js', f))) fs.copyFileSync(path.join(ROOT, 'renderer/js', f), path.join(ESM, f));
fs.writeFileSync(path.join(ESM, 'state.js'), 'export const state = { settings: {} };');
fs.writeFileSync(path.join(ESM, 'perfcore.js'), "export const profile = () => 'full';");
fs.writeFileSync(path.join(ESM, 'util.js'), 'export const logEvent = (...a) => globalThis.__log.push(a);');
test.after(() => fs.rmSync(ESM, { recursive: true, force: true }));

const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));
let run = 0;

// A computer with one default output, and Chromium's AudioContext on it.
async function computer({ sinkFails = false } = {}) {
  const pc = { output: 'speakers', opened: [], listeners: [] };
  globalThis.__log = [];
  class AudioContext extends EventTarget {
    constructor() {
      super();
      this.state = 'running';
      this.sinkId = '';
      this.destination = {};
      this.plays = pc.output;
      pc.ac = this;
    }
    createAnalyser() {
      return { connect() {} };
    }
    async setSinkId(id) {
      if (sinkFails) throw new Error('no such sink');
      const same = typeof id === 'string' && id === this.sinkId;
      await null;
      if (same) return;
      this.sinkId = id;
      this.state = 'suspended';
      this.plays = id === '' ? pc.output : 'nothing';
      pc.opened.push(this.plays);
    }
    async suspend() {
      this.state = 'suspended';
    }
    async resume() {
      this.state = 'running';
    }
  }
  globalThis.AudioContext = AudioContext;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { addEventListener: (type, fn) => type === 'devicechange' && pc.listeners.push(fn) } } });
  pc.connect = (output) => {
    pc.output = output;
    for (const fn of pc.listeners) fn();
  };
  pc.voice = await import(`${pathToFileURL(path.join(ESM, 'voicecommon.js')).href}?run=${++run}`);
  return pc;
}

test('a headset that connects after the voice was opened is where the next words play', async () => {
  const pc = await computer();
  pc.voice.ctx();
  assert.equal(pc.ac.plays, 'speakers');
  pc.connect('headset');
  await settle();
  assert.equal(pc.ac.plays, 'headset');
  assert.equal(pc.ac.state, 'running', 'swapping the output suspends the context: it must run again');
  assert.ok(globalThis.__log.some(([level, event]) => level === 'info' && event === 'audio output reopened'));
});

test('a burst of device changes opens the output once, on the last device', async () => {
  const pc = await computer();
  pc.voice.ctx();
  pc.connect('dock');
  pc.connect('monitor');
  pc.connect('headset');
  await settle();
  assert.deepEqual(pc.ac.plays, 'headset');
  assert.deepEqual(pc.opened, ['nothing', 'headset']);
});

test('a change while the output is being reopened is not lost', async () => {
  const pc = await computer();
  pc.voice.ctx();
  const real = pc.ac.setSinkId.bind(pc.ac);
  let first = true;
  pc.ac.setSinkId = async (id) => {
    await real(id);
    if (id === '' && first) {
      first = false;
      pc.connect('headset 2');
    }
  };
  pc.connect('headset');
  await settle(1200);
  assert.equal(pc.ac.plays, 'headset 2');
  assert.equal(pc.ac.state, 'running');
});

test('before the voice was ever used a device change opens nothing', async () => {
  const pc = await computer();
  pc.connect('headset');
  await settle();
  assert.equal(pc.ac, undefined);
  pc.voice.ctx();
  assert.equal(pc.ac.plays, 'headset');
});

test('an output that broke (the context reports an error) is opened again', async () => {
  const pc = await computer();
  pc.voice.ctx();
  pc.ac.state = 'suspended';
  pc.output = 'headset';
  pc.ac.dispatchEvent(new Event('error'));
  await settle();
  assert.equal(pc.ac.plays, 'headset');
  assert.equal(pc.ac.state, 'running');
});

test('an output that cannot be reopened is a warning, and the context runs on', async () => {
  const pc = await computer({ sinkFails: true });
  pc.voice.ctx();
  pc.connect('headset');
  await settle();
  assert.equal(pc.ac.state, 'running');
  assert.ok(globalThis.__log.some(([level, event]) => level === 'warn' && event === 'audio output not reopened'));
});
