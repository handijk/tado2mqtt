import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {InvalidRefreshToken} from 'node-tado-client';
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

/**
 * The tado api as far as the bridge uses it, with a log of the calls. Like node-tado-client it has
 * no `rateLimit` property: the api's counters come from getRatelimit(), here from `limit`.
 */
function fakeTado() {
    const calls = [];
    const api = {
        calls,
        limit: {policy: {quota: 100, window: 86400}, current: {remaining: 90, resetsIn: 40000}},
        getRatelimit() {
            return api.limit;
        },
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
        published: [],
        pubStatus(item, value) {
            status.set(item, value);
            this.published.push(item);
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

function makeBridge({tado = fakeTado(), config = {}, retryMs} = {}) {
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
        retryMs,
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
        tado.limit = {policy: {quota: 100, window: 86400}, current: {remaining: 5, resetsIn: 1000}};
        await bridge.tick();
        await assert.rejects(bridge.tick(), /reserve/);
        await bridge.handleSet(['zones', 'keuken', 'mode'], 'off');
        assert.match(tado.calls.at(-2), /setZoneOverlays/, 'the command was not refused');
        assert.equal(tado.calls.at(-1), 'getZoneStates 1', 'nor the read that belongs to it');
        assert.equal(adapter.status.get('zones/keuken/overlay_active'), true, 'so the status shows what tado did');
        assert.equal(adapter.status.get('bridge/quota').remaining, 5);
        await bridge.handleSet(['home', 'presence'], 'away');
        assert.equal(tado.calls.at(-2), 'setPresence 1 AWAY');
        assert.equal(tado.calls.at(-1), 'getState 1', 'the same for the presence');
        cleanup();
    });

    test("a failed request is counted by us: the client's ratelimit is that of its last answered request", async () => {
        const tado = fakeTado();
        const {bridge, budget, cleanup} = makeBridge({tado});
        await bridge.tick();
        const before = budget.snapshot();
        assert.equal(before.used, 10);
        tado.getZoneStates = async () => {
            throw Object.assign(new Error('Request failed'), {response: {status: 502}});
        };
        await assert.rejects(bridge.tick(), /getZoneStates: http 502/);
        assert.equal(budget.snapshot().used, 11, 'not set back to what the api said one request ago');
        assert.equal(budget.snapshot().reset, before.reset, 'and the window does not move');
        cleanup();
    });

    test('polling stopped by the budget is said on bridge/error, and unsaid when a poll succeeds again', async (t) => {
        const tado = fakeTado();
        const {bridge, adapter, budget, cleanup} = makeBridge({tado});
        // a failed assertion must not leave the loop running: the test process would never end
        t.after(() => bridge.stop());
        await bridge.tick();
        tado.limit = {policy: {quota: 100, window: 86400}, current: {remaining: 5, resetsIn: 1000}};
        await bridge.tick();
        adapter.published.length = 0;
        const running = bridge.loop();
        await new Promise((r) => setTimeout(r, 5));
        assert.match(adapter.status.get('bridge/error'), /^polling stopped until \d{4}-.*daily budget reserve reached/);
        assert.ok(adapter.published.includes('bridge/quota'), 'the quota is published at the refusal too');
        assert.equal(adapter.connected, true, 'tado is still reachable, commands still work');
        bridge.stop();
        await running;
        tado.limit = {policy: {quota: 100, window: 86400}, current: {remaining: 80, resetsIn: 1000}};
        budget.state.used = 0;
        await bridge.tick();
        assert.equal(adapter.status.get('bridge/error'), '');
        cleanup();
    });

    test('a read after a command that fails is told like a failed poll; the command still went through', async () => {
        const tado = fakeTado();
        const {bridge, adapter, budget, cleanup} = makeBridge({tado});
        await bridge.tick();
        const getZoneStates = tado.getZoneStates;
        tado.getZoneStates = async () => {
            throw Object.assign(new Error('Request failed'), {response: {status: 502}});
        };
        await bridge.handleSet(['zones', 'keuken', 'target_temperature'], 21);
        assert.match(tado.calls.at(-1), /setZoneOverlays/);
        assert.equal(adapter.connected, false, 'the values on the broker are from before the command');
        // the last request of the day goes to the command: the read is refused, and that is said
        tado.getZoneStates = getZoneStates;
        await bridge.tick();
        assert.equal(adapter.connected, true);
        tado.limit = undefined; // the api says nothing: our own count stands
        budget.state.used = 99;
        await bridge.handleSet(['home', 'presence'], 'away');
        assert.equal(tado.calls.at(-1), 'setPresence 1 AWAY');
        assert.match(adapter.status.get('bridge/error'), /^polling stopped until .*daily request limit reached/);
        assert.equal(adapter.connected, true);
        cleanup();
    });

    test('a zone without a state loses its items and the zone list is read again, once', async () => {
        const tado = fakeTado();
        const {bridge, adapter, cleanup} = makeBridge({tado});
        await bridge.tick();
        assert.equal(adapter.status.get('zones/woonkamer/temperature'), 21);
        delete tado.states[5];
        await bridge.tick();
        assert.equal(adapter.status.has('zones/woonkamer/temperature'), false, 'not left as if it were current');
        assert.ok(adapter.cleared.includes('zones/woonkamer/target_temperature'));
        assert.equal(adapter.status.get('zones/keuken/temperature'), 19.4);
        assert.equal(adapter.connected, true);
        const before = tado.calls.length;
        await bridge.tick();
        assert.deepEqual(tado.calls.slice(before), ['getZones 1', 'getState 1', 'getZoneStates 1']);
        await bridge.tick();
        assert.equal(tado.calls.at(-2), 'getZoneStates 1', 'the list is not read again for the same zone');
        // the state is back: so are the items
        tado.states[5] = zoneState(20.5, 18);
        await bridge.tick();
        assert.equal(adapter.status.get('zones/woonkamer/temperature'), 20.5);
        cleanup();
    });

    test('an answer with a state for none of the zones is a failed poll', async (t) => {
        const tado = fakeTado();
        const {bridge, adapter, cleanup} = makeBridge({tado});
        // a failed assertion must not leave the loop running: the test process would never end
        t.after(() => bridge.stop());
        await bridge.tick();
        tado.states = {};
        await assert.rejects(bridge.tick(), /getZoneStates: no state for any of the 2 zone\(s\)/);
        assert.equal(bridge.failures, 1, 'counted, so the loop backs off');
        const running = bridge.loop();
        await new Promise((r) => setTimeout(r, 5));
        assert.equal(adapter.connected, false);
        assert.equal(adapter.status.get('zones/keuken/temperature'), 19.4, 'offline, the last values stay');
        bridge.stop();
        await running;
        cleanup();
    });

    test('a refresh the client reports as failed logs in again with the stored token; a 401 drops it', async (t) => {
        const tado = fakeTado();
        const {bridge, adapter, cleanup} = makeBridge({tado, config: {pollInterval: 0.02}});
        // a failed assertion must not leave the loop running: the test process would never end
        t.after(() => bridge.stop());
        bridge.store.write({refresh_token: 'stored'});
        await bridge.tick();
        const getZoneStates = tado.getZoneStates;
        // the client's own error, as it is: no name, the class is all there is
        tado.getZoneStates = async () => {
            tado.getZoneStates = getZoneStates;
            throw new InvalidRefreshToken('The refresh token has expired. Please call the authenticate method.');
        };
        let running = bridge.loop();
        await new Promise((r) => setTimeout(r, 40));
        assert.ok(tado.calls.includes('authenticate stored'), 'a new login, and the token on disk is tried');
        assert.equal(bridge.store.read(), 'stored');
        assert.equal(adapter.connected, true, 'and polling goes on after it');
        bridge.stop();
        await running;

        bridge.abort = new AbortController();
        tado.getZoneStates = async () => {
            tado.getZoneStates = getZoneStates;
            throw Object.assign(new Error('Request failed with status code 401'), {response: {status: 401}});
        };
        running = bridge.loop();
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(tado.calls.filter((c) => c.startsWith('authenticate')).at(-1), 'authenticate seed');
        bridge.stop();
        await running;
        cleanup();
    });

    test('a refresh token that cannot be written is said on bridge/error until one is written', async () => {
        const {bridge, adapter, cleanup} = makeBridge();
        const dir = path.dirname(bridge.store.file);
        // the directory of the token file is a file: every write fails, whoever runs the test
        fs.writeFileSync(path.join(dir, 'blocked'), '');
        bridge.store.file = path.join(dir, 'blocked', 'tokens.json');
        bridge.store.write({refresh_token: 'rotated'});
        assert.match(
            adapter.status.get('bridge/error'),
            /rotated refresh token could not be written to .*tokens\.json .*after a restart a login will be needed/,
        );
        fs.rmSync(path.join(dir, 'blocked'));
        bridge.store.write({refresh_token: 'rotated'});
        assert.equal(adapter.status.get('bridge/error'), '');
        cleanup();
    });

    test('request counters that cannot be written are said on bridge/error until they are written', async () => {
        const {bridge, adapter, budget, cleanup} = makeBridge();
        const dir = path.dirname(bridge.store.file);
        fs.writeFileSync(path.join(dir, 'blocked'), '');
        budget.file = path.join(dir, 'blocked', 'budget.json');
        budget.flush();
        assert.match(adapter.status.get('bridge/error'), /request counters could not be written to .*budget\.json/);
        fs.rmSync(path.join(dir, 'blocked'));
        budget.flush();
        assert.equal(adapter.status.get('bridge/error'), '');
        cleanup();
    });

    test('a token file without a usable token is said on bridge/error, and the login goes on without it', async (t) => {
        const tado = fakeTado();
        const {bridge, adapter, cleanup} = makeBridge({tado, config: {pollInterval: 0.02}});
        // a failed assertion must not leave the loop running: the test process would never end
        t.after(() => bridge.stop());
        fs.writeFileSync(bridge.store.file, '{"refresh_tok');
        const started = bridge.start();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(tado.calls[0], 'authenticate seed');
        assert.match(adapter.status.get('bridge/error'), /token file .* is not usable \(.*JSON.*\); a login is needed/);
        bridge.stop();
        await started;
        cleanup();
    });

    test('start logs in with the seed, publishes the prompt once it was refused three times and clears it after', async (t) => {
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
        const {bridge, adapter, cleanup} = makeBridge({tado, config: {pollInterval: 0.01}, retryMs: 1});
        // a failed assertion must not leave the loop running: the test process would never end
        t.after(() => bridge.stop());
        const started = bridge.start();
        assert.equal(adapter.status.get('bridge/error'), '', 'nothing wrong: the item is there and empty');
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(adapter.status.get('login').user_code, 'ABCD');
        assert.deepEqual(tado.calls, ['authenticate seed', 'authenticate seed', 'authenticate seed']);
        resolveLogin({refresh_token: 'fresh'});
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(adapter.status.has('login'), false);
        assert.equal(adapter.status.get('zones/keuken/temperature'), 19.4);
        bridge.stop();
        await started;
        cleanup();
    });
});
