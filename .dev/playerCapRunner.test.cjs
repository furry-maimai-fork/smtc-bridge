'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
    isIdlePlayerCapService,
    readServiceStatus,
} = require('../lib/playerCapRunner.cjs');

test('bundled PlayerCap is the plain official executable, not a compressed archive', () => {
    const bundled = path.join(__dirname, '..', 'playerCap', 'Metabox-Nexus-PlayerCap.exe');
    assert.equal(fs.existsSync(bundled), true);
    assert.equal(fs.existsSync(`${bundled}.gz`), false);
    const bytes = fs.readFileSync(bundled);
    assert.equal(bytes.length, 19024896);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), 'daa6bba7c8670e88bf84f84d797b0bb3c9e7cf831d4a0b1ddae86a28f147931e');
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
