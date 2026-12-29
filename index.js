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
import {withResult} from './lib/result.js';
import {checkStateFiles} from './lib/state.js';

handleInstall(config);

const tado = new Tado();
const budgetFile = path.join(config.stateDir, 'budget.json');

// A token or a counter that cannot be kept is found out here, not at the next restart.
try {
    checkStateFiles(config.login ? [config.tokenFile] : [config.tokenFile, budgetFile]);
} catch (err) {
    createLogger({envPrefix: config.$envPrefix, level: config.verbosity}).error(`tado: ${err.message}`);
    process.exit(1);
}

if (config.login) {
    const log = createLogger({envPrefix: config.$envPrefix, level: config.verbosity});
    const abort = new AbortController();
    for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, () => abort.abort());
    }
    // set while the token is not on disk; the store has logged why
    let notStored = null;
    const store = new TokenStore(config.tokenFile, log, (text) => {
        notStored = text;
    });
    const ok =
        (await login({tado, store, seed: config.refreshToken, log, signal: abort.signal, once: true})) && !notStored;
    if (ok) {
        log.info(`tokens written to ${config.tokenFile}`);
        const me = await tado.getMe();
        for (const home of me.homes || []) {
            log.info(`  home ${home.id} "${home.name}"`);
        }
    }
    process.exit(ok ? 0 : 1);
}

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
    // every command is answered on <name>/result/<the same path>, see lib/result.js
    onSet: withResult({
        handler: (parts, value) => bridge.handleSet(parts, value),
        publish: (parts, result) => adapter.publish(adapter.topic('result', ...parts), result),
        log: {warn: (...args) => adapter.log.warn(...args)},
    }),
    onShutdown: () => bridge.stop(),
});

const budget = new Budget({
    dailyLimit: config.dailyLimit,
    reserve: config.budgetReserve,
    file: budgetFile,
    log: adapter.log,
});
bridge = new TadoBridge({tado, adapter, budget, config});

adapter.start();
bridge.start().catch((err) => {
    adapter.log.error(`tado: ${err.message}`);
    adapter.shutdown('error', 1);
});
