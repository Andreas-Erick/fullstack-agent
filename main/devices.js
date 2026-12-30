// The paired devices and their credentials (<userData>/remote-devices.json): pairing, tokens, moving a
// device to the secure address, view only and removal. companion.js puts it behind HTTP; nothing here
// knows about requests, headers or streams.
//  - A device's token is returned once, when it is made. Only its SHA-256 is stored.
//  - Pairing: a six-digit code or a 256-bit secret, 5 minutes, one use, wrong tries counted.
//  - Every change goes through one queue and works on the list as it is then, and a change to one device
//    goes through editDevice, which never touches a removed one. Requests used to write back a list they
//    had read before a "Remove device", so a removed device could bring itself back (review 2026-10-29).
//  - What a change of access means elsewhere (open streams, face links, presence) is onAccessChanged's.
const crypto = require('crypto');
const path = require('path');
const log = require('./logger');

const PAIR_TTL_MS = 5 * 60 * 1000;
const PAIR_TRIES = 5; // wrong codes from one address
const PAIR_TRIES_ALL = PAIR_TRIES * 4; // wrong codes from everywhere: the pairing ends
const MOVE_TTL_MS = 2 * 60 * 1000;
const SEEN_EVERY_MS = 5 * 60 * 1000;
const DEVICE_IDLE_MS = 90 * 24 * 60 * 60 * 1000; // a device unused this long is unpaired

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const newSecret = () => crypto.randomBytes(32).toString('base64url');
const isSecret = (s) => /^[A-Za-z0-9_-]{43}$/.test(s);
const sameHash = (a, b) => crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

/** The network an address belongs to, coarsely: IPv4 /16, IPv6 /48 (a phone's address changes within one). */
function netOf(ip) {
  const s = String(ip || '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) return s.split('.').slice(0, 2).join('.');
  if (s.includes(':')) return s.toLowerCase().split(':').slice(0, 3).join(':');
  return '';
}

/**
 * store: dataDir, readJson, writeJsonAtomic, newId (store.js). now: the clock.
 * onEvent(ev): what the user is told ({ type: 'paired' | 'moved' | 'new-network', … }).
 * onAccessChanged(ids, why): after the change is saved. ids null = every device; why 'removed' |
 * 'view-only' (switched on or off) | 'moved' (the old token stopped working).
 * `from` below is where a request came from: { via, ip }.
 */
function create({ store, now = Date.now, onEvent, onAccessChanged }) {
  let pairing = null; // { code, secretHash, expiresAt, tries, byIp }
  const moves = new Map(); // secret hash -> { deviceId, expiresAt }: moving a device to the secure address
  // Removed in this run of the app: refused at once, whatever a file read a moment ago said.
  const removed = new Set();
  // One pending "last seen" write per device at a time (a flood of requests can't pile up writes).
  const seenPending = new Set();
  const file = () => path.join(store.dataDir(), 'remote-devices.json');

  async function read() {
    const list = await store.readJson(file(), []);
    return Array.isArray(list) ? list : [];
  }

  // Every change to the list, one at a time, each reading the file inside its turn. change(list) returns
  // the new list, or null for nothing to write.
  let queue = Promise.resolve();
  function update(change) {
    const run = queue.then(async () => {
      const next = change(await read());
      if (next) await store.writeJsonAtomic(file(), next);
    });
    queue = run.catch(() => {}); // the queue only orders the work; each caller gets its own error
    return run;
  }

  // Changes one device's entry as it is then; null when it is gone or removed (nothing is written).
  async function editDevice(id, edit) {
    let device = null;
    await update((list) => {
      device = removed.has(id) ? null : list.find((d) => d.id === id) || null;
      if (!device) return null;
      edit(device);
      return list;
    });
    return device;
  }

  // ------------------------------------------------------------- pairing

  /** A fresh one-time code to type and a long one-time secret for the QR code; replaces a pairing under way. */
  function startPairing() {
    const secret = newSecret();
    pairing = { code: String(crypto.randomInt(0, 1e6)).padStart(6, '0'), secretHash: hash(secret), expiresAt: now() + PAIR_TTL_MS, tries: 0, byIp: new Map() };
    log.info('remote pairing started');
    return { code: pairing.code, secret, expiresAt: pairing.expiresAt };
  }

  function cancelPairing() {
    pairing = null;
  }

  /** The pairing the desktop shows: { code, expiresAt }, or null. */
  function currentPairing() {
    return pairing && pairing.expiresAt > now() ? { code: pairing.code, expiresAt: pairing.expiresAt } : null;
  }

  /** Redeems a code or a QR secret (text): { token, device } or { status, error }. */
  async function pair({ code = '', secret = '', name = '', from }) {
    if (!pairing || pairing.expiresAt < now()) return { status: 403, error: 'No pairing in progress. Start pairing on the desktop.' };
    // Wrong tries count per address: anyone could otherwise cancel the user's pairing with five bad
    // codes (review 2026-10-29). An address that got it wrong too often is refused; the pairing itself
    // ends only after many wrong tries in all, which still keeps guessing a six-digit code hopeless.
    const wrong = pairing.byIp.get(from.ip) || 0;
    if (wrong >= PAIR_TRIES) return { status: 429, error: 'Too many wrong codes from this device. Start pairing again on the desktop.' };
    // The typed code (six ASCII digits) or the QR code's secret; anything else counts as a wrong try.
    const ok = secret
      ? isSecret(secret) && sameHash(hash(secret), pairing.secretHash)
      : /^\d{6}$/.test(code) && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(pairing.code));
    if (!ok) {
      pairing.byIp.set(from.ip, wrong + 1);
      if (++pairing.tries >= PAIR_TRIES_ALL) pairing = null;
      log.warn('remote pairing: wrong code');
      return { status: 403, error: 'Wrong code' };
    }
    pairing = null; // one use: gone before anything is awaited
    const token = newSecret();
    const net = netOf(from.ip);
    const device = { id: store.newId('dev'), name: (name || 'Device').replace(/[^\w .()-]/g, '').slice(0, 40) || 'Device', tokenHash: hash(token), createdAt: now(), lastSeen: now(), lastVia: from.via, lastIp: from.ip, nets: net ? [net] : [] };
    await update((list) => [...list, device]);
    log.info('remote device paired', { device: device.name });
    onEvent({ type: 'paired', name: device.name, via: from.via });
    return { token, device: { id: device.id, name: device.name } };
  }

  // ------------------------------------------------------------- tokens

  /** The device a token belongs to ({ id, name, readOnly }), or null. Notes when and where it was seen. */
  async function authenticate(token, from) {
    if (!token) return null;
    const want = hash(token);
    const device = (await read()).find((d) => /^[0-9a-f]{64}$/.test(d.tokenHash) && sameHash(d.tokenHash, want));
    if (!device || removed.has(device.id)) return null;
    // A device unused for months (a lost or forgotten phone) is unpaired instead of let in.
    if (now() - (device.lastSeen || device.createdAt || 0) > DEVICE_IDLE_MS) {
      log.info('remote device expired', { device: device.name });
      await revoke(device.id);
      return null;
    }
    // lastSeen is coarse (one write per 5 minutes at most), the address is kept current.
    if (!device.lastSeen || now() - device.lastSeen > SEEN_EVERY_MS || device.lastIp !== from.ip) noteSeen(device.id, from);
    return { id: device.id, name: device.name, readOnly: device.readOnly };
  }

  // In the background: the request doesn't wait for it.
  function noteSeen(id, from) {
    if (seenPending.has(id)) return;
    seenPending.add(id);
    editDevice(id, (d) => {
      if (d.lastIp && d.lastIp !== from.ip) log.info('remote device address changed', { device: d.name, via: from.via });
      // A network this device was never seen on (a stolen token used elsewhere looks like this): tell the user.
      const net = netOf(from.ip);
      const known = Array.isArray(d.nets) ? d.nets : [];
      if (net && !known.includes(net)) {
        if (known.length) {
          log.warn('remote device on a new network', { device: d.name, via: from.via });
          onEvent({ type: 'new-network', name: d.name, via: from.via, ip: from.ip });
        }
        d.nets = [...known, net].slice(-20);
      }
      Object.assign(d, { lastSeen: now(), lastVia: from.via, lastIp: from.ip });
    })
      .catch((err) => log.warn('remote devices not saved', { why: 'last seen', error: err }))
      .finally(() => seenPending.delete(id));
  }

  /** A one-time secret with which this device gets a new token on the secure address; replaces an earlier one. */
  function startMove(id) {
    for (const [k, m] of moves) if (m.expiresAt < now() || m.deviceId === id) moves.delete(k);
    const secret = newSecret();
    moves.set(hash(secret), { deviceId: id, expiresAt: now() + MOVE_TTL_MS });
    return secret;
  }

  /** Redeems a move secret: the same device with a new token, { token, device } or { status, error }. */
  async function finishMove(secret) {
    const key = isSecret(secret) ? hash(secret) : '';
    const m = key && moves.get(key);
    if (m) moves.delete(key);
    if (!m || m.expiresAt < now()) return { status: 403, error: 'This link has expired or was already used. Tap “Switch to the secure address” again.' };
    const token = newSecret();
    const device = await editDevice(m.deviceId, (d) => Object.assign(d, { tokenHash: hash(token), lastSeen: now(), lastVia: 'secure address' }));
    if (!device) return { status: 403, error: 'This device was removed on the computer. Pair it again.' };
    onAccessChanged([device.id], 'moved');
    log.info('remote device moved to the secure address', { device: device.name });
    onEvent({ type: 'moved', name: device.name });
    return { token, device: { id: device.id, name: device.name } };
  }

  // ------------------------------------------------------------- the list

  /** The devices as Settings shows them (never the token's hash). */
  async function list() {
    return (await read()).map(({ id, name, createdAt, lastSeen, lastVia, lastIp, readOnly, watch, faceAt, faceSentAt }) => ({
      id, name, createdAt, lastSeen, lastVia, lastIp, readOnly: readOnly === true,
      ...(watch ? { watch: true, faceAt: faceAt || null, faceSentAt: faceSentAt || null } : {}),
    }));
  }

  /** Removes a device; its token stops working at once. Whether there was one. */
  async function revoke(id) {
    removed.add(id);
    let device = null;
    await update((all) => {
      device = all.find((d) => d.id === id) || null;
      return all.filter((d) => d.id !== id);
    });
    onAccessChanged([id], 'removed');
    if (device) log.info('remote device revoked', { device: device.name });
    return Boolean(device);
  }

  /** "Remove all devices" (e.g. a phone was lost): every token stops working, a pairing under way ends. */
  async function revokeAll() {
    pairing = null; // first: a code redeemed while the list is saved would be added after it was cleared
    let n = 0;
    await update((all) => {
      n = all.length;
      for (const d of all) removed.add(d.id);
      return [];
    });
    onAccessChanged(null, 'removed');
    log.info('remote devices all revoked', { count: n });
    return n;
  }

  /** View only, on or off. Whether there was such a device. */
  async function setReadOnly(id, on) {
    const device = await editDevice(id, (d) => (d.readOnly = Boolean(on)));
    if (!device) return false;
    onAccessChanged([id], 'view-only');
    log.info('remote device access changed', { device: device.name, readOnly: device.readOnly });
    return true;
  }

  /**
   * A watch behind this device asked for the face: remember that, and when the face it got was recorded
   * (Settings → Remote access shows "watch face from 09:12"). Never rejects.
   */
  async function noteWatchFace(id, at) {
    await editDevice(id, (d) => Object.assign(d, { watch: true, faceAt: at || d.faceAt || null, faceSentAt: now() })).catch((err) => log.warn('remote devices not saved', { why: 'watch face', error: err }));
  }

  return { startPairing, cancelPairing, currentPairing, pair, authenticate, startMove, finishMove, list, revoke, revokeAll, setReadOnly, noteWatchFace };
}

module.exports = { create };
