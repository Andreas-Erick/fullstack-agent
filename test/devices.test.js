// The paired devices (main/devices.js), without a server: pairing codes and secrets, wrong tries, tokens,
// moving to the secure address, view only, and that a removed device never comes back.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { stub, load, tmpDir, quietLog, fileStore } = require('./helpers');

const warned = [];
stub({ './logger': { ...quietLog, warn: (event, data) => warned.push({ event, data }) } });
const { create } = load('main/devices.js');
const root = tmpDir('siren-devices-');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const HOME = { via: 'local network', ip: '192.168.1.20' };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tick = () => new Promise((r) => setImmediate(r));

/** A registry on its own folder, with a clock the test moves and what it reported. */
function setup(over = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'd-'));
  const file = path.join(dir, 'remote-devices.json');
  const x = { file, time: 1_800_000_000_000, events: [], access: [] };
  x.saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  x.store = fileStore(dir, over);
  x.devices = create({ store: x.store, now: () => x.time, onEvent: (ev) => x.events.push(ev), onAccessChanged: (ids, why) => x.access.push([ids, why]) });
  x.join = async (name = 'Phone', from = HOME) => x.devices.pair({ code: x.devices.startPairing().code, name, from });
  // Every change queued so far has been written.
  x.settled = async () => (await x.devices.setReadOnly('nobody', true), tick());
  return x;
}
const wrongFor = (code) => String((Number(code) + 1) % 1e6).padStart(6, '0');

test('pairing: the token is returned once, only its hash is stored, and the device is announced', async () => {
  const x = setup();
  const { token, device } = await x.join('Anna’s <Phone>');
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.strictEqual(device.name, 'Annas Phone', 'plain characters only');
  assert.deepStrictEqual(Object.keys(device), ['id', 'name']);
  const text = fs.readFileSync(x.file, 'utf8');
  assert.ok(!text.includes(token), 'the token itself is not on disk');
  assert.strictEqual(x.saved()[0].tokenHash, sha(token));
  assert.ok(!JSON.stringify(await x.devices.list()).includes(sha(token)), 'nor its hash in the list Settings shows');
  assert.deepStrictEqual(x.events, [{ type: 'paired', name: 'Annas Phone', via: 'local network' }]);
  assert.deepStrictEqual(await x.devices.authenticate(token, HOME), { id: device.id, name: 'Annas Phone', readOnly: undefined });
  for (const bad of ['', 'x'.repeat(43), sha(token)]) assert.strictEqual(await x.devices.authenticate(bad, HOME), null);
});

test('a pairing made before this module (the same file) keeps working; a corrupt entry is passed over', async () => {
  const x = setup();
  const token = 'an-older-token-of-forty-three-characters-xx';
  fs.writeFileSync(x.file, JSON.stringify([{ id: 'bad', name: 'Corrupt', tokenHash: 'zz' }, { id: 'dev1', name: 'S26', tokenHash: sha(token), createdAt: x.time - DAY, lastSeen: x.time - MIN, lastVia: 'local network', lastIp: HOME.ip, nets: ['192.168'], watch: true, faceAt: 5, faceSentAt: 6 }]));
  assert.strictEqual((await x.devices.authenticate(token, HOME)).id, 'dev1');
  const shown = (await x.devices.list()).find((d) => d.id === 'dev1');
  assert.deepStrictEqual(shown, { id: 'dev1', name: 'S26', createdAt: x.time - DAY, lastSeen: x.time - MIN, lastVia: 'local network', lastIp: HOME.ip, readOnly: false, watch: true, faceAt: 5, faceSentAt: 6 });
});

test('a code or a secret works once, for five minutes, and not after a cancel', async () => {
  const x = setup();
  assert.strictEqual(x.devices.currentPairing(), null);
  const p = x.devices.startPairing();
  assert.deepStrictEqual(x.devices.currentPairing(), { code: p.code, expiresAt: x.time + 5 * MIN });
  // Two devices with the right code at the same moment: one gets in.
  const both = await Promise.all([x.devices.pair({ code: p.code, from: HOME }), x.devices.pair({ code: p.code, from: HOME })]);
  assert.strictEqual(both.filter((r) => r.token).length, 1);
  const none = { status: 403, error: 'No pairing in progress. Start pairing on the desktop.' };
  assert.deepStrictEqual(both.find((r) => !r.token), none);
  assert.strictEqual(x.saved().length, 1);
  assert.deepStrictEqual(await x.devices.pair({ secret: p.secret, from: HOME }), none, 'the secret went with the code');

  const q = x.devices.startPairing();
  assert.ok((await x.devices.pair({ secret: q.secret, from: HOME })).token);
  assert.deepStrictEqual(await x.devices.pair({ secret: q.secret, from: HOME }), none);

  const late = x.devices.startPairing();
  x.time += 5 * MIN + 1;
  assert.strictEqual(x.devices.currentPairing(), null);
  assert.deepStrictEqual(await x.devices.pair({ code: late.code, from: HOME }), none, 'expired');

  const off = x.devices.startPairing();
  x.devices.cancelPairing();
  assert.deepStrictEqual(await x.devices.pair({ code: off.code, from: HOME }), none, 'cancelled');
});

test('wrong tries: five per address, twenty in all end the pairing; malformed ones count', async () => {
  const x = setup();
  const from = (n) => ({ via: 'local network', ip: `10.0.0.${n}` });
  let p = x.devices.startPairing();
  const wrong = { status: 403, error: 'Wrong code' };
  for (const bad of [{ code: wrongFor(p.code) }, { code: 'é0000' }, { code: '' }, { secret: 'x'.repeat(43) }, { secret: 'short', code: p.code }]) assert.deepStrictEqual(await x.devices.pair({ ...bad, from: from(1) }), wrong);
  const refused = await x.devices.pair({ code: p.code, from: from(1) });
  assert.strictEqual(refused.status, 429, 'even with the right code');
  assert.match(refused.error, /Too many wrong codes/);
  // 14 more from other addresses (19 in all): the right code still works from one that never got it wrong.
  for (let i = 0; i < 14; i++) await x.devices.pair({ code: wrongFor(p.code), from: from(2 + (i % 4)) });
  assert.ok((await x.devices.pair({ code: p.code, from: from(9) })).token);

  p = x.devices.startPairing();
  for (let i = 0; i < 20; i++) assert.strictEqual((await x.devices.pair({ code: wrongFor(p.code), from: from(10 + i) })).status, 403);
  assert.strictEqual(x.devices.currentPairing(), null, 'the twentieth ended it');
  assert.match((await x.devices.pair({ code: p.code, from: from(9) })).error, /No pairing in progress/);
  // A new pairing starts from nothing, for the refused address too.
  assert.ok((await x.devices.pair({ code: x.devices.startPairing().code, from: from(1) })).token);
});

test('a device unused for 90 days is unpaired instead of let in', async () => {
  const x = setup();
  const { token, device } = await x.join();
  x.time += 90 * DAY;
  assert.ok(await x.devices.authenticate(token, HOME), 'on the last day it still works');
  await x.settled();
  x.time += 90 * DAY + 1;
  assert.strictEqual(await x.devices.authenticate(token, HOME), null);
  assert.deepStrictEqual(x.saved(), []);
  assert.deepStrictEqual(x.access, [[[device.id], 'removed']]);
});

test('last seen: written at most every five minutes, or when the address changes; a new network is told', async () => {
  let writes = 0;
  const x = setup({ writeJsonAtomic: async (f, v) => (writes++, fs.writeFileSync(f, JSON.stringify(v))) });
  const { token } = await x.join();
  x.events.length = 0;
  writes = 0;
  await x.devices.authenticate(token, HOME);
  await x.settled();
  assert.strictEqual(writes, 0, 'seen a moment ago');
  x.time += 5 * MIN + 1;
  for (let i = 0; i < 5; i++) x.devices.authenticate(token, HOME);
  await tick();
  await x.settled();
  assert.strictEqual(writes, 1, 'a burst is one write');
  assert.strictEqual(x.saved()[0].lastSeen, x.time);
  await x.devices.authenticate(token, { via: 'local network', ip: '192.168.7.7' });
  await x.settled();
  assert.strictEqual(x.saved()[0].lastIp, '192.168.7.7');
  assert.deepStrictEqual(x.events, [], 'another address on its usual network');
  await x.devices.authenticate(token, { via: 'secure address', ip: '203.0.113.9' });
  await x.settled();
  assert.deepStrictEqual(x.events, [{ type: 'new-network', name: 'Phone', via: 'secure address', ip: '203.0.113.9' }]);
  assert.deepStrictEqual(x.saved()[0].nets, ['192.168', '203.0']);
});

test('a removed device never comes back: not by last-seen writes, a face note, view only or a move under way', async () => {
  const rnd = () => new Promise((r) => setTimeout(r, Math.random() * 4));
  const x = setup();
  const { readJson, writeJsonAtomic } = x.store;
  x.store.readJson = async (...a) => (await rnd(), readJson(...a)); // the window in which a stale write-back landed
  x.store.writeJsonAtomic = async (...a) => (await rnd(), writeJsonAtomic(...a));
  const kept = await x.join('Kept');
  const gone = await x.join('Gone');
  const id = gone.device.id;
  const secret = x.devices.startMove(id);
  const calls = [];
  for (let i = 0; i < 20; i++) {
    calls.push(x.devices.authenticate(gone.token, { via: 'local network', ip: `10.${i}.0.1` }), x.devices.authenticate(kept.token, { via: 'local network', ip: `10.${i}.0.2` }));
    if (i === 10) calls.push(x.devices.revoke(id), x.devices.noteWatchFace(id, 1), x.devices.setReadOnly(id, false));
  }
  await Promise.all(calls);
  assert.deepStrictEqual(await x.devices.finishMove(secret), { status: 403, error: 'This device was removed on the computer. Pair it again.' });
  await x.settled();
  assert.deepStrictEqual(x.saved().map((d) => d.name), ['Kept']);
  assert.ok(await x.devices.authenticate(kept.token, HOME));
  // Even with its entry back in the file (an old copy restored while the app runs).
  fs.writeFileSync(x.file, JSON.stringify([{ id, name: 'Gone', tokenHash: sha(gone.token), createdAt: x.time, lastSeen: x.time }]));
  assert.strictEqual(await x.devices.authenticate(gone.token, HOME), null);
  assert.strictEqual(await x.devices.setReadOnly(id, false), false);
});

test('a request that read the list before the removal is refused all the same', async () => {
  const x = setup();
  const { token, device } = await x.join();
  const real = x.store.readJson;
  let release;
  x.store.readJson = async (...a) => {
    const old = await real(...a);
    x.store.readJson = real; // only this first read is slow
    await new Promise((r) => (release = r));
    return old;
  };
  const asked = x.devices.authenticate(token, HOME);
  while (!release) await tick();
  assert.strictEqual(await x.devices.revoke(device.id), true);
  release();
  assert.strictEqual(await asked, null);
});

test('removing a device whose change could not be saved: refused at once, and the next change still works', async () => {
  const x = setup();
  const { token, device } = await x.join();
  const real = x.store.writeJsonAtomic;
  x.store.writeJsonAtomic = async () => {
    throw new Error('disk full');
  };
  await assert.rejects(x.devices.revoke(device.id), /disk full/);
  assert.strictEqual(await x.devices.authenticate(token, HOME), null);
  warned.length = 0;
  const other = 'dev-other';
  fs.writeFileSync(x.file, JSON.stringify([{ id: other, name: 'Other', tokenHash: sha('t') }]));
  await x.devices.noteWatchFace(other, 1); // never rejects; says so in the log
  assert.deepStrictEqual(warned.map((w) => [w.event, w.data.why]), [['remote devices not saved', 'watch face']]);
  x.store.writeJsonAtomic = real;
  assert.strictEqual(await x.devices.setReadOnly(other, true), true);
});

test('who hears about a change of access: one device or all, and why', async () => {
  const x = setup();
  const a = await x.join('A');
  const b = await x.join('B');
  await x.devices.setReadOnly(a.device.id, true);
  assert.strictEqual((await x.devices.authenticate(a.token, HOME)).readOnly, true);
  assert.strictEqual((await x.devices.list()).find((d) => d.name === 'A').readOnly, true);
  await x.devices.setReadOnly(a.device.id, false);
  assert.strictEqual((await x.devices.authenticate(a.token, HOME)).readOnly, false);
  assert.strictEqual(await x.devices.setReadOnly('unknown', true), false, 'nothing changed, nobody told');
  assert.strictEqual(await x.devices.revoke(a.device.id), true);
  assert.strictEqual(await x.devices.revoke(a.device.id), false, 'gone already');
  const p = x.devices.startPairing();
  assert.strictEqual(await x.devices.revokeAll(), 1);
  assert.strictEqual(await x.devices.authenticate(b.token, HOME), null);
  assert.match((await x.devices.pair({ code: p.code, from: HOME })).error, /No pairing in progress/, 'a pairing under way ends too');
  const id = a.device.id;
  assert.deepStrictEqual(x.access, [[[id], 'view-only'], [[id], 'view-only'], [[id], 'removed'], [[id], 'removed'], [null, 'removed']]);
});

test('a code redeemed while "Remove all devices" is being saved lets nobody in', async () => {
  const x = setup();
  await x.join('A');
  const p = x.devices.startPairing();
  const removing = x.devices.revokeAll();
  assert.match((await x.devices.pair({ code: p.code, from: HOME })).error || '', /No pairing in progress/);
  await removing;
  assert.deepStrictEqual(x.saved(), []);
});

test('a move rotates the token of the same device; its secret works once, for two minutes, the latest only', async () => {
  const x = setup();
  const { token, device } = await x.join('S26');
  await x.devices.setReadOnly(device.id, true);
  x.access.length = x.events.length = 0;
  const first = x.devices.startMove(device.id);
  const secret = x.devices.startMove(device.id);
  const expired = /expired or was already used/;
  assert.match((await x.devices.finishMove(first)).error, expired, 'replaced by the second');
  for (const bad of ['', 'y'.repeat(43), 'short']) assert.match((await x.devices.finishMove(bad)).error, expired);
  const both = await Promise.all([x.devices.finishMove(secret), x.devices.finishMove(secret)]);
  const moved = both.find((r) => r.token);
  assert.strictEqual(both.filter((r) => r.token).length, 1, 'once');
  assert.deepStrictEqual(moved.device, device);
  assert.notStrictEqual(moved.token, token);
  assert.strictEqual(await x.devices.authenticate(token, HOME), null, 'the old token stopped working');
  assert.strictEqual((await x.devices.authenticate(moved.token, HOME)).readOnly, true, 'still view only');
  assert.strictEqual(x.saved().length, 1);
  assert.deepStrictEqual(x.access, [[[device.id], 'moved']]);
  assert.deepStrictEqual(x.events, [{ type: 'moved', name: 'S26' }]);
  const late = x.devices.startMove(device.id);
  x.time += 2 * MIN + 1;
  assert.match((await x.devices.finishMove(late)).error, expired);
  assert.ok(await x.devices.authenticate(moved.token, HOME), 'a late secret changes nothing');
});
