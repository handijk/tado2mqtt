import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {AuthTimeout} from 'node-tado-client';
import {login, REFRESH_TRIES, TokenStore} from '../lib/auth.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};
const verification = (code) => ({
    device_code: 'd',
    expires_in: 300,
    interval: 5,
    user_code: code,
    verification_uri: 'https://login.tado.com/oauth2/device',
    verification_uri_complete: `https://login.tado.com/oauth2/device?user_code=${code}`,
});

/**
 * A node-tado-client whose answers are scripted: each call to authenticate takes the next step.
 * An expired code rejects with the client's own AuthTimeout, which carries no name of its own.
 */
function fakeTado(steps) {
    const calls = [];
    const timeouts = [];
    let callback = null;
    return {
        calls,
        timeouts,
        setTokenCallback(cb) {
            callback = cb;
        },
        async authenticate(refresh, timeout) {
            calls.push(refresh);
            timeouts.push(timeout);
            const step = steps.shift();
            if (!step) {
                // more calls than the test scripted: never answer, so the test ends as unfinished and not in a loop
                return new Promise(() => {});
            }
            if (step.network) {
                throw new Error('getaddrinfo ENOTFOUND login.tado.com');
            }
            if (step.refreshOk) {
                const token = {access_token: 'a', refresh_token: 'rotated', expiry: new Date()};
                callback?.(token);
                return [undefined, Promise.resolve(token)];
            }
            const promise = step.approve
                ? new Promise((resolve) => {
                      const token = {access_token: 'a', refresh_token: 'fresh', expiry: new Date()};
                      callback?.(token);
                      resolve(token);
                  })
                : Promise.reject(new AuthTimeout('Timeout waiting for user input'));
            return [verification(step.code), promise];
        },
    };
}

describe('tokens', () => {
    test('a token file is read, written with the rotation and cleared', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        const store = new TokenStore(path.join(dir, 'tokens.json'), log);
        assert.equal(store.read(), null);
        store.write({refresh_token: 'one'});
        assert.equal(store.read(), 'one');
        store.write({refresh_token: 'two'});
        assert.equal(store.read(), 'two');
        store.write({access_token: 'only'});
        assert.equal(store.read(), 'two');
        store.clear();
        assert.equal(store.read(), null);
        fs.rmSync(dir, {recursive: true});
    });

    test('only a file that is not there is "no token" without a word', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        const file = path.join(dir, 'tokens.json');
        const problems = [];
        const store = new TokenStore(file, log, (text) => problems.push(text));
        assert.equal(store.read(), null);
        assert.deepEqual(problems, []);
        // a file that is there and holds no usable token: said, then "no token"
        fs.writeFileSync(file, '{"refresh_tok');
        assert.equal(store.read(), null);
        fs.writeFileSync(file, '{"updated": "2026-12-29"}');
        assert.equal(store.read(), null);
        assert.equal(problems.length, 2);
        assert.match(problems[0], /tokens\.json is not usable \(.*JSON.*\); a login is needed/);
        assert.match(problems[1], /is not usable \(it holds no refresh token\)/);
        // a file that cannot be read may hold a good token: no login prompt, the error
        fs.rmSync(file);
        fs.mkdirSync(file);
        assert.throws(() => store.read(), /token file .*tokens\.json cannot be read: EISDIR/);
        fs.rmSync(dir, {recursive: true});
    });

    test('a write that fails is reported with what follows from it, and taken back by the next write', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        // the directory of the token file is a file: the write fails, whoever runs the test
        fs.writeFileSync(path.join(dir, 'blocked'), '');
        const problems = [];
        const store = new TokenStore(path.join(dir, 'blocked', 'tokens.json'), log, (text) => problems.push(text));
        assert.doesNotThrow(() => store.write({refresh_token: 'one'}), 'the client calls this inside its refresh');
        assert.equal(problems.length, 1);
        assert.match(problems[0], /could not be written to .*; after a restart a login will be needed/);
        fs.rmSync(path.join(dir, 'blocked'));
        store.write({refresh_token: 'two'});
        assert.deepEqual(problems.slice(1), [null]);
        assert.equal(store.read(), 'two');
        fs.rmSync(dir, {recursive: true});
    });
});

describe('login', () => {
    test('a stored refresh token logs in without a prompt and the rotation is written', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        const store = new TokenStore(path.join(dir, 'tokens.json'), log);
        store.write({refresh_token: 'stored'});
        const tado = fakeTado([{refreshOk: true}]);
        const prompts = [];
        const ok = await login({tado, store, log, onPrompt: (p) => prompts.push(p)});
        assert.equal(ok, true);
        assert.deepEqual(tado.calls, ['stored']);
        assert.deepEqual(prompts, [null]);
        assert.equal(store.read(), 'rotated');
        fs.rmSync(dir, {recursive: true});
    });

    test('without a token the device flow runs again after an expired code until approved', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        const store = new TokenStore(path.join(dir, 'tokens.json'), log);
        const tado = fakeTado([{code: 'AAAA'}, {code: 'BBBB', approve: true}]);
        const prompts = [];
        const ok = await login({tado, store, log, onPrompt: (p) => prompts.push(p), retryMs: 1});
        assert.equal(ok, true);
        assert.deepEqual(tado.calls, [undefined, undefined]);
        assert.deepEqual(
            prompts.map((p) => p && p.user_code),
            ['AAAA', 'BBBB', null],
        );
        assert.equal(prompts[0].verification_uri_complete, 'https://login.tado.com/oauth2/device?user_code=AAAA');
        assert.ok(prompts[0].expires_at > new Date().toISOString().slice(0, 10));
        assert.equal(store.read(), 'fresh');
        fs.rmSync(dir, {recursive: true});
    });

    test('a network error is retried, a refused token is tried three times before a code is shown, once stops after one expired code', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        const store = new TokenStore(path.join(dir, 'tokens.json'), log);
        const tado = fakeTado([{network: true}, {code: 'XXXX'}, {code: 'YYYY'}, {code: 'AAAA'}]);
        const prompts = [];
        const ok = await login({
            tado,
            store,
            seed: 'seeded',
            log,
            once: true,
            retryMs: 1,
            onPrompt: (p) => prompts.push(p),
        });
        assert.equal(ok, false);
        assert.equal(REFRESH_TRIES, 3);
        assert.deepEqual(tado.calls, ['seeded', 'seeded', 'seeded', 'seeded']);
        // the tries that are not the last ask for a device flow of one poll; their codes are never shown
        assert.deepEqual(tado.timeouts, [1, 1, 1, undefined]);
        assert.deepEqual(
            prompts.map((p) => p && p.user_code),
            ['AAAA', null],
        );
        fs.rmSync(dir, {recursive: true});
    });

    test('a stored token that was refused is tried again before every new code, and taken when tado accepts it', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        const store = new TokenStore(path.join(dir, 'tokens.json'), log);
        store.write({refresh_token: 'stored'});
        // tado's token endpoint is down for a while: three refusals, a code that expires, then it is back
        const tado = fakeTado([{code: 'XXXX'}, {code: 'YYYY'}, {code: 'AAAA'}, {refreshOk: true}]);
        const prompts = [];
        const ok = await login({tado, store, log, onPrompt: (p) => prompts.push(p), retryMs: 1});
        assert.equal(ok, true);
        assert.deepEqual(tado.calls, ['stored', 'stored', 'stored', 'stored']);
        assert.deepEqual(
            prompts.map((p) => p && p.user_code),
            ['AAAA', null],
        );
        assert.equal(store.read(), 'rotated');
        fs.rmSync(dir, {recursive: true});
    });

    test('an abort ends the flow', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        const store = new TokenStore(path.join(dir, 'tokens.json'), log);
        const abort = new AbortController();
        const tado = fakeTado([{network: true}, {network: true}]);
        const done = login({tado, store, log, signal: abort.signal, retryMs: 10_000});
        await new Promise((r) => setTimeout(r, 5));
        abort.abort();
        assert.equal(await done, false);
        fs.rmSync(dir, {recursive: true});
    });
});
