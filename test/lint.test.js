import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {ESLint} from 'eslint';

/** The messages of the "no failure is dropped unseen" rule for a piece of code, by this repo's config. */
async function dropped(code) {
    const eslint = new ESLint({cwd: new URL('..', import.meta.url).pathname});
    const [result] = await eslint.lintText(code, {filePath: 'lib/sample.js'});
    return result.messages.filter((m) => m.ruleId === 'no-restricted-syntax' || m.ruleId === 'no-unused-vars');
}

describe('lint: no failure is dropped unseen', () => {
    test('a catch or a .catch() that does not take the error, or takes it and drops it, fails', async () => {
        const bad = [
            'try {\n    run();\n} catch {\n    // quiet\n}\n',
            'try {\n    run();\n} catch (_err) {\n    // quiet\n}\n',
            'try {\n    run();\n} catch (err) {\n    // named, not used\n}\n',
            'run().catch(() => undefined);\n',
            'run().catch(function () {});\n',
            'run().catch((_err) => undefined);\n',
        ];
        for (const code of bad) {
            assert.ok((await dropped(`/* global run */\n${code}`)).length > 0, code);
        }
    });

    test('a handler that uses the error passes, and so does a dropped one that says why', async () => {
        const good = [
            'try {\n    run();\n} catch (err) {\n    console.warn(err.message);\n}\n',
            'run().catch((err) => console.warn(err.message));\n',
            'run().then(console.log, (err) => console.warn(err.message));\n',
            '// eslint-disable-next-line no-restricted-syntax -- expected: the caller holds the promise\nrun().catch(() => undefined);\n',
        ];
        for (const code of good) {
            assert.deepEqual(await dropped(`/* global run */\n${code}`), [], code);
        }
    });
});
