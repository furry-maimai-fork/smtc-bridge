'use strict';

// lib/mediaSource.cjs
// Picks the system media reader for this OS: SMTC on Windows, MPRIS on Linux,
// Spotify/Music AppleScript on macOS.

const { EventEmitter } = require('events');
const { SmtcWatcher } = require('./smtc.cjs');
const { MprisSource } = require('./mpris.cjs');
const { MacSource } = require('./macos.cjs');

class UnsupportedSource extends EventEmitter {
    constructor({ log }) {
        super();
        this.log = log;
        this.started = false;
    }

    start() {
        this.started = true;
        this.log.warn(`[Media] system media access is not implemented on ${process.platform}.`);
        this.emit('error-message', { type: 'unsupported-platform', platform: process.platform });
        this.emit('started');
    }

    stop() {
        this.started = false;
    }

    isRunning() {
        return false;
    }

    getSnapshot() {
        return null;
    }

    async extractCover() {
        return null;
    }

    async control() {
        return { ok: false, reason: 'unsupported-platform' };
    }
}

const createMediaSource = ({ dir, log, cacheDir = null }) => {
    if (process.platform === 'win32') {
        return new SmtcWatcher({ scriptDir: dir, log, cacheDir });
    }
    if (process.platform === 'linux') {
        return new MprisSource({ log });
    }
    if (process.platform === 'darwin') {
        return new MacSource({ log });
    }
    return new UnsupportedSource({ log });
};

module.exports = { createMediaSource };
