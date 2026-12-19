'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const {
    PlayerCapClient,
    normalizePlayerCapEvent,
    normalizePlayerCapHost,
} = require('../lib/playerCapClient.cjs');

test('host normalization and event envelopes match PlayerCap variants', () => {
    assert.equal(normalizePlayerCapHost(''), '');
    assert.equal(normalizePlayerCapHost('off'), '');
    assert.equal(normalizePlayerCapHost('http://127.0.0.1:8765/ws'), '127.0.0.1:8765');
    assert.equal(normalizePlayerCapHost('localhost'), 'localhost:8765');
    assert.equal(normalizePlayerCapHost('ws://192.168.1.2:9000/x'), '192.168.1.2:9000');

    assert.deepEqual(normalizePlayerCapEvent('{"type":"lyric_idle","player":"wesing","data":null}'), {
        type: 'lyric_idle', player: 'wesing', data: {},
    });
    assert.deepEqual(normalizePlayerCapEvent('{"ms":1,"kind":"x","data":{"type":"status_update","player":"sodamusic","data":{"status":"playing"}}}'), {
        type: 'status_update', player: 'sodamusic', data: { status: 'playing' },
    });
    assert.deepEqual(normalizePlayerCapEvent('{"type":"song_info_update","player":"x","data":"{\\"name\\":\\"a\\"}"}'), {
        type: 'song_info_update', player: 'x', data: { name: 'a' },
    });
    assert.equal(normalizePlayerCapEvent('not-json'), null);
    assert.equal(normalizePlayerCapEvent('{"foo":1}'), null);
});

test('client probes the HTTP status, connects to /ws and reconnects after a close', async () => {
    let serviceConnectionCount = 0;
    const server = http.createServer((req, res) => {
        if (req.url === '/service-status') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 0, msg: 'success', data: { version: '4.0.11', client_count: serviceConnectionCount } }));
            return;
        }
        res.writeHead(404);
        res.end('not found');
    });
    const wss = new WebSocketServer({ server, path: '/ws' });
    wss.on('connection', (socket) => {
        serviceConnectionCount += 1;
        socket.send(JSON.stringify({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const client = new PlayerCapClient({
        host: `127.0.0.1:${port}`,
        probeTimeoutMs: 800,
        reconnectDelayMs: 80,
        probeDelayMs: 80,
    });
    const events = [];
    let connectedEvents = 0;
    let disconnectedEvents = 0;
    client.on('event', event => events.push(event));
    client.on('connected', () => { connectedEvents += 1; });
    client.on('disconnected', () => { disconnectedEvents += 1; });

    const waitFor = (predicate, ms = 4000) => new Promise((resolve, reject) => {
        const started = Date.now();
        const timer = setInterval(() => {
            if (predicate()) {
                clearInterval(timer);
                resolve();
            } else if (Date.now() - started > ms) {
                clearInterval(timer);
                reject(new Error('timed out waiting for fake PlayerCap'));
            }
        }, 20);
    });

    try {
        client.start();
        await waitFor(() => events.length >= 1 && client.connected);
        assert.equal(client.available, true);
        assert.equal(client.version, '4.0.11');
        assert.deepEqual(client.status(), {
            host: `127.0.0.1:${port}`,
            available: true,
            connected: true,
            version: '4.0.11',
            lastError: '',
        });
        assert.deepEqual(events[0], { type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
        assert.equal(connectedEvents, 1);

        // Closing the service socket must surface as a disconnect and the client
        // must reconnect on its own.
        for (const socket of wss.clients) socket.terminate();
        await waitFor(() => disconnectedEvents === 1);
        await waitFor(() => connectedEvents === 2 && events.length >= 2, 5000);
        assert.equal(serviceConnectionCount, 2);
        assert.equal(client.connected, true);
        assert.equal(client.available, true);
    } finally {
        client.stop();
        for (const socket of wss.clients) socket.terminate();
        await new Promise(resolve => wss.close(resolve));
        await new Promise(resolve => server.close(resolve));
    }
});

test('an unavailable port is reported once and does not throw', async () => {
    const probe = http.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const client = new PlayerCapClient({
        host: `127.0.0.1:${port}`,
        probeTimeoutMs: 250,
        reconnectDelayMs: 50,
        probeDelayMs: 60,
    });
    let unavailable = 0;
    client.on('unavailable', () => { unavailable += 1; });
    try {
        client.start();
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.equal(client.available, false);
        assert.equal(client.connected, false);
        assert.equal(unavailable, 0, 'initial failure is not a transition from available');
    } finally {
        client.stop();
    }
});
