// The main window's close and its return (main/closing.js) on a fake window: hidden and muted at once, the
// "where we left off" note behind it, then the close or the quit; asked for meanwhile, the same window comes
// back. The last tests check how main.js wires it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ROOT, stub, load, quietLog } = require('./helpers');

const flush = () => new Promise((r) => setImmediate(r));
const gate = () => {
  let open;
  const p = new Promise((r) => (open = r));
  return { p, open };
};

// A window and an app as Electron has them: close() and quit() ask first and go on unless prevented; a quit
// closes the window. `trace` is what happened, in order.
function harness({ settings = {}, note = null, readSettings = null, settle = null } = {}) {
  const trace = [];
  const warned = [];
  stub({ './logger': { ...quietLog, warn: (event) => warned.push(event) } });
  const h = { trace, warned, win: null, quitted: false };
  const event = () => {
    const e = { prevented: false, preventDefault: () => (e.prevented = true) };
    return e;
  };
  h.newWindow = () => {
    const win = { shown: true, muted: false, minimized: false, destroyed: false };
    Object.assign(win, {
      isDestroyed: () => win.destroyed,
      isMinimized: () => win.minimized,
      restore: () => ((win.minimized = false), trace.push('restore')),
      show: () => ((win.shown = true), trace.push('show')),
      hide: () => ((win.shown = false), trace.push('hide')),
      focus: () => trace.push('focus'),
      webContents: { setAudioMuted: (on) => ((win.muted = on), trace.push(on ? 'mute' : 'unmute')) },
      close: () => {
        const e = event();
        h.closing.onClose(e);
        if (e.prevented) return;
        win.destroyed = true;
        h.win = null;
        trace.push('closed');
      },
    });
    h.win = win;
    h.closing.opened();
    return win;
  };
  h.quit = () => {
    const e = event();
    const held = h.closing.onBeforeQuit(e);
    assert.strictEqual(Boolean(held), e.prevented, 'main.js stops its own quit work exactly when the quit is held back');
    if (held) return;
    h.win?.close();
    if (h.win) return; // the window held the quit back
    h.quitted = true;
    trace.push('quit');
  };
  h.closing = load('main/closing.js').create({
    window: () => h.win,
    quit: () => h.quit(),
    settings: async () => (await readSettings?.(), trace.push('settings'), { onboarded: true, journal: {}, ...settings }),
    settle: async () => (await settle?.(), trace.push('settle')),
    note: async () => (trace.push('note'), note?.()),
    skipNote: () => trace.push('skip'),
  });
  h.newWindow();
  return h;
}

test('closing: the held delete first, hidden and muted before the note, then really closed', async () => {
  const g = gate();
  const h = harness({ note: () => g.p });
  h.win.close();
  assert.strictEqual(h.closing.held(), true);
  await flush();
  assert.deepStrictEqual(h.trace, ['settle', 'settings', 'mute', 'hide', 'note']);
  assert.ok(h.win && !h.win.shown && h.win.muted, 'gone from the screen, still there for the note');
  h.win.close(); // asked again: one note, one close
  await flush();
  assert.strictEqual(h.trace.length, 5);
  g.open();
  await flush();
  assert.deepStrictEqual(h.trace.slice(5), ['closed'], 'closed for real, not quit');
  assert.strictEqual(h.closing.held(), false);
});

test('the note off, or setup not finished: the held delete still goes first, no note, nothing hidden', async () => {
  for (const settings of [{ journal: { handoffOnClose: false } }, { onboarded: false }]) {
    const h = harness({ settings });
    h.win.close();
    await flush();
    assert.deepStrictEqual(h.trace, ['settle', 'settings', 'closed'], JSON.stringify(settings));
  }
});

test('a failure never keeps the window: a note, the settings or the held delete that throws is logged and it closes', async () => {
  const boom = async () => {
    throw new Error('no');
  };
  for (const [opts, event, noted] of [[{ note: boom }, 'handoff on close failed', true], [{ readSettings: boom }, 'handoff on close failed', false], [{ settle: boom }, 'held delete not settled', true]]) {
    const h = harness(opts);
    h.win.close();
    await flush();
    assert.strictEqual(h.trace.at(-1), 'closed', event);
    assert.strictEqual(h.trace.includes('note'), noted);
    assert.deepStrictEqual(h.warned, [event]);
  }
});

test('asked for while the note is written: cut short, and the same window comes back before what was asked is done', async () => {
  const g = gate();
  const h = harness({ note: () => g.p });
  h.win.minimized = true;
  h.win.close();
  await flush();
  h.trace.length = 0;
  h.closing.show(() => h.trace.push('open chat'));
  h.closing.show();
  h.closing.show(() => h.trace.push('listen'));
  assert.deepStrictEqual(h.trace, ['skip', 'skip', 'skip'], 'not shown while the note finishes: it would be closed under the user');
  g.open();
  await flush();
  assert.deepStrictEqual(h.trace.slice(3), ['unmute', 'restore', 'show', 'focus', 'open chat', 'listen']);
  assert.ok(h.win.shown && !h.win.muted);
  assert.strictEqual(h.closing.held(), false);
  // A later close writes the note again, and what was asked before isn't done twice.
  h.trace.length = 0;
  h.win.close();
  await flush();
  assert.deepStrictEqual(h.trace, ['settle', 'settings', 'mute', 'hide', 'note', 'closed']);
});

test('asked for while the settings are read: no note, never hidden', async () => {
  const g = gate();
  const h = harness({ readSettings: () => g.p });
  h.win.close();
  await flush();
  h.closing.show();
  g.open();
  await flush();
  assert.ok(!h.trace.includes('hide') && !h.trace.includes('note'));
  assert.deepStrictEqual(h.trace.slice(-3), ['unmute', 'show', 'focus']);
  assert.ok(h.win);
});

test('a quit waits for the note and then quits; one during a close turns it into a quit', async () => {
  for (const during of [false, true]) {
    const g = gate();
    const h = harness({ note: () => g.p });
    if (during) (h.win.close(), await flush());
    h.quit();
    await flush();
    assert.strictEqual(h.quitted, false);
    assert.strictEqual(h.trace.filter((x) => x === 'note').length, 1);
    g.open();
    await flush();
    assert.deepStrictEqual(h.trace.slice(-2), ['closed', 'quit']);
  }
});

test('asked for during a quit: nothing quits, and closing later only closes', async () => {
  const g = gate();
  const h = harness({ note: () => g.p });
  h.quit();
  await flush();
  h.closing.show();
  g.open();
  await flush();
  assert.ok(h.win?.shown && !h.quitted);
  h.win.close();
  await flush();
  assert.strictEqual(h.trace.at(-1), 'closed');
  assert.strictEqual(h.quitted, false);
});

test('let go (a restart, Windows shutting down): closes and quits at once, without a note', () => {
  for (const how of ['close', 'quit']) {
    const h = harness();
    h.closing.letGo();
    if (how === 'close') h.win.close();
    else h.quit();
    assert.deepStrictEqual(h.trace, how === 'close' ? ['closed'] : ['closed', 'quit']);
  }
});

test('a new window (the macOS dock after a close) closes with a note of its own', async () => {
  const h = harness();
  h.win.close();
  await flush();
  h.trace.length = 0;
  h.closing.show(() => h.trace.push('never'));
  h.quit();
  assert.deepStrictEqual(h.trace, ['quit'], 'no window: nothing to show, nothing to hold a quit back for');
  h.trace.length = 0;
  h.newWindow();
  h.win.close();
  await flush();
  assert.deepStrictEqual(h.trace, ['settle', 'settings', 'mute', 'hide', 'note', 'closed']);
});

test('shown as it is while nothing closes: restored if minimized, focused, then what was asked', () => {
  const h = harness();
  h.win.minimized = true;
  h.closing.show(() => h.trace.push('then'));
  h.closing.show();
  assert.deepStrictEqual(h.trace, ['restore', 'show', 'focus', 'then', 'show', 'focus']);
});

// ---- main.js can't be loaded here: how it wires the module

const src = fs.readFileSync(path.join(ROOT, 'main/main.js'), 'utf8').replace(/\r\n/g, '\n');

test('main.js: every way back to the window goes through closing.show; closing and quitting ask the module', () => {
  assert.match(src, /app\.on\('second-instance', \(\) => closing\.show\(\)\)/);
  assert.match(src, /app\.on\('activate', \(\) => \{\s*if \(closing\.held\(\)\) closing\.show\(\)/, 'the macOS dock too');
  // The voice shortcut and the notifications' clicks once showed the hidden window, which the finished
  // note then closed under the user.
  assert.strictEqual(src.match(/n\.on\('click', \(\) => closing\.show\(/g)?.length, 2);
  assert.match(src, /globalShortcut\.register\(accel, \(\) => closing\.show\(/);
  const rest = src.replace("win.once('ready-to-show', () => !smoke.active && win.show());", '');
  assert.doesNotMatch(rest, /\bwin\??\.(show|focus)\(\)/);
  assert.match(src, /closing\.opened\(\);\n\s*win\.on\('close', \(e\) => closing\.onClose\(e\)\);/);
  assert.match(src, /win\.on\('session-end', \(\) => closing\.letGo\(\)\)/);
  assert.match(src, /app\.on\('before-quit', \(e\) => \{[^}]*if \(closing\.onBeforeQuit\(e\)\) return;\n\s*log\.info\('app quit'\)/);
  assert.doesNotMatch(src, /app:closing/, 'no closing screen');
  assert.doesNotMatch(src, /handoff:skip/, 'skip is main-only');
});

test('main.js: the note gets the running conversations; a held delete is settled and forgotten like any other', () => {
  const create = src.slice(src.indexOf("require('./closing').create({"));
  const body = create.slice(0, create.indexOf('\n});'));
  assert.match(body, /note: \(\) => handoff\.write\(\{ replying: turns\.replying\(\) \}\)/, 'a Set (test/turns.test.js), not a count');
  assert.match(body, /skipNote: \(\) => handoff\.skip\(\)/);
  assert.match(body, /const gone = await turns\.settleHeldDelete\(\);\n\s*if \(gone\) \(require\('\.\/historysearch'\)\.forget\(gone\), companion\.dataChanged\(\['conversations'\]\)\)/);
  assert.match(src, /handle\('conv:holdDelete', \(id\) => turns\.holdDelete\(id\)\)/);
});
