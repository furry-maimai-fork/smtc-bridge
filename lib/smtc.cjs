'use strict';

// lib/smtc.cjs
// Windows SMTC reader: a persistent Windows PowerShell 5.1 child process that
// polls Windows.Media.Control and writes one JSON snapshot per line, plus
// one-shot helpers for the cover thumbnail and transport control.

const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const MIN_VALID_EPOCH_MS = Date.UTC(2000, 0, 1);
const WATCHER_RESTART_MS = 2000;
const MAX_COVER_BYTES = 1.2 * 1024 * 1024;

const resolvePowerShell = () => {
    if (process.platform !== 'win32') {
        return null;
    }
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\\\Windows';
    const windowsPowerShell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(windowsPowerShell) ? windowsPowerShell : 'powershell.exe';
};

const execFileAsync = (file, args, options) => new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
        resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
});

const parseLastJsonLine = (text) => {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (!lines[index].startsWith('{')) continue;
        try {
            return JSON.parse(lines[index]);
        } catch {
            // Keep looking: PowerShell may have written a warning line after the JSON.
        }
    }
    return null;
};

class SmtcWatcher extends EventEmitter {
    constructor({ scriptDir, log, intervalMs = 450, excludeAppId = 'top.izuna.foliamajor', cacheDir = null }) {
        super();
        this.scriptDir = scriptDir;
        this.log = log;
        this.intervalMs = intervalMs;
        this.excludeAppId = excludeAppId;
        this.powerShell = resolvePowerShell();
        this.child = null;
        this.reader = null;
        this.stopping = false;
        this.restartTimer = null;
        this.startupTimer = null;
        this.snapshot = null;
        this.lastSnapshotAt = 0;
        // 封面临时文件写在模组自己的 cache 目录里（api.storage.paths.cache），不往系统临时目录丢东西；
                // 宿主没给路径时（老版本 / 没给权限）再退回系统临时目录。
                this.tempDir = cacheDir
                    ? path.join(cacheDir, 'smtc-cover')
                    : path.join(os.tmpdir(), `folia-smtc-bridge-${process.pid}`);
    }

    start() {
        if (!this.powerShell) {
            this.log.warn('[SMTC] Windows PowerShell is not available; the bridge only runs on Windows.');
            return;
        }
        if (this.child || this.stopping) return;
        this.stopping = false;
        const script = path.join(this.scriptDir, 'ps', 'smtc-watch.ps1');
        let child;
        try {
            child = spawn(this.powerShell, [
                '-NoProfile',
                '-NonInteractive',
                '-ExecutionPolicy', 'Bypass',
                '-File', script,
                '-IntervalMs', String(this.intervalMs),
                '-ExcludeAppId', this.excludeAppId,
            ], {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (error) {
            this.log.error('[SMTC] Failed to start the watcher.', error);
            this.scheduleRestart();
            return;
        }
        this.child = child;
        this.reader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        this.reader.on('line', line => this.handleLine(line));
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => {
            const text = String(chunk).trim();
            if (text) this.emit('stderr', text.slice(0, 400));
        });
        child.on('error', error => {
            this.log.error('[SMTC] Watcher process error.', error);
        });
        child.on('exit', (code, signal) => {
            this.reader?.close();
            this.reader = null;
            this.child = null;
            if (this.stopping) return;
            this.log.warn(`[SMTC] Watcher exited (code ${code ?? 'null'}, signal ${signal ?? 'none'}); restarting.`);
            this.emit('down', { code, signal });
            this.scheduleRestart();
        });
        this.emit('started');
        if (this.startupTimer) clearTimeout(this.startupTimer);
        this.startupTimer = setTimeout(() => {
            this.startupTimer = null;
            if (this.stopping) return;
            if (this.lastSnapshotAt > 0 && Date.now() - this.lastSnapshotAt < 12000) return;
            this.log.warn('[SMTC] no snapshot after 12s; restarting the watcher.');
            this.restart();
        }, 12000);
        this.startupTimer.unref?.();
    }

    restart() {
        this.stop();
        this.stopping = false;
        this.start();
    }

    stop() {
        this.stopping = true;
        if (this.startupTimer) {
            clearTimeout(this.startupTimer);
            this.startupTimer = null;
        }
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        this.reader?.close();
        this.reader = null;
        const child = this.child;
        this.child = null;
        if (child) {
            try { child.kill(); } catch { /* already gone */ }
            setTimeout(() => {
                try { child.kill('SIGKILL'); } catch { /* already gone */ }
            }, 1500).unref?.();
        }
        try {
            fs.rmSync(this.tempDir, { recursive: true, force: true });
        } catch { /* best effort */ }
    }

    scheduleRestart() {
        if (this.stopping || this.restartTimer) return;
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            if (!this.stopping) this.start();
        }, WATCHER_RESTART_MS);
        this.restartTimer.unref?.();
    }

    handleLine(line) {
        const text = String(line || '').trim();
        if (!text || !text.startsWith('{')) return;
        let message;
        try {
            message = JSON.parse(text);
        } catch (error) {
            this.emit('stderr', `bad-json: ${text.slice(0, 200)}`);
            return;
        }
        if (message.type === 'snapshot') {
            if (this.startupTimer) {
                clearTimeout(this.startupTimer);
                this.startupTimer = null;
            }
            this.snapshot = this.normalizeSnapshot(message);
            this.lastSnapshotAt = Date.now();
            this.emit('snapshot', this.snapshot);
            return;
        }
        if (message.type === 'snapshot-error' || message.type === 'watcher-error') {
            this.emit('error-message', message);
            return;
        }
        this.emit('message', message);
    }

    normalizeSnapshot(raw) {
        const number = (value, fallback = 0) => {
            const numeric = Number(value);
            return Number.isFinite(numeric) ? numeric : fallback;
        };
        const lastUpdatedMs = number(raw.lastUpdatedMs, 0);
        return {
            at: number(raw.at, Date.now()),
            hasSession: raw.hasSession === true,
            source: typeof raw.source === 'string' ? raw.source : '',
            status: typeof raw.status === 'string' ? raw.status : 'Unknown',
            title: typeof raw.title === 'string' ? raw.title.trim() : '',
            artist: typeof raw.artist === 'string' ? raw.artist.trim() : '',
            album: typeof raw.album === 'string' ? raw.album.trim() : '',
            trackNumber: number(raw.trackNumber, 0),
            durationMs: Math.max(0, number(raw.durationMs, 0)),
            positionMs: Math.max(0, number(raw.positionMs, 0)),
            lastUpdatedMs: lastUpdatedMs > MIN_VALID_EPOCH_MS ? lastUpdatedMs : 0,
            rate: number(raw.rate, 1) || 1,
            hasThumbnail: raw.hasThumbnail === true,
            hasTimeline: raw.hasTimeline === true,
            available: Array.isArray(raw.available) ? raw.available : [],
        };
    }

    getSnapshot() {
        return this.snapshot;
    }

    isRunning() {
        return Boolean(this.child);
    }

    async extractCover(sourceAppId) {
        if (!this.powerShell || !sourceAppId) return null;
        const script = path.join(this.scriptDir, 'ps', 'smtc-thumb.ps1');
        try {
            fs.mkdirSync(this.tempDir, { recursive: true });
        } catch (error) {
            this.log.warn('[SMTC] Could not create the cover temp directory.', error);
            return null;
        }
        const outputFile = path.join(this.tempDir, `cover-${Date.now()}-${Math.random().toString(16).slice(2)}.img`);
        const { error, stdout, stderr } = await execFileAsync(this.powerShell, [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy', 'Bypass',
            '-File', script,
            '-SourceAppId', sourceAppId,
            '-OutFile', outputFile,
        ], { windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 });
        const result = parseLastJsonLine(stdout);
        if (!result || result.ok !== true) {
            if (error && !result) {
                this.log.warn('[SMTC] Cover extraction failed.', { message: error.message, stderr: stderr.trim().slice(0, 300) });
            }
            try { fs.rmSync(outputFile, { force: true }); } catch { /* best effort */ }
            return null;
        }
        try {
            const stat = fs.statSync(outputFile);
            if (!stat.isFile() || stat.size === 0 || stat.size > MAX_COVER_BYTES) {
                fs.rmSync(outputFile, { force: true });
                return null;
            }
            const data = fs.readFileSync(outputFile).toString('base64');
            return {
                mimeType: typeof result.mimeType === 'string' ? result.mimeType : 'image/png',
                data,
                bytes: stat.size,
            };
        } catch (error) {
            this.log.warn('[SMTC] Could not read the extracted cover.', error);
            return null;
        } finally {
            try { fs.rmSync(outputFile, { force: true }); } catch { /* best effort */ }
        }
    }

    async control(action, sourceAppId = '') {
        if (!this.powerShell) return { ok: false, reason: 'unsupported-platform' };
        const script = path.join(this.scriptDir, 'ps', 'smtc-control.ps1');
        const args = [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy', 'Bypass',
            '-File', script,
            '-Action', action,
        ];
        if (sourceAppId) args.push('-SourceAppId', sourceAppId);
        const { error, stdout, stderr } = await execFileAsync(this.powerShell, args, {
            windowsHide: true,
            timeout: 8000,
            maxBuffer: 512 * 1024,
        });
        const result = parseLastJsonLine(stdout);
        if (!result) {
            return {
                ok: false,
                reason: 'no-result',
                message: error ? error.message : stderr.trim().slice(0, 300),
            };
        }
        return result;
    }
}

module.exports = { SmtcWatcher };

