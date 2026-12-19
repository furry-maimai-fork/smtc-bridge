'use strict';

// Playback control for SodaMusic through the Node inspector that PlayerCap
// already opens (127.0.0.1:9229). PlayerCap v4.0.11 is read-only over its own
// HTTP/WebSocket API; Soda's transport port is the one supported hook channel
// for seek, play/pause and previous/next. Other players stay read-only.

const INSPECTOR_BASE = 'http://127.0.0.1:9229';

const resolveWebSocket = () => {
    if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
    try { return require('ws'); } catch { return undefined; }
};

const quote = value => JSON.stringify(String(value));

const buildPayload = (serviceId, method, argsJson) => (
    '(function(){return new Promise(function(resolve){'
    + 'try{var proto=MessagePort.prototype;var orig=proto.postMessage;var port=null;'
    + 'proto.postMessage=function(){port=this;return orig.apply(this,arguments);};'
    + 'try{window.transportPort.sendTransport({__sodaCap:1});}catch(e){}'
    + 'proto.postMessage=orig;'
    + 'if(!port){resolve({ok:false,err:\'no-port\'});return;}'
    + 'var reqId=\'foliactl-\'+Math.random().toString(36).slice(2)+Date.now();'
    + 'var done=false;'
    + 'var onMsg=function(e){var d=e.data;if(!d||d.type!==\'method.return\'||d.requestId!==reqId)return;'
    + 'done=true;port.removeEventListener(\'message\',onMsg);'
    + 'var r=d.return||{};resolve({ok:r.type===\'success\',ret:r.type||\'\',err:r.error||\'\'});};'
    + 'port.addEventListener(\'message\',onMsg);'
    + 'try{window.transportPort.sendTransport({type:\'method.invoke\',fromWorkerId:\'rendererMain\',toServiceId:'
    + quote(serviceId) + ',methodName:' + quote(method) + ',requestId:reqId,arguments:' + argsJson + ',callbacks:{}});}'
    + 'catch(e){port.removeEventListener(\'message\',onMsg);resolve({ok:false,err:\'send:\'+String(e&&e.message||e)});}'
    + 'setTimeout(function(){if(!done){port.removeEventListener(\'message\',onMsg);resolve({ok:false,err:\'timeout\'});}},4000);'
    + '}catch(e){resolve({ok:false,err:\'ex:\'+String(e&&e.message||e)});}'
    + '});})()'
);

const buildMainExpression = (payload) => (
    '(async()=>{'
    + 'const {webContents}=require(\'electron\');'
    + 'const all=webContents.getAllWebContents();let t=null;'
    + 'for(const wc of all){try{const u=wc.getURL()||\'\';if(u.indexOf(\'main.html\')>=0){t=wc;break;}}catch(e){}}'
    + 'if(!t)return JSON.stringify({ok:false,err:\'no-main-window\'});'
    + 'try{const r=await t.executeJavaScript(' + quote(payload) + ',true);return JSON.stringify({ok:true,result:r});}'
    + 'catch(e){return JSON.stringify({ok:false,err:\'exec:\'+String(e&&e.message||e)});}'
    + '})()'
);

const normalizeReason = (detail, fallback = 'control-failed') => {
    const text = String(detail || '');
    if (text === 'timeout' || text === 'no-port' || text === 'no-main-window' || text === 'no-inspector-target') return text;
    if (text.includes('no-inspector-target')) return 'no-inspector-target';
    return fallback;
};

class SodaTransport {
    constructor({
        log = null,
        inspectorBase = INSPECTOR_BASE,
        fetchImpl = globalThis.fetch,
        WebSocketImpl = resolveWebSocket(),
        evaluateTimeoutMs = 9000,
    } = {}) {
        this.log = log;
        this.inspectorBase = inspectorBase.replace(/\/+$/, '');
        this.fetchImpl = fetchImpl;
        this.WebSocketImpl = WebSocketImpl;
        this.evaluateTimeoutMs = evaluateTimeoutMs;
        this.sequence = 0;
        this.queue = Promise.resolve();
    }

    _log(message) {
        try { this.log?.info?.(message); } catch { /* logging must not break controls */ }
    }

    async _findTarget() {
        if (typeof this.fetchImpl !== 'function') return '';
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        let list;
        try {
            const response = await this.fetchImpl(`${this.inspectorBase}/json/list`, {
                method: 'GET',
                signal: controller.signal,
            });
            if (!response.ok) return '';
            list = await response.json();
        } catch {
            return '';
        } finally {
            clearTimeout(timer);
        }
        if (!Array.isArray(list)) return '';
        let first = '';
        for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const url = typeof item.webSocketDebuggerUrl === 'string' ? item.webSocketDebuggerUrl : '';
            if (!url) continue;
            if (!first) first = url;
            if (String(item.type || '').toLowerCase() === 'node') return url;
        }
        return first;
    }

    _evaluate(wsUrl, expression, timeoutMs) {
        return new Promise((resolve, reject) => {
            if (typeof this.WebSocketImpl !== 'function') {
                reject(new Error('websocket-unavailable'));
                return;
            }
            let socket;
            try {
                socket = new this.WebSocketImpl(wsUrl);
            } catch (error) {
                reject(error);
                return;
            }
            const id = ++this.sequence;
            let settled = false;
            const finish = (error, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { socket.close(); } catch { /* already closed */ }
                if (error) reject(error);
                else resolve(value);
            };
            const timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);
            socket.addEventListener('open', () => {
                try {
                    socket.send(JSON.stringify({
                        id,
                        method: 'Runtime.evaluate',
                        params: {
                            expression,
                            includeCommandLineAPI: true,
                            returnByValue: true,
                            awaitPromise: true,
                            timeout: Math.max(1000, timeoutMs - 1000),
                        },
                    }));
                } catch (error) {
                    finish(error);
                }
            });
            socket.addEventListener('message', (event) => {
                let message;
                try { message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
                if (!message || message.id !== id) return;
                if (message.error) {
                    finish(new Error(message.error.message || 'cdp-error'));
                    return;
                }
                const outer = message.result;
                if (!outer || outer.exceptionDetails) {
                    finish(new Error(outer?.exceptionDetails?.text || 'evaluate-failed'));
                    return;
                }
                const value = outer.result?.value;
                finish(null, typeof value === 'string' ? value : JSON.stringify(value ?? ''));
            });
            socket.addEventListener('error', () => finish(new Error('websocket-error')));
            socket.addEventListener('close', () => finish(new Error('websocket-closed')));
        });
    }

    async _control(action, positionMs, currentlyPlaying) {
        let serviceId = 'player';
        let method;
        let argsJson;
        switch (String(action || '').toLowerCase()) {
            case 'seek': {
                const seconds = Math.max(0, Number(positionMs) || 0) / 1000;
                method = 'seekSeconds';
                argsJson = `[${seconds.toFixed(3)},false]`;
                break;
            }
            case 'play':
                method = 'resume';
                argsJson = '[{"audio_over_status":"hotkey_play"}]';
                break;
            case 'pause':
                method = 'suspend';
                argsJson = '[{"audio_over_status":"hotkey_pause"}]';
                break;
            case 'toggle':
                if (currentlyPlaying) {
                    method = 'suspend';
                    argsJson = '[{"audio_over_status":"hotkey_pause"}]';
                } else {
                    method = 'resume';
                    argsJson = '[{"audio_over_status":"hotkey_play"}]';
                }
                break;
            case 'next':
                serviceId = 'queue';
                method = 'playNext';
                argsJson = '[9,{"audio_over_status":"hotkey_next"}]';
                break;
            case 'prev':
            case 'previous':
                serviceId = 'queue';
                method = 'playPrevious';
                argsJson = '[10,{"audio_over_status":"hotkey_previous"}]';
                break;
            default:
                return { ok: false, reason: 'unknown-action' };
        }

        const target = await this._findTarget();
        if (!target) return { ok: false, reason: 'no-inspector-target', detail: 'no-inspector-target' };
        let value;
        try {
            value = await this._evaluate(
                target,
                buildMainExpression(buildPayload(serviceId, method, argsJson)),
                this.evaluateTimeoutMs,
            );
        } catch (error) {
            const detail = error?.message || String(error);
            this._log(`[Soda] control ${action} failed: ${detail}`);
            return { ok: false, reason: normalizeReason(detail), detail };
        }

        let outer = null;
        try { outer = JSON.parse(value || 'null'); } catch { outer = null; }
        if (!outer || outer.ok !== true) {
            const detail = outer?.err || value || 'empty';
            this._log(`[Soda] control ${action} failed: ${detail}`);
            return { ok: false, reason: normalizeReason(detail), detail };
        }
        let result = outer.result;
        if (typeof result === 'string') {
            try { result = JSON.parse(result); } catch { /* use as-is */ }
        }
        if (!result || typeof result !== 'object') {
            return { ok: false, reason: 'control-failed', detail: value || 'empty-result' };
        }
        if (result.ok === true) {
            const detail = typeof result.ret === 'string' && result.ret ? result.ret : 'ok';
            this._log(`[Soda] control ${action} -> ok`);
            return { ok: true, detail };
        }
        const detail = typeof result.err === 'string' && result.err ? result.err : 'failed';
        this._log(`[Soda] control ${action} failed: ${detail}`);
        return { ok: false, reason: normalizeReason(detail), detail };
    }

    tryControl(action, positionMs, currentlyPlaying) {
        const run = () => this._control(action, positionMs, currentlyPlaying);
        const result = this.queue.then(run, run);
        this.queue = result.then(() => undefined, () => undefined);
        return result;
    }
}

module.exports = { INSPECTOR_BASE, SodaTransport, buildMainExpression, buildPayload, normalizeReason };
