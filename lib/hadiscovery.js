/**
 * Home Assistant discovery: the home as the bridge device, every zone as a device of its own
 * behind it with a climate entity (heating, air conditioning) or a switch (hot water), plus the
 * sensors. Pure: zones in, device blocks out.
 */

import {discoveryId, entity} from 'mqtt-interfaces-core';

const ADAPTER = 'tado2mqtt';

/**
 * @param {object} m
 * @param {string} m.name instance name / topic prefix
 * @param {boolean} m.jsonPayloads status payloads are {val, ts, lc}
 * @param {Array<{key: string, zone: {id: number, name: string, type: string}}>} m.zones
 * @param {{id?: number, name?: string}} [m.home]
 * @returns {Array<object>} device blocks for createAdapter's `discovery`
 */
export function discoveryModel({name, jsonPayloads = true, zones = [], home = {}}) {
    const bridgeId = discoveryId(ADAPTER, name);
    const tpl = jsonPayloads ? '{{ value_json.val }}' : undefined;
    const status = (item) => `${name}/status/${item}`;
    const set = (item) => `${name}/set/${item}`;

    const bridge = {
        id: bridgeId,
        device: {mf: 'tado', mdl: 'home', ...(home.name && {name: `tado ${home.name}`})},
        components: {
            presence: entity({
                id: bridgeId,
                name,
                item: 'home/presence',
                platform: 'select',
                label: 'Presence',
                jsonPayloads,
                command: true,
                icon: 'mdi:home-account',
                extra: {ops: ['HOME', 'AWAY', 'AUTO']},
            }),
            quota: entity({
                id: bridgeId,
                name,
                item: 'bridge/quota',
                platform: 'sensor',
                label: 'API requests today',
                jsonPayloads,
                category: 'diagnostic',
                icon: 'mdi:counter',
                extra: {val_tpl: jsonPayloads ? '{{ value_json.val.used }}' : '{{ value_json.used }}'},
            }),
        },
    };

    const devices = zones.map(({key, zone}) => {
        const id = `${bridgeId}_${key}`;
        const e = (item, platform, label, more = {}) =>
            entity({id, name, item: `zones/${key}/${item}`, platform, label, jsonPayloads, ...more});
        const components = {};
        if (zone.type === 'HOT_WATER') {
            components.power = e('power', 'switch', 'Hot water', {
                command: true,
                icon: 'mdi:water-boiler',
                extra: {pl_on: 'ON', pl_off: 'OFF', stat_on: 'ON', stat_off: 'OFF'},
            });
        } else {
            components.climate = {
                p: 'climate',
                uniq_id: `${id}_climate`,
                name: zone.type === 'AIR_CONDITIONING' ? 'Air conditioning' : 'Heating',
                curr_temp_t: status(`zones/${key}/temperature`),
                ...(tpl && {curr_temp_tpl: tpl}),
                temp_stat_t: status(`zones/${key}/target_temperature`),
                ...(tpl && {temp_stat_tpl: tpl}),
                temp_cmd_t: set(`zones/${key}/target_temperature`),
                mode_stat_t: status(`zones/${key}/mode`),
                ...(tpl && {mode_stat_tpl: tpl}),
                mode_cmd_t: set(`zones/${key}/mode`),
                modes: ['auto', 'heat', 'off'],
                act_t: status(`zones/${key}/action`),
                ...(tpl && {act_tpl: tpl}),
                min_temp: 5,
                max_temp: 25,
                temp_step: 0.5,
                temp_unit: 'C',
            };
            components.humidity = e('humidity', 'sensor', 'Humidity', {
                extra: {dev_cla: 'humidity', unit_of_meas: '%', stat_cla: 'measurement'},
            });
            components.heating_power = e('heating_power', 'sensor', 'Heating power', {
                icon: 'mdi:radiator',
                extra: {unit_of_meas: '%', stat_cla: 'measurement'},
            });
            components.open_window = e('open_window', 'binary_sensor', 'Open window', {
                extra: {dev_cla: 'window', pl_on: 'true', pl_off: 'false'},
            });
            components.overlay_active = e('overlay_active', 'binary_sensor', 'Manual override', {
                icon: 'mdi:hand-back-left',
                extra: {pl_on: 'true', pl_off: 'false'},
            });
        }
        components.link = e('link', 'sensor', 'Link', {category: 'diagnostic', icon: 'mdi:lan-connect'});
        return {
            id,
            device: {mf: 'tado', mdl: zone.type, name: zone.name, via_device: bridgeId},
            components,
        };
    });

    return [bridge, ...devices];
}
