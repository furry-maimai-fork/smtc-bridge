'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const {
    OFFICIAL_EXE_SHA256,
    decompressExecutable,
    sha256Hex,
} = require('../lib/playerCapRunner.cjs');

test('bundled gzip runtime must inflate to the pinned official SHA-256', () => {
    const fakeExe = Buffer.from('MZ fake PlayerCap executable bytes for checksum test');
    const archive = zlib.gzipSync(fakeExe);
    const hash = sha256Hex(fakeExe);
    assert.equal(OFFICIAL_EXE_SHA256.length, 64);
    assert.deepEqual(decompressExecutable(archive, hash), fakeExe);
    assert.throws(() => decompressExecutable(archive, '0'.repeat(64)), /checksum mismatch/);
    assert.throws(() => decompressExecutable(Buffer.from('not gzip'), hash), /not valid gzip/);
});
