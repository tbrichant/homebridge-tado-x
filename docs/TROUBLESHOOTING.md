# Authorisation and troubleshooting

Back to the [README](../README.md).

## Common log messages

| Message | Meaning |
|---|---|
| `Read failed: cannot reach…` / `cannot resolve…` / `did not answer within 15 s` | tado cannot be reached from the Homebridge machine (no internet, DNS, tado down). The message says what to check; readings resume by themselves. `secure connection … refused` usually means a wrong date and time on the machine, or a proxy that inspects HTTPS. |
| `waiting for authorisation` | The tado link has not been approved yet. Look for the link higher in the log. |
| `tado refused the saved authorisation` | The authorisation was revoked (for example after a tado password change). Restart Homebridge and approve the new link. |
| `dailyCallLimit reached` / `reads paused` | The daily tado quota is protected; readings resume automatically. |
| `"homeId" is not a number` | Only digits go in "tado home ID". |

## Finding the home ID by hand

If tado does not answer when the plugin looks for your home, the log says so. Find the home ID by hand: open [app.tado.com](https://app.tado.com) in a browser, open the developer tools (**Network** tab), reload the page and look for a request to `hops.tado.com/homes/<number>/…`. That number is your home ID.

## Authorisation

The plugin does not ask for your tado password. On first start it writes a link like `https://login.tado.com/oauth2/device?user_code=XXXXXX` in the Homebridge log. Open it, sign in to tado and approve. The plugin then keeps a refresh token in `tado-x-token.json` in the Homebridge storage folder (permissions 600).

The link is shown only when Homebridge starts, at most 3 times (each link is valid a few minutes, a new one every 15 min). After that, restart Homebridge to get a new one. If tado refuses the saved authorisation later (for example after a password change), the plugin does not write new links in the background: the readings show a fault in HomeKit and the log asks you to restart Homebridge.

To revoke access: delete that file and restart Homebridge, then change your tado password if you suspect the token leaked. Homebridge backups contain this file too: do not share them.
