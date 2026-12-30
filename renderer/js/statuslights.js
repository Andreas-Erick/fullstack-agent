// The title-bar lights: which state each one is in and when they are checked again (assistant, voice,
// calendar, notes library). The words are statuscore.js; app.js brings the probes, the painting and the
// events. Every check of a light takes a new number, and an answer whose number was overtaken is dropped:
// a dead local server that gives up after 10 s must not mark the brain chosen meanwhile. Pure, tested in
// test/statuslights.test.js.
import { pillText } from './statuscore.js';
import { ownEndpoint } from './braintable.mjs';

export const EVERY_MS = 5 * 60000;
// While a light shows a problem, coming back to the window checks this often (signing in elsewhere shows quickly).
export const TROUBLED_MS = 15000;

// Multi-provider: how many of the brains that are switched on and set up can answer now.
function routedState(routing) {
  const usable = (routing || []).filter((p) => p.enabled && p.configured);
  const ready = usable.filter((p) => !p.resting);
  return !ready.length ? 'unreachable' : ready.length < usable.length || ready.length === 1 ? 'partial' : 'ready';
}

/**
 * `probes`: { brains, models, voice, calendar, notes }, each returning a promise (brains: the catalogue's
 * { current, routing }, main/brains.js; models: rejects when the brain's server doesn't answer).
 * `settings()`: the current settings. `paint(light, { level, text, aria })` shows one light ('brain',
 * 'voice', 'calendar', 'notes').
 */
export function createStatusLights({ probes, settings, paint, now = Date.now }) {
  const levels = {}; // light → the level it shows
  const checks = {}; // light → the number of its latest check
  let checkedAt = 0;
  let provider = settings().llm.provider;
  let voiceError = ''; // why the offline voice failed to load ('' while it works)

  function show(light, status, detail) {
    const words = pillText(light, status, detail);
    levels[light] = words.level;
    paint(light, words);
  }

  // One check of a light: `find` gives its state, or [state, detail]. A failure shows as `failed`; why is
  // in Settings → Health.
  async function check(light, find, failed) {
    const number = (checks[light] = (checks[light] || 0) + 1);
    let found;
    try {
      found = [].concat(await find());
    } catch {
      found = [failed]; // the light only says that it failed; Settings → Health says why
    }
    if (checks[light] === number) show(light, ...found);
  }

  // A state known without asking anyone; it also overtakes a check still on its way.
  function set(light, status) {
    checks[light] = (checks[light] || 0) + 1;
    show(light, status);
  }

  async function brainState() {
    const { current: b, routing } = await probes.brains();
    if (b.id === 'auto') return routedState(routing);
    if (b.id === 'claude-code') return b.state === 'unchecked' || b.state === 'missing' ? b.state : b.ready ? 'ready' : 'signedOut';
    if (b.id === 'anthropic') return b.ready ? 'ready' : 'noKey';
    // A brain on the OpenAI path (FreeLLMAPI, or one multi-provider brain on its own, switched in the
    // chat, whose model is in its own section): ready when its server answers.
    try {
      await probes.models();
    } catch {
      return 'unreachable'; // the error is in Settings → Health
    }
    return ownEndpoint(b.id) && !b.model ? 'noModel' : 'ready';
  }

  function checkVoice(s) {
    // The offline voice runs in the app, so there is no server to check: red only while it failed to load.
    if (s.voice.engine === 'local') return set('voice', !s.voice.ttsEnabled ? 'off' : voiceError ? 'failed' : 'ready');
    if (s.voice.engine === 'cloud') {
      const key = s.cloudVoice?.provider === 'openai' ? s.cloudVoice?.apiKey : s.groq?.apiKey;
      return set('voice', !s.voice.ttsEnabled ? 'off' : key ? 'ready' : 'noKey');
    }
    return check('voice', async () => {
      const r = await probes.voice();
      return !r.enabled ? 'off' : r.ok ? 'ready' : 'unreachable';
    }, 'unreachable');
  }

  /** Checks every light, each on its own; resolves once all have answered. */
  async function refresh() {
    checkedAt = now();
    await Promise.all([
      check('brain', brainState, 'error'),
      checkVoice(settings()),
      check('calendar', async () => {
        const c = await probes.calendar();
        return !c.enabled ? 'off' : c.unreadable ? 'unreadable' : !c.connected ? 'needsNotes' : c.problems ? 'problems' : 'ready';
      }, 'error'),
      check('notes', async () => {
        const o = await probes.notes();
        return [!o.enabled ? 'off' : o.ok ? 'ready' : 'missing', { count: o.count }];
      }, 'error'),
    ]);
  }

  return {
    refresh,

    /** Back at the window: the checks start programs and walk the vault, so not on every focus. */
    focused() {
      const troubled = Object.values(levels).some((l) => l === 'err' || l === 'warn');
      if (now() - checkedAt > (troubled ? TROUBLED_MS : EVERY_MS)) return refresh();
    },

    /** Another brain was chosen (Settings, setup, a voice command, the agent): check at once. */
    settingsChanged(s) {
      if (s.llm.provider === provider) return;
      provider = s.llm.provider;
      return refresh();
    },

    /**
     * The offline voice's loading ('tts-progress'): failing turns its light red, loading again turns it
     * green (it tries again a minute later). Returns why it failed, '' while it works.
     */
    offlineVoice(progress) {
      if (progress.status !== 'error' && progress.status !== 'ready') return voiceError;
      voiceError = progress.status === 'error' ? progress.message || 'unknown error' : '';
      const { voice } = settings();
      if (voice.engine === 'local' && voice.ttsEnabled) checkVoice(settings());
      return voiceError;
    },
  };
}
