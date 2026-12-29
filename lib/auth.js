/**
 * Tokens and the login. tado uses an oauth device flow: the api hands out a url and a code, a
 * human approves it in a browser, the client polls until then. node-tado-client does the flow;
 * this module keeps the refresh token on disk (it rotates with every refresh) and runs the flow
 * until someone approves, with a new code whenever one expires.
 */

import fs from 'node:fs';
import path from 'node:path';
import {AuthTimeout} from 'node-tado-client';

export class TokenStore {
    /**
     * @param {string} file
     * @param {object} [log]
     * @param {(text: string | null) => void} [onProblem] called with what is wrong with the stored
     *        token while the bridge goes on (it cannot be written, or the file holds none), and
     *        with null once a token is written again
     */
    constructor(file, log, onProblem) {
        this.file = file;
        this.log = log;
        this.onProblem = onProblem;
    }

    problem(text) {
        this.log?.warn(`tokens: ${text}`);
        this.onProblem?.(text);
    }

    /**
     * The stored refresh token, or null when there is none. Only a file that is not there is
     * "none" without a word: a file that cannot be read throws (the token may be fine, asking for
     * a login would be wrong), a file without a usable token is reported and then counts as none.
     */
    read() {
        if (!this.file) {
            return null;
        }
        let text;
        try {
            text = fs.readFileSync(this.file, 'utf8');
        } catch (err) {
            if (err.code === 'ENOENT') {
                return null;
            }
            throw new Error(`the token file ${this.file} cannot be read: ${err.message}`);
        }
        let token = null;
        let why = 'it holds no refresh token';
        try {
            const data = JSON.parse(text);
            token = data && typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : null;
        } catch (err) {
            why = err.message;
        }
        if (token === null) {
            this.problem(`the token file ${this.file} is not usable (${why}); a login is needed`);
        }
        return token;
    }

    /**
     * Called by the client from inside its token refresh, where a throw would be taken for a
     * refused token: a failed write is reported, never thrown.
     */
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
            this.problem(
                `the rotated refresh token could not be written to ${this.file} (${err.message}); ` +
                    'after a restart a login will be needed',
            );
            return;
        }
        this.onProblem?.(null);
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
 * How often a stored refresh token is tried before a person is asked to log in. The client reports
 * a refresh that failed by starting a device flow and does not say why: a token tado no longer
 * accepts looks the same as a token endpoint that answered 5xx. Three tries, a `retryMs` (30 s)
 * apart, ride out a short hiccup, and a dead token still gets its login prompt within about a
 * minute. A judgment, not a measurement.
 */
export const REFRESH_TRIES = 3;

/**
 * Log in: with the stored refresh token when there is one (or the seed from the config), with the
 * device flow otherwise. The flow is repeated with a fresh code until it is approved, a network
 * error waits and retries, an abort stops it. A refresh token that is not accepted is tried
 * REFRESH_TRIES times before the first code is shown, and once more before every new code: the
 * token may be fine and tado's token endpoint not.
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
 * @param {number} [a.retryMs] wait after a network error, and between tries of the refresh token
 * @returns {Promise<boolean>} true when logged in, false when aborted or (with `once`) timed out
 */
export async function login({tado, store, seed, onPrompt, log, signal, once = false, retryMs = 30_000}) {
    tado.setTokenCallback((token) => store.write(token));
    const stored = store.read();
    const refresh = stored || seed || undefined;
    if (!stored && seed) {
        log.info('login: using the refresh token from the configuration');
    }
    let refused = 0; // times the refresh token was not accepted
    while (!signal?.aborted) {
        // A try that is not the last gets a device flow of one poll (timeout 1 s): its code is never shown
        const probing = Boolean(refresh) && refused < REFRESH_TRIES - 1;
        let verification;
        let tokenPromise;
        try {
            [verification, tokenPromise] = await tado.authenticate(refresh, probing ? 1 : undefined);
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
        if (refresh) {
            refused++;
            if (probing) {
                tokenPromise.catch((err) => log.debug(`login: the device code nobody saw ended: ${err.message}`));
                log.warn(
                    `login: the refresh token was not accepted (try ${refused} of ${REFRESH_TRIES}; the client does not say why);` +
                        ` again in ${Math.round(retryMs / 1000)} s`,
                );
                await sleep(retryMs, signal);
                continue;
            }
            if (refused === REFRESH_TRIES) {
                log.warn(
                    `login: the refresh token was not accepted ${REFRESH_TRIES} times, a person has to log in;` +
                        ' it is tried again before every new code',
                );
            }
        }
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
            // by class: the client's errors carry no name of their own
            if (err instanceof AuthTimeout) {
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
