'use strict';

// dev/test-bridge.cjs
// Standalone harness for the mod's main entry: serves a fake Stage API, then
// activates index.cjs against it and prints the pushes. Run with:
//   node dev/test-bridge.cjs [--seconds 20] [--action toggle]

const http = require('http');
const fs = require('fs');
const path = require('path');

const secondsArg = process.argv.indexOf('--seconds');
const seconds = secondsArg >= 0 ? Number(process.argv[secondsArg + 1]) || 20 : 20;
const actionArg = process.argv.indexOf('--action');
const action = actionArg >= 0 ? process.argv[actionArg + 1] : '';

const PORT = 18765;
const TOKEN = 'test-token';
const connectionFile = path.join(__dirname, 'stage-connection.json');
const received = { lyrics: [], clocks: [] };

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const auth = req.headers.authorization || '';
    const reply = (status, payload) => {
        const body = JSON.stringify(payload);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
    };
    if (auth !== `Bearer ${TOKEN}`) {
        reply(401, { error: 'unauthorized' });
        return;
    }
    if (url.pathname === '/stage/status' && req.method === 'GET') {
        reply(200, { enabled: true, modeEnabled: true, source: 'stage-api', activeEntryKind: received.lyrics.length ? 'lyrics' : null, lyricsSession: received.lyrics.length ? { updatedAt: received.lyrics.at(-1).sessionUpdatedAt } : null, mediaSession: null });
        return;
    }
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
        let payload = null;
        try { payload = raw ? JSON.parse(raw) : null; } catch { payload = null; }
        if (url.pathname === '/stage/lyrics' && req.method === 'POST') {
            const sessionUpdatedAt = Date.now();
            received.lyrics.push({ ...payload, sessionUpdatedAt, coverBytes: payload?.cover?.data?.length ?? 0 });
            console.log('[fake-stage] lyrics', JSON.stringify({
                title: payload?.title,
                artist: payload?.artist,
                album: payload?.album,
                durationMs: payload?.durationMs,
                positionMs: payload?.positionMs,
                paused: payload?.paused,
                coverMime: payload?.cover?.mimeType,
                coverBase64Chars: payload?.cover?.data?.length ?? 0,
            }));
            reply(200, { activeEntryKind: 'lyrics', lyricsSession: { updatedAt: sessionUpdatedAt }, mediaSession: null });
            return;
        }
        if (url.pathname === '/stage/lyrics/clock' && req.method === 'POST') {
            received.clocks.push(payload);
            console.log('[fake-stage] clock', JSON.stringify(payload));
            reply(200, { sessionUpdatedAt: payload?.sessionUpdatedAt, clock: { positionMs: payload?.positionMs, paused: Boolean(payload?.paused) } });
            return;
        }
        reply(404, { error: 'not-found' });
    });
});

const main = async () => {
    await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));
    fs.writeFileSync(connectionFile, JSON.stringify({
        version: 1,
        pid: process.pid,
        port: PORT,
        baseUrl: `http://127.0.0.1:${PORT}`,
        token: TOKEN,
    }, null, 2));
    process.env.FOLIA_STAGE_CONNECTION_FILE = connectionFile;

    const api = {
        manifest: { id: 'smtc-bridge', version: '0.1.0' },
        host: { folia: '0.8.2', folium: { major: 1, minor: 10 } },
        log: {
            info: (...args) => console.log('[info]', ...args),
            warn: (...args) => console.warn('[warn]', ...args),
            error: (...args) => console.error('[error]', ...args),
        },
        rpc: {
            handle: (name) => console.log('[rpc.handle]', name),
            send: (name, payload) => {
                const text = JSON.stringify(payload);
                console.log('[rpc.send]', name, text.length > 500 ? `${text.slice(0, 500)}…` : text);
            },
        },
        onDispose: () => {},
    };

    const activate = require('../index.cjs');
    activate(api);

    if (action) {
        setTimeout(() => {
            console.log(`[harness] control ${action}`);
            void api.__control?.(action);
        }, 3000);
    }

    setTimeout(async () => {
        console.log('[harness] summary', JSON.stringify({
            lyricsPushes: received.lyrics.length,
            clockPushes: received.clocks.length,
            titles: received.lyrics.map(entry => `${entry.title} / ${entry.artist}`),
        }, null, 2));
        server.close();
        try { fs.rmSync(connectionFile, { force: true }); } catch { /* best effort */ }
        process.exit(0);
    }, seconds * 1000);
};

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
