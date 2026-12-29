import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {Budget} from '../lib/budget.js';

const HOUR = 60 * 60 * 1000;

describe('budget', () => {
    test('polling stops at the reserve, commands may use the rest, a new day resets', () => {
        let now = 1_000_000;
        const b = new Budget({dailyLimit: 5, reserve: 2, now: () => now});
        b.take();
        b.take();
        b.take();
        assert.match(b.check().reason, /reserve/);
        assert.throws(() => b.take(), /reserve/);
        b.take({priority: 'command'});
        b.take({priority: 'command'});
        assert.match(b.check({priority: 'command'}).reason, /limit reached/);
        assert.equal(b.snapshot().remaining, 0);
        now += 24 * HOUR;
        assert.equal(b.check(), null);
        assert.equal(b.snapshot().used, 0);
    });

    test("the api's counters replace ours and a 429 blocks until the reset", () => {
        let now = 1_000_000;
        const b = new Budget({dailyLimit: 100, reserve: 10, now: () => now});
        b.take();
        b.record({rateLimit: {policy: {quota: 100, window: 86400}, current: {remaining: 60, resetsIn: 3600}}});
        assert.equal(b.snapshot().used, 40);
        assert.equal(b.snapshot().reset, new Date(now + 3600 * 1000).toISOString());
        b.record({status: 429});
        assert.match(b.check({priority: 'command'}).reason, /blocked/);
        assert.equal(b.check().waitMs, 3600 * 1000);
        now += 3601 * 1000;
        assert.equal(b.check(), null);
        assert.equal(b.snapshot().used, 0);
    });

    test('an answer without ratelimit headers leaves our own count as it is', () => {
        const b = new Budget({dailyLimit: 100, reserve: 10, now: () => 1_000_000});
        b.take();
        b.take();
        // what node-tado-client hands out when the headers are missing, and when one cannot be read
        b.record({rateLimit: {policy: {quota: 0, window: 0}, current: {remaining: 0, resetsIn: undefined}}});
        assert.equal(b.snapshot().used, 2);
        b.record({rateLimit: {policy: {quota: NaN, window: 86400}, current: {remaining: 60, resetsIn: 10}}});
        assert.equal(b.snapshot().used, 2);
        assert.equal(b.snapshot().api, null);
        b.record({rateLimit: {policy: {quota: 100, window: 86400}, current: {remaining: 60, resetsIn: NaN}}});
        assert.equal(b.snapshot().used, 40);
        assert.equal(b.snapshot().api.resetsIn, null);
    });

    test('counters that cannot be written are reported, and taken back by the next write', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        fs.writeFileSync(path.join(dir, 'blocked'), '');
        const problems = [];
        const b = new Budget({
            file: path.join(dir, 'blocked', 'budget.json'),
            onProblem: (text) => problems.push(text),
        });
        b.take();
        b.flush();
        assert.equal(problems.length, 1);
        assert.match(problems[0], /request counters could not be written to .*budget\.json \(/);
        fs.rmSync(path.join(dir, 'blocked'));
        b.flush();
        assert.deepEqual(problems.slice(1), [null]);
        fs.rmSync(dir, {recursive: true});
    });

    test('the counters survive a restart through the file', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        const file = path.join(dir, 'budget.json');
        const now = 5_000_000;
        const a = new Budget({dailyLimit: 10, reserve: 1, file, now: () => now});
        a.take();
        a.take();
        a.flush();
        const b = new Budget({dailyLimit: 10, reserve: 1, file, now: () => now + 1000});
        assert.equal(b.snapshot().used, 2);
        fs.rmSync(dir, {recursive: true});
    });
});
