'use strict';

// Lifecycle for the bundled, unmodified Metabox-Nexus-PlayerCap release.
// The exe is copied to a per-user temp directory before launch (the installed
// mod directory can be read-only or carry restricted ACLs), listens on
// loopback only, and is reused if another PlayerCap instance already runs.
// Only a process started by this runner is terminated when the mod stops.

const fs = require('fs');
const crypto = require('crypto');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, spawnSync, execFile } = require('child_process');

const PROCESS_NAME = 'Metabox-Nexus-PlayerCap.exe';
const PROCESS_ARCHIVE = `${PROCESS_NAME}.gz`;
const OFFICIAL_EXE_SHA256 = 'daa6bba7c8670e88bf84f84d797b0bb3c9e7cf831d4a0b1ddae86a28f147931e';
const DEFAULT_HOST = '127.0.0.1:8765';

const sha256Hex = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

/** Inflate the bundled official release and verify its pinned SHA-256. */
const decompressExecutable = (compressed, expectedSha256 = OFFICIAL_EXE_SHA256) => {
    let bytes;
    try {
        bytes = zlib.gunzipSync(compressed);
    } catch (error) {
        throw new Error(`bundled PlayerCap archive is not valid gzip: ${error?.message || error}`);
    }
    const actual = sha256Hex(bytes);
    if (actual !== String(expectedSha256).toLowerCase()) {
        throw new Error(`bundled PlayerCap checksum mismatch: ${actual}`);
    }
    return bytes;
};

const normalizeRunnerHost = (raw) => {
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

const splitHost = (target) => {
    const text = String(target || '').trim();
    if (!text) return null;
    if (text.startsWith('[')) {
        const end = text.indexOf(']');
        if (end <= 0) return null;
        const host = text.slice(1, end);
        const port = end + 1 < text.length && text[end + 1] === ':' ? Number(text.slice(end + 2)) : 8765;
        return Number.isInteger(port) && port > 0 && port < 65536 ? { host, port } : null;
    }
    const colon = text.lastIndexOf(':');
    const host = colon >= 0 ? text.slice(0, colon) : text;
    const port = colon >= 0 ? Number(text.slice(colon + 1)) : 8765;
    if (!host || !Number.isInteger(port) || port <= 0 || port >= 65536) return null;
    return { host, port };
};

const isLoopback = (host) => ['127.0.0.1', 'localhost', '::1'].includes(String(host || '').toLowerCase());

const isTcpReachable = (host, port, timeoutMs = 350) => new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host, port });
    const finish = (value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
});

const hasBundledProcess = () => new Promise((resolve) => {
    if (process.platform !== 'win32') {
        resolve(false);
        return;
    }
    execFile('tasklist', ['/FI', `IMAGENAME eq ${PROCESS_NAME}`, '/NH', '/FO', 'CSV'], {
        windowsHide: true,
        timeout: 1800,
        maxBuffer: 64 * 1024,
    }, (error, stdout) => {
        if (error) {
            resolve(false);
            return;
        }
        resolve(String(stdout || '').toLowerCase().includes(PROCESS_NAME.toLowerCase()));
    });
});

const fileExists = async (file) => {
    try {
        await fs.promises.access(file, fs.constants.F_OK);
        return true;
    } catch {
        return false;
    }
};

class PlayerCapRunner {
    constructor({ dir, log = null, env = process.env, host = '' } = {}) {
        this.dir = dir;
        this.log = log;
        const requested = host || env.FOLIA_PLAYERCAP_HOST || DEFAULT_HOST;
        this.host = normalizeRunnerHost(requested);
        this.env = env;
        this.stageRoot = path.join(os.tmpdir(), 'smtc-bridge', 'PlayerCap');
        this.child = null;
        this.startedByUs = false;
        this.state = 'not-started';
        this.lastError = '';
        this._ensured = null;
    }

    status() {
        return {
            state: this.state,
            lastError: this.lastError,
            startedByUs: this.startedByUs,
            pid: this.startedByUs ? (this.child?.pid || null) : null,
        };
    }

    _log(message) {
        try { this.log?.info?.(message); } catch { /* logging is best effort */ }
    }

    _warn(message) {
        try { this.log?.warn?.(message); } catch { /* logging is best effort */ }
    }

    _setState(state, error = '') {
        this.state = state;
        this.lastError = error;
    }

    ensureStarted() {
        if (!this._ensured) this._ensured = this._ensureStarted();
        return this._ensured;
    }

    async _ensureStarted() {
        try {
            if (process.platform !== 'win32') {
                this._setState('unsupported-platform');
                return this.status();
            }
            const autostart = String(this.env.FOLIA_PLAYERCAP_AUTOSTART ?? '').trim().toLowerCase();
            if (autostart === '0' || autostart === 'false' || autostart === 'off') {
                this._setState('autostart-disabled');
                return this.status();
            }
            if (!this.host) {
                this._setState('host-disabled');
                return this.status();
            }
            const split = splitHost(this.host);
            if (!split) {
                this._setState('bad-host', this.host);
                return this.status();
            }
            if (!isLoopback(split.host)) {
                this._setState('external-host', this.host);
                return this.status();
            }
            if (await isTcpReachable(split.host, split.port, 350)) {
                this._setState('existing-service');
                this._log(`[PlayerCap] using existing service at ${this.host}`);
                return this.status();
            }
            // Only the default port can belong to the already-running service
            // we might be waiting for. With an explicit non-default loopback
            // port, a PlayerCap on 8765 is unrelated and must not block launch.
            if (split.port === 8765 && await hasBundledProcess()) {
                this._setState('existing-process');
                this._log('[PlayerCap] an existing PlayerCap process is still starting; waiting for it');
                return this.status();
            }

            const bundled = path.join(this.dir, 'playerCap', PROCESS_NAME);
            const bundledArchive = `${bundled}.gz`;
            if (!(await fileExists(bundled)) && !(await fileExists(bundledArchive))) {
                this._setState('no-exe', bundled);
                this._warn('[PlayerCap] bundled executable not found');
                return this.status();
            }
            const executable = await this._prepareRuntime(bundled, bundledArchive);
            const child = spawn(executable, ['-addr', `${split.host}:${split.port}`], {
                cwd: path.dirname(executable),
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: this.env,
            });
            this.child = child;
            this.startedByUs = true;
            this._setState('started');
            this._attachOutput(child.stdout, false);
            this._attachOutput(child.stderr, true);
            child.once('error', (error) => {
                this.lastError = error?.message || String(error);
                this._warn(`[PlayerCap] process error: ${this.lastError}`);
            });
            child.once('exit', (code, signal) => {
                if (this.child === child) {
                    this.child = null;
                    this.startedByUs = false;
                    if (this.state === 'started') this._setState('exited');
                }
                this._log(`[PlayerCap] process exited (code ${code ?? 'null'}${signal ? `, ${signal}` : ''})`);
            });
            this._log(`[PlayerCap] started bundled v4.0.11 at ${this.host} (pid ${child.pid})`);
            return this.status();
        } catch (error) {
            this._setState('error', error?.message || String(error));
            this._warn(`[PlayerCap] bundled start failed: ${this.lastError}`);
            return this.status();
        }
    }

    _attachOutput(stream, stderr) {
        if (!stream) return;
        stream.setEncoding('utf8');
        let buffer = '';
        stream.on('data', (chunk) => {
            buffer += chunk;
            let newline = buffer.indexOf('\n');
            while (newline >= 0) {
                const line = buffer.slice(0, newline).replace(/\r$/, '').trim();
                buffer = buffer.slice(newline + 1);
                if (line) {
                    if (stderr) this._warn(`[PlayerCap:err] ${line}`);
                    else this._log(`[PlayerCap] ${line}`);
                }
                newline = buffer.indexOf('\n');
            }
            if (buffer.length > 16 * 1024) buffer = buffer.slice(-4096);
        });
    }

    async _prepareRuntime(bundled, bundledArchive) {
        const override = String(this.env.FOLIA_PLAYERCAP_EXE || '').trim();
        if (override && await fileExists(override)) {
            this._log(`[PlayerCap] using FOLIA_PLAYERCAP_EXE: ${override}`);
            return override;
        }
        const sourceDir = path.dirname(bundled);
        const stageDir = this.stageRoot;
        const stageExe = path.join(stageDir, PROCESS_NAME);
        const hasPlainExe = await fileExists(bundled);
        try {
            await fs.promises.mkdir(stageDir, { recursive: true });
            let needPlainExe = false;
            if (hasPlainExe) {
                const sourceStat = await fs.promises.stat(bundled);
                needPlainExe = true;
                try {
                    const stagedStat = await fs.promises.stat(stageExe);
                    needPlainExe = stagedStat.size !== sourceStat.size || stagedStat.mtimeMs < sourceStat.mtimeMs;
                } catch {
                    needPlainExe = true;
                }
            }
            const names = await fs.promises.readdir(sourceDir, { withFileTypes: true });
            for (const entry of names) {
                if (!entry.isFile()) continue;
                const source = path.join(sourceDir, entry.name);
                const destination = path.join(stageDir, entry.name);
                if (entry.name.toLowerCase() === 'config.yml' && await fileExists(destination)) continue;
                const lower = entry.name.toLowerCase();
                if (lower === PROCESS_NAME.toLowerCase() || lower === PROCESS_ARCHIVE.toLowerCase()) continue;
                await fs.promises.copyFile(source, destination);
            }
            if (hasPlainExe) {
                if (needPlainExe) await fs.promises.copyFile(bundled, stageExe);
            } else if (await fileExists(bundledArchive)) {
                // The marketplace limits unpacked mods to 16 MB, while the
                // official exe is 19 MB. Ship it gzip-compressed and inflate
                // only into the temp runtime after checking its pinned hash.
                const bytes = decompressExecutable(await fs.promises.readFile(bundledArchive), OFFICIAL_EXE_SHA256);
                const expectedHash = sha256Hex(bytes);
                let stagedMatches = false;
                try {
                    const stagedStat = await fs.promises.stat(stageExe);
                    if (stagedStat.size === bytes.length) {
                        stagedMatches = sha256Hex(await fs.promises.readFile(stageExe)) === expectedHash;
                    }
                } catch {
                    stagedMatches = false;
                }
                if (!stagedMatches) {
                    const temporary = `${stageExe}.tmp-${process.pid}`;
                    await fs.promises.writeFile(temporary, bytes);
                    await fs.promises.rename(temporary, stageExe);
                    this._log(`[PlayerCap] inflated verified runtime: ${stageExe}`);
                }
            }
            if (await fileExists(stageExe)) {
                this._log(`[PlayerCap] staged runtime: ${stageExe}`);
                return stageExe;
            }
        } catch (error) {
            this._warn(`[PlayerCap] runtime staging failed, using bundled path: ${error?.message || error}`);
            if (!hasPlainExe) throw error;
        }
        return bundled;
    }

    stop() {
        const child = this.child;
        const startedByUs = this.startedByUs;
        this.child = null;
        this.startedByUs = false;
        if (!child || !startedByUs || child.exitCode !== null) return;
        try {
            if (process.platform === 'win32') {
                spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                    windowsHide: true,
                    stdio: 'ignore',
                    timeout: 1800,
                });
            }
        } catch { /* fall through to child.kill */ }
        try { child.kill(); } catch { /* already gone */ }
    }
}

module.exports = {
    DEFAULT_HOST,
    OFFICIAL_EXE_SHA256,
    PROCESS_ARCHIVE,
    PROCESS_NAME,
    PlayerCapRunner,
    decompressExecutable,
    hasBundledProcess,
    isLoopback,
    isTcpReachable,
    normalizeRunnerHost,
    sha256Hex,
    splitHost,
};
