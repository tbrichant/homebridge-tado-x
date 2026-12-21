'use strict';

/*
 * Temperature history for the Eve app.
 *
 * Eve does not record anything itself: it reads the history kept by the accessory, through a hidden HomeKit
 * service. The format is not published by Eve. It is known from the open source projects fakegato-history
 * (simont77, MIT) and homebridge-lib (Erik Baauw, Apache-2.0); this is an independent, minimal implementation.
 *
 * How a transfer works:
 * 1. "status" tells Eve what is recorded and which entries exist (first address, number of entries);
 * 2. Eve writes the address it wants to start from in "request";
 * 3. Eve reads "entries" again and again, up to 11 entries at a time, until it gets a single zero byte.
 */

const eveUuid = (id) => `E863F${id}-079E-48FF-8F27-9C2605A29F52`;
const UUID = {
  service: eveUuid('007'), status: eveUuid('116'), entries: eveUuid('117'),
  request: eveUuid('11C'), setTime: eveUuid('121'), valvePosition: eveUuid('12E'),
};

const EVE_EPOCH = 978307200; // Eve counts seconds from 2001-01-01
const MAX_ENTRIES = 4032; // 4 weeks with one entry every 10 minutes, the memory size Eve devices use
const ENTRIES_PER_READ = 11;
// Eve shows holes when entries are more than 10 min apart. Checked every minute, so entries are 9 to 10 min apart.
const MIN_INTERVAL_S = 540;
const CLOCK_JUMP_S = 3600;

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// What can be recorded. The order is the order of the stored values: only add at the end, never reorder.
const FIELDS = [
  { key: 'temperature', tag: 0x01, size: 2, write: (b, v, o) => b.writeInt16LE(clamp(Math.round(v * 100), -32768, 32767), o) },
  { key: 'humidity', tag: 0x02, size: 2, write: (b, v, o) => b.writeUInt16LE(clamp(Math.round(v * 100), 0, 10000), o) },
  { key: 'valve', tag: 0x10, size: 1, write: (b, v, o) => b.writeUInt8(clamp(Math.round(v), 0, 100), o) },
  { key: 'target', tag: 0x11, size: 2, write: (b, v, o) => b.writeInt16LE(clamp(Math.round(v * 100), -32768, 32767), o) },
];

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);

// Entries of one accessory. The address `first` holds the reference time, entries follow it.
class EveHistory {
  constructor(keys, saved, now = Date.now()) {
    this.setFields(keys);
    this.cursor = 0; // next address to send, 0 = no transfer
    this.latest = null; // last reading, not recorded yet
    const restored = this.restore(saved, Math.round(now / 1000));
    if (!restored) this.reset(Math.round(now / 1000));
    this.rejected = Boolean(saved) && !restored; // a saved history exists but cannot be continued
  }

  setFields(keys) {
    this.fields = FIELDS.map((f, index) => ({ ...f, index })).filter((f) => keys.includes(f.key));
  }

  reset(nowS) {
    this.refTime = nowS;
    this.first = 1;
    this.rows = []; // [time, temperature, humidity, valve, target], null = not measured
    this.cursor = 0;
  }

  // The file may be damaged or edited: anything unexpected starts an empty history
  restore(saved, nowS) {
    if (!saved || !Number.isInteger(saved.refTime) || !Number.isInteger(saved.first) || !Array.isArray(saved.rows)) return false;
    if (saved.refTime < EVE_EPOCH || saved.refTime > nowS + CLOCK_JUMP_S) return false;
    if (saved.first < 1 || saved.first > 0x7fffffff || saved.rows.length > MAX_ENTRIES - 1) return false;
    let previous = saved.refTime - 1;
    for (const row of saved.rows) {
      if (!Array.isArray(row) || !Number.isInteger(row[0]) || row[0] <= previous) return false;
      if (row.slice(1).some((v) => v !== null && !isNumber(v))) return false;
      previous = row[0];
    }
    if (previous > nowS + CLOCK_JUMP_S) return false;
    this.refTime = saved.refTime;
    this.first = saved.first;
    // Measures turned off since then are erased too
    this.rows = saved.rows.map((row) => this.row(row[0], (f, index) => row[index + 1]));
    return true;
  }

  // Only the measures the user enabled are kept: the others are null, in memory and in the file
  row(time, valueOf) {
    return [time, ...FIELDS.map((f, index) => {
      const v = this.fields.some((x) => x.index === index) ? valueOf(f, index) : null;
      return isNumber(v) ? v : null;
    })];
  }

  toJSON() {
    return { refTime: this.refTime, first: this.first, rows: this.rows };
  }

  // The last entry is more than an hour in the future: the clock is late now, or was fast before
  isAhead(now = Date.now()) { return this.lastTime > Math.round(now / 1000) + CLOCK_JUMP_S; }

  get last() { return this.first + this.rows.length; }

  get lastTime() { return this.rows.length ? this.rows[this.rows.length - 1][0] : 0; }

  // Keeps the last reading; record() decides when it is written
  sample(values, now = Date.now()) {
    this.latest = { at: now, values };
  }

  // Adds an entry when one is due. The last reading is repeated between two reads of tado, but not for longer
  // than maxAgeMs: when tado cannot be read, the graph shows a hole and not a made-up flat line.
  record(maxAgeMs, now = Date.now()) {
    if (!this.latest || now - this.latest.at > maxAgeMs) return false;
    const nowS = Math.round(now / 1000);
    if (this.isAhead(now)) this.reset(nowS); // the clock was wrong
    if (nowS < this.refTime || (this.rows.length && nowS - this.lastTime < MIN_INTERVAL_S)) return false;
    const row = this.row(nowS, (f) => this.latest.values[f.key]);
    if (!this.fields.some((f) => row[f.index + 1] !== null)) return false;
    this.rows.push(row);
    if (this.rows.length > MAX_ENTRIES - 1) {
      this.rows.shift();
      this.first += 1;
    }
    return true;
  }

  status() {
    const head = Buffer.alloc(12);
    head.writeUInt32LE(this.rows.length ? this.lastTime - this.refTime : 0, 0);
    head.writeUInt32LE(this.refTime - EVE_EPOCH, 8);
    const signature = Buffer.from([this.fields.length, ...this.fields.flatMap((f) => [f.tag, f.size])]);
    const tail = Buffer.alloc(14);
    tail.writeUInt16LE(this.rows.length + 1, 0);
    tail.writeUInt16LE(MAX_ENTRIES, 2);
    tail.writeUInt32LE(this.first, 4);
    tail.writeUInt16LE(0x0101, 12);
    return Buffer.concat([head, signature, tail]).toString('base64');
  }

  request(base64) {
    const b = Buffer.from(String(base64), 'base64');
    if (b.length < 6) return;
    this.cursor = Math.max(this.first, b.readUInt32LE(2));
  }

  nextEntries() {
    const out = [];
    // Old entries may have been dropped since the request
    if (this.cursor) this.cursor = Math.max(this.first, this.cursor);
    while (this.cursor && this.cursor <= this.last && out.length < ENTRIES_PER_READ) {
      out.push(this.encode(this.cursor));
      this.cursor += 1;
    }
    if (out.length === 0) {
      this.cursor = 0;
      return Buffer.from([0]).toString('base64');
    }
    return Buffer.concat(out).toString('base64');
  }

  encode(address) {
    const b = Buffer.alloc(32);
    b.writeUInt32LE(address, 1);
    let length;
    if (address === this.first) {
      b[5] = 0x01; // reference time record
      b[9] = 0x81;
      b.writeUInt32LE(this.refTime - EVE_EPOCH, 10);
      length = 21;
    } else {
      const row = this.rows[address - this.first - 1];
      b.writeUInt32LE(row[0] - this.refTime, 5);
      length = 10;
      this.fields.forEach((f, bit) => {
        const v = row[f.index + 1];
        if (!isNumber(v)) return;
        b[9] |= 1 << bit;
        f.write(b, v, length);
        length += f.size;
      });
    }
    b[0] = length;
    return b.subarray(0, length);
  }
}

// Finds or adds a characteristic that HAP does not know (custom UUID)
function customCharacteristic(hap, svc, name, uuid, props) {
  return svc.characteristics.find((c) => c.UUID === uuid) || svc.addCharacteristic(new hap.Characteristic(name, uuid, props));
}

// Publishes a history on an accessory. guard(fn, fallback) keeps any error away from HomeKit.
function attachHistory(hap, accessory, history, guard) {
  const { Formats, Perms } = hap;
  let svc = accessory.services.find((s) => s.UUID === UUID.service);
  if (!svc) svc = accessory.addService(new hap.Service('History', UUID.service));
  const readable = { format: Formats.DATA, perms: [Perms.PAIRED_READ, Perms.NOTIFY, Perms.HIDDEN] };
  const writable = { format: Formats.DATA, perms: [Perms.PAIRED_WRITE, Perms.HIDDEN] };
  const status = customCharacteristic(hap, svc, 'History status', UUID.status, readable);
  const zero = Buffer.from([0]).toString('base64');
  status.updateValue(history.status());
  customCharacteristic(hap, svc, 'History entries', UUID.entries, readable)
    .onGet(() => guard(() => history.nextEntries(), zero));
  customCharacteristic(hap, svc, 'History request', UUID.request, writable)
    .onSet((v) => { guard(() => history.request(v)); });
  customCharacteristic(hap, svc, 'Set time', UUID.setTime, writable).onSet(() => {}); // our clock is the system's
  return () => status.updateValue(history.status());
}

// Heating power in %, shown and recorded by Eve on thermostats
function valvePosition(hap, svc) {
  const { Formats, Perms, Units } = hap;
  return customCharacteristic(hap, svc, 'Valve position', UUID.valvePosition, {
    format: Formats.UINT8, unit: Units && Units.PERCENTAGE, minValue: 0, maxValue: 100, minStep: 1,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
  });
}

module.exports = { EveHistory, attachHistory, valvePosition, UUID, MAX_ENTRIES };
