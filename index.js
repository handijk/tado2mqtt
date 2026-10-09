#!/usr/bin/env node
/**
 * tado2mqtt — the tado° cloud (my.tado.com) to MQTT.
 *
 * Heating zones, hot water and the home presence as retained status items, commands under
 * set/..., Home Assistant discovery, a request budget for tado's 100 requests a day. The login is
 * tado's device flow: the url and the code are logged and published on <name>/status/login until
 * someone approves them in a browser; `--login` runs it on the terminal and exits.
 */

import path from 'node:path';
import {Tado} from 'node-tado-client';
import {createAdapter, createLogger} from 'mqtt-interfaces-core';
import config from './config.js';
import pkg from './package.json' with {type: 'json'};
import {handle as handleInstall} from './lib/install.js';
import {login, TokenStore} from './lib/auth.js';
import {Budget} from './lib/budget.js';
import {TadoBridge} from './lib/bridge.js';
import {discoveryModel} from './lib/hadiscovery.js';

handleInstall(config);

const tado = new Tado();

if (config.login) {
    const log = createLogger({envPrefix: config.$envPrefix, level: config.verbosity});
    const abort = new AbortController();
    for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, () => abort.abort());
    }
    const store = new TokenStore(config.tokenFile, log);
    const ok = await login({tado, store, seed: config.refreshToken, log, signal: abort.signal, once: true});
    if (ok) {
        log.info(`tokens written to ${config.tokenFile}`);
        const me = await tado.getMe();
        for (const home of me.homes || []) {
            log.info(`  home ${home.id} "${home.name}"`);
        }
    }
    process.exit(ok ? 0 : 1);
}

const budget = new Budget({
    dailyLimit: config.dailyLimit,
    reserve: config.budgetReserve,
    file: path.join(config.stateDir, 'budget.json'),
});

let bridge = null;

const adapter = createAdapter({
    pkg,
    config,
    deviceLabel: 'tado',
    info: () => ({
        home: bridge && bridge.home ? bridge.home.id : null,
        pollInterval: config.pollInterval,
        zonesInterval: config.zonesInterval,
    }),
    discovery: () =>
        discoveryModel({
            name: config.name,
            jsonPayloads: config.jsonPayloads,
            zones: bridge ? bridge.zoneList() : [],
            home: bridge && bridge.home ? bridge.home : {},
        }),
    onSet: (parts, value) => bridge.handleSet(parts, value),
    onShutdown: () => bridge.stop(),
});

budget.log = adapter.log;
bridge = new TadoBridge({tado, adapter, budget, config});

adapter.start();
bridge.start().catch((err) => {
    adapter.log.error(`tado: ${err.message}`);
    adapter.shutdown('error', 1);
});
