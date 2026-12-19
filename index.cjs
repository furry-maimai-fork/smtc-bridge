'use strict';

// Main entry of the PlayerCap hook bridge. It owns the bundled PlayerCap
// process/client, the hook-derived clock and the Stage API pushes. No system
// media session (SMTC/MPRIS/AppleScript) is read or controlled here.

const { Bridge } = require('./lib/bridge.cjs');

/** @param {import('../folia').FoliumMainApi} api */
module.exports = function activate(api) {
    api.log.info(`smtc-bridge ${api.manifest.version} loaded (PlayerCap hook only, Folia ${api.host.folia ?? '?'}).`);

    const bridge = new Bridge({ api, dir: __dirname });
    bridge.start();

    if (typeof api.onDispose === 'function') {
        api.onDispose(() => bridge.stop());
    }

    api.rpc.handle('status', () => bridge.status());
    api.rpc.handle('lyrics', () => bridge.lyricsPayload());
    api.rpc.handle('resync', async () => {
        try {
            return await bridge.resync();
        } catch (error) {
            api.log.error('[Bridge] resync failed', error);
            return { ok: false, error: error?.message || String(error) };
        }
    });
    api.rpc.handle('control', async (payload) => {
        try {
            return await bridge.control(payload);
        } catch (error) {
            api.log.error('[Hook] control failed', error);
            return { ok: false, reason: 'control-failed', detail: error?.message || String(error) };
        }
    });
    api.rpc.handle('seek', async (positionMs) => {
        try {
            return await bridge.control({ action: 'seek', positionMs });
        } catch (error) {
            api.log.error('[Hook] seek failed', error);
            return { ok: false, reason: 'control-failed', detail: error?.message || String(error) };
        }
    });
    api.rpc.handle('set-enabled', (enabled) => bridge.setEnabled(enabled));
};
