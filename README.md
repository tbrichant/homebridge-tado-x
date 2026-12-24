<p align="center">
  <img src="https://raw.githubusercontent.com/tbrichant/homebridge-tado-x/main/branding/logo.png" alt="homebridge-tado-x logo" width="160">
</p>

<h1 align="center">homebridge-tado-x</h1>

<p align="center">
  <b>See and control your tado° X heat pump in Apple Home.</b>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-tado-x"><img src="https://img.shields.io/npm/v/homebridge-tado-x?label=npm&color=cb3837" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/homebridge-tado-x"><img src="https://img.shields.io/npm/dt/homebridge-tado-x?label=downloads&color=8a5cf5" alt="npm downloads"></a>
  <a href="https://github.com/tbrichant/homebridge-tado-x/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/tbrichant/homebridge-tado-x/ci.yml?branch=main&label=CI" alt="CI status"></a>
  <img src="https://img.shields.io/badge/node-22%20%7C%2024%20%7C%2026-brightgreen" alt="Node 22/24/26">
  <img src="https://img.shields.io/badge/homebridge-1.8%2B%20%7C%202.x-purple" alt="Homebridge 1.8+ or 2.x">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://paypal.me/tbrichant"><img src="https://img.shields.io/badge/PayPal-Donate-00457C?logo=paypal&logoColor=white" alt="Donate via PayPal"></a>
</p>

<p align="center">
  <a href="https://github.com/homebridge/homebridge/wiki/Verified-Plugins"><img src="https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=for-the-badge&logoColor=%23FFFFFF&logo=homebridge" alt="Verified by Homebridge"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/tbrichant/homebridge-tado-x/main/branding/hot-water-tile.png" alt="Hot water tile in the Apple Home app: set to 55 °C, tank at 48.5 °C, heating" width="280"><br>
  <sub>The hot water tile in Apple Home (French interface): set to 55 °C, tank at 48.5 °C.</sub>
</p>

Matter brings your tado X rooms to Apple Home, but not the Heat Pump Optimizer X or room humidity. This plugin adds them: hot water temperature, heating status, boost, humidity, open windows and low batteries.

✓ No tado subscription needed &nbsp; ✓ Read-only by default &nbsp; ✓ Set up from the Homebridge UI

*Unofficial plugin, not affiliated with tado GmbH. [Know the limits](#limits).*

## Why this plugin

| In Apple Home, with tado X devices | Matter (built into tado X) | `homebridge-tado` | This plugin |
|---|---|---|---|
| Room thermostats | ✅ | ❌ | ✅ (hidden by default, Matter already does it) |
| Room humidity | ❌ | ❌ | ✅ |
| Hot water | ❌ ([tado help](https://help.tado.com/en/articles/9240313-how-can-i-set-up-my-tado-x-devices-with-apple-home)) | ❌ | ✅ with a Heat Pump Optimizer X |
| Heat pump heating | ❌ | ❌ | ✅ with a Heat Pump Optimizer X |
| Temperature history in the Eve app | ❌ | ❌ | ✅ ([optional](#temperature-history-in-the-eve-app), off by default) |

[`homebridge-tado`](https://github.com/homebridge-plugins/homebridge-tado) is made for the earlier tado° devices and does not support tado X. If you have those, it is the one to use.

**Safe by default.** The plugin has no dependency, never sees your tado password and changes nothing unless you allow it, option by option.

> [!WARNING]
> **Unofficial.** This plugin talks to `hops.tado.com`, an undocumented API used by the tado web app. It is not affiliated with, endorsed by or supported by tado GmbH. tado can change or block this API at any time, and the plugin will stop working.
>
> **Read-only by default.** Nothing can be changed from HomeKit until you enable a switch or a tile's "can be changed from HomeKit" option. Writing has been tested on one installation only (Homebridge 2.5.0 on macOS, Node.js 24.22.2). Read [SECURITY.md](SECURITY.md) first.

## Installation

Requires Node.js 22 or later (LTS versions 22, 24 and 26 are tested) and Homebridge 1.8+ or 2.x.

In the Homebridge UI, open **Plugins**, search for `homebridge-tado-x` and install it. From a terminal:

```bash
sudo npm install -g homebridge-tado-x
```

Then follow [First start](#first-start).

## Documentation

- [First start](#first-start)
- [Config UI](#config-ui)
- [Without the Config UI](#without-the-config-ui)
- [Configuration](#configuration)
  - [General](#general)
  - [Authentication](#authentication)
  - [Polling and tado quota](#polling-and-tado-quota)
  - [Rooms](#rooms)
  - [Hot water](#hot-water)
  - [Heating](#heating)
  - [Layout in the Home app](#layout-in-the-home-app)
  - [Temperature history in the Eve app](#temperature-history-in-the-eve-app)
- [Supported devices](#supported-devices)
- [Supported clients](#supported-clients)
- [FAQ](#faq)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [Credits](#credits)
- [Disclaimer](#disclaimer)
- [License](#license)

More details in `docs/`: [hot water setpoint and legionella](https://github.com/tbrichant/homebridge-tado-x/blob/main/docs/HOT-WATER.md), [authorisation and troubleshooting](https://github.com/tbrichant/homebridge-tado-x/blob/main/docs/TROUBLESHOOTING.md), [tado X API](https://github.com/tbrichant/homebridge-tado-x/blob/main/docs/API.md).

## First start

**1. First configuration.** Open the plugin settings. **Leave "tado home ID" empty**, turn on the items you want (nothing is enabled by default): **Rooms** works with any tado X home, **Hot water** and **Heat pump heating** need a Heat Pump Optimizer X. Save and restart Homebridge. To choose from the list of your rooms, you can also save without enabling anything, approve the plugin (step 2), then come back to the settings.

<p align="center">
  <img src="https://raw.githubusercontent.com/tbrichant/homebridge-tado-x/main/branding/config-screen.png" alt="Plugin settings in the Homebridge UI: tado home ID left empty, default names, then the Rooms, Hot water, Heat pump heating, Home and Eve apps and Advanced sections" width="480">
</p>

**2. Approve the plugin on tado.** Open the **Logs** page of the Homebridge UI. Between two lines of dashes you will see:

```
Authorise this plugin on your tado account: https://login.tado.com/oauth2/device?user_code=XXXXXX
(code XXXXXX, valid 5 min)
```

Open the link on any device (phone, computer), sign in to your tado account and approve. The plugin never sees your tado password. If the link expires, a new one appears 15 minutes later, up to 3 times; after that, restart Homebridge.

**3. Your tado home is found.** A few seconds after the approval, the plugin asks tado for the homes of your account (verified with a tado X account).

- **One home** (the usual case): the plugin uses it automatically. **"tado home ID" is optional**, there is nothing to copy. The log shows:

  ```
  Using your tado home (homeId 1234567). Setting "tado home ID" is optional with a single home.
  ```

- **Several homes:** the log lists them with their ID and name. Copy the ID of the one you want into **tado home ID**, save and restart. You do not need to approve again: the authorisation is kept (see [Authorisation](https://github.com/tbrichant/homebridge-tado-x/blob/main/docs/TROUBLESHOOTING.md#authorisation)).

  ```
  Your tado account has several homes. Choose one:
    homeId 1234567  Home
    homeId 7654321  Holiday house
  ```

**4. Check.** The accessories appear in the Home app. Everything is **read-only** until you enable a switch or a tile's "can be changed from HomeKit" option. To see the readings in the log, set `logReadings` to `changes`.

## Config UI

Everything can be set from the Homebridge UI, and this is the recommended way. The settings are grouped by use:

- **Rooms**: sensors, thermostats, boost of all rooms, and rooms or sensors to hide;
- **Hot water** and **Heat pump heating**: only with a Heat Pump Optimizer X;
- **Home and Eve apps**: which enabled items get their own accessory, and the Eve history;
- **Advanced**: read interval, daily call limit, log, discover mode and plugin name.

Each "can be changed from HomeKit" option sits next to the tile it unlocks.

## Without the Config UI

Minimal `config.json`:

```json
{
  "platform": "TadoX",
  "name": "Tado X",
  "homeId": "1234567",
  "hotWater": {
    "temperature": { "enabled": true }
  }
}
```

Full example, with writes:

```json
{
  "platform": "TadoX",
  "name": "Tado X",
  "homeId": "1234567",
  "language": "en",
  "pollSeconds": 300,
  "dailyCallLimit": 18000,
  "hotWater": {
    "heater":      { "enabled": true, "name": "Hot water", "setpointWritable": true, "setpointEdit": "current", "minSetpoint": 45 },
    "temperature": { "enabled": false },
    "tankFull":    { "enabled": true },
    "boost":       { "enabled": true }
  },
  "heating": {
    "boost": { "enabled": true }
  }
}
```

## Configuration

### General

| Option | Default | Notes |
|---|---|---|
| `homeId` | optional with one home | Your tado home ID (digits). Leave it empty if your tado account has a single home: the plugin finds and uses it at each start (one extra API call per start). Required if the account has several homes: the log lists them. See [First start](#first-start). |
| `language` | `en` | Default names: `en` or `fr`. Every name can be overridden. |
| `eveHistory` | `false` | Temperature history for the Eve app, see [below](#temperature-history-in-the-eve-app). |
| `logReadings` | `none` | Readings in the log: `none`, `changes` (only when a value changes) or `all` (every read). Commands, warnings and errors are always logged. |
| `discover` | `false` | Logs the raw API responses (heat pump, rooms, devices) and stops. The output is redacted so it can be shared: identifiers, names, serial numbers, coordinates and free texts are hidden; states (`CONNECTED`, `NORMAL`…), device types, temperatures, dates and firmware versions are kept. Read it before sharing anyway. |

### Authentication

On first start, the plugin writes a tado link in the Homebridge log; you approve it on tado's own page (see [First start](#first-start)). It then keeps a refresh token in `tado-x-token.json`, in the Homebridge storage folder (permissions 600). Renewing or revoking access: see [Authorisation](https://github.com/tbrichant/homebridge-tado-x/blob/main/docs/TROUBLESHOOTING.md#authorisation).

### Polling and tado quota

tado limits the number of requests per day. Each reading takes one request for the heat pump, and one for the rooms and the home boost when they are enabled. If no enabled item needs the rooms, they are still read once at each start, to list them in the settings.

| Option | Default | Notes |
|---|---|---|
| `pollSeconds` | `1200` | Raised automatically if it does not fit in `dailyCallLimit`. |
| `dailyCallLimit` | `90` | Hard limit enforced by the plugin, kept across restarts and reset when tado refills the quota. tado allows 100 requests/day without subscription, 20 000/day with Auto-Assist or AI Assist. |

With a tado subscription, you can read every 5 minutes. Without one, keep the defaults.

```json
"pollSeconds": 300,
"dailyCallLimit": 18000
```

### Rooms

One accessory per tado room, to place in the matching HomeKit room.

| Key | HomeKit type | What it shows |
|---|---|---|
| `rooms.temperature` | Temperature sensor | Room temperature. Already available through Matter; useful for the [Eve history](#temperature-history-in-the-eve-app) |
| `rooms.humidity` | Humidity sensor | Room humidity (Matter does not expose it) |
| `rooms.openWindow` | Contact sensor | Open = tado detected an open window |
| `rooms.thermostats` | Thermostat | One tile per room: temperature, setpoint, heating, humidity. **Hidden by default** (`hidden: true`) because the valves already reach HomeKit through Matter. Changing it needs `rooms.thermostats.writable`; a change lasts until the next schedule change by default (`termination`: `NEXT_TIME_BLOCK`, `TIMER` + `timerMinutes`, or `MANUAL`). Choosing "Heat" on a room that is off turns it on at its last setpoint (20 °C if unknown); on a room already on, it changes nothing (+1 API call each time). |
| `rooms.lowBattery` | Low battery status | Shown on the room's sensors when a valve or thermostat reports a low battery (devices read at most hourly) |

All room items share one extra API call per read. Room temperatures are off by default: tado X thermostats already reach HomeKit through Matter.

| Option | Default | Notes |
|---|---|---|
| `rooms.thermostats.writable` | `false` | Room thermostat tiles may change temperature and mode. |
| `rooms.hiddenRooms` | `[]` | Rooms, or sensors of a room, to keep out of HomeKit, see below. |

```json
"rooms": {
  "temperature": { "enabled": true },
  "humidity":    { "enabled": true },
  "openWindow":  { "enabled": true },
  "lowBattery":  { "enabled": true },
  "hiddenRooms": [
    { "room": "3", "sensor": "all" },
    { "room": "Bedroom", "sensor": "humidity" }
  ]
}
```

**In the settings screen.** Under **Rooms > Exceptions**, click **Add**, choose the room, then what to hide: **All** or one sensor. Add one line per sensor. Your tado rooms are listed once the plugin has read them, a few seconds after the tado authorisation, even if nothing is enabled yet; until then, and just after an update of the plugin, type the name of the room. Reload the page if the list does not appear.

**In `config.json`.** `room` is a room number, or a name as in the tado app (upper or lower case does not matter). The settings screen saves the number, which is safer: a room hidden by name comes back if you rename it in tado. To find the number, open the room's accessory settings in the Home app before hiding it: serial number `ROOM-3` means `3`. A name that tado does not recognise is reported in the log as you typed it: check it before sharing your logs.

`sensor` is `all`, `temperature`, `humidity`, `openWindow` or `thermostat`. The other sensors of the room stay as they are; the hidden ones lose their automations. If nothing is left to show, the room is hidden. `humidity` hides the humidity sensor, not the humidity shown inside the thermostat tile. An entry with a missing or unknown sensor is reported in the log and ignored.

- Hiding a room removes its accessory from HomeKit, **with its automations, its place in the Home app and its Eve history on the Homebridge machine**. Showing it again creates a new one.
- The list of rooms shown in the settings is kept in a hidden file of the Homebridge storage folder, `.homebridge-tado-x-v<version>.schema.json`.
- Only this plugin's accessory is hidden: the same room added through Matter stays.
- The room still counts in the average temperature of the heating tile, and the boost switch still boosts it.

### Hot water

Needs a Heat Pump Optimizer X. Items go in `hotWater`; each one takes `enabled`, `name` and `separate`.

| Key | HomeKit type | What it shows / does |
|---|---|---|
| `heater` | Heater tile | Tank temperature, setpoint (adjustable with writes), heating/idle, on/off |
| `temperature` | Temperature sensor | Current tank temperature |
| `setpoint` | Temperature sensor | Current setpoint |
| `heating` | Occupancy sensor | Tank is heating |
| `tankFull` | Contact sensor | Closed = tank fully loaded |
| `boostActive` | Occupancy sensor | Boost running |
| `boost` | Switch | Starts a hot water boost. |
| `power` | Switch | Hot water production on/off. **OFF means no more hot water**. |

> [!WARNING]
> **Legionella: be careful with the hot water setpoint.** Legionella bacteria multiply between about 20 and 45 °C and can cause a serious pneumonia. The plugin never sends a setpoint below **45 °C**. Keep the anti-legionella cycle of your heat pump enabled, and remember that switching hot water off can leave the tank cold for a long time. [Read more](https://github.com/tbrichant/homebridge-tado-x/blob/main/docs/HOT-WATER.md#legionella).

| Option | Default | Notes |
|---|---|---|
| `hotWater.heater.setpointWritable` | `false` | The hot water tile may change the setpoint. See [how it is changed](https://github.com/tbrichant/homebridge-tado-x/blob/main/docs/HOT-WATER.md#how-the-setpoint-is-changed). |
| `hotWater.heater.powerWritable` | `false` | The hot water tile's on/off button may be used. |
| `hotWater.heater.setpointEdit` | `current` | `current` changes the setpoint of the running block (normal or reduced), `target` always changes the normal one. |
| `hotWater.heater.minSetpoint` | `45` | Lowest setpoint HomeKit may send. Cannot be set below 45 °C, see [Legionella](https://github.com/tbrichant/homebridge-tado-x/blob/main/docs/HOT-WATER.md#legionella). |

```json
"hotWater": {
  "heater":   { "enabled": true, "name": "Hot water", "setpointWritable": true },
  "tankFull": { "enabled": true },
  "boost":    { "enabled": true }
}
```

### Heating

`heater`, `setpoint` and `active` need a Heat Pump Optimizer X; `boost` and `boostActive` work with any tado X home. Items go in `heating`. In the settings, `boost` and `boostActive` are in the **Rooms** section because they concern all rooms; in the Home app they stay grouped with the other heating items.

| Key | HomeKit type | What it shows / does |
|---|---|---|
| `heater` | Heater tile | Heat pump heating: temperature chosen with `temperatureSource` — `average` of the tado rooms (default), `room` (`referenceRoom`), or `setpoint` (fallbacks: room offline → average, no room → setpoint), setpoint (adjustable with `heating.heater.writable`, until the next schedule change by default), heating/idle, on/off (OFF until the next block, ON resumes the schedule). Other heating items go inside it. |
| `setpoint` | Temperature sensor | Heating setpoint |
| `active` | Occupancy sensor | Heating running |
| `boostActive` | Occupancy sensor | Home boost running (+1 API call per read) |
| `boost` | Switch | Boosts **all rooms**. **OFF resumes the schedule, which also cancels every manual override in every room** (+1 API call per read) |

| Option | Default | Notes |
|---|---|---|
| `heating.heater.writable` | `false` | The heating tile may change the heating setpoint and turn heating off. |

```json
"heating": {
  "heater": { "enabled": true, "temperatureSource": "average" },
  "boost":  { "enabled": true }
}
```

### Layout in the Home app

Like the Daikin Cloud plugin, items are grouped:

- when the hot water `heater` tile is enabled, **every other hot water item goes inside it** (sensors and switches);
- heating items are grouped in **one "Heating" accessory** when two or more are enabled;
- `"separate": true` on any item keeps it as its own accessory (e.g. to put it in another room).

Depending on your iOS version, the Home app shows grouped items inside the tile or offers "Show as separate tiles" in the accessory settings.

### Temperature history in the Eve app

Turn on **Temperature history in the Eve app** in the **Home and Eve apps** section of the settings (`eveHistory`, off by default) to get graphs in the free [Eve](https://www.evehome.com) app. The Home app does not show them.

<p align="center">
  <img src="https://raw.githubusercontent.com/tbrichant/homebridge-tado-x/main/branding/eve-history.png" alt="Hot water temperature graph in the Eve app: 44.2 °C, first readings on the right" width="480"><br>
  <sub>Hot water temperature in Eve (French interface), just after turning the option on: the graph fills up from there.</sub>
</p>

- **What is recorded:** the temperature of the hot water and heating items, and for rooms what you enabled: temperature (`rooms.temperature`), humidity (`rooms.humidity`), or both plus the setpoint and heating power with the thermostat tiles.
- **One history per accessory.** When items are grouped in a tile, the tile's temperature is recorded. Use `"separate": true` to give a setpoint its own graph.
- **One point every 10 minutes, about 4 weeks.** It starts when you turn the option on: past tado data is not imported. No extra tado call is made. If `pollSeconds` is above 600, the last reading is repeated between two reads and the graph looks like steps.
- **Holes are real:** when tado cannot be read or a room is offline, nothing is recorded.
- **Who can see it:** anyone you share your Apple Home with can open these graphs in Eve. Several days of lower heating can show that your home is empty.
- **Wrong clock or damaged file:** if the clock of the machine is more than an hour late (a Raspberry Pi after a power cut, for example) or the file cannot be read, the history starts again. The previous one is kept in `tado-x-eve-history.old-1.json` (up to 5 copies) and the log says so. To recover it: set the clock, stop Homebridge, rename the copy to `tado-x-eve-history.json`, start Homebridge.
- The history is saved every hour and when Homebridge stops, in `tado-x-eve-history.json`. After a crash, up to one hour can be missing. **Turning the option off deletes the file and these copies**, but Homebridge backups may keep a copy for 7 days.

Eve does not publish this format, so an Eve update could break the graphs. The rest of the plugin would not be affected.

## Supported devices

| You have | What works |
|---|---|
| tado X rooms (thermostats, radiator valves) | Everything in the **Rooms** section, including the boost of all rooms |
| A Heat Pump Optimizer X | Also all **Hot water** and **Heat pump heating** items |

Without a Heat Pump Optimizer X, leave the hot water and heat pump heating items off. If they are on, the plugin says so in the log, stops asking for them and keeps the room items working. Tested so far on one home with a Heat Pump Optimizer X, with Homebridge 2.5.0 and Node.js 24.22.2 running on **macOS** (plugin in a child bridge). Homes without an optimizer, Raspberry Pi / Linux and Docker installations are handled but not yet tested on a real installation.

## Supported clients

- Apple Home.
- Eve and other HomeKit apps. Only Eve shows the [temperature history](#temperature-history-in-the-eve-app).

## FAQ

**Do I need a tado subscription?** No. The default settings fit in the 100 requests per day that tado allows without one.

**Is my tado password stored?** No, the plugin never sees it: you sign in on tado's own page. It keeps an authorisation token in the Homebridge storage folder, which other Homebridge plugins could read. See [SECURITY.md](SECURITY.md).

**Can I use it together with Matter?** Yes. Keep your rooms in Matter and use this plugin for the rest. Its room thermostat tiles are hidden by default, so nothing appears twice.

**Why are readings up to 20 minutes old?** To stay within those 100 requests per day. If you show both heat pump and room items, each reading takes two requests and the delay becomes 36 minutes. With Auto-Assist or AI Assist (20 000 requests per day), you can set `dailyCallLimit` to `18000` and `pollSeconds` to `300` for a reading every 5 minutes. Changes you make from Apple Home are sent right away.

## Limits

- Unofficial API: it can break without notice.
- HomeKit has no access control per accessory: anyone in your home, guests, Siri and automations can use the switches. Enable only the controls you need.
- Cancelling a hot water boost is not documented. If tado refuses, the boost runs to its end.
- One installation tested so far: Homebridge 2.5.0, Node.js 24.22.2, macOS, plugin in a child bridge, home with a Heat Pump Optimizer X. Feedback from Raspberry Pi, Linux or Docker installations, and from homes without an optimizer, is welcome. Bug reports with **redacted** logs (see `discover`) are welcome.

## Troubleshooting

**Something wrong?** See [Authorisation and troubleshooting](https://github.com/tbrichant/homebridge-tado-x/blob/main/docs/TROUBLESHOOTING.md): log messages explained, finding the home ID by hand, revoking access.

To see the readings in the log, set `logReadings` to `changes`. To see what tado answers, set `discover` to `true`, restart, read the output, then set it back to `false`.

## Contributing

- [Report an issue](https://github.com/tbrichant/homebridge-tado-x/issues), with **redacted** logs (see `discover`). Never paste tokens or your home ID.
- [Pull requests](https://github.com/tbrichant/homebridge-tado-x/pulls) are welcome. Run `npm test` first.
- Security problems: use the private reporting described in [SECURITY.md](SECURITY.md), not a public issue.

## Credits

Endpoints were found by observing the tado web app and by reading the open source Home Assistant integration [ha-tado-x](https://github.com/exabird/ha-tado-x) and its forks. The Eve history format is known from [fakegato-history](https://github.com/simont77/fakegato-history) and [homebridge-lib](https://github.com/ebaauw/homebridge-lib). This code was written with an AI assistant and reviewed by the author.

## Disclaimer

Not affiliated with tado GmbH. "tado" is a trademark of its owner.

## License

MIT, see [LICENSE](LICENSE).
