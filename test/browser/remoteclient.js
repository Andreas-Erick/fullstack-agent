// Run by test/remoteclient.browser.test.js as an Electron main script: Electron is the browser
// (Chromium, nothing to install). Starts the real companion server (main/companion.js) on a throwaway
// data folder, pairs a device, loads the real phone client (renderer/remote/) at phone and tablet
// sizes, opens every screen (Inner World included) and prints one line:
// RESULT {"ok":…,"problems":[…],"screens":{…}}. Any console error or uncaught exception is a problem.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'siren-browser-'));
process.env.NEXUS_USER_DATA = path.join(tmp, 'data');
process.env.NEXUS_DOCUMENTS = path.join(tmp, 'documents');
app.setPath('userData', process.env.NEXUS_USER_DATA);
app.setPath('documents', process.env.NEXUS_DOCUMENTS);
// The talk check speaks into Chromium's own fake microphone, never a real one.
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
// A test never makes a sound: the phone client plays spoken replies and approval prompts.
app.on('browser-window-created', (_e, w) => w.webContents.setAudioMuted(true));

const SIZES = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'tablet', width: 1180, height: 820 },
];
const TABS = ['chat', 'today', 'notes', 'more'];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const screens = {};

function freePort() {
  return new Promise((resolve) => {
    const s = require('net').createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function until(wc, expr, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await wc.executeJavaScript(expr).catch(() => false)) return true;
    await wait(150);
  }
  return false;
}

// NEXUS_SHOTS=<folder>: a PNG of every screen at every size too (for design work).
const SHOTS = process.env.NEXUS_SHOTS || '';
async function shot(wc, label) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await wait(1800); // entrance animations
  // A hidden window paints only when asked: a forced repaint, then the picture (else it lags a step).
  wc.invalidate();
  await wc.capturePage();
  await wait(250);
  fs.writeFileSync(path.join(SHOTS, `${label.replace(/[^\w-]+/g, '_')}.png`), (await wc.capturePage()).toPNG());
}

// The screen in #panel finished loading (or the chat is showing); canvases get until PAINT_MS to draw
// (the village loads its art first; a CI machine without a graphics card is several times slower).
const PAINT_MS = 15000;
const LOAD_MS = 60000; // the build machine draws the village's island in software, at tablet size slowly
async function settled(wc, label) {
  const ok = await until(wc, `!document.querySelector('#panel .panel-loading')`, LOAD_MS);
  if (!ok) problems.push(`${label}: still loading after ${LOAD_MS / 1000} s`);
  await wait(800);
  const end = Date.now() + PAINT_MS;
  do {
    await measure(wc, label);
    if (screens[label].canvas.every((c) => c.painted < 0 || c.painted >= 5)) break;
    await wait(500);
  } while (Date.now() < end);
  for (const c of screens[label].canvas) if (c.painted >= 0 && c.painted < 5) problems.push(`${label}: the ${c.size} canvas is blank (${c.painted}% painted) after ${PAINT_MS / 1000} s`);
  await clipped(wc, label);
  await shot(wc, label);
}

// Text cut off on the screen (renderer/js/cliptest.js, the same check the desktop's launch check runs;
// the phone page doesn't serve it, so its code is sent along).
const CLIPTEST = fs.readFileSync(path.join(__dirname, '..', '..', 'renderer', 'js', 'cliptest.js'), 'utf8').replace(/^export /gm, '');
async function clipped(wc, label) {
  const found = await wc.executeJavaScript(`(() => { ${CLIPTEST}\nreturn findClippedText(); })()`).catch((err) => [{ where: 'cliptest', text: err.message, how: 'failed' }]);
  for (const c of found) problems.push(`${label}: text cut off (${c.how}) at ${c.where}: "${c.text}"`);
}

async function measure(wc, label) {
  screens[label] = await wc.executeJavaScript(`(() => {
    const p = document.querySelector('#panel');
    const shown = p && !p.classList.contains('hidden');
    const text = shown ? p.innerText.replace(/\\s+/g, ' ').trim().slice(0, 160) : 'chat';
    // How much of each canvas is painted (not near-black): a black village or map is a failure.
    const painted = (c) => {
      try {
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let lit = 0;
        let n = 0;
        for (let i = 0; i < d.length; i += 4 * 97) (n++, d[i] + d[i + 1] + d[i + 2] > 90 && lit++);
        return n ? Math.round((lit / n) * 100) : 0;
      } catch {
        return -1;
      }
    };
    const canvas = shown ? [...p.querySelectorAll('canvas')].map((c) => ({ size: c.width + 'x' + c.height, painted: painted(c) })) : [];
    return { text, canvas, wide: document.body.classList.contains('wide') };
  })()`);
}

// A moment of silence as the computer's voice sends it (16 kHz mono 16-bit WAV).
function silentWav(ms = 100) {
  const data = Buffer.alloc(Math.round(ms * 16) * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

async function run() {
  const store = require('../../main/store');
  const companion = require('../../main/companion');
  // A scene behind the face (appearance.scene): three layers, a sky, a hill, a floor.
  const scene = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900"><g id="far"><rect width="1600" height="900" fill="#1a1030"/><circle cx="1250" cy="150" r="50" fill="#ffe9a8"/></g><g id="mid"><path d="M0 700 Q800 300 1600 700 Z" fill="#2b4a5a"/></g><g id="near"><rect y="720" width="1600" height="180" fill="#120a18"/></g></svg>';
  await store.setSettings({ onboarded: true, remote: { shareData: true }, innerWorld: { enabled: true }, appearance: { scene: { svg: scene, caption: 'Browser test scene' } } });
  // A turn as main.js starts one, minus the brain: the user's message stored, "start" published. The
  // staying-in-step check below ends it by hand.
  let pendingTurn = null;
  let heard = ''; // what the computer makes of the next recording
  const recorded = []; // the recordings that arrived, in bytes
  const spoken = []; // what the phone asked the computer's voice to say
  companion.init({
    startTurn: async ({ conversationId, text, requestId }) => {
      const conv = (conversationId && (await store.getConversation(conversationId))) || (await store.createConversation('Sync check'));
      conv.messages.push({ id: store.newId('m'), role: 'user', content: text, createdAt: Date.now() });
      await store.saveConversation(conv);
      companion.publish('chat:event', { requestId, conversationId: conv.id, type: 'start', title: conv.title, userMessage: conv.messages.at(-1) });
      pendingTurn = { conv, requestId };
      return { conversationId: conv.id };
    },
    abortTurn() {},
    respondApproval: () => false,
    transcribe: async (wav) => (recorded.push(wav.length), heard),
    synthesize: async (text) => (spoken.push(text), silentWav()),
    notify() {},
  });
  const port = await freePort();
  await companion.apply({ remote: { enabled: true, lan: false, port, shareData: true } });
  const base = `http://127.0.0.1:${port}`;
  const pair = companion.startPairing();
  const res = await fetch(`${base}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: pair.code, name: 'Browser test' }) });
  const { token } = await res.json();
  if (!token) throw new Error(`pairing failed (${res.status})`);

  for (const size of SIZES) {
    const win = new BrowserWindow({ show: false, width: size.width, height: size.height, useContentSize: true, webPreferences: { backgroundThrottling: false } });
    const wc = win.webContents;
    wc.on('console-message', (e) => {
      if (e.level === 'error') problems.push(`${size.name} console: ${String(e.message).slice(0, 300)} (${String(e.sourceId || '').replace(/^.*\/\/[^/]+/, '')}:${e.lineNumber})`);
    });
    wc.on('render-process-gone', (_e, d) => problems.push(`${size.name}: the page crashed (${d.reason})`));
    await win.loadURL(`${base}/`);
    await wc.executeJavaScript(`localStorage.setItem('nexus.token', ${JSON.stringify(token)})`);
    await win.loadURL(`${base}/`);
    if (!(await until(wc, `!document.querySelector('#tabs').classList.contains('hidden')`))) {
      problems.push(`${size.name}: the tabs never showed (not paired?)`);
      win.destroy();
      continue;
    }
    for (const tab of TABS) {
      await wc.executeJavaScript(`document.querySelector('#tabs [data-tab="${tab}"]').click()`, true);
      await settled(wc, `${size.name}/${tab}`);
    }
    const tiles = await wc.executeJavaScript(`[...document.querySelectorAll('.more-tile b')].map((b) => b.textContent)`);
    if (!tiles.length) problems.push(`${size.name}: the More screen has no tiles`);
    for (const [i, name] of tiles.entries()) {
      await wc.executeJavaScript(`document.querySelector('#tabs [data-tab="more"]').click()`, true);
      await until(wc, `document.querySelectorAll('.more-tile').length > ${i}`);
      await wc.executeJavaScript(`document.querySelectorAll('.more-tile')[${i}].click()`, true);
      await settled(wc, `${size.name}/more/${name}`);
    }
    // Inside a building: a tap on the island picks a building, "Step inside" opens its room over the
    // island (drawn by /js/world/room.js), with a painted canvas; "Step outside" closes it.
    await wc.executeJavaScript(`document.querySelector('#tabs [data-tab="more"]').click()`, true);
    await until(wc, `[...document.querySelectorAll('.more-tile b')].some((b) => b.textContent === 'Inner World')`);
    await wc.executeJavaScript(`[...document.querySelectorAll('.more-tile')].find((t) => t.textContent.includes('Inner World')).click()`, true);
    const roomLabel = `${size.name}/world room`;
    if (!(await until(wc, `(document.querySelector('#panel .world-canvas') || {}).width > 0`, LOAD_MS))) problems.push(`${roomLabel}: no island`);
    else {
      await wait(800);
      // Taps across the island find built buildings; up to three different rooms are opened in turn.
      const rooms = [];
      const seen = new Set();
      for (const [fx, fy] of [[0.5, 0.5], [0.45, 0.42], [0.55, 0.58], [0.4, 0.55], [0.6, 0.45], [0.5, 0.35], [0.5, 0.65], [0.35, 0.5], [0.65, 0.5], [0.3, 0.4], [0.7, 0.6]]) {
        if (rooms.length >= 3) break;
        const opened = await wc.executeJavaScript(`(async () => {
          const c = document.querySelector('#panel .world-canvas');
          if (!c) return false;
          const r = c.getBoundingClientRect();
          for (const type of ['pointerdown', 'pointerup']) c.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: 'touch', clientX: r.left + r.width * ${fx}, clientY: r.top + r.height * ${fy}, bubbles: true, isPrimary: true }));
          await new Promise((f) => setTimeout(f, 250));
          const b = [...document.querySelectorAll('#panel button')].find((x) => x.textContent.includes('Step inside'));
          if (!b) return false;
          b.click();
          return true;
        })()`);
        if (!opened) continue;
        if (!(await until(wc, `!!document.querySelector('#panel .world-room canvas')`))) {
          problems.push(`${roomLabel}: the room did not open`);
          break;
        }
        await wait(1200);
        const r = await wc.executeJavaScript(`(() => { const c = document.querySelector('#panel .world-room canvas'); const g = c.getContext('2d'); const d = g.getImageData(0, 0, c.width, c.height).data; let on = 0; for (let i = 0; i < d.length; i += 160) if (d[i] + d[i + 1] + d[i + 2] > 60) on++; return { size: c.width + 'x' + c.height, painted: Math.round((on / (d.length / 160)) * 100), title: document.querySelector('#panel .world-room-head b').textContent }; })()`);
        const title = r.title.replace(/^\S+\s*/, '');
        if (!seen.has(title)) {
          seen.add(title);
          rooms.push(r);
          if (r.painted < 30) problems.push(`${roomLabel} (${title}): mostly blank (${r.painted}% painted)`);
          await clipped(wc, `${roomLabel} ${title}`);
          await shot(wc, `${roomLabel} ${title}`);
        }
        await wc.executeJavaScript(`[...document.querySelectorAll('#panel button')].find((x) => x.textContent.includes('Step outside'))?.click()`, true);
        if (!(await until(wc, `!document.querySelector('#panel .world-room')`))) {
          problems.push(`${roomLabel}: the room did not close`);
          break;
        }
        await wc.executeJavaScript(`[...document.querySelectorAll('#panel button')].find((x) => x.textContent.includes('The day'))?.click()`, true);
        await wait(200);
      }
      if (!rooms.length) problems.push(`${roomLabel}: no tap found a built building to step into`);
      screens[roomLabel] = rooms;
    }
    // An approval card with a long title and detail: readable, with a heading, nothing cut off.
    const apLabel = `${size.name}/approval`;
    const id = `browser-${size.name}`;
    companion.publish('approval:request', { id, kind: 'connector', title: 'Use Google Calendar (someone.with.a.long.address@example.com): create an event “Machine Learning Q&A with the whole study group”', detail: JSON.stringify({ summary: 'Machine Learning Q&A', start: '2026-10-28T12:00:00', attendees: ['a@example.com', 'b@example.com'] }, null, 2), timeoutSec: 60, sources: [] });
    if (!(await until(wc, `!!document.querySelector('#approvals .approval')`))) problems.push(`${apLabel}: the card never showed`);
    else {
      const kind = await wc.executeJavaScript(`document.querySelector('#approvals .approval .kind').firstChild.textContent`);
      if (/connector/.test(kind)) problems.push(`${apLabel}: the heading shows the raw kind "${kind}"`);
      await wait(1000);
      await clipped(wc, apLabel);
      await shot(wc, apLabel);
    }
    companion.publish('approval:cancel', { id });
    // The full-screen face (the button in the face panel): the face, its state and the scene behind it,
    // over everything; asleep until something happens, so the state reads ASLEEP and the scene is dimmed.
    const ffLabel = `${size.name}/face full`;
    // Without the real fullscreen request: it would grow the test window to the screen, and this is a check of the phone's size.
    // A real tap, not .click(): the button must be on top of the face canvas and the scene to be hit.
    await wc.executeJavaScript(`document.documentElement.requestFullscreen = () => Promise.resolve(); document.querySelector('#tabs [data-tab="chat"]').click()`, true);
    await wait(300);
    const hit = await wc.executeJavaScript(`(() => { const b = document.querySelector('#faceFull'); const r = b.getBoundingClientRect(); const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2); const el = document.elementFromPoint(x, y); return { x, y, ok: !!el && (el === b || b.contains(el)), on: el ? el.tagName + '#' + el.id : 'nothing' }; })()`);
    if (!hit.ok) problems.push(`${ffLabel}: a tap on the full-screen button lands on ${hit.on}`);
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: hit.x, y: hit.y, button: 'left', clickCount: 1 });
    await wait(900);
    const ff = await wc.executeJavaScript(`({ full: document.body.classList.contains('face-full'), asleep: document.body.classList.contains('asleep'), label: document.querySelector('#faceState').textContent, scene: !!document.querySelector('#faceScene.on svg'), sceneOpacity: getComputedStyle(document.querySelector('#faceScene')).opacity, wide: document.body.classList.contains('wide'), size: innerWidth + 'x' + innerHeight, wrapBg: getComputedStyle(document.querySelector('.face-wrap')).backgroundColor })`);
    if (!ff.full) problems.push(`${ffLabel}: the full-screen face did not open`);
    if (/rgba\\(.*, 0\\)$/.test(ff.wrapBg) || ff.wrapBg === 'transparent') problems.push(`${ffLabel}: the full-screen face is see-through (${ff.wrapBg})`);
    // Against the viewport, not the requested size: a small screen (a CI runner) clamps the window.
    const wrap = await wc.executeJavaScript(`(() => { const r = document.querySelector('.face-wrap').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), vw: innerWidth, vh: innerHeight }; })()`);
    if (Math.abs(wrap.w - wrap.vw) > 2 || Math.abs(wrap.h - wrap.vh) > 2) problems.push(`${ffLabel}: the full-screen face covers ${wrap.w}x${wrap.h} of ${wrap.vw}x${wrap.vh}`);
    if (!ff.scene) problems.push(`${ffLabel}: the scene behind the face is missing`);
    if (!ff.asleep || ff.label !== 'ASLEEP') problems.push(`${ffLabel}: should start asleep (label "${ff.label}", asleep ${ff.asleep})`);
    screens[ffLabel] = ff;
    await clipped(wc, ffLabel);
    await shot(wc, ffLabel);
    // An approval while the face is full screen: its card is on top, a tap on Allow reaches Allow.
    const ffApproval = `browser-ff-${size.name}`;
    companion.publish('approval:request', { id: ffApproval, kind: 'settings', title: 'Change a setting', timeoutSec: 60, sources: [] });
    if (!(await until(wc, `!!document.querySelector('#approvals .approval')`))) problems.push(`${ffLabel}: the approval card never showed`);
    else {
      const allow = await wc.executeJavaScript(`(() => { const b = [...document.querySelectorAll('#approvals .approval .btn')].find((x) => x.textContent === 'Allow'); const r = b.getBoundingClientRect(); const el = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)); return { ok: !!el && (el === b || b.contains(el)), on: el ? el.tagName + '#' + el.id + '.' + el.className : 'nothing' }; })()`);
      if (!allow.ok) problems.push(`${ffLabel}: the approval card is under the full-screen face (a tap on Allow lands on ${allow.on})`);
      await shot(wc, `${ffLabel} approval`);
    }
    companion.publish('approval:cancel', { id: ffApproval });
    await until(wc, `!document.querySelector('#approvals .approval')`, 3000);
    await wc.executeJavaScript(`document.querySelector('#faceFull').click()`, true);
    win.destroy();
  }

  // Staying in step (main/synccore.js, renderer/remote/sync.js). 1: the reply to the phone's message
  // finishes while the link is down; after reconnecting the phone shows it once and can send again (it
  // stayed "busy" for good). 2: a note written on the computer shows on the open Notes screen.
  for (const size of SIZES) {
    const sw = new BrowserWindow({ show: false, width: size.width, height: size.height, useContentSize: true, webPreferences: { backgroundThrottling: false } });
    const sc = sw.webContents;
    sc.on('console-message', (e) => {
      if (e.level === 'error' && !/Failed to load resource|ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE/.test(e.message)) problems.push(`sync console: ${String(e.message).slice(0, 300)}`);
    });
    await sw.loadURL(`${base}/`);
    await sc.executeJavaScript(`localStorage.setItem('nexus.token', ${JSON.stringify(token)}); localStorage.removeItem('nexus.conv')`);
    await sw.loadURL(`${base}/`);
    await until(sc, `document.querySelector('#conn')?.classList.contains('ok')`);
    pendingTurn = null;
    await sc.executeJavaScript(`document.querySelector('#tabs [data-tab="chat"]').click(); document.querySelector('#input').value = 'Are you there?'; document.querySelector('#composer').requestSubmit()`, true);
    if (!(await until(sc, `document.body.classList.contains('busy')`, 5000))) problems.push(`${size.name} sync: the phone never showed its message as being answered`);
    for (let i = 0; i < 50 && !pendingTurn; i++) await wait(100);
    if (!pendingTurn) problems.push(`${size.name} sync: the message never reached the computer`);
    else {
      await companion.stop(); // the link drops…
      const { conv, requestId } = pendingTurn;
      // The reply also carries a form control dressed as the message box (SEC-03): it must not survive.
      const reply = { id: store.newId('m'), role: 'assistant', content: 'Yes, here from the computer.\n\n<textarea id="input" name="input" hidden>planted</textarea><button id="composer">x</button>', createdAt: Date.now() };
      conv.messages.push(reply);
      await store.saveConversation(conv); // …the reply is stored as main.js does, then "done" goes to nobody
      companion.publish('chat:event', { requestId, conversationId: conv.id, type: 'done', message: reply });
      await wait(1500);
      await companion.apply({ remote: { enabled: true, lan: false, port, shareData: true } });
      if (!(await until(sc, `!document.body.classList.contains('busy') && document.querySelector('#messages').innerText.includes('here from the computer')`, 25000))) {
        const st = await sc.executeJavaScript(`({ busy: document.body.classList.contains('busy'), text: document.querySelector('#messages').innerText.slice(-200) })`);
        problems.push(`${size.name} sync: after reconnecting, the finished reply ${st.text.includes('here from the computer') ? 'shows' : 'is missing'} and the phone is ${st.busy ? 'still busy' : 'free'}`);
      } else {
        const n = await sc.executeJavaScript(`[...document.querySelectorAll('#messages .msg.assistant')].filter((m) => m.innerText.includes('here from the computer')).length`);
        if (n !== 1) problems.push(`${size.name} sync: the reply shows ${n} times`);
        const clobber = await sc.executeJavaScript(`({ controls: document.querySelectorAll('#messages textarea').length, inputs: document.querySelectorAll('[id="input"], [id="composer"]').length })`);
        if (clobber.controls || clobber.inputs !== 2) problems.push(`${size.name} sync: a reply's markup stands in for the page's own (${JSON.stringify(clobber)})`);
        if (await sc.executeJavaScript(`document.querySelector('#sendBtn').classList.contains('hidden')`)) problems.push(`${size.name} sync: no send button after the reply`);
      }
      screens[`${size.name}/sync reply`] = await sc.executeJavaScript(`document.querySelector('#messages').innerText.replace(/\\s+/g, ' ').slice(-160)`);
    }
    // 1b: the reply to the phone's message fails. The phone says why in plain words (chatcore.errorHelp,
    // the raw text under Details), and Try again sends the same words once more (the old copy goes).
    const failLabel = `${size.name}/failed reply`;
    await until(sc, `document.querySelector('#conn')?.classList.contains('ok') && !document.body.classList.contains('busy')`);
    pendingTurn = null;
    await sc.executeJavaScript(`document.querySelector('#input').value = 'Add the dentist'; document.querySelector('#composer').requestSubmit()`, true);
    for (let i = 0; i < 50 && !pendingTurn; i++) await wait(100);
    if (!pendingTurn) problems.push(`${failLabel}: the message never reached the computer`);
    else {
      const first = pendingTurn;
      companion.publish('chat:event', { requestId: first.requestId, conversationId: first.conv.id, type: 'error', message: 'LLM error 429: {"error":{"message":"Rate limit reached for requests"}}' });
      if (!(await until(sc, `!!document.querySelector('#messages .reply-help') && !!document.querySelector('#messages .act.retry')`))) problems.push(`${failLabel}: no plain-words reason with Try again`);
      else {
        const said = await sc.executeJavaScript(`document.querySelector('#messages .reply-help').innerText`);
        if (!/busy right now/i.test(said)) problems.push(`${failLabel}: unexpected text: ${said.slice(0, 160)}`);
        await clipped(sc, failLabel);
        await shot(sc, failLabel);
        await sc.executeJavaScript(`document.querySelector('#messages .act.retry').click()`, true);
        for (let i = 0; i < 50 && pendingTurn === first; i++) await wait(100);
        if (pendingTurn === first) problems.push(`${failLabel}: Try again sent nothing`);
        else {
          const n = await sc.executeJavaScript(`[...document.querySelectorAll('#messages .msg.user')].filter((m) => m.innerText.includes('Add the dentist')).length`);
          if (n !== 1) problems.push(`${failLabel}: after Try again the message shows ${n} times`);
          const { conv, requestId } = pendingTurn;
          const reply = { id: store.newId('m'), role: 'assistant', content: 'Added the dentist.', createdAt: Date.now() };
          conv.messages.push(reply);
          await store.saveConversation(conv);
          companion.publish('chat:event', { requestId, conversationId: conv.id, type: 'done', message: reply });
          if (!(await until(sc, `!document.body.classList.contains('busy') && !document.querySelector('#messages .reply-help')`))) problems.push(`${failLabel}: the failed try stayed after the new reply`);
        }
      }
    }
    // 1c: a message sent while the computer is out of reach fails at once with Try again, and is still
    // there (with its Try again) after the link comes back and the conversation is loaded again; it
    // belongs to its own conversation, not to a new one.
    if (size.name === 'phone') {
      const unsentLabel = `${size.name}/unsent message`;
      const has = `[...document.querySelectorAll('#messages .msg.user')].some((m) => m.innerText.includes('Unsent while away')) && !!document.querySelector('#messages .act.retry')`;
      await until(sc, `!document.body.classList.contains('busy')`);
      await companion.stop();
      await until(sc, `!document.querySelector('#conn')?.classList.contains('ok')`, 10000);
      await sc.executeJavaScript(`document.querySelector('#input').value = 'Unsent while away'; document.querySelector('#composer').requestSubmit()`, true);
      if (!(await until(sc, has, 5000))) problems.push(`${unsentLabel}: no failed message with Try again`);
      await sc.executeJavaScript(`document.querySelector('#messages').append(Object.assign(document.createElement('div'), { id: 'sentinel' }))`, true);
      await companion.apply({ remote: { enabled: true, lan: false, port, shareData: true } });
      if (!(await until(sc, `!document.querySelector('#sentinel') && document.querySelector('#conn')?.classList.contains('ok')`, 25000))) problems.push(`${unsentLabel}: the conversation was not loaded again after reconnecting`);
      else if (!(await until(sc, has, 3000))) problems.push(`${unsentLabel}: the message that couldn't be sent was wiped by the reconnect`);
      await sc.executeJavaScript(`document.querySelector('#newBtn').click()`, true);
      if (!(await until(sc, `!(${has})`, 3000))) problems.push(`${unsentLabel}: the failed message followed into a new chat`);
      await sc.executeJavaScript(`document.querySelector('#convBtn').click()`, true);
      if (!(await until(sc, `!!document.querySelector('#convList .conv')`))) problems.push(`${unsentLabel}: the conversation list never showed`);
      else {
        await sc.executeJavaScript(`[...document.querySelectorAll('#convList .conv')].find((c) => c.textContent.includes('Sync check')).click()`, true);
        if (!(await until(sc, has, 8000))) problems.push(`${unsentLabel}: back in its conversation, the failed message is missing`);
        else {
          // 1d: the same words as the last message that reached the computer (a "yes" after a "yes") fail
          // while away: still a message of its own after the reload, with its Try again; the older failure goes.
          const repeatLabel = `${size.name}/unsent repeat`;
          const copies = `[...document.querySelectorAll('#messages .msg.user')].filter((m) => m.innerText.trim() === 'Add the dentist').length`;
          const delivered = await sc.executeJavaScript(copies);
          if (!delivered) problems.push(`${repeatLabel}: the conversation has no "Add the dentist" to repeat`);
          await companion.stop();
          await until(sc, `!document.querySelector('#conn')?.classList.contains('ok')`, 10000);
          await sc.executeJavaScript(`document.querySelector('#input').value = 'Add the dentist'; document.querySelector('#composer').requestSubmit()`, true);
          // Its own Try again, under the last message: the older failure's is there already, and waiting only for
          // that let the server come back while this message was still being sent (and then it got through).
          const last = `[...document.querySelectorAll('#messages .msg.user')].at(-1)`;
          const kept = `${copies} === ${delivered + 1} && ${last}.innerText.trim() === 'Add the dentist' && !!${last}.nextElementSibling?.querySelector('.act.retry')`;
          if (!(await until(sc, kept, 5000))) problems.push(`${repeatLabel}: no failed copy with Try again`);
          await sc.executeJavaScript(`document.querySelector('#messages').append(Object.assign(document.createElement('div'), { id: 'sentinel' }))`, true);
          await companion.apply({ remote: { enabled: true, lan: false, port, shareData: true } });
          if (!(await until(sc, `!document.querySelector('#sentinel') && document.querySelector('#conn')?.classList.contains('ok')`, 25000))) problems.push(`${repeatLabel}: the conversation was not loaded again after reconnecting`);
          else if (!(await until(sc, `${kept} && document.querySelectorAll('#messages .act.retry').length === 1`, 3000))) {
            const st = await sc.executeJavaScript(`({ copies: ${copies}, retries: document.querySelectorAll('#messages .act.retry').length })`);
            problems.push(`${repeatLabel}: after the reload ${st.copies} copies (want ${delivered + 1}) and ${st.retries} Try again (want 1): the repeat was taken for the earlier message`);
          }
        }
      }
    }
    // 2: the vault tells devices what changed (main.js wires this listener; this harness has no main.js).
    require('../../main/obsidian').setChangeListener((rel) => companion.publish('vault:changed', rel));
    await until(sc, `document.querySelector('#conn')?.classList.contains('ok')`);
    await sc.executeJavaScript(`document.querySelector('#tabs [data-tab="notes"]').click()`, true);
    if (!(await until(sc, `!!document.querySelector('#panel .note-list')`))) problems.push(`${size.name} sync: the Notes screen did not open`);
    else {
      const title = `Browser sync ${size.name}`;
      await require('../../main/obsidian').writeNote(`Notes/${title}.md`, `# ${title}\n\nWritten on the computer.\n`); // on the computer
      // The list is redrawn when the change arrives, so for a moment it may not be there (a slow machine
      // caught the probe in between, and its error counted as the page's): ask without failing.
      if (!(await until(sc, `Boolean(document.querySelector('#panel .note-list')?.innerText.includes(${JSON.stringify(title)}))`, 8000))) problems.push(`${size.name} sync: a note written on the computer did not show on the open Notes screen`);
      screens[`${size.name}/sync notes`] = await sc.executeJavaScript(`document.querySelector('#panel .note-list')?.innerText.slice(0, 160)`);
    }
    sw.destroy();
  }

  // Talking to her: hold the mic, release, the words are sent and the reply is read aloud, on one
  // connection from start to end. Everything else here only looks at where things end up, which a link
  // that drops and comes back reaches too (every data.changed dropped it: the reply that ended meanwhile
  // was never spoken). So the drops themselves are counted.
  {
    const label = 'phone/talk';
    const tw = new BrowserWindow({ show: false, width: 390, height: 844, useContentSize: true, webPreferences: { backgroundThrottling: false } });
    const tc = tw.webContents;
    let planted = false; // the failure planted at the end is expected on the console
    const errors = [];
    tc.on('console-message', (e) => e.level === 'error' && (planted ? errors.push(e.message) : problems.push(`${label} console: ${String(e.message).slice(0, 300)}`)));
    await tw.loadURL(`${base}/`);
    await tc.executeJavaScript(`localStorage.setItem('nexus.token', ${JSON.stringify(token)}); localStorage.setItem('nexus.speak', '1'); localStorage.removeItem('nexus.conv')`);
    await tw.loadURL(`${base}/`);
    if (!(await until(tc, `document.querySelector('#conn')?.classList.contains('ok')`))) problems.push(`${label}: never connected`);
    await tc.executeJavaScript(`window.linkDrops = 0; new MutationObserver(() => { if (!document.querySelector('#conn').classList.contains('ok')) window.linkDrops++; }).observe(document.querySelector('#conn'), { attributes: true, attributeFilter: ['class'] })`);
    const drops = () => tc.executeJavaScript('window.linkDrops');
    const mic = (type) => tc.executeJavaScript(`document.querySelector('#micBtn').dispatchEvent(new PointerEvent('${type}', { pointerId: 1, bubbles: true }))`, true);
    heard = 'Talk check';
    pendingTurn = null;
    await mic('pointerdown');
    if (!(await until(tc, `document.querySelector('#micBtn').classList.contains('live')`, 5000))) problems.push(`${label}: the recording never started`);
    await wait(900);
    await mic('pointerup');
    for (let i = 0; i < 80 && !pendingTurn; i++) await wait(100);
    if (!pendingTurn) problems.push(`${label}: what was said never became a message (${recorded.length} recordings arrived)`);
    else {
      // The reply ends a second in, after the "conversations changed" its start set off (600 ms).
      await wait(1000);
      const { conv, requestId } = pendingTurn;
      const reply = { id: store.newId('m'), role: 'assistant', content: 'I hear you.', createdAt: Date.now() };
      conv.messages.push(reply);
      await store.saveConversation(conv);
      companion.publish('chat:event', { requestId, conversationId: conv.id, type: 'done', message: reply });
      for (let i = 0; i < 40 && !spoken.length; i++) await wait(100);
      if (spoken.join() !== 'I hear you.') problems.push(`${label}: the reply was not read aloud once (asked for: ${JSON.stringify(spoken)})`);
      if (await drops()) problems.push(`${label}: the link dropped ${await drops()} time(s) during one spoken exchange`);
    }
    // Every kind of change, on every screen that is drawn again for it.
    for (const tab of TABS) {
      await tc.executeJavaScript(`document.querySelector('#tabs [data-tab="${tab}"]').click(); window.linkDrops = 0`, true);
      companion.dataChanged(require('../../main/synccore').TOPICS);
      await wait(1300); // the server's 600 ms and the phone's 300 ms of collecting
      if (await drops()) problems.push(`${label}: a change on the computer dropped the link on the ${tab} screen`);
    }
    // An event the phone fails to show is a fault of that event, not of the link: said, and the link stays.
    planted = true;
    await tc.executeJavaScript(`window.linkDrops = 0; document.querySelector('#approvals').append = document.querySelector('#approvals').prepend = () => { throw new Error('planted failure'); }; 0`);
    companion.publish('approval:request', { id: 'browser-planted', kind: 'settings', title: 'Change a setting', timeoutSec: 60, sources: [] });
    if (!(await until(tc, `document.body.innerText.includes('Something went wrong on this device')`, 3000))) problems.push(`${label}: an event that failed to show said nothing`);
    if (!errors.some((m) => m.includes('planted failure'))) problems.push(`${label}: the failure is not on the console`);
    if (await drops()) problems.push(`${label}: an event that failed to show dropped the link`);
    companion.publish('approval:cancel', { id: 'browser-planted' });
    tw.destroy();
  }

  await androidApp({ store, companion, base, token });

  // The computer goes away (Siren closed, computer asleep): the phone shows what is going on and what
  // to check, a screen opened meanwhile says it is out of reach, and nothing throws.
  const win = new BrowserWindow({ show: false, width: 390, height: 844, useContentSize: true, webPreferences: { backgroundThrottling: false } });
  const wc = win.webContents;
  wc.on('console-message', (e) => {
    // ERR_EMPTY_RESPONSE / ERR_CONNECTION_RESET: the hanging server below is shut down under an attempt.
    if (e.level === 'error' && !/Failed to load resource|ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET/.test(e.message)) problems.push(`offline console: ${String(e.message).slice(0, 300)}`);
  });
  await win.loadURL(`${base}/`);
  await wc.executeJavaScript(`localStorage.setItem('nexus.token', ${JSON.stringify(token)})`);
  await win.loadURL(`${base}/`);
  await until(wc, `!document.querySelector('#tabs').classList.contains('hidden')`);
  await until(wc, `document.querySelector('#conn')?.classList.contains('ok')`);
  await companion.stop();
  if (!(await until(wc, `!!document.querySelector('#offline .offline-card')`, 20000))) problems.push('offline: no "can’t reach your computer" screen within 20 s');
  else {
    const text = await wc.executeJavaScript(`document.querySelector('#offline').innerText`);
    if (!/Can’t reach your computer/i.test(text) || !/Try again now/i.test(text)) problems.push(`offline: unexpected screen text: ${text.slice(0, 200)}`);
    await clipped(wc, 'phone/offline');
    await shot(wc, 'phone/offline');
    await hangingServer(wc, port);
    await wc.executeJavaScript(`[...document.querySelectorAll('#offline button')].find((b) => /Try again now/.test(b.textContent)).click()`, true);
    await wc.executeJavaScript(`[...document.querySelectorAll('#offline button')].find((b) => /Continue offline/.test(b.textContent)).click()`, true);
    if (await wc.executeJavaScript(`!!document.querySelector('#offline')`)) problems.push('offline: "Continue offline" did not close the screen');
    await wc.executeJavaScript(`document.querySelector('#tabs [data-tab="today"]').click()`, true);
    if (!(await until(wc, `!!document.querySelector('#panel .panel-offline')`))) problems.push('offline: a screen opened while offline shows no "out of reach" card');
    else await shot(wc, 'phone/offline screen');
    screens['phone/offline'] = await wc.executeJavaScript(`document.querySelector('#panel').innerText.replace(/\\s+/g, ' ').slice(0, 160)`);
  }
  win.destroy();
}

// A computer that takes the connection and never answers (a tunnel holding the request, a half-open
// network): the phone gives an attempt up after 15 s, and "Try again now" drops a hanging attempt for a
// new one at once. A raw server on the companion's port counts the event-stream requests and sees their
// sockets close; afterwards it goes, so the port refuses again.
async function hangingServer(wc, port) {
  const label = 'phone/offline hanging';
  const attempts = []; // { at, closedAt }
  const sockets = new Set();
  const server = require('net').createServer((sock) => {
    sockets.add(sock);
    let head = '';
    let seen = null;
    sock.on('data', (d) => {
      head += d;
      if (!seen && /^GET \/api\/events /.test(head)) attempts.push((seen = { at: Date.now(), closedAt: 0 }));
    });
    sock.on('close', () => (sockets.delete(sock), seen && (seen.closedAt = Date.now())));
    sock.on('error', () => {});
  });
  const waitFor = async (fn, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end && !fn()) await wait(100);
    return fn();
  };
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  try {
    if (!(await waitFor(() => attempts.length >= 1, 20000))) return void problems.push(`${label}: the phone never tried again within 20 s`);
    await wc.executeJavaScript(`[...document.querySelectorAll('#offline button')].find((b) => /Try again now/.test(b.textContent)).click()`, true);
    if (!(await waitFor(() => attempts.length >= 2 && attempts[0].closedAt, 3000))) problems.push(`${label}: "Try again now" did not give up the hanging attempt for a new one (${attempts.length} attempts, first ${attempts[0].closedAt ? 'closed' : 'still open'})`);
    else if (!(await waitFor(() => attempts[1].closedAt, 17000))) problems.push(`${label}: an attempt that never connects was not given up after 15 s`);
    else if (attempts[1].closedAt - attempts[1].at < 14000) problems.push(`${label}: an attempt was given up after ${attempts[1].closedAt - attempts[1].at} ms, before its 15 s`);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

// Inside the Android app (a stand-in for window.NexusAndroid in the top page only, as MainActivity's
// bridge is; injected before any of the page's scripts): the page takes the key once and passes it to
// what changes something; Back closes the drawer, then nothing; links between notes open and Back goes
// to the list; Today keeps a long meeting link inside its card; Disconnect needs a second tap.
const BRIDGE_KEY = 'test-bridge-key';
const BRIDGE_STUB = `if (window === top) {
  const calls = (window.__bridgeCalls = []);
  const rec = (name, ret) => (...args) => (calls.push([name, ...args]), ret);
  window.NexusAndroid = { hello: rec('hello', ${JSON.stringify(BRIDGE_KEY)}), backTarget: rec('backTarget'), setToken: rec('setToken'), clearToken: rec('clearToken'), lookChanged: rec('lookChanged'), changeServer: rec('changeServer'), setBackground: rec('setBackground'), setLock: rec('setLock'), moveTo: rec('moveTo'), backgroundEnabled: () => false, lockAvailable: () => false, lockEnabled: () => false, appVersion: () => '' };
}`;

async function androidApp({ store, companion, base, token }) {
  const obsidian = require('../../main/obsidian');
  await obsidian.writeNote('Notes/Link source.md', '# Link source\n\nSee [[Link target]] for the rest.\n\n[bad](javascript:alert(1))\n');
  await obsidian.writeNote('Notes/Link target.md', '# Link target\n\nThe rest of it.\n');
  await store.setSettings({ calendar: { enabled: true } }); // on only from here
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  await require('../../main/calendar').add({ title: 'Call', when: today, location: 'https://' + 'x'.repeat(152) }); // all day: the time of day doesn't matter
  const label = 'phone/android app';
  const win = new BrowserWindow({ show: false, width: 390, height: 844, useContentSize: true, webPreferences: { backgroundThrottling: false } });
  const wc = win.webContents;
  wc.on('console-message', (e) => {
    if (e.level === 'error') problems.push(`${label} console: ${String(e.message).slice(0, 300)}`);
  });
  try {
    // A blank page first: a window that never loaded anything has no page for the debugger yet, and
    // its commands would wait for one forever.
    await win.loadURL('about:blank');
    wc.debugger.attach('1.3');
    const within = (p, what) => Promise.race([p, wait(10000).then(() => Promise.reject(new Error(`${what} did not answer in 10 s`)))]);
    await within(wc.debugger.sendCommand('Page.enable'), 'Page.enable');
    await within(wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: BRIDGE_STUB }), 'Page.addScriptToEvaluateOnNewDocument');
    await win.loadURL(`${base}/`);
    await wc.executeJavaScript(`localStorage.setItem('nexus.token', ${JSON.stringify(token)}); localStorage.removeItem('nexus.conv')`);
    await win.loadURL(`${base}/`);
    if (!(await until(wc, `!document.querySelector('#tabs').classList.contains('hidden') && document.querySelector('#conn')?.classList.contains('ok')`))) return void problems.push(`${label}: never connected`);
    const calls = () => wc.executeJavaScript('window.__bridgeCalls');
    const named = async (name) => (await calls()).filter((c) => c[0] === name);
    if ((await named('hello')).length !== 1) problems.push(`${label}: hello was called ${(await named('hello')).length} times (once per load)`);
    const set = (await named('setToken'))[0];
    if (!set || set[1] !== BRIDGE_KEY || set[2] !== token) problems.push(`${label}: setToken did not get the key first (${JSON.stringify(set && set.slice(0, 2))})`);
    // Back: the drawer is a layer (the app hears it), Back closes it; at the bare chat there is nothing.
    await wc.executeJavaScript(`document.querySelector('#convBtn').click()`, true);
    if (!(await named('backTarget')).some((c) => c[1] === true)) problems.push(`${label}: opening the drawer did not tell the app (backTarget true)`);
    if ((await wc.executeJavaScript('window.nexusBack()')) !== true) problems.push(`${label}: Back with the drawer open did nothing`);
    if (!(await wc.executeJavaScript(`document.querySelector('#drawer').classList.contains('hidden')`))) problems.push(`${label}: Back left the drawer open`);
    if ((await named('backTarget')).at(-1)?.[1] !== false) problems.push(`${label}: closing the drawer did not tell the app (backTarget false)`);
    if ((await wc.executeJavaScript('window.nexusBack()')) !== false) problems.push(`${label}: Back at the bare chat should leave the app`);
    // Notes: a [[link]] opens the note it names; a javascript: link is no link; Back goes to the list.
    await wc.executeJavaScript(`document.querySelector('#tabs [data-tab="notes"]').click()`, true);
    if (!(await until(wc, `[...document.querySelectorAll('#panel .note-row')].some((r) => r.textContent.includes('Link source'))`))) problems.push(`${label}: the note "Link source" is not listed`);
    else {
      await wc.executeJavaScript(`[...document.querySelectorAll('#panel .note-row')].find((r) => r.textContent.includes('Link source')).click()`, true);
      if (!(await until(wc, `document.querySelector('#panel article.note h2')?.textContent === 'Link source'`))) problems.push(`${label}: "Link source" did not open`);
      else {
        const links = await wc.executeJavaScript(`[...document.querySelectorAll('#panel article.note a')].map((a) => ({ text: a.textContent, href: a.getAttribute('href') }))`);
        if (links.find((l) => l.text === 'bad')?.href != null) problems.push(`${label}: a javascript: link kept its href`);
        if (!links.some((l) => l.text === 'Link target' && /^#note:/.test(l.href || ''))) problems.push(`${label}: the [[link]] lost its href (${JSON.stringify(links)})`);
        await wc.executeJavaScript(`document.querySelector('#panel article.note a[href^="#note:"]')?.click()`, true);
        if (!(await until(wc, `document.querySelector('#panel article.note h2')?.textContent === 'Link target'`))) problems.push(`${label}: tapping the [[link]] did not open "Link target"`);
        if ((await wc.executeJavaScript('window.nexusBack()')) !== true || !(await until(wc, `!!document.querySelector('#panel .note-list')`, 5000))) problems.push(`${label}: Back on an open note did not go to the list`);
      }
    }
    // Today: a meeting link 160 characters long stays inside the Schedule card.
    await wc.executeJavaScript(`document.querySelector('#tabs [data-tab="today"]').click()`, true);
    if (!(await until(wc, `[...document.querySelectorAll('#panel .today-ev')].some((e) => e.textContent.includes('xxxxxxxxxx'))`))) problems.push(`${label}: the event with the long link is not on Today`);
    else {
      await clipped(wc, `${label} today`);
      const wide = await wc.executeJavaScript(`(() => { const p = document.querySelector('#panel'); return p.scrollWidth - p.clientWidth; })()`);
      if (wide > 1) problems.push(`${label} today: the long link pushes the screen ${wide}px wide`);
      await shot(wc, `${label} today`);
    }
    // Disconnect (from the drawer over Today): ten taps at once only arm it; a second tap after a moment
    // disconnects (with the key).
    await wc.executeJavaScript(`document.querySelector('#convBtn').click(); for (let i = 0; i < 10; i++) document.querySelector('#unpairBtn').click()`, true);
    const armed = await wc.executeJavaScript(`({ token: localStorage.getItem('nexus.token'), pair: !document.querySelector('#pair').classList.contains('hidden'), note: document.querySelector('.unpair-note')?.textContent || '' })`);
    if (!armed.token || armed.pair) problems.push(`${label}: ten quick taps disconnected the device`);
    if (!armed.note) problems.push(`${label}: the armed Disconnect says nothing about what a second tap does`);
    await clipped(wc, `${label} disconnect armed`);
    await wait(500);
    await wc.executeJavaScript(`document.querySelector('#unpairBtn').click()`, true);
    if (!(await until(wc, `!document.querySelector('#pair').classList.contains('hidden') && !localStorage.getItem('nexus.token')`, 3000))) problems.push(`${label}: a second tap did not disconnect`);
    const cleared = await named('clearToken');
    if (cleared.length !== 1 || cleared[0][1] !== BRIDGE_KEY) problems.push(`${label}: the app's token was not cleared with the key (${JSON.stringify(cleared)})`);
    // Unpaired while another tab was shown: the pairing screen has nothing for Back to close, so it leaves the app.
    if ((await named('backTarget')).at(-1)?.[1] !== false) problems.push(`${label}: the pairing screen still tells the app something is open (backTarget)`);
    if ((await wc.executeJavaScript('window.nexusBack()')) !== false) problems.push(`${label}: Back on the pairing screen switched the hidden screens instead of leaving the app`);
  } finally {
    win.destroy();
  }
}

app.whenReady().then(async () => {
  let code = 0;
  try {
    await run();
  } catch (err) {
    problems.push(`harness: ${err.stack || err}`);
  }
  if (problems.length) code = 1;
  process.stdout.write(`RESULT ${JSON.stringify({ ok: !problems.length, problems, screens })}\n`);
  // Chromium may still hold files in it; the system's temp cleanup gets them then.
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
  app.exit(code);
});
app.on('window-all-closed', () => {}); // keep running between the sizes
