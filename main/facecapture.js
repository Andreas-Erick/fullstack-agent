// The face on the watch: Wear OS has no web view, so the desktop records the active face (built-in or
// custom, in the persona's theme) as short looping animations, one per agent state, in a hidden
// offscreen window (renderer/facecapture.html). The pack goes to the phone (/api/face/frames), which
// hands it to the watch through the Wear Data Layer. Recorded only when asked and cached per
// face, theme, name and scene (the last KEEP_PACKS); one recording at a time. The page has no network and no app state.
// Smooth on the watch: frames come from the offscreen window's own paints (steady, unlike screenshots,
// whose time varies), are picked at even 1/FPS steps, and the loop's end fades into its start.
const crypto = require('crypto');
const path = require('path');
const fsp = require('fs').promises;
const store = require('./store');
const log = require('./logger');

const STATES = ['idle', 'listening', 'thinking', 'working', 'speaking', 'happy', 'sleeping'];
const FPS = 30; // 60 Hz watch screens show each frame for exactly two refreshes (24 fps judders 2-3-2-3)
const CAPTURE_FPS = 60; // paints recorded twice as often as kept: each even step finds a paint within ~8 ms
const FRAMES = 60; // two seconds per state
const BLEND = 10; // frames recorded past the loop, faded into its first ones: no jump where it repeats
const REC = 3; // how the frames are recorded: a new way records every face again
const DRAW = 320; // the page's size; frames are scaled down to SIZE
const SIZE = 240;
const CROP = 32; // a round watch shows the middle: the margin around the face is cut
const QUALITY = 72;
const WARMUP_MS = 1200; // let the face settle into a state before recording it
const RECORD_LIMIT_MS = 90000; // a pack takes ~25 s
const KEEP_PACKS = 8; // ~1.6 MB each: the faces of the personas switched between
const MAGIC = 'SRF1';

let running = null; // { key, promise }

const cacheDir = () => path.join(store.dataDir(), 'face-frames');

/** What a recording depends on: the face, its theme, the name it shows and the scene behind it. */
function recipe(settings) {
  const face = String(settings.ui?.face || 'siren');
  return { face: /^(custom:[\w.-]{1,80}|\w{1,20})$/.test(face) ? face : 'siren', theme: settings.appearance?.theme || {}, name: String(settings.agent?.name || 'Siren').slice(0, 40), scene: String(settings.appearance?.scene?.svg || '') };
}

const keyOf = (r) => crypto.createHash('sha256').update(JSON.stringify({ rec: REC, ...r })).digest('hex').slice(0, 24);

/** For each of n even steps of 1/fps (ms from the start), the captured frame nearest in time. */
function evenly(times, fps, n) {
  const out = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const t = (i * 1000) / fps;
    while (j < times.length - 1 && Math.abs(times[j + 1] - t) <= Math.abs(times[j] - t)) j++;
    out.push(j);
  }
  return out;
}

/** a·(1−w) + b·w, byte by byte (two same-sized BGRA bitmaps). */
function mix(a, b, w) {
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] + (b[i] - a[i]) * w;
  return out;
}

/**
 * n + blend bitmaps in time order → n that loop without a seam: the first `blend` fade from the
 * frames recorded after the loop's end (which follow its last frame) into the loop's own first ones.
 */
function seamless(bitmaps, blend) {
  const n = bitmaps.length - blend;
  if (blend <= 0 || n < blend) return bitmaps.slice(0, Math.max(1, n));
  return bitmaps.slice(0, n).map((b, j) => (j < blend ? mix(bitmaps[n + j], b, j / blend) : b));
}

/**
 * The pack: "SRF1", a 4-byte header length, the JSON header { v, fps, size, name, colors, states: { idle: n, … } },
 * then every frame as a 4-byte length and its JPEG, state by state in the header's order.
 */
function pack(meta, frames) {
  const header = Buffer.from(JSON.stringify({ v: 1, ...meta, states: Object.fromEntries(Object.entries(frames).map(([s, list]) => [s, list.length])) }));
  const parts = [Buffer.from(MAGIC), u32(header.length), header];
  for (const list of Object.values(frames)) for (const f of list) parts.push(u32(f.length), f);
  return Buffer.concat(parts);
}

function unpack(buf) {
  if (buf.subarray(0, 4).toString() !== MAGIC) throw new Error('Not a face pack');
  const len = buf.readUInt32BE(4);
  const header = JSON.parse(buf.subarray(8, 8 + len).toString());
  let at = 8 + len;
  const frames = {};
  for (const [s, n] of Object.entries(header.states)) {
    frames[s] = [];
    for (let i = 0; i < n; i++) {
      const fl = buf.readUInt32BE(at);
      frames[s].push(buf.subarray(at + 4, at + 4 + fl));
      at += 4 + fl;
    }
  }
  return { header, frames };
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Every paint of the offscreen window for `ms`, cropped and scaled to SIZE, with its time.
function paints(wc, ms) {
  return new Promise((resolve) => {
    const shots = [];
    const t0 = Date.now();
    const onPaint = (_e, _dirty, image) => {
      const { width } = image.getSize();
      const k = width / DRAW; // the paint is in device pixels
      shots.push({ t: Date.now() - t0, img: image.crop({ x: Math.round(CROP * k), y: Math.round(CROP * k), width: Math.round((DRAW - 2 * CROP) * k), height: Math.round((DRAW - 2 * CROP) * k) }).resize({ width: SIZE, height: SIZE, quality: 'good' }) });
    };
    wc.on('paint', onPaint);
    wc.invalidate(); // a still state paints once
    setTimeout(() => (wc.off('paint', onPaint), resolve(shots)), ms);
  });
}

// Draws the face offscreen and records FRAMES frames of each state.
async function record(r) {
  const { BrowserWindow, nativeImage } = require('electron');
  const win = new BrowserWindow({ show: false, width: DRAW, height: DRAW, frame: false, paintWhenInitiallyHidden: true, webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  // A face that hangs its page would leave the watch's request (and every warm-up after it) waiting
  // forever: past the limit the window goes and the recording fails.
  let limit;
  const overdue = new Promise((_resolve, reject) => {
    limit = setTimeout(() => {
      log.warn('face frames timed out', { limitMs: RECORD_LIMIT_MS, face: String(r?.face || '').slice(0, 40) });
      if (!win.isDestroyed()) win.destroy();
      reject(new Error('Recording the face took too long.'));
    }, RECORD_LIMIT_MS);
  });
  overdue.catch(() => {}); // only raced below; without this a recording that ends first leaves an unhandled rejection
  try {
    return await Promise.race([overdue, draw(r, win, wc, nativeImage)]);
  } finally {
    clearTimeout(limit);
    if (!win.isDestroyed()) win.destroy();
  }
}

async function draw(r, win, wc, nativeImage) {
  wc.setFrameRate(CAPTURE_FPS);
  await win.loadURL('app://bundle/renderer/facecapture.html');
  await wc.executeJavaScript(`window.__face.mount(${JSON.stringify(r)})`);
  const frames = {};
  for (const s of STATES) {
    await wc.executeJavaScript(`window.__face.set(${JSON.stringify(s)})`);
    await wait(WARMUP_MS);
    const shots = await paints(wc, ((FRAMES + BLEND) * 1000) / FPS + 150);
    if (!shots.length) {
      // No paint at all (shouldn't happen): one screenshot, held.
      const img = await wc.capturePage({ x: CROP, y: CROP, width: DRAW - 2 * CROP, height: DRAW - 2 * CROP });
      frames[s] = [img.resize({ width: SIZE, height: SIZE, quality: 'good' }).toJPEG(QUALITY)];
      continue;
    }
    const picked = evenly(shots.map((x) => x.t), FPS, FRAMES + BLEND).map((i) => shots[i].img.toBitmap());
    frames[s] = seamless(picked, BLEND).map((b) => nativeImage.createFromBitmap(b, { width: SIZE, height: SIZE }).toJPEG(QUALITY));
  }
  return frames;
}

/** The current pack's key and when it was recorded, by a stat of the cached file (the pack is a few MB and
 *  isn't read); null when it isn't recorded yet. For the warm-up and a 304 before anything is read. */
async function cached(settings) {
  const key = keyOf(recipe(settings));
  const st = await fsp.stat(path.join(cacheDir(), `${key}.bin`)).catch(() => null); // no cached pack yet
  return st?.isFile() ? { key, at: st.mtimeMs } : null;
}

/** Keeps a new pack beside the ones of the faces shown before it: switching back to a persona records nothing. */
async function save(key, data) {
  await fsp.mkdir(cacheDir(), { recursive: true });
  await fsp.writeFile(path.join(cacheDir(), `${key}.bin`), data);
  await prune(key).catch((error) => log.warn('old face frames not removed', { error })); // the new pack is fine
}

// The newest KEEP_PACKS by when they were recorded stay, the one just written (`key`) always.
async function prune(key) {
  const names = (await fsp.readdir(cacheDir())).filter((n) => n.endsWith('.bin') && n !== `${key}.bin`);
  const packs = await Promise.all(names.map(async (n) => ({ file: path.join(cacheDir(), n), at: (await fsp.stat(path.join(cacheDir(), n))).mtimeMs })));
  packs.sort((a, b) => b.at - a.at);
  await Promise.all(packs.slice(KEEP_PACKS - 1).map((p) => fsp.rm(p.file, { force: true })));
}

/** The pack for the current face and theme: from the cache, or recorded now (~25 s); `at` = when it was recorded. */
async function frames(settings) {
  const r = recipe(settings);
  const key = keyOf(r);
  const file = path.join(cacheDir(), `${key}.bin`);
  const cached = await fsp.readFile(file).catch(() => null); // no cached pack yet: recorded below
  if (cached) return { key, data: cached, at: (await fsp.stat(file).catch(() => null))?.mtimeMs || null }; // the pack was read; its time is only shown
  if (running?.key === key) return running.promise;
  if (running) await running.promise.catch(() => {}); // the earlier recording failed for its own caller; this one records afresh
  const promise = (async () => {
    const started = Date.now();
    const recorded = await record(r);
    const colors = Object.fromEntries(Object.entries(r.theme.colors || {}).filter(([k, v]) => /^\w{1,20}$/.test(k) && /^#[0-9a-f]{6}$/i.test(v)));
    const data = pack({ fps: FPS, size: SIZE, name: r.name, colors }, recorded);
    await save(key, data);
    log.info('face frames recorded', { face: r.face.startsWith('custom:') ? 'custom' : r.face, ms: Date.now() - started, bytes: data.length });
    return { key, data, at: Date.now() };
  })();
  running = { key, promise };
  try {
    return await promise;
  } finally {
    if (running?.promise === promise) running = null;
  }
}

module.exports = { frames, cached, save, recipe, keyOf, pack, unpack, evenly, seamless, STATES, FPS };
