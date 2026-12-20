'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const {
    OFFICIAL_EXE_SHA256,
    decompressExecutable,
    isIdlePlayerCapService,
    readServiceStatus,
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

test('only a real PlayerCap that reports an empty player_running list is treated as idle/stale', () => {
    assert.equal(isIdlePlayerCapService({ version: '4.0.11', player_running: [] }), true);
    assert.equal(isIdlePlayerCapService({ version: '4.0.11', player_running: ['sodamusic'] }), false);
    assert.equal(isIdlePlayerCapService({ version: '4.0.11' }), false, 'an unknown status must not be killed');
    assert.equal(isIdlePlayerCapService(null), false);
});

test('readServiceStatus reads the local PlayerCap JSON and returns null when unavailable', async (t) => {
    const server = http.createServer((req, res) => {
        if (req.url !== '/service-status') {
            res.writeHead(404); res.end(); return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { version: '4.0.11', player_running: [], player_status: { sodamusic: 'waiting_process' } } }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const status = await readServiceStatus('127.0.0.1', server.address().port);
    assert.equal(status.version, '4.0.11');
    assert.deepEqual(status.player_running, []);
    assert.equal(isIdlePlayerCapService(status), true);
    assert.equal(await readServiceStatus('127.0.0.1', server.address().port, 300, '/missing'), null);
});
