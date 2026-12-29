import {test, describe} from 'node:test';
import assert from 'node:assert/strict';

import {COMMAND_TIMEOUT_MS, withResult} from '../lib/result.js';

/** What a command leaves behind: the results published and the warn lines. */
function recorder() {
    const results = [];
    const warnings = [];
    return {
        results,
        warnings,
        publish: (parts, result) => results.push({topic: `result/${parts.join('/')}`, ...result}),
        log: {warn: (line) => warnings.push(line)},
        now: () => 1_800_000_000_000,
    };
}

describe('command results', () => {
    test('a command that went through is answered ok on result/<the same path>', async () => {
        const r = recorder();
        const seen = [];
        const onSet = withResult({handler: async (parts, value) => seen.push([parts, value]), ...r});
        await onSet(['zones', 'keuken', 'target_temperature'], 21.5);
        assert.deepEqual(seen, [[['zones', 'keuken', 'target_temperature'], 21.5]]);
        assert.deepEqual(r.results, [
            {topic: 'result/zones/keuken/target_temperature', ok: true, ts: 1_800_000_000_000},
        ]);
    });

    test('a command that failed is answered with the reason, and still rejects so the warn line stays', async () => {
        const r = recorder();
        const onSet = withResult({
            handler: async () => {
                throw new Error('budget: daily request limit reached (wait 3600 s)\n  at somewhere');
            },
            ...r,
        });
        await assert.rejects(onSet(['zones', 'keuken', 'overlay'], {temperature: 21}), /daily request limit reached/);
        assert.deepEqual(r.results, [
            {
                topic: 'result/zones/keuken/overlay',
                ok: false,
                error: 'budget: daily request limit reached (wait 3600 s)',
                ts: 1_800_000_000_000,
            },
        ]);
        // a handler that throws before it returns a promise is the same failure
        const sync = withResult({
            handler: () => {
                throw new Error('unknown zone zolder');
            },
            ...r,
        });
        await assert.rejects(sync(['zones', 'zolder', 'mode'], 'auto'), /unknown zone/);
        assert.equal(r.results.at(-1).error, 'unknown zone zolder');
    });

    test('a command tado never answers is answered as failed after the bound, once', async () => {
        const r = recorder();
        let finish;
        const onSet = withResult({
            handler: () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
            timeoutMs: 10,
            ...r,
        });
        await assert.rejects(onSet(['home', 'presence'], 'AWAY'), /no answer from tado within 0 s/);
        assert.deepEqual(
            r.results.map(({ok, error}) => ({ok, error})),
            [{ok: false, error: 'no answer from tado within 0 s'}],
        );
        // it goes through after all: no second answer, but it is said
        finish();
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(r.results.length, 1);
        assert.deepEqual(r.warnings, ['tado: home/presence went through after it was answered as failed']);
        assert.equal(COMMAND_TIMEOUT_MS, 30_000);
    });
});
