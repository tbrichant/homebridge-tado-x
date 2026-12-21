# Hot water: setpoint and legionella

Back to the [README](../README.md).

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
