/**
 * The bridge: logs in, polls the zones within the budget, publishes items, executes commands.
 * Everything that touches MQTT goes through the adapter it is given (pubStatus, clearStatus,
 * setDeviceConnected, publishDiscovery), everything that touches tado through the client, so a
 * test can hand in fakes for both.
 */

import {AuthError} from 'node-tado-client';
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
     * @param {number} [a.retryMs] the login's pause between tries (default: its own, 30 s)
     */
    constructor({tado, adapter, budget, config, log, retryMs}) {
        this.tado = tado;
        this.adapter = adapter;
        this.budget = budget;
        this.config = config;
        this.log = log || adapter.log;
        this.retryMs = retryMs;
        this.problems = new Map(); // what is wrong while the bridge goes on: key → text
        this.store = new TokenStore(config.tokenFile, this.log, (text) => this.problem('tokens', text));
        this.budget.onProblem = (text) => this.problem('budget', text);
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

    /**
     * A standing problem that does not stop the bridge (null: it is over). All of them are one
     * line on `status/bridge/error`, '' when there is none.
     */
    problem(key, text) {
        if ((this.problems.get(key) ?? null) === (text || null)) {
            return;
        }
        if (text) {
            this.problems.set(key, text);
        } else {
            this.problems.delete(key);
        }
        this.publishProblems();
    }

    publishProblems() {
        this.adapter.pubStatus('bridge/error', [...this.problems.values()].join('; '));
    }

    /**
     * One api request within the budget: counted, the api's rate limit taken over, a 429 blocking.
     * The client keeps the ratelimit of its last answered request, so it is only read after one.
     */
    async request(what, fn, {priority = 'background'} = {}) {
        this.budget.take({priority});
        try {
            const result = await fn();
            this.budget.record({rateLimit: this.tado.getRatelimit()});
            this.failures = 0;
            return result;
        } catch (err) {
            const status = err && err.response && err.response.status;
            this.budget.record({status});
            this.failures++;
            const failure = new Error(`${what}: ${status ? `http ${status}` : err.message}`);
            // What became of the session. The client's errors carry no name and their messages no
            // class, so the class is the only sign. It reports every refresh that failed the same
            // way, a network error included: 'refresh-failed' does not say the token is dead.
            if (status === 401) {
                failure.session = 'refused';
            } else if (err instanceof AuthError) {
                failure.session = 'refresh-failed';
            }
            throw failure;
        } finally {
            this.adapter.pubStatus('bridge/quota', this.budget.snapshot());
        }
    }

    /**
     * A read that failed. The budget refusing it leaves the connection as it is and says on
     * `bridge/error` that the values are no longer followed; anything else is "not connected".
     */
    readFailed(err) {
        this.log.warn(`tado: ${err.message}`);
        if (err.name === 'BudgetError') {
            const until = new Date(Date.now() + err.waitMs).toISOString();
            this.problem(
                'polling',
                `polling stopped until ${until} (${err.reason}); the zone values are older than that`,
            );
            this.adapter.pubStatus('bridge/quota', this.budget.snapshot());
        } else {
            this.adapter.setDeviceConnected(false);
        }
    }

    /** Log in (blocks until approved), then the loop. */
    async start() {
        this.publishProblems();
        this.log.info('tado: logging in');
        this.loggedIn = await deviceLogin({
            tado: this.tado,
            store: this.store,
            seed: this.config.refreshToken,
            log: this.log,
            signal: this.abort.signal,
            retryMs: this.retryMs,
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
                this.readFailed(err);
                if (err.name === 'BudgetError') {
                    waitMs = Math.max(waitMs, Math.min(err.waitMs, 6 * 60 * 60 * 1000));
                } else if (err.session) {
                    this.log.warn('tado: the session is gone, logging in again');
                    if (err.session === 'refused') {
                        this.store.clear();
                    }
                    // after 'refresh-failed' the stored token stays: the login tries it again before it asks a person
                    this.loggedIn = false;
                    await this.start();
                    return;
                } else {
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
        this.problem('polling', null);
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

    async refreshPresence(options) {
        const state = await this.request('getState', () => this.tado.getState(this.home.id), options);
        this.adapter.pubStatus('home/presence', state.presence);
        this.adapter.pubStatus('home/presence_locked', Boolean(state.presenceLocked));
    }

    /**
     * The states of all zones, one request. A listed zone without a state is not left with its
     * last values as if they were current: its items are cleared until a state comes back, and the
     * zone list is read again at the next cycle, once per zone that loses its state (the list may
     * be out of date). An answer with a state for none of the zones is a failed request.
     */
    async pollStates(options) {
        const zoneStates = await this.request(
            'getZoneStates',
            async () => {
                const answer = await this.tado.getZoneStates(this.home.id);
                const states = (answer && answer.zoneStates) || {};
                let without = 0;
                for (const [id, entry] of this.zones) {
                    if (states[String(id)]) {
                        entry.stateless = false;
                        continue;
                    }
                    without++;
                    if (!entry.stateless) {
                        entry.stateless = true;
                        this.zonesAt = 0;
                    }
                }
                if (this.zones.size > 0 && without === this.zones.size) {
                    throw new Error(`no state for any of the ${this.zones.size} zone(s)`);
                }
                return states;
            },
            options,
        );
        for (const [id, entry] of this.zones) {
            const state = zoneStates[String(id)];
            if (!state) {
                if (entry.items) {
                    this.log.warn(`tado: no state for zone "${entry.zone.name}" (${id}); its items are cleared`);
                    this.forgetItems(entry);
                }
                continue;
            }
            const items = zoneItems(entry.zone, state);
            for (const [item, value] of Object.entries(items)) {
                this.adapter.pubStatus(`zones/${entry.key}/${item}`, value);
            }
            entry.items = items;
        }
    }

    /**
     * `set/<parts...>`: a command, then a read so the status reflects the device, not the command.
     * The read belongs to the command and is taken from the same part of the budget. When it
     * fails the command still went through (tado answered it); the failed read is told the way a
     * failed poll is.
     */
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
                await this.refreshPresence({priority}).catch((err) => this.readFailed(err));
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
        await this.pollStates({priority}).catch((err) => this.readFailed(err));
    }

    stop() {
        this.abort.abort();
        this.budget.flush();
    }
}
