<p align="center">
  <img src="https://raw.githubusercontent.com/tbrichant/homebridge-tado-x/main/branding/logo.png" alt="homebridge-tado-x logo" width="160">
</p>

# homebridge-tado-x

[![npm version](https://img.shields.io/npm/v/homebridge-tado-x)](https://www.npmjs.com/package/homebridge-tado-x)
[![Homebridge 1.8+ or 2.x](https://img.shields.io/badge/homebridge-1.8%2B%20%7C%202.x-purple)](https://homebridge.io)
[![Node.js version](https://img.shields.io/node/v/homebridge-tado-x)](https://nodejs.org)
[![Tests](https://github.com/tbrichant/homebridge-tado-x/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/tbrichant/homebridge-tado-x/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/npm/l/homebridge-tado-x)](https://github.com/tbrichant/homebridge-tado-x/blob/main/LICENSE)

**See and control your tado° X heat pump in Apple Home.**

<p align="center">
  <img src="https://raw.githubusercontent.com/tbrichant/homebridge-tado-x/main/branding/hot-water-tile.png" alt="Hot water tile in the Apple Home app: set to 55 °C, tank at 48.5 °C, heating" width="280"><br>
  <sub>The hot water tile in Apple Home (French interface): set to 55 °C, tank at 48.5 °C.</sub>
</p>

Matter brings your tado X rooms to Apple Home, but not the Heat Pump Optimizer X or room humidity. This plugin adds them: hot water temperature, heating status, boost, humidity, open windows and low batteries.

✓ No tado subscription needed &nbsp; ✓ Read-only by default &nbsp; ✓ Set up from the Homebridge UI

*Unofficial plugin, not affiliated with tado GmbH. [Know the limits](#limits).*

## Why

This plugin started with one need: getting the data of the **tado° Heat Pump Optimizer X** into HomeKit. The optimizer does not appear in the Apple Home app, since only tado X room devices reach it through Matter, and `homebridge-tado` does not support tado X. Hot water temperature, tank status and heat pump activity were only visible in the tado app.

Once the plugin could talk to the tado X API, it was easy to add what Matter does not bring to HomeKit: room humidity (Apple Home does not display it), open windows, low batteries and the home boost. The room thermostat tiles, which Matter already brings to HomeKit, were added simply because the data was there. They are hidden by default.

## Supported devices

| You have | What works |
|---|---|
| tado X rooms (thermostats, radiator valves) | **Rooms** items and the heating `boost` / `boostActive` |
| A Heat Pump Optimizer X | Also all **Hot water** and **Heating** items |

Without a Heat Pump Optimizer X, turn off the hot water and heat pump heating items, including the hot water temperature, which is on by default. If they stay on, the plugin says so in the log, stops asking for them and keeps the room items working. Tested so far on one home with a Heat Pump Optimizer X, with Homebridge 2.5.0 and Node.js 24.22.2 running on **macOS** (plugin in a child bridge). Homes without an optimizer, Raspberry Pi / Linux and Docker installations are handled but not yet tested on a real installation.

## What you can show

**Hot water** (needs a Heat Pump Optimizer X)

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

**Heating** (`heater`, `setpoint` and `active` need a Heat Pump Optimizer X; `boost` and `boostActive` work with any tado X home)

| Key | HomeKit type | What it shows / does |
|---|---|---|
| `heater` | Heater tile | Heat pump heating: temperature chosen with `temperatureSource` — `average` of the tado rooms (default), `room` (`referenceRoom`), or `setpoint` (fallbacks: room offline → average, no room → setpoint), setpoint (adjustable with `heating.heater.writable`, until the next schedule change by default), heating/idle, on/off (OFF until the next block, ON resumes the schedule). Other heating items go inside it. |
| `setpoint` | Temperature sensor | Heating setpoint |
| `active` | Occupancy sensor | Heating running |
| `boostActive` | Occupancy sensor | Home boost running (+1 API call per read) |
| `boost` | Switch | Boosts **all rooms**. **OFF resumes the schedule, which also cancels every manual override in every room** (+1 API call per read) |

**Rooms** (one accessory per tado room)

| Key | HomeKit type | What it shows |
|---|---|---|
| `rooms.humidity` | Humidity sensor | Room humidity (Matter does not expose it) |
| `rooms.openWindow` | Contact sensor | Open = tado detected an open window |
| `rooms.thermostats` | Thermostat | One tile per room: temperature, setpoint, heating, humidity. **Hidden by default** (`hidden: true`) because the valves already reach HomeKit through Matter. Changing it needs `rooms.thermostats.writable`; a change lasts until the next schedule change by default (`termination`: `NEXT_TIME_BLOCK`, `TIMER` + `timerMinutes`, or `MANUAL`). |
| `rooms.lowBattery` | Low battery status | Shown on the room's sensors when a valve or thermostat reports a low battery (devices read at most hourly) |

Both use the same extra API call per read. Room temperatures are not included: tado X thermostats already reach HomeKit through Matter.

### Layout in the Home app

Like the Daikin Cloud plugin, items are grouped:

- when the hot water `heater` tile is enabled, **every other hot water item goes inside it** (sensors and switches);
- heating items are grouped in **one "Heating" accessory** when two or more are enabled;
- `"separate": true` on any item keeps it as its own accessory (e.g. to put it in another room).

Depending on your iOS version, the Home app shows grouped items inside the tile or offers "Show as separate tiles" in the accessory settings.

> [!WARNING]
> **Unofficial.** This plugin talks to `hops.tado.com`, an undocumented API used by the tado web app. It is not affiliated with, endorsed by or supported by tado GmbH. tado can change or block this API at any time, and the plugin will stop working.
>
> **Read-only by default.** Nothing can be changed from HomeKit until you enable a switch or a tile's "can be changed from HomeKit" option. Writing has been tested on one installation only (Homebridge 2.5.0 on macOS, Node.js 24.22.2). Read [SECURITY.md](SECURITY.md) first.

## Getting started

Requires Node.js 22 or later (LTS versions 22, 24 and 26 are tested) and Homebridge 1.8+ or 2.x.

**1. Install the plugin.** In the Homebridge UI, open **Plugins**, search for `homebridge-tado-x` and install it. From a terminal:

```bash
sudo npm install -g homebridge-tado-x
```

**2. First configuration.** Open the plugin settings. **Leave "tado home ID" empty**, keep the default items (the hot water temperature is enabled by default) or pick the ones you want, save and restart Homebridge.

<p align="center">
  <img src="https://raw.githubusercontent.com/tbrichant/homebridge-tado-x/main/branding/config-screen.png" alt="Plugin settings in the Homebridge UI: tado home ID left empty, plugin name, default names, then the Hot water, Heating, Rooms, Layout and Advanced sections" width="480">
</p>

**3. Approve the plugin on tado.** Open the **Logs** page of the Homebridge UI. Between two lines of dashes you will see:

```
Authorise this plugin on your tado account: https://login.tado.com/oauth2/device?user_code=XXXXXX
(code XXXXXX, valid 5 min)
```

Open the link on any device (phone, computer), sign in to your tado account and approve. The plugin never sees your tado password. If the link expires, a new one appears 15 minutes later, up to 3 times; after that, restart Homebridge.

**4. Your tado home is found.** A few seconds after the approval, the plugin asks tado for the homes of your account (verified with a tado X account).

- **One home** (the usual case): the plugin uses it automatically. **"tado home ID" is optional**, there is nothing to copy. The log shows:

  ```
  Using your tado home (homeId 1234567). Setting "tado home ID" is optional with a single home.
  ```

- **Several homes:** the log lists them with their ID and name. Copy the ID of the one you want into **tado home ID**, save and restart. You do not need to approve again: the authorisation is kept (see [First start: authorisation](#first-start-authorisation)).

  ```
  Your tado account has several homes. Choose one:
    homeId 1234567  Home
    homeId 7654321  Holiday house
  ```

If tado does not answer the lookup, the log says so; find the home ID by hand: open [app.tado.com](https://app.tado.com) in a browser, open the developer tools (**Network** tab), reload the page and look for a request to `hops.tado.com/homes/<number>/…`. That number is your home ID.

**5. Check.** The accessories appear in the Home app. Everything is **read-only** until you enable a switch or a tile's "can be changed from HomeKit" option. To see the readings in the log, set `logReadings` to `changes`.

**Common log messages**

| Message | Meaning |
|---|---|
| `Read failed: cannot reach…` / `cannot resolve…` / `did not answer within 15 s` | tado cannot be reached from the Homebridge machine (no internet, DNS, tado down). The message says what to check; readings resume by themselves. `secure connection … refused` usually means a wrong date and time on the machine, or a proxy that inspects HTTPS. |
| `waiting for authorisation` | The tado link has not been approved yet. Look for the link higher in the log. |
| `tado refused the saved authorisation` | The authorisation was revoked (for example after a tado password change). Restart Homebridge and approve the new link. |
| `dailyCallLimit reached` / `reads paused` | The daily tado quota is protected; readings resume automatically. |
| `"homeId" is not a number` | Only digits go in "tado home ID". |

## Configuration

Everything can be set from the Homebridge UI. Minimal example:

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

| Option | Default | Notes |
|---|---|---|
| `homeId` | optional with one home | Your tado home ID (digits). Leave it empty if your tado account has a single home: the plugin finds and uses it at each start (one extra API call per start). Required if the account has several homes: the log lists them. See [Getting started](#getting-started). |
| `language` | `en` | Default names: `en` or `fr`. Every name can be overridden. |
| `pollSeconds` | `1200` | Raised automatically if it does not fit in `dailyCallLimit`. |
| `dailyCallLimit` | `90` | Hard limit enforced by the plugin, kept across restarts and reset when tado refills the quota. tado allows 100 requests/day without subscription, 20 000/day with Auto-Assist or AI Assist. |
| `hotWater.heater.setpointWritable` | `false` | The hot water tile may change the setpoint. |
| `hotWater.heater.powerWritable` | `false` | The hot water tile's on/off button may be used. |
| `heating.heater.writable` | `false` | The heating tile may change the heating setpoint and turn heating off. |
| `rooms.thermostats.writable` | `false` | Room thermostat tiles may change temperature and mode. |
| `hotWater.heater.setpointEdit` | `current` | `current` changes the setpoint of the running block (normal or reduced), `target` always changes the normal one. |
| `hotWater.heater.minSetpoint` | `45` | Lowest setpoint HomeKit may send. Cannot be set below 45 °C, see [Legionella](#legionella). |
| `logReadings` | `none` | Readings in the log: `none`, `changes` (only when a value changes) or `all` (every read). Commands, warnings and errors are always logged. |
| `discover` | `false` | Logs the raw API responses (heat pump, rooms, devices) and stops. The output is redacted so it can be shared: identifiers, names, serial numbers, coordinates and free texts are hidden; states (`CONNECTED`, `NORMAL`…), device types, temperatures, dates and firmware versions are kept. Read it before sharing anyway. |

## First start: authorisation

The plugin does not ask for your tado password. On first start it writes a link like `https://login.tado.com/oauth2/device?user_code=XXXXXX` in the Homebridge log. Open it, sign in to tado and approve. The plugin then keeps a refresh token in `tado-x-token.json` in the Homebridge storage folder (permissions 600).

The link is shown only when Homebridge starts, at most 3 times (each link is valid a few minutes, a new one every 15 min). After that, restart Homebridge to get a new one. If tado refuses the saved authorisation later (for example after a password change), the plugin does not write new links in the background: the readings show a fault in HomeKit and the log asks you to restart Homebridge.

To revoke access: delete that file and restart Homebridge, then change your tado password if you suspect the token leaked.

## How the setpoint is changed

tado has no "set hot water setpoint" call for heat pumps. The tado web app sends the whole weekly hot water schedule back with the new value, and the plugin does the same:

1. reads the current schedule,
2. checks its structure (7 days, 24 h each, both setpoints present) and refuses to send anything if it looks unexpected,
3. saves it to `tado-x-schedule-backup.json`,
4. sends it back with only the setpoint changed.

Your time blocks are never modified. Still, take a screenshot of your hot water schedule in the tado app before enabling writes.

## Legionella

Legionella bacteria live in water and multiply between about 20 and 45 °C; they do not survive above 60 °C. Breathing in droplets of contaminated water (a shower, for instance) can cause Legionnaires' disease, a serious pneumonia. Health and safety guidance such as the UK HSE's recommends storing hot water at 60 °C or more and distributing it at 50 °C or more ([HSE: Managing legionella in hot and cold water systems](https://www.hse.gov.uk/healthservices/legionella.htm)).

A heat pump often stores hot water lower than that to save energy, and relies on a periodic anti-legionella cycle that heats the tank to 60 °C or more. For that reason the plugin:

- **never sends a hot water setpoint below 45 °C**, the top of the growth range. `minSetpoint` can be raised but not lowered below 45 °C; a lower value in the config is raised to 45 °C with a warning;
- does not touch the anti-legionella cycle, which stays under the control of the heat pump and tado.

Keep the anti-legionella cycle of your heat pump enabled, especially if your normal setpoint is below 60 °C, and remember that the hot water "off" switch, if you enable it, can leave the tank cold for a long time.

## Limits

- Unofficial API: it can break without notice.
- HomeKit has no access control per accessory: anyone in your home, guests, Siri and automations can use the switches. Enable only the controls you need.
- Cancelling a hot water boost is not documented. If tado refuses, the boost runs to its end.
- One installation tested so far: Homebridge 2.5.0, Node.js 24.22.2, macOS, plugin in a child bridge, home with a Heat Pump Optimizer X. Feedback from Raspberry Pi, Linux or Docker installations, and from homes without an optimizer, is welcome. Bug reports with **redacted** logs (see `discover`) are welcome.

## Credits and disclosure

Endpoints were found by observing the tado web app and by reading the open source Home Assistant integration [ha-tado-x](https://github.com/exabird/ha-tado-x) and its forks. This code was written with an AI assistant and reviewed by the author.

## License

MIT, see [LICENSE](LICENSE). Not affiliated with tado GmbH. "tado" is a trademark of its owner.
