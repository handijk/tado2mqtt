/**
 * The bridge: logs in, polls the zones within the budget, publishes items, executes commands.
 * Everything that touches MQTT goes through the adapter it is given (pubStatus, clearStatus,
 * setDeviceConnected, publishDiscovery), everything that touches tado through the client, so a
 * test can hand in fakes for both.
 */

import {login as deviceLogin, TokenStore} from './auth.js';
import {parseCommand, zoneItems, zoneKeys} from './items.js';

const sleep = (ms, signal) =>
    new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(t);
            resolve();
        });
    });

/** Which zones to publish: everything with a state; the api lists AIR_CONDITIONING too. */
export class TadoBridge {
    /**
     * @param {object} a
     * @param {object} a.tado node-tado-client instance
     * @param {object} a.adapter from createAdapter (log, pubStatus, clearStatus, setDeviceConnected, markDiscoveryDirty, publishDiscovery)
     * @param {import('./budget.js').Budget} a.budget
     * @param {object} a.config pollInterval, zonesInterval (seconds), homeId, termination, zoneTopics, tokenFile, refreshToken
     * @param {object} [a.log] default adapter.log
     */
    constructor({tado, adapter, budget, config, log}) {
        this.tado = tado;
        this.adapter = adapter;
        this.budget = budget;
        this.config = config;
        this.log = log || adapter.log;
        this.store = new TokenStore(config.tokenFile, this.log);
        this.abort = new AbortController();
        this.home = null; // {id, name}
        this.zones = new Map(); // zone id → {zone, key, items}
        this.keys = new Map(); // zone id → key
        this.zonesAt = 0;
        this.loggedIn = false;
        this.failures = 0;
    }

    /** The zones for discovery, in api order. */
    zoneList() {
        return [...this.zones.values()].map(({zone, key}) => ({zone, key}));
    }

    zoneByKey(key) {
        for (const entry of this.zones.values()) {
            if (entry.key === key) {
                return entry;
            }
        }
        return null;
    }

    /** One api request within the budget: counted, the api's rate limit taken over, a 429 blocking. */
    async request(what, fn, {priority = 'background'} = {}) {
        this.budget.take({priority});
        try {
            const result = await fn();
            this.budget.record({rateLimit: this.tado.rateLimit});
            this.failures = 0;
            return result;
        } catch (err) {
            const status = err && err.response && err.response.status;
            this.budget.record({rateLimit: this.tado.rateLimit, status});
            this.failures++;
            throw new Error(`${what}: ${status ? `http ${status}` : err.message}`);
        } finally {
            this.adapter.pubStatus('bridge/quota', this.budget.snapshot());
        }
    }

    /** Log in (blocks until approved), then the loop. */
    async start() {
        this.log.info('tado: logging in');
        this.loggedIn = await deviceLogin({
            tado: this.tado,
            store: this.store,
            seed: this.config.refreshToken,
            log: this.log,
            signal: this.abort.signal,
            onPrompt: (prompt) => {
                if (prompt) {
                    this.adapter.pubStatus('login', prompt);
                } else {
                    this.adapter.clearStatus('login');
                }
            },
        });
        if (!this.loggedIn) {
            return;
        }
        await this.loop();
    }

    async loop() {
        const signal = this.abort.signal;
        while (!signal.aborted) {
            let waitMs = this.config.pollInterval * 1000;
            try {
                await this.tick();
            } catch (err) {
                if (err.name === 'BudgetError') {
                    this.log.warn(`tado: ${err.message}`);
                    waitMs = Math.max(waitMs, Math.min(err.waitMs, 6 * 60 * 60 * 1000));
                } else {
                    this.log.warn(`tado: ${err.message}`);
                    this.adapter.setDeviceConnected(false);
                    if (/InvalidRefreshToken|not authenticated|http 401/i.test(err.message)) {
                        this.log.warn('tado: the session is gone, logging in again');
                        this.store.clear();
                        this.loggedIn = false;
                        await this.start();
                        return;
                    }
                    // back off on repeated failures, never past one poll interval
                    waitMs = Math.min(waitMs, 60_000 * 2 ** Math.min(this.failures, 6));
                }
            }
            await sleep(waitMs, signal);
        }
    }

    /** One cycle: the home once, the zone list and presence every zones-interval, the states every poll. */
    async tick() {
        if (!this.home) {
            await this.discoverHome();
        }
        if (this.zones.size === 0 || Date.now() - this.zonesAt >= this.config.zonesInterval * 1000) {
            await this.refreshZones();
            await this.refreshPresence();
        }
        await this.pollStates();
        this.adapter.setDeviceConnected(true);
    }

    async discoverHome() {
        const me = await this.request('getMe', () => this.tado.getMe());
        const homes = me.homes || [];
        const home = this.config.homeId ? homes.find((h) => h.id === this.config.homeId) : homes[0];
        if (!home) {
            throw new Error(
                this.config.homeId
                    ? `home ${this.config.homeId} is not one of this account's homes (${homes.map((h) => h.id).join(', ')})`
                    : 'the account has no home',
            );
        }
        this.home = {id: home.id, name: home.name};
        this.log.info(`tado: home "${home.name}" (${home.id})`);
        this.adapter.pubStatus('home/id', home.id);
        this.adapter.pubStatus('home/name', home.name);
    }

    async refreshZones() {
        const zones = await this.request('getZones', () => this.tado.getZones(this.home.id));
        const keys = zoneKeys(zones, this.config.zoneTopics);
        const seen = new Set();
        let changed = false;
        for (const zone of zones) {
            seen.add(zone.id);
            const key = keys.get(zone.id);
            const known = this.zones.get(zone.id);
            if (!known) {
                this.zones.set(zone.id, {zone, key, items: null});
                this.log.info(`tado: zone "${zone.name}" (${zone.id}, ${zone.type}) → zones/${key}`);
                changed = true;
            } else if (known.key !== key || known.zone.name !== zone.name || known.zone.type !== zone.type) {
                this.log.info(`tado: zone ${zone.id} is now "${zone.name}" → zones/${key}`);
                this.forgetItems(known);
                this.zones.set(zone.id, {zone, key, items: null});
                changed = true;
            }
        }
        for (const [id, entry] of this.zones) {
            if (!seen.has(id)) {
                this.log.info(`tado: zone "${entry.zone.name}" (${id}) is gone`);
                this.forgetItems(entry);
                this.zones.delete(id);
                changed = true;
            }
        }
        this.zonesAt = Date.now();
        this.adapter.pubStatus('bridge/zones', zones.length);
        if (changed) {
            this.adapter.markDiscoveryDirty();
            this.adapter.publishDiscovery();
        }
    }

    forgetItems(entry) {
        if (!entry.items) {
            return;
        }
        for (const item of Object.keys(entry.items)) {
            this.adapter.clearStatus(`zones/${entry.key}/${item}`);
        }
        entry.items = null;
    }

    async refreshPresence() {
        const state = await this.request('getState', () => this.tado.getState(this.home.id));
        this.adapter.pubStatus('home/presence', state.presence);
        this.adapter.pubStatus('home/presence_locked', Boolean(state.presenceLocked));
    }

    async pollStates() {
        const {zoneStates = {}} = await this.request('getZoneStates', () => this.tado.getZoneStates(this.home.id));
        for (const [id, entry] of this.zones) {
            const state = zoneStates[String(id)];
            if (!state) {
                continue;
            }
            const items = zoneItems(entry.zone, state);
            for (const [item, value] of Object.entries(items)) {
                this.adapter.pubStatus(`zones/${entry.key}/${item}`, value);
            }
            entry.items = items;
        }
    }

    /** `set/<parts...>`: a command, then a poll so the status reflects the device, not the command. */
    async handleSet(parts, value) {
        if (!this.home) {
            throw new Error('not connected to tado yet');
        }
        const entry = parts[0] === 'zones' ? this.zoneByKey(parts[1]) : null;
        if (parts[0] === 'zones' && !entry) {
            throw new Error(`unknown zone ${parts[1]}`);
        }
        const command = parseCommand(parts, value, {
            termination: this.config.termination,
            currentTarget: entry && entry.items ? entry.items.target_temperature : undefined,
        });
        const priority = 'command';
        switch (command.kind) {
            case 'presence':
                await this.request('setPresence', () => this.tado.setPresence(this.home.id, command.presence), {
                    priority,
                });
                this.log.info(`tado: presence ${command.presence}`);
                await this.refreshPresence().catch((err) => this.log.warn(`tado: ${err.message}`));
                return;
            case 'clear':
                await this.request(
                    'clearZoneOverlays',
                    () => this.tado.clearZoneOverlays(this.home.id, [entry.zone.id]),
                    {
                        priority,
                    },
                );
                this.log.info(`tado: ${entry.zone.name} back to the schedule`);
                break;
            case 'overlay': {
                const setting = {zone_id: entry.zone.id, power: command.setting.power};
                if (command.setting.power === 'ON') {
                    const c = command.setting.temperature;
                    setting.temperature = {celsius: c, fahrenheit: Math.round((c * 1.8 + 32) * 10) / 10};
                }
                await this.request(
                    'setZoneOverlays',
                    () => this.tado.setZoneOverlays(this.home.id, [setting], command.termination),
                    {priority},
                );
                this.log.info(
                    `tado: ${entry.zone.name} ${command.setting.power}${
                        command.setting.temperature !== undefined ? ` ${command.setting.temperature} °C` : ''
                    } (${command.termination})`,
                );
                break;
            }
        }
        await this.pollStates().catch((err) => this.log.warn(`tado: ${err.message}`));
    }

    stop() {
        this.abort.abort();
        this.budget.flush();
    }
}
