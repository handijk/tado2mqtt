import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {login, TokenStore} from '../lib/auth.js';

class AuthTimeout extends Error {
    name = 'AuthTimeout';
}

const log = {info() {}, warn() {}, debug() {}, error() {}};
const verification = (code) => ({
    device_code: 'd',
    expires_in: 300,
    interval: 5,
    user_code: code,
    verification_uri: 'https://login.tado.com/oauth2/device',
    verification_uri_complete: `https://login.tado.com/oauth2/device?user_code=${code}`,
});

/** A node-tado-client whose answers are scripted: each call to authenticate takes the next step. */
function fakeTado(steps) {
    const calls = [];
    let callback = null;
    return {
        calls,
        setTokenCallback(cb) {
            callback = cb;
        },
        async authenticate(refresh) {
            calls.push(refresh);
            const step = steps.shift();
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

    test('the seed is used once, a network error is retried, once stops after one expired code', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        const store = new TokenStore(path.join(dir, 'tokens.json'), log);
        const tado = fakeTado([{network: true}, {code: 'AAAA'}]);
        const ok = await login({tado, store, seed: 'seeded', log, once: true, retryMs: 1});
        assert.equal(ok, false);
        assert.deepEqual(tado.calls, ['seeded', 'seeded']);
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
