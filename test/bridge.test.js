import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {Budget} from '../lib/budget.js';
import {TadoBridge} from '../lib/bridge.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};

const zoneState = (temp, target, hp = 0, overlay = null) => ({
    tadoMode: 'HOME',
    setting: {type: 'HEATING', power: 'ON', temperature: {celsius: target}},
    overlayType: overlay ? 'MANUAL' : null,
    overlay,
    openWindow: null,
    nextScheduleChange: null,
    link: {state: 'ONLINE'},
    activityDataPoints: {heatingPower: {type: 'PERCENTAGE', percentage: hp}},
    sensorDataPoints: {insideTemperature: {celsius: temp}, humidity: {percentage: 50}},
});

/** The tado api as far as the bridge uses it, with a log of the calls. */
function fakeTado() {
    const calls = [];
    const api = {
        calls,
        rateLimit: {policy: {quota: 100, window: 86400}, current: {remaining: 90, resetsIn: 40000}},
        zones: [
            {id: 3, name: 'Keuken', type: 'HEATING'},
            {id: 5, name: 'Woonkamer', type: 'HEATING'},
        ],
        states: {3: zoneState(19.4, 20, 30), 5: zoneState(21, 18)},
        presence: 'HOME',
        setTokenCallback() {},
        async authenticate(refresh) {
            calls.push(`authenticate ${refresh}`);
            return [undefined, Promise.resolve({refresh_token: 'r'})];
        },
        async getMe() {
            calls.push('getMe');
            return {homes: [{id: 1, name: 'Thuis'}]};
        },
        async getZones(homeId) {
            calls.push(`getZones ${homeId}`);
            return api.zones;
        },
        async getState(homeId) {
            calls.push(`getState ${homeId}`);
            return {presence: api.presence, presenceLocked: false};
        },
        async getZoneStates(homeId) {
            calls.push(`getZoneStates ${homeId}`);
            return {zoneStates: api.states};
        },
        async setZoneOverlays(homeId, overlays, termination) {
            calls.push(`setZoneOverlays ${homeId} ${JSON.stringify(overlays)} ${termination}`);
            const o = overlays[0];
            api.states[o.zone_id] = zoneState(19.4, o.temperature ? o.temperature.celsius : null, 0, {type: 'MANUAL'});
        },
        async clearZoneOverlays(homeId, ids) {
            calls.push(`clearZoneOverlays ${homeId} ${ids.join(',')}`);
            api.states[ids[0]] = zoneState(19.4, 20, 0);
        },
        async setPresence(homeId, presence) {
            calls.push(`setPresence ${homeId} ${presence}`);
            api.presence = presence;
        },
    };
    return api;
}

/** An adapter that records what the bridge publishes. */
function fakeAdapter() {
    const status = new Map();
    const cleared = [];
    let discoveries = 0;
    return {
        log,
        status,
        cleared,
        get discoveries() {
            return discoveries;
        },
        pubStatus(item, value) {
            status.set(item, value);
        },
        clearStatus(item) {
            status.delete(item);
            cleared.push(item);
        },
        setDeviceConnected(v) {
            this.connected = v;
        },
        markDiscoveryDirty() {},
        publishDiscovery() {
            discoveries++;
        },
    };
}

function makeBridge({tado = fakeTado(), config = {}} = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
    const adapter = fakeAdapter();
    const budget = new Budget({dailyLimit: 100, reserve: 10});
    const bridge = new TadoBridge({
        tado,
        adapter,
        budget,
        config: {
            tokenFile: path.join(dir, 'tokens.json'),
            refreshToken: 'seed',
            pollInterval: 1200,
            zonesInterval: 21600,
            termination: 'next_time_block',
            zoneTopics: 'name',
            ...config,
        },
        log,
    });
    return {bridge, adapter, tado, budget, cleanup: () => fs.rmSync(dir, {recursive: true})};
}

describe('bridge', () => {
    test('one tick: the home, the zones, the presence and the states, within four requests', async () => {
        const {bridge, adapter, tado, budget, cleanup} = makeBridge();
        bridge.loggedIn = true;
        await bridge.tick();
        assert.deepEqual(tado.calls, ['getMe', 'getZones 1', 'getState 1', 'getZoneStates 1']);
        assert.equal(adapter.status.get('home/name'), 'Thuis');
        assert.equal(adapter.status.get('home/presence'), 'HOME');
        assert.equal(adapter.status.get('bridge/zones'), 2);
        assert.equal(adapter.status.get('zones/keuken/temperature'), 19.4);
        assert.equal(adapter.status.get('zones/keuken/heating_power'), 30);
        assert.equal(adapter.status.get('zones/keuken/action'), 'heating');
        assert.equal(adapter.status.get('zones/woonkamer/target_temperature'), 18);
        assert.equal(adapter.status.get('zones/woonkamer/mode'), 'auto');
        assert.equal(adapter.connected, true);
        assert.equal(adapter.discoveries, 1);
        assert.equal(adapter.status.get('bridge/quota').used, 10, "the api's counter wins");
        assert.equal(budget.snapshot().used, 10);
        assert.deepEqual(
            bridge.zoneList().map((z) => z.key),
            ['keuken', 'woonkamer'],
        );
        // the next tick is one request: the zone list is fresh
        await bridge.tick();
        assert.equal(tado.calls.length, 5);
        assert.equal(tado.calls.at(-1), 'getZoneStates 1');
        cleanup();
    });

    test('a renamed zone moves topics and clears the old ones, a gone zone is forgotten', async () => {
        const {bridge, adapter, tado, cleanup} = makeBridge();
        await bridge.tick();
        tado.zones = [{id: 3, name: 'Kitchen', type: 'HEATING'}];
        bridge.zonesAt = 0;
        await bridge.tick();
        assert.ok(adapter.cleared.includes('zones/keuken/temperature'));
        assert.ok(adapter.cleared.includes('zones/woonkamer/temperature'));
        assert.equal(adapter.status.get('zones/kitchen/temperature'), 19.4);
        assert.equal(adapter.status.has('zones/keuken/temperature'), false);
        assert.deepEqual(
            bridge.zoneList().map((z) => z.key),
            ['kitchen'],
        );
        assert.equal(adapter.discoveries, 2);
        cleanup();
    });

    test('commands reach the api and the status follows from a poll, not from the command', async () => {
        const {bridge, adapter, tado, cleanup} = makeBridge();
        await bridge.tick();
        await bridge.handleSet(['zones', 'keuken', 'target_temperature'], 21.5);
        assert.equal(
            tado.calls.at(-2),
            'setZoneOverlays 1 [{"zone_id":3,"power":"ON","temperature":{"celsius":21.5,"fahrenheit":70.7}}] NEXT_TIME_BLOCK',
        );
        assert.equal(tado.calls.at(-1), 'getZoneStates 1');
        assert.equal(adapter.status.get('zones/keuken/target_temperature'), 21.5);
        assert.equal(adapter.status.get('zones/keuken/mode'), 'heat');
        await bridge.handleSet(['zones', 'keuken', 'mode'], 'auto');
        assert.equal(tado.calls.at(-2), 'clearZoneOverlays 1 3');
        assert.equal(adapter.status.get('zones/keuken/mode'), 'auto');
        await bridge.handleSet(['zones', 'keuken', 'mode'], 'heat');
        assert.match(tado.calls.at(-2), /"celsius":20/);
        await bridge.handleSet(['home', 'presence'], 'away');
        assert.equal(tado.calls.at(-2), 'setPresence 1 AWAY');
        assert.equal(adapter.status.get('home/presence'), 'AWAY');
        await assert.rejects(bridge.handleSet(['zones', 'zolder', 'mode'], 'auto'), /unknown zone/);
        await assert.rejects(bridge.handleSet(['zones', 'keuken', 'mode'], 'cool'), /auto, heat or off/);
        cleanup();
    });

    test('the budget refuses polling at the reserve but still lets a command through', async () => {
        const tado = fakeTado();
        const {bridge, adapter, cleanup} = makeBridge({tado});
        await bridge.tick();
        // the api reports 5 requests left: the next poll goes through and takes that over
        tado.rateLimit = {policy: {quota: 100, window: 86400}, current: {remaining: 5, resetsIn: 1000}};
        await bridge.tick();
        await assert.rejects(bridge.tick(), /reserve/);
        await bridge.handleSet(['zones', 'keuken', 'mode'], 'off');
        assert.match(
            tado.calls.at(-1),
            /setZoneOverlays/,
            'the poll after the command is refused, the command was not',
        );
        assert.equal(adapter.status.get('bridge/quota').remaining, 5);
        cleanup();
    });

    test('start logs in with the seed, publishes the prompt while waiting and clears it after', async () => {
        const tado = fakeTado();
        let resolveLogin;
        tado.authenticate = async (refresh) => {
            tado.calls.push(`authenticate ${refresh}`);
            return [
                {
                    expires_in: 300,
                    user_code: 'ABCD',
                    verification_uri: 'https://login.tado.com/oauth2/device',
                    verification_uri_complete: 'https://login.tado.com/oauth2/device?user_code=ABCD',
                },
                new Promise((resolve) => {
                    resolveLogin = resolve;
                }),
            ];
        };
        const {bridge, adapter, cleanup} = makeBridge({tado, config: {pollInterval: 0.01}});
        const started = bridge.start();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(adapter.status.get('login').user_code, 'ABCD');
        assert.equal(tado.calls[0], 'authenticate seed');
        resolveLogin({refresh_token: 'fresh'});
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(adapter.status.has('login'), false);
        assert.equal(adapter.status.get('zones/keuken/temperature'), 19.4);
        bridge.stop();
        await started;
        cleanup();
    });
});
