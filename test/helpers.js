'use strict';

// Minimal Homebridge / HAP mock, enough to drive the plugin in tests.

const fs = require('fs');
const os = require('os');
const path = require('path');

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

class Char {
  constructor(name, uuid, props) { this.name = name; this.UUID = uuid; this.initialProps = props; this.value = undefined; this.props = {}; }
  setProps(p) { Object.assign(this.props, p); return this; }
  onSet(fn) { this.setHandler = fn; return this; }
  onGet(fn) { this.getHandler = fn; return this; }
  updateValue(v) { this.value = v; return this; }
}

class Svc {
  constructor(type, name, subtype) {
    this.type = type; this.UUID = type.UUID; this.displayName = name; this.subtype = subtype; this.chars = {};
  }
  getCharacteristic(c) { return (this.chars[c] ??= new Char(String(c))); }
  setCharacteristic(c, v) { this.getCharacteristic(c).value = v; return this; }
  updateCharacteristic(c, v) { this.getCharacteristic(c).value = v; return this; }
  testCharacteristic(c) { return Boolean(this.chars[c]); }
  addCharacteristic(c) { if (c instanceof Char) return (this.chars[c.UUID] = c); return this.getCharacteristic(c); }
  get characteristics() { return Object.values(this.chars); }
  setPrimaryService() { this.primary = true; }
  value(c) { return this.chars[c]?.value; }
}

// new Service(name, uuid) as HAP does for custom services
const Service = function Service(name, uuid) { return new Svc({ UUID: uuid }, name); };
for (const n of ['AccessoryInformation', 'TemperatureSensor', 'OccupancySensor', 'ContactSensor', 'Switch', 'HeaterCooler', 'HumiditySensor', 'Thermostat']) {
  Service[n] = { UUID: n };
}

const enumChar = (name, values) => Object.assign(Object.create({ toString: () => name }), values);
const Characteristic = Object.assign(function Characteristic(name, uuid, props) { return new Char(name, uuid, props); }, {
  Manufacturer: 'Manufacturer', Model: 'Model', SerialNumber: 'SerialNumber', Name: 'Name', ConfiguredName: 'ConfiguredName',
  StatusFault: 'StatusFault', CurrentTemperature: 'CurrentTemperature', OccupancyDetected: 'OccupancyDetected',
  ContactSensorState: 'ContactSensorState', On: 'On', CurrentRelativeHumidity: 'CurrentRelativeHumidity', StatusLowBattery: 'StatusLowBattery', HeatingThresholdTemperature: 'HeatingThresholdTemperature',
  Active: enumChar('Active', { ACTIVE: 1, INACTIVE: 0 }),
  CurrentHeaterCoolerState: enumChar('CurrentHeaterCoolerState', { INACTIVE: 0, IDLE: 1, HEATING: 2 }),
  TargetHeaterCoolerState: enumChar('TargetHeaterCoolerState', { HEAT: 1 }),
  TargetHeatingCoolingState: enumChar('TargetHeatingCoolingState', { OFF: 0, HEAT: 1, COOL: 2, AUTO: 3 }),
  CurrentHeatingCoolingState: enumChar('CurrentHeatingCoolingState', { OFF: 0, HEAT: 1, COOL: 2 }),
  TemperatureDisplayUnits: enumChar('TemperatureDisplayUnits', { CELSIUS: 0, FAHRENHEIT: 1 }),
  TargetTemperature: 'TargetTemperature',
});

class Accessory {
  constructor(name, uuid) { this.displayName = name; this.UUID = uuid; this.context = {}; this.services = [new Svc(Service.AccessoryInformation)]; }
  getService(type) { return this.services.find((s) => s.type === type); }
  getServiceById(type, sub) { return this.services.find((s) => s.type === type && s.subtype === sub); }
  addService(type, name, sub) { const s = type instanceof Svc ? type : new Svc(type, name, sub); this.services.push(s); return s; }
  removeService(s) { this.services = this.services.filter((x) => x !== s); }
}

class HapStatusError extends Error { constructor(status) { super(`HAP status ${status}`); this.hapStatus = status; } }

/**
 * Builds a plugin instance with a fake tado API.
 * routes: function(method, url, body) => { status, body, headers } or undefined for default
 */
function makePlatform(config, { routes, token = 'refresh-1', storage } = {}) {
  storage = storage || fs.mkdtempSync(path.join(os.tmpdir(), 'hb-tado-x-'));
  if (token) fs.writeFileSync(path.join(storage, 'tado-x-token.json'), JSON.stringify({ refresh_token: token }));

  const state = {
    calls: [], logs: [], registered: [], tokenRefreshes: 0,
    heatPump: fixture('heatPump.json'), dhw: fixture('domesticHotWater.json'), rooms: fixture('rooms.json'),
    puts: [],
    roomCommands: [],
    heatingCommands: [],
    devices: {
      rooms: [
        { roomId: 1, roomName: 'Bedroom 1', devices: [{ serialNumber: 'VA0000000001', type: 'VA04', batteryState: 'NORMAL' }] },
        { roomId: 2, roomName: 'Bathroom', devices: [{ serialNumber: 'VA0000000002', type: 'VA04', batteryState: 'LOW' }] },
      ],
      otherDevices: [{ serialNumber: 'CK0000000001', type: 'CK04' }],
    },
  };

  const reply = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300, status,
    headers: { get: (h) => headers[h.toLowerCase()] ?? null },
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
    json: async () => body ?? {},
  });

  global.fetch = async (url, opt = {}) => {
    const method = opt.method || 'GET';
    const bodyText = opt.body ? opt.body.toString() : '';
    state.calls.push({ method, url, body: bodyText, hasSignal: Boolean(opt.signal) });

    if (url.endsWith('/oauth2/token')) {
      state.tokenRefreshes += 1;
      await new Promise((r) => setTimeout(r, 20)); // let concurrent callers overlap
      const n = state.tokenRefreshes;
      return reply(200, { access_token: `access-${n}`, refresh_token: `refresh-${n + 1}`, expires_in: 600 });
    }
    const custom = routes && routes(method, url, bodyText ? JSON.parse(bodyText) : undefined, state);
    if (custom) return reply(custom.status, custom.body, custom.headers);

    const p = url.split('?')[0].replace('https://hops.tado.com', '');
    if (method === 'GET' && p.endsWith('/heatPump')) return reply(200, state.heatPump);
    if (method === 'GET' && p.endsWith('/heatPump/domesticHotWater')) return reply(200, state.dhw);
    if (method === 'GET' && p.endsWith('/rooms')) return reply(200, state.rooms);
    if (method === 'GET' && p.endsWith('/roomsAndDevices')) return reply(200, state.devices);
    if (method === 'PUT' && p.endsWith('/domesticHotWater/schedule')) { state.puts.push(JSON.parse(bodyText)); return reply(204); }
    if (method === 'POST' && p.endsWith('/domesticHotWater/boost')) { state.heatPump.domesticHotWater.boostActive = true; return reply(204); }
    if (p.endsWith('/heatPump/heating/manualControl')) {
      state.heatingCommands.push({ method, body: bodyText ? JSON.parse(bodyText) : undefined });
      if (method === 'POST') { state.heatPump.heating.setting = JSON.parse(bodyText).setting; state.heatPump.heating.manualControlTermination = { type: 'NEXT_TIME_BLOCK' }; }
      if (method === 'DELETE') state.heatPump.heating.manualControlTermination = null;
      return reply(204);
    }
    const mc = /\/rooms\/(\d+)\/manualControl$/.exec(p);
    if (mc) {
      const room = state.rooms.find((r) => String(r.id) === mc[1]);
      state.roomCommands.push({ method, roomId: Number(mc[1]), body: bodyText ? JSON.parse(bodyText) : undefined });
      if (method === 'POST') room.setting = JSON.parse(bodyText).setting;
      return reply(204);
    }
    if (method === 'POST' && p.endsWith('/domesticHotWater/off')) { state.heatPump.domesticHotWater.manualOffActive = true; return reply(204); }
    if (method === 'DELETE' && p.endsWith('/domesticHotWater/off')) { state.heatPump.domesticHotWater.manualOffActive = false; return reply(204); }
    if (method === 'POST' && p.endsWith('/quickActions/boost')) { state.rooms.forEach((r) => { r.boostMode = { type: 'TIMER' }; }); return reply(204); }
    if (method === 'POST' && p.endsWith('/quickActions/resumeSchedule')) { state.rooms.forEach((r) => { r.boostMode = null; }); return reply(204); }
    return reply(404);
  };

  let launch;
  let shutdown;
  const api = {
    hap: {
      Service, Characteristic, HapStatusError,
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402, READ_ONLY_CHARACTERISTIC: -70404 },
      Perms: { PAIRED_READ: 'pr', PAIRED_WRITE: 'pw', NOTIFY: 'ev', HIDDEN: 'hd' },
      Formats: { DATA: 'data', UINT8: 'uint8' },
      uuid: { generate: (s) => s },
    },
    platformAccessory: Accessory,
    user: { storagePath: () => storage },
    registerPlatform: (plugin, platform, ctor) => { api.ctor = ctor; },
    registerPlatformAccessories: (a, b, accs) => state.registered.push(...accs),
    unregisterPlatformAccessories: () => {},
    on: (event, fn) => { if (event === 'shutdown') shutdown = fn; else launch = fn; },
  };

  const plugin = require('..');
  plugin(api);

  const push = (level) => (...args) => state.logs.push({ level, msg: args.join(' ') });
  const log = Object.assign(push('info'), { info: push('info'), warn: push('warn'), error: push('error'), debug: push('debug') });

  const platform = new api.ctor(log, config, api);
  // Create accessories like Homebridge does at launch (start() also polls, which tests do by hand)
  if (!config.discover && platform.enabled && /^\d+$/.test(String(config.homeId))) platform.setupAccessories();
  return { platform, state, storage, launch: () => launch && launch(), shutdown: () => shutdown && shutdown(), Characteristic };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

module.exports = { makePlatform, fixture, tick };
