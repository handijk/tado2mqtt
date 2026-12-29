import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {checkStateFiles} from '../lib/state.js';

describe('state files', () => {
    test('a directory that takes a file passes, is created when missing, and nothing is left in it', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        const files = [path.join(dir, 'state', 'tokens.json'), path.join(dir, 'state', 'budget.json')];
        fs.mkdirSync(path.join(dir, 'state'));
        fs.writeFileSync(files[0], '{"refresh_token": "r"}');
        checkStateFiles(files);
        checkStateFiles([path.join(dir, 'new', 'tokens.json'), undefined]);
        assert.deepEqual(fs.readdirSync(path.join(dir, 'state')), ['tokens.json']);
        assert.deepEqual(fs.readdirSync(path.join(dir, 'new')), []);
        fs.rmSync(dir, {recursive: true});
    });

    test('a directory that cannot take a file stops the start, with the file and the reason', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tado2mqtt-'));
        // a file where the directory should be: fails for every user, root included
        fs.writeFileSync(path.join(dir, 'state'), '');
        assert.throws(
            () => checkStateFiles([path.join(dir, 'state', 'tokens.json')]),
            /the state file .*state\/tokens\.json cannot be used \((EEXIST|ENOTDIR).*\); it and its directory must be readable and writable/,
        );
        fs.rmSync(dir, {recursive: true});
    });
});
