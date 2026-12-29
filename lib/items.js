/**
 * The item table: a tado zone state becomes status items, a set/... topic becomes a command.
 * Pure functions; the api shapes are those of node-tado-client (my.tado.com v2).
 */

import {toBoolean} from 'mqtt-interfaces-core';

/** Topic level for a zone name: lower case, runs of anything but letters and digits become one `_`. */
export function slugify(name) {
    return (
        String(name)
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, '_')
            .replace(/^_+|_+$/g, '') || 'zone'
    );
}

/**
 * The topic level of a zone: its name as a slug (`--zone-topics name`) or its id. Two zones with
 * the same slug get the id appended, so a renamed zone never silently takes over another's topic.
 */
export function zoneKeys(zones, mode = 'name') {
    const keys = new Map();
    if (mode === 'id') {
        for (const zone of zones) {
            keys.set(zone.id, String(zone.id));
        }
        return keys;
    }
    const taken = new Map();
    for (const zone of zones) {
        const slug = slugify(zone.name);
        taken.set(slug, (taken.get(slug) || 0) + 1);
    }
    for (const zone of zones) {
        const slug = slugify(zone.name);
        keys.set(zone.id, taken.get(slug) > 1 ? `${slug}_${zone.id}` : slug);
    }
    return keys;
}

/** heatingPower is a percentage datapoint on heating zones; air conditioning reports acPower instead. */
function heatingPower(activity) {
    const hp = activity && activity.heatingPower;
    if (hp && typeof hp === 'object' && typeof hp.percentage === 'number') {
        return hp.percentage;
    }
    return null;
}

function terminationOf(overlay) {
    const t = overlay && overlay.termination;
    if (!t) {
        return null;
    }
    return {
        type: t.type,
        ...(t.typeSkillBasedApp && {typeSkillBasedApp: t.typeSkillBasedApp}),
        ...(t.expiry && {expiry: t.expiry}),
        ...(typeof t.remainingTimeInSeconds === 'number' && {remainingTimeInSeconds: t.remainingTimeInSeconds}),
    };
}

/**
 * Status items of one zone from its state (getZoneStates). Items are published under
 * `status/zones/<key>/<item>`; the names are api, see README.
 * @param {object} zone the zone from getZones (id, name, type)
 * @param {object} state the zone's state from getZoneStates
 */
export function zoneItems(zone, state) {
    const setting = state.setting || {};
    const power = setting.power || null;
    const overlay = state.overlay || null;
    const hp = heatingPower(state.activityDataPoints);
    const target =
        setting.temperature && typeof setting.temperature.celsius === 'number' ? setting.temperature.celsius : null;
    const sensors = state.sensorDataPoints || {};
    const temperature =
        sensors.insideTemperature && typeof sensors.insideTemperature.celsius === 'number'
            ? sensors.insideTemperature.celsius
            : null;
    const humidity =
        sensors.humidity && typeof sensors.humidity.percentage === 'number' ? sensors.humidity.percentage : null;
    const openWindow = state.openWindow !== null && state.openWindow !== undefined;
    const mode = power === 'OFF' ? 'off' : overlay ? 'heat' : 'auto';
    const action = power === 'OFF' ? 'off' : hp !== null && hp > 0 ? 'heating' : 'idle';
    return {
        id: zone.id,
        name: zone.name,
        type: zone.type,
        temperature,
        humidity,
        heating_power: hp,
        target_temperature: target,
        power,
        mode,
        action,
        overlay_active: Boolean(overlay),
        overlay: overlay ? {termination: terminationOf(overlay)} : null,
        open_window: openWindow,
        open_window_remaining:
            openWindow && typeof state.openWindow.remainingTimeInSeconds === 'number'
                ? state.openWindow.remainingTimeInSeconds
                : null,
        link: state.link && state.link.state ? state.link.state : null,
        next_schedule_change: state.nextScheduleChange ? state.nextScheduleChange.start : null,
        tado_mode: state.tadoMode || null,
    };
}

/**
 * An overlay termination for node-tado-client: MANUAL, NEXT_TIME_BLOCK, AUTO or a number of
 * seconds. Accepts the words in any case and numbers as strings.
 */
export function parseTermination(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.round(value);
    }
    const v = String(value === undefined || value === null ? '' : value)
        .trim()
        .toUpperCase();
    if (v === 'MANUAL' || v === 'NEXT_TIME_BLOCK' || v === 'AUTO') {
        return v;
    }
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) {
        return Math.round(n);
    }
    throw new Error(`unknown termination "${value}" (manual, next_time_block, auto or seconds)`);
}

function temperatureOf(value) {
    const n = typeof value === 'number' ? value : Number(String(value).replace(',', '.'));
    if (!Number.isFinite(n)) {
        throw new Error(`not a temperature: ${value}`);
    }
    return Math.round(n * 10) / 10;
}

/**
 * A command from `set/<parts...>` with its parsed payload.
 *
 *   set/zones/<key>/target_temperature  21.5        overlay: power ON at 21.5 °C, default termination
 *   set/zones/<key>/mode                auto|heat|off
 *   set/zones/<key>/power               on|off      off: overlay power OFF; on: back to the schedule
 *   set/zones/<key>/overlay             {"temperature": 21, "power": "ON", "termination": "manual"}
 *   set/home/presence                   HOME|AWAY|AUTO
 *
 * @returns {{kind: 'overlay', zoneKey: string, setting: object, termination: *} |
 *           {kind: 'clear', zoneKey: string} | {kind: 'presence', presence: string}}
 */
export function parseCommand(parts, value, {termination = 'NEXT_TIME_BLOCK', currentTarget} = {}) {
    if (parts[0] === 'home' && parts[1] === 'presence' && parts.length === 2) {
        const presence = String(value).trim().toUpperCase();
        if (!['HOME', 'AWAY', 'AUTO'].includes(presence)) {
            throw new Error(`presence must be HOME, AWAY or AUTO, not "${value}"`);
        }
        return {kind: 'presence', presence};
    }
    if (parts[0] !== 'zones' || parts.length !== 3) {
        throw new Error(`unknown item ${parts.join('/')}`);
    }
    const zoneKey = parts[1];
    const item = parts[2];
    const defaultTermination = parseTermination(termination);
    switch (item) {
        case 'target_temperature':
            return {
                kind: 'overlay',
                zoneKey,
                setting: {power: 'ON', temperature: temperatureOf(value)},
                termination: defaultTermination,
            };
        case 'mode': {
            const mode = String(value).trim().toLowerCase();
            if (mode === 'auto') {
                return {kind: 'clear', zoneKey};
            }
            if (mode === 'off') {
                return {kind: 'overlay', zoneKey, setting: {power: 'OFF'}, termination: defaultTermination};
            }
            if (mode === 'heat') {
                if (typeof currentTarget !== 'number') {
                    throw new Error('mode heat needs a known target temperature; set target_temperature instead');
                }
                return {
                    kind: 'overlay',
                    zoneKey,
                    setting: {power: 'ON', temperature: currentTarget},
                    termination: defaultTermination,
                };
            }
            throw new Error(`mode must be auto, heat or off, not "${value}"`);
        }
        case 'power': {
            const on = toBoolean(value);
            if (on === undefined) {
                throw new Error(`power must be on or off, not "${value}"`);
            }
            return on
                ? {kind: 'clear', zoneKey}
                : {kind: 'overlay', zoneKey, setting: {power: 'OFF'}, termination: defaultTermination};
        }
        case 'overlay': {
            const o = value && typeof value === 'object' ? value : {};
            const power = o.power === undefined ? 'ON' : String(o.power).trim().toUpperCase();
            if (power !== 'ON' && power !== 'OFF') {
                // a misspelt "off" must not switch the heating on and be answered as done
                throw new Error(`overlay power must be ON or OFF, not "${o.power}"`);
            }
            const setting = {power};
            if (power === 'ON') {
                if (o.temperature === undefined) {
                    throw new Error('overlay needs a temperature unless power is OFF');
                }
                setting.temperature = temperatureOf(o.temperature);
            }
            return {
                kind: 'overlay',
                zoneKey,
                setting,
                termination: o.termination === undefined ? defaultTermination : parseTermination(o.termination),
            };
        }
        default:
            throw new Error(`unknown item ${parts.join('/')}`);
    }
}
