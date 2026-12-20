'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { CONFIGURE_STAGE_SCRIPT, HostAutoSetup } = require('../lib/hostAutoSetup.cjs');

const makeHost = ({ modeEnabled = false, source = 'now-playing' } = {}) => {
    const state = { modeEnabled, source, token: 'secret-token-must-not-leak' };
    const calls = [];
    const status = () => {
        const configuredSource = state.modeEnabled ? state.source : null;
        return {
            modeEnabled: state.modeEnabled,
            source: configuredSource,
            enabled: state.modeEnabled && state.source === 'stage-api',
            port: 32107,
            token: state.token,
        };
    };
    const electron = {
        async getStageStatus() { calls.push(['get']); return status(); },
        async saveSettings(key, value) { calls.push(['save', key, value]); if (key === 'STAGE_MODE_SOURCE') state.source = value; return {}; },
        async setStageEnabled(enabled) { calls.push(['set-enabled', enabled]); state.modeEnabled = Boolean(enabled); return status(); },
    };
    return { state, calls, electron, status };
};

const runConfigureScript = async host => JSON.parse(JSON.stringify(
    await vm.runInNewContext(CONFIGURE_STAGE_SCRIPT, { window: { electron: host.electron } }),
));

test('auto-setup selects Stage API source, switches Stage mode on and reports sanitized status', async () => {
    const host = makeHost({ modeEnabled: false, source: 'now-playing' });
    const result = await runConfigureScript(host);
    assert.equal(result.ok, true);
    assert.deepEqual(result.changed, { source: true, enabled: true });
    assert.deepEqual(result.before, { enabled: false, modeEnabled: false, source: null });
    assert.deepEqual(result.after, { enabled: true, modeEnabled: true, source: 'stage-api', port: 32107 });
    assert.equal(host.state.modeEnabled, true);
    assert.equal(host.state.source, 'stage-api');
    assert.deepEqual(host.calls, [
        ['get'],
        ['save', 'STAGE_MODE_SOURCE', 'stage-api'],
        ['set-enabled', true],
    ]);
    assert.equal(JSON.stringify(result).includes('secret-token'), false, 'token never leaves the renderer');
});

test('auto-setup fixes an enabled Stage mode that points at another source', async () => {
    const host = makeHost({ modeEnabled: true, source: 'playercap' });
    const result = await runConfigureScript(host);
    assert.equal(result.ok, true);
    assert.equal(result.changed.source, true);
    assert.equal(result.changed.enabled, true);
    assert.equal(result.before.source, 'playercap');
    assert.equal(result.after.source, 'stage-api');
    assert.equal(result.after.enabled, true);
});

test('auto-setup is idempotent when Stage API is already active', async () => {
    const host = makeHost({ modeEnabled: true, source: 'stage-api' });
    const result = await runConfigureScript(host);
    assert.equal(result.ok, true);
    assert.deepEqual(result.changed, { source: false, enabled: false });
    assert.deepEqual(host.calls, [['get'], ['set-enabled', true]], 'setStageEnabled(true) is still awaited to resync the server');
});

test('auto-setup reports unavailable host APIs and IPC failures without throwing', async () => {
    const unavailable = await vm.runInNewContext(CONFIGURE_STAGE_SCRIPT, { window: {} });
    assert.deepEqual(JSON.parse(JSON.stringify(unavailable)), { ok: false, reason: 'host-api-unavailable' });

    const broken = makeHost();
    broken.electron.setStageEnabled = async () => { throw new Error('ipc denied'); };
    const failed = await runConfigureScript(broken);
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, 'host-ipc-failed');
    assert.equal(failed.detail, 'ipc denied');
});

test('HostAutoSetup runs the script in the main-window-capable webContents', async () => {
    const logs = [];
    const used = [];
    const host = makeHost();
    const fakeContents = [
        { isDestroyed: () => false, executeJavaScript: async () => { used.push('remote'); return { ok: false, reason: 'host-api-unavailable' }; } },
        { isDestroyed: () => false, executeJavaScript: async (script) => { used.push('main'); return runConfigureScript(host); } },
    ];
    const setup = new HostAutoSetup({
        log: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args) },
        env: {},
        getWebContents: () => fakeContents,
    });
    const result = await setup.start();
    assert.equal(result.ok, true);
    assert.deepEqual(used, ['remote', 'main']);
    assert.equal(logs.some(entry => String(entry[0]).includes('Stage mode is on')), true);
});

test('HostAutoSetup waits for a late host renderer, supports env opt-out and stop', async () => {
    const host = makeHost();
    let reads = 0;
    const setup = new HostAutoSetup({
        log: { info() {}, warn() {} },
        env: {},
        pollIntervalMs: 2,
        waitTimeoutMs: 300,
        executeTimeoutMs: 200,
        getWebContents: () => {
            reads += 1;
            return reads >= 3 ? [{ isDestroyed: () => false, executeJavaScript: async () => runConfigureScript(host) }] : [];
        },
    });
    const result = await setup.start();
    assert.equal(result.ok, true);
    assert.equal(reads, 3);

    let touched = 0;
    const disabled = new HostAutoSetup({
        env: { FOLIA_STAGE_AUTOCONFIG: '0' },
        getWebContents: () => { touched += 1; return []; },
    });
    const off = await disabled.start();
    assert.equal(off.disabled, true);
    assert.equal(off.reason, 'disabled');
    assert.equal(touched, 0);

    const waiting = new HostAutoSetup({
        env: {},
        getWebContents: () => [],
        waitTimeoutMs: 2000,
        pollIntervalMs: 20,
    });
    const pending = waiting.start();
    await new Promise(resolve => setTimeout(resolve, 8));
    waiting.stop();
    assert.equal((await pending).reason, 'stopped');

    const timedOut = await new HostAutoSetup({ env: {}, waitTimeoutMs: 0, getWebContents: () => [] }).start();
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.reason, 'host-unavailable');
});
