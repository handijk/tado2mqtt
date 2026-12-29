/**
 * The request budget: tado allows 100 api requests a day for accounts without auto-assist and
 * answers with ratelimit headers (node-tado-client exposes them as `getRatelimit()`). The budget counts
 * what the adapter sends, keeps a reserve for commands so polling never spends the last requests,
 * takes the api's own counters when they come, and persists so a restart does not forget today.
 */

import fs from 'node:fs';
import path from 'node:path';

const DAY = 24 * 60 * 60 * 1000;

export class BudgetError extends Error {
    constructor(message, {reason, waitMs}) {
        super(message);
        this.name = 'BudgetError';
        this.reason = reason;
        this.waitMs = waitMs;
    }
}

export class Budget {
    /**
     * @param {object} [options]
     * @param {number} [options.dailyLimit]
     * @param {number} [options.reserve] requests kept for `priority: 'command'`
     * @param {string} [options.file] persistence (JSON); omit for in-memory only
     * @param {() => number} [options.now]
     * @param {object} [options.log]
     * @param {(text: string | null) => void} [options.onProblem] called with the reason when the
     *        counters cannot be written, with null once they are written again
     */
    constructor({dailyLimit = 100, reserve = 10, file, now = () => Date.now(), log, onProblem} = {}) {
        this.limits = {dailyLimit, reserve};
        this.file = file;
        this.now = now;
        this.log = log;
        this.onProblem = onProblem;
        this.state = {
            dayStart: null, // first request of the current window
            dayReset: null, // when the api said the window ends
            used: 0,
            blockedUntil: null,
            lastRateLimit: null,
        };
        this.load();
    }

    load() {
        if (!this.file || !fs.existsSync(this.file)) {
            return;
        }
        try {
            this.state = {...this.state, ...JSON.parse(fs.readFileSync(this.file, 'utf8'))};
            this.log?.debug(`budget: loaded ${this.file} (${this.state.used} requests used today)`);
        } catch (err) {
            // The count starts at 0; the api's own counters replace it with the first answer.
            this.log?.warn(`budget: cannot read ${this.file}: ${err.message}`);
        }
    }

    save() {
        if (!this.file) {
            return;
        }
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => this.flush(), 1000);
        this.saveTimer.unref?.();
    }

    flush() {
        clearTimeout(this.saveTimer);
        if (!this.file) {
            return;
        }
        try {
            fs.mkdirSync(path.dirname(this.file), {recursive: true});
            fs.writeFileSync(this.file, JSON.stringify(this.state, null, 1));
        } catch (err) {
            this.log?.warn(`budget: cannot write ${this.file}: ${err.message}`);
            this.onProblem?.(`the request counters could not be written to ${this.file} (${err.message})`);
            return;
        }
        this.onProblem?.(null);
    }

    /** Roll the day window forward. */
    tick() {
        const now = this.now();
        const s = this.state;
        if (s.dayStart !== null && now >= (s.dayReset ?? s.dayStart + DAY)) {
            s.dayStart = null;
            s.dayReset = null;
            s.used = 0;
        }
        if (s.blockedUntil !== null && s.blockedUntil <= now) {
            s.blockedUntil = null;
        }
        return now;
    }

    /**
     * Can a request be made now?
     * @param {{priority?: 'background' | 'command'}} [options]
     * @returns {null | {reason: string, waitMs: number}} null when allowed
     */
    check({priority = 'background'} = {}) {
        const now = this.tick();
        const s = this.state;
        const L = this.limits;
        if (s.blockedUntil !== null) {
            return {reason: 'blocked by the api (rate limit)', waitMs: s.blockedUntil - now};
        }
        const limit = priority === 'command' ? L.dailyLimit : L.dailyLimit - L.reserve;
        if (s.used >= limit) {
            const end = s.dayStart === null ? now : (s.dayReset ?? s.dayStart + DAY);
            return {
                reason: priority === 'command' ? 'daily request limit reached' : 'daily budget reserve reached',
                waitMs: Math.max(0, end - now),
            };
        }
        return null;
    }

    /** Count one request or throw a BudgetError. */
    take(options = {}) {
        const refused = this.check(options);
        if (refused) {
            throw new BudgetError(`budget: ${refused.reason} (wait ${Math.ceil(refused.waitMs / 1000)} s)`, refused);
        }
        const s = this.state;
        if (s.dayStart === null) {
            s.dayStart = this.now();
        }
        s.used++;
        this.save();
    }

    /**
     * The api's own view after a request: node-tado-client's getRatelimit() (policy quota/window,
     * current remaining/resetsIn) is more accurate than our count, so it replaces it. A 429 blocks
     * until the window resets. The client fills in zeros when an answer carries no ratelimit
     * headers, and NaN for a header it cannot read: a quota that is not a positive number is "the
     * api said nothing", and our own count stays.
     * @param {{rateLimit?: {policy?: {quota?: number, window?: number}, current?: {remaining?: number, resetsIn?: number}}, status?: number}} result
     */
    record({rateLimit, status} = {}) {
        const now = this.now();
        const s = this.state;
        if (rateLimit && rateLimit.policy && rateLimit.current) {
            const {quota} = rateLimit.policy;
            const {remaining, resetsIn} = rateLimit.current;
            if (Number.isFinite(quota) && quota > 0 && Number.isFinite(remaining)) {
                s.used = Math.max(0, quota - remaining);
                if (s.dayStart === null) {
                    s.dayStart = now;
                }
                if (Number.isFinite(resetsIn)) {
                    s.dayReset = now + resetsIn * 1000;
                }
                s.lastRateLimit = {quota, remaining, resetsIn: Number.isFinite(resetsIn) ? resetsIn : null, at: now};
            }
        }
        if (status === 429) {
            const until = s.dayReset ?? now + 60 * 60 * 1000;
            s.blockedUntil = until;
            s.used = Math.max(s.used, this.limits.dailyLimit);
            this.log?.warn(`budget: the api refused the request (429), blocked until ${new Date(until).toISOString()}`);
        }
        this.save();
    }

    /** The retained `status/bridge/quota` payload. */
    snapshot() {
        const now = this.tick();
        const s = this.state;
        const L = this.limits;
        return {
            used: s.used,
            limit: L.dailyLimit,
            reserve: L.reserve,
            remaining: Math.max(0, L.dailyLimit - s.used),
            reset: s.dayStart === null ? null : new Date(s.dayReset ?? s.dayStart + DAY).toISOString(),
            blocked: s.blockedUntil !== null && s.blockedUntil > now ? new Date(s.blockedUntil).toISOString() : null,
            api: s.lastRateLimit,
        };
    }
}
