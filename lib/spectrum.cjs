'use strict';

// lib/spectrum.cjs
// Placeholder for the system-audio spectrum feature.
//
// Capturing system audio is the easy half: Electron's desktop audio capture can
// give the main window a MediaStream of another player's output on Windows,
// Linux and macOS. The other half needs a host API: Folia's built-in
// visualizers read `motionSignals.audioBands`, and a mod has no way to write
// them (`ctx.audio` is read-only). Until upstream exposes an external-spectrum
// seam, this module only keeps the settings and reports that it is waiting.
//
// Upstream request: https://github.com/chthollyphile/folia-major/issues (see the
// issue linked from the mod README, "频谱（占位）").

const PLATFORM_PLANS = Object.freeze({
    win32: 'WASAPI loopback via Electron desktop audio capture',
    linux: 'PulseAudio/PipeWire monitor source via Electron desktop audio capture',
    darwin: 'ScreenCaptureKit / process tap via Electron desktop audio capture',
});

const clampGain = value => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 1;
    return Math.min(3, Math.max(0.25, Math.round(numeric * 100) / 100));
};

const createSpectrumSource = ({ log, platform = process.platform }) => {
    const state = {
        enabled: false,
        gain: 1,
        available: false,
        pending: 'upstream-api',
        platform,
        plan: PLATFORM_PLANS[platform] || null,
    };

    const status = () => ({
        ...state,
        capture: 'system',
        note: 'Folia 还没有给模组写 audioBands/spectrum 的接口；采集和增益设置已预留。',
    });

    return {
        status,
        setOptions(patch = {}) {
            if (typeof patch.enabled === 'boolean') state.enabled = patch.enabled;
            if (patch.gain !== undefined) state.gain = clampGain(patch.gain);
            log.info('[Spectrum] options', { enabled: state.enabled, gain: state.gain });
            return status();
        },
        start() {
            if (!state.enabled) return;
            log.warn('[Spectrum] system-audio capture is waiting for the upstream external-spectrum API.');
        },
        stop() {},
        dispose() {},
    };
};

module.exports = { createSpectrumSource, PLATFORM_PLANS, clampGain };
