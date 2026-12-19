'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const vm = require('node:vm');
const { WebSocketServer } = require('ws');
const { HookTransport, controlCapability, hookCapability } = require('../lib/hookTransport.cjs');

const waitTick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

const startMockCdp = async ({ targetUrl, targetTitle = '', handler }) => {
    let base = '';
    const messages = [];
    const server = http.createServer((req, res) => {
        if (req.url === '/json' || req.url === '/json/list') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([{
                type: 'page',
                title: targetTitle,
                url: targetUrl,
                webSocketDebuggerUrl: `${base.replace('http', 'ws')}/devtools/page/mock`,
            }]));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    const wss = new WebSocketServer({ server, path: '/devtools/page/mock' });
    wss.on('connection', (socket) => {
        socket.on('message', async (raw) => {
            let request;
            try { request = JSON.parse(String(raw)); } catch { return; }
            messages.push(request);
            try {
                if (request.method === 'Runtime.evaluate') {
                    const value = await handler.evaluate(request.params.expression, request);
                    socket.send(JSON.stringify({ id: request.id, result: { result: { type: typeof value, value } } }));
                    return;
                }
                if (request.method === 'Input.dispatchMouseEvent') {
                    handler.input?.(request.params);
                    socket.send(JSON.stringify({ id: request.id, result: {} }));
                    return;
                }
                socket.send(JSON.stringify({ id: request.id, result: {} }));
            } catch (error) {
                socket.send(JSON.stringify({
                    id: request.id,
                    result: { exceptionDetails: { text: error?.message || String(error) } },
                }));
            }
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    return {
        port: server.address().port,
        messages,
        close: async () => {
            for (const socket of wss.clients) socket.terminate();
            await new Promise(resolve => wss.close(resolve));
            await new Promise(resolve => server.close(resolve));
        },
    };
};

const closedPort = async () => {
    const server = http.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    return port;
};

test('hook capability registry lists every backend and keeps other players read-only', () => {
    for (const player of ['sodamusic', 'cloudmusicv3', 'kugou', 'spotify']) {
        const capability = hookCapability(player);
        assert.equal(capability.supported, true, player);
        assert.ok(capability.backend);
        assert.deepEqual([...capability.actions], ['play', 'pause', 'toggle', 'next', 'previous', 'seek']);
    }
    for (const player of ['qqmusic', 'applemusic', 'wesing', 'kuwo', 'coolradio', '']) {
        const capability = hookCapability(player);
        assert.equal(capability.supported, false, player);
        assert.equal(capability.reason, 'read-only-player');
    }
    for (const player of ['qqmusic', 'applemusic', 'wesing', 'kuwo']) {
        const capability = controlCapability(player, { platform: 'win32' });
        assert.equal(capability.supported, true, player);
        assert.equal(capability.backend, 'system-media-control', player);
        assert.equal(capability.fallback, true, player);
        assert.equal(controlCapability(player, { platform: 'linux' }).supported, false, player);
    }
    assert.equal(controlCapability('coolradio', { platform: 'win32' }).supported, false);
});

test('NetEase hook clicks the renderer transport buttons through CDP', async () => {
    const expressions = [];
    const server = await startMockCdp({
        targetUrl: 'orpheus://orpheus/pub/app.html',
        handler: {
            evaluate(expression) {
                expressions.push(expression);
                if (expression.includes("const action = \"next\"")) return { ok: true, detail: 'next' };
                if (expression.includes("const action = \"previous\"")) return { ok: true, detail: 'pre' };
                if (expression.includes("const action = \"toggle\"")) return { ok: true, detail: 'pause' };
                return { ok: false, err: 'unexpected-expression' };
            },
        },
    });
    const transport = new HookTransport({ ports: { cloudmusicv3: server.port } });
    try {
        for (const action of ['next', 'previous', 'toggle']) {
            const result = await transport.tryControl('cloudmusicv3', action, { currentlyPlaying: true, durationMs: 240000, positionMs: 0 });
            assert.equal(result.ok, true, action);
            assert.equal(result.backend, 'cloudmusic-cdp');
        }
        assert.equal(expressions.length, 3);
        assert.ok(expressions[0].includes(".cmd-icon-' + name"));
        assert.ok(expressions[0].includes("target = icon('next')"));
        assert.ok(expressions[1].includes("target = icon('pre')"));
        assert.ok(expressions[2].includes("icon('pause') || icon('play')"));
    } finally {
        await server.close();
    }
});

test('NetEase hook resolves the progress slider and dispatches a trusted pointer seek', async () => {
    const inputEvents = [];
    const server = await startMockCdp({
        targetUrl: 'orpheus://orpheus/pub/app.html',
        handler: {
            evaluate(expression) {
                if (expression.includes('curtime-thumb') && expression.includes('slider-default')) {
                    return { ok: true, rect: { x: 0, y: 669, w: 1057, h: 3 }, maxMs: 240000 };
                }
                return { ok: false, err: 'unexpected-expression' };
            },
            input(params) { inputEvents.push(params); },
        },
    });
    const transport = new HookTransport({ ports: { cloudmusicv3: server.port } });
    try {
        const result = await transport.tryControl('cloudmusicv3', 'seek', { positionMs: 60000, durationMs: 240000, currentlyPlaying: true });
        assert.equal(result.ok, true);
        assert.equal(result.detail, 'pointer-seek');
        assert.equal(inputEvents.length, 3);
        assert.deepEqual(inputEvents.map(event => event.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
        assert.equal(inputEvents[0].x, 264.25);
        assert.equal(inputEvents[0].y, 670.5);
        assert.equal(inputEvents[1].button, 'left');
        assert.equal(inputEvents[1].buttons, 1);
        assert.equal(inputEvents[2].buttons, 0);
        assert.ok(server.messages.every(message => message.method === 'Runtime.evaluate' || message.method === 'Input.dispatchMouseEvent'));
    } finally {
        await server.close();
    }
});

test('Kugou hook uses the official page SuperCall(841) for transport and millisecond seek', async () => {
    const calls = [];
    const server = await startMockCdp({
        targetTitle: 'KuGou Desktop',
        targetUrl: 'https://www.kugou.com/desktop-popup/index.html',
        handler: {
            evaluate(expression) {
                const context = {
                    external: {
                        SuperCall(id, raw) {
                            calls.push({ id, payload: JSON.parse(raw) });
                        },
                    },
                    JSON, Math, String,
                };
                return vm.runInNewContext(expression, context);
            },
        },
    });
    const transport = new HookTransport({ ports: { kugou: server.port } });
    try {
        let result = await transport.tryControl('kugou', 'toggle', { currentlyPlaying: true });
        assert.deepEqual(result, { ok: true, detail: 'pause', backend: 'kugou-supercall' });
        assert.deepEqual(calls.at(-1), { id: 841, payload: { status: 'pause' } });

        result = await transport.tryControl('kugou', 'toggle', { currentlyPlaying: false });
        assert.equal(result.ok, true);
        assert.deepEqual(calls.at(-1).payload, { status: 'play' });

        result = await transport.tryControl('kugou', 'previous', { currentlyPlaying: true });
        assert.equal(result.ok, true);
        assert.deepEqual(calls.at(-1).payload, { status: 'prev' });

        result = await transport.tryControl('kugou', 'next', { currentlyPlaying: true });
        assert.equal(result.ok, true);
        assert.deepEqual(calls.at(-1).payload, { status: 'next' });

        result = await transport.tryControl('kugou', 'seek', { currentlyPlaying: true, positionMs: 83456.7 });
        assert.equal(result.ok, true);
        assert.deepEqual(calls.at(-1), { id: 841, payload: { status: 'seek', position: 83457 } });

        result = await transport.tryControl('kugou', 'play', { currentlyPlaying: true });
        assert.deepEqual(result, { ok: true, detail: 'already-playing', backend: 'kugou-supercall' });
        result = await transport.tryControl('kugou', 'pause', { currentlyPlaying: false });
        assert.deepEqual(result, { ok: true, detail: 'already-paused', backend: 'kugou-supercall' });
    } finally {
        await server.close();
    }
});

test('Spotify hook clicks xpui controls and pointer-seeks the progress bar', async () => {
    const expressions = [];
    const inputEvents = [];
    const server = await startMockCdp({
        targetUrl: 'https://xpui.app.spotify.com/index.html',
        handler: {
            evaluate(expression) {
                expressions.push(expression);
                if (expression.includes('const action = "next"')) return { ok: true, detail: 'next' };
                if (expression.includes('const action = "previous"')) return { ok: true, detail: 'previous' };
                if (expression.includes('const action = "toggle"')) return { ok: true, detail: 'toggle' };
                if (expression.includes('data-testid="progress-bar"') && expression.includes('getBoundingClientRect')) {
                    return { ok: true, rect: { x: 100, y: 700, w: 400, h: 4 }, maxMs: 200000 };
                }
                return { ok: false, err: 'unexpected-expression' };
            },
            input(params) { inputEvents.push(params); },
        },
    });
    const transport = new HookTransport({ ports: { spotify: server.port } });
    try {
        for (const action of ['next', 'previous', 'toggle']) {
            const result = await transport.tryControl('spotify', action, { currentlyPlaying: true });
            assert.equal(result.ok, true, action);
            assert.equal(result.backend, 'spotify-cdp');
        }
        assert.ok(expressions[0].includes('control-button-skip-forward'));
        assert.ok(expressions[1].includes('control-button-skip-back'));
        assert.ok(expressions[2].includes('control-button-playpause'));

        const seek = await transport.tryControl('spotify', 'seek', { positionMs: 50000, durationMs: 200000 });
        assert.equal(seek.ok, true);
        assert.equal(seek.detail, 'pointer-seek');
        assert.equal(inputEvents[0].x, 200);
        assert.equal(inputEvents[0].y, 702);
    } finally {
        await server.close();
    }
});

test('CDP hook failures degrade into explicit reasons without crossing to unrelated controls', async () => {
    const server = await startMockCdp({
        targetUrl: 'https://xpui.app.spotify.com/index.html',
        handler: { evaluate() { return { ok: false, err: 'control-not-found' }; } },
    });
    const fallbackCalls = [];
    const fakeSystem = {
        async tryControl(player, action, request) {
            fallbackCalls.push({ player, action, request });
            return { ok: true, detail: 'fake-system', source: 'QQMusic.exe' };
        },
    };
    const transport = new HookTransport({ ports: { spotify: server.port }, systemTransport: fakeSystem });
    try {
        let result = await transport.tryControl('spotify', 'next', { currentlyPlaying: true });
        assert.deepEqual(result, { ok: false, reason: 'control-not-found', detail: 'control-not-found', backend: 'spotify-cdp' });
        assert.equal(fallbackCalls.length, 0);
        result = await transport.tryControl('qqmusic', 'next', { currentlyPlaying: true });
        assert.deepEqual(result, {
            ok: true, detail: 'fake-system', source: 'QQMusic.exe',
            backend: 'system-media-control', controlPath: 'system-media',
        });
        assert.equal(fallbackCalls.length, 1);
        assert.equal(fallbackCalls[0].player, 'qqmusic');
        result = await transport.tryControl('coolradio', 'next', { currentlyPlaying: true });
        assert.deepEqual(result, { ok: false, reason: 'read-only-player', detail: 'read-only-player' });
        assert.equal(fallbackCalls.length, 1);
    } finally {
        await server.close();
    }

    const port = await closedPort();
    const offline = new HookTransport({ ports: { cloudmusicv3: port, kugou: port, spotify: port } });
    for (const player of ['cloudmusicv3', 'kugou', 'spotify']) {
        const result = await offline.tryControl(player, 'toggle', { currentlyPlaying: true });
        assert.equal(result.ok, false, player);
        assert.equal(result.reason, 'cdp-unavailable', player);
    }
});
