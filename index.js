'use strict';

/*
 * homebridge-tado-x
 * HomeKit sensors and controls for tado° X: Heat Pump Optimizer X (hot water, heat pump heating)
 * and tado X rooms (thermostats, humidity, open windows, batteries, boost).
 *
 * Uses the UNOFFICIAL hops.tado.com API. Not affiliated with or endorsed by tado GmbH.
 * See README.md and SECURITY.md before enabling write operations.
 */

const fs = require('fs');
const path = require('path');
const { EveHistory, attachHistory, valvePosition, UUID: EVE_UUID } = require('./eve-history');
const CONFIG_SCHEMA = require('./config.schema.json');

const PLUGIN_NAME = 'homebridge-tado-x';
const PLATFORM_NAME = 'TadoX';

// Public OAuth client of tado (device code flow)
const CLIENT_ID = '1bb50063-6b0c-4d11-bd99-387f4a91cc46';
const AUTH_BASE = 'https://login.tado.com/oauth2';
const API_BASE = 'https://hops.tado.com';
// Classic tado API, used only to list the account's homes when homeId is empty (read-only, one call)
const ME_URL = 'https://my.tado.com/api/v2/me';
const ENDPOINT = '/homes/{homeId}/heatPump';
// Accessory UUIDs are derived from this prefix: changing it recreates every accessory in the Home app
const UUID_PREFIX = 'tado-x';

const TOKEN_FILE = 'tado-x-token.json';
const SCHEDULE_BACKUP_FILE = 'tado-x-schedule-backup.json';
const QUOTA_FILE = 'tado-x-quota.json'; // call counter and recent starts, survives restarts
const EVE_FILE = 'tado-x-eve-history.json'; // only with eveHistory
// Settings screen with the rooms of this home, read by the Homebridge UI instead of config.schema.json. The version
// is in the name: after an update, the UI goes back to config.schema.json until the plugin has read the rooms again.
const SCREEN_FILE = `.${PLUGIN_NAME}-v${CONFIG_SCHEMA.dynamicSchemaVersion}.schema.json`;
const SCREEN_FILES = new RegExp(`^\\.${PLUGIN_NAME}-v.+\\.schema\\.json$`);
const EVE_OLD_MAX = 5; // copies kept when a history cannot be continued: tado-x-eve-history.old-1.json...
const EVE_TICK_MS = 60 * 1000;
const EVE_SAVE_MS = 60 * 60 * 1000; // written hourly and at shutdown, to spare SD cards

const HTTP_TIMEOUT_MS = 15000;
const DEFAULT_DAILY_LIMIT = 90; // tado free tier is 100/day; keep a margin
const QUOTA_RESERVE = 5; // stop reading when tado reports fewer requests left than this
const SETPOINT_ABSOLUTE_MIN = 45; // legionella: never go below, even if configured (see README)
const SETPOINT_DEFAULT_MIN = 45;
const SETPOINT_MAX = 65; // tado capability for domestic hot water
const LOGIN_RETRY_MS = 15 * 60 * 1000;
const ROOM_LIST_TRIES = 3; // reads of the rooms made only for the settings screen, per start, until one works
const HOME_RETRY_MS = 5 * 60 * 1000; // home lookup failed (tado or network): first new try
const HOME_RETRY_MAX_MS = 30 * 60 * 1000;
const EVE_WARN_MS = 60 * 60 * 1000; // same Eve history error: warned again at most once an hour
const MAX_LOGIN_ATTEMPTS = 3; // device login links shown per Homebridge start, then the plugin waits for a restart
const CRASH_WINDOW_MS = 10 * 60 * 1000; // starts closer than this count as a restart loop
const CRASH_FREE_STARTS = 3; // starts allowed in the window before the first read is delayed
const CRASH_MAX_DELAY_MS = 30 * 60 * 1000;
// A room missing from tado's answers is removed from HomeKit only after this long AND this many reads in a row:
// removing an accessory also loses its room, scenes and automations in the Home app, for good
const ROOM_MISSING_MS = 24 * 60 * 60 * 1000;
const ROOM_MISSING_READS = 3;
const HEAT_PUMP_404_LIMIT = 3; // consecutive "not found" answers before the heat pump items are stopped
const REFRESH_RETRY_MIN_MS = 60 * 1000; // first wait after a failed token refresh, doubled each time
const REFRESH_RETRY_MAX_MS = 30 * 60 * 1000;
const QUOTA_MAX_WAIT_MS = 24 * 60 * 60 * 1000; // no pause or quota reset date further away than this
const DEVICES_REFRESH_MS = 60 * 60 * 1000; // battery states change slowly: read devices at most hourly
const WRITE_PERMS = ['hotWaterBoost', 'hotWaterOnOff', 'hotWaterTilePower', 'hotWaterSetpoint', 'heatingBoost', 'heatingControl', 'roomThermostats'];
const ROOM_TEMP_MIN = 5;
const ROOM_TEMP_MAX = 25;
const ROOM_HEAT_DEFAULT = 20; // "Heat" on a room that is off and whose setpoint was never seen
const TERMINATIONS = ['NEXT_TIME_BLOCK', 'TIMER', 'MANUAL'];
// Items that need a Heat Pump Optimizer X (they read /heatPump)
const HEAT_PUMP_KEYS = new Set(['dhwTemperature', 'dhwHeater', 'dhwSetpoint', 'dhwHeating', 'dhwTankFull', 'dhwBoost',
  'dhwBoostSwitch', 'dhwPowerSwitch', 'heatingHeater', 'heatingSetpoint', 'heatingActive']);
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const num = (v) => {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};
const get = (obj, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Default names, per language. Users can override every name in the config.
const NAMES = {
  en: {
    dhwTemperature: 'Hot water', dhwHeater: 'Hot water', dhwSetpoint: 'Hot water setpoint',
    dhwHeating: 'Hot water heating', dhwTankFull: 'Tank full', dhwBoost: 'Hot water boost active',
    dhwBoostSwitch: 'Hot water boost', dhwPowerSwitch: 'Hot water on',
    heatingSetpoint: 'Heating setpoint', heatingActive: 'Heating running',
    heatingBoost: 'Heating boost active', heatingBoostSwitch: 'Heating boost',
    heatingGroup: 'Heating', heatingHeater: 'Heating',
    roomTemperature: 'Temperature', roomHumidity: 'Humidity', roomWindow: 'Window',
  },
  fr: {
    dhwTemperature: 'Eau chaude', dhwHeater: 'Eau chaude', dhwSetpoint: 'Consigne eau chaude',
    dhwHeating: 'Eau chaude en chauffe', dhwTankFull: 'Ballon plein', dhwBoost: 'Boost eau chaude actif',
    dhwBoostSwitch: 'Boost eau chaude', dhwPowerSwitch: 'Eau chaude activée',
    heatingSetpoint: 'Consigne chauffage', heatingActive: 'Chauffage en cours',
    heatingBoost: 'Boost chauffage actif', heatingBoostSwitch: 'Boost chauffage',
    heatingGroup: 'Chauffage', heatingHeater: 'Chauffage',
    roomTemperature: 'Température', roomHumidity: 'Humidité', roomWindow: 'Fenêtre',
  },
};

// Catalogue of sensors and controls.
// group/item = location in the config (e.g. hotWater.temperature)
// kind: temp | flag (occupancy) | contact | switch | heater (HeaterCooler tile)
// perm: write permission needed; without it the control is not created
// d = response of /heatPump, d._rooms = response of /rooms (fetched only when needed)
const SENSORS = {
  // ----- Hot water -----
  dhwTemperature: {
    group: 'hotWater', item: 'temperature', kind: 'temp', default: false,
    read: (d) => num(get(d, 'domesticHotWater.currentTemperatureInCelsius')),
  },
  dhwHeater: {
    group: 'hotWater', item: 'heater', kind: 'heater', default: false,
    read: (d) => {
      const dhw = get(d, 'domesticHotWater');
      if (!dhw) return undefined;
      return {
        current: num(dhw.currentTemperatureInCelsius),
        setpoint: num(get(dhw, 'currentBlockSetpoint.setpointValue.value')),
        blockType: get(dhw, 'currentBlockSetpoint.setpointType'), // TARGET or FALLBACK
        heating: (num(dhw.heatingActivityInPercent) || 0) > 0,
        off: dhw.manualOffActive === true,
      };
    },
  },
  dhwSetpoint: {
    group: 'hotWater', item: 'setpoint', kind: 'temp', default: false,
    read: (d) => num(get(d, 'domesticHotWater.currentBlockSetpoint.setpointValue.value')),
  },
  dhwHeating: {
    group: 'hotWater', item: 'heating', kind: 'flag', default: false,
    read: (d) => {
      const p = num(get(d, 'domesticHotWater.heatingActivityInPercent'));
      return p === undefined ? undefined : p > 0;
    },
  },
  dhwTankFull: {
    group: 'hotWater', item: 'tankFull', kind: 'contact', default: false,
    read: (d) => get(d, 'domesticHotWater.tankIsFullyLoaded'),
  },
  dhwBoost: {
    group: 'hotWater', item: 'boostActive', kind: 'flag', default: false,
    read: (d) => get(d, 'domesticHotWater.boostActive'),
  },
  dhwBoostSwitch: {
    group: 'hotWater', item: 'boost', kind: 'switch', default: false, perm: 'hotWaterBoost',
    read: (d) => get(d, 'domesticHotWater.boostActive'),
    on: { method: 'POST', path: '/homes/{homeId}/heatPump/domesticHotWater/boost' },
    // Not documented: tries to cancel the boost; if tado refuses, the boost simply runs to its end
    off: { method: 'DELETE', path: '/homes/{homeId}/heatPump/domesticHotWater/boost' },
  },
  dhwPowerSwitch: {
    group: 'hotWater', item: 'power', kind: 'switch', default: false, perm: 'hotWaterOnOff',
    read: (d) => {
      const off = get(d, 'domesticHotWater.manualOffActive');
      return off === undefined ? undefined : !off;
    },
    on: { method: 'DELETE', path: '/homes/{homeId}/heatPump/domesticHotWater/off' },
    off: { method: 'POST', path: '/homes/{homeId}/heatPump/domesticHotWater/off' },
  },

  // ----- Heating -----
  heatingHeater: {
    group: 'heating', item: 'heater', kind: 'heater', default: false, needsRooms: true,
    // p = platform: gives access to the reference room setting
    read: (d, p) => {
      const h = get(d, 'heating');
      if (!h) return undefined;
      const setpoint = num(get(h, 'setting.temperature.value'));
      const t = p ? p.heatingTemperature(d._rooms, setpoint) : { value: setpoint, source: 'setpoint' };
      return {
        current: t.value,
        source: t.source,
        setpoint,
        heating: (num(h.heatingActivityInPercent) || 0) > 0,
        off: get(h, 'setting.power') !== 'ON' || h.standbyActive === true,
        manual: h.manualControlTermination != null,
      };
    },
  },
  heatingSetpoint: {
    group: 'heating', item: 'setpoint', kind: 'temp', default: false,
    read: (d) => num(get(d, 'heating.setting.temperature.value'))
      ?? num(get(d, 'heating.currentBlockSetpoint.setpointValue.value')),
  },
  heatingActive: {
    group: 'heating', item: 'active', kind: 'flag', default: false,
    read: (d) => {
      const p = num(get(d, 'heating.heatingActivityInPercent'));
      return p === undefined ? undefined : p > 0;
    },
  },
  heatingBoost: {
    group: 'heating', item: 'boostActive', kind: 'flag', default: false, needsRooms: true,
    read: (d) => (Array.isArray(d._rooms) ? d._rooms.some((r) => r.boostMode != null) : undefined),
  },
  heatingBoostSwitch: {
    group: 'heating', item: 'boost', kind: 'switch', default: false, perm: 'heatingBoost', needsRooms: true,
    read: (d) => (Array.isArray(d._rooms) ? d._rooms.some((r) => r.boostMode != null) : undefined),
    // Boost of ALL rooms (quick action of the tado app)
    on: { method: 'POST', path: '/homes/{homeId}/quickActions/boost' },
    // Resume schedule: cancels the boost AND every manual override in every room
    off: { method: 'POST', path: '/homes/{homeId}/quickActions/resumeSchedule' },
    offWarning: 'resume schedule also cancels manual overrides in every room',
  },
};

// Keys whose values must never reach the logs (discover mode, debug)
// Any key containing name/serial/email/address/mac, coordinates, and identifiers (id, roomId, homeId...)
// Discover mode output is meant to be shared (issues, forums), so it is redacted by default:
// - everything under a sensitive key is hidden, whatever its type (text, number, list, object);
// - other texts are hidden unless they look like a tado state value (CONNECTED, NORMAL, VA04...),
//   a date or a version number, so new or unexpected fields are hidden rather than leaked;
// - numbers and booleans (temperatures, percentages, flags) are kept.
const REDACT_KEYS = /(name|serial|e-?mail|address|mac|latitude|longitude|^lat$|^lon$|^lng$|geoloc|location|ssid|^ip$|token|password|secret|code|phone|owner|user|^id$|Id$|ids$)/i;
const STATE_VALUE = /^[A-Z][A-Z0-9_]{0,39}$/;
const SERIAL_LIKE = /[A-Z]{2}\d{6,}/;
const DATE_VALUE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const VERSION_VALUE = /^\d+(\.\d+){0,3}$/;
function redact(value, key) {
  if (key !== undefined && REDACT_KEYS.test(key)) return value == null ? value : '<redacted>';
  if (Array.isArray(value)) return value.map((v) => redact(v));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v, k);
    return out;
  }
  if (typeof value === 'string') {
    const keep = (STATE_VALUE.test(value) && !SERIAL_LIKE.test(value)) || DATE_VALUE.test(value) || VERSION_VALUE.test(value);
    return keep ? value : '<text>';
  }
  return value;
}

// Last safety net on the text written to the log: home ID, serial numbers and e-mail addresses
function scrubText(text, homeId) {
  let out = text;
  if (homeId) out = out.split(String(homeId)).join('<homeId>');
  return out.replace(/[A-Z]{2}\d{6,}/g, '<serial>').replace(/[^\s"'<>@]+@[^\s"'<>@]+\.[a-z]{2,}/gi, '<email>');
}

// Checks that a hot water schedule looks like what the tado web app sends back
function validateSchedule(s) {
  const errors = [];
  if (!s || typeof s !== 'object') return ['schedule missing'];
  for (const f of ['targetSetpointValue', 'fallbackSetpointValue']) {
    if (!s[f] || s[f].valueType !== 'TEMPERATURE_C' || num(s[f].value) === undefined) errors.push(`${f} missing or invalid`);
  }
  for (const day of DAYS) {
    const blocks = s[day];
    if (!Array.isArray(blocks) || blocks.length === 0) { errors.push(`${day} missing`); continue; }
    if (blocks[0].start !== '00:00' || blocks[blocks.length - 1].end !== '24:00') errors.push(`${day} does not cover 24h`);
    for (const b of blocks) {
      if (typeof b.start !== 'string' || typeof b.end !== 'string' || !b.setpoint || !b.setpoint.setpointType) {
        errors.push(`${day} has an invalid block`);
        break;
      }
    }
  }
  return errors;
}

// Every call that changes something at tado, and the permissions that allow it (defence in depth:
// apiRequest refuses any non-GET call that is not listed here or whose permission is not granted)
const WRITE_ENDPOINTS = [
  { methods: ['POST', 'DELETE'], path: /^\/homes\/\{homeId\}\/heatPump\/domesticHotWater\/boost$/, perms: ['hotWaterBoost'] },
  { methods: ['POST', 'DELETE'], path: /^\/homes\/\{homeId\}\/heatPump\/domesticHotWater\/off$/, perms: ['hotWaterOnOff', 'hotWaterTilePower'] },
  { methods: ['PUT'], path: /^\/homes\/\{homeId\}\/heatPump\/domesticHotWater\/schedule$/, perms: ['hotWaterSetpoint'] },
  { methods: ['POST'], path: /^\/homes\/\{homeId\}\/quickActions\/(boost|resumeSchedule)$/, perms: ['heatingBoost'] },
  { methods: ['POST', 'DELETE'], path: /^\/homes\/\{homeId\}\/heatPump\/heating\/manualControl$/, perms: ['heatingControl'] },
  { methods: ['POST', 'DELETE'], path: /^\/homes\/\{homeId\}\/rooms\/[^/]+\/manualControl$/, perms: ['roomThermostats'] },
];

// Setpoint accepted by a tado room: within the limits, in steps of 0.5 °C
function roomSetpoint(value) {
  return Math.round(Math.min(ROOM_TEMP_MAX, Math.max(ROOM_TEMP_MIN, value)) * 2) / 2;
}

// Turns a low-level network error ("fetch failed") into a message a user can act on
function describeNetworkError(e, host) {
  const cause = (e && e.cause) || {};
  const code = String(cause.code || (e && e.code) || '');
  const check = 'check the internet connection of the Homebridge machine; readings resume by themselves';
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
    return `tado did not answer within ${HTTP_TIMEOUT_MS / 1000} s (${host}): tado may be slow or down, or ${check}`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `cannot resolve ${host} (${code}): no internet or DNS problem on the Homebridge machine; ${check.split('; ')[1]}`;
  }
  if (/CERT|SSL|TLS|SELF_SIGNED|SIGNATURE/i.test(code)) {
    return `secure connection to ${host} refused (${code}): check the date and time of the Homebridge machine, `
      + 'or a proxy or firewall that inspects HTTPS';
  }
  if (code) return `cannot reach ${host} (${code}): ${check}`;
  return `cannot reach ${host}: ${check}`;
}

// fetch() with errors that say what is wrong and what to check
async function tadoFetch(url, options) {
  try {
    return await fetch(url, options);
  } catch (e) {
    let host = 'tado';
    try { host = new URL(url).host; } catch { /* keep "tado" */ }
    const err = new Error(describeNetworkError(e, host));
    err.network = true;
    err.cause = e;
    throw err;
  }
}

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, TadoXPlatform);
};
module.exports._internal = { SENSORS, redact, scrubText, validateSchedule, NAMES, WRITE_ENDPOINTS, describeNetworkError, SCREEN_FILE };

// Room names are compared without case, surrounding spaces or accent encoding differences
const roomKey = (value) => String(value ?? '').normalize('NFC').trim().toLowerCase();

// Sensor names accepted in rooms.hiddenRooms -> room item
const HIDEABLE_ITEMS = new Map([
  ['temperature', 'temperature'], ['humidity', 'humidity'], ['openwindow', 'window'],
  ['thermostat', 'thermostat'], ['thermostats', 'thermostat'],
]);

// { room, sensor } as written by the settings screen; sensor "all" hides the room. null when no room is chosen.
// An entry without sensor is reported and ignored: a room is never hidden, with its automations lost, by omission.
function parseHiddenChoice(entry, index) {
  const rawRoom = String(entry.room ?? '').normalize('NFC').trim();
  if (!rawRoom) return null;
  const sensor = String(entry.sensor ?? '').trim();
  const all = sensor.toLowerCase() === 'all';
  const item = HIDEABLE_ITEMS.get(sensor.toLowerCase());
  return {
    key: all ? roomKey(rawRoom) : null, position: index + 1, warned: false, room: roomKey(rawRoom),
    choice: true, items: item ? [item] : null, rawRoom, unknown: all || item || !sensor ? [] : [sensor],
  };
}

// Short text form, for a config.json written by hand: "Room" hides the room, "Room:humidity,openWindow" only these
// sensors. items is null when a sensor name is unknown. rawRoom and unknown keep what the user typed, for the log.
function parseHiddenRoom(entry, index) {
  if (entry !== null && typeof entry === 'object') return parseHiddenChoice(entry, index);
  if (!roomKey(entry)) return null;
  const key = roomKey(entry);
  const raw = String(entry ?? '').normalize('NFC').trim();
  const parsed = { key, position: index + 1, warned: false, room: undefined, items: null, rawRoom: raw, unknown: [] };
  const colon = raw.lastIndexOf(':');
  if (colon < 0) return parsed;
  parsed.room = roomKey(raw.slice(0, colon));
  const typed = raw.slice(colon + 1).split(',').map((x) => x.trim()).filter(Boolean);
  parsed.unknown = typed.filter((x) => !HIDEABLE_ITEMS.has(x.toLowerCase()));
  if (typed.length && !parsed.unknown.length) {
    parsed.items = typed.map((x) => HIDEABLE_ITEMS.get(x.toLowerCase()));
    parsed.rawRoom = raw.slice(0, colon).trim();
  }
  return parsed;
}

// Text of a choice in the settings screen. The form reads "a: b" as a group and {{ }} as a template: neither may
// come from a room name.
const choiceTitle = (name) => String(name).replace(/[\p{C}{}<>]/gu, ' ').replace(/:\s/g, ' - ').replace(/\s+/g, ' ').trim().slice(0, 60);

// config.schema.json with the rooms of the home to choose from, instead of a text to type.
// What config.json already holds stays in the list, even if tado does not know it: the form would lose it otherwise.
function buildSettingsScreen(rooms, hiddenRooms, lang) {
  const screen = JSON.parse(JSON.stringify(CONFIG_SCHEMA));
  const names = rooms.map((r) => choiceTitle(r.name || `Room ${r.id}`));
  const choices = new Map(rooms.map((r, i) => [
    String(r.id), names.filter((n) => n === names[i]).length > 1 ? `${names[i]} (${r.id})` : names[i],
  ]));
  const known = new Set(rooms.flatMap((r) => [roomKey(r.id), roomKey(r.name)]));
  for (const entry of Array.isArray(hiddenRooms) ? hiddenRooms : []) {
    const room = entry !== null && typeof entry === 'object' ? String(entry.room ?? '') : '';
    if (!room.trim() || choices.has(room)) continue;
    const note = lang === 'fr' ? 'introuvable dans tado' : 'not found in tado';
    choices.set(room, known.has(roomKey(room)) ? choiceTitle(room) : `${choiceTitle(room)} (${note})`);
  }
  const field = screen.schema.properties.rooms.properties.hiddenRooms.items.properties.room;
  delete field.placeholder;
  field.oneOf = [...choices].map(([value, title]) => ({ title, enum: [value] }));
  return screen;
}

class TadoXPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = new Map();
    this.services = {};

    this.homeId = String(this.config.homeId ?? '').trim();
    this.discover = this.config.discover === true;
    // What HomeKit may change. Everything is read-only unless the user explicitly allows it:
    // - a switch exists only if the user enabled it, so enabling it is the permission;
    // - tiles have their own "writable" options, next to the tile in the config.
    // The old global options ("writes", "allowWrites") are no longer read: a blanket switch would silently
    // grant permissions added in later versions.
    if (this.config.writes !== undefined || this.config.allowWrites !== undefined) {
      this.log.warn('"writes" and "allowWrites" are no longer supported and are ignored. '
        + 'Use the "can be changed from HomeKit" option of each tile, and enable each switch you want.');
    }
    const opt = (value) => value === true;
    const hw = this.config.hotWater || {};
    const ht = this.config.heating || {};
    const hwTile = hw.heater || {};
    const htTile = ht.heater || {};
    const rmTile = (this.config.rooms || {}).thermostats || {};
    this.perm = {
      hotWaterBoost: (hw.boost || {}).enabled === true || (this.config.sensors || {}).dhwBoostSwitch === true,
      hotWaterOnOff: (hw.power || {}).enabled === true || (this.config.sensors || {}).dhwPowerSwitch === true,
      hotWaterTilePower: opt(hwTile.powerWritable),
      hotWaterSetpoint: opt(hwTile.setpointWritable),
      heatingBoost: (ht.boost || {}).enabled === true || (this.config.sensors || {}).heatingBoostSwitch === true,
      heatingControl: opt(htTile.writable),
      roomThermostats: opt(rmTile.writable),
    };
    this.allowWrites = WRITE_PERMS.some((p) => this.perm[p]);
    // Readings in the log: "none" (default), "changes" or "all". Commands, warnings and errors are always logged.
    this.logReadings = ['all', 'changes'].includes(this.config.logReadings) ? this.config.logReadings : 'none';
    this.lastSummary = null;
    this.dailyLimit = Math.max(10, Number(this.config.dailyCallLimit) || DEFAULT_DAILY_LIMIT);
    const lang = this.config.language === 'fr' ? 'fr' : 'en';
    this.lang = lang;

    const heaterCfg = (this.config.hotWater || {}).heater || {};
    const askedMin = Number(heaterCfg.minSetpoint) || SETPOINT_DEFAULT_MIN;
    this.setpointMin = Math.min(SETPOINT_MAX, Math.max(SETPOINT_ABSOLUTE_MIN, askedMin));
    if (askedMin < SETPOINT_ABSOLUTE_MIN) {
      this.log.warn(`minSetpoint ${askedMin} °C raised to ${SETPOINT_ABSOLUTE_MIN} °C (legionella, see README).`);
    }

    // Grouped config (hotWater / heating); the older flat format (sensors / names) is still read
    const legacyOn = this.config.sensors || {};
    const legacyNames = this.config.names || {};
    const itemCfg = (s) => (this.config[s.group] || {})[s.item] || {};
    const wanted = Object.entries(SENSORS)
      .filter(([key, s]) => (itemCfg(s).enabled ?? legacyOn[key] ?? s.default) === true)
      .map(([key, s]) => ({
        key, ...s,
        name: String(itemCfg(s).name || legacyNames[key] || NAMES[lang][key]).trim(),
        separate: itemCfg(s).separate === true,
      }));

    // Write controls only exist when the user explicitly allowed writes
    this.enabled = wanted.filter((s) => {
      if (s.perm && !this.perm[s.perm]) {
        this.log.warn(`"${s.name}" needs the "${s.perm}" write permission and was not created.`);
        return false;
      }
      return true;
    });
    // Per-room sensors (one accessory per tado room), read from /rooms
    const roomsCfg = this.config.rooms || {};
    this.roomTemperature = (roomsCfg.temperature || {}).enabled === true;
    this.roomHumidity = (roomsCfg.humidity || {}).enabled === true;
    this.roomWindow = (roomsCfg.openWindow || {}).enabled === true;
    this.roomBattery = (roomsCfg.lowBattery || {}).enabled === true;
    // Room thermostat tiles: hidden by default (tado X valves already reach HomeKit through Matter)
    const thermoCfg = roomsCfg.thermostats || {};
    this.roomThermostat = thermoCfg.hidden === false;
    this.roomTermination = TERMINATIONS.includes(thermoCfg.termination) ? thermoCfg.termination : 'NEXT_TIME_BLOCK';
    this.roomTimerMinutes = Math.min(1440, Math.max(5, Number(thermoCfg.timerMinutes) || 60));
    this.roomTimers = new Map(); // room id -> pending change ({ timer }), until it is sent
    this.roomPower = new Map(); // room id -> last known 'ON' / 'OFF', from readings and commands
    this.wiredThermostats = new Set();
    if (this.roomBattery && !this.roomTemperature && !this.roomHumidity && !this.roomWindow) {
      this.log.warn('"rooms.lowBattery" needs room temperature, humidity or open window to be enabled (it is shown on those sensors).');
      this.roomBattery = false;
    }
    this.roomsEnabled = this.roomTemperature || this.roomHumidity || this.roomWindow || this.roomThermostat;
    // Rooms, or some of their sensors, kept out of HomeKit, by tado name or id. Entries without a room are skipped.
    this.hiddenRooms = (Array.isArray(roomsCfg.hiddenRooms) ? roomsCfg.hiddenRooms : [])
      .map(parseHiddenRoom)
      .filter(Boolean);
    this.roomListTries = ROOM_LIST_TRIES;
    this.screenWritten = null; // last settings screen written, to write it only when the rooms change
    this.lowBatteryRooms = new Map(); // room id -> true when a device of the room reports a low battery
    this.devicesFetchedAt = 0;
    this.missingReads = new Map(); // accessory UUID -> reads in a row without this room, since the start
    this.roomServices = new Map(); // room id -> { temperature, humidity, window, thermostat }
    this.needsRooms = this.enabled.some((s) => s.needsRooms) || this.roomsEnabled;
    // Only items of the Heat Pump Optimizer X read /heatPump: a tado X home without one uses rooms only
    this.needsHeatPump = this.enabled.some((s) => HEAT_PUMP_KEYS.has(s.key));
    this.noHeatPump = false;
    this.heatPump404 = 0; // consecutive 404 answers on /heatPump

    // Polling interval, raised automatically to fit the daily call budget
    const perPoll = this.callsPerPoll();
    const asked = Math.max(60, Number(this.config.pollSeconds) || 1200);
    const budget = Math.max(1, this.dailyLimit - 10); // keep room for auth, writes and confirmations
    const minFit = Math.ceil((86400 * perPoll) / budget);
    this.pollSeconds = Math.max(asked, minFit);
    if (this.pollSeconds > asked) {
      this.log.warn(`pollSeconds raised from ${asked} to ${this.pollSeconds} s to stay under dailyCallLimit (${this.dailyLimit}).`);
    }

    this.storage = api.user.storagePath();
    this.tokenFile = path.join(this.storage, TOKEN_FILE);

    // Temperature history for the Eve app, off by default
    this.eveHistory = this.config.eveHistory === true;
    this.histories = new Map(); // accessory UUID -> { history, publish }
    this.accessToken = null;
    this.accessTokenExpiry = 0;
    this.refreshToken = this.loadRefreshToken();

    // Removed in 0.18.0: reading the temperature from the Homebridge UI needed Homebridge in insecure mode
    if (((this.config.heating || {}).heater || {}).temperatureSource === 'homebridge') {
      this.log.warn('heating.heater.temperatureSource "homebridge" is no longer supported (it needed Homebridge in insecure '
        + 'mode). The heating tile uses the average of the tado rooms. You can turn insecure mode off if nothing else needs it.');
    }
    this.tokenPromise = null;
    this.loginBlockedUntil = 0;
    this.loginAttemptsLeft = MAX_LOGIN_ATTEMPTS;
    this.tokenOkOnce = false; // a token worked since this start
    this.authStopped = false; // authorisation lost while running: wait for a restart

    // Call counter kept on disk, so that a restart (or a restart loop) does not reset it
    const q = this.loadQuota();
    this.callsDay = q.day || new Date().toDateString();
    this.callsToday = Number(q.count) || 0;
    // Dates read from disk are capped: a damaged file must not block readings for days
    this.quotaResetAt = this.capWait(Number(q.resetAt) || 0); // when tado refills the quota (ratelimit header)
    this.quotaPausedUntil = this.capWait(Number(q.pausedUntil) || 0);
    this.recentStarts = Array.isArray(q.starts) ? q.starts.filter((t) => Date.now() - t < CRASH_WINDOW_MS) : [];

    this.polling = false;
    this.pollQueued = false;

    this.guardEve(() => this.loadEveHistory());

    // Disabling TLS verification for the whole process would expose the tado token: refuse to run
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      this.log.error('──────────────────────────────────────────────');
      this.log.error('SECURITY: NODE_TLS_REJECT_UNAUTHORIZED=0 is set for this Homebridge process. Certificate checks are');
      this.log.error('disabled for every connection, so your tado token could be intercepted. The plugin will not start.');
      this.log.error('Remove this variable (or start Homebridge without it).');
      this.log.error('──────────────────────────────────────────────');
      return;
    }

    if (this.homeId === '') {
      // No homeId: after the authorisation, a single tado home is used automatically; several are listed
      this.log.info('"homeId" is empty: your tado home will be found after the tado authorisation.');
      api.on('didFinishLaunching', () => {
        this.autoStart().catch((e) => this.log.error(`Start failed: ${e.message}`));
      });
      return;
    }
    if (!/^\d+$/.test(this.homeId)) {
      this.log.error('"homeId" is not a number. The plugin will do nothing.');
      return;
    }

    api.on('didFinishLaunching', () => {
      this.start().catch((e) => this.log.error(`Start failed: ${e.message}`));
    });
  }

  // ---------- Finding the home ID ----------

  // homeId empty: use the only home of the account, or list them when there are several
  async autoStart() {
    const id = await this.findHomes();
    if (id === undefined) return; // waiting for the authorisation, findHomes calls autoStart again
    if (!id) return;
    this.homeId = id;
    this.start().catch((e) => this.log.error(`Start failed: ${e.message}`));
  }

  // Returns the home ID when the account has exactly one home, null otherwise, undefined while waiting
  async findHomes() {
    let homes;
    try {
      this.checkQuota('GET');
      await this.ensureToken();
      this.countCall();
      const res = await tadoFetch(ME_URL, {
        headers: { Authorization: `Bearer ${this.accessToken}` },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        redirect: 'error',
      });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      const me = await res.json();
      // Only the home ids and names are used; nothing else from the account is logged or kept
      homes = (Array.isArray(me && me.homes) ? me.homes : []).filter((h) => h && /^\d+$/.test(String(h.id)));
    } catch (e) {
      if (!this.authStopped && !this.tokenOkOnce && this.loginAttemptsLeft > 0) {
        this.log.warn(`Home lookup waiting for the tado authorisation (${e.message}).`);
        setTimeout(() => {
          this.autoStart().catch((err) => this.log.error(`Start failed: ${err.message}`));
        }, LOGIN_RETRY_MS);
        return undefined;
      }
      this.log.error(`Could not list your tado homes (${e.message}).`);
      if (!this.authStopped && !(e.status >= 400 && e.status < 500)) {
        // tado or the network failed: try again later (5, 10, 20, 30 min...)
        this.homeLookupFailures = (this.homeLookupFailures || 0) + 1;
        const delay = Math.min(HOME_RETRY_MAX_MS, HOME_RETRY_MS * 2 ** (this.homeLookupFailures - 1));
        this.log.warn(`Next try in ${Math.round(delay / 60000)} min. You can also set "tado home ID" in the plugin settings.`);
        setTimeout(() => {
          this.autoStart().catch((err) => this.log.error(`Start failed: ${err.message}`));
        }, delay);
        return undefined;
      }
      homes = [];
    }
    if (homes.length === 1) {
      // One home: nothing to configure. Its ID is shown in clear in case the user wants to set it anyway.
      this.log.info(`Using your tado home (homeId ${homes[0].id}). Setting "tado home ID" is optional with a single home.`);
      return String(homes[0].id);
    }
    this.log.warn('──────────────────────────────────────────────');
    if (homes.length > 1) {
      // Several homes: IDs and names are needed to choose (shown in clear, here only)
      this.log.warn('Your tado account has several homes. Choose one:');
      for (const h of homes) this.log.warn(`  homeId ${h.id}  ${String(h.name || '').trim().slice(0, 60)}`);
      this.log.warn('Copy its number into "tado home ID" in the plugin settings, save and restart Homebridge.');
    } else {
      this.log.warn('Find your home ID by hand: open app.tado.com in a browser, open the developer tools (Network tab),');
      this.log.warn('reload the page and look for a request to hops.tado.com/homes/<number>/. That number is your home ID.');
    }
    this.log.warn('──────────────────────────────────────────────');
    return null;
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  // ---------- Start ----------

  async start() {
    this.setupAccessories();

    if (this.discover) {
      await this.ensureToken();
      this.log.warn('Discover mode: identifiers, names and free texts are hidden; states, temperatures and dates are kept. '
        + 'Read the output before sharing it.');
      for (const ep of [ENDPOINT, '/homes/{homeId}/rooms', '/homes/{homeId}/roomsAndDevices']) {
        try {
          const data = await this.apiGet(ep);
          this.log.warn(`=== ${ep} (identifiers redacted) ===\n${scrubText(JSON.stringify(redact(data), null, 2), this.homeId)}`);
        } catch (e) {
          this.log.warn(`=== ${ep} === ${e.message}`);
        }
      }
      this.log.warn('Discover mode finished. Set "discover": false and restart.');
      return;
    }

    if (this.enabled.length === 0 && !this.roomsEnabled) {
      this.log.warn('Nothing is enabled: turn on at least one item in the plugin settings (Rooms, Hot water or Heat pump heating), then restart Homebridge.');
      // Restart loop: no read at all, this one is only a convenience
      if (this.startDelay() === 0) await this.readRoomListAlone();
      return;
    }

    if (this.eveHistory) {
      setInterval(() => this.recordEveHistory(), EVE_TICK_MS);
      this.api.on('shutdown', () => this.guardEve(() => this.saveEveHistory()));
    }

    // The interval is started even if the first read fails, so the plugin recovers by itself
    setInterval(() => this.poll(), this.pollSeconds * 1000);
    const delay = this.startDelay();
    const perPoll = this.callsPerPoll();
    this.log.info(`${this.enabled.length} item(s), reading every ${this.pollSeconds} s `
      + `(~${Math.round(86400 / this.pollSeconds) * perPoll} calls/day, limit ${this.dailyLimit}). `
      + `Writes: ${this.allowWrites ? WRITE_PERMS.filter((p) => this.perm[p]).join(', ') : 'none (read-only)'}. `
      + `Readings logged: ${this.logReadings}. Eve history: ${this.eveHistory ? 'on' : 'off'}.`);
    if (delay > 0) {
      this.log.warn(`Homebridge restarted ${this.recentStarts.length} times in ${CRASH_WINDOW_MS / 60000} min: `
        + `first tado read delayed by ${Math.round(delay / 60000)} min to protect the quota.`);
      setTimeout(() => this.poll(), delay);
      return;
    }
    await this.poll();
  }

  // Accessory layout (Daikin Cloud style):
  // - hot water items go inside the hot water heater tile when the tile is enabled
  // - heating items are grouped in one "Heating" accessory when there are two or more
  // - "separate": true keeps an item as its own accessory
  setupAccessories() {
    const { Service, Characteristic, uuid } = this.api.hap;
    const keepAcc = new Set();
    const expected = new Map(); // accessory UUID -> Set of "serviceUUID:subtype"
    const recorded = new Map(); // accessory UUID -> item recorded for Eve

    const heater = this.enabled.find((x) => x.kind === 'heater' && x.group === 'hotWater');
    const heatingHeater = this.enabled.find((x) => x.kind === 'heater' && x.group === 'heating');
    const groupable = (x, group) => x.group === group && x.kind !== 'heater' && !x.separate;
    const heatingGrouped = this.enabled.filter((x) => groupable(x, 'heating'));
    const useHeatingGroup = !heatingHeater && heatingGrouped.length >= 2;

    const getAcc = (key, name) => {
      const id = uuid.generate(`${UUID_PREFIX}-${this.homeId}-${key}`);
      keepAcc.add(id);
      let acc = this.cached.get(id);
      if (!acc) {
        acc = new this.api.platformAccessory(name, id);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
        this.cached.set(id, acc);
        this.log.info(`Added "${name}"`);
      }
      acc.getService(Service.AccessoryInformation)
        .setCharacteristic(Characteristic.Manufacturer, 'tado (unofficial)')
        .setCharacteristic(Characteristic.Model, 'Heat Pump Optimizer X')
        .setCharacteristic(Characteristic.SerialNumber, `HP-${key}`);
      if (!expected.has(acc.UUID)) expected.set(acc.UUID, new Set());
      return acc;
    };

    const typeOf = (kind) => ({
      temp: Service.TemperatureSensor, flag: Service.OccupancySensor, contact: Service.ContactSensor,
      switch: Service.Switch, heater: Service.HeaterCooler,
    }[kind]);

    // Adds (or finds) the service of an item on an accessory and wires it
    const addItem = (acc, s, { subtype, primary } = {}) => {
      const type = typeOf(s.kind);
      let svc = subtype
        ? acc.getServiceById(type, subtype)
        : acc.services.find((x) => x.UUID === type.UUID && !x.subtype);
      if (!svc) svc = acc.addService(type, s.name, subtype);
      expected.get(acc.UUID).add(`${type.UUID}:${subtype || ''}`);

      if (subtype) {
        // Name shown in the Home app for a secondary service (iOS 16+)
        if (!svc.testCharacteristic(Characteristic.ConfiguredName)) svc.addCharacteristic(Characteristic.ConfiguredName);
        svc.setCharacteristic(Characteristic.Name, s.name).setCharacteristic(Characteristic.ConfiguredName, s.name);
      }
      if (primary && typeof svc.setPrimaryService === 'function') svc.setPrimaryService(true);

      if (s.kind === 'switch') {
        svc.getCharacteristic(Characteristic.On).onSet((value) => this.setSwitch(s, svc, value));
      } else if (s.kind === 'heater') {
        if (s.group === 'heating') this.setupHeatingHeater(svc);
        else this.setupHeater(svc);
      } else if (!svc.testCharacteristic(Characteristic.StatusFault)) {
        svc.addCharacteristic(Characteristic.StatusFault);
      }
      if (s.kind === 'temp') {
        svc.getCharacteristic(Characteristic.CurrentTemperature).setProps({ minValue: -50, maxValue: 100, minStep: 0.1 });
        this.eveUnits(svc);
      }
      // One history per accessory: the tile first, then a measured temperature, then a setpoint
      if (s.kind === 'heater' || s.kind === 'temp') {
        const rank = s.kind === 'heater' ? 0 : s.key === 'dhwTemperature' ? 1 : 2;
        const best = recorded.get(acc.UUID);
        if (!best || rank < best.rank) recorded.set(acc.UUID, { rank, key: s.key });
      }
      this.services[s.key] = svc;
    };

    // Hosts first: the heater tile and the heating group
    if (heater) {
      this.heaterAcc = getAcc(heater.key, heater.name);
      addItem(this.heaterAcc, heater, { primary: true });
    }
    let heatingAcc = null;
    if (heatingHeater) {
      // The heating tile hosts every other heating item, like the hot water tile
      heatingAcc = getAcc(heatingHeater.key, heatingHeater.name);
      addItem(heatingAcc, heatingHeater, { primary: true });
    } else if (useHeatingGroup) {
      heatingAcc = getAcc('heatingGroup', NAMES[this.lang].heatingGroup);
    }

    let firstHeating = true;
    for (const s of this.enabled) {
      if (s.kind === 'heater') continue;
      if (heater && groupable(s, 'hotWater')) {
        addItem(this.heaterAcc, s, { subtype: s.key });
      } else if (heatingAcc && groupable(s, 'heating')) {
        addItem(heatingAcc, s, { subtype: s.key, primary: firstHeating && !heatingHeater });
        firstHeating = false;
      } else {
        addItem(getAcc(s.key, s.name), s);
      }
    }

    this.eveItems = new Map(); // item key -> accessory UUID
    for (const [accId, { key }] of recorded) {
      if (!this.addEveHistory(this.cached.get(accId), ['temperature'])) continue;
      this.eveItems.set(key, accId);
      expected.get(accId).add(`${EVE_UUID.service}:`);
    }

    // Remove services that no longer belong to an accessory
    for (const [accId, keys] of expected) {
      const acc = this.cached.get(accId);
      for (const svc of [...acc.services]) {
        if (svc.UUID === Service.AccessoryInformation.UUID) continue;
        if (!keys.has(`${svc.UUID}:${svc.subtype || ''}`)) acc.removeService(svc);
      }
    }

    // Remove accessories that are no longer used (unchecked or moved into a group)
    for (const [id, acc] of this.cached) {
      if (keepAcc.has(id)) continue;
      if (acc.context && acc.context.roomId != null && this.roomsEnabled) continue; // handled by syncRooms
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
      this.cached.delete(id);
      this.log.info(`Removed "${acc.displayName}"`);
    }
  }

  // ---------- Room thermostat tiles ----------

  wireThermostat(roomId, svc) {
    const { Characteristic: C, Perms } = this.api.hap;
    const ro = Perms ? [Perms.PAIRED_READ, Perms.NOTIFY] : undefined;
    const rw = Perms ? [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY] : undefined;
    const S = C.TargetHeatingCoolingState;
    svc.getCharacteristic(C.TemperatureDisplayUnits).updateValue(C.TemperatureDisplayUnits.CELSIUS);
    svc.getCharacteristic(C.CurrentTemperature).setProps({ minValue: -10, maxValue: 50, minStep: 0.1 });
    const target = svc.getCharacteristic(C.TargetTemperature).setProps({ minValue: ROOM_TEMP_MIN, maxValue: ROOM_TEMP_MAX, minStep: 0.5 });
    // OFF = frost protection, HEAT = manual temperature, AUTO = back to the tado schedule
    const mode = svc.getCharacteristic(S).setProps({ validValues: [S.OFF, S.HEAT, S.AUTO] });
    if (this.wiredThermostats.has(roomId)) return;
    this.wiredThermostats.add(roomId);
    if (this.perm.roomThermostats) {
      if (rw) { target.setProps({ perms: rw }); mode.setProps({ perms: rw }); }
      target.onSet((v) => this.queueRoomTemperature(roomId, v));
      mode.onSet((v) => this.setRoomMode(roomId, v));
    } else if (ro) {
      target.setProps({ perms: ro });
      mode.setProps({ perms: ro });
    }
  }

  updateThermostat(svc, room) {
    const { Characteristic: C } = this.api.hap;
    const S = C.TargetHeatingCoolingState;
    const cur = num(get(room, 'sensorDataPoints.insideTemperature.value'));
    const hum = num(get(room, 'sensorDataPoints.humidity.percentage'));
    const tgt = num(get(room, 'setting.temperature.value'));
    const on = get(room, 'setting.power') === 'ON';
    const heating = (num(get(room, 'heatingPower.percentage')) || 0) > 0;
    if (cur !== undefined) svc.updateCharacteristic(C.CurrentTemperature, cur);
    if (hum !== undefined) svc.updateCharacteristic(C.CurrentRelativeHumidity, Math.min(100, Math.max(0, hum)));
    const pending = this.roomTimers.has(room.id); // do not undo in the Home app what is about to be sent
    // Off: the tile keeps the last setpoint, the one "Heat" goes back to
    if (on && tgt !== undefined && !pending) {
      svc.updateCharacteristic(C.TargetTemperature, Math.min(ROOM_TEMP_MAX, Math.max(ROOM_TEMP_MIN, tgt)));
    }
    if (!pending) svc.updateCharacteristic(C.TargetHeatingCoolingState, on ? S.HEAT : S.OFF);
    if (this.eveHistory) {
      this.guardEve(() => valvePosition(this.api.hap, svc)
        .updateValue(Math.min(100, Math.max(0, Math.round(num(get(room, 'heatingPower.percentage')) || 0)))));
    } else {
      // Left in Homebridge's accessory cache after the option was turned off
      const left = (svc.characteristics || []).find((c) => c.UUID === EVE_UUID.valvePosition);
      if (left) svc.removeCharacteristic(left);
    }
    svc.updateCharacteristic(C.CurrentHeatingCoolingState,
      on && heating ? C.CurrentHeatingCoolingState.HEAT : C.CurrentHeatingCoolingState.OFF);
  }

  roomTerminationBody() {
    const t = { type: this.roomTermination };
    if (this.roomTermination === 'TIMER') t.durationInSeconds = this.roomTimerMinutes * 60;
    return t;
  }

  // Every write path checks its permission itself, even when its handler is only wired with the permission
  assertPerm(...perms) {
    if (perms.some((p) => this.perm[p])) return;
    const { HapStatusError, HAPStatus } = this.api.hap;
    this.log.warn(`Change refused: needs the "${perms.join('" or "')}" permission.`);
    throw new HapStatusError(HAPStatus.READ_ONLY_CHARACTERISTIC ?? HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  roomAccessory(roomId) {
    return this.cached.get(this.api.hap.uuid.generate(`${UUID_PREFIX}-${this.homeId}-room-${roomId}`));
  }

  // One pending change per room, sent after 2 s; a newer one replaces it. send(isCurrent) returns true to read tado again.
  queueRoomChange(roomId, send) {
    this.cancelRoomChange(roomId);
    const entry = {};
    const isCurrent = () => this.roomTimers.get(roomId) === entry;
    entry.timer = setTimeout(async () => {
      let read = true;
      try {
        read = await send(isCurrent);
      } catch (e) {
        this.log.error(`Room temperature not changed: ${e.message}`);
      } finally {
        if (isCurrent()) this.roomTimers.delete(roomId);
        if (read) setTimeout(() => this.poll(), 5000);
      }
    }, 2000);
    this.roomTimers.set(roomId, entry);
  }

  cancelRoomChange(roomId) {
    const entry = this.roomTimers.get(roomId);
    if (entry) clearTimeout(entry.timer);
    this.roomTimers.delete(roomId);
  }

  async sendRoomTemperature(roomId, v) {
    await this.apiRequest('POST', `/homes/{homeId}/rooms/${encodeURIComponent(roomId)}/manualControl`, {
      setting: { power: 'ON', temperature: { value: v } },
      termination: this.roomTerminationBody(),
    });
    this.roomPower.set(roomId, 'ON');
    const acc = this.roomAccessory(roomId);
    if (acc) acc.context.lastSetpoint = v;
    this.log.info(`Room set to ${v} °C until ${this.roomTermination === 'TIMER' ? `${this.roomTimerMinutes} min` : this.roomTermination === 'MANUAL' ? 'changed again' : 'the next schedule change'}`);
  }

  // The HomeKit slider sends several values: wait until it stops, per room
  queueRoomTemperature(roomId, value) {
    this.assertPerm('roomThermostats');
    const v = roomSetpoint(value);
    this.log.info(`HomeKit asks for ${v} °C in a room (sent in 2 s if unchanged)`);
    this.queueRoomChange(roomId, async () => {
      await this.sendRoomTemperature(roomId, v);
      return true;
    });
  }

  // "Heat" turns a room that is off back on, at its last setpoint. A room already on is left alone: a scene
  // must not replace the schedule with a manual setpoint.
  queueRoomHeat(roomId) {
    if (this.roomTimers.has(roomId)) return; // a temperature is about to be sent: it turns the room on
    this.queueRoomChange(roomId, async (isCurrent) => {
      // The last reading can be old and the room changed in the tado app since: read it again
      let room;
      try {
        const rooms = await this.apiGet('/homes/{homeId}/rooms');
        room = Array.isArray(rooms) ? rooms.find((x) => x && x.id === roomId) : undefined;
        if (!room) throw new Error('room not in the answer from tado');
      } catch (e) {
        this.log.warn(`Room state not read before heating, using the last known one: ${e.message}`);
      }
      if (!isCurrent()) return false; // replaced or cancelled meanwhile
      const power = room ? get(room, 'setting.power') : this.roomPower.get(roomId);
      const { thermostat } = this.roomServices.get(roomId) || {};
      if (power !== 'OFF') {
        if (!room) return true;
        this.log.info('Room already on: nothing to change');
        this.roomTimers.delete(roomId);
        this.rememberRoom(room);
        if (thermostat) this.updateThermostat(thermostat, room);
        return false;
      }
      const last = num(get(this.roomAccessory(roomId), 'context.lastSetpoint'));
      if (last === undefined) this.log.info(`Last setpoint of the room unknown: using ${ROOM_HEAT_DEFAULT} °C`);
      const v = roomSetpoint(last ?? ROOM_HEAT_DEFAULT);
      await this.sendRoomTemperature(roomId, v);
      if (thermostat && isCurrent()) thermostat.updateCharacteristic(this.api.hap.Characteristic.TargetTemperature, v);
      return true;
    });
  }

  // Kept in the accessory cache, so that "Heat" finds the setpoint after a restart
  rememberRoom(room) {
    const power = get(room, 'setting.power');
    this.roomPower.set(room.id, power);
    const v = num(get(room, 'setting.temperature.value'));
    const acc = this.roomAccessory(room.id);
    if (acc && power === 'ON' && v !== undefined) acc.context.lastSetpoint = v;
  }

  async setRoomMode(roomId, mode) {
    const { HapStatusError, HAPStatus, Characteristic: C } = this.api.hap;
    const S = C.TargetHeatingCoolingState;
    this.assertPerm('roomThermostats');
    if (mode === S.HEAT) {
      this.queueRoomHeat(roomId);
      return;
    }
    this.cancelRoomChange(roomId); // a temperature still waiting would turn the room on again
    const path = `/homes/{homeId}/rooms/${encodeURIComponent(roomId)}/manualControl`;
    try {
      if (mode === S.AUTO) {
        await this.apiRequest('DELETE', path);
        this.roomPower.delete(roomId); // depends on the schedule
        this.log.info('Room back to the tado schedule');
      } else if (mode === S.OFF) {
        await this.apiRequest('POST', path, { setting: { power: 'OFF' }, termination: this.roomTerminationBody() });
        this.roomPower.set(roomId, 'OFF');
        this.log.info('Room heating off (frost protection)');
      }
    } catch (e) {
      this.log.error(`Room mode not changed: ${e.message}`);
      setTimeout(() => this.poll(), 1000);
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    setTimeout(() => this.poll(), 5000);
  }

  // Battery state of the room devices (valves, thermostats), at most once an hour
  async refreshDevices() {
    if (Date.now() - this.devicesFetchedAt < DEVICES_REFRESH_MS) return;
    try {
      const data = await this.apiGet('/homes/{homeId}/roomsAndDevices');
      this.lowBatteryRooms.clear();
      for (const room of (data && data.rooms) || []) {
        const devices = Array.isArray(room.devices) ? room.devices : [];
        const low = devices.some((d) => typeof d.batteryState === 'string' && d.batteryState !== 'NORMAL');
        this.lowBatteryRooms.set(room.roomId, low);
      }
      this.devicesFetchedAt = Date.now();
    } catch (e) {
      this.log.warn(`Device battery states not updated: ${e.message}`);
    }
  }

  // What a room shows in HomeKit: the items enabled for every room, minus the ones hidden for this room
  roomItems(room) {
    const items = {
      thermostat: this.roomThermostat, temperature: this.roomTemperature, humidity: this.roomHumidity, window: this.roomWindow,
    };
    const keys = [roomKey(room.id), roomKey(room.name)];
    for (const h of this.hiddenRooms) {
      // The whole entry is tried first: a room name may contain ":"
      if (keys.includes(h.key)) return {};
      if (h.items && keys.includes(h.room)) for (const item of h.items) items[item] = false;
    }
    return items;
  }

  // Hidden as a whole, or nothing left to show
  isHiddenRoom(room) {
    return !Object.values(this.roomItems(room)).some(Boolean);
  }

  // An entry that matches nothing is probably a typing error: log what was typed, so that it can be corrected.
  // Only the user's own text is logged, never the room names read from tado (personal data).
  checkHiddenRooms(rooms) {
    const keys = new Set(rooms.flatMap((r) => [roomKey(r.id), roomKey(r.name)]));
    for (const h of this.hiddenRooms) {
      if (h.warned || keys.has(h.key) || (h.items && keys.has(h.room))) continue;
      h.warned = true;
      const fr = this.lang === 'fr';
      const quote = (text) => `"${text.replace(/\p{C}/gu, ' ').slice(0, 60)}"`; // one short line, whatever was typed
      const where = fr ? `(rooms.hiddenRooms, entrée ${h.position})` : `(rooms.hiddenRooms, entry ${h.position})`;
      const accepted = `${h.choice ? 'all, ' : ''}temperature, humidity, openWindow, thermostat`;
      if (keys.has(h.room)) {
        const typed = h.unknown.map(quote).join(', ') || '""';
        this.log.warn(fr
          ? `Tado ne reconnaît pas le capteur ${typed} ${where}. Entrée ignorée. Capteurs possibles : ${accepted}.`
          : `Tado does not recognise the sensor ${typed} ${where}. Entry ignored. Possible sensors: ${accepted}.`);
      } else {
        this.log.warn(fr
          ? `Tado ne reconnaît pas la pièce ${quote(h.rawRoom)} ${where}. Vérifiez son nom dans l'app tado.`
          : `Tado does not recognise the room ${quote(h.rawRoom)} ${where}. Check its name in the tado app.`);
      }
    }
  }

  // When no enabled item reads the rooms: reads them once per start, only to list them in the settings screen.
  // Returns true when there is nothing left to try. A failure never touches the accessories.
  async readRoomList() {
    if (this.roomListTries <= 0) return true;
    this.roomListTries -= 1;
    try {
      const rooms = await this.apiGet('/homes/{homeId}/rooms');
      if (!Array.isArray(rooms)) throw new Error('unexpected answer from tado for the rooms');
      this.roomListTries = 0;
      this.updateSettingsScreen(rooms);
      return true;
    } catch (e) {
      this.log.warn(`List of rooms for the plugin settings not read: ${e.message}`);
      return this.roomListTries <= 0;
    }
  }

  // Nothing enabled, so no regular reading: this also shows the authorisation link on a new installation
  async readRoomListAlone() {
    if (await this.readRoomList() || this.authStopped) return;
    setTimeout(() => this.readRoomListAlone(), LOGIN_RETRY_MS);
  }

  // Gives the Homebridge UI a settings screen where the rooms are chosen from a list. A failure only leaves the
  // screen with a text field: it must never stop the readings.
  updateSettingsScreen(rooms) {
    const known = rooms.filter((r) => r != null && r.id != null);
    if (!known.length) return;
    try {
      const screen = buildSettingsScreen(known, (this.config.rooms || {}).hiddenRooms, this.lang);
      const text = JSON.stringify(screen);
      if (text === this.screenWritten) return;
      this.screenWritten = text; // also after a failure: one error in the log, not one per read
      if (!this.writePrivateFile(SCREEN_FILE, screen)) return;
      for (const name of fs.readdirSync(this.storage)) { // screens of the previous versions
        if (name !== SCREEN_FILE && SCREEN_FILES.test(name)) fs.unlinkSync(path.join(this.storage, name));
      }
    } catch (e) {
      this.log.warn(`Could not update the list of rooms in the settings screen: ${e.message}`);
    }
  }

  // One accessory per tado room, created from the first /rooms answer and kept in sync
  syncRooms(rooms) {
    const { Service, Characteristic: C, uuid } = this.api.hap;
    const names = NAMES[this.lang];
    const seen = new Set(); // every room of the answer, hidden ones included: they are not missing
    const known = rooms.filter((r) => r != null && r.id != null);
    if (known.length) this.checkHiddenRooms(known);

    for (const room of known) {
      const id = uuid.generate(`${UUID_PREFIX}-${this.homeId}-room-${room.id}`);
      seen.add(id);
      const items = this.roomItems(room);
      if (this.isHiddenRoom(room)) {
        const shown = this.cached.get(id);
        if (shown) {
          this.removeRoomAccessory(id, shown, room.id);
          if (this.savedHistories) delete this.savedHistories[id];
          this.log.info('Removed a room accessory (hidden in the settings)');
        }
        continue;
      }
      const roomName = String(room.name || `Room ${room.id}`).trim();

      let acc = this.cached.get(id);
      if (!acc) {
        acc = new this.api.platformAccessory(roomName, id);
        acc.context.roomId = room.id;
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
        this.cached.set(id, acc);
        this.log.info('Added a room accessory');
      }
      acc.context.roomId = room.id;
      delete acc.context.missingSince;
      this.missingReads.delete(id);
      acc.getService(Service.AccessoryInformation)
        .setCharacteristic(C.Manufacturer, 'tado (unofficial)')
        .setCharacteristic(C.Model, 'tado X room')
        .setCharacteristic(C.SerialNumber, `ROOM-${room.id}`);

      const wanted = new Set();
      const add = (type, sub, label, primary) => {
        wanted.add(`${type.UUID}:${sub}`);
        let svc = acc.getServiceById(type, sub);
        if (!svc) svc = acc.addService(type, label, sub);
        if (!svc.testCharacteristic(C.ConfiguredName)) svc.addCharacteristic(C.ConfiguredName);
        svc.setCharacteristic(C.Name, label).setCharacteristic(C.ConfiguredName, label);
        if (!svc.testCharacteristic(C.StatusFault)) svc.addCharacteristic(C.StatusFault);
        if (this.roomBattery && !svc.testCharacteristic(C.StatusLowBattery)) svc.addCharacteristic(C.StatusLowBattery);
        if (primary && typeof svc.setPrimaryService === 'function') svc.setPrimaryService(true);
        return svc;
      };
      const entry = {};
      if (items.thermostat) {
        wanted.add(`${Service.Thermostat.UUID}:thermostat`);
        let t = acc.getServiceById(Service.Thermostat, 'thermostat');
        if (!t) t = acc.addService(Service.Thermostat, roomName, 'thermostat');
        if (typeof t.setPrimaryService === 'function') t.setPrimaryService(true);
        this.wireThermostat(room.id, t);
        entry.thermostat = t;
      } else {
        this.wiredThermostats.delete(room.id); // its service is removed below: wire a new one if it comes back
      }
      if (items.temperature) {
        entry.temperature = add(Service.TemperatureSensor, 'temperature', names.roomTemperature, !items.thermostat);
        entry.temperature.getCharacteristic(C.CurrentTemperature).setProps({ minValue: -50, maxValue: 100, minStep: 0.1 });
        this.eveUnits(entry.temperature);
      }
      if (items.humidity) entry.humidity = add(Service.HumiditySensor, 'humidity', names.roomHumidity, !items.thermostat && !items.temperature);
      if (items.window) entry.window = add(Service.ContactSensor, 'openWindow', names.roomWindow, !items.thermostat && !items.temperature && !items.humidity);
      const fields = [
        ...(entry.temperature || entry.thermostat ? ['temperature'] : []),
        ...(entry.humidity || entry.thermostat ? ['humidity'] : []),
        ...(entry.thermostat ? ['valve', 'target'] : []),
      ];
      if (fields.length && this.addEveHistory(acc, fields)) wanted.add(`${EVE_UUID.service}:`);
      for (const svc of [...acc.services]) {
        if (svc.UUID === Service.AccessoryInformation.UUID) continue;
        if (!wanted.has(`${svc.UUID}:${svc.subtype || ''}`)) acc.removeService(svc);
      }
      this.roomServices.set(room.id, entry);

      const offline = get(room, 'connection.state') !== 'CONNECTED';
      const hum = num(get(room, 'sensorDataPoints.humidity.percentage'));
      const temp = num(get(room, 'sensorDataPoints.insideTemperature.value'));
      if (!offline) {
        this.sampleEve(id, {
          temperature: temp,
          humidity: hum,
          valve: num(get(room, 'heatingPower.percentage')),
          target: get(room, 'setting.power') === 'ON' ? num(get(room, 'setting.temperature.value')) : undefined,
        });
      }
      if (entry.temperature) {
        entry.temperature.updateCharacteristic(C.StatusFault, offline || temp === undefined ? 1 : 0);
        if (temp !== undefined) entry.temperature.updateCharacteristic(C.CurrentTemperature, temp);
      }
      if (entry.humidity) {
        entry.humidity.updateCharacteristic(C.StatusFault, offline || hum === undefined ? 1 : 0);
        if (hum !== undefined) entry.humidity.updateCharacteristic(C.CurrentRelativeHumidity, Math.min(100, Math.max(0, hum)));
      }
      if (this.roomBattery) {
        // tado only reports NORMAL / not normal: shown as HomeKit's low battery status, no fake percentage
        const low = this.lowBatteryRooms.get(room.id) === true ? 1 : 0;
        for (const svc of [entry.temperature, entry.humidity, entry.window]) if (svc) svc.updateCharacteristic(C.StatusLowBattery, low);
      }
      if (entry.thermostat) {
        this.rememberRoom(room);
        this.updateThermostat(entry.thermostat, room);
      }
      if (entry.window) {
        entry.window.updateCharacteristic(C.StatusFault, offline ? 1 : 0);
        // Contact open = window open (tado open window detection)
        entry.window.updateCharacteristic(C.ContactSensorState, room.openWindow != null ? 1 : 0);
      }
    }

    const emptyAnswer = seen.size === 0;
    if (emptyAnswer && !this.emptyRoomsWarned) this.log.warn('tado answered with no room at all: existing room accessories are kept, with a fault.');
    this.emptyRoomsWarned = emptyAnswer;
    for (const [id, acc] of this.cached) {
      if (acc.context && acc.context.roomId != null && !seen.has(id)) this.roomMissing(id, acc, emptyAnswer);
    }
  }

  // A room is not in tado's answer: deleted by the user, or an incomplete answer. Show a fault and wait before removing it.
  roomMissing(id, acc, emptyAnswer) {
    const { Characteristic: C, uuid } = this.api.hap;
    const { roomId } = acc.context;
    const otherHome = id !== uuid.generate(`${UUID_PREFIX}-${this.homeId}-room-${roomId}`); // homeId was changed
    if (!otherHome) {
      // An empty answer proves nothing (a tado X home has at least one room): it never removes, nor counts
      const reads = (this.missingReads.get(id) || 0) + (emptyAnswer ? 0 : 1);
      this.missingReads.set(id, reads);
      const now = Date.now();
      // Kept in the accessory cache, so that restarts do not start the delay again
      if (!emptyAnswer && !(acc.context.missingSince <= now)) acc.context.missingSince = now;
      if (emptyAnswer || reads < ROOM_MISSING_READS || now - acc.context.missingSince < ROOM_MISSING_MS) {
        if (!emptyAnswer && reads === 1) {
          this.log.warn(`A room is missing from tado's answer: its accessory is kept, with a fault, and removed if this lasts ${ROOM_MISSING_MS / 3600000} h.`);
        }
        for (const svc of acc.services) if (svc.testCharacteristic(C.StatusFault)) svc.updateCharacteristic(C.StatusFault, 1);
        return;
      }
    }
    this.removeRoomAccessory(id, acc, otherHome ? undefined : roomId);
    this.log.info(otherHome ? 'Removed a room accessory (from another tado home)' : 'Removed a room accessory (room no longer in tado)');
  }

  // roomId is left out for a room of another home: the same id may be used by a room of this one
  removeRoomAccessory(id, acc, roomId) {
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
    this.cached.delete(id);
    this.histories.delete(id);
    this.missingReads.delete(id);
    if (roomId === undefined) return;
    this.roomServices.delete(roomId);
    this.wiredThermostats.delete(roomId); // wired again if the room comes back
  }

  // Short room summary for the log, without room names
  roomSummary(allRooms) {
    const rooms = allRooms.filter((r) => r != null && !this.isHiddenRoom(r));
    if (!rooms.length) return null;
    const showing = (item) => rooms.filter((r) => this.roomItems(r)[item]);
    const parts = [];
    if (this.roomTemperature) {
      const t = showing('temperature').map((r) => num(get(r, 'sensorDataPoints.insideTemperature.value'))).filter((x) => x !== undefined);
      if (t.length) parts.push(`temperature ${Math.min(...t)}-${Math.max(...t)} °C`);
    }
    if (this.roomHumidity) {
      const h = showing('humidity').map((r) => num(get(r, 'sensorDataPoints.humidity.percentage'))).filter((x) => x !== undefined);
      if (h.length) parts.push(`humidity ${Math.min(...h)}-${Math.max(...h)} %`);
    }
    if (this.roomWindow) parts.push(`open windows ${showing('window').filter((r) => r.openWindow != null).length}`);
    if (this.roomThermostat) parts.push(`heating ${showing('thermostat').filter((r) => (num(get(r, 'heatingPower.percentage')) || 0) > 0).length}`);
    if (this.roomBattery) parts.push(`low batteries ${rooms.filter((r) => this.lowBatteryRooms.get(r.id) === true).length}`);
    return parts.length ? `Rooms=${rooms.length} (${parts.join(', ')})` : null;
  }

  // ---------- Reading ----------

  // Only one read at a time; a read requested meanwhile runs once right after
  async poll() {
    if (this.polling) {
      this.pollQueued = true;
      return;
    }
    this.polling = true;
    try {
      do {
        this.pollQueued = false;
        await this.pollOnce();
      } while (this.pollQueued);
    } catch (e) {
      // pollOnce handles API errors itself; anything else must be logged, never left unhandled (timers call poll)
      this.log.error(`Unexpected error while reading tado: ${e && e.stack ? e.stack : e}`);
      try { this.setAllFault(true); } catch { /* keep going */ }
    } finally {
      this.polling = false;
    }
  }

  callsPerPoll() {
    return Math.max(1, (this.needsHeatPump ? 1 : 0) + (this.needsRooms ? 1 : 0));
  }

  async pollOnce() {
    let data = {};
    try {
      if (this.needsHeatPump && !this.noHeatPump) {
        try {
          data = await this.apiGet(ENDPOINT);
          this.heatPump404 = 0;
        } catch (e) {
          if (!/HTTP 404/.test(e.message)) throw e;
          // 3 answers "not found" in a row: no Heat Pump Optimizer X here. Stop asking, keep the room items working.
          this.heatPump404 += 1;
          if (this.heatPump404 >= HEAT_PUMP_404_LIMIT) {
            this.noHeatPump = true;
            this.log.warn(`No Heat Pump Optimizer X found in this tado home (${HEAT_PUMP_404_LIMIT} answers "not found" in a row): `
              + 'hot water and heat pump heating items are stopped until Homebridge restarts. Turn them off in the plugin '
              + 'settings if you have none; room items keep working.');
          } else {
            this.log.warn(`tado answered "not found" for the Heat Pump Optimizer X (${this.heatPump404}/${HEAT_PUMP_404_LIMIT}).`);
          }
        }
      }
      if (this.needsRooms) {
        data._rooms = await this.apiGet('/homes/{homeId}/rooms');
        if (!Array.isArray(data._rooms)) throw new Error('unexpected answer from tado for the rooms');
      }
    } catch (e) {
      this.log.error(`Read failed: ${e.message}`);
      this.setAllFault(true);
      return;
    }


    const offline = this.needsHeatPump && !this.noHeatPump && get(data, 'connection.state') !== 'CONNECTED';
    if (offline) this.log.warn('tado reports the Heat Pump Optimizer X as offline.');

    const summary = [];
    for (const s of this.enabled) {
      const value = s.read(data, this);
      this.update(s, this.services[s.key], value, offline);
      if (!offline && value !== undefined && this.eveItems && this.eveItems.has(s.key)) {
        this.sampleEve(this.eveItems.get(s.key), { temperature: s.kind === 'heater' ? value.current : value });
      }
      const shown = value === undefined ? '?'
        : s.kind === 'heater' ? `${value.current}°/${value.setpoint}° ${value.off ? 'off' : value.heating ? 'heating' : 'idle'}`
          : value;
      summary.push(`${s.name}=${shown}`);
    }
    if (Array.isArray(data._rooms)) this.updateSettingsScreen(data._rooms);
    if (this.roomsEnabled && Array.isArray(data._rooms)) {
      if (this.roomBattery) await this.refreshDevices();
      this.syncRooms(data._rooms);
      const rs = this.roomSummary(data._rooms);
      if (rs) summary.push(rs);
    }
    if (!this.needsRooms) await this.readRoomList();
    this.recordEveHistory();
    const line = summary.join(' | ');
    const changed = line !== this.lastSummary;
    this.lastSummary = line;
    if (this.logReadings === 'all' || (this.logReadings === 'changes' && changed)) this.log.info(line);
    else this.log.debug(line);
  }

  update(s, svc, value, offline) {
    const { Characteristic } = this.api.hap;
    if (s.kind === 'switch') {
      if (value !== undefined) svc.updateCharacteristic(Characteristic.On, !!value);
      return;
    }
    if (s.kind === 'heater') {
      if (value && s.group === 'heating') this.updateHeatingHeater(svc, value);
      else if (value) this.updateHeater(svc, value);
      return;
    }
    if (value === undefined) {
      svc.updateCharacteristic(Characteristic.StatusFault, 1);
      return;
    }
    svc.updateCharacteristic(Characteristic.StatusFault, offline ? 1 : 0);

    if (s.kind === 'temp') {
      svc.updateCharacteristic(Characteristic.CurrentTemperature, value);
    } else if (s.kind === 'flag') {
      svc.updateCharacteristic(Characteristic.OccupancyDetected, value ? 1 : 0);
    } else if (s.kind === 'contact') {
      // Contact "closed" = condition true (e.g. tank full)
      svc.updateCharacteristic(Characteristic.ContactSensorState, value ? 0 : 1);
    }
  }

  setAllFault(fault) {
    const { Characteristic } = this.api.hap;
    for (const entry of this.roomServices.values()) {
      for (const svc of [entry.temperature, entry.humidity, entry.window]) if (svc) svc.updateCharacteristic(Characteristic.StatusFault, fault ? 1 : 0);
    }
    for (const s of this.enabled) {
      const svc = this.services[s.key];
      if (svc && s.kind !== 'switch' && s.kind !== 'heater') svc.updateCharacteristic(Characteristic.StatusFault, fault ? 1 : 0);
    }
  }

  // ---------- Eve history ----------

  // The history is a bonus: whatever goes wrong with it is logged once and stays away from the readings
  // (once per accessory when accId is given)
  guardEve(fn, fallback, accId = '') {
    try {
      return fn();
    } catch (e) {
      // Warn again when the error changes, or at most once an hour for the same error
      this.eveWarned ??= new Map();
      const last = this.eveWarned.get(accId);
      const msg = String(e && e.message);
      if (!last || last.msg !== msg || Date.now() - last.at >= EVE_WARN_MS) {
        const repeated = last && last.msg === msg ? ` (${last.count + 1} times since the last warning)` : '';
        this.log.warn(`Eve history problem${accId ? ' on one accessory, the others' : ', the rest of the plugin'} `
          + `${accId ? 'and the readings are' : 'is'} not affected: ${msg}${repeated}`);
        this.eveWarned.set(accId, { msg, at: Date.now(), count: 0 });
      } else {
        last.count += 1;
      }
      return fallback;
    }
  }

  loadEveHistory() {
    const file = path.join(this.storage, EVE_FILE);
    this.savedHistories = {};
    this.eveSavedAt = Date.now();
    if (!this.eveHistory) {
      // Option off: do not leave readings of the home on the disk
      fs.rmSync(file, { force: true });
      for (const old of this.oldEveFiles()) fs.rmSync(old, { force: true });
      return;
    }
    if (!fs.existsSync(file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data || !data.accessories || typeof data.accessories !== 'object') throw new Error('unexpected content');
      this.savedHistories = data.accessories;
    } catch (e) {
      this.keepOldEveHistory(`${EVE_FILE} cannot be read (${e.message})`);
    }
  }

  oldEveFiles() {
    return Array.from({ length: EVE_OLD_MAX }, (_, i) => path.join(this.storage, EVE_FILE.replace('.json', `.old-${i + 1}.json`)));
  }

  // The history starts again: copy the file before it is overwritten, so that it can be recovered.
  // Earlier copies are never replaced, they may be the good ones.
  keepOldEveHistory(reason) {
    const free = this.oldEveFiles().find((f) => !fs.existsSync(f));
    let kept = `not copied, there are already ${EVE_OLD_MAX} copies (${EVE_FILE.replace('.json', '.old-*.json')})`;
    if (free) {
      try {
        fs.copyFileSync(path.join(this.storage, EVE_FILE), free, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(free, 0o600);
        kept = `kept in ${path.basename(free)}`;
      } catch (e) {
        kept = `could not be copied (${e.message})`;
      }
    }
    this.log.warn(`${reason}: the Eve history starts again from now. The previous one is ${kept}.`);
  }

  saveEveHistory() {
    if (!this.eveHistory) return;
    const accessories = {};
    // Not published yet (tado not read since the start): keep what was on the disk
    for (const [id, saved] of Object.entries(this.savedHistories)) if (this.cached.has(id)) accessories[id] = saved;
    for (const [id, { history }] of this.histories) if (this.cached.has(id)) accessories[id] = history;
    this.eveSavedAt = Date.now();
    this.writePrivateFile(EVE_FILE, { version: 1, accessories });
  }

  // Returns true when the accessory has a history service
  addEveHistory(acc, fields) {
    if (!this.eveHistory) return false;
    return this.guardEve(() => {
      const known = this.histories.get(acc.UUID);
      if (known) return true;
      const history = new EveHistory(fields, this.savedHistories[acc.UUID]);
      if (history.rejected && !this.eveRejected) {
        this.eveRejected = true; // one copy per start: it holds every accessory
        this.keepOldEveHistory(`${EVE_FILE} is damaged, or the clock of this machine is wrong (more than an hour late)`);
      }
      const publish = attachHistory(this.api.hap, acc, history, (fn, fallback) => this.guardEve(fn, fallback, acc.UUID));
      this.histories.set(acc.UUID, { history, publish });
      return true;
    }, false, acc.UUID);
  }

  sampleEve(accId, values) {
    const h = this.histories.get(accId);
    if (h) h.history.sample(values);
  }

  recordEveHistory() {
    if (!this.eveHistory) return;
    this.guardEve(() => this.checkEveClock());
    // A reading may be repeated until the next two reads failed
    const maxAge = 2 * this.pollSeconds * 1000 + EVE_TICK_MS;
    // Each accessory on its own: a problem with one does not stop the others, nor the backup on disk
    for (const [id, { history, publish }] of this.histories) {
      this.guardEve(() => { if (history.record(maxAge)) publish(); }, undefined, id);
    }
    this.guardEve(() => {
      // The clock may have gone back: do not wait for it to catch up
      if (Math.abs(Date.now() - this.eveSavedAt) >= EVE_SAVE_MS) this.saveEveHistory();
    });
  }

  // The clock went back by more than an hour while running: keep a copy, then start again
  checkEveClock() {
    const ahead = [...this.histories.values()].filter(({ history }) => history.isAhead());
    if (!ahead.length) return;
    this.saveEveHistory();
    this.keepOldEveHistory('The clock of this machine went back by more than an hour');
    for (const { history } of ahead) history.reset(Math.round(Date.now() / 1000));
  }

  // Eve needs the display unit on a temperature sensor to draw its graph
  eveUnits(svc) {
    if (!this.eveHistory) return;
    const { TemperatureDisplayUnits: U } = this.api.hap.Characteristic;
    if (!svc.testCharacteristic(U)) svc.addCharacteristic(U);
    svc.getCharacteristic(U).updateValue(U.CELSIUS);
  }

  // ---------- Hot water heater tile ----------

  // ---------- Heat pump heating tile ----------

  // Temperature shown on the heating tile, chosen with heating.heater.temperatureSource:
  // "average" (default) of the rooms, "room" = one reference room, "setpoint" = the setpoint itself.
  // Fallbacks: room offline or not found -> average; no tado room at all -> setpoint.
  heatingTemperature(rooms, setpoint) {
    const cfg = ((this.config.heating || {}).heater || {});
    const ref = String(cfg.referenceRoom || '').trim().toLowerCase();
    const source = ['average', 'room', 'setpoint'].includes(cfg.temperatureSource)
      ? cfg.temperatureSource
      : (ref ? 'room' : 'average'); // older configs: a reference room alone meant "room"
    if (source === 'setpoint') return { value: setpoint, source: 'setpoint' };

    const list = Array.isArray(rooms) ? rooms : [];
    const temp = (r) => num(get(r, 'sensorDataPoints.insideTemperature.value'));
    const ok = (r) => get(r, 'connection.state') === 'CONNECTED' && temp(r) !== undefined;
    if (source === 'room') {
      const room = ref && list.find((r) => String(r.name || '').trim().toLowerCase() === ref || String(r.id) === ref);
      if (room && ok(room)) return { value: temp(room), source: 'room' };
      if (!this.warnedRef) {
        this.log.warn(ref
          ? 'Reference room for the heating tile not found or offline: using the average of the rooms.'
          : '"temperatureSource" is "room" but no reference room is set: using the average of the rooms.');
        this.warnedRef = true;
      }
    }
    const temps = list.filter(ok).map(temp);
    if (temps.length) return { value: Math.round((temps.reduce((a, b) => a + b, 0) / temps.length) * 10) / 10, source: 'average' };
    if (!this.warnedNoRoom) {
      this.log.warn('No tado room temperature available: the heating tile shows the setpoint as its temperature.');
      this.warnedNoRoom = true;
    }
    return { value: setpoint, source: 'setpoint' };
  }

  // Sets the setpoint range of a tile without HAP warnings: HomeKit's default range is 0-25 °C, and the
  // value (0 on a new tile) must stay valid at each step. A cached value already in range is kept.
  thresholdRange(svc, min, max, step) {
    const { Characteristic: C } = this.api.hap;
    const c = svc.getCharacteristic(C.HeatingThresholdTemperature);
    const inRange = typeof c.value === 'number' && c.value >= min && c.value <= max;
    c.setProps({ maxValue: Math.max(max, Number(c.props && c.props.maxValue) || 0), minStep: step });
    if (!inRange) c.updateValue(min);
    return c.setProps({ minValue: min, maxValue: max, minStep: step });
  }

  setupHeatingHeater(svc) {
    const { Characteristic: C, Perms } = this.api.hap;
    const ro = Perms ? [Perms.PAIRED_READ, Perms.NOTIFY] : undefined;
    const rw = Perms ? [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY] : undefined;
    // The value first, then the props: HAP checks the current value against new props (debug log otherwise)
    svc.getCharacteristic(C.TargetHeaterCoolerState)
      .updateValue(C.TargetHeaterCoolerState.HEAT)
      .setProps({ validValues: [C.TargetHeaterCoolerState.HEAT] });
    svc.getCharacteristic(C.CurrentTemperature).setProps({ minValue: -10, maxValue: 50, minStep: 0.1 });
    // tado capability for heat pump heating: 4-35 °C, step 0.5
    const threshold = this.thresholdRange(svc, 4, 35, 0.5);
    const active = svc.getCharacteristic(C.Active);
    if (this.perm.heatingControl) {
      if (rw) { threshold.setProps({ perms: rw }); active.setProps({ perms: rw }); }
      threshold.onSet((v) => this.queueHeatingSetpoint(v));
      active.onSet((v) => this.setHeatingPower(v === C.Active.ACTIVE));
    } else if (ro) {
      threshold.setProps({ perms: ro });
      active.setProps({ perms: ro });
    }
  }

  updateHeatingHeater(svc, v) {
    const { Characteristic: C } = this.api.hap;
    svc.updateCharacteristic(C.Active, v.off ? C.Active.INACTIVE : C.Active.ACTIVE);
    svc.updateCharacteristic(C.CurrentHeaterCoolerState,
      v.off ? C.CurrentHeaterCoolerState.INACTIVE
        : v.heating ? C.CurrentHeaterCoolerState.HEATING : C.CurrentHeaterCoolerState.IDLE);
    if (v.current !== undefined) svc.updateCharacteristic(C.CurrentTemperature, v.current);
    if (v.setpoint !== undefined && this.pendingHeatingSetpoint == null) {
      svc.updateCharacteristic(C.HeatingThresholdTemperature, Math.min(35, Math.max(4, v.setpoint)));
    }
  }

  heatingTermination() {
    const cfg = ((this.config.heating || {}).heater || {});
    const type = TERMINATIONS.includes(cfg.termination) ? cfg.termination : 'NEXT_TIME_BLOCK';
    const t = { type };
    if (type === 'TIMER') t.durationInSeconds = Math.min(1440, Math.max(5, Number(cfg.timerMinutes) || 60)) * 60;
    return t;
  }

  // Same call as the tado web app: manual heating setpoint, until the next schedule change by default
  queueHeatingSetpoint(value) {
    this.assertPerm('heatingControl');
    const v = Math.round(Math.min(35, Math.max(4, value)) * 2) / 2;
    this.log.info(`HomeKit asks for a heating setpoint of ${v} °C (sent in 2 s if unchanged)`);
    this.pendingHeatingSetpoint = v;
    clearTimeout(this.heatingTimer);
    this.heatingTimer = setTimeout(async () => {
      try {
        await this.apiRequest('POST', '/homes/{homeId}/heatPump/heating/manualControl', {
          setting: { power: 'ON', temperature: { value: v, valueRaw: v, precision: 0.5 } },
          termination: this.heatingTermination(),
        });
        this.log.info(`Heating setpoint: ${v} °C (${this.heatingTermination().type})`);
      } catch (e) {
        this.log.error(`Heating setpoint not changed: ${e.message}`);
      } finally {
        this.pendingHeatingSetpoint = null;
        setTimeout(() => this.poll(), 5000);
      }
    }, 2000);
  }

  // ON = back to the schedule (cancels the manual setpoint), OFF = heating off until the next block
  async setHeatingPower(on) {
    const { HapStatusError, HAPStatus } = this.api.hap;
    this.assertPerm('heatingControl');
    try {
      if (on) {
        await this.apiRequest('DELETE', '/homes/{homeId}/heatPump/heating/manualControl');
        this.log.info('Heating back to the tado schedule');
      } else {
        await this.apiRequest('POST', '/homes/{homeId}/heatPump/heating/manualControl', {
          setting: { power: 'OFF' }, termination: this.heatingTermination(),
        });
        this.log.info(`Heating off (${this.heatingTermination().type})`);
      }
    } catch (e) {
      this.log.error(`Heating not changed: ${e.message}`);
      setTimeout(() => this.poll(), 1000);
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    setTimeout(() => this.poll(), 5000);
  }

  setupHeater(svc) {
    const { Characteristic: C, Perms } = this.api.hap;
    const readOnly = Perms ? [Perms.PAIRED_READ, Perms.NOTIFY] : undefined;
    const readWrite = Perms ? [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY] : undefined;

    // The value first, then the props: HAP checks the current value against new props (debug log otherwise)
    svc.getCharacteristic(C.TargetHeaterCoolerState)
      .updateValue(C.TargetHeaterCoolerState.HEAT)
      .setProps({ validValues: [C.TargetHeaterCoolerState.HEAT] });
    svc.getCharacteristic(C.CurrentTemperature).setProps({ minValue: 0, maxValue: 100, minStep: 0.1 });

    const threshold = this.thresholdRange(svc, this.setpointMin, SETPOINT_MAX, 1);
    const active = svc.getCharacteristic(C.Active);

    // Permissions are kept in Homebridge's accessory cache, so they are always set explicitly:
    // a tile once created read-only must become writable when the permission is granted, and back.
    if (this.perm.hotWaterSetpoint) {
      if (readWrite) threshold.setProps({ perms: readWrite });
      threshold.onSet((v) => this.queueSetpoint(v));
    } else if (readOnly) {
      threshold.setProps({ perms: readOnly });
    }
    if (this.perm.hotWaterTilePower) {
      if (readWrite) active.setProps({ perms: readWrite });
      active.onSet((v) => this.setSwitch(
        { ...SENSORS.dhwPowerSwitch, perm: 'hotWaterTilePower', name: 'Hot water (on/off)' }, svc, v === C.Active.ACTIVE));
    } else if (readOnly) {
      active.setProps({ perms: readOnly });
    }
  }

  updateHeater(svc, v) {
    const { Characteristic: C } = this.api.hap;
    this.heaterState = v;
    svc.updateCharacteristic(C.Active, v.off ? C.Active.INACTIVE : C.Active.ACTIVE);
    svc.updateCharacteristic(C.CurrentHeaterCoolerState,
      v.off ? C.CurrentHeaterCoolerState.INACTIVE
        : v.heating ? C.CurrentHeaterCoolerState.HEATING : C.CurrentHeaterCoolerState.IDLE);
    if (v.current !== undefined) svc.updateCharacteristic(C.CurrentTemperature, v.current);
    if (v.setpoint !== undefined && this.pendingSetpoint == null) {
      if (v.setpoint < this.setpointMin) {
        this.log.warn(`Current hot water setpoint (${v.setpoint} °C) is below minSetpoint (${this.setpointMin} °C); HomeKit shows ${this.setpointMin} °C.`);
      }
      svc.updateCharacteristic(C.HeatingThresholdTemperature, Math.min(SETPOINT_MAX, Math.max(this.setpointMin, v.setpoint)));
    }
  }

  // The HomeKit slider sends several values: wait until it stops
  queueSetpoint(value) {
    this.assertPerm('hotWaterSetpoint');
    this.log.info(`HomeKit asks for a hot water setpoint of ${value} °C (sent in 2 s if unchanged)`);
    const v = Math.round(value);
    this.pendingSetpoint = v;
    clearTimeout(this.setpointTimer);
    const timer = setTimeout(() => {
      // One write at a time: a new value waits for the previous write to finish
      this.setpointChain = (this.setpointChain || Promise.resolve())
        .then(() => this.writeSetpoint(v))
        .catch((e) => this.log.error(`Hot water setpoint not changed: ${e.message}`))
        .finally(() => {
          // A newer value asked meanwhile stays pending
          if (this.setpointTimer === timer) this.pendingSetpoint = null;
          setTimeout(() => this.poll(), 5000);
        });
    }, 2000);
    this.setpointTimer = timer;
  }

  // tado changes the setpoint by receiving the whole weekly hot water schedule back
  async writeSetpoint(value) {
    if (!this.perm.hotWaterSetpoint) throw new Error('changing the setpoint is not allowed (hotWater.heater.setpointWritable)');
    if (!Number.isInteger(value) || value < this.setpointMin || value > SETPOINT_MAX) {
      throw new Error(`${value} °C is outside the allowed range ${this.setpointMin}-${SETPOINT_MAX} °C`);
    }

    const mode = this.config.hotWater?.heater?.setpointEdit === 'target' ? 'target' : 'current';
    const dhw = await this.apiGet('/homes/{homeId}/heatPump/domesticHotWater');
    const schedule = dhw && dhw.schedule;

    const problems = validateSchedule(schedule);
    if (problems.length) throw new Error(`unexpected schedule format, nothing sent (${problems.join('; ')})`);

    // Keep a copy of the schedule as it was, to restore it by hand if needed
    this.writePrivateFile(SCHEDULE_BACKUP_FILE, { savedAt: new Date().toISOString(), schedule });

    let blockType = 'TARGET';
    if (mode === 'current') {
      // The last reading can be old: read the current block (normal or reduced) again just before writing
      const hp = await this.apiGet(ENDPOINT);
      const type = get(hp, 'domesticHotWater.currentBlockSetpoint.setpointType');
      if (type !== 'TARGET' && type !== 'FALLBACK') throw new Error('current hot water block unknown, nothing sent');
      blockType = type;
    }
    const field = blockType === 'FALLBACK' ? 'fallbackSetpointValue' : 'targetSetpointValue';
    const before = schedule[field].value;
    const updated = { ...schedule, [field]: { valueType: 'TEMPERATURE_C', value: String(value) } };

    await this.apiRequest('PUT', '/homes/{homeId}/heatPump/domesticHotWater/schedule', updated);
    this.log.info(`Hot water setpoint (${blockType === 'FALLBACK' ? 'reduced' : 'normal'}): ${before} -> ${value} °C`);
  }

  // ---------- Commands ----------

  async setSwitch(s, svc, value) {
    const { HapStatusError, HAPStatus } = this.api.hap;
    if (!s.perm) throw new HapStatusError(HAPStatus.READ_ONLY_CHARACTERISTIC ?? HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    this.assertPerm(s.perm);
    const action = value ? s.on : s.off;
    this.log.info(`${s.name} -> ${value ? 'ON' : 'OFF'}${!value && s.offWarning ? ` (${s.offWarning})` : ''}`);
    try {
      await this.apiRequest(action.method, action.path);
    } catch (e) {
      this.log.error(`${s.name}: command refused (${e.message})`);
      // Put the switch back in its real state
      setTimeout(() => this.poll(), 1000);
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    // Read the state again a few seconds later to confirm
    clearTimeout(this.confirmTimer);
    this.confirmTimer = setTimeout(() => this.poll(), 5000);
  }

  // ---------- tado API ----------

  apiGet(endpoint) {
    return this.apiRequest('GET', endpoint);
  }

  async apiRequest(method, endpoint, body = undefined, retried = false) {
    this.checkWriteAllowed(method, endpoint);
    this.checkQuota(method);
    await this.ensureToken();
    const url = `${API_BASE}${endpoint.replace('{homeId}', encodeURIComponent(this.homeId))}?ngsw-bypass=true`;

    this.countCall();
    const res = await tadoFetch(url, {
      method,
      headers: { Authorization: `Bearer ${this.accessToken}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      redirect: 'error', // never send the token to another address
    });

    this.readRateLimit(res.headers.get('ratelimit'));

    if (res.status === 401 && !retried) {
      this.accessToken = null;
      return this.apiRequest(method, endpoint, body, true);
    }
    if (res.status === 429) {
      if (this.quotaPausedUntil < Date.now()) this.quotaPausedUntil = Date.now() + 60 * 60 * 1000;
      this.saveQuota();
      throw new Error('tado quota exhausted (HTTP 429)');
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${method} ${endpoint}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  // Last line of defence: a call that changes something must match a known endpoint and a granted permission
  checkWriteAllowed(method, endpoint) {
    if (method === 'GET') return;
    const rule = WRITE_ENDPOINTS.find((r) => r.methods.includes(method) && r.path.test(endpoint));
    if (!rule || !rule.perms.some((p) => this.perm[p])) {
      throw new Error(`write refused: ${method} ${endpoint} is not allowed by the configured permissions`);
    }
  }

  // Hard limit: no call once the local budget or tado's remaining quota is used up.
  // Commands (non-GET) may use the last few requests kept in reserve.
  checkQuota(method) {
    const today = new Date().toDateString();
    // tado's refill time when known (ratelimit header), otherwise local midnight
    const refilled = this.quotaResetAt ? Date.now() >= this.quotaResetAt : today !== this.callsDay;
    if (refilled) {
      this.callsDay = today;
      this.callsToday = 0;
      this.quotaResetAt = 0;
      this.saveQuota();
    }
    const isRead = method === 'GET';
    if (Date.now() < this.quotaPausedUntil && isRead) {
      throw new Error(`paused until ${new Date(this.quotaPausedUntil).toLocaleTimeString()} to protect the tado quota`);
    }
    const limit = isRead ? this.dailyLimit - QUOTA_RESERVE : this.dailyLimit;
    if (this.callsToday >= limit) {
      throw new Error(`dailyCallLimit reached (${this.callsToday}/${this.dailyLimit}), no call sent`);
    }
  }

  capWait(at) {
    return at > 0 ? Math.min(at, Date.now() + QUOTA_MAX_WAIT_MS) : 0;
  }

  loadQuota() {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.storage, QUOTA_FILE), 'utf8')) || {};
    } catch {
      return {};
    }
  }

  saveQuota() {
    this.writePrivateFile(QUOTA_FILE, {
      day: this.callsDay, count: this.callsToday, resetAt: this.quotaResetAt,
      pausedUntil: this.quotaPausedUntil, starts: this.recentStarts,
    });
  }

  // Records this start; after a few starts in a short time (restart loop), returns a growing delay
  startDelay() {
    this.recentStarts = [...this.recentStarts.filter((t) => Date.now() - t < CRASH_WINDOW_MS), Date.now()];
    this.saveQuota();
    const extra = this.recentStarts.length - CRASH_FREE_STARTS;
    return extra > 0 ? Math.min(CRASH_MAX_DELAY_MS, 60000 * 2 ** (extra - 1)) : 0;
  }

  countCall() {
    this.callsToday += 1;
    this.saveQuota();
    this.log.debug(`API calls today: ${this.callsToday}/${this.dailyLimit}`);
  }

  // tado header: ratelimit: "perday";r=<remaining>;t=<seconds until refill>
  readRateLimit(header) {
    if (!header) return;
    this.log.debug(`ratelimit: ${header}`);
    const r = Number((/r=(\d+)/.exec(header) || [])[1]);
    const t = Number((/t=(\d+)/.exec(header) || [])[1]);
    if (Number.isFinite(t) && t > 0) this.quotaResetAt = this.capWait(Date.now() + t * 1000);
    if (Number.isFinite(r) && r <= QUOTA_RESERVE) {
      const wait = Math.min(QUOTA_MAX_WAIT_MS, Number.isFinite(t) && t > 0 ? t * 1000 : 60 * 60 * 1000);
      this.quotaPausedUntil = Date.now() + wait;
      this.saveQuota();
      this.log.warn(`tado reports ${r} request(s) left: reads paused for ${Math.round(wait / 60000)} min.`);
    }
  }

  // Single shared token refresh: concurrent callers wait for the same promise.
  // Needed because tado rotates refresh tokens: two parallel refreshes would invalidate each other.
  ensureToken() {
    if (this.accessToken && Date.now() < this.accessTokenExpiry - 30000) return Promise.resolve();
    if (!this.tokenPromise) {
      this.tokenPromise = this.obtainToken().finally(() => { this.tokenPromise = null; });
    }
    return this.tokenPromise;
  }

  async obtainToken() {
    if (this.refreshToken) {
      if (Date.now() < (this.refreshRetryAt || 0)) {
        throw new Error(`token refresh paused after ${this.refreshFailures} failure(s), next try at ${new Date(this.refreshRetryAt).toLocaleTimeString()}`);
      }
      try {
        const tok = await this.oauthPost('token', {
          client_id: CLIENT_ID,
          grant_type: 'refresh_token',
          refresh_token: this.refreshToken,
        });
        this.saveTokens(tok);
        return;
      } catch (e) {
        // A network error must not throw away a valid refresh token
        // Only invalid_grant means the refresh token itself is dead. Any other answer (network error,
        // server_error, temporarily_unavailable, invalid_client...) keeps the token: it may work again later.
        if (e.oauthError !== 'invalid_grant') {
          // Transient failure: wait 1, 2, 4... up to 30 min before the next refresh, instead of retrying on every call
          this.refreshFailures = (this.refreshFailures || 0) + 1;
          this.refreshRetryAt = Date.now() + Math.min(REFRESH_RETRY_MAX_MS, REFRESH_RETRY_MIN_MS * 2 ** (this.refreshFailures - 1));
          if (e.oauthError === 'invalid_client' || e.oauthError === 'unauthorized_client') {
            this.log.error(`tado refused the plugin's OAuth client (${e.oauthError}). The token is kept; this usually `
              + 'means tado changed or blocked the public client. Check for a plugin update.');
          }
          throw new Error(`token refresh failed (${e.message})`);
        }
        this.refreshToken = null;
        this.deleteTokenFile();
        if (this.tokenOkOnce) {
          // Lost while running: no login link in the log in the background, wait for the user
          this.authStopped = true;
          this.log.error(`tado refused the saved authorisation (${e.message}). Restart Homebridge to get a new authorisation link.`);
        } else {
          this.log.warn(`Refresh token rejected (${e.message}), a new authorisation is needed.`);
        }
      }
    }
    if (this.authStopped) throw new Error('tado authorisation needed: restart Homebridge to get a new link');
    if (this.loginAttemptsLeft <= 0) {
      this.authStopped = true;
      this.log.error(`No tado authorisation after ${MAX_LOGIN_ATTEMPTS} links. Restart Homebridge to get a new link.`);
      throw new Error('tado authorisation needed: restart Homebridge to get a new link');
    }
    if (Date.now() < this.loginBlockedUntil) {
      throw new Error(`waiting for authorisation; next attempt at ${new Date(this.loginBlockedUntil).toLocaleTimeString()}`);
    }
    this.loginAttemptsLeft -= 1;
    try {
      await this.deviceLogin();
    } catch (e) {
      this.loginBlockedUntil = Date.now() + LOGIN_RETRY_MS;
      throw e;
    }
  }

  async deviceLogin() {
    const dev = await this.oauthPost('device_authorize', { client_id: CLIENT_ID, scope: 'offline_access' });
    this.log.warn('──────────────────────────────────────────────');
    this.log.warn(`Authorise this plugin on your tado account: ${dev.verification_uri_complete}`);
    this.log.warn(`(code ${dev.user_code}, valid ${Math.round(dev.expires_in / 60)} min)`);
    this.log.warn('──────────────────────────────────────────────');

    let interval = (dev.interval || 5) * 1000;
    const deadline = Date.now() + dev.expires_in * 1000;
    while (Date.now() < deadline) {
      await sleep(interval);
      try {
        const tok = await this.oauthPost('token', {
          client_id: CLIENT_ID,
          device_code: dev.device_code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        });
        this.saveTokens(tok);
        this.log.info('tado authorisation OK.');
        return;
      } catch (e) {
        if (e.oauthError === 'authorization_pending') continue;
        if (e.oauthError === 'slow_down') { interval += 5000; continue; }
        throw e;
      }
    }
    throw new Error(this.loginAttemptsLeft > 0
      ? `authorisation not completed in time; a new link will be shown in ${LOGIN_RETRY_MS / 60000} min`
      : 'authorisation not completed in time; restart Homebridge to get a new link');
  }

  async oauthPost(action, params) {
    const res = await tadoFetch(`${AUTH_BASE}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      redirect: 'error', // never send the refresh token to another address
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body.error_description || body.error || `HTTP ${res.status}`);
      err.oauthError = body.error;
      throw err;
    }
    return body;
  }

  deleteTokenFile() {
    try { fs.unlinkSync(path.join(this.storage, TOKEN_FILE)); } catch { /* missing */ }
  }

  saveTokens(tok) {
    this.refreshFailures = 0;
    this.refreshRetryAt = 0;
    this.tokenOkOnce = true;
    this.authStopped = false;
    this.accessToken = tok.access_token;
    this.accessTokenExpiry = Date.now() + (tok.expires_in || 600) * 1000;
    // tado rotates the refresh token: always keep the latest one
    if (tok.refresh_token) {
      this.refreshToken = tok.refresh_token;
      this.writePrivateFile(TOKEN_FILE, { refresh_token: tok.refresh_token });
    }
  }

  // Atomic write, owner read/write only: a crash never leaves a half-written file
  writePrivateFile(name, data) {
    return this.writeAtomic(path.join(this.storage, name), data);
  }

  writeAtomic(file, data) {
    const name = path.basename(file);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      fs.chmodSync(file, 0o600);
      return true;
    } catch (e) {
      this.log.error(`Could not write ${name}: ${e.message}`);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return false;
    }
  }

  loadRefreshToken() {
    const file = path.join(this.storage, TOKEN_FILE);
    try {
      const t = JSON.parse(fs.readFileSync(file, 'utf8')).refresh_token;
      if (t) {
        try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
        return t;
      }
    } catch { /* file missing */ }
    return null;
  }
}
