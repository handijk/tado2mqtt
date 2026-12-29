/**
 * The state files (tokens.json, budget.json). tado rotates the refresh token with every refresh,
 * so a token that cannot be written is lost at the next restart and a person has to log in again.
 * That is checked before anything else happens, not found out at the restart.
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * Each file's directory must take a new file, and a file that is there must be readable and
 * writable. Throws with the file and the reason; the caller exits.
 * @param {string[]} files
 */
export function checkStateFiles(files) {
    for (const file of files) {
        if (!file) {
            continue;
        }
        const dir = path.dirname(file);
        const probe = path.join(dir, `.write-test-${process.pid}`);
        try {
            fs.mkdirSync(dir, {recursive: true});
            fs.writeFileSync(probe, '');
            fs.unlinkSync(probe);
            if (fs.existsSync(file)) {
                fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK);
            }
        } catch (err) {
            const uid = typeof process.getuid === 'function' ? ` for uid ${process.getuid()}` : '';
            throw new Error(
                `the state file ${file} cannot be used (${err.message}); it and its directory must be readable and writable${uid}`,
            );
        }
    }
}
