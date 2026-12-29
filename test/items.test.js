import {test, describe} from 'node:test';
import assert from 'node:assert/strict';

import {parseCommand, parseTermination, slugify, zoneItems, zoneKeys} from '../lib/items.js';

const state = ({power = 'ON', target = 20, overlay = null, hp = 0, open = null, temp = 19.4, hum = 55} = {}) => ({
    tadoMode: 'HOME',
    setting: {type: 'HEATING', power, temperature: target === null ? null : {celsius: target, fahrenheit: 68}},
    overlayType: overlay ? 'MANUAL' : null,
    overlay,
    openWindow: open,
    nextScheduleChange: {start: '2026-10-09T17:00:00Z', setting: {}},
    link: {state: 'ONLINE'},
    activityDataPoints: {heatingPower: {type: 'PERCENTAGE', percentage: hp, timestamp: 'x'}},
    sensorDataPoints: {
        insideTemperature: {celsius: temp, fahrenheit: 67, timestamp: 'x', type: 'TEMPERATURE'},
        humidity: {type: 'PERCENTAGE', percentage: hum, timestamp: 'x'},
    },
});

describe('zone keys', () => {
    test('names become slugs, ids stay ids', () => {
        assert.equal(slugify('Woonkamer'), 'woonkamer');
        assert.equal(slugify("Kids' room (2nd floor)"), 'kids_room_2nd_floor');
        assert.equal(slugify('Café'), 'café');
        assert.equal(slugify('   '), 'zone');
        const zones = [
            {id: 1, name: 'Keuken'},
            {id: 2, name: 'Bad kamer'},
        ];
        assert.deepEqual([...zoneKeys(zones).values()], ['keuken', 'bad_kamer']);
        assert.deepEqual([...zoneKeys(zones, 'id').values()], ['1', '2']);
    });

    test('two zones with the same name get their id appended', () => {
        const keys = zoneKeys([
            {id: 1, name: 'Kamer'},
            {id: 2, name: 'kamer'},
            {id: 3, name: 'Hal'},
        ]);
        assert.deepEqual([...keys.values()], ['kamer_1', 'kamer_2', 'hal']);
    });
});

describe('zone items', () => {
    test('a scheduled heating zone', () => {
        const items = zoneItems({id: 3, name: 'Keuken', type: 'HEATING'}, state({hp: 42}));
        assert.deepEqual(items, {
            id: 3,
            name: 'Keuken',
            type: 'HEATING',
            temperature: 19.4,
            humidity: 55,
            heating_power: 42,
            target_temperature: 20,
            power: 'ON',
            mode: 'auto',
            action: 'heating',
            overlay_active: false,
            overlay: null,
            open_window: false,
            open_window_remaining: null,
            link: 'ONLINE',
            next_schedule_change: '2026-10-09T17:00:00Z',
            tado_mode: 'HOME',
        });
    });

    test('an overlay is mode heat, power off is mode off and action off', () => {
        const overlay = {
            type: 'MANUAL',
            setting: {},
            termination: {
                type: 'TIMER',
                typeSkillBasedApp: 'NEXT_TIME_BLOCK',
                expiry: '2026-10-09T17:00:00Z',
                remainingTimeInSeconds: 600,
            },
        };
        const heat = zoneItems({id: 3, name: 'Keuken', type: 'HEATING'}, state({overlay, target: 22}));
        assert.equal(heat.mode, 'heat');
        assert.equal(heat.action, 'idle');
        assert.equal(heat.overlay_active, true);
        assert.deepEqual(heat.overlay, {
            termination: {
                type: 'TIMER',
                typeSkillBasedApp: 'NEXT_TIME_BLOCK',
                expiry: '2026-10-09T17:00:00Z',
                remainingTimeInSeconds: 600,
            },
        });
        const off = zoneItems({id: 3, name: 'Keuken', type: 'HEATING'}, state({power: 'OFF', target: null, hp: 0}));
        assert.equal(off.mode, 'off');
        assert.equal(off.action, 'off');
        assert.equal(off.target_temperature, null);
    });

    test('an open window and missing sensors', () => {
        const open = {detectedTime: 'x', durationInSeconds: 900, expiry: 'y', remainingTimeInSeconds: 300};
        const items = zoneItems({id: 4, name: 'Bad', type: 'HEATING'}, state({open}));
        assert.equal(items.open_window, true);
        assert.equal(items.open_window_remaining, 300);
        const hotWater = zoneItems(
            {id: 0, name: 'Hot Water', type: 'HOT_WATER'},
            {
                setting: {type: 'HOT_WATER', power: 'ON', temperature: null},
                activityDataPoints: {},
                sensorDataPoints: {},
            },
        );
        assert.equal(hotWater.temperature, null);
        assert.equal(hotWater.heating_power, null);
        assert.equal(hotWater.action, 'idle');
        assert.equal(hotWater.link, null);
    });
});

describe('commands', () => {
    test('terminations', () => {
        assert.equal(parseTermination('manual'), 'MANUAL');
        assert.equal(parseTermination('NEXT_TIME_BLOCK'), 'NEXT_TIME_BLOCK');
        assert.equal(parseTermination('auto'), 'AUTO');
        assert.equal(parseTermination(900), 900);
        assert.equal(parseTermination('1800'), 1800);
        assert.throws(() => parseTermination('later'), /unknown termination/);
    });

    test('target_temperature is an overlay with the default termination', () => {
        assert.deepEqual(parseCommand(['zones', 'keuken', 'target_temperature'], 21.5), {
            kind: 'overlay',
            zoneKey: 'keuken',
            setting: {power: 'ON', temperature: 21.5},
            termination: 'NEXT_TIME_BLOCK',
        });
        assert.deepEqual(parseCommand(['zones', 'keuken', 'target_temperature'], '19,5', {termination: 'manual'}), {
            kind: 'overlay',
            zoneKey: 'keuken',
            setting: {power: 'ON', temperature: 19.5},
            termination: 'MANUAL',
        });
        assert.throws(() => parseCommand(['zones', 'keuken', 'target_temperature'], 'warm'), /not a temperature/);
    });

    test('mode and power', () => {
        assert.deepEqual(parseCommand(['zones', 'keuken', 'mode'], 'auto'), {kind: 'clear', zoneKey: 'keuken'});
        assert.deepEqual(parseCommand(['zones', 'keuken', 'mode'], 'off').setting, {power: 'OFF'});
        assert.deepEqual(parseCommand(['zones', 'keuken', 'mode'], 'heat', {currentTarget: 20}).setting, {
            power: 'ON',
            temperature: 20,
        });
        assert.throws(() => parseCommand(['zones', 'keuken', 'mode'], 'heat'), /target temperature/);
        assert.throws(() => parseCommand(['zones', 'keuken', 'mode'], 'cool'), /auto, heat or off/);
        assert.deepEqual(parseCommand(['zones', 'keuken', 'power'], 'on'), {kind: 'clear', zoneKey: 'keuken'});
        assert.deepEqual(parseCommand(['zones', 'keuken', 'power'], false).setting, {power: 'OFF'});
        assert.throws(() => parseCommand(['zones', 'keuken', 'power'], 'maybe'), /on or off/);
    });

    test('an overlay object and the presence', () => {
        assert.deepEqual(parseCommand(['zones', 'keuken', 'overlay'], {temperature: 18, termination: 3600}), {
            kind: 'overlay',
            zoneKey: 'keuken',
            setting: {power: 'ON', temperature: 18},
            termination: 3600,
        });
        assert.deepEqual(parseCommand(['zones', 'keuken', 'overlay'], {power: 'off'}).setting, {power: 'OFF'});
        assert.throws(() => parseCommand(['zones', 'keuken', 'overlay'], {}), /needs a temperature/);
        // a misspelt off is not "on": it would heat to the given temperature and be answered as done
        assert.throws(
            () => parseCommand(['zones', 'keuken', 'overlay'], {power: 'of', temperature: 21}),
            /overlay power must be ON or OFF, not "of"/,
        );
        assert.deepEqual(parseCommand(['home', 'presence'], 'away'), {kind: 'presence', presence: 'AWAY'});
        assert.throws(() => parseCommand(['home', 'presence'], 'gone'), /HOME, AWAY or AUTO/);
        assert.throws(() => parseCommand(['zones', 'keuken', 'colour'], 1), /unknown item/);
        assert.throws(() => parseCommand(['weather'], 1), /unknown item/);
    });
});
