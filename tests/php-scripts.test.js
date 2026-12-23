'use strict';

/** Uruchamia testy napisane w PHP (tests/*.test.php), żeby `npm test` obejmował też serwer. */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PHP, skipWithoutPhp } = require('./php-bin.js');

describe('testy PHP', { skip: skipWithoutPhp }, () => {
    for (const file of fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.php'))) {
        it(file, () => {
            const res = spawnSync(PHP, [path.join(__dirname, file)], { encoding: 'utf8' });
            assert.equal(res.status, 0, res.stdout + res.stderr);
        });
    }
});
