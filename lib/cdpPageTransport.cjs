'use strict';

// Page-level hook transports for players whose PlayerCap integration keeps a
// local Chromium/CEF debugging session open. Unlike PlayerCap's read-only
// `/ws` API, these sessions expose the player's own renderer (DOM/Redux/bridge
// methods), so controls stay on the player's hook instead of using SMTC.
//
//   cloudmusicv3  : 127.0.0.1:9222  NetEase renderer DOM controls + pointer seek
//   kugou         : 127.0.0.1:12233 KuGou desktop-popup external.SuperCall(841)
//   spotify       : 127.0.0.1:9223  Spotify xpui DOM controls + pointer seek

const DEFAULT_PORTS = Object.freeze({
    cloudmusicv3: 9222,
    kugou: 12233,
    spotify: 9223,
});

const resolveWebSocket = () => {
    if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
    try { return require('ws'); } catch { return undefined; }
};

const isFinitePositive = value => Number.isFinite(Number(value)) && Number(value) > 0;

class CdpSession {
    constructor(wsUrl, { WebSocketImpl = resolveWebSocket(), timeoutMs = 3500, log = null } = {}) {
        this.wsUrl = wsUrl;
        this.WebSocketImpl = WebSocketImpl;
        this.timeoutMs = timeoutMs;
        this.log = log;
        this.socket = null;
        this.sequence = 0;
        this.pending = new Map();
    }

    async open() {
        if (typeof this.WebSocketImpl !== 'function') throw new Error('cdp-unavailable');
        await new Promise((resolve, reject) => {
            let settled = false;
            let socket;
            try {
                socket = new this.WebSocketImpl(this.wsUrl);
            } catch (error) {
                reject(error);
                return;
            }
            this.socket = socket;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                try { socket.close(); } catch { /* ignore */ }
                reject(new Error('cdp-connect-timeout'));
            }, this.timeoutMs);
            const fail = (error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                reject(error);
            };
            socket.addEventListener('open', () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve();
            });
            socket.addEventListener('error', () => fail(new Error('cdp-connect-failed')));
            socket.addEventListener('close', () => {
                if (!settled) fail(new Error('cdp-connect-closed'));
                for (const { reject: rejectPending, timer: pendingTimer } of this.pending.values()) {
                    clearTimeout(pendingTimer);
                    rejectPending(new Error('cdp-closed'));
                }
                this.pending.clear();
            });
            socket.addEventListener('message', (event) => this._onMessage(event));
        });
        return this;
    }

    _onMessage(event) {
        let message;
        try {
            const text = typeof event.data === 'string' ? event.data : String(event.data);
            message = JSON.parse(text);
        } catch {
            return;
        }
        if (!message || !message.id || !this.pending.has(message.id)) return;
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) {
            entry.reject(new Error(message.error.message || 'cdp-error'));
            return;
        }
        entry.resolve(message.result || {});
    }

    send(method, params = {}, timeoutMs = this.timeoutMs) {
        return new Promise((resolve, reject) => {
            const id = ++this.sequence;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('cdp-timeout'));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            try {
                this.socket.send(JSON.stringify({ id, method, params }));
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(error);
            }
        });
    }

    async evaluate(expression, { awaitPromise = true, timeoutMs = this.timeoutMs } = {}) {
        const response = await this.send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise,
            timeout: Math.max(1000, timeoutMs - 500),
        }, timeoutMs);
        if (response.exceptionDetails) {
            const details = response.exceptionDetails;
            throw new Error(details.exception?.description || details.text || 'cdp-evaluate-failed');
        }
        return response.result?.value;
    }

    close() {
        try { this.socket?.close(); } catch { /* already closed */ }
    }
}

const fetchTargets = async (fetchImpl, url, timeoutMs = 1600) => {
    if (typeof fetchImpl !== 'function') throw new Error('cdp-unavailable');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetchImpl(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error(`cdp-http-${response.status}`);
        const targets = await response.json();
        return Array.isArray(targets) ? targets : [];
    } finally {
        clearTimeout(timer);
    }
};

const normalizedErrorReason = (error) => {
    const message = String(error?.message || error || '');
    if (message.includes('timeout')) return 'control-timeout';
    if (message.includes('cdp-unavailable') || message.includes('fetch failed') || message.includes('ECONNREFUSED')) {
        return 'cdp-unavailable';
    }
    if (message.includes('cdp-connect-') || message.includes('cdp-closed')) return 'cdp-unavailable';
    return 'control-failed';
};

const parseEvaluationResult = (value) => {
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch { return null; }
    }
    return value && typeof value === 'object' ? value : null;
};

const seekClick = async (session, rect, targetMs, maxMs) => {
    if (!rect || !(Number(rect.w) > 0) || !isFinitePositive(maxMs)) {
        return { ok: false, reason: 'seek-bar-unavailable', detail: 'seek-bar-unavailable' };
    }
    const ratio = Math.min(1, Math.max(0, Number(targetMs) / Number(maxMs)));
    const x = Math.min(rect.x + rect.w - 0.5, Math.max(rect.x + 0.5, rect.x + rect.w * ratio));
    const y = Math.max(rect.y + 1, rect.y + rect.h / 2);
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    return { ok: true, detail: 'pointer-seek' };
};

class CloudMusicHook {
    constructor({ port = DEFAULT_PORTS.cloudmusicv3, fetchImpl, WebSocketImpl, timeoutMs = 3500, log = null } = {}) {
        this.port = port;
        this.fetchImpl = fetchImpl;
        this.WebSocketImpl = WebSocketImpl;
        this.timeoutMs = timeoutMs;
        this.log = log;
    }

    async _target() {
        const targets = await fetchTargets(this.fetchImpl, `http://127.0.0.1:${this.port}/json`);
        return targets.find(target => target.type === 'page' && target.url === 'orpheus://orpheus/pub/app.html' && target.webSocketDebuggerUrl)
            || targets.find(target => target.type === 'page' && typeof target.url === 'string'
                && target.url.startsWith('orpheus://') && !target.url.includes('notrack=true') && target.webSocketDebuggerUrl)
            || targets.find(target => target.webSocketDebuggerUrl);
    }

    async tryControl(action, request) {
        let session = null;
        try {
            const target = await this._target();
            if (!target) return { ok: false, reason: 'cdp-target-not-found', detail: 'cdp-target-not-found' };
            session = await new CdpSession(target.webSocketDebuggerUrl, {
                WebSocketImpl: this.WebSocketImpl,
                timeoutMs: this.timeoutMs,
                log: this.log,
            }).open();

            if (action === 'seek') {
                const info = parseEvaluationResult(await session.evaluate(`(() => {
                    const current = document.querySelector('.curtime-thumb');
                    const scope = (current && current.closest('footer')) || document;
                    const input = scope.querySelector('.slider-default input[type=range]')
                        || document.querySelector('.slider-default input[type=range]');
                    const holder = input && input.closest('.slider-default');
                    if (!holder) return { ok: false, err: 'seek-bar-not-found' };
                    const rect = holder.getBoundingClientRect();
                    const maxMs = Number(input.max) * 1000;
                    if (!(rect.width > 0) || !(maxMs > 0)) return { ok: false, err: 'seek-bar-unavailable' };
                    return { ok: true, rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height }, maxMs };
                })()`));
                if (!info?.ok) return { ok: false, reason: info?.err || 'seek-bar-unavailable', detail: info?.err || 'seek-bar-unavailable' };
                return await seekClick(session, info.rect, request.positionMs, info.maxMs);
            }

            const result = parseEvaluationResult(await session.evaluate(`(() => {
                const action = ${JSON.stringify(action)};
                const bar = document.querySelector('.default-bar-wrapper');
                if (!bar) return { ok: false, err: 'control-bar-not-found' };
                const icon = name => bar.querySelector('.cmd-icon-' + name);
                let target = null;
                if (action === 'next') target = icon('next');
                else if (action === 'previous') target = icon('pre');
                else if (action === 'play') {
                    if (icon('pause')) return { ok: true, detail: 'already-playing' };
                    target = icon('play');
                } else if (action === 'pause') {
                    if (icon('play')) return { ok: true, detail: 'already-paused' };
                    target = icon('pause');
                } else if (action === 'toggle') {
                    target = icon('pause') || icon('play');
                }
                if (!target) return { ok: false, err: 'control-not-found' };
                const button = target.closest('button');
                if (!button || button.disabled) return { ok: false, err: 'control-disabled' };
                button.click();
                return { ok: true, detail: (target.getAttribute('aria-label') || action) };
            })()`));
            if (!result?.ok) return { ok: false, reason: result?.err || 'control-not-found', detail: result?.err || 'control-not-found' };
            return { ok: true, detail: result.detail || 'clicked' };
        } catch (error) {
            const detail = error?.message || String(error);
            return { ok: false, reason: normalizedErrorReason(error), detail };
        } finally {
            session?.close();
        }
    }
}

class KugouHook {
    constructor({ port = DEFAULT_PORTS.kugou, fetchImpl, WebSocketImpl, timeoutMs = 3500, log = null } = {}) {
        this.port = port;
        this.fetchImpl = fetchImpl;
        this.WebSocketImpl = WebSocketImpl;
        this.timeoutMs = timeoutMs;
        this.log = log;
    }

    async _target() {
        const targets = await fetchTargets(this.fetchImpl, `http://127.0.0.1:${this.port}/json`);
        return targets.find(target => target.webSocketDebuggerUrl
            && (String(target.url || '').includes('desktop-popup') || String(target.title || '').toLowerCase().includes('desktop')))
            || targets.find(target => target.webSocketDebuggerUrl);
    }

    async tryControl(action, request) {
        let session = null;
        try {
            const target = await this._target();
            if (!target) return { ok: false, reason: 'cdp-target-not-found', detail: 'cdp-target-not-found' };
            session = await new CdpSession(target.webSocketDebuggerUrl, {
                WebSocketImpl: this.WebSocketImpl,
                timeoutMs: this.timeoutMs,
                log: this.log,
            }).open();
            let mapped = action;
            if (action === 'previous') mapped = 'prev';
            else if (action === 'toggle') mapped = request.currentlyPlaying ? 'pause' : 'play';
            else if (action === 'play' && request.currentlyPlaying) return { ok: true, detail: 'already-playing' };
            else if (action === 'pause' && !request.currentlyPlaying) return { ok: true, detail: 'already-paused' };

            const result = parseEvaluationResult(await session.evaluate(`(() => {
                try {
                    if (typeof external === 'undefined' || typeof external.SuperCall !== 'function') {
                        return { ok: false, err: 'bridge-unavailable' };
                    }
                    const action = ${JSON.stringify(mapped)};
                    const payload = action === 'seek'
                        ? { status: 'seek', position: Math.max(0, Math.round(${Number(request.positionMs) || 0})) }
                        : { status: action };
                    external.SuperCall(841, JSON.stringify(payload));
                    return { ok: true, detail: action };
                } catch (error) {
                    return { ok: false, err: String((error && error.message) || error) };
                }
            })()`));
            if (!result?.ok) return { ok: false, reason: result?.err || 'control-failed', detail: result?.err || 'control-failed' };
            return { ok: true, detail: result.detail || mapped };
        } catch (error) {
            const detail = error?.message || String(error);
            return { ok: false, reason: normalizedErrorReason(error), detail };
        } finally {
            session?.close();
        }
    }
}

class SpotifyHook {
    constructor({ port = DEFAULT_PORTS.spotify, fetchImpl, WebSocketImpl, timeoutMs = 3500, log = null } = {}) {
        this.port = port;
        this.fetchImpl = fetchImpl;
        this.WebSocketImpl = WebSocketImpl;
        this.timeoutMs = timeoutMs;
        this.log = log;
    }

    async _target() {
        const targets = await fetchTargets(this.fetchImpl, `http://127.0.0.1:${this.port}/json/list`);
        return targets.find(target => target.type === 'page' && String(target.url || '').includes('xpui.app.spotify.com') && target.webSocketDebuggerUrl)
            || targets.find(target => target.type === 'page' && target.webSocketDebuggerUrl)
            || targets.find(target => target.webSocketDebuggerUrl);
    }

    async tryControl(action, request) {
        let session = null;
        try {
            const target = await this._target();
            if (!target) return { ok: false, reason: 'cdp-target-not-found', detail: 'cdp-target-not-found' };
            session = await new CdpSession(target.webSocketDebuggerUrl, {
                WebSocketImpl: this.WebSocketImpl,
                timeoutMs: this.timeoutMs,
                log: this.log,
            }).open();

            if (action === 'seek') {
                const info = parseEvaluationResult(await session.evaluate(`(() => {
                    const bar = document.querySelector('[data-testid="progress-bar"]')
                        || document.querySelector('[data-testid="playback-progressbar"]');
                    if (!bar) return { ok: false, err: 'seek-bar-not-found' };
                    const rect = bar.getBoundingClientRect();
                    if (!(rect.width > 0)) return { ok: false, err: 'seek-bar-unavailable' };
                    return { ok: true, rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height }, maxMs: ${Number(request.durationMs) || 0} };
                })()`));
                if (!info?.ok) return { ok: false, reason: info?.err || 'seek-bar-unavailable', detail: info?.err || 'seek-bar-unavailable' };
                return await seekClick(session, info.rect, request.positionMs, info.maxMs);
            }

            const result = parseEvaluationResult(await session.evaluate(`(() => {
                const action = ${JSON.stringify(action)};
                const currentlyPlaying = ${request.currentlyPlaying ? 'true' : 'false'};
                if (action === 'play' && currentlyPlaying) return { ok: true, detail: 'already-playing' };
                if (action === 'pause' && !currentlyPlaying) return { ok: true, detail: 'already-paused' };
                let selector = '[data-testid="control-button-playpause"]';
                if (action === 'next') selector = '[data-testid="control-button-skip-forward"]';
                else if (action === 'previous') selector = '[data-testid="control-button-skip-back"]';
                const button = document.querySelector(selector);
                if (!button) return { ok: false, err: 'control-not-found' };
                if (button.disabled || button.getAttribute('aria-disabled') === 'true') return { ok: false, err: 'control-disabled' };
                button.click();
                return { ok: true, detail: action };
            })()`));
            if (!result?.ok) return { ok: false, reason: result?.err || 'control-not-found', detail: result?.err || 'control-not-found' };
            return { ok: true, detail: result.detail || 'clicked' };
        } catch (error) {
            const detail = error?.message || String(error);
            return { ok: false, reason: normalizedErrorReason(error), detail };
        } finally {
            session?.close();
        }
    }
}

module.exports = {
    CdpSession,
    CloudMusicHook,
    DEFAULT_PORTS,
    KugouHook,
    SpotifyHook,
    fetchTargets,
    normalizedErrorReason,
    parseEvaluationResult,
    seekClick,
};
