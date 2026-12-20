# tado X endpoints (unofficial)

What this plugin uses, as observed in the tado web app (December 2026). Undocumented by tado: it can change at any time.

Base URL: `https://hops.tado.com`. Every call takes `Authorization: Bearer <access token>` and the web app adds `?ngsw-bypass=true`.

## Authentication

OAuth 2.0 device code flow on `https://login.tado.com/oauth2`, public client `1bb50063-6b0c-4d11-bd99-387f4a91cc46`, scope `offline_access`.

- `POST /device_authorize` → `device_code`, `user_code`, `verification_uri_complete`, `interval`, `expires_in`
- `POST /token` with `grant_type=urn:ietf:params:oauth:grant-type:device_code` until approved
- `POST /token` with `grant_type=refresh_token` later. **Refresh tokens rotate**: store the new one every time and never refresh twice in parallel.

## Quota

tado returns `ratelimit: "perday";r=<left>;t=<seconds until refill>`. 100 requests/day without subscription, 20 000/day with Auto-Assist or AI Assist. HTTP 429 when exhausted.

## Reading

| Call | Use |
|---|---|
| `GET /homes/{homeId}/heatPump` | Everything about the Heat Pump Optimizer X: `heating` and `domesticHotWater` blocks (see below) |
| `GET /homes/{homeId}/heatPump/domesticHotWater` | Hot water capabilities and the full weekly `schedule` |
| `GET /homes/{homeId}/rooms` | Rooms: `sensorDataPoints.insideTemperature.value`, `sensorDataPoints.humidity.percentage`, `setting`, `heatingPower.percentage`, `openWindow` (null when closed), `boostMode`, `connection.state`, `awayMode`, `holidayMode`, `nextScheduleChange` |
| `GET /homes/{homeId}/roomsAndDevices` | `rooms[].roomId`, `rooms[].devices[]` with `type` (VA04 valve…), `batteryState` (`NORMAL`…), `connection.state`, `hasBadSignal`, `childLockEnabled`, `temperatureAsMeasured`, `temperatureOffset`, `mountingState`, `firmwareVersion`; `otherDevices[]` (CK04 heat pump optimizer, IB02 bridge) |
| `GET /homes/{homeId}/programmer/domesticHotWater` | Hot water through a Wireless Receiver X (OpenTherm). Returns `"domesticHotWaterInterface": "NONE"` with a heat pump optimizer |

Useful fields of `domesticHotWater` in `/heatPump`:

```json
{
  "currentBlockSetpoint": { "setpointType": "TARGET", "setpointValue": { "valueType": "TEMPERATURE_C", "value": "55.0" } },
  "nextBlockSetpoint":    { "setpointType": "FALLBACK", "setpointValue": { "valueType": "TEMPERATURE_C", "value": "45.0" } },
  "currentTemperatureInCelsius": 49,
  "heatingActivityInPercent": 100,
  "manualOffActive": false,
  "tankIsFullyLoaded": false,
  "boostActive": false
}
```

Setpoint values are strings. Capabilities for the hot water setpoints: 8–65 °C, step 1.

## Writing

| Call | Effect |
|---|---|
| `POST /homes/{homeId}/heatPump/domesticHotWater/boost` | Starts a hot water boost (no body, 204) |
| `DELETE /homes/{homeId}/heatPump/domesticHotWater/boost` | Not confirmed: tried to cancel the boost |
| `POST /homes/{homeId}/heatPump/domesticHotWater/off` | Stops hot water production |
| `DELETE /homes/{homeId}/heatPump/domesticHotWater/off` | Resumes hot water production |
| `POST /homes/{homeId}/quickActions/boost` | Boosts all rooms |
| `POST /homes/{homeId}/quickActions/resumeSchedule` | Back to schedule in all rooms, cancels manual overrides |
| `PUT /homes/{homeId}/heatPump/domesticHotWater/schedule` | Replaces the weekly hot water schedule (204) |
| `POST /homes/{homeId}/heatPump/heating/manualControl` | Heat pump heating setpoint, as sent by the web app: `{"setting":{"power":"ON","temperature":{"value":20.5,"valueRaw":20.7,"precision":0.5}},"termination":{"type":"NEXT_TIME_BLOCK"}}`. Afterwards `heating.manualControlTermination` shows the end (`projectedExpiry`) |
| `DELETE /homes/{homeId}/heatPump/heating/manualControl` | Heating back to schedule |
| `POST /homes/{homeId}/rooms/{roomId}/manualControl` | Room override: `{"setting":{"power":"ON","temperature":{"value":21}},"termination":{"type":"NEXT_TIME_BLOCK"}}` (`TIMER` + `durationInSeconds`, or `MANUAL`); `power: "OFF"` = frost protection |
| `DELETE /homes/{homeId}/rooms/{roomId}/manualControl` | Room back to schedule |

### Changing the hot water setpoint

There is no dedicated call. The web app sends the full schedule (as returned in `GET .../domesticHotWater` → `schedule`) with `targetSetpointValue` (normal) or `fallbackSetpointValue` (reduced) changed:

```json
{
  "fallbackSetpointValue": { "valueType": "TEMPERATURE_C", "value": "45.0" },
  "targetSetpointValue":   { "valueType": "TEMPERATURE_C", "value": "55" },
  "monday": [
    { "start": "00:00", "end": "02:00", "setpoint": { "setpointType": "FALLBACK", "setpointValue": null } },
    { "start": "02:00", "end": "06:00", "setpoint": { "setpointType": "TARGET",   "setpointValue": null } }
  ],
  "...": "tuesday to sunday, same shape",
  "scheduleType": "..."
}
```

Each day must cover `00:00` to `24:00`. The capabilities allow at most 3 non-fallback blocks per day, 10 minutes minimum each.
