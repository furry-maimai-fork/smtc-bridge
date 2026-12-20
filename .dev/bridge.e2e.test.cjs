'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const activate = require('../index.cjs');

const waitFor = async (predicate, label, timeoutMs = 5000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`timed out waiting for ${label}`);
};

const lyricsPayload = (title, duration, position, text) => ({
    title,
    duration,
    position,
    progress: position / duration,
    count: 1,
    lyrics: [{
        index: 0,
        timestamp: 0,
        play_time: 0.1,
        text,
        sub_text: 'translated line',
        roma_text: 'roma line',
        text_detailed: {
            timestamp: 0,
            play_time: 0.1,
            duration: 2.5,
            words: [
                { text: text.slice(0, 1), timestamp: 0, play_time: 0.1, duration: 1 },
                { text: text.slice(1), timestamp: 1, play_time: 1.1, duration: 1.5 },
            ],
        },
    }],
});

test('hook-only main bridge drives Stage from PlayerCap events and clears on disconnect', async () => {
    const token = 'bridge-test-token';
    const received = { lyrics: [], clocks: [] };
    let sessionCounter = 0;
    const stageServer = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const reply = (status, payload) => {
            const body = JSON.stringify(payload);
            res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
            res.end(body);
        };
        if (req.headers.authorization !== `Bearer ${token}`) {
            reply(401, { error: 'unauthorized' });
            return;
        }
        if (url.pathname === '/stage/status' && req.method === 'GET') {
            reply(200, {
                enabled: true,
                modeEnabled: true,
                source: 'stage-api',
                lyricsSession: received.lyrics.length ? { updatedAt: received.lyrics.at(-1).sessionUpdatedAt } : null,
            });
            return;
        }
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            let payload = null;
            try { payload = raw ? JSON.parse(raw) : null; } catch { payload = null; }
            if (url.pathname === '/stage/lyrics' && req.method === 'POST') {
                const sessionUpdatedAt = Date.now() * 10 + (++sessionCounter);
                received.lyrics.push({ ...payload, sessionUpdatedAt });
                reply(200, { activeEntryKind: 'lyrics', lyricsSession: { updatedAt: sessionUpdatedAt }, mediaSession: null });
                return;
            }
            if (url.pathname === '/stage/lyrics/clock' && req.method === 'POST') {
                received.clocks.push(payload);
                reply(200, { sessionUpdatedAt: payload?.sessionUpdatedAt, clock: payload });
                return;
            }
            reply(404, { error: 'not-found' });
        });
    });
    await new Promise(resolve => stageServer.listen(0, '127.0.0.1', resolve));
    const stagePort = stageServer.address().port;

    const pcServer = http.createServer((req, res) => {
        if (req.url === '/service-status') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: { version: '4.0.11' } }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    const pcWss = new WebSocketServer({ server: pcServer, path: '/ws' });
    let pcSocket = null;
    let pcWssClosed = false;
    pcWss.on('connection', (socket) => { pcSocket = socket; });
    await new Promise(resolve => pcServer.listen(0, '127.0.0.1', resolve));
    const pcPort = pcServer.address().port;

    const connectionFile = path.join(os.tmpdir(), `smtc-bridge-stage-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(connectionFile, JSON.stringify({
        version: 1,
        pid: process.pid,
        port: stagePort,
        baseUrl: `http://127.0.0.1:${stagePort}`,
        token,
    }));
    const previousHost = process.env.FOLIA_PLAYERCAP_HOST;
    const previousStage = process.env.FOLIA_STAGE_CONNECTION_FILE;
    const previousAutoSetup = process.env.FOLIA_STAGE_AUTOCONFIG;
    process.env.FOLIA_PLAYERCAP_HOST = `127.0.0.1:${pcPort}`;
    process.env.FOLIA_STAGE_CONNECTION_FILE = connectionFile;
    process.env.FOLIA_STAGE_AUTOCONFIG = '0';

    const rpc = new Map();
    const sent = [];
    const disposers = [];
    const logs = { info: [], warn: [], error: [] };
    const api = {
        manifest: { id: 'smtc-bridge', version: '0.6.0' },
        host: { folia: '0.8.4', folium: { major: 1, minor: 10 } },
        log: {
            info: (...args) => logs.info.push(args.map(String).join(' ')),
            warn: (...args) => logs.warn.push(args.map(String).join(' ')),
            error: (...args) => logs.error.push(args.map(String).join(' ')),
        },
        rpc: {
            handle: (name, handler) => rpc.set(name, handler),
            send: (name, payload) => sent.push({ name, payload: JSON.parse(JSON.stringify(payload ?? null)) }),
        },
        onDispose: (fn) => disposers.push(fn),
    };

    try {
        activate(api);
        await waitFor(() => pcSocket !== null, 'a PlayerCap websocket subscription');

        const send = event => pcSocket.send(JSON.stringify(event));
        send({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
        send({
            type: 'song_info_update', player: 'sodamusic',
            data: {
                name: '晴天', singer: '周杰伦', title: '晴天 - 周杰伦',
                cover: '', cover_base64: 'data:image/png;base64,QUJD',
            },
        });
        send({ type: 'all_lyrics', player: 'sodamusic', data: lyricsPayload('晴天 - 周杰伦', 269, 12.5, '故事的小黄花') });

        await waitFor(() => received.lyrics.some(item => item.title === '晴天'), 'the first Stage lyrics push');
        const first = received.lyrics.find(item => item.title === '晴天');
        assert.equal(first.artist, '周杰伦');
        assert.equal(first.durationMs, 269_000);
        assert.ok(first.positionMs >= 12_500 && first.positionMs < 14_500, `unexpected position ${first.positionMs}`);
        assert.equal(first.paused, false);
        assert.deepEqual(first.cover, { mimeType: 'image/png', data: 'QUJD' });

        await waitFor(() => sent.some(item => item.name === 'lyrics' && item.payload?.trackKey?.includes('晴天')), 'the hook lyrics event');
        const lyricEvent = sent.filter(item => item.name === 'lyrics' && item.payload?.trackKey?.includes('晴天')).at(-1).payload;
        assert.equal(lyricEvent.hasLyrics, true);
        assert.equal(lyricEvent.wordLevel, true);
        assert.equal(lyricEvent.lines.length, 1);
        assert.equal(lyricEvent.lines[0].translation, 'translated line');
        assert.equal(lyricEvent.lines[0].romanization, 'roma line');
        assert.equal(lyricEvent.lines[0].words.length, 2);
        assert.equal(lyricEvent.lines[0].words[0].startTime, 0.1);

        const rpcStatus = await rpc.get('status')();
        assert.equal(rpcStatus.ok, true);
        assert.equal(rpcStatus.version, 2);
        assert.equal(rpcStatus.playerCap.connected, true);
        assert.equal(rpcStatus.playerCap.version, '4.0.11');
        assert.equal(rpcStatus.playerCap.runner.state, 'existing-service');
        assert.equal(rpcStatus.media.title, '晴天');
        assert.equal(rpcStatus.media.source, 'sodamusic');
        assert.equal(rpcStatus.media.lyricsSource, 'hook · 汽水音乐');
        assert.equal(rpcStatus.control.supported, true);
        assert.equal(rpcStatus.control.backend, 'sodamusic-inspector');
        assert.equal(rpcStatus.track.title, '晴天');
        assert.equal(rpcStatus.track.status, 'Playing');
        assert.equal(rpcStatus.lyrics.hasLyrics, true);
        assert.equal(rpcStatus.lyrics.wordLevel, true);
        assert.equal(rpcStatus.stage.available, true);
        assert.equal('smtc' in rpcStatus, false);

        const rpcLyrics = await rpc.get('lyrics')();
        assert.equal(rpcLyrics.trackKey, rpcStatus.track.key);
        assert.equal(rpcLyrics.lines[0].fullText, '故事的小黄花');
        assert.equal(rpcLyrics.source, 'hook · 汽水音乐');

        // A seek notification is a resume with the new position; Stage first
        // sees a forced pause at the old point and then the new playhead.
        send({ type: 'playback_pause', player: 'sodamusic', data: { position: 60 } });
        await waitFor(() => received.clocks.some(item => item.paused === true && item.positionMs === 60_000), 'the paused Stage clock');
        await waitFor(async () => (await rpc.get('status')()).track.status === 'Paused', 'paused RPC status');

        send({ type: 'playback_resume', player: 'sodamusic', data: { position: 30 } });
        await waitFor(() => received.clocks.some(item => item.paused === false && item.positionMs >= 30_000 && item.positionMs < 32_000), 'the resumed Stage clock');
        const resumedStatus = await rpc.get('status')();
        assert.equal(resumedStatus.track.status, 'Playing');
        assert.ok(resumedStatus.media.positionMs >= 30_000 && resumedStatus.media.positionMs < 32_000);

        // Invalid seek input never reaches the Soda inspector.
        assert.deepEqual(await rpc.get('control')({ action: 'seek', positionMs: 'nope' }), { ok: false, reason: 'invalid-position' });

        // SodaMusic's live song change sends all_lyrics BEFORE song_info_update.
        // The first provisional push is fine; the following rekey must keep the
        // new hook lyrics and publish the real name/artist.
        send({ type: 'all_lyrics', player: 'sodamusic', data: lyricsPayload('夜曲 - 周杰伦', 226, 2, '一群嗜血的蚂蚁') });
        send({ type: 'song_info_update', player: 'sodamusic', data: { name: '夜曲', singer: '周杰伦', title: '夜曲 - 周杰伦', cover: '', cover_base64: '' } });
        await waitFor(() => received.lyrics.some(item => item.title === '夜曲' && item.artist === '周杰伦'), 'the rekeyed second Stage push');
        await waitFor(async () => {
            const status = await rpc.get('status')();
            return status.track?.key === 'playercap:sodamusic:夜曲|周杰伦' && status.lyrics.hasLyrics;
        }, 'the rekeyed second track state');
        const second = received.lyrics.filter(item => item.title === '夜曲').at(-1);
        assert.equal(second.durationMs, 226_000);
        assert.equal(second.cover, undefined, 'the previous song artwork must not leak to the new track');
        const secondLyrics = (await rpc.get('lyrics')());
        assert.equal(secondLyrics.trackKey, 'playercap:sodamusic:夜曲|周杰伦');
        assert.equal(secondLyrics.lines[0].fullText, '一群嗜血的蚂蚁');
        assert.equal(secondLyrics.lines.length, 1);

        // A read-only player reports no write capability and rejects controls
        // without touching an inspector.
        send({ type: 'player_switch', player: 'coolradio', data: { from: 'sodamusic', to: 'coolradio' } });
        send({ type: 'status_update', player: 'coolradio', data: { status: 'playing' } });
        send({ type: 'song_info_update', player: 'coolradio', data: { name: '稻香', singer: '周杰伦', title: '稻香 - 周杰伦', cover: '', cover_base64: '' } });
        await waitFor(async () => (await rpc.get('status')()).track?.source === 'coolradio', 'the read-only player state');
        const readOnly = await rpc.get('status')();
        assert.equal(readOnly.control.supported, false);
        assert.equal(readOnly.control.reason, 'read-only-player');
        assert.deepEqual(await rpc.get('control')('next'), { ok: false, reason: 'read-only-player' });

        // Losing PlayerCap clears the RPC state and tells the client to clear
        // hook lyrics; the final Stage clock is held paused.
        // Terminate the active subscriber first: ws's server close callback waits
        // for existing clients, so closing it before this would deadlock.
        try { pcSocket.terminate(); } catch { /* already closed */ }
        await new Promise(resolve => pcWss.close(() => resolve()));
        pcWssClosed = true;
        await new Promise(resolve => pcServer.close(resolve));
        await waitFor(async () => {
            const status = await rpc.get('status')();
            return status.playerCap.connected === false && status.track === null;
        }, 'the disconnected empty state');
        const disconnected = await rpc.get('status')();
        assert.equal(disconnected.media.hasSession, false);
        assert.equal(disconnected.lyrics.hasLyrics, false);
        assert.equal(disconnected.playerCap.connected, false);
        assert.equal(sent.filter(item => item.name === 'track').at(-1).payload, null);
        assert.equal(sent.filter(item => item.name === 'lyrics').at(-1).payload.trackKey, null);
        assert.equal(sent.filter(item => item.name === 'lyrics').at(-1).payload.lines.length, 0);
        await waitFor(() => received.clocks.some(item => item.paused === true), 'the held paused Stage clock');
        assert.equal(logs.error.length, 0, logs.error.join('\n'));
    } finally {
        for (const dispose of disposers.splice(0).reverse()) {
            try { dispose(); } catch { /* best effort */ }
        }
        if (previousHost === undefined) delete process.env.FOLIA_PLAYERCAP_HOST;
        else process.env.FOLIA_PLAYERCAP_HOST = previousHost;
        if (previousStage === undefined) delete process.env.FOLIA_STAGE_CONNECTION_FILE;
        else process.env.FOLIA_STAGE_CONNECTION_FILE = previousStage;
        if (previousAutoSetup === undefined) delete process.env.FOLIA_STAGE_AUTOCONFIG;
        else process.env.FOLIA_STAGE_AUTOCONFIG = previousAutoSetup;
        try { fs.rmSync(connectionFile, { force: true }); } catch { /* best effort */ }
        if (!pcWssClosed) {
            for (const socket of pcWss.clients) {
                try { socket.terminate(); } catch { /* already closed */ }
            }
            try { await new Promise(resolve => pcWss.close(() => resolve())); } catch { /* already closed */ }
        }
        try { await new Promise(resolve => pcServer.close(resolve)); } catch { /* already closed */ }
        await new Promise((resolve) => {
            try { stageServer.close(() => resolve()); } catch { resolve(); }
            try { stageServer.closeAllConnections?.(); } catch { /* already closed */ }
        });
        if (process.env.DEBUG_HANDLES) {
            console.error('active handles', process._getActiveHandles().map(handle => handle.constructor?.name));
        }
    }
});
