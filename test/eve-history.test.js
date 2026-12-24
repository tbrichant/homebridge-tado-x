'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makePlatform } = require('./helpers');
const { EveHistory, UUID, MAX_ENTRIES } = require('../eve-history');

const realSetInterval = global.setInterval;
const realNow = Date.now;
test.beforeEach(() => { global.setInterval = () => 0; });
test.afterEach(() => { global.setInterval = realSetInterval; Date.now = realNow; });

const T0 = Date.UTC(2026, 11, 21, 8, 0, 0);
const MIN = 60000;
const base = { platform: 'TadoX', homeId: '1234567', eveHistory: true, hotWater: { temperature: { enabled: true } } };
const FILE = 'tado-x-eve-history.json';

// Reads a transfer the way Eve does
function transfer(h, from) {
  const req = Buffer.alloc(6);
  req.writeUInt32LE(from, 2);
  h.request(req.toString('base64'));
  const out = [];
  for (;;) {
    const b = Buffer.from(h.nextEntries(), 'base64');
    if (b.length === 1 && b[0] === 0) return out;
    for (let o = 0; o < b.length; o += b[o]) out.push(b.subarray(o, o + b[o]));
  }
}
const fill = (h, n, start = T0) => {
  for (let i = 0; i < n; i++) {
    h.sample({ temperature: 20 }, start + i * 10 * MIN);
    assert.ok(h.record(MIN, start + i * 10 * MIN));
  }
};
const history = (platform, accId) => platform.histories.get(accId).history;
const eveService = (platform, accId) => platform.cached.get(accId).services.find((s) => s.UUID === UUID.service);
const HOT_WATER = 'tado-x-1234567-dhwTemperature';

test('entries and status have the expected bytes', () => {
  const h = new EveHistory(['temperature', 'humidity', 'valve', 'target'], null, T0);
  h.sample({ temperature: 21.5, humidity: 48, valve: 35, target: 20 }, T0 + 10 * MIN);
  assert.ok(h.record(MIN, T0 + 10 * MIN));
  const [ref, entry] = transfer(h, 1);
  const refTime = Buffer.alloc(4);
  refTime.writeUInt32LE(T0 / 1000 - 978307200);
  const rt = refTime.toString('hex');
  assert.strictEqual(ref.toString('hex'), `150100000001000000` + `81${rt}00000000000000`);
  // length, address 2, 600 s, bitmap, 2150, 4800, 35, 2000
  assert.strictEqual(entry.toString('hex'), '1102000000580200000f' + '6608' + 'c012' + '23' + 'd007');
  assert.strictEqual(Buffer.from(h.status(), 'base64').toString('hex'),
    `5802000000000000${rt}` + '04' + '0102' + '0202' + '1001' + '1102' + '0200' + 'c00f' + '01000000' + '00000000' + '0101');
});

test('negative temperatures and missing values', () => {
  const h = new EveHistory(['temperature', 'humidity'], null, T0);
  h.sample({ temperature: -5.5 }, T0);
  h.record(MIN, T0);
  const entry = transfer(h, 2)[0];
  assert.strictEqual(entry.length, 12);
  assert.strictEqual(entry[9], 0b01);
  assert.strictEqual(entry.readInt16LE(10), -550);
});

test('one entry every 9 to 10 minutes, repeated between reads but not when tado is silent', () => {
  const h = new EveHistory(['temperature'], null, T0);
  h.sample({ temperature: 50 }, T0);
  let n = 0;
  for (let m = 0; m <= 180; m++) if (h.record(60 * MIN, T0 + m * MIN)) n += 1;
  assert.strictEqual(n, 7); // 0, 9, 18... 54 min, then nothing
});

test('memory is a ring: old entries go, addresses keep growing', () => {
  const h = new EveHistory(['temperature'], null, T0);
  fill(h, MAX_ENTRIES + 100);
  const got = transfer(h, 1);
  assert.strictEqual(got.length, MAX_ENTRIES);
  assert.strictEqual(got[0].readUInt32LE(1), h.first);
  assert.strictEqual(got.at(-1).readUInt32LE(1), h.last);
  assert.strictEqual(h.last, MAX_ENTRIES + 101);
  assert.strictEqual(transfer(h, h.last).length, 1); // only what is new
  assert.strictEqual(transfer(h, h.last + 1).length, 0);
});

test('a saved history is restored; a damaged one starts again', () => {
  const h = new EveHistory(['temperature'], null, T0);
  fill(h, 5);
  const saved = JSON.parse(JSON.stringify(h));
  const later = T0 + 60 * MIN;
  assert.strictEqual(new EveHistory(['temperature'], saved, later).last, 6);
  for (const bad of [{}, { ...saved, rows: 'x' }, { ...saved, first: -1 }, { ...saved, rows: [[1]] }, { ...saved, rows: [null] },
    { ...saved, rows: [[saved.refTime + 5, 'x']] }, { ...saved, refTime: 9e9 }, { ...saved, rows: [...saved.rows].reverse() }]) {
    assert.strictEqual(new EveHistory(['temperature'], bad, later).rows.length, 0);
  }
});

test('off by default: no service, no file, and turning it off deletes the file', () => {
  const first = makePlatform({ ...base, eveHistory: undefined });
  assert.strictEqual(eveService(first.platform, HOT_WATER), undefined);
  fs.writeFileSync(path.join(first.storage, FILE), '{}');
  makePlatform({ ...base, eveHistory: false }, { storage: first.storage });
  assert.strictEqual(fs.existsSync(path.join(first.storage, FILE)), false);
});

test('hot water is recorded, saved at shutdown (mode 600) and restored', async () => {
  const { platform, storage, shutdown } = makePlatform(base);
  await platform.start();
  assert.strictEqual(history(platform, HOT_WATER).rows[0][1], 49);
  assert.ok(eveService(platform, HOT_WATER).chars[UUID.status].value);
  shutdown();
  assert.strictEqual(fs.statSync(path.join(storage, FILE)).mode & 0o777, 0o600);
  const again = makePlatform(base, { storage });
  assert.strictEqual(history(again.platform, HOT_WATER).rows.length, 1);
});

test('shutdown before the first room reading keeps the saved room history', () => {
  const { platform, storage } = makePlatform(base);
  const saved = { refTime: Math.round(Date.now() / 1000), first: 1, rows: [] };
  platform.savedHistories = { room: saved, gone: saved };
  platform.cached.set('room', {});
  platform.saveEveHistory();
  const file = JSON.parse(fs.readFileSync(path.join(storage, FILE), 'utf8'));
  assert.deepStrictEqual(file.accessories.room, saved);
  assert.strictEqual(file.accessories.gone, undefined);
});

test('rooms: fields follow the enabled items, offline rooms are not recorded, no extra call', async () => {
  const rooms = { temperature: { enabled: true }, humidity: { enabled: true } };
  const { platform, state } = makePlatform({ ...base, rooms });
  state.rooms[0].connection = { state: 'DISCONNECTED' };
  await platform.pollOnce();
  const [off, on] = state.rooms.map((r) => history(platform, `tado-x-1234567-room-${r.id}`));
  assert.strictEqual(off.rows.length, 0);
  assert.strictEqual(on.rows.length, 1);
  assert.deepStrictEqual(on.fields.map((f) => f.key), ['temperature', 'humidity']);
  assert.strictEqual(state.calls.filter((c) => c.method === 'GET').length, 2);

  const t = makePlatform({ ...base, rooms: { thermostats: { hidden: false } } });
  await t.platform.pollOnce();
  const acc = `tado-x-1234567-room-${t.state.rooms[0].id}`;
  assert.strictEqual(history(t.platform, acc).fields.length, 4);
  const thermostat = t.platform.cached.get(acc).services.find((s) => s.UUID === 'Thermostat');
  assert.strictEqual(typeof thermostat.chars[UUID.valvePosition].value, 'number');
});

test('room temperature sensors work without the Eve history', async () => {
  const { platform, state } = makePlatform({ ...base, eveHistory: false, rooms: { temperature: { enabled: true } } });
  await platform.pollOnce();
  const room = state.rooms[0];
  const svc = platform.roomServices.get(room.id).temperature;
  assert.strictEqual(svc.value('CurrentTemperature'), room.sensorDataPoints.insideTemperature.value);
  assert.strictEqual(platform.histories.size, 0);
});

test('an error in the history never stops the readings', async () => {
  const { platform, state } = makePlatform(base);
  history(platform, HOT_WATER).record = () => { throw new Error('boom'); };
  await platform.pollOnce();
  await platform.pollOnce();
  assert.strictEqual(platform.services.dhwTemperature.value('CurrentTemperature'), 49);
  assert.strictEqual(state.logs.filter((l) => l.level === 'warn' && l.msg.includes('Eve history problem')).length, 1);
  assert.strictEqual(state.logs.filter((l) => l.level === 'error').length, 0);
});

test('a damaged history file is reported and does not stop the plugin', () => {
  const { storage } = makePlatform(base);
  fs.writeFileSync(path.join(storage, FILE), '{"accessories":');
  const { platform, state } = makePlatform(base, { storage });
  assert.ok(state.logs.some((l) => l.level === 'warn' && l.msg.includes(FILE)));
  assert.strictEqual(history(platform, HOT_WATER).rows.length, 0);
});

test('only enabled measures are written to the file; those turned off later are erased', async () => {
  const { platform, storage, shutdown } = makePlatform({ ...base, rooms: { humidity: { enabled: true } } });
  await platform.start();
  shutdown();
  const { accessories } = JSON.parse(fs.readFileSync(path.join(storage, FILE), 'utf8'));
  const rooms = Object.entries(accessories).filter(([id]) => id.includes('-room-')).map(([, h]) => h.rows);
  assert.strictEqual(rooms.length, 2);
  for (const [[, temperature, humidity, valve, target]] of rooms) {
    assert.deepStrictEqual([temperature, valve, target], [null, null, null]);
    assert.strictEqual(typeof humidity, 'number');
  }
  const all = { refTime: T0 / 1000, first: 1, rows: [[T0 / 1000, 20, 50, 30, 21]] };
  assert.deepStrictEqual(new EveHistory(['temperature'], all, T0).rows, [[T0 / 1000, 20, null, null, null]]);
});

const roomsCfg = { ...base, rooms: { temperature: { enabled: true } } };
const oldFile = (storage, n) => path.join(storage, `tado-x-eve-history.old-${n}.json`);
const readFile = (storage) => JSON.parse(fs.readFileSync(path.join(storage, FILE), 'utf8')).accessories;
const warnings = (state, text) => state.logs.filter((l) => l.level === 'warn' && l.msg.includes(text)).length;

test('an error on one accessory does not stop the others, nor the save', async () => {
  let now = realNow();
  Date.now = () => now;
  const { platform, state, storage } = makePlatform(roomsCfg);
  await platform.pollOnce();
  const [broken, ...others] = [...platform.histories.values()].map((h) => h.history);
  assert.strictEqual(others.length, 2);
  broken.record = () => { throw new Error('boom'); };
  const before = others.map((h) => h.rows.length);
  for (let m = 0; m < 120; m += 1) {
    now += MIN;
    for (const { history: h } of platform.histories.values()) h.sample({ temperature: 20 });
    platform.recordEveHistory();
  }
  others.forEach((h, i) => assert.ok(h.rows.length >= before[i] + 12));
  assert.strictEqual(warnings(state, 'on one accessory'), 2); // same error over 2 hours: once an hour, not 120 times
  assert.ok(Object.values(readFile(storage)).some((h) => h.rows.length > 5));
});

test('late clock at start: under an hour nothing is lost, over an hour a copy is kept and logged', async () => {
  const start = realNow();
  const first = makePlatform(base);
  fill(history(first.platform, HOT_WATER), 0);
  const h = history(first.platform, HOT_WATER);
  h.reset(Math.round(start / 1000) - 12000);
  fill(h, 20, start - 11400 * 1000);
  first.platform.saveEveHistory();
  const original = fs.readFileSync(path.join(first.storage, FILE), 'utf8');
  const last = h.lastTime * 1000;

  Date.now = () => last - 59 * MIN;
  const ok = makePlatform(base, { storage: first.storage });
  assert.strictEqual(history(ok.platform, HOT_WATER).rows.length, 20);
  assert.strictEqual(fs.existsSync(oldFile(first.storage, 1)), false);

  Date.now = () => last - 61 * MIN;
  const late = makePlatform(base, { storage: first.storage });
  assert.strictEqual(history(late.platform, HOT_WATER).rows.length, 0);
  late.platform.saveEveHistory();
  assert.strictEqual(fs.readFileSync(oldFile(first.storage, 1), 'utf8'), original);
  assert.strictEqual(fs.statSync(oldFile(first.storage, 1)).mode & 0o777, 0o600);
  assert.strictEqual(warnings(late.state, 'old-1.json'), 1);

  // Recovery described in the README
  Date.now = () => start;
  fs.renameSync(oldFile(first.storage, 1), path.join(first.storage, FILE));
  assert.strictEqual(history(makePlatform(base, { storage: first.storage }).platform, HOT_WATER).rows.length, 20);
});

test('clock going back while running: one copy, then the recording goes on', async () => {
  let now = realNow();
  Date.now = () => now;
  const { platform, state, storage } = makePlatform(roomsCfg);
  await platform.pollOnce();
  now -= 2 * 60 * MIN;
  for (let m = 0; m < 30; m += 1) { now += MIN; platform.recordEveHistory(); }
  assert.strictEqual(warnings(state, 'went back'), 1);
  assert.ok(fs.existsSync(oldFile(storage, 1)));
  assert.strictEqual(fs.existsSync(oldFile(storage, 2)), false);
  for (const { history: h } of platform.histories.values()) assert.ok(h.lastTime * 1000 <= now);
});

test('copies are never replaced, limited to 5, and deleted when the option is turned off', () => {
  const { storage } = makePlatform(base);
  for (let i = 1; i <= 7; i += 1) {
    fs.writeFileSync(path.join(storage, FILE), `damaged ${i}`);
    const { state } = makePlatform(base, { storage });
    assert.strictEqual(warnings(state, i <= 5 ? `old-${i}.json` : 'already 5 copies'), 1);
  }
  assert.strictEqual(fs.readFileSync(oldFile(storage, 1), 'utf8'), 'damaged 1');
  makePlatform({ ...base, eveHistory: false }, { storage });
  assert.deepStrictEqual(fs.readdirSync(storage).filter((f) => f.includes('eve')), []);
});
