/**
 * The answer to a command. mqtt-interfaces-core hands a failed `set/...` to one warn line and
 * nothing goes to MQTT, so whoever sent the command cannot know it failed. Here every command
 * gets one message on `result/<same path>` once it has settled: `{ok: true, ts}` or
 * `{ok: false, error, ts}`, not retained. The error is thrown on, so the warn line stays.
 */

/**
 * How long a command may take before it is answered as failed. tado answers in about a second and
 * a command is two requests (the command and the read after it); node-tado-client sets no timeout
 * of its own, so a stalled connection would otherwise leave the command without an answer for as
 * long as TCP keeps trying. 30 s is far beyond a slow answer and short enough that the one who
 * asked is still waiting. A judgment, not a measurement.
 */
export const COMMAND_TIMEOUT_MS = 30_000;

const oneLine = (err) => String((err && err.message) || err).split('\n')[0];

/**
 * @param {object} a
 * @param {(parts: string[], value: *) => Promise<void> | void} a.handler executes the command, throws when it fails
 * @param {(parts: string[], result: {ok: boolean, error?: string, ts: number}) => void} a.publish
 * @param {object} [a.log] for a command that ends after its answer was sent
 * @param {number} [a.timeoutMs]
 * @param {() => number} [a.now]
 * @returns {(parts: string[], value: *) => Promise<void>} for `onSet`: rejects when the command failed
 */
export function withResult({handler, publish, log, timeoutMs = COMMAND_TIMEOUT_MS, now = () => Date.now()}) {
    return async (parts, value) => {
        const item = parts.join('/');
        let timer;
        let answered = false;
        const late = new Promise((resolve, reject) => {
            timer = setTimeout(
                () => reject(new Error(`no answer from tado within ${Math.round(timeoutMs / 1000)} s`)),
                timeoutMs,
            );
        });
        const run = Promise.resolve().then(() => handler(parts, value));
        // the command goes on after its answer was sent as "no answer": how it ended is still said
        run.then(
            () => answered && log?.warn(`tado: ${item} went through after it was answered as failed`),
            (err) => answered && log?.warn(`tado: ${item} failed after it was answered: ${oneLine(err)}`),
        );
        try {
            await Promise.race([run, late]);
        } catch (err) {
            answered = true;
            publish(parts, {ok: false, error: oneLine(err), ts: now()});
            throw err;
        } finally {
            clearTimeout(timer);
        }
        answered = true;
        publish(parts, {ok: true, ts: now()});
    };
}
