# Security

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's private vulnerability reporting (Security tab → "Report a vulnerability").

This plugin is maintained by one person in their spare time. Reports are read and fixes are made on a **best-effort basis, with no announced or guaranteed delay**, for answers as well as for fixes. If a vulnerability is serious and no fix is available, the advisory will say how to protect yourself in the meantime (for example by disabling an option).

Never paste tokens, your home ID, or unredacted logs in an issue.

## Threat model

This is a small home automation plugin, but it holds a credential to your tado account and can change your heating and hot water. Here is what it protects, what it does not, and why.

### Assets

| Asset | Why it matters |
|---|---|
| tado refresh token | Gives access to your **whole tado account**, not only the heat pump: rooms, schedules, presence and geofencing data. |
| Hot water and heating behaviour | A wrong command can leave you without hot water, cancel your room overrides, or lower the tank temperature (legionella). |
| Your schedule | Changing the setpoint sends the full weekly schedule back to tado. |
| Temperature history (only with `eveHistory`) | About 4 weeks of temperatures, humidity and heating activity can show when a home is empty. |
| Personal data in logs | Room names (often children's first names), home ID. |

### What the plugin does

- **No password.** Authentication uses the OAuth 2.0 device code flow with tado's public client. You approve the plugin on tado's own login page.
- **Refresh token at rest:** stored in the Homebridge storage folder, file mode 600, written atomically (temporary file + rename) so a crash cannot corrupt it. tado rotates refresh tokens; the plugin refreshes them through a single shared promise so parallel requests cannot invalidate each other.
- **Read-only by default, least privilege.** Nothing can be changed from HomeKit unless the user enables it: a switch only exists if it was enabled, and each tile has its own "can be changed from HomeKit" options (hot water setpoint, hot water on/off, heating setpoint and on/off, room thermostats). Without them, tiles are read-only in HomeKit.
- **Setpoint guard rails:** integer only, between `minSetpoint` (default and hard floor 45 °C, legionella) and 65 °C. The value is checked again just before sending.
- **Schedule write safety:** the schedule read from tado is validated (7 days, full 24 h coverage, both setpoints present). If anything looks unexpected, nothing is sent. A backup of the previous schedule is written (mode 600) before every change.
- **Quota protection:** a hard daily call limit (`dailyCallLimit`), automatic adjustment of the polling interval, and a pause when tado reports few requests left. Commands may use a small reserve so you can still stop a boost. The call counter is kept on disk (it survives restarts), resets when tado refills the quota, and a restart loop delays the first read (1, 2, 4… up to 30 min). Pause and reset dates, from tado's header or from the file, are capped at 24 h.
- **Write allowlist:** every call that changes something at tado must match a known endpoint *and* a granted permission, checked in the HTTP layer itself, on top of the checks in each command. A bug elsewhere cannot send an unexpected write.
- **Network:** HTTPS only, to `login.tado.com` and `hops.tado.com`. 15 s timeout on every request. Only when `homeId` is empty, one read-only call to `my.tado.com/api/v2/me` per start finds the account's homes: only their IDs (and their names when there are several) are used and logged, nothing else from the account is logged or kept. No other host is contacted. No telemetry, no analytics.
- **Logs:** the home ID is not written in normal logs or in HomeKit serial numbers (except once, in clear, when the plugin looks up the homes of the account: see below). Discover mode output is redacted so it can be shared: everything under a sensitive key (names, identifiers, serial numbers, coordinates, network names, e-mails, tokens) is hidden whatever its type; other texts are hidden unless they look like a tado state value, a date or a version number, so unexpected fields are hidden rather than leaked; a last pass removes the home ID, serial numbers and e-mail addresses from the whole text. It is still the user's job to read it before sharing.

- **Files only in the Homebridge storage folder:** the token, the schedule backup, the quota counter and, with `eveHistory`, the temperature history, all mode 600. Nothing is written anywhere else.
- **TLS checks cannot be switched off:** if `NODE_TLS_REJECT_UNAUTHORIZED=0` is set for the Homebridge process, the plugin refuses to start, because the tado token could then be intercepted.
- **No unhandled errors:** API errors are handled where they happen, and any unexpected error during a read is caught and logged; the readings then show a fault in HomeKit.
- **Eve history is off by default.** It stays on the Homebridge machine, contains no room name, and is deleted when the option is turned off. Once enabled, anyone you share your Apple Home with can read it with the Eve app, and Eve keeps its own copy of what it has read. An error in this part is caught and does not stop the readings. A damaged history file is ignored.
- **No insecure mode, no Homebridge UI credentials:** the plugin only talks to tado. The 0.17.0 option that read a temperature from the Homebridge UI (it needed Homebridge in insecure mode) was removed in 0.18.0; if it is still in a config, it is ignored with a warning.
- **Home ID lookup:** when `homeId` is empty, the plugin asks tado for the homes of the account at each start (one read-only call to `my.tado.com/api/v2/me`). With a single home it uses it and logs its ID; with several it logs IDs and names, needed to choose. Nothing else from the account is logged or kept.
- **Token refresh failures are spaced out:** after a failed refresh (network or tado error), the next try waits 1, 2, 4… up to 30 minutes instead of retrying on every call, to avoid being rate-limited or blocked by tado.
- **Missing Heat Pump Optimizer X:** the heat pump items stop only after 3 "not found" answers in a row, so a passing error does not switch off hot water monitoring.
- **tado authorisation kept on transient errors:** the refresh token is deleted only when tado answers `invalid_grant` (token revoked or expired). Network errors, `server_error`, `temporarily_unavailable` and a refused OAuth client (`invalid_client`, logged as an error) keep it, so an outage at tado does not force a new authorisation.
- **No global write switch.** The old `writes` and `allowWrites` options are no longer read (a blanket switch would silently grant permissions added in later versions). They are reported in the log if still present.

### What the plugin cannot protect

- **Other Homebridge plugins.** Most setups run all plugins as the same OS user, often in the same process. Any other plugin can read the token file. Child bridges separate processes but not the OS user, so they do not prevent this. Only install plugins you trust; real isolation needs a separate OS user or container.
- **The Homebridge host.** Whoever controls the machine controls the token. Keep it patched and do not expose the Homebridge UI to the internet.
- **HomeKit sharing.** Everyone in your Apple Home, guests included, plus Siri and automations, can use any switch this plugin exposes. HomeKit has no per-accessory permission. Enable only the controls you are comfortable sharing with them.
- **tado itself.** The API is unofficial. Using it may conflict with tado's terms of use, and tado could block the client or the account. You use it at your own risk.
- **Device login link in the log.** During authorisation, a one-time link and code appear in the Homebridge log for a few minutes. Someone who sees them could approve the plugin with *their own* tado account, and the plugin would then read their home instead of yours. It does not give them access to your account. If the log ever shows a home you do not recognise, delete the token file and authorise again. To limit this, a login link is only shown when Homebridge starts, at most 3 times. If tado refuses the authorisation while the plugin is running, no new link is written: the token file is deleted, the log asks you to restart Homebridge, and readings show a fault in HomeKit.

## Known trade-offs

- The setpoint change rewrites the whole schedule (that is how the tado web app does it). There is no version check on tado's side, so a schedule change made in the tado app in the same second could be overwritten. The backup file lets you restore it.
- `heating.boost` OFF calls "resume schedule", which also cancels manual overrides in every room. This is tado's behaviour, documented in the UI and logged on every use.

## Supported versions

Only the latest release gets fixes, on a best-effort basis and without a guaranteed delay (see above). There is no long-term support for older versions.
