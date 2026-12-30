// The main window's close and its return. Closing hides and mutes the window at once, writes the "where we
// left off" note behind it (handoff.js), then really closes or quits. Being asked for meanwhile (a second
// launch, the voice shortcut, a notification's click, the macOS dock) calls the close off instead: the note is
// cut short and the same window comes back, rather than being shown now and closed under the user when the
// note finishes. main.js wires the window and app events to it; nothing else shows or focuses the window.
const log = require('./logger');

/**
 * window(): the BrowserWindow or null · quit() · settings() · settle(): what must be done before the note and
 * the close (a delete waiting on its Undo) · note(): writes the note · skipNote(): cuts it short.
 */
function create({ window, quit, settings, settle, note, skipNote }) {
  let done = false; // the note is behind us (or not wanted): the window may really close
  let closing = false;
  let thenQuit = false; // the close came from a quit
  let wanted = false; // the window was asked for while it was closing (show)
  const waiting = []; // what those requests do once it is back (open a routine's chat, start listening)

  const live = () => {
    const win = window();
    return win && !win.isDestroyed() ? win : null;
  };
  const held = () => closing && !done;

  /** Brings the window to the front, then runs `then`; while it is closing, once the close is called off. */
  function show(then = null) {
    if (held()) {
      wanted = true;
      if (then) waiting.push(then);
      skipNote();
      return;
    }
    const win = live();
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    then?.();
  }

  function hide() {
    const win = live();
    if (!win) return;
    // Mutes what the page plays (the offline, cloud and VoiceStudio voices, sounds); the system voice
    // (speechSynthesis) is spoken by the OS, not muted by this.
    win.webContents.setAudioMuted(true);
    win.hide();
  }

  // The close is called off: the window comes back as it was (restored if it was minimized), and a later
  // close writes the note again.
  function reopen() {
    closing = false;
    thenQuit = false;
    wanted = false;
    const then = waiting.splice(0);
    live()?.webContents.setAudioMuted(false);
    show(() => then.forEach((fn) => fn()));
  }

  async function close() {
    if (closing) return;
    closing = true;
    try {
      // First: before the note picks its conversation, and before the window closes (with the note off, the
      // window's own delete could be cut).
      await settle().catch((error) => log.warn('held delete not settled', { error }));
      const s = await settings();
      if (wanted) return; // asked for again while the settings were read: no note, never hidden
      if (s.onboarded && s.journal.handoffOnClose !== false) {
        hide();
        await note();
      }
    } catch (err) {
      log.warn('handoff on close failed', { error: err });
    } finally {
      if (wanted) reopen();
      else {
        done = true;
        if (thenQuit) quit();
        else live()?.close();
      }
    }
  }

  return {
    show,
    held, // closing, and it can still be called off
    /** The window's 'close': held back until the note is written. */
    onClose(event) {
      if (done) return;
      event.preventDefault();
      close();
    },
    /** The app's 'before-quit': held back the same way while there is a window (true), then quits for real. */
    onBeforeQuit(event) {
      if (done || !live()) return false;
      event.preventDefault();
      thenQuit = true;
      close();
      return true;
    },
    /** The next close goes straight through, without a note (a restart, Windows shutting down). */
    letGo() {
      done = true;
    },
    /** A new window was made: it closes with a note of its own. */
    opened() {
      done = false;
      closing = false;
    },
  };
}

module.exports = { create };
