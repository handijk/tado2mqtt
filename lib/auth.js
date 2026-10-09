/**
 * Tokens and the login. tado uses an oauth device flow: the api hands out a url and a code, a
 * human approves it in a browser, the client polls until then. node-tado-client does the flow;
 * this module keeps the refresh token on disk (it rotates with every refresh) and runs the flow
 * until someone approves, with a new code whenever one expires.
 */

import fs from 'node:fs';
import path from 'node:path';

export class TokenStore {
    constructor(file, log) {
        this.file = file;
        this.log = log;
    }

    /** The stored refresh token, or null. */
    read() {
        if (!this.file || !fs.existsSync(this.file)) {
            return null;
        }
        try {
            const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            return typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : null;
        } catch (err) {
            this.log?.warn(`tokens: cannot read ${this.file}: ${err.message}`);
            return null;
        }
    }

    write(token) {
        if (!this.file || !token || !token.refresh_token) {
            return;
        }
        try {
            fs.mkdirSync(path.dirname(this.file), {recursive: true});
            fs.writeFileSync(
                this.file,
                JSON.stringify({refresh_token: token.refresh_token, updated: new Date().toISOString()}, null, 1),
                {mode: 0o600},
            );
        } catch (err) {
            this.log?.warn(`tokens: cannot write ${this.file}: ${err.message}`);
        }
    }

    clear() {
        if (this.file && fs.existsSync(this.file)) {
            fs.unlinkSync(this.file);
        }
    }
}

const sleep = (ms, signal) =>
    new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(t);
            resolve();
        });
    });

/**
 * Log in: with the stored refresh token when there is one (or the seed from the config), with the
 * device flow otherwise. The flow is repeated with a fresh code until it is approved, a network
 * error waits and retries, an abort stops it.
 *
 * @param {object} a
 * @param {object} a.tado node-tado-client instance (authenticate, setTokenCallback)
 * @param {TokenStore} a.store
 * @param {string} [a.seed] a refresh token from elsewhere, used when the store is empty
 * @param {(prompt: {verification_uri: string, verification_uri_complete: string, user_code: string, expires_at: string} | null) => void} [a.onPrompt]
 *        called with the url and code when a human must act, with null once that is done
 * @param {object} a.log
 * @param {AbortSignal} [a.signal]
 * @param {boolean} [a.once] stop after one expired code instead of asking for a new one
 * @param {number} [a.retryMs] wait after a network error
 * @returns {Promise<boolean>} true when logged in, false when aborted or (with `once`) timed out
 */
export async function login({tado, store, seed, onPrompt, log, signal, once = false, retryMs = 30_000}) {
    tado.setTokenCallback((token) => store.write(token));
    let refresh = store.read() || seed || undefined;
    if (refresh && !store.read() && seed) {
        log.info('login: using the refresh token from the configuration');
    }
    while (!signal?.aborted) {
        let verification;
        let tokenPromise;
        try {
            [verification, tokenPromise] = await tado.authenticate(refresh);
        } catch (err) {
            log.warn(`login: cannot reach tado (${err.message}); again in ${Math.round(retryMs / 1000)} s`);
            await sleep(retryMs, signal);
            continue;
        }
        if (!verification) {
            await tokenPromise;
            log.info('login: authenticated with the refresh token');
            onPrompt?.(null);
            return true;
        }
        refresh = undefined; // the stored token was no good; not again
        const expiresAt = new Date(Date.now() + verification.expires_in * 1000).toISOString();
        const prompt = {
            verification_uri: verification.verification_uri,
            verification_uri_complete: verification.verification_uri_complete,
            user_code: verification.user_code,
            expires_at: expiresAt,
        };
        log.warn(
            `login: open ${verification.verification_uri_complete || verification.verification_uri} and approve` +
                ` (code ${verification.user_code}, valid until ${new Date(expiresAt).toLocaleTimeString()})`,
        );
        onPrompt?.(prompt);
        try {
            await tokenPromise;
            log.info('login: approved');
            onPrompt?.(null);
            return true;
        } catch (err) {
            if (signal?.aborted) {
                break;
            }
            if (err && err.name === 'AuthTimeout') {
                log.warn('login: the code expired without approval');
                if (once) {
                    onPrompt?.(null);
                    return false;
                }
                continue;
            }
            log.warn(`login: ${err.message}; again in ${Math.round(retryMs / 1000)} s`);
            await sleep(retryMs, signal);
        }
    }
    onPrompt?.(null);
    return false;
}
