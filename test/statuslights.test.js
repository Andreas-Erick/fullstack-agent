// Which state each title-bar light is in, and when it is checked (renderer/js/statuslights.js), through
// the module's interface with fake probes. The bug it guards: a slow answer about the brain used before
// (a dead local server gives up after 10 s) marked the brain switched to meanwhile as unreachable.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { ROOT, tmpDir } = require('./helpers');

const ESM = tmpDir('nexus-statuslights-');
fs.writeFileSync(path.join(ESM, 'package.json'), '{"type":"module"}');
for (const f of ['statuslights.js', 'statuscore.js', 'braintable.mjs']) fs.copyFileSync(path.join(ROOT, 'renderer/js', f), path.join(ESM, f));
test.after(() => fs.rmSync(ESM, { recursive: true, force: true }));

let mod;
let pillText;
test.before(async () => {
  mod = await import(pathToFileURL(path.join(ESM, 'statuslights.js')).href);
  ({ pillText } = await import(pathToFileURL(path.join(ESM, 'statuscore.js')).href));
});

const RAW = 'connect ECONNREFUSED 127.0.0.1:3001 C:\\Users\\Anna\\Vault';
const fail = () => Promise.reject(new Error(RAW));
const tick = () => new Promise((r) => setImmediate(r));
function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }));
  return d;
}

// Everything works unless a test says otherwise; `shown` is what each light shows now.
function world({ probes = {}, settings = {} } = {}) {
  const w = {
    now: 1_000_000,
    settings: { llm: { provider: 'claude-code' }, voice: { engine: 'voicestudio', ttsEnabled: true }, ...settings },
    shown: {},
    painted: [],
    asked: { brains: 0, models: 0, voice: 0, calendar: 0, notes: 0 },
    probes: {
      brains: async () => ({ current: { id: 'claude-code', state: 'ready', ready: true }, routing: [] }),
      models: async () => ['m'],
      voice: async () => ({ enabled: true, ok: true }),
      calendar: async () => ({ enabled: true, connected: true }),
      notes: async () => ({ enabled: true, ok: true, count: 12 }),
      ...probes,
    },
  };
  const counted = Object.fromEntries(Object.keys(w.asked).map((k) => [k, () => (w.asked[k]++, w.probes[k]())]));
  w.lights = mod.createStatusLights({
    probes: counted,
    settings: () => w.settings,
    paint: (light, words) => ((w.shown[light] = words), w.painted.push(light)),
    now: () => w.now,
  });
  return w;
}

const brain = (current, routing) => ({ brains: async () => ({ current, routing }) });
const on = (extra) => ({ enabled: true, configured: true, ...extra });
const voice = (engine, ttsEnabled = true) => ({ engine, ttsEnabled });
// [what happened, light, the state it shows, probes, settings]
const TABLE = [
  ['every brain in the list ready', 'brain', 'ready', brain({ id: 'auto' }, [on(), on()])],
  ['one of two resting', 'brain', 'partial', brain({ id: 'auto' }, [on(), on({ resting: true })])],
  ['a single brain in the list has no backup', 'brain', 'partial', brain({ id: 'auto' }, [on(), { enabled: false, configured: true }, { enabled: true, configured: false }])],
  ['all resting', 'brain', 'unreachable', brain({ id: 'auto' }, [on({ resting: true })])],
  ['no list', 'brain', 'unreachable', brain({ id: 'auto' })],
  ['Claude Code signed in', 'brain', 'ready', brain({ id: 'claude-code', state: 'ready', ready: true })],
  ['its sign-in check failed', 'brain', 'unchecked', brain({ id: 'claude-code', state: 'unchecked' })],
  ['not installed', 'brain', 'missing', brain({ id: 'claude-code', state: 'missing' })],
  ['signed out', 'brain', 'signedOut', brain({ id: 'claude-code', state: 'signedOut', ready: false })],
  ['the Claude API with a key', 'brain', 'ready', brain({ id: 'anthropic', ready: true })],
  ['the Claude API without one', 'brain', 'noKey', brain({ id: 'anthropic', ready: false })],
  ['a server that answers', 'brain', 'ready', brain({ id: 'openai' })],
  ['a server that doesn’t', 'brain', 'unreachable', { ...brain({ id: 'openai' }), models: fail }],
  ['a brain of its own with a model', 'brain', 'ready', brain({ id: 'groq', model: 'm' })],
  ['a brain of its own without a model', 'brain', 'noModel', brain({ id: 'groq', model: '' })],
  ['the catalogue failed', 'brain', 'error', { brains: fail }],
  ['the catalogue threw at once', 'brain', 'error', { brains: () => { throw new Error(RAW); } }],
  ['the catalogue answered nonsense', 'brain', 'error', { brains: async () => ({}) }],
  ['the offline voice', 'voice', 'ready', {}, { voice: voice('local') }],
  ['the offline voice off', 'voice', 'off', {}, { voice: voice('local', false) }],
  ['the cloud voice with the Groq key', 'voice', 'ready', {}, { voice: voice('cloud'), groq: { apiKey: 'k' } }],
  ['the cloud voice without it', 'voice', 'noKey', {}, { voice: voice('cloud'), cloudVoice: { provider: 'groq', apiKey: 'k' } }],
  ['OpenAI’s voice with its own key', 'voice', 'ready', {}, { voice: voice('cloud'), cloudVoice: { provider: 'openai', apiKey: 'k' } }],
  ['OpenAI’s voice with only the Groq key', 'voice', 'noKey', {}, { voice: voice('cloud'), cloudVoice: { provider: 'openai' }, groq: { apiKey: 'k' } }],
  ['the cloud voice off', 'voice', 'off', {}, { voice: voice('cloud', false) }],
  ['VoiceStudio answers', 'voice', 'ready', {}],
  ['VoiceStudio switched off', 'voice', 'off', { voice: async () => ({ enabled: false, ok: false }) }],
  ['VoiceStudio not ok', 'voice', 'unreachable', { voice: async () => ({ enabled: true, ok: false, error: RAW }) }],
  ['VoiceStudio’s check failed', 'voice', 'unreachable', { voice: fail }],
  ['the calendar', 'calendar', 'ready', {}],
  ['the calendar off', 'calendar', 'off', { calendar: async () => ({ enabled: false, unreadable: RAW }) }],
  ['Schedule.md can’t be read', 'calendar', 'unreadable', { calendar: async () => ({ enabled: true, connected: true, unreadable: RAW, problems: 2 }) }],
  ['no notes library', 'calendar', 'needsNotes', { calendar: async () => ({ enabled: true, connected: false, problems: 2 }) }],
  ['odd entries', 'calendar', 'problems', { calendar: async () => ({ enabled: true, connected: true, problems: 2 }) }],
  ['the calendar check failed', 'calendar', 'error', { calendar: fail }],
  ['the notes', 'notes', 'ready', {}],
  ['the notes off', 'notes', 'off', { notes: async () => ({ enabled: false }) }],
  ['the folder is gone', 'notes', 'missing', { notes: async () => ({ enabled: true, ok: false, error: RAW }) }],
  ['the notes check failed', 'notes', 'error', { notes: fail }],
];

test('what each answer shows, for every light', async () => {
  for (const [what, light, status, probes, settings] of TABLE) {
    const w = world({ probes, settings });
    await w.lights.refresh();
    assert.deepStrictEqual(w.shown[light], pillText(light, status, { count: 12 }), what);
    assert.deepStrictEqual(Object.keys(w.shown).sort(), ['brain', 'calendar', 'notes', 'voice'], `${what}: every light is painted`);
    for (const { text, aria } of Object.values(w.shown)) assert.doesNotMatch(text + aria, /ECONN|127\.0|Anna/, `${what}: no raw error`);
    if (light !== 'notes') assert.match(w.shown.notes.text, /has 12 notes/, `${what}: the others carry on`);
  }
});

test('an unanswered or failed probe holds up no other light', async () => {
  const slow = deferred();
  const w = world({ probes: { brains: () => slow.promise, voice: fail } });
  const all = w.lights.refresh();
  await tick();
  assert.deepStrictEqual(Object.keys(w.shown).sort(), ['calendar', 'notes', 'voice']);
  slow.resolve({ current: { id: 'anthropic', ready: true } });
  await all;
  assert.strictEqual(w.shown.brain.level, 'ok');
});

test('the old brain’s late failure never paints the brain switched to meanwhile', async () => {
  const dead = deferred(); // the local server's model list, 10 s from giving up
  const w = world({ settings: { llm: { provider: 'openai' } }, probes: { ...brain({ id: 'openai' }), models: () => dead.promise } });
  const before = w.lights.refresh();
  await tick();
  assert.strictEqual(w.asked.models, 1);
  w.settings = { ...w.settings, llm: { provider: 'claude-code' } };
  w.probes.brains = async () => ({ current: { id: 'claude-code', state: 'ready', ready: true } });
  await w.lights.settingsChanged(w.settings);
  assert.strictEqual(w.shown.brain.level, 'ok');
  dead.reject(new Error(RAW));
  await before;
  assert.deepStrictEqual(w.shown.brain, pillText('brain', 'ready'), 'Claude stays green');
});

test('answers out of order: the latest check wins for every light', async () => {
  const first = { voice: deferred(), calendar: deferred(), notes: deferred() };
  const w = world({ probes: Object.fromEntries(Object.entries(first).map(([k, d]) => [k, () => d.promise])) });
  const before = w.lights.refresh();
  Object.assign(w.probes, { voice: async () => ({ enabled: true, ok: true }), calendar: async () => ({ enabled: true, connected: true }), notes: async () => ({ enabled: true, ok: true, count: 3 }) });
  await w.lights.refresh();
  for (const d of Object.values(first)) d.reject(new Error(RAW));
  await before;
  for (const light of ['voice', 'calendar', 'notes']) assert.strictEqual(w.shown[light].level, 'ok', light);
});

test('a late VoiceStudio answer doesn’t cover what the offline voice says since', async () => {
  const ping = deferred();
  const w = world({ probes: { voice: () => ping.promise } });
  const before = w.lights.refresh();
  w.settings = { ...w.settings, voice: voice('local') };
  w.lights.offlineVoice({ status: 'error', message: 'no memory' });
  ping.resolve({ enabled: true, ok: true });
  await before;
  assert.deepStrictEqual(w.shown.voice, pillText('voice', 'failed'));
});

test('the offline voice: red while it failed to load, green once it loads', async () => {
  const w = world({ settings: { voice: voice('local') } });
  await w.lights.refresh();
  assert.strictEqual(w.lights.offlineVoice({ status: 'progress' }), '');
  assert.strictEqual(w.lights.offlineVoice({ status: 'error', message: 'WebGPU device lost' }), 'WebGPU device lost', 'the reason, for Settings → Health');
  assert.deepStrictEqual(w.shown.voice, pillText('voice', 'failed'));
  const painted = w.painted.length;
  assert.strictEqual(w.lights.offlineVoice({ status: 'progress' }), 'WebGPU device lost', 'trying again changes nothing yet');
  assert.strictEqual(w.painted.length, painted);
  await w.lights.refresh();
  assert.deepStrictEqual(w.shown.voice, pillText('voice', 'failed'), 'a check keeps it red');
  assert.strictEqual(w.lights.offlineVoice({ status: 'ready' }), '');
  assert.deepStrictEqual(w.shown.voice, pillText('voice', 'ready'));
  assert.strictEqual(w.lights.offlineVoice({ status: 'error' }), 'unknown error');
});

test('the offline voice paints nothing when another engine speaks or the voice is off, but the reason is kept', () => {
  for (const v of [voice('cloud'), voice('voicestudio'), voice('local', false)]) {
    const w = world({ settings: { voice: v } });
    assert.strictEqual(w.lights.offlineVoice({ status: 'error', message: 'x' }), 'x');
    assert.deepStrictEqual(w.painted, []);
  }
});

test('back at the window: at most every 5 minutes, every 15 s while a light shows a problem', async () => {
  const w = world();
  await w.lights.refresh();
  w.now += mod.TROUBLED_MS + 1;
  await w.lights.focused();
  assert.strictEqual(w.asked.brains, 1, 'all fine: not yet');
  w.now += mod.EVERY_MS;
  await w.lights.focused();
  assert.strictEqual(w.asked.brains, 2);
  assert.deepStrictEqual([mod.TROUBLED_MS, mod.EVERY_MS], [15000, 300000]);
  // An amber light is a problem too; one switched off isn't.
  for (const [calendar, again] of [[{ enabled: true, connected: false }, 1], [{ enabled: false }, 0]]) {
    const t = world({ probes: { calendar: async () => calendar } });
    await t.lights.refresh();
    t.now += mod.TROUBLED_MS;
    await t.lights.focused();
    assert.strictEqual(t.asked.brains, 1, 'exactly 15 s is not yet');
    t.now += 1;
    await t.lights.focused();
    assert.strictEqual(t.asked.brains, 1 + again);
  }
});

test('a light that is fine again is no longer a problem', async () => {
  const w = world({ probes: { notes: fail } });
  await w.lights.refresh();
  w.probes.notes = async () => ({ enabled: true, ok: true, count: 1 });
  await w.lights.refresh();
  w.now += mod.TROUBLED_MS + 1;
  await w.lights.focused();
  assert.strictEqual(w.asked.brains, 2);
});

test('a settings change checks the lights only when another brain was chosen', async () => {
  const w = world();
  await w.lights.settingsChanged({ ...w.settings, ui: {} });
  assert.strictEqual(w.asked.brains, 0);
  await w.lights.settingsChanged({ ...w.settings, llm: { provider: 'auto' } });
  await w.lights.settingsChanged({ ...w.settings, llm: { provider: 'auto' } });
  assert.strictEqual(w.asked.brains, 1);
});

test('app.js wires the lights: at start, on status-refresh, on a settings change, every 5 minutes and on focus', () => {
  const app = fs.readFileSync(path.join(ROOT, 'renderer/js/app.js'), 'utf8');
  for (const line of ['lights.refresh();', "on('status-refresh', lights.refresh);", "on('settings', lights.settingsChanged);", 'setInterval(lights.refresh, EVERY_MS);', "window.addEventListener('focus', lights.focused);"]) assert.ok(app.includes(`    ${line}`), line);
});
