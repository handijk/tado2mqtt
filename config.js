import path from 'node:path';
import {parseConfig} from 'mqtt-interfaces-core';
import pkg from './package.json' with {type: 'json'};

const stateDir = process.env.STATE_DIRECTORY || '.';

export const OPTIONS = {
    'state-dir': {
        type: 'string',
        describe: 'directory for the tokens and the request counters (default: $STATE_DIRECTORY)',
        default: stateDir,
    },
    'token-file': {
        type: 'string',
        describe: 'oauth token file (default: <state-dir>/tokens.json)',
        file: {format: 'json', describe: 'the refresh token, written after every rotation'},
    },
    'refresh-token': {
        type: 'string',
        describe: 'a refresh token from another tado client, used once when there is no token file yet',
        secret: true,
    },
    'home-id': {
        type: 'number',
        describe: 'the home to bridge (default: the first home of the account)',
    },
    'poll-interval': {
        type: 'number',
        describe: 'seconds between zone state polls (one api request each)',
        default: 1200,
    },
    'zones-interval': {
        type: 'number',
        describe: 'seconds between refreshes of the zone list and the home presence (two api requests each)',
        default: 21600,
    },
    'daily-limit': {
        type: 'number',
        describe: 'api requests per day the budget allows (tado allows 100 without auto-assist)',
        default: 100,
    },
    'budget-reserve': {
        type: 'number',
        describe: 'daily requests kept back for commands; polling stops when only these are left',
        default: 10,
    },
    termination: {
        type: 'string',
        describe:
            'how long a set/.../target_temperature overlay lasts: next_time_block (until the schedule changes), ' +
            'manual (until changed), or a number of seconds',
        default: 'next_time_block',
    },
    'zone-topics': {
        type: 'string',
        describe: 'name the zone topics after the zone name (keuken) or the zone id (3)',
        choices: ['name', 'id'],
        default: 'name',
    },
    login: {
        type: 'boolean',
        describe: 'run the device login on the terminal, store the tokens and exit',
        default: false,
    },
};

const config = parseConfig({
    pkg,
    options: OPTIONS,
    defaults: {name: 'tado'},
    examples: [
        ['$0 --login', 'log in once (device flow), the tokens go to <state-dir>/tokens.json'],
        ['$0 -u mqtt://broker', 'run in the foreground'],
        ['sudo $0 --install -n tado -u mqtt://broker', 'install as service tado2mqtt@tado'],
    ],
});

if (config.tokenFile === undefined) {
    config.tokenFile = path.join(config.stateDir, 'tokens.json');
}

export default config;
