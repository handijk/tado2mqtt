# Changelog

## 0.1.0

### Added

- Zones (heating, hot water, air conditioning) as `status/zones/<zone>/<item>`: temperature,
  humidity, heating power, target temperature, power, mode, action, overlay, open window, link.
- Home presence as `status/home/presence`, settable with `set/home/presence`.
- Commands: `set/zones/<zone>/target_temperature`, `mode`, `power`, `overlay`.
- Home Assistant discovery: one device per zone with a climate entity (or a hot water switch) and
  sensors, behind the home as the bridge device.
- A request budget for tado's 100 requests a day, with a reserve for commands and the api's own
  counters on `status/bridge/quota`.
- The device-flow login while running (`status/login` carries the url and the code), `--login`
  for the terminal, `--refresh-token` to start from a token obtained elsewhere.
- Docker image (`ghcr.io/handijk/tado2mqtt`), systemd installer (`--install`).
