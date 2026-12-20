'use strict';

// Plug-and-play setup for the Folia host: use the main window's own preload API
// (`window.electron`) to select the Stage API source, switch Stage mode on, and
// let the bridge connect to the connection file the host writes. This goes
// through the same IPC as Settings → Integration, so the running host updates
// its own store/listeners instead of us editing its config behind its back.

const CONFIGURE_STAGE_SCRIPT = `(async () => {
    const api = window.electron;
    if (!api || typeof api.getStageStatus !== 'function'
        || typeof api.setStageEnabled !== 'function'
        || typeof api.saveSettings !== 'function') {
        return { ok: false, reason: 'host-api-unavailable' };
    }
    try {
        const before = await api.getStageStatus();
        let sourceChanged = false;
        if (!before || before.source !== 'stage-api') {
            // Same IPC the settings segmented control uses. It stores
            // STAGE_MODE_SOURCE and makes main sync its Stage server state.
            await api.saveSettings('STAGE_MODE_SOURCE', 'stage-api');
            sourceChanged = true;
        }
        const wasReady = Boolean(before && before.enabled && before.modeEnabled && before.source === 'stage-api');
        // Same IPC as the settings toggle. Always await it (even when already
        // on) so a previously half-started server gets synced and main has
        // written stage/connection.json before we try to connect.
        const status = await api.setStageEnabled(true);
        const after = status && {
            enabled: Boolean(status.enabled),
            modeEnabled: Boolean(status.modeEnabled),
            source: status.source || null,
            port: Number(status.port) || null,
        };
        return {
            ok: Boolean(after && after.enabled && after.modeEnabled && after.source === 'stage-api'),
            changed: { source: sourceChanged, enabled: !wasReady },
            before: before && {
                enabled: Boolean(before.enabled),
                modeEnabled: Boolean(before.modeEnabled),
                source: before.source || null,
            },
            after,
        };
    } catch (error) {
        return { ok: false, reason: 'host-ipc-failed', detail: String((error && error.message) || error) };
    }
})()`;

const defaultGetWebContents = () => {
    const { webContents } = require('electron');
    return webContents.getAllWebContents();
};

class HostAutoSetup {
    constructor({
        log = null,
        env = process.env,
        getWebContents = defaultGetWebContents,
        waitTimeoutMs = 30000,
        pollIntervalMs = 500,
        executeTimeoutMs = 5000,
        setTimer = (fn, ms) => setTimeout(fn, ms),
        clearTimer = id => clearTimeout(id),
        now = () => Date.now(),
    } = {}) {
        this.log = log;
        this.env = env;
        this.getWebContents = getWebContents;
        this.waitTimeoutMs = waitTimeoutMs;
        this.pollIntervalMs = pollIntervalMs;
        this.executeTimeoutMs = executeTimeoutMs;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.now = now;
        this.stopped = false;
        this.waitTimer = null;
        this.waitResolve = null;
        this._started = null;
    }

    isDisabled() {
        const value = String(this.env.FOLIA_STAGE_AUTOCONFIG ?? '').trim().toLowerCase();
        return value === '0' || value === 'false' || value === 'off';
    }

    start() {
        if (!this._started) this._started = this._run();
        return this._started;
    }

    stop() {
        this.stopped = true;
        if (this.waitTimer !== null) this.clearTimer(this.waitTimer);
        this.waitTimer = null;
        const wake = this.waitResolve;
        this.waitResolve = null;
        if (wake) wake();
    }

    _wait(ms) {
        return new Promise((resolve) => {
            if (this.stopped) {
                resolve();
                return;
            }
            this.waitResolve = resolve;
            this.waitTimer = this.setTimer(() => {
                this.waitTimer = null;
                this.waitResolve = null;
                resolve();
            }, ms);
        });
    }

    _executeWithTimeout(webContents) {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (result) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(result);
            };
            const timer = setTimeout(() => finish({ ok: false, reason: 'host-execute-timeout' }), this.executeTimeoutMs);
            timer.unref?.();
            try {
                Promise.resolve(webContents.executeJavaScript(CONFIGURE_STAGE_SCRIPT, true))
                    .then(finish)
                    .catch(error => finish({ ok: false, reason: 'host-execute-failed', detail: error?.message || String(error) }));
            } catch (error) {
                finish({ ok: false, reason: 'host-execute-failed', detail: error?.message || String(error) });
            }
        });
    }

    async _tryConfigure() {
        let contents = [];
        try {
            contents = Array.from(this.getWebContents() || []);
        } catch (error) {
            this.log?.warn?.('[AutoSetup] Electron webContents unavailable.', error?.message || String(error));
            return { ok: false, reason: 'host-unavailable' };
        }
        let last = { ok: false, reason: 'host-unavailable' };
        for (const webContents of contents) {
            try {
                if (!webContents || webContents.isDestroyed?.()) continue;
            } catch {
                continue;
            }
            const result = await this._executeWithTimeout(webContents);
            if (result && (result.ok === true || result.reason === 'host-ipc-failed')) return result;
            last = result || last;
        }
        return last;
    }

    async _run() {
        if (this.isDisabled()) {
            this.log?.info?.('[AutoSetup] Host Stage auto-configuration disabled by FOLIA_STAGE_AUTOCONFIG.');
            return { ok: false, disabled: true, reason: 'disabled' };
        }
        const deadline = this.now() + this.waitTimeoutMs;
        let lastReason = 'host-api-unavailable';
        while (!this.stopped) {
            const result = await this._tryConfigure();
            if (this.stopped) return { ok: false, reason: 'stopped' };
            if (result?.ok) {
                this.log?.info?.('[AutoSetup] Folia host Stage mode is on and Stage API is selected.', {
                    changed: result.changed,
                    before: result.before,
                    after: result.after,
                });
                return result;
            }
            if (result?.reason === 'host-ipc-failed') {
                this.log?.warn?.('[AutoSetup] Folia host rejected Stage auto-configuration.', result.detail);
                return result;
            }
            lastReason = result?.reason || lastReason;
            if (this.now() >= deadline) break;
            await this._wait(this.pollIntervalMs);
        }
        if (!this.stopped) {
            this.log?.warn?.('[AutoSetup] Could not auto-configure the Folia host Stage settings.', lastReason);
        }
        return { ok: false, reason: this.stopped ? 'stopped' : lastReason };
    }
}

module.exports = { CONFIGURE_STAGE_SCRIPT, HostAutoSetup, defaultGetWebContents };
