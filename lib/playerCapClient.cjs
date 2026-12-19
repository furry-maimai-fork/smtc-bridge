'use strict';

// Local client for Metabox-Nexus-PlayerCap's read-only HTTP/WebSocket API.
// It probes /service-status, subscribes to /ws, reconnects on its own and
// forwards each raw { type, player, data } event to the session reducer.

const { EventEmitter } = require('events');

const DEFAULT_HOST = '127.0.0.1:8765';

const resolveWebSocket = () => {
    if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
    try { return require('ws'); } catch { return undefined; }
};

const normalizePlayerCapHost = (raw) => {
    let value = String(raw ?? '').trim();
    if (!value || value === 'off' || value === 'none') return '';
    value = value.replace(/^(?:https?|wss?):\/\//i, '');
    const slash = value.indexOf('/');
    if (slash >= 0) value = value.slice(0, slash);
    value = value.trim();
    if (!value) return '';
    if (!value.includes(':')) value += ':8765';
    return value;
};

const parseMaybeJson = (value) => {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
};

/** Accept the documented raw WSEvent and older wrapper/envelope variants. */
const normalizePlayerCapEvent = (message) => {
    const root = parseMaybeJson(message);
    if (!root || typeof root !== 'object') return null;
    let event = root;
    if (typeof root.type !== 'string') {
        const inner = parseMaybeJson(root.data);
        if (inner && typeof inner.type === 'string') event = inner;
        else if (root.data && typeof root.data === 'object' && typeof root.data.type === 'string') event = root.data;
        else return null;
    }
    if (typeof event.type !== 'string' || !event.type) return null;
    let data = event.data;
    if (typeof data === 'string') data = parseMaybeJson(data);
    if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
    return {
        type: event.type,
        player: typeof event.player === 'string' ? event.player : '',
        data,
    };
};

class PlayerCapClient extends EventEmitter {
    constructor({
        host = DEFAULT_HOST,
        log = null,
        probeTimeoutMs = 1800,
        reconnectDelayMs = 1800,
        probeDelayMs = 1500,
        WebSocketImpl = resolveWebSocket(),
        fetchImpl = globalThis.fetch,
    } = {}) {
        super();
        this.host = normalizePlayerCapHost(host);
        this.log = log;
        this.probeTimeoutMs = probeTimeoutMs;
        this.reconnectDelayMs = reconnectDelayMs;
        this.probeDelayMs = probeDelayMs;
        this.WebSocketImpl = WebSocketImpl;
        this.fetchImpl = fetchImpl;
        this.available = false;
        this.connected = false;
        this.version = '';
        this.lastError = '';
        this.started = false;
        this.stopped = false;
        this._socket = null;
        this._probeAbort = null;
        this._waitTimer = null;
        this._waitResolve = null;
    }

    start() {
        if (this.started) return;
        this.started = true;
        this.stopped = false;
        this._loopPromise = this._loop();
    }

    stop() {
        this.stopped = true;
        try { this._probeAbort?.abort(); } catch { /* already aborted */ }
        if (this._waitTimer) clearTimeout(this._waitTimer);
        this._waitTimer = null;
        const wake = this._waitResolve;
        this._waitResolve = null;
        if (wake) wake();
        const socket = this._socket;
        this._socket = null;
        this.connected = false;
        if (socket) {
            try { socket.close(); } catch { /* already closed */ }
        }
    }

    status() {
        return {
            host: this.host,
            available: this.available,
            connected: this.connected,
            version: this.version,
            lastError: this.lastError,
        };
    }

    _log(message) {
        try { this.log?.info?.(message); } catch { /* logging is best effort */ }
    }

    _wait(ms) {
        return new Promise((resolve) => {
            if (this.stopped) {
                resolve();
                return;
            }
            this._waitResolve = resolve;
            this._waitTimer = setTimeout(() => {
                this._waitTimer = null;
                this._waitResolve = null;
                resolve();
            }, ms);
            this._waitTimer.unref?.();
        });
    }

    _setAvailable(available, error = '') {
        const changed = this.available !== available;
        this.available = available;
        if (available) {
            this.lastError = '';
            return;
        }
        this.lastError = error;
        if (changed && !this.stopped) this.emit('unavailable', error);
    }

    async _probe() {
        if (typeof this.fetchImpl !== 'function') throw new Error('fetch-unavailable');
        const controller = new AbortController();
        this._probeAbort = controller;
        const timer = setTimeout(() => controller.abort(), this.probeTimeoutMs);
        try {
            const response = await this.fetchImpl(`http://${this.host}/service-status`, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                signal: controller.signal,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            const info = body?.data && typeof body.data === 'object' ? body.data : body;
            return { version: typeof info?.version === 'string' ? info.version : '' };
        } finally {
            clearTimeout(timer);
            if (this._probeAbort === controller) this._probeAbort = null;
        }
    }

    _handleMessage(raw) {
        let text = raw;
        if (typeof text !== 'string') {
            if (typeof Buffer !== 'undefined' && Buffer.isBuffer(text)) text = text.toString('utf8');
            else if (text instanceof ArrayBuffer) text = Buffer.from(text).toString('utf8');
            else text = String(text ?? '');
        }
        const event = normalizePlayerCapEvent(text);
        if (event) this.emit('event', event);
    }

    _connectOnce() {
        return new Promise((resolve) => {
            if (this.stopped) {
                resolve();
                return;
            }
            if (typeof this.WebSocketImpl !== 'function') {
                this.lastError = 'websocket-unavailable';
                resolve();
                return;
            }
            let socket;
            try {
                socket = new this.WebSocketImpl(`ws://${this.host}/ws`);
            } catch (error) {
                this.lastError = error?.message || 'websocket-failed';
                resolve();
                return;
            }
            this._socket = socket;
            let closed = false;
            const finish = () => {
                if (closed) return;
                closed = true;
                const wasConnected = this.connected;
                this.connected = false;
                if (this._socket === socket) this._socket = null;
                if (wasConnected && !this.stopped) {
                    this._log('[PlayerCap] websocket disconnected');
                    this.emit('disconnected');
                }
                resolve();
            };
            socket.addEventListener('open', () => {
                if (this.stopped) {
                    try { socket.close(); } catch { /* ignore */ }
                    return;
                }
                this.connected = true;
                this.lastError = '';
                this._log(`[PlayerCap] websocket connected ${this.host}`);
                this.emit('connected');
            });
            socket.addEventListener('message', (event) => {
                if (this.stopped) return;
                try {
                    this._handleMessage(event.data);
                } catch (error) {
                    this._log(`[PlayerCap] bad event: ${error?.message || error}`);
                }
            });
            socket.addEventListener('error', () => {
                if (!this.stopped) this.lastError = 'websocket-error';
            });
            socket.addEventListener('close', finish);
        });
    }

    async _loop() {
        while (!this.stopped) {
            if (!this.host) {
                this._setAvailable(false, 'disabled');
                await this._wait(this.probeDelayMs);
                continue;
            }
            let info = null;
            try {
                info = await this._probe();
            } catch (error) {
                if (this.stopped) break;
                const wasAvailable = this.available;
                this._setAvailable(false, error?.name === 'AbortError' ? 'timeout' : (error?.message || 'unreachable'));
                if (wasAvailable) this._log('[PlayerCap] service unavailable');
                await this._wait(this.probeDelayMs);
                continue;
            }
            if (this.stopped) break;
            this.version = info.version || '';
            const firstAvailable = !this.available;
            this._setAvailable(true);
            if (firstAvailable) {
                this._log(`[PlayerCap] service ${this.version ? `v${this.version} ` : ''}at ${this.host}`);
            }
            await this._connectOnce();
            if (this.stopped) break;
            await this._wait(this.reconnectDelayMs);
        }
    }
}

module.exports = {
    DEFAULT_HOST,
    PlayerCapClient,
    normalizePlayerCapEvent,
    normalizePlayerCapHost,
};
