import {test, describe} from 'node:test';
import assert from 'node:assert/strict';

import {discoveryModel} from '../lib/hadiscovery.js';

describe('home assistant discovery', () => {
    const zones = [
        {key: 'keuken', zone: {id: 3, name: 'Keuken', type: 'HEATING'}},
        {key: 'hot_water', zone: {id: 0, name: 'Hot Water', type: 'HOT_WATER'}},
    ];

    test('the home is the bridge, every zone a device behind it', () => {
        const devices = discoveryModel({name: 'tado', zones, home: {id: 1, name: 'Thuis'}});
        assert.deepEqual(
            devices.map((d) => d.id),
            ['tado2mqtt_tado', 'tado2mqtt_tado_keuken', 'tado2mqtt_tado_hot_water'],
        );
        assert.equal(devices[0].device.name, 'tado Thuis');
        assert.deepEqual(devices[0].components.presence.ops, ['HOME', 'AWAY', 'AUTO']);
        assert.equal(devices[0].components.presence.cmd_t, 'tado/set/home/presence');
        assert.equal(devices[0].components.quota.val_tpl, '{{ value_json.val.used }}');
        assert.equal(devices[1].device.via_device, 'tado2mqtt_tado');
        assert.equal(devices[1].device.name, 'Keuken');
    });

    test('a heating zone is a climate entity on the status and set topics', () => {
        const [, keuken] = discoveryModel({name: 'tado', zones});
        const climate = keuken.components.climate;
        assert.equal(climate.p, 'climate');
        assert.equal(climate.uniq_id, 'tado2mqtt_tado_keuken_climate');
        assert.equal(climate.curr_temp_t, 'tado/status/zones/keuken/temperature');
        assert.equal(climate.curr_temp_tpl, '{{ value_json.val }}');
        assert.equal(climate.temp_stat_t, 'tado/status/zones/keuken/target_temperature');
        assert.equal(climate.temp_cmd_t, 'tado/set/zones/keuken/target_temperature');
        assert.equal(climate.mode_stat_t, 'tado/status/zones/keuken/mode');
        assert.equal(climate.mode_cmd_t, 'tado/set/zones/keuken/mode');
        assert.deepEqual(climate.modes, ['auto', 'heat', 'off']);
        assert.equal(climate.act_t, 'tado/status/zones/keuken/action');
        assert.equal(climate.temp_step, 0.5);
        assert.equal(climate.stat_t, undefined, 'a climate entity has no state topic');
        assert.equal(keuken.components.humidity.dev_cla, 'humidity');
        assert.equal(keuken.components.heating_power.stat_t, 'tado/status/zones/keuken/heating_power');
        assert.equal(keuken.components.open_window.pl_on, 'true');
        assert.equal(keuken.components.link.ent_cat, 'diagnostic');
    });

    test('hot water is a switch, plain payloads drop the templates', () => {
        const [, , hotWater] = discoveryModel({name: 'tado', zones, jsonPayloads: false});
        assert.equal(hotWater.components.power.p, 'switch');
        assert.equal(hotWater.components.power.cmd_t, 'tado/set/zones/hot_water/power');
        assert.equal(hotWater.components.power.val_tpl, undefined);
        assert.equal(hotWater.components.climate, undefined);
        const [, keuken] = discoveryModel({name: 'tado', zones, jsonPayloads: false});
        assert.equal(keuken.components.climate.curr_temp_tpl, undefined);
    });
});
