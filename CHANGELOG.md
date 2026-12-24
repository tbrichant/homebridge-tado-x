# Changelog

## Unreleased

- **Changed: the hot water temperature sensor is now off by default**, as the settings screen already showed. If your `config.json` has no `hotWater.temperature.enabled` key and you use this sensor, add `"hotWater": { "temperature": { "enabled": true } }` **before updating**: otherwise the sensor is removed from HomeKit, with its automations. Homes without a Heat Pump Optimizer X are no longer asked for one by default.
- Settings screen reorganised: Rooms first (sensors, thermostats, boost of all rooms, exceptions), then Hot water, Heat pump heating, Home and Eve apps, Advanced. Separate accessories are only offered for enabled items. The existing keys of `config.json` do not change.
- Clearer log message when nothing is enabled.
- **Hidden rooms** (`rooms.hiddenRooms`): keep chosen tado rooms, or only some of their sensors, out of HomeKit. In the settings, click **Add**, then choose the room and the sensor from lists filled with your own tado rooms. The rooms are read once at each start even if no enabled item needs them (one tado call), so the list is ready after the authorisation. For this, the names of your rooms are written in the Homebridge storage folder (`.homebridge-tado-x-v<version>.schema.json`, mode 600). Hiding a room removes its accessory, with its automations and Eve history. It still counts in the average temperature of the heating tile and is still boosted by the boost switch.

## 0.19.2

- Fixed: choosing "Heat" on a room thermostat tile that is off did nothing until the temperature was changed too. The room now turns on at its last setpoint (20 °C if it was never seen). The room is read again first (one more tado call), so a change made in the tado app is taken into account; a room already on is left as it is.
- Fixed: choosing "Off" or "Auto" within 2 seconds of a temperature change turned the room on again. The waiting temperature is now cancelled.
- Donation link (PayPal) in the Homebridge UI, and "verified by Homebridge" badge in the README.

## 0.19.1

Eve history:

- The settings screen now says that anyone you share your Apple Home with can see the history in Eve, and may guess when your home is empty.
- Fixed: an error on one accessory no longer stops the recording of the others, nor the backup of the history on disk.
- Fixed: a clock more than an hour late, or a damaged file, no longer erases the previous history silently. A copy is kept (`tado-x-eve-history.old-1.json`, up to 5) and the log says so.
- Fixed: after the first warning, later Eve history errors stayed silent until restart. A new error is now reported at once, and the same error again at most once an hour.
- README: screenshot of the history in Eve.

Fixes from a security review:

- Requests to tado no longer follow redirects, so the tado token can never be sent to another address.
- Fixed: changing the hot water setpoint again while the previous value was being sent lost the new value ("null °C is outside the allowed range"). Values are now sent one after the other.
- Fixed: with an empty "tado home ID", a single tado or network error at start left the plugin stopped. The lookup is now tried again after 5, 10, 20, then every 30 minutes.
- Fixed: in "current" setpoint mode, the choice between the normal and the reduced setpoint came from the last reading, which could be 20 minutes old. The current block is now read again just before writing (one more tado call per change).

Also: no more HomeKit warnings in the debug log when the hot water and heating tiles are created.

## 0.19.0

- **Temperature history in the Eve app** (`eveHistory`, off by default). Hot water, heat pump heating and room items keep about 4 weeks of readings, one point every 10 minutes, shown as graphs in Eve: temperature, plus humidity, setpoint and heating power for rooms when the matching items are enabled. No extra tado call and no new dependency. The readings stay on the Homebridge machine (`tado-x-eve-history.json`, mode 600); turning the option off deletes them.
- **Room temperature sensors** (`rooms.temperature`, off by default), to get a temperature graph per room without showing the thermostat tiles.
- **Fixed: an empty or incomplete answer from tado no longer removes rooms from HomeKit**, with their automations. A missing room is kept with a fault, and removed only after 24 hours and 3 reads in a row without it. An empty answer never removes a room.
- Fixed: a thermostat tile works again when its room is removed from tado and comes back.
- Releases: Node.js and npm are pinned to an exact version in the publishing job.
- SECURITY.md: Homebridge backups contain the tado token and the Eve history.
- README: new structure with a table of contents, clearer introduction, screenshots of the hot water tile and of the settings screen, badges.
- README: comparison with Matter and `homebridge-tado`, FAQ. Setpoint, legionella and troubleshooting details moved to `docs/`.
- SECURITY.md: table of contents, measures grouped by topic, direct link to report a vulnerability, new "Supply chain" section.
- npm: shorter description, more keywords.

## 0.18.2

Fixes for the Homebridge verification checks.

- `config.schema.json`: the required `name` field is declared in a `required` array at the object level, as JSON Schema expects, instead of `"required": true` on the field.
- `package.json`: the `supports-hap` keyword declares that the plugin exposes its accessories through HAP.
- README: logo.

## 0.18.1

- When `homeId` is empty, an unexpected error while finding the tado home is now caught and logged ("Start failed: …"), like the other start errors, instead of being left as an unhandled promise rejection.
- Releases are now also published to npm from GitHub Actions, with trusted publishing (no stored token) and provenance.

## 0.18.0

Security release, following three audits of 0.17.0, and rename.

**Breaking changes**

- **Renamed to `homebridge-tado-x`** (was `homebridge-tadox-heatpump`), with no compatibility with the old name: the platform is now `"platform": "TadoX"`, accessories get new identifiers (they are recreated in the Home app) and storage files are `tado-x-*.json` (a new tado authorisation is needed).
- **Removed** `heating.heater.temperatureSource: "homebridge"` (added in 0.17.0). It read a temperature from the Homebridge UI and needed Homebridge in insecure mode, which exposes every accessory of the bridge to the local network. If still configured, it is ignored with a warning and the heating tile uses the average of the tado rooms.
- **Removed** the old `writes` and `allowWrites` options. They are ignored, with a warning. Use each tile's "can be changed from HomeKit" option and enable each switch you want.
- The hot water setpoint can no longer go below **45 °C** (legionella). A lower `minSetpoint` is raised to 45 °C with a warning. The README explains why.
- Requires **Node.js 22 or later** (22, 24 and 26 are tested).

**New**

- **Every tado X home** is supported, not only those with a Heat Pump Optimizer X: room items and the home boost no longer need one. `/heatPump` is only read when a hot water or heat pump heating item is on; it stops after 3 "not found" answers in a row, and room items keep working.
- **`homeId` is optional** when the tado account has a single home: the plugin finds it at each start (one read-only call to `my.tado.com/api/v2/me`, verified on a tado X account). With several homes, the log lists their IDs and names. If the lookup fails, the log explains how to find the ID by hand.
- README: step-by-step "Getting started", supported devices, tested setup (Homebridge 2.5.0, Node.js 24.22.2, macOS).

**Security**

- Write allowlist in the HTTP layer: a call that changes something must match a known endpoint and a granted permission. Every command also checks its own permission.
- tado authorisation: a login link is only shown when Homebridge starts, at most 3 times. The refresh token is deleted only on `invalid_grant`; transient errors and a refused OAuth client (`invalid_client`, logged as an error) keep it. Failed refreshes are spaced out (1, 2, 4… up to 30 min). If tado refuses the authorisation while running, no new link is written and the log asks for a restart.
- Quota: the call counter is kept on disk and resets when tado refills the quota; pause and reset dates are capped at 24 h; a restart loop delays the first read (1, 2, 4… up to 30 min).
- The plugin refuses to start when `NODE_TLS_REJECT_UNAUTHORIZED=0` is set (the tado token could be intercepted).
- Discover mode output redacted by default: sensitive keys hidden whatever their type, free texts hidden unless they look like a tado state, date or version, then home ID, serial numbers and e-mails removed from the whole text.
- Unexpected errors during a read are caught and logged, never left unhandled.
- Network errors are explained in the log (no internet, DNS, timeout, certificate or HTTPS proxy) instead of "fetch failed".
- Files are only written in the Homebridge storage folder.
- CI: GitHub Actions pinned to commit hashes, kept up to date by Dependabot; releases created from the CHANGELOG on each version tag.
- SECURITY.md: threat model updated; child bridges do not isolate the token file from other plugins (same OS user); reports and fixes are handled on a best-effort basis, with no announced delay.

## 0.17.0

- Heating tile: `temperatureSource: "homebridge"` shows the temperature of another Homebridge accessory, read from the local Homebridge UI API (needs insecure mode and a Homebridge UI user). Falls back to the average of the tado rooms when unavailable.

## 0.16.0

- Config screen reorganised by use: Hot water, Heating, Rooms, Layout in the Home app, Advanced. Secondary options only appear when relevant.
- Write permissions moved next to what they unlock: enabling a switch is its permission; tiles have their own `setpointWritable` / `powerWritable` / `writable` options. The separate "Write permissions" section is gone.
- Older configs (`writes`, `allowWrites`) keep working when the new options are absent.

## 0.15.0

- Heating tile: `temperatureSource` chooses the temperature shown — `average` (default), `room` (with `referenceRoom`) or `setpoint`. Configs with only `referenceRoom` keep using that room.

## 0.14.1

- `logReadings` now defaults to `none`: readings only appear in debug mode unless set to `changes` or `all`.

## 0.14.0

- Heat pump heating tile (`heating.heater`): temperature of a reference room (fallback: average of the rooms, then the setpoint), heating setpoint and on/off with the new `heatingControl` permission, using the same call as the tado web app. Other heating items go inside it.

## 0.13.0

- Room thermostat tiles (one per tado room): temperature, setpoint, heating state, humidity. Hidden by default (`rooms.thermostats.hidden`).
- Fifth write permission `roomThermostats`: changes last until the next schedule change by default (`termination`), AUTO resumes the schedule, OFF is frost protection.

## 0.12.0

- `rooms.lowBattery`: HomeKit low battery status on the room sensors when a valve or thermostat of the room reports a non-normal battery. Devices are read at most once an hour.

## 0.11.0

- Room humidity and open window sensors, one accessory per tado room (`rooms.humidity`, `rooms.openWindow`).
- Discover mode also dumps `/rooms` and `/roomsAndDevices`.
- Log redaction now covers every key containing name, serial, e-mail, address or mac, and all identifiers (`roomName` was leaking in discover output).
- Room summary in the log without room names.

## 0.10.0

- Four separate write permissions (`writes.hotWaterBoost`, `writes.hotWaterOnOff`, `writes.hotWaterSetpoint`, `writes.heatingBoost`) in a "Write permissions" section. `allowWrites: true` still grants all four when `writes` is not set.

## 0.9.2

- New `logReadings` option: `changes` (default, one line only when a value changes), `all` or `none`. Commands, warnings and errors are always logged.

## 0.9.1

- Fix: after enabling `allowWrites`, the heater tile could stay read-only because Homebridge kept the old permissions in its cache. Write permission is now restored explicitly.
- Logs every setpoint request received from HomeKit.

## 0.9.0

- Every hot water item goes inside the heater tile when the tile is enabled; heating items are grouped in one "Heating" accessory when two or more are enabled. `separate: true` keeps any item apart.
- All sections of the config screen are collapsed by default.
- Upgrading moves existing standalone accessories into the groups: automations that used them must be recreated.

## 0.8.1

- Hot water on/off switch also goes inside the heater tile when the tile is enabled (`separate: true` keeps it apart).

## 0.8.0

Security and robustness release, first version intended for publication.

- Writes are now opt-in (`allowWrites`, off by default). Without it, write controls are not created and the heater tile is read-only.
- Hot water setpoint limited to `minSetpoint` (default 45 °C, floor 30 °C) and checked again before sending.
- Schedule validated before every write; nothing is sent if its format is unexpected. Previous schedule saved to a backup file.
- Single shared token refresh (tado rotates refresh tokens), no more parallel device logins, automatic retry after a failed authorisation.
- Token and backup written atomically with mode 600.
- 15 s timeout on every HTTP request.
- Hard daily call limit (`dailyCallLimit`), polling interval adjusted automatically, reads paused when tado reports few requests left.
- Reads never overlap.
- Discover mode redacts names and identifiers; home ID removed from logs and HomeKit serial numbers.
- `homeId` must be numeric.
- English logs and config screen; `language: "fr"` keeps French default names.
- Automated tests (`npm test`).

## 0.7.0

- Hot water boost switch inside the heater tile (Daikin Cloud style).

## 0.6.0

- Hot water heater tile with adjustable setpoint (schedule rewrite, as the tado web app does).

## 0.5.0

- Heating boost switch, grouped configuration (hot water / heating).

## 0.4.0

- Hot water boost and on/off switches.

## 0.2.0 – 0.3.0

- Heat pump sensors, selectable in the config; minimum interval 60 s.
