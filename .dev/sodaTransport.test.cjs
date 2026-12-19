'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const vm = require('node:vm');
const { WebSocketServer } = require('ws');
const { SodaTransport } = require('../lib/sodaTransport.cjs');

// Values created inside vm.runInNewContext carry that realm's prototypes, so
// compare their JSON representation when checking the captured transport args.
const plain = value => JSON.parse(JSON.stringify(value));

const createSodaContext = (commands, behavior) => {
    class FakeMessagePort {
        constructor() {
            this._listeners = [];
        }
        postMessage() {}
        addEventListener(type, listener) {
            if (type === 'message') this._listeners.push(listener);
        }
        removeEventListener(type, listener) {
            if (type !== 'message') return;
            this._listeners = this._listeners.filter(item => item !== listener);
        }
        emit(data) {
            for (const listener of [...this._listeners]) listener({ data });
        }
    }
    let captured = null;
    const window = {
        transportPort: {
            sendTransport(message) {
                if (message && message.__sodaCap) {
                    if (!captured) captured = new FakeMessagePort();
                    captured.postMessage({ __sodaCapture: true });
                    return;
                }
                if (!message || message.type !== 'method.invoke') return;
                commands.push(message);
                const result = behavior.result || { type: 'success' };
                queueMicrotask(() => {
                    if (!captured) return;
                    captured.emit({
                        type: 'method.return',
                        requestId: message.requestId,
                        return: result,
                    });
                });
            },
        },
    };
    return {
        window,
        MessagePort: FakeMessagePort,
        // The payload arms a 4s timeout as a safety net; fake it so the vm
        // test does not keep a real timer alive after its promise settles.
        setTimeout: (fn, ms) => (ms >= 4000 ? 0 : setTimeout(fn, ms)),
        clearTimeout,
        queueMicrotask,
    };
};

const startFakeInspector = async (commands, behavior) => {
    let base = '';
    const server = http.createServer((req, res) => {
        if (req.url === '/json/list') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([
                { type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${new URL(base).port}/wrong` },
                { type: 'node', webSocketDebuggerUrl: `ws://127.0.0.1:${new URL(base).port}/inspector` },
            ]));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    const wss = new WebSocketServer({ server, path: '/inspector' });
    wss.on('connection', (socket) => {
        socket.on('message', async (raw) => {
            let message;
            try { message = JSON.parse(String(raw)); } catch { return; }
            if (message.method !== 'Runtime.evaluate') return;
            try {
                const value = await vm.runInNewContext(message.params.expression, {
                    require: (name) => {
                        if (name !== 'electron') throw new Error(`unexpected require: ${name}`);
                        return {
                            webContents: {
                                getAllWebContents: () => [{
                                    getURL: () => 'file:///opt/SodaMusic/resources/app/main.html',
                                    executeJavaScript: (code) => Promise.resolve(
                                        vm.runInNewContext(code, createSodaContext(commands, behavior)),
                                    ),
                                }],
                            },
                        };
                    },
                });
                socket.send(JSON.stringify({ id: message.id, result: { result: { type: 'string', value } } }));
            } catch (error) {
                socket.send(JSON.stringify({
                    id: message.id,
                    result: { exceptionDetails: { text: error?.message || String(error) } },
                }));
            }
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    return {
        base,
        close: async () => {
            for (const socket of wss.clients) socket.terminate();
            await new Promise(resolve => wss.close(resolve));
            await new Promise(resolve => server.close(resolve));
        },
    };
};

test('SodaTransport uses the real inspector -> renderer transport protocol for every action', async () => {
    const commands = [];
    const behavior = { result: { type: 'success' } };
    const inspector = await startFakeInspector(commands, behavior);
    const transport = new SodaTransport({ inspectorBase: inspector.base, evaluateTimeoutMs: 2000 });
    try {
        let result = await transport.tryControl('seek', 12345, true);
        assert.equal(result.ok, true);
        assert.equal(result.detail, 'success');
        assert.equal(commands.at(-1).toServiceId, 'player');
        assert.equal(commands.at(-1).methodName, 'seekSeconds');
        assert.deepEqual(plain(commands.at(-1).arguments), [12.345, false]);
        assert.equal(commands.at(-1).fromWorkerId, 'rendererMain');
        assert.match(commands.at(-1).requestId, /^foliactl-/);

        result = await transport.tryControl('next', 0, false);
        assert.equal(result.ok, true);
        assert.equal(commands.at(-1).toServiceId, 'queue');
        assert.equal(commands.at(-1).methodName, 'playNext');
        assert.deepEqual(plain(commands.at(-1).arguments), [9, { audio_over_status: 'hotkey_next' }]);

        result = await transport.tryControl('previous', 0, false);
        assert.equal(result.ok, true);
        assert.equal(commands.at(-1).toServiceId, 'queue');
        assert.equal(commands.at(-1).methodName, 'playPrevious');
        assert.deepEqual(plain(commands.at(-1).arguments), [10, { audio_over_status: 'hotkey_previous' }]);

        result = await transport.tryControl('toggle', 0, true);
        assert.equal(result.ok, true);
        assert.equal(commands.at(-1).toServiceId, 'player');
        assert.equal(commands.at(-1).methodName, 'suspend');
        assert.deepEqual(plain(commands.at(-1).arguments), [{ audio_over_status: 'hotkey_pause' }]);

        result = await transport.tryControl('toggle', 0, false);
        assert.equal(result.ok, true);
        assert.equal(commands.at(-1).methodName, 'resume');
        assert.deepEqual(plain(commands.at(-1).arguments), [{ audio_over_status: 'hotkey_play' }]);

        result = await transport.tryControl('play', 0, false);
        assert.equal(result.ok, true);
        assert.equal(commands.at(-1).methodName, 'resume');
        result = await transport.tryControl('pause', 0, true);
        assert.equal(result.ok, true);
        assert.equal(commands.at(-1).methodName, 'suspend');
    } finally {
        await inspector.close();
    }
});

test('SodaTransport surfaces renderer failures and unknown actions', async () => {
    const commands = [];
    const behavior = { result: { type: 'failed', error: 'boom' } };
    const inspector = await startFakeInspector(commands, behavior);
    const transport = new SodaTransport({ inspectorBase: inspector.base, evaluateTimeoutMs: 2000 });
    try {
        const failed = await transport.tryControl('next', 0, true);
        assert.deepEqual(failed, { ok: false, reason: 'control-failed', detail: 'boom' });
        const unknown = await transport.tryControl('bogus', 0, true);
        assert.deepEqual(unknown, { ok: false, reason: 'unknown-action' });
        assert.equal(commands.length, 1);
        assert.equal((await transport.tryControl('seek', -50, true)).ok, false);
        assert.deepEqual(plain(commands.at(-1).arguments), [0, false]);
    } finally {
        await inspector.close();
    }
});

test('SodaTransport reports no-inspector-target when no local inspector is listening', async () => {
    const server = http.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    await new Promise(resolve => server.close(resolve));
    const transport = new SodaTransport({ inspectorBase: base, evaluateTimeoutMs: 500 });
    const result = await transport.tryControl('previous', 0, true);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no-inspector-target');
});
