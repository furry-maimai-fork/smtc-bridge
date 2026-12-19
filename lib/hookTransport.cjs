'use strict';

// Registry of write-capable player hooks. PlayerCap itself stays read-only;
// each backend here talks to a live integration hook that PlayerCap already
// opened for that player. Players without one are reported as read-only.

const { CloudMusicHook, KugouHook, SpotifyHook } = require('./cdpPageTransport.cjs');
const { SodaTransport } = require('./sodaTransport.cjs');
const { SystemTransport } = require('./systemTransport.cjs');

const ALL_ACTIONS = Object.freeze(['play', 'pause', 'toggle', 'next', 'previous', 'seek']);

const HOOK_BACKENDS = Object.freeze({
    sodamusic: Object.freeze({
        backend: 'sodamusic-inspector',
        label: '汽水音乐 inspector hook',
        playerName: '汽水音乐',
        actions: ALL_ACTIONS,
    }),
    cloudmusicv3: Object.freeze({
        backend: 'cloudmusic-cdp',
        label: '网易云音乐 renderer hook',
        playerName: '网易云音乐',
        actions: ALL_ACTIONS,
    }),
    kugou: Object.freeze({
        backend: 'kugou-supercall',
        label: '酷狗 SuperCall hook',
        playerName: '酷狗音乐',
        actions: ALL_ACTIONS,
    }),
    spotify: Object.freeze({
        backend: 'spotify-cdp',
        label: 'Spotify renderer hook',
        playerName: 'Spotify',
        actions: ALL_ACTIONS,
    }),
});

const SYSTEM_FALLBACK_PLAYERS = Object.freeze(['qqmusic', 'applemusic', 'wesing', 'kuwo']);

const hookCapability = (player) => {
    const entry = HOOK_BACKENDS[String(player || '').toLowerCase()];
    if (!entry) return { supported: false, reason: 'read-only-player', backend: null, label: '', actions: [] };
    return {
        supported: true,
        backend: entry.backend,
        label: entry.label,
        actions: entry.actions,
    };
};

const controlCapability = (player, { platform = process.platform } = {}) => {
    const hook = hookCapability(player);
    if (hook.supported) return hook;
    const key = String(player || '').toLowerCase();
    if (platform === 'win32' && SYSTEM_FALLBACK_PLAYERS.includes(key)) {
        return {
            supported: true,
            backend: 'system-media-control',
            label: 'Windows 系统媒体控制（仅控制，不参与读取）',
            actions: ALL_ACTIONS,
            fallback: true,
        };
    }
    return hook;
};

class ControlTransport {
    constructor({
        log = null,
        fetchImpl = globalThis.fetch,
        WebSocketImpl = globalThis.WebSocket,
        ports = {},
        platform = process.platform,
        systemTransport = null,
    } = {}) {
        this.log = log;
        this.platform = platform;
        this.soda = new SodaTransport({ log });
        const shared = { fetchImpl, WebSocketImpl, log };
        this.cloudmusic = new CloudMusicHook({ ...shared, port: ports.cloudmusicv3 });
        this.kugou = new KugouHook({ ...shared, port: ports.kugou });
        this.spotify = new SpotifyHook({ ...shared, port: ports.spotify });
        this.system = systemTransport || new SystemTransport({ log, platform });
    }

    capability(player) {
        return controlCapability(player, { platform: this.platform });
    }

    async tryControl(player, action, request = {}) {
        const source = String(player || '').toLowerCase();
        const entry = HOOK_BACKENDS[source];
        if (!entry) {
            if (this.platform === 'win32' && SYSTEM_FALLBACK_PLAYERS.includes(source)) {
                const result = await this.system.tryControl(source, action, request);
                return {
                    ...result,
                    backend: 'system-media-control',
                    ...(result.ok ? { controlPath: 'system-media' } : {}),
                };
            }
            return { ok: false, reason: 'read-only-player', detail: 'read-only-player' };
        }
        let result;
        try {
            if (source === 'sodamusic') {
                result = await this.soda.tryControl(action, request.positionMs, request.currentlyPlaying);
            } else if (source === 'cloudmusicv3') {
                result = await this.cloudmusic.tryControl(action, request);
            } else if (source === 'kugou') {
                result = await this.kugou.tryControl(action, request);
            } else if (source === 'spotify') {
                result = await this.spotify.tryControl(action, request);
            }
        } catch (error) {
            result = { ok: false, reason: 'control-failed', detail: error?.message || String(error) };
        }
        return { ...result, backend: entry.backend };
    }
}

module.exports = {
    ALL_ACTIONS,
    ControlTransport,
    HOOK_BACKENDS,
    HookTransport: ControlTransport,
    SYSTEM_FALLBACK_PLAYERS,
    controlCapability,
    hookCapability,
};
