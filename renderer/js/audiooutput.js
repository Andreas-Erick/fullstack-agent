// Keeps an AudioContext on the computer's current audio output. Chromium opens a context's output once:
// when a headset connects (or the default output changes) afterwards, the context can stay on the old
// one. Its clock runs on and clips end on time, so nothing fails and the voice plays to nobody.
// setSinkId('') alone does nothing (the sink is '' already), so the output goes to no device and back,
// which opens the one that is the default now; the graph, its nodes and the clips playing stay as they are.
const SETTLE_MS = 300; // one headset is several device changes; the output is opened once they are over

/**
 * @param {AudioContext} ac
 * @param {(level: string, event: string, data?: object) => void} log
 * @returns {{ changed: () => void }} changed: the audio devices changed
 */
export function followOutput(ac, log) {
  let timer = 0;
  let work = Promise.resolve();

  async function reopen(why) {
    try {
      await ac.setSinkId({ type: 'none' });
      await ac.setSinkId('');
      log('info', 'audio output reopened', { why });
    } catch (err) {
      log('warn', 'audio output not reopened', { why, error: err.message });
    }
    await ac.resume(); // a swap leaves the context suspended
  }

  const soon = (why) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      work = work.then(() => reopen(why)).catch((err) => log('warn', 'audio output not running', { why, error: err.message }));
    }, SETTLE_MS);
  };

  ac.addEventListener('error', () => soon('the output failed'));
  return { changed: () => soon('devices changed') };
}
