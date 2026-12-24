'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makePlatform, fixture, tick } = require('./helpers');
const { SENSORS, redact, validateSchedule, SCREEN_FILE } = require('..')._internal;
const schema = require('../config.schema.json');

// Timers are kept short so intervals and debounce do not slow the tests down
const realSetInterval = global.setInterval;
test.beforeEach(() => { global.setInterval = () => 0; });
test.after(() => { global.setInterval = realSetInterval; });

const base = { platform: 'TadoX', homeId: '1234567', hotWater: { temperature: { enabled: true } } };

test('read() returns the expected values from a real heat pump response', () => {
  const hp = fixture('heatPump.json');
  assert.strictEqual(SENSORS.dhwTemperature.read(hp), 49);
  assert.strictEqual(SENSORS.dhwSetpoint.read(hp), 55);
  assert.strictEqual(SENSORS.dhwHeating.read(hp), true);
  assert.strictEqual(SENSORS.dhwTankFull.read(hp), false);
  assert.strictEqual(SENSORS.heatingSetpoint.read(hp), 18.5);
  assert.strictEqual(SENSORS.heatingActive.read(hp), false);
  assert.deepStrictEqual(SENSORS.dhwHeater.read(hp),
    { current: 49, setpoint: 55, blockType: 'TARGET', heating: true, off: false });
});

test('validateSchedule accepts the real schedule and rejects broken ones', () => {
  const s = fixture('domesticHotWater.json').schedule;
  assert.deepStrictEqual(validateSchedule(s), []);
  const noFallback = { ...s }; delete noFallback.fallbackSetpointValue;
  assert.ok(validateSchedule(noFallback).length > 0);
  const noSunday = { ...s }; delete noSunday.sunday;
  assert.ok(validateSchedule(noSunday).some((e) => e.includes('sunday')));
});

test('redact() hides names and identifiers', () => {
  const out = redact({ homeId: 1234567, rooms: [{ id: 1, name: 'Bedroom of Alice', roomName: 'Bob', serialNumber: 'VA01', temp: 19 }] });
  assert.strictEqual(out.rooms[0].roomName, '<redacted>');
  assert.strictEqual(out.rooms[0].serialNumber, '<redacted>');
  assert.strictEqual(out.homeId, '<redacted>');
  assert.strictEqual(out.rooms[0].name, '<redacted>');
  assert.strictEqual(out.rooms[0].id, '<redacted>');
  assert.strictEqual(out.rooms[0].temp, 19);
});

test('invalid homeId stops the plugin', () => {
  const { state } = makePlatform({ ...base, homeId: '12/../34' });
  assert.ok(state.logs.some((l) => l.level === 'error' && l.msg.includes('homeId')));
});

test('concurrent calls share ONE token refresh (rotating refresh token)', async () => {
  const { platform, state } = makePlatform(base);
  await Promise.all([platform.apiGet('/homes/{homeId}/heatPump'), platform.apiGet('/homes/{homeId}/rooms'), platform.apiGet('/homes/{homeId}/heatPump')]);
  assert.strictEqual(state.tokenRefreshes, 1);
});

test('a network error during refresh keeps the refresh token', async () => {
  const { platform } = makePlatform(base);
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('ECONNRESET'); };
  await assert.rejects(platform.ensureToken());
  assert.strictEqual(platform.refreshToken, 'refresh-1');
  global.fetch = realFetch;
});

test('token file is written atomically with mode 0600', async () => {
  const { platform, storage } = makePlatform(base);
  await platform.ensureToken();
  const file = path.join(storage, 'tado-x-token.json');
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).refresh_token, 'refresh-2');
  assert.deepStrictEqual(fs.readdirSync(storage).filter((f) => f.endsWith('.tmp')), []);
});

test('every request carries a timeout signal', async () => {
  const { platform, state } = makePlatform(base);
  await platform.apiGet('/homes/{homeId}/heatPump');
  assert.ok(state.calls.length >= 2);
  assert.ok(state.calls.every((c) => c.hasSignal));
});

test('pollSeconds is raised to fit the daily limit', () => {
  const { platform } = makePlatform({ ...base, pollSeconds: 60, dailyCallLimit: 100 });
  // 86400 / (100 - 10) = 960 s for one call per read
  assert.strictEqual(platform.pollSeconds, 960);
  const two = makePlatform({ ...base, pollSeconds: 300, dailyCallLimit: 100, heating: { boostActive: { enabled: true } } });
  assert.strictEqual(two.platform.pollSeconds, 1920);
  const sub = makePlatform({ ...base, pollSeconds: 300, dailyCallLimit: 18000 });
  assert.strictEqual(sub.platform.pollSeconds, 300);
});

test('the daily limit is a hard stop; commands may use the reserve', async () => {
  const { platform, state } = makePlatform({ ...base, dailyCallLimit: 12, hotWater: { boost: { enabled: true } } });
  for (let i = 0; i < 20; i += 1) await platform.poll();
  const apiCalls = () => state.calls.filter((c) => c.url.includes('hops.tado.com')).length;
  assert.strictEqual(apiCalls(), 12 - 5); // reads stop before the reserve
  await platform.apiRequest('POST', '/homes/{homeId}/heatPump/domesticHotWater/boost');
  assert.strictEqual(apiCalls(), 8); // a command still goes through
  for (let i = 0; i < 10; i += 1) { try { await platform.apiRequest('POST', '/homes/{homeId}/heatPump/domesticHotWater/boost'); } catch { /* limit */ } }
  assert.strictEqual(apiCalls(), 12); // never above the limit
});

test('tado remaining-quota header pauses reads', async () => {
  const { platform, state } = makePlatform(base, {
    routes: (m, url) => (url.includes('/heatPump') ? { status: 200, body: fixture('heatPump.json'), headers: { ratelimit: '"perday";r=3;t=600' } } : undefined),
  });
  await platform.poll();
  const before = state.calls.length;
  await platform.poll();
  assert.strictEqual(state.calls.length, before);
  assert.ok(state.logs.some((l) => l.msg.includes('reads paused')));
});

test('polls never overlap', async () => {
  const { platform, state } = makePlatform(base);
  await Promise.all([platform.poll(), platform.poll(), platform.poll(), platform.poll()]);
  const reads = state.calls.filter((c) => c.url.includes('/heatPump?')).length;
  assert.ok(reads <= 2, `expected at most 2 reads, got ${reads}`);
});

test('read-only by default: no switch and read-only tiles unless the user enables them', () => {
  const { platform, Characteristic: C } = makePlatform({ ...base, hotWater: { heater: { enabled: true } } });
  assert.ok(!platform.enabled.some((s) => s.kind === 'switch'));
  assert.strictEqual(platform.allowWrites, false);
  const tile = platform.services.dhwHeater;
  assert.deepStrictEqual(tile.getCharacteristic(C.HeatingThresholdTemperature).props.perms, ['pr', 'ev']);
  assert.deepStrictEqual(tile.getCharacteristic(C.Active).props.perms, ['pr', 'ev']);
});

test('read-only heater tile when writes are disabled', () => {
  const { platform, Characteristic } = makePlatform({ ...base, hotWater: { heater: { enabled: true } } });
  const svc = platform.services.dhwHeater;
  const thr = svc.getCharacteristic(Characteristic.HeatingThresholdTemperature);
  assert.deepStrictEqual(thr.props.perms, ['pr', 'ev']);
  assert.strictEqual(thr.setHandler, undefined);
});

test('setpoint below the minimum is refused and nothing is sent', async () => {
  const { platform, state } = makePlatform({ ...base, hotWater: { heater: { enabled: true, setpointWritable: true } } });
  await assert.rejects(platform.writeSetpoint(40), /outside the allowed range/);
  await assert.rejects(platform.writeSetpoint(8), /outside/);
  assert.strictEqual(state.puts.length, 0);
});

test('setpoint change sends the schedule unchanged except the setpoint, after a 0600 backup', async () => {
  const { platform, state, storage } = makePlatform({ ...base, hotWater: { heater: { enabled: true, setpointWritable: true } } });
  await platform.writeSetpoint(50);
  assert.strictEqual(state.puts.length, 1);
  const expected = { ...fixture('domesticHotWater.json').schedule, targetSetpointValue: { valueType: 'TEMPERATURE_C', value: '50' } };
  assert.deepStrictEqual(state.puts[0], expected);
  const backup = path.join(storage, 'tado-x-schedule-backup.json');
  assert.strictEqual(fs.statSync(backup).mode & 0o777, 0o600);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(backup, 'utf8')).schedule, fixture('domesticHotWater.json').schedule);
});

test('broken schedule from tado: nothing is sent', async () => {
  const { platform, state } = makePlatform({ ...base, hotWater: { heater: { enabled: true, setpointWritable: true } } });
  delete state.dhw.schedule.fallbackSetpointValue;
  await assert.rejects(platform.writeSetpoint(50), /unexpected schedule format/);
  assert.strictEqual(state.puts.length, 0);
});

test('hot water boost switch sits inside the heater tile and works', async () => {
  const { platform, state, Characteristic } = makePlatform({
    ...base, hotWater: { heater: { enabled: true }, temperature: { enabled: true }, boost: { enabled: true } },
  });
  // Water temperature also goes inside the tile: one accessory only
  assert.strictEqual(state.registered.length, 1);
  const tile = state.registered[0];
  assert.ok(tile.services.some((s) => s.UUID === 'Switch' && s.subtype === 'dhwBoostSwitch'));
  assert.ok(tile.services.some((s) => s.UUID === 'TemperatureSensor' && s.subtype === 'dhwTemperature'));
  await platform.services.dhwBoostSwitch.getCharacteristic(Characteristic.On).setHandler(true);
  assert.ok(state.calls.some((c) => c.method === 'POST' && c.url.includes('/domesticHotWater/boost')));
});

test('heating boost OFF logs that manual overrides are cancelled', async () => {
  const { platform, state, Characteristic } = makePlatform({ ...base, heating: { boost: { enabled: true } } });
  await platform.services.heatingBoostSwitch.getCharacteristic(Characteristic.On).setHandler(false);
  assert.ok(state.logs.some((l) => l.msg.includes('cancels manual overrides')));
});

test('discover mode logs redacted data only', async () => {
  const { launch, state } = makePlatform({ ...base, discover: true });
  state.heatPump.homeId = 1234567;
  await launch();
  await tick(50);
  const dump = state.logs.find((l) => l.msg.includes('identifiers redacted'));
  assert.ok(dump);
  assert.ok(!dump.msg.includes('1234567'));
});

test('hot water on/off switch also sits inside the heater tile', async () => {
  const { platform, state, Characteristic } = makePlatform({
    ...base,
    hotWater: { temperature: { enabled: false }, heater: { enabled: true }, boost: { enabled: true }, power: { enabled: true } },
  });
  assert.strictEqual(state.registered.length, 1);
  const subs = state.registered[0].services.filter((s) => s.UUID === 'Switch').map((s) => s.subtype).sort();
  assert.deepStrictEqual(subs, ['dhwBoostSwitch', 'dhwPowerSwitch']);
  await platform.services.dhwPowerSwitch.getCharacteristic(Characteristic.On).setHandler(false);
  assert.ok(state.calls.some((c) => c.method === 'POST' && c.url.includes('/domesticHotWater/off')));
});

test('separate: true keeps the on/off switch as its own accessory', () => {
  const { state } = makePlatform({
    ...base,
    hotWater: { temperature: { enabled: false }, heater: { enabled: true }, power: { enabled: true, separate: true } },
  });
  assert.strictEqual(state.registered.length, 2);
});

test('all hot water items go inside the heater tile; poll updates them', async () => {
  const { platform, state, Characteristic } = makePlatform({
    ...base, language: 'fr',
    hotWater: {
      heater: { enabled: true }, temperature: { enabled: true }, setpoint: { enabled: true }, heating: { enabled: true },
      tankFull: { enabled: true }, boostActive: { enabled: true }, boost: { enabled: true }, power: { enabled: true },
    },
  });
  assert.strictEqual(state.registered.length, 1);
  const tile = state.registered[0];
  const subs = tile.services.filter((s) => s.subtype).map((s) => s.subtype).sort();
  assert.deepStrictEqual(subs, ['dhwBoost', 'dhwBoostSwitch', 'dhwHeating', 'dhwPowerSwitch', 'dhwSetpoint', 'dhwTankFull', 'dhwTemperature']);
  assert.strictEqual(tile.services.find((s) => s.UUID === 'HeaterCooler').primary, true);
  await platform.poll();
  assert.strictEqual(platform.services.dhwTemperature.value(Characteristic.CurrentTemperature), 49);
  assert.strictEqual(platform.services.dhwTankFull.value(Characteristic.ContactSensorState), 1);
  assert.strictEqual(platform.services.dhwTemperature.value(Characteristic.ConfiguredName), 'Eau chaude');
});

test('heating items are grouped in one accessory when 2 or more', () => {
  const { state } = makePlatform({
    ...base, language: 'fr', hotWater: { temperature: { enabled: false } },
    heating: { setpoint: { enabled: true }, active: { enabled: true }, boostActive: { enabled: true } },
  });
  assert.strictEqual(state.registered.length, 1);
  assert.strictEqual(state.registered[0].displayName, 'Chauffage');
  assert.strictEqual(state.registered[0].services.filter((s) => s.subtype).length, 3);
});

test('a single heating item stays on its own; separate items stay apart', () => {
  const one = makePlatform({ ...base, hotWater: { temperature: { enabled: false } }, heating: { setpoint: { enabled: true } } });
  assert.strictEqual(one.state.registered.length, 1);
  assert.ok(!one.state.registered[0].services.some((s) => s.subtype));
  const sep = makePlatform({
    ...base, hotWater: { temperature: { enabled: false } },
    heating: { setpoint: { enabled: true }, active: { enabled: true }, boostActive: { enabled: true, separate: true } },
  });
  assert.strictEqual(sep.state.registered.length, 2);
});

test('moving an item into the tile removes its old standalone accessory', () => {
  const fs2 = require('fs');
  const first = makePlatform({ ...base, hotWater: { temperature: { enabled: true }, tankFull: { enabled: true } } });
  assert.strictEqual(first.state.registered.length, 2);
  // Restart with the tile enabled, reusing the cached accessories
  const second = makePlatform({ ...base, hotWater: { heater: { enabled: true }, temperature: { enabled: true }, tankFull: { enabled: true } } },
    { storage: first.storage, token: null });
  for (const acc of first.state.registered) second.platform.configureAccessory(acc);
  const unregistered = [];
  second.platform.api.unregisterPlatformAccessories = (a, b, accs) => unregistered.push(...accs.map((x) => x.displayName));
  second.platform.setupAccessories();
  assert.deepStrictEqual(unregistered.sort(), ['Hot water', 'Tank full']);
  assert.ok(fs2.existsSync(first.storage));
});

test('enabling writes restores write permission on a tile cached as read-only', () => {
  const ro = makePlatform({ ...base, hotWater: { temperature: { enabled: false }, heater: { enabled: true } } });
  const tile = ro.state.registered[0];
  const C = ro.Characteristic;
  assert.deepStrictEqual(tile.services.find((s) => s.UUID === 'HeaterCooler').getCharacteristic(C.HeatingThresholdTemperature).props.perms, ['pr', 'ev']);
  // Restart with writes allowed, reusing the cached tile (props come back from the cache)
  const rw = makePlatform({ ...base, hotWater: { temperature: { enabled: false }, heater: { enabled: true, setpointWritable: true } } },
    { storage: ro.storage, token: null });
  rw.platform.configureAccessory(tile);
  rw.platform.setupAccessories();
  const thr = tile.services.find((s) => s.UUID === 'HeaterCooler').getCharacteristic(C.HeatingThresholdTemperature);
  assert.deepStrictEqual(thr.props.perms, ['pr', 'pw', 'ev']);
  assert.ok(typeof thr.setHandler === 'function');
});

test('a setpoint request from HomeKit is logged immediately', () => {
  const { platform, state, Characteristic } = makePlatform({ ...base, hotWater: { heater: { enabled: true, setpointWritable: true } } });
  platform.services.dhwHeater.getCharacteristic(Characteristic.HeatingThresholdTemperature).setHandler(52);
  clearTimeout(platform.setpointTimer);
  assert.ok(state.logs.some((l) => l.msg.includes('HomeKit asks for a hot water setpoint of 52')));
});

test('logReadings defaults to "none"', async () => {
  const { platform, state } = makePlatform({ ...base, dailyCallLimit: 1000 });
  await platform.poll();
  assert.strictEqual(platform.logReadings, 'none');
  assert.ok(!state.logs.some((l) => l.level === 'info' && l.msg.startsWith('Hot water=')));
});

test('logReadings: "changes" logs a reading only when it changes', async () => {
  const { platform, state } = makePlatform({ ...base, dailyCallLimit: 1000, logReadings: 'changes' });
  const readings = () => state.logs.filter((l) => l.level === 'info' && l.msg.startsWith('Hot water=')).length;
  await platform.poll();
  await platform.poll();
  assert.strictEqual(readings(), 1);
  state.heatPump.domesticHotWater.currentTemperatureInCelsius = 50;
  await platform.poll();
  assert.strictEqual(readings(), 2);
});

test('logReadings: "all" and "none"', async () => {
  const all = makePlatform({ ...base, dailyCallLimit: 1000, logReadings: 'all' });
  await all.platform.poll(); await all.platform.poll();
  assert.strictEqual(all.state.logs.filter((l) => l.level === 'info' && l.msg.startsWith('Hot water=')).length, 2);
  const none = makePlatform({ ...base, dailyCallLimit: 1000, logReadings: 'none' });
  await none.platform.poll();
  assert.strictEqual(none.state.logs.filter((l) => l.level === 'info' && l.msg.startsWith('Hot water=')).length, 0);
  assert.ok(none.state.logs.some((l) => l.level === 'debug' && l.msg.startsWith('Hot water=')));
});

test('commands are logged whatever logReadings says', async () => {
  const { platform, state, Characteristic } = makePlatform({ ...base, logReadings: 'none', hotWater: { boost: { enabled: true } } });
  await platform.services.dhwBoostSwitch.getCharacteristic(Characteristic.On).setHandler(true);
  assert.ok(state.logs.some((l) => l.level === 'info' && l.msg.includes('-> ON')));
});

test('enabling a switch is its permission; tile options are separate', () => {
  const { platform } = makePlatform({
    ...base, hotWater: { boost: { enabled: true }, heater: { enabled: true, setpointWritable: true } }, heating: { boost: { enabled: true } },
  });
  const keys = platform.enabled.map((s) => s.key);
  assert.ok(keys.includes('dhwBoostSwitch') && keys.includes('heatingBoostSwitch'));
  assert.ok(!keys.includes('dhwPowerSwitch'));
  assert.strictEqual(platform.perm.hotWaterSetpoint, true);
  assert.strictEqual(platform.perm.hotWaterTilePower, false);
  assert.strictEqual(platform.perm.heatingControl, false);
});

test('heater tile: setpoint and power button follow their own permission', () => {
  const { platform, Characteristic } = makePlatform({
    ...base, hotWater: { heater: { enabled: true, setpointWritable: true } },
  });
  const svc = platform.services.dhwHeater;
  assert.deepStrictEqual(svc.getCharacteristic(Characteristic.HeatingThresholdTemperature).props.perms, ['pr', 'pw', 'ev']);
  assert.deepStrictEqual(svc.getCharacteristic(Characteristic.Active).props.perms, ['pr', 'ev']);
  assert.strictEqual(svc.getCharacteristic(Characteristic.Active).setHandler, undefined);
});

test('setpoint write refused without its permission', async () => {
  const { platform, state } = makePlatform({ ...base, hotWater: { heater: { enabled: true }, boost: { enabled: true } } });
  await assert.rejects(platform.writeSetpoint(50), /setpointWritable/);
  assert.strictEqual(state.puts.length, 0);
});

test('old global write options are ignored and reported', () => {
  const { platform, state } = makePlatform({ ...base, allowWrites: true, writes: { hotWaterSetpoint: true, heatingControl: true, roomThermostats: true } });
  for (const k of Object.keys(platform.perm)) assert.strictEqual(platform.perm[k], false, k);
  assert.strictEqual(platform.allowWrites, false);
  assert.ok(state.logs.some((l) => l.level === 'warn' && l.msg.includes('no longer supported')));
});

test('hot water setpoint: 45 °C hard floor, even if a lower minSetpoint is configured', async () => {
  const { platform, state } = makePlatform({ ...base, hotWater: { heater: { enabled: true, setpointWritable: true, minSetpoint: 30 } } });
  assert.strictEqual(platform.setpointMin, 45);
  assert.ok(state.logs.some((l) => l.msg.includes('raised to 45')));
  await assert.rejects(platform.writeSetpoint(44), /outside the allowed range/);
  assert.strictEqual(state.puts.length, 0);
});

test('room humidity and open window: one accessory per room, values and summary without names', async () => {
  const { platform, state, Characteristic: C } = makePlatform({
    ...base, language: 'fr', dailyCallLimit: 1000,
    hotWater: { temperature: { enabled: false } }, rooms: { humidity: { enabled: true }, openWindow: { enabled: true } },
  });
  state.rooms[1].openWindow = { detectedTime: '2026-12-19T22:00:00Z' };
  await platform.start();
  const roomAccs = state.registered.filter((a) => a.context.roomId != null);
  assert.strictEqual(roomAccs.length, 2);
  assert.deepStrictEqual(roomAccs.map((a) => a.displayName).sort(), ['Bathroom', 'Bedroom 1']);
  const e1 = platform.roomServices.get(1); const e2 = platform.roomServices.get(2);
  assert.strictEqual(e1.humidity.value(C.CurrentRelativeHumidity), 62);
  assert.strictEqual(e1.humidity.value(C.ConfiguredName), 'Humidité');
  assert.strictEqual(e1.window.value(C.ContactSensorState), 0);
  assert.strictEqual(e2.window.value(C.ContactSensorState), 1);
  const line = state.logs.find((l) => l.msg.includes('Rooms=')).msg;
  assert.ok(line.includes('humidity 62-68 %') && line.includes('open windows 1'));
  assert.ok(!line.includes('Bedroom') && !line.includes('Bathroom'));
});

test('a room missing once is kept with a fault; restart keeps room accessories', async () => {
  const cfg = { ...base, dailyCallLimit: 1000, hotWater: { temperature: { enabled: false } }, rooms: { humidity: { enabled: true } } };
  const first = makePlatform(cfg);
  await first.platform.start();
  const accs = first.state.registered.filter((a) => a.context.roomId != null);
  assert.strictEqual(accs.length, 2);
  // Restart: cached room accessories must survive setupAccessories()
  const second = makePlatform(cfg, { storage: first.storage, token: null });
  const removed = [];
  second.platform.api.unregisterPlatformAccessories = (a, b, x) => removed.push(...x);
  for (const a of accs) second.platform.configureAccessory(a);
  second.platform.setupAccessories();
  assert.strictEqual(removed.length, 0);
  second.state.rooms = second.state.rooms.slice(0, 1);
  await second.platform.poll();
  assert.strictEqual(removed.length, 0);
  const missing = accs.find((a) => a.context.roomId !== second.state.rooms[0].id);
  assert.strictEqual(missing.services.find((s) => s.UUID === 'HumiditySensor').value('StatusFault'), 1);
});

// Drives syncRooms with a chosen clock, and records what is removed from HomeKit
function roomClock(cfg = {}, opts) {
  const ctx = makePlatform({ ...base, rooms: { humidity: { enabled: true } }, ...cfg }, opts);
  const removed = [];
  ctx.platform.api.unregisterPlatformAccessories = (a, b, x) => removed.push(...x);
  const start = Date.now();
  const sync = (hours, rooms) => {
    const realNow = Date.now;
    Date.now = () => start + hours * 3600000;
    try { ctx.platform.syncRooms(rooms); } finally { Date.now = realNow; }
  };
  return { ...ctx, removed, sync };
}

test('an empty answer never removes a room, even for days', () => {
  const { platform, state, removed, sync } = roomClock();
  sync(0, state.rooms);
  for (let h = 1; h < 100; h += 1) sync(h, h % 2 ? [] : [null, {}]);
  assert.strictEqual(removed.length, 0);
  assert.strictEqual(state.logs.filter((l) => l.msg.includes('no room at all')).length, 1);
  sync(100, state.rooms.slice(0, 1)); // the empty answers did not count
  assert.strictEqual(removed.length, 0);
  sync(101, state.rooms);
  for (const e of platform.roomServices.values()) assert.strictEqual(e.humidity.value('StatusFault'), 0);
});

test('a missing room is removed after 24 h and 3 reads in a row, not before', () => {
  const { state, removed, sync } = roomClock();
  const one = state.rooms.slice(0, 1);
  sync(0, state.rooms);
  sync(1, one); sync(2, one); sync(24, one);
  assert.strictEqual(removed.length, 0); // 23 h
  sync(24.5, state.rooms); // back: the delay starts again
  sync(25, one); sync(50, one);
  assert.strictEqual(removed.length, 0); // 25 h but 2 reads
  sync(51, one);
  assert.strictEqual(removed.length, 1);
});

test('the 24 h delay survives a restart, the 3 reads do not', () => {
  const first = roomClock();
  const one = first.state.rooms.slice(0, 1);
  first.sync(0, first.state.rooms);
  first.sync(1, one);
  const second = roomClock();
  for (const a of first.state.registered.filter((x) => x.context.roomId != null)) second.platform.configureAccessory(a);
  second.sync(26, one); second.sync(27, one);
  assert.strictEqual(second.removed.length, 0);
  second.sync(28, one);
  assert.strictEqual(second.removed.length, 1);
});

test('rooms of another home are removed at once when homeId changes', () => {
  const first = roomClock();
  first.sync(0, first.state.rooms);
  const second = roomClock({ homeId: '7654321' });
  for (const a of first.state.registered.filter((x) => x.context.roomId != null)) second.platform.configureAccessory(a);
  second.sync(0, second.state.rooms);
  assert.strictEqual(second.removed.length, 2);
  assert.strictEqual(second.platform.roomServices.size, 2);
});

test('a room removed then back in tado gets a working thermostat', () => {
  const { platform, state, removed, sync } = roomClock({ rooms: { thermostats: { hidden: false, writable: true } } });
  const one = state.rooms.slice(0, 1);
  const { id } = state.rooms[1];
  sync(0, state.rooms);
  sync(1, one); sync(26, one); sync(27, one);
  assert.strictEqual(removed.length, 1);
  sync(28, state.rooms);
  assert.strictEqual(typeof platform.roomServices.get(id).thermostat.getCharacteristic('TargetTemperature').setHandler, 'function');
});

test('hidden rooms: matched by name or id, the others are kept', () => {
  for (const entry of [' BEDROOM 1 ', '1', 1]) {
    const { platform, state, sync } = roomClock({ rooms: { humidity: { enabled: true }, hiddenRooms: ['', null, entry] } });
    sync(0, state.rooms);
    assert.deepStrictEqual([...platform.roomServices.keys()], [2]);
    assert.ok(!state.logs.some((l) => l.msg.includes('hiddenRooms')));
    assert.ok(platform.roomSummary(state.rooms).startsWith('Rooms=1 '));
  }
});

test('hiding every room removes the accessories at once, without the empty answer warning', () => {
  const first = roomClock();
  first.sync(0, first.state.rooms);
  const second = roomClock({ rooms: { humidity: { enabled: true }, hiddenRooms: ['1', '2'] } });
  for (const a of first.state.registered.filter((x) => x.context.roomId != null)) second.platform.configureAccessory(a);
  second.sync(0, second.state.rooms);
  assert.strictEqual(second.removed.length, 2);
  assert.strictEqual(second.platform.roomServices.size, 0);
  assert.strictEqual(second.platform.roomSummary(second.state.rooms), null);
  assert.ok(!second.state.logs.some((l) => l.msg.includes('no room at all')));
});

const ALL_ROOM_ITEMS = {
  temperature: { enabled: true }, humidity: { enabled: true }, openWindow: { enabled: true }, thermostats: { hidden: false, writable: true },
};
const shownItems = (platform, id) => Object.keys(platform.roomServices.get(id) || {}).sort();

test('several sensors of a room can be hidden, in one entry or several', () => {
  for (const hiddenRooms of [['Bedroom 1:humidity,openWindow'], [' bedroom 1 : OpenWindow , humidity '], ['1:humidity', 'Bedroom 1:openWindow']]) {
    const { platform, state, sync } = roomClock({ rooms: { ...ALL_ROOM_ITEMS, hiddenRooms } });
    sync(0, state.rooms);
    assert.deepStrictEqual(shownItems(platform, 1), ['temperature', 'thermostat']);
    assert.deepStrictEqual(shownItems(platform, 2), ['humidity', 'temperature', 'thermostat', 'window']);
    assert.ok(platform.roomSummary(state.rooms).includes('humidity 68-68 %'));
    assert.ok(!state.logs.some((l) => l.msg.includes('hiddenRooms')));
  }
});

test('hiding sensors keeps the accessory and removes only their services', () => {
  const first = roomClock({ rooms: ALL_ROOM_ITEMS });
  first.sync(0, first.state.rooms);
  const accs = first.state.registered.filter((x) => x.context.roomId != null);
  const second = roomClock({ rooms: { ...ALL_ROOM_ITEMS, hiddenRooms: ['1:thermostat,humidity'] } });
  for (const a of accs) second.platform.configureAccessory(a);
  second.sync(0, second.state.rooms);
  assert.strictEqual(second.removed.length, 0);
  const subtypes = accs.find((a) => a.context.roomId === 1).services.map((s) => s.subtype).filter(Boolean).sort();
  assert.deepStrictEqual(subtypes, ['openWindow', 'temperature']);
  assert.strictEqual(second.platform.roomServices.get(1).temperature.primary, true);
});

test('a room with every enabled sensor hidden is removed', () => {
  const first = roomClock();
  first.sync(0, first.state.rooms);
  const second = roomClock({ rooms: { humidity: { enabled: true }, hiddenRooms: ['1:humidity'] } });
  for (const a of first.state.registered.filter((x) => x.context.roomId != null)) second.platform.configureAccessory(a);
  second.sync(0, second.state.rooms);
  assert.strictEqual(second.removed.length, 1);
  assert.deepStrictEqual([...second.platform.roomServices.keys()], [2]);
});

test('hidden sensors: unknown name reported and ignored, room name with a colon accepted', () => {
  const bad = roomClock({ rooms: { ...ALL_ROOM_ITEMS, hiddenRooms: ['Bedroom 1:humidity,humidty'] } });
  bad.sync(0, bad.state.rooms); bad.sync(1, bad.state.rooms);
  assert.strictEqual(shownItems(bad.platform, 1).length, 4);
  const warnings = bad.state.logs.filter((l) => l.msg.includes('hiddenRooms'));
  assert.strictEqual(warnings.length, 1);
  assert.ok(warnings[0].msg.includes('does not recognise the sensor "humidty"') && !warnings[0].msg.includes('Bedroom'));

  const colon = roomClock({ rooms: { ...ALL_ROOM_ITEMS, hiddenRooms: ['Floor 1: Office', 'Floor 1: Attic:humidity'] } });
  const [a, b] = colon.state.rooms;
  colon.sync(0, [{ ...a, name: 'Floor 1: Office' }, { ...b, name: 'Floor 1: Attic' }]);
  assert.strictEqual(colon.platform.roomServices.has(1), false);
  assert.deepStrictEqual(shownItems(colon.platform, 2), ['temperature', 'thermostat', 'window']);
});

test('a hidden room still counts in the average temperature', async () => {
  const run = async (hiddenRooms) => {
    const { platform } = makePlatform({
      ...base, heating: { heater: { enabled: true, temperatureSource: 'average' } }, rooms: { humidity: { enabled: true }, hiddenRooms },
    });
    await platform.start();
    return platform.services.heatingHeater.value('CurrentTemperature');
  };
  const all = await run([]);
  assert.strictEqual(typeof all, 'number');
  assert.strictEqual(await run(['1']), all);
});

test('a hidden room entry that matches nothing is reported once, with what was typed', () => {
  const { state, sync } = roomClock({ rooms: { humidity: { enabled: true }, hiddenRooms: ['1', 'Alice'] } });
  sync(0, []);
  assert.ok(!state.logs.some((l) => l.msg.includes('hiddenRooms')));
  sync(1, state.rooms); sync(2, state.rooms);
  const warnings = state.logs.filter((l) => l.msg.includes('hiddenRooms'));
  assert.strictEqual(warnings.length, 1);
  assert.ok(warnings[0].msg.includes('does not recognise the room "Alice"') && warnings[0].msg.includes('entry 2'));
  assert.ok(!state.logs.some((l) => l.msg.includes('Bedroom'))); // names read from tado stay out of the log
});

test('hidden rooms: messages in French, one line, room and sensor told apart', () => {
  const { state, sync } = roomClock({
    language: 'fr', rooms: { ...ALL_ROOM_ITEMS, hiddenRooms: ['Salonn:humidity', '1:Humidty,temperature,Foo', 'A\nB', '2:'] },
  });
  sync(0, state.rooms);
  const w = state.logs.filter((l) => l.msg.includes('hiddenRooms')).map((l) => l.msg);
  assert.strictEqual(w.length, 4);
  assert.ok(w[0].startsWith('Tado ne reconnaît pas la pièce "Salonn" '));
  assert.ok(w[1].startsWith('Tado ne reconnaît pas le capteur "Humidty", "Foo" '));
  assert.ok(w[2].startsWith('Tado ne reconnaît pas la pièce "A B" '));
  assert.ok(w[3].startsWith('Tado ne reconnaît pas le capteur "" '));
});

test('hidden rooms chosen in the settings screen: whole room or one sensor, by number or name', () => {
  const hiddenRooms = [{ room: '1', sensor: 'all' }, { room: ' BATHROOM ', sensor: 'openWindow' }, { room: '2', sensor: 'humidity' }, {}, { sensor: 'all' }];
  const { platform, state, sync } = roomClock({ rooms: { ...ALL_ROOM_ITEMS, hiddenRooms } });
  sync(0, state.rooms);
  assert.strictEqual(platform.roomServices.has(1), false);
  assert.deepStrictEqual(shownItems(platform, 2), ['temperature', 'thermostat']);
  assert.ok(!state.logs.some((l) => l.msg.includes('hiddenRooms')));
});

test('hidden rooms chosen in the settings screen: no or unknown sensor hides nothing and is reported', () => {
  const hiddenRooms = [{ room: '1' }, { room: '1', sensor: 'humidty' }, { room: 'Alice', sensor: 'all' }, { room: 'Bob', sensor: 'humidity' }];
  const { platform, state, sync } = roomClock({ rooms: { ...ALL_ROOM_ITEMS, hiddenRooms } });
  sync(0, state.rooms);
  assert.strictEqual(shownItems(platform, 1).length, 4);
  const w = state.logs.filter((l) => l.msg.includes('hiddenRooms')).map((l) => l.msg);
  assert.strictEqual(w.length, 4);
  assert.ok(w[0].includes('the sensor ""') && w[0].includes('Possible sensors: all, '));
  assert.ok(w[1].includes('the sensor "humidty"'));
  assert.ok(w[2].includes('the room "Alice"') && w[3].includes('the room "Bob"'));
});

const screenRooms = (screen) => screen.schema.properties.rooms.properties.hiddenRooms.items.properties.room.oneOf
  .map((o) => [o.enum[0], o.title]);

test('settings screen: lists the rooms of tado, written once, private, previous versions removed', async () => {
  const { platform, state, storage } = roomClock({ rooms: { humidity: { enabled: true }, hiddenRooms: [{ room: '1', sensor: 'all' }] } });
  const file = path.join(storage, SCREEN_FILE);
  const old = path.join(storage, '.homebridge-tado-x-v0.0.1.schema.json');
  const other = path.join(storage, '.homebridge-other-v0.0.1.schema.json');
  fs.writeFileSync(old, '{}'); fs.writeFileSync(other, '{}');
  await platform.poll();
  const screen = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(screenRooms(screen), [['1', 'Bedroom 1'], ['2', 'Bathroom']]); // hidden rooms included
  assert.deepStrictEqual(screen.layout, schema.layout);
  assert.strictEqual(schema.schema.properties.rooms.properties.hiddenRooms.items.properties.room.oneOf, undefined);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepStrictEqual([fs.existsSync(old), fs.existsSync(other)], [false, true]);

  fs.unlinkSync(file);
  await platform.poll();
  assert.strictEqual(fs.existsSync(file), false); // same rooms: not written again
  platform.updateSettingsScreen([]);
  assert.strictEqual(fs.existsSync(file), false); // empty answer from tado: ignored
  state.rooms[1].name = 'Laundry';
  await platform.poll();
  assert.deepStrictEqual(screenRooms(JSON.parse(fs.readFileSync(file, 'utf8')))[1], ['2', 'Laundry']);
  assert.ok(!state.logs.some((l) => l.msg.includes('Laundry')));
});

test('settings screen: entries already in config.json stay in the list, room names are made safe', () => {
  const hiddenRooms = [{ room: 'bathroom', sensor: 'all' }, { room: 'Office', sensor: 'all' }, { room: '9', sensor: 'all' }, 'Text', null, {}];
  const { platform, storage } = roomClock({ rooms: { humidity: { enabled: true }, hiddenRooms } });
  platform.updateSettingsScreen([{ id: 1, name: 'Floor 1: {{x}} <b>' }, { id: 2, name: 'Bathroom' }, { id: 3, name: 'Kids' }, { id: 4, name: 'Kids' }, { id: 5 }]);
  assert.deepStrictEqual(screenRooms(JSON.parse(fs.readFileSync(path.join(storage, SCREEN_FILE), 'utf8'))), [
    ['1', 'Floor 1 - x b'], ['2', 'Bathroom'], ['3', 'Kids (3)'], ['4', 'Kids (4)'], ['5', 'Room 5'],
    ['bathroom', 'bathroom'], ['Office', 'Office (not found in tado)'], ['9', '9 (not found in tado)'],
  ]);
});

test('settings screen: a file that cannot be written does not stop the readings', async () => {
  const { platform, state, storage } = roomClock();
  fs.mkdirSync(path.join(storage, SCREEN_FILE)); // the rename over a folder fails
  await platform.poll(); await platform.poll();
  assert.strictEqual(platform.roomServices.size, 2);
  assert.strictEqual(state.logs.filter((l) => l.level === 'error').length, 1);
});

test('an unusable answer for the rooms is a failed read', async () => {
  const { platform, state, removed } = roomClock({}, { routes: (m, url) => (url.includes('/rooms') ? { status: 200, body: { error: 'x' } } : undefined) });
  platform.syncRooms(state.rooms);
  await platform.poll();
  assert.strictEqual(removed.length, 0);
  assert.ok(state.logs.some((l) => l.level === 'error' && l.msg.includes('unexpected answer')));
});

test('room accessories are removed when room options are turned off', () => {
  const first = makePlatform({ ...base, rooms: { humidity: { enabled: true } } });
  first.platform.syncRooms(first.state.rooms);
  const roomAccs = first.state.registered.filter((a) => a.context.roomId != null);
  const second = makePlatform({ ...base }, { storage: first.storage, token: null });
  const removed = [];
  second.platform.api.unregisterPlatformAccessories = (a, b, x) => removed.push(...x);
  for (const a of roomAccs) second.platform.configureAccessory(a);
  second.platform.setupAccessories();
  assert.strictEqual(removed.length, 2);
});

test('discover mode also dumps rooms and devices, redacted', async () => {
  const { launch, state } = makePlatform({ ...base, discover: true });
  await launch();
  await tick(50);
  const dumps = state.logs.filter((l) => l.msg.includes('identifiers redacted'));
  assert.strictEqual(dumps.length, 3);
  assert.ok(dumps.every((d) => !d.msg.includes('Bedroom') && !d.msg.includes('VA0000000001')));
});

test('low battery: shown on the room sensors, devices read at most hourly', async () => {
  const { platform, state, Characteristic: C } = makePlatform({
    ...base, dailyCallLimit: 1000, hotWater: { temperature: { enabled: false } },
    rooms: { humidity: { enabled: true }, openWindow: { enabled: true }, lowBattery: { enabled: true } },
  });
  await platform.start();
  assert.strictEqual(platform.roomServices.get(1).humidity.value(C.StatusLowBattery), 0);
  assert.strictEqual(platform.roomServices.get(2).humidity.value(C.StatusLowBattery), 1);
  assert.strictEqual(platform.roomServices.get(2).window.value(C.StatusLowBattery), 1);
  assert.ok(state.logs.some((l) => l.msg.includes('low batteries 1')));
  await platform.poll();
  await platform.poll();
  assert.strictEqual(state.calls.filter((c) => c.url.includes('/roomsAndDevices')).length, 1);
});

test('low battery alone is refused (nothing to show it on)', () => {
  const { platform, state } = makePlatform({ ...base, rooms: { lowBattery: { enabled: true } } });
  assert.strictEqual(platform.roomBattery, false);
  assert.ok(state.logs.some((l) => l.msg.includes('rooms.lowBattery')));
});

test('room thermostats are hidden by default', async () => {
  const { platform, state } = makePlatform({ ...base, dailyCallLimit: 1000, hotWater: { temperature: { enabled: false } }, rooms: { humidity: { enabled: true } } });
  await platform.start();
  assert.ok(!state.registered.some((a) => a.services.some((s) => s.UUID === 'Thermostat')));
});

test('room thermostat tile: values, read-only without permission', async () => {
  const { platform, Characteristic: C } = makePlatform({
    ...base, dailyCallLimit: 1000, hotWater: { temperature: { enabled: false } }, rooms: { thermostats: { hidden: false } },
  });
  await platform.start();
  const t = platform.roomServices.get(1).thermostat;
  assert.strictEqual(t.value(C.CurrentTemperature), 18.7);
  assert.strictEqual(t.value(C.TargetTemperature), 18.5);
  assert.strictEqual(t.value(C.CurrentRelativeHumidity), 62);
  assert.strictEqual(t.value(C.TargetHeatingCoolingState), 1);
  assert.strictEqual(t.primary, true);
  assert.deepStrictEqual(t.getCharacteristic(C.TargetTemperature).props.perms, ['pr', 'ev']);
  assert.strictEqual(t.getCharacteristic(C.TargetTemperature).setHandler, undefined);
});

test('room thermostat: temperature change sends one manual control until the next block', async () => {
  const realTimeout = global.setTimeout;
  global.setTimeout = (fn, ms) => realTimeout(fn, ms > 100 ? 5 : ms);
  try {
    const { platform, state, Characteristic: C } = makePlatform({
      ...base, dailyCallLimit: 1000,
      hotWater: { temperature: { enabled: false } }, rooms: { thermostats: { hidden: false, writable: true } },
    });
    await platform.start();
    const target = platform.roomServices.get(2).thermostat.getCharacteristic(C.TargetTemperature);
    target.setHandler(20); target.setHandler(20.6); target.setHandler(21);
    await tick(60);
    assert.strictEqual(state.roomCommands.length, 1);
    assert.deepStrictEqual(state.roomCommands[0], {
      method: 'POST', roomId: 2,
      body: { setting: { power: 'ON', temperature: { value: 21 } }, termination: { type: 'NEXT_TIME_BLOCK' } },
    });
  } finally {
    global.setTimeout = realTimeout;
  }
});

test('room thermostat: AUTO resumes the schedule, OFF sends frost protection with a timer', async () => {
  const { platform, state, Characteristic: C } = makePlatform({
    ...base, dailyCallLimit: 1000,
    hotWater: { temperature: { enabled: false } }, rooms: { thermostats: { hidden: false, writable: true, termination: 'TIMER', timerMinutes: 90 } },
  });
  await platform.start();
  const mode = platform.roomServices.get(1).thermostat.getCharacteristic(C.TargetHeatingCoolingState);
  await mode.setHandler(3);
  await mode.setHandler(0);
  assert.deepStrictEqual(state.roomCommands.map((c) => c.method), ['DELETE', 'POST']);
  assert.deepStrictEqual(state.roomCommands[1].body, { setting: { power: 'OFF' }, termination: { type: 'TIMER', durationInSeconds: 5400 } });
});

// Room 1 of a writable thermostat tile, with short timers. off: the room is off, as tado reports it.
async function withRoomTile({ off = false, configure, ...options }, fn) {
  const realTimeout = global.setTimeout;
  global.setTimeout = (f, ms) => realTimeout(f, ms > 100 ? 5 : ms);
  try {
    const p = makePlatform({
      ...base, dailyCallLimit: 1000,
      hotWater: { temperature: { enabled: false } }, rooms: { thermostats: { hidden: false, writable: true } },
    }, options);
    if (configure) configure(p);
    if (off) p.state.rooms[0].setting = { power: 'OFF', temperature: null };
    await p.platform.start();
    const tile = p.platform.roomServices.get(1).thermostat;
    await fn({
      ...p, tile,
      mode: (v) => tile.getCharacteristic(p.Characteristic.TargetHeatingCoolingState).setHandler(v),
      temperature: (v) => tile.getCharacteristic(p.Characteristic.TargetTemperature).setHandler(v),
      sent: () => p.state.roomCommands.map((c) => (c.method === 'DELETE' ? 'AUTO' : c.body.setting.temperature?.value ?? c.body.setting.power)),
    });
  } finally {
    global.setTimeout = realTimeout;
  }
}

test('room thermostat: HEAT turns a room that is off back on at its last setpoint', async () => {
  await withRoomTile({}, async ({ mode, sent, tile, state }) => {
    await mode(0);
    await mode(1);
    await tick(60);
    assert.deepStrictEqual(sent(), ['OFF', 18.5]);
    assert.deepStrictEqual(state.roomCommands[1].body.termination, { type: 'NEXT_TIME_BLOCK' });
    assert.strictEqual(tile.value('TargetTemperature'), 18.5);
  });
});

test('room thermostat: HEAT finds the last setpoint after a restart', async () => {
  let accessories;
  await withRoomTile({}, async ({ state }) => { accessories = state.registered; });
  const configure = ({ platform }) => accessories.forEach((a) => platform.configureAccessory(a));
  await withRoomTile({ off: true, configure }, async ({ mode, sent }) => {
    await mode(1);
    await tick(60);
    assert.deepStrictEqual(sent(), [18.5]);
  });
});

test('room thermostat: HEAT uses 20 °C when the setpoint was never seen', async () => {
  await withRoomTile({ off: true }, async ({ mode, sent, tile }) => {
    await mode(1);
    await tick(60);
    assert.deepStrictEqual(sent(), [20]);
    assert.strictEqual(tile.value('TargetTemperature'), 20);
  });
});

test('room thermostat: HEAT sends nothing when the room is already on', async () => {
  await withRoomTile({}, async ({ mode, sent }) => {
    await mode(1);
    await tick(60);
    assert.deepStrictEqual(sent(), []);
  });
});

test('room thermostat: HEAT reads the room again, it may have changed in the tado app', async () => {
  await withRoomTile({}, async ({ mode, sent, state }) => {
    state.rooms[0].setting = { power: 'OFF', temperature: null };
    await mode(1);
    await tick(60);
    assert.deepStrictEqual(sent(), [18.5]);
  });
  await withRoomTile({ off: true }, async ({ mode, sent, state, tile }) => {
    state.rooms[0].setting = { power: 'ON', temperature: { value: 22 } };
    await mode(1);
    await tick(60);
    assert.deepStrictEqual(sent(), []);
    assert.strictEqual(tile.value('TargetTemperature'), 22);
  });
});

test('room thermostat: HEAT uses the last known state when the room cannot be read', async () => {
  let fail = false;
  const routes = (m, url) => (fail && m === 'GET' && url.includes('/rooms') ? { status: 500 } : undefined);
  await withRoomTile({ routes }, async ({ mode, sent, state }) => {
    await mode(0);
    fail = true;
    await mode(1);
    await tick(60);
    assert.deepStrictEqual(sent(), ['OFF', 18.5]);
    assert.ok(state.logs.some((l) => l.level === 'warn' && l.msg.includes('last known')));
  });
});

test('room thermostat: HEAT and a temperature together send only the temperature', async () => {
  for (const heatFirst of [true, false]) {
    await withRoomTile({ off: true }, async ({ mode, temperature, sent }) => {
      if (heatFirst) mode(1);
      temperature(21);
      if (!heatFirst) mode(1);
      await tick(60);
      assert.deepStrictEqual(sent(), [21]);
    });
  }
});

test('room thermostat: OFF and AUTO cancel a change that is still waiting', async () => {
  for (const [value, expected] of [[0, 'OFF'], [3, 'AUTO']]) {
    await withRoomTile({}, async ({ mode, temperature, sent }) => {
      temperature(21);
      await mode(value);
      await tick(60);
      assert.deepStrictEqual(sent(), [expected]);
    });
  }
});

test('room thermostat: OFF during the read made by HEAT wins', async () => {
  await withRoomTile({ off: true }, async ({ platform, mode, sent }) => {
    const apiGet = platform.apiGet.bind(platform);
    let release;
    platform.apiGet = async (ep) => { const d = await apiGet(ep); await new Promise((r) => { release = r; }); return d; };
    await mode(1);
    while (!release) await tick(1);
    platform.apiGet = apiGet;
    await mode(0);
    release();
    await tick(60);
    assert.deepStrictEqual(sent(), ['OFF']);
  });
});

test('room thermostat: HEAT is refused without the permission', async () => {
  const { platform, state } = makePlatform({ ...base, rooms: { thermostats: { hidden: false } } });
  await assert.rejects(platform.setRoomMode(1, 1), /HAP status/);
  assert.strictEqual(platform.roomTimers.size, 0);
  assert.strictEqual(state.roomCommands.length, 0);
});

test('heating tile: reference room, average fallback, setpoint fallback', async () => {
  const mk = (heater) => makePlatform({ ...base, dailyCallLimit: 1000, hotWater: { temperature: { enabled: false } }, heating: { heater } });
  const ref = mk({ enabled: true, referenceRoom: 'bathroom' });
  await ref.platform.start();
  const C = ref.Characteristic;
  const tile = ref.platform.services.heatingHeater;
  assert.strictEqual(tile.value(C.CurrentTemperature), 18.8);
  assert.strictEqual(tile.value(C.HeatingThresholdTemperature), 18.5);
  assert.strictEqual(tile.value(C.CurrentHeaterCoolerState), 1); // idle (activity 0 %)

  const avg = mk({ enabled: true, referenceRoom: 'Kitchen' });
  await avg.platform.start();
  assert.strictEqual(avg.platform.services.heatingHeater.value(C.CurrentTemperature), 18.8); // (18.7 + 18.8) / 2
  assert.ok(avg.state.logs.some((l) => l.msg.includes('Reference room')));

  const none = mk({ enabled: true });
  none.state.rooms = [];
  await none.platform.start();
  assert.strictEqual(none.platform.services.heatingHeater.value(C.CurrentTemperature), 18.5);
  assert.ok(none.state.logs.some((l) => l.msg.includes('shows the setpoint')));
});

test('heating tile hosts the other heating items and is read-only without permission', () => {
  const { platform, state, Characteristic: C } = makePlatform({
    ...base, hotWater: { temperature: { enabled: false } },
    heating: { heater: { enabled: true }, active: { enabled: true }, setpoint: { enabled: true } },
  });
  assert.strictEqual(state.registered.length, 1);
  const subs = state.registered[0].services.filter((s) => s.subtype).map((s) => s.subtype).sort();
  assert.deepStrictEqual(subs, ['heatingActive', 'heatingSetpoint']);
  assert.deepStrictEqual(platform.services.heatingHeater.getCharacteristic(C.HeatingThresholdTemperature).props.perms, ['pr', 'ev']);
});

test('heating tile: setpoint sends the tado app payload; ON resumes schedule; OFF until next block', async () => {
  const realTimeout = global.setTimeout;
  global.setTimeout = (fn, ms) => realTimeout(fn, ms > 100 ? 5 : ms);
  try {
    const { platform, state, Characteristic: C } = makePlatform({
      ...base, dailyCallLimit: 1000,
      hotWater: { temperature: { enabled: false } }, heating: { heater: { enabled: true, writable: true } },
    });
    await platform.start();
    const svc = platform.services.heatingHeater;
    svc.getCharacteristic(C.HeatingThresholdTemperature).setHandler(20.3);
    svc.getCharacteristic(C.HeatingThresholdTemperature).setHandler(20.6);
    await tick(60);
    assert.deepStrictEqual(state.heatingCommands[0], {
      method: 'POST',
      body: { setting: { power: 'ON', temperature: { value: 20.5, valueRaw: 20.5, precision: 0.5 } }, termination: { type: 'NEXT_TIME_BLOCK' } },
    });
    await svc.getCharacteristic(C.Active).setHandler(0);
    await svc.getCharacteristic(C.Active).setHandler(1);
    assert.deepStrictEqual(state.heatingCommands.slice(1).map((c) => [c.method, c.body && c.body.setting.power]),
      [['POST', 'OFF'], ['DELETE', undefined]]);
  } finally {
    global.setTimeout = realTimeout;
  }
});

test('heating tile: temperatureSource average / room / setpoint', async () => {
  const mk = (heater) => makePlatform({ ...base, dailyCallLimit: 1000, hotWater: { temperature: { enabled: false } }, heating: { heater: { enabled: true, ...heater } } });
  const cur = async (p) => { await p.platform.start(); return p.platform.services.heatingHeater.value(p.Characteristic.CurrentTemperature); };
  assert.strictEqual(await cur(mk({})), 18.8);                                                 // default: average
  assert.strictEqual(await cur(mk({ temperatureSource: 'room', referenceRoom: 'Bedroom 1' })), 18.7);
  assert.strictEqual(await cur(mk({ temperatureSource: 'setpoint', referenceRoom: 'Bedroom 1' })), 18.5);
  assert.strictEqual(await cur(mk({ temperatureSource: 'average', referenceRoom: 'Bedroom 1' })), 18.8);
  const noRef = mk({ temperatureSource: 'room' });
  assert.strictEqual(await cur(noRef), 18.8);
  assert.ok(noRef.state.logs.some((l) => l.msg.includes('no reference room is set')));
});

// ---------- M2: Homebridge UI address ----------
// ---------- F3: permissions checked on every write path ----------
test('write paths refuse without permission, even when called directly', async () => {
  const { platform, state } = makePlatform({ ...base, dailyCallLimit: 1000 });
  assert.throws(() => platform.queueRoomTemperature(1, 20), /HAP status/);
  assert.throws(() => platform.queueHeatingSetpoint(20), /HAP status/);
  assert.throws(() => platform.queueSetpoint(50), /HAP status/);
  await assert.rejects(platform.setHeatingPower(false), /HAP status/);
  await assert.rejects(platform.setSwitch({ ...SENSORS.dhwBoostSwitch, name: 'x' }, null, true), /HAP status/);
  await assert.rejects(platform.apiRequest('POST', '/homes/{homeId}/quickActions/resumeSchedule'), /write refused/);
  await assert.rejects(platform.apiRequest('DELETE', '/homes/{homeId}/anything'), /write refused/);
  assert.ok(!state.calls.some((c) => c.method !== 'GET' && c.url.includes('hops.tado.com')));
});

test('write allowlist: a permission only opens its own endpoints', async () => {
  const { platform, state } = makePlatform({ ...base, dailyCallLimit: 1000, hotWater: { boost: { enabled: true } } });
  await platform.apiRequest('POST', '/homes/{homeId}/heatPump/domesticHotWater/boost');
  await assert.rejects(platform.apiRequest('PUT', '/homes/{homeId}/heatPump/domesticHotWater/schedule', {}), /write refused/);
  await assert.rejects(platform.apiRequest('POST', '/homes/{homeId}/quickActions/boost'), /write refused/);
  assert.strictEqual(state.calls.filter((c) => c.method !== 'GET' && c.url.includes('hops.tado.com')).length, 1);
});

// ---------- F2: no background login links ----------
const rejectRefresh = (state) => {
  const realFetch = global.fetch;
  global.fetch = async (url, opt = {}) => {
    if (String(url).endsWith('/oauth2/token') && String(opt.body).includes('refresh_token')) {
      state.calls.push({ method: 'POST', url });
      return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant', error_description: 'revoked' }) };
    }
    if (String(url).endsWith('/oauth2/device_authorize')) {
      state.calls.push({ method: 'POST', url });
      return { ok: false, status: 503, json: async () => ({}) };
    }
    return realFetch(url, opt);
  };
  return () => { global.fetch = realFetch; };
};

test('authorisation lost while running: no new link, token file removed, restart asked', async () => {
  const { platform, state, storage } = makePlatform(base);
  await platform.ensureToken();
  platform.accessToken = null;
  const restore = rejectRefresh(state);
  try {
    await assert.rejects(platform.ensureToken(), /restart Homebridge/);
    await assert.rejects(platform.ensureToken(), /restart Homebridge/);
  } finally { restore(); }
  assert.ok(!state.calls.some((c) => c.url.endsWith('/device_authorize')));
  assert.ok(!fs.existsSync(path.join(storage, 'tado-x-token.json')));
  assert.ok(state.logs.some((l) => l.level === 'error' && l.msg.includes('Restart Homebridge')));
});

test('at start, at most 3 login links, then the plugin waits for a restart', async () => {
  const { platform, state } = makePlatform(base, { token: null });
  const restore = rejectRefresh(state);
  try {
    for (let i = 0; i < 5; i += 1) {
      platform.loginBlockedUntil = 0;
      await assert.rejects(platform.ensureToken());
    }
  } finally { restore(); }
  assert.strictEqual(state.calls.filter((c) => c.url.endsWith('/device_authorize')).length, 3);
  assert.ok(state.logs.some((l) => l.msg.includes('after 3 links')));
});

// ---------- F6: quota survives restarts, restart loop slows down ----------
test('the call counter survives a restart and resets at tado\'s refill time', async () => {
  const first = makePlatform({ ...base, dailyCallLimit: 1000 }, {
    routes: (m, url) => (url.includes('/heatPump') ? { status: 200, body: fixture('heatPump.json'), headers: { ratelimit: '"perday";r=80;t=3600' } } : undefined),
  });
  await first.platform.poll();
  await first.platform.poll();
  const used = first.platform.callsToday;
  assert.ok(used >= 2);
  const second = makePlatform({ ...base, dailyCallLimit: 1000 }, { storage: first.storage, token: null });
  assert.strictEqual(second.platform.callsToday, used);
  assert.ok(second.platform.quotaResetAt > Date.now());
  second.platform.quotaResetAt = Date.now() - 1;
  second.platform.checkQuota('GET');
  assert.strictEqual(second.platform.callsToday, 0);
});

test('restart loop: the first read is delayed and the delay grows', async () => {
  const realTimeout = global.setTimeout;
  const delays = [];
  global.setTimeout = (fn, ms) => { if (ms >= 60000) { delays.push(ms); return 0; } return realTimeout(fn, ms); };
  try {
    const cfg = { ...base, dailyCallLimit: 1000 };
    let storage;
    for (let i = 0; i < 5; i += 1) {
      const p = makePlatform(cfg, storage ? { storage, token: null } : {});
      storage = p.storage;
      await p.platform.start();
      if (i === 4) assert.ok(p.state.logs.some((l) => l.msg.includes('first tado read delayed')));
    }
  } finally { global.setTimeout = realTimeout; }
  assert.deepStrictEqual(delays, [60000, 120000]);
});

// ---------- Home ID detection ----------
test('empty homeId: homes of the account listed in the log, nothing else read or logged', async () => {
  const { launch, state } = makePlatform({ platform: 'TadoX' }, {
    routes: (m, url) => (url.startsWith('https://my.tado.com/api/v2/me')
      ? { status: 200, body: { email: 'someone@example.com', name: 'Someone', homes: [{ id: 111, name: 'Maison' }, { id: 222, name: 'Chalet' }] } }
      : undefined),
  });
  await launch();
  await tick(60);
  const text = state.logs.map((l) => l.msg).join('\n');
  assert.ok(text.includes('homeId 111  Maison') && text.includes('homeId 222  Chalet'));
  assert.ok(!text.includes('someone@example.com') && !text.includes('Someone'));
  assert.ok(!state.calls.some((c) => c.url.includes('hops.tado.com')));
  assert.strictEqual(state.registered.length, 0);
});

test('empty homeId: if tado refuses the lookup, the manual method is shown', async () => {
  const { launch, state } = makePlatform({ platform: 'TadoX', homeId: '' }, {
    routes: (m, url) => (url.startsWith('https://my.tado.com') ? { status: 403, body: {} } : undefined),
  });
  await launch();
  await tick(60);
  assert.ok(state.logs.some((l) => l.msg.includes('Could not list your tado homes (HTTP 403)')));
  assert.ok(state.logs.some((l) => l.msg.includes('developer tools')));
});

// ---------- N1: only invalid_grant deletes the token ----------
const oauthAnswer = (state, error) => {
  const realFetch = global.fetch;
  global.fetch = async (url, opt = {}) => {
    if (String(url).endsWith('/oauth2/token') && String(opt.body).includes('refresh_token')) {
      state.calls.push({ method: 'POST', url });
      return { ok: false, status: error === 'invalid_grant' ? 400 : 503, json: async () => ({ error }) };
    }
    if (String(url).endsWith('/oauth2/device_authorize')) { state.calls.push({ method: 'POST', url }); return { ok: false, status: 503, json: async () => ({}) }; }
    return realFetch(url, opt);
  };
  return () => { global.fetch = realFetch; };
};

for (const error of ['server_error', 'temporarily_unavailable', 'invalid_client', 'unauthorized_client', 'invalid_request']) {
  test(`OAuth "${error}" keeps the refresh token and shows no login link`, async () => {
    const { platform, state, storage } = makePlatform(base);
    const restore = oauthAnswer(state, error);
    try { await assert.rejects(platform.ensureToken(), /token refresh failed/); } finally { restore(); }
    assert.strictEqual(platform.refreshToken, 'refresh-1');
    assert.ok(fs.existsSync(path.join(storage, 'tado-x-token.json')));
    assert.ok(!state.calls.some((c) => c.url.endsWith('/device_authorize')));
    if (error.endsWith('_client')) assert.ok(state.logs.some((l) => l.level === 'error' && l.msg.includes('OAuth client')));
  });
}

test('OAuth "invalid_grant" deletes the refresh token', async () => {
  const { platform, state, storage } = makePlatform(base);
  const restore = oauthAnswer(state, 'invalid_grant');
  try { await assert.rejects(platform.ensureToken()); } finally { restore(); }
  assert.strictEqual(platform.refreshToken, null);
  assert.ok(!fs.existsSync(path.join(storage, 'tado-x-token.json')));
});

// ---------- N2: admin Homebridge UI accounts are refused ----------
// ---------- N5: quota dates capped at 24 h ----------
test('quota pause and reset dates are capped at 24 h (header and file)', async () => {
  const day = 24 * 3600 * 1000;
  const first = makePlatform({ ...base, dailyCallLimit: 1000 }, {
    routes: (m, url) => (url.includes('/heatPump') ? { status: 200, body: fixture('heatPump.json'), headers: { ratelimit: '"perday";r=2;t=99999999' } } : undefined),
  });
  await first.platform.poll();
  assert.ok(first.platform.quotaPausedUntil <= Date.now() + day + 1000);
  assert.ok(first.platform.quotaResetAt <= Date.now() + day + 1000);
  fs.writeFileSync(path.join(first.storage, 'tado-x-quota.json'), JSON.stringify({ day: new Date().toDateString(), count: 3, resetAt: Date.now() + 365 * day, pausedUntil: Date.now() + 365 * day }));
  const second = makePlatform({ ...base, dailyCallLimit: 1000 }, { storage: first.storage, token: null });
  assert.ok(second.platform.quotaPausedUntil <= Date.now() + day + 1000);
  assert.ok(second.platform.quotaResetAt <= Date.now() + day + 1000);
});

// ---------- N3: key managed by the plugin, or given by an environment variable ----------
// ---------- N4: TLS verification disabled for the process ----------
test('NODE_TLS_REJECT_UNAUTHORIZED=0: the plugin refuses to start', async () => {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  try {
    const { state, launch } = makePlatform({ ...base, dailyCallLimit: 1000 });
    await launch();
    assert.ok(state.logs.some((l) => l.level === 'error' && l.msg.includes('NODE_TLS_REJECT_UNAUTHORIZED=0')));
    assert.ok(!state.calls.some((c) => c.url.includes('tado.com')));
  } finally {
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  }
});

// ---------- N6: one home, ID only ----------
test('empty homeId with a single home: used automatically, homeId optional, name not logged', async () => {
  const { launch, state } = makePlatform({ ...base, homeId: undefined, dailyCallLimit: 1000 }, {
    routes: (m, url) => (url.startsWith('https://my.tado.com/api/v2/me') ? { status: 200, body: { homes: [{ id: 333, name: 'Maison Dupont' }] } } : undefined),
  });
  await launch();
  await tick(80);
  const text = state.logs.map((l) => l.msg).join('\n');
  assert.ok(text.includes('Using your tado home (homeId 333)') && text.includes('optional'));
  assert.ok(!text.includes('Dupont'));
  assert.ok(state.calls.some((c) => c.url.includes('hops.tado.com/homes/333/heatPump')));
  assert.strictEqual(state.registered.length, 1);
  assert.strictEqual(state.registered[0].UUID, 'tado-x-333-dhwTemperature');
});

// ---------- tado X homes without a Heat Pump Optimizer X ----------
test('rooms-only config: /heatPump is never called', async () => {
  const { platform, state } = makePlatform({ ...base, dailyCallLimit: 1000, hotWater: { temperature: { enabled: false } }, rooms: { humidity: { enabled: true } } });
  await platform.start();
  assert.ok(!state.calls.some((c) => c.url.includes('/heatPump')));
  assert.strictEqual(platform.roomServices.size, 2);
});

test('no Heat Pump Optimizer X: stopped after 3 "not found" in a row, room items keep working', async () => {
  const { platform, state, Characteristic: C } = makePlatform({ ...base, dailyCallLimit: 1000, rooms: { humidity: { enabled: true } } }, {
    routes: (m, url) => (url.includes('/heatPump') ? { status: 404, body: {} } : undefined),
  });
  await platform.start();
  await platform.poll();
  assert.strictEqual(platform.noHeatPump, false); // 2 answers: still asking
  await platform.poll();
  await platform.poll();
  assert.strictEqual(platform.noHeatPump, true);
  assert.strictEqual(state.calls.filter((c) => c.url.includes('/heatPump')).length, 3);
  assert.strictEqual(state.logs.filter((l) => l.msg.includes('No Heat Pump Optimizer X found')).length, 1);
  assert.ok(state.logs.some((l) => l.msg.includes('(1/3)')) && state.logs.some((l) => l.msg.includes('(2/3)')));
  assert.strictEqual(platform.roomServices.get(1).humidity.value(C.CurrentRelativeHumidity), 62);
  assert.strictEqual(platform.services.dhwTemperature.value(C.StatusFault), 1);
});

test('a passing 404 does not stop the heat pump items: the counter resets on success', async () => {
  let fail = 2;
  const { platform, state } = makePlatform({ ...base, dailyCallLimit: 1000 }, {
    routes: (m, url) => (url.includes('/heatPump') && fail-- > 0 ? { status: 404, body: {} } : undefined),
  });
  for (let i = 0; i < 5; i += 1) await platform.poll();
  assert.strictEqual(platform.noHeatPump, false);
  assert.strictEqual(platform.heatPump404, 0);
  assert.ok(!state.logs.some((l) => l.msg.includes('No Heat Pump Optimizer X found')));
});

// ---------- R2: failed token refreshes are spaced out ----------
test('token refresh failures: 1, 2, 4... min between tries, reset after success', async () => {
  const { platform, state } = makePlatform(base);
  const real = global.fetch;
  let refreshes = 0;
  global.fetch = async (url, opt = {}) => {
    if (String(url).endsWith('/oauth2/token')) { refreshes += 1; return { ok: false, status: 503, json: async () => ({ error: 'server_error' }) }; }
    return real(url, opt);
  };
  try {
    for (let i = 0; i < 5; i += 1) await assert.rejects(platform.ensureToken());
    assert.strictEqual(refreshes, 1);
    assert.ok(platform.refreshRetryAt - Date.now() > 55000 && platform.refreshRetryAt - Date.now() <= 60000);
    platform.refreshRetryAt = 0;
    await assert.rejects(platform.ensureToken());
    assert.strictEqual(refreshes, 2);
    assert.ok(platform.refreshRetryAt - Date.now() > 115000); // 2 min
  } finally { global.fetch = real; }
  platform.refreshRetryAt = 0;
  await platform.ensureToken(); // works again
  assert.strictEqual(platform.refreshFailures, 0);
  assert.ok(state.calls.length > 0);
});

// ---------- F4: discover output safe to share ----------
test('redact(): sensitive keys hidden whatever their type, free texts hidden, states and numbers kept', () => {
  const out = redact({
    serialNumbers: ['VA0000000001', 'SU0000000002'], name: { first: 'Léa' }, geolocation: { lat: 50.7, lon: 5.2 },
    lat: 50.7, ssid: 'Maison', note: 'call jean@example.com', link: 'https://x/homes/1234567/rooms',
    connection: { state: 'CONNECTED' }, type: 'VA04', serial: 'VA0000000003', firmwareVersion: '276.2',
    insideTemperature: { value: 19.5 }, batteryState: 'LOW', childLockEnabled: true, when: '2026-12-19T22:00:00Z', other: 'VA0000000004',
  });
  assert.strictEqual(out.serialNumbers, '<redacted>');
  assert.strictEqual(out.name, '<redacted>');
  assert.strictEqual(out.geolocation, '<redacted>');
  assert.strictEqual(out.lat, '<redacted>');
  assert.strictEqual(out.ssid, '<redacted>');
  assert.strictEqual(out.note, '<text>');
  assert.strictEqual(out.link, '<text>');
  assert.strictEqual(out.other, '<text>');
  assert.deepStrictEqual(out.connection, { state: 'CONNECTED' });
  assert.strictEqual(out.type, 'VA04');
  assert.strictEqual(out.firmwareVersion, '276.2');
  assert.strictEqual(out.insideTemperature.value, 19.5);
  assert.strictEqual(out.batteryState, 'LOW');
  assert.strictEqual(out.childLockEnabled, true);
  assert.strictEqual(out.when, '2026-12-19T22:00:00Z');
});

test('scrubText(): home ID, serial numbers and e-mails removed from any text', () => {
  const { scrubText } = require('..')._internal;
  const t = scrubText('{"a":"see /homes/1234567/x","b":"VA0000000001","c":"x jean.dupont@example.be y"}', '1234567');
  assert.ok(!t.includes('1234567') && !t.includes('VA0000000001') && !t.includes('example.be'));
  assert.ok(t.includes('<homeId>') && t.includes('<serial>') && t.includes('<email>'));
});

test('discover mode: trapped data never reaches the log', async () => {
  const { launch, state } = makePlatform({ ...base, discover: true });
  state.heatPump.notes = ['Chambre de Léa', 'VA0000000099'];
  state.heatPump.contact = { email: 'jean@example.com' };
  state.heatPump.url = 'https://hops.tado.com/homes/1234567/heatPump';
  state.devices.rooms[0].devices[0].firmwareVersion = '276.2';
  await launch();
  await tick(80);
  const text = state.logs.map((l) => l.msg).join('\n');
  for (const secret of ['Léa', 'VA0000000099', 'VA0000000001', 'jean@example.com', '1234567', 'Bedroom', 'Bathroom']) {
    assert.ok(!text.includes(secret), secret);
  }
  assert.ok(text.includes('Read the output before sharing'));
  assert.ok(text.includes('"batteryState": "NORMAL"') && text.includes('276.2'));
});

// ---------- Removed option and unexpected errors ----------
test('temperatureSource "homebridge" (removed): warning, the heating tile uses the average of the rooms', async () => {
  const { platform, state, Characteristic: C } = makePlatform({ ...base, dailyCallLimit: 1000, hotWater: { temperature: { enabled: false } },
    heating: { heater: { enabled: true, temperatureSource: 'homebridge', homebridgeUsername: 'x', homebridgePassword: 'y' } } });
  await platform.start();
  assert.ok(state.logs.some((l) => l.level === 'warn' && l.msg.includes('no longer supported')));
  assert.strictEqual(platform.services.heatingHeater.value(C.CurrentTemperature), 18.8);
  assert.ok(!state.calls.some((c) => c.url.includes('8581')));
});

test('an unexpected error during a read is logged, never left unhandled', async () => {
  const { platform, state } = makePlatform({ ...base, dailyCallLimit: 1000 });
  platform.pollOnce = async () => { throw new Error('boom'); };
  await platform.poll(); // must not reject
  assert.ok(state.logs.some((l) => l.level === 'error' && l.msg.includes('Unexpected error while reading tado') && l.msg.includes('boom')));
  assert.strictEqual(platform.polling, false);
});

test('files are only written in the Homebridge storage folder', async () => {
  const { platform, storage } = makePlatform({ ...base, dailyCallLimit: 1000, hotWater: { heater: { enabled: true, setpointWritable: true } } });
  const written = [];
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = (f, ...a) => { written.push(String(f)); return realWrite(f, ...a); };
  try {
    await platform.ensureToken();
    await platform.poll();
    await platform.writeSetpoint(50);
  } finally { fs.writeFileSync = realWrite; }
  assert.ok(written.length > 0);
  assert.ok(written.every((f) => path.resolve(f).startsWith(path.resolve(storage) + path.sep)), written.join(', '));
});

// ---------- Network errors explained ----------
test('network errors: the log says what is wrong and what to check', async () => {
  const { describeNetworkError } = require('..')._internal;
  const err = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  assert.match(describeNetworkError(err('ENOTFOUND'), 'hops.tado.com'), /cannot resolve hops\.tado\.com.*internet or DNS/);
  assert.match(describeNetworkError(err('ECONNREFUSED'), 'hops.tado.com'), /cannot reach hops\.tado\.com \(ECONNREFUSED\).*internet connection/);
  assert.match(describeNetworkError(err('CERT_HAS_EXPIRED'), 'login.tado.com'), /secure connection.*date and time.*proxy/);
  assert.match(describeNetworkError(Object.assign(new Error('t'), { name: 'TimeoutError' }), 'hops.tado.com'), /did not answer within 15 s/);
  assert.match(describeNetworkError(new TypeError('fetch failed'), 'hops.tado.com'), /^cannot reach hops\.tado\.com: check/);
});

test('a read that cannot reach tado logs a clear message, keeps the token and shows a fault', async () => {
  const { platform, state, Characteristic: C } = makePlatform({ ...base, dailyCallLimit: 1000 });
  await platform.ensureToken();
  const real = global.fetch;
  global.fetch = async (url, opt) => {
    if (String(url).includes('hops.tado.com')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    return real(url, opt);
  };
  try { await platform.poll(); } finally { global.fetch = real; }
  assert.ok(state.logs.some((l) => l.level === 'error' && l.msg.includes('Read failed: cannot resolve hops.tado.com')));
  assert.ok(!state.logs.some((l) => l.msg.includes('fetch failed')));
  assert.strictEqual(platform.refreshToken, 'refresh-2');
  assert.strictEqual(platform.services.dhwTemperature.value(C.StatusFault), 1);
});

test('an unexpected error while finding the home is logged, never left unhandled', async () => {
  const { platform, state, launch } = makePlatform({ platform: 'TadoX', homeId: '' });
  platform.findHomes = async () => { throw new Error('boom'); };
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  launch();
  await tick(20);
  process.off('unhandledRejection', onUnhandled);
  assert.strictEqual(unhandled.length, 0);
  assert.ok(state.logs.some((l) => l.level === 'error' && l.msg.includes('Start failed: boom')));
});

// ---------- Pentest 0.19.1 ----------
test('token requests never follow a redirect', async () => {
  const { platform, state } = makePlatform(base);
  const seen = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opt = {}) => { seen.push({ url: String(url), redirect: opt.redirect }); return realFetch(url, opt); };
  try { await platform.apiGet('/homes/{homeId}/heatPump'); } finally { global.fetch = realFetch; }
  assert.ok(seen.some((c) => c.url.endsWith('/oauth2/token')));
  assert.ok(seen.length >= 2 && seen.every((c) => c.redirect === 'error'), JSON.stringify(seen));
  assert.ok(state.calls.length >= 2);
});

test('hot water setpoint changed again during a write: the second value is sent too', async (t) => {
  let release;
  const { platform, state, Characteristic } = makePlatform({ ...base, hotWater: { heater: { enabled: true, setpointWritable: true } } });
  await platform.ensureToken(); // the fake token server waits on a real timer
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Slow down the first PUT
  const realFetch = global.fetch;
  let first = true;
  global.fetch = async (url, opt = {}) => {
    if (opt.method === 'PUT' && first) { first = false; await new Promise((r) => { release = r; }); }
    return realFetch(url, opt);
  };
  const thr = platform.services.dhwHeater.getCharacteristic(Characteristic.HeatingThresholdTemperature);
  thr.setHandler(52);
  t.mock.timers.tick(2000);
  for (let i = 0; i < 20 && !release; i += 1) await new Promise((r) => setImmediate(r));
  assert.ok(release, 'first PUT started');
  thr.setHandler(55); // asked while 52 is being sent
  release(); // 52 finishes before the 2 s of 55 are over
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(2000);
  for (let i = 0; i < 40 && state.puts.length < 2; i += 1) await new Promise((r) => setImmediate(r));
  global.fetch = realFetch;
  assert.deepStrictEqual(state.puts.map((p) => p.targetSetpointValue.value), ['52', '55']);
  assert.ok(!state.logs.some((l) => l.msg.includes('not changed')), JSON.stringify(state.logs.filter((l) => l.level === 'error')));
  assert.strictEqual(platform.pendingSetpoint, null);
});

test('empty homeId: a tado error at start is tried again later', async (t) => {
  let fails = 1;
  const { platform, state } = makePlatform({ platform: 'TadoX' }, {
    routes: (m, url) => {
      if (!url.startsWith('https://my.tado.com/api/v2/me')) return undefined;
      if (fails > 0) { fails -= 1; return { status: 503, body: {} }; }
      return { status: 200, body: { homes: [{ id: 111, name: 'Maison' }] } };
    },
  });
  let started = 0;
  platform.start = async () => { started += 1; };
  await platform.ensureToken(); // the fake token server waits on a real timer
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await platform.autoStart();
  assert.ok(state.logs.some((l) => l.msg.includes('Next try in 5 min')));
  assert.strictEqual(started, 0);
  t.mock.timers.tick(5 * 60 * 1000);
  for (let i = 0; i < 20 && !started; i += 1) await new Promise((r) => setImmediate(r));
  assert.strictEqual(started, 1);
  assert.strictEqual(platform.homeId, '111');
});

test('setpoint in "current" mode: the block is read again just before writing', async () => {
  const { platform, state } = makePlatform({ ...base, hotWater: { heater: { enabled: true, setpointWritable: true } } });
  platform.heaterState = { blockType: 'TARGET' }; // old reading
  state.heatPump.domesticHotWater.currentBlockSetpoint = { setpointType: 'FALLBACK', setpointValue: { valueType: 'TEMPERATURE_C', value: '45.0' } };
  await platform.writeSetpoint(48);
  assert.strictEqual(state.puts.length, 1);
  assert.strictEqual(state.puts[0].fallbackSetpointValue.value, '48');
  assert.strictEqual(state.puts[0].targetSetpointValue.value, fixture('domesticHotWater.json').schedule.targetSetpointValue.value);
});

test('E7: an Eve history error is reported again when it changes, or after an hour', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { platform, state } = makePlatform(base);
  const fail = (msg) => platform.guardEve(() => { throw new Error(msg); }, 'fallback', 'acc-1');
  const warnings = () => state.logs.filter((l) => l.level === 'warn' && l.msg.startsWith('Eve history problem'));
  assert.strictEqual(fail('disk full'), 'fallback');
  fail('disk full');
  fail('disk full');
  assert.strictEqual(warnings().length, 1);
  fail('bad value'); // another error: reported at once
  assert.strictEqual(warnings().length, 2);
  fail('bad value');
  t.mock.timers.tick(60 * 60 * 1000); // same error, an hour later: reported again
  fail('bad value');
  assert.strictEqual(warnings().length, 3);
  assert.ok(warnings()[2].msg.includes('bad value (2 times since the last warning)'), warnings()[2].msg);
});

// ---------- Settings screen ----------


test('dynamicSchemaVersion follows the version of the plugin', () => {
  // Otherwise the settings screen of the previous version stays after an update: change both at each release
  assert.strictEqual(schema.dynamicSchemaVersion, require('../package.json').version);
});

test('nothing is enabled by default, in the code as in the settings screen', async () => {
  for (const [key, s] of Object.entries(SENSORS)) {
    assert.strictEqual(s.default, schema.schema.properties[s.group].properties[s.item].properties.enabled.default, key);
    assert.strictEqual(s.default, false, key);
  }
  const { state, platform } = makePlatform({ platform: 'TadoX', homeId: '1234567' });
  await platform.start();
  assert.strictEqual(state.registered.length, 0);
  assert.ok(state.logs.some((l) => l.level === 'warn' && l.msg.includes('Nothing is enabled')));
});

const roomReads = (state) => state.calls.filter((c) => c.url.split('?')[0].endsWith('/rooms')).length;

test('list of rooms: read once per start when nothing is enabled, without any accessory', async () => {
  const { platform, state, storage } = makePlatform({ platform: 'TadoX', homeId: '1234567' });
  await platform.start();
  assert.strictEqual(roomReads(state), 1);
  assert.strictEqual(state.calls.filter((c) => c.url.includes('hops.tado.com')).length, 1);
  assert.strictEqual(state.registered.length, 0);
  assert.strictEqual(screenRooms(JSON.parse(fs.readFileSync(path.join(storage, SCREEN_FILE), 'utf8'))).length, 2);
});

test('list of rooms: one read with hot water only, no extra read when an item already reads the rooms', async () => {
  const hot = makePlatform({ ...base, dailyCallLimit: 1000 });
  await hot.platform.start(); await hot.platform.poll(); await hot.platform.poll();
  assert.strictEqual(roomReads(hot.state), 1);
  assert.ok(fs.existsSync(path.join(hot.storage, SCREEN_FILE)));
  const rooms = makePlatform({ ...base, dailyCallLimit: 1000, rooms: { humidity: { enabled: true } } });
  await rooms.platform.start(); await rooms.platform.poll();
  assert.strictEqual(roomReads(rooms.state), 2);
});

test('list of rooms: a failure leaves the readings alone and is tried 3 times at most', async () => {
  const routes = (m, url) => (url.includes('/rooms') ? { status: 500, body: {} } : undefined);
  const hot = makePlatform({ ...base, dailyCallLimit: 1000 }, { routes });
  for (let i = 0; i < 5; i += 1) await hot.platform.poll();
  assert.strictEqual(roomReads(hot.state), 3);
  assert.strictEqual(hot.platform.services.dhwTemperature.value('StatusFault'), 0);

  const realTimeout = global.setTimeout;
  const later = [];
  global.setTimeout = (fn, ms) => { if (ms >= 60000) { later.push(fn); return 0; } return realTimeout(fn, ms); };
  try {
    const none = makePlatform({ platform: 'TadoX', homeId: '1234567' }, { routes });
    await none.platform.start();
    while (later.length) await later.shift()();
    assert.strictEqual(roomReads(none.state), 3);
  } finally { global.setTimeout = realTimeout; }
});

test('list of rooms: not read during a restart loop when nothing is enabled', async () => {
  let storage;
  const reads = [];
  for (let i = 0; i < 5; i += 1) {
    const p = makePlatform({ platform: 'TadoX', homeId: '1234567' }, storage ? { storage, token: null } : {});
    storage = p.storage;
    await p.platform.start();
    reads.push(roomReads(p.state));
  }
  assert.deepStrictEqual(reads, [1, 1, 1, 0, 0]);
});

test('settings screen: every option appears exactly once, and conditions follow the enabled items', () => {
  const nodes = [];
  const walk = (x) => { nodes.push(typeof x === 'string' ? { key: x } : x); (x.items || []).forEach(walk); };
  schema.layout.forEach(walk);
  const shown = nodes.filter((n) => n.key && !n.key.includes('[]')).map((n) => n.key).sort(); // "[]" = an entry of a list
  const options = [];
  const list = (props, prefix) => {
    for (const [k, v] of Object.entries(props)) {
      if (v.type === 'object') list(v.properties, `${prefix}${k}.`);
      else options.push(prefix + k);
    }
  };
  list(schema.schema.properties, '');
  assert.deepStrictEqual(shown, options.sort());

  const visible = (model) => nodes.filter((n) => n.condition && new Function('model', n.condition.functionBody)(model)).map((n) => n.key || 'heading');
  assert.deepStrictEqual(visible({}), []);
  assert.deepStrictEqual(visible({ hotWater: { tankFull: { enabled: true } } }), ['heading', 'hotWater.tankFull.separate']);
  assert.deepStrictEqual(visible({ heating: { boost: { enabled: true } } }), ['heading', 'heating.boost.separate']);
});
