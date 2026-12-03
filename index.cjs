'use strict';

// index.cjs
// Main entry of the SMTC Bridge mod: reads the Windows system media session and
// drives Folia's Stage API with the current track and its clock.

const { Bridge } = require('./lib/bridge.cjs');

/** @param {import('../folia').FoliumMainApi} api */
module.exports = function activate(api) {
    api.log.info(`smtc-bridge ${api.manifest.version} loaded (folia ${api.host.folia ?? '?'}).`);

    const bridge = new Bridge({ api, dir: __dirname });
    bridge.start();

    if (typeof api.onDispose === 'function') {
        api.onDispose(() => bridge.stop());
    }

    api.rpc.handle('status', () => bridge.status());
    api.rpc.handle('resync', async () => {
        try {
            return await bridge.resync();
        } catch (error) {
            api.log.error('[Bridge] resync failed', error);
            return { ok: false, error: error?.message || String(error) };
        }
    });
    api.rpc.handle('control', async (action) => {
        try {
            return await bridge.control(String(action || 'toggle'));
        } catch (error) {
            api.log.error('[Bridge] control failed', error);
            return { ok: false, error: error?.message || String(error) };
        }
    });
    api.rpc.handle('set-enabled', (enabled) => bridge.setEnabled(enabled));
    api.rpc.handle('set-spectrum-options', (options) => bridge.setSpectrumOptions(options || {}));
    api.rpc.handle('qishui-search', async (query) => {
        try {
            return await bridge.qishui.search(String(query || ''));
        } catch (error) {
            api.log.warn('[Qishui] search RPC failed', error);
            return { ok: false, error: { code: 'failed', message: error?.message || String(error) } };
        }
    });
    api.rpc.handle('qishui-lyrics', async (id) => {
        try {
            return await bridge.qishui.lyrics(String(id || ''));
        } catch (error) {
            api.log.warn('[Qishui] lyrics RPC failed', error);
            return { ok: false, reason: 'failed', error: { code: 'failed', message: error?.message || String(error) } };
        }
    });
};
