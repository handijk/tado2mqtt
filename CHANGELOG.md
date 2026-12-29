# Changelog

## 0.2.0

### Added

- Every command is answered on `result/<the same path>`: `{"ok": true, "ts"}` or
  `{"ok": false, "error", "ts"}`, not retained. Until now a failed command left one warn line in
  the log and nothing on MQTT. A command tado does not answer within 30 seconds is answered as
  failed.
- `status/bridge/error`: what is wrong while the adapter goes on, empty when nothing is. It says
  when the request budget has stopped polling (`connected` stays 2 and the zone values no longer
  move), when the rotated refresh token or the request counters could not be written, and when the
  token file holds no usable token.
- The state directory is checked at start: the adapter exits with the reason when `tokens.json` or
  `budget.json` cannot be written, where it used to find out at the next restart, with a login
  prompt.
- A lint rule: a `catch` or `.catch()` takes the error and uses it, or the line says why not.

### Changed

- A stored refresh token that is not accepted is tried three times before a login code is shown,
  and again before every new code. node-tado-client reports every failed refresh the same way, a
  network error included; one failed refresh used to end in a login prompt and the token was not
  tried again.
- The read after a command is taken from the command's part of the budget, so the status shows
  the result of a command also when polling is stopped. When that read fails, it is told the way a
  failed poll is.
- A zone tado lists without a state has its items cleared until a state is back, and an answer
  with a state for none of the zones is a failed poll.
- A token file that cannot be read stops the start; only a file that is not there is "no token".
- An overlay `power` other than `ON` or `OFF` is refused; anything but `OFF` used to mean `ON`.

### Fixed

- The api's own request counters were never read: node-tado-client has `getRatelimit()`, not a
  `rateLimit` property. `status/bridge/quota` showed only the adapter's own count, `api` was always
  null, and a 429 blocked for an hour instead of until the api's reset. After a failed request the
  adapter's own count stands; an answer without ratelimit headers no longer resets it.
- A dead session was never noticed while running: the check looked for words node-tado-client's
  messages do not contain. The adapter stayed at `connected` 1 and spent the request budget on
  retries, without a login prompt, until a restart. It now goes by the error's class and logs in
  again, with the stored token first.
- `--login` did not end by itself when the code expired: the check went by an error name the
  library does not set.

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
