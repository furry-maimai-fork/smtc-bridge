'use strict';

// lib/stage.cjs
// Client of Folia's local Stage API: finds the connection file the app writes
// while Stage mode runs on the Stage API source, and pushes lyrics sessions
// and clock corrections with its bearer token.

const fs = require('fs');
const os = require('os');
const path = require('path');

const CONNECTION_FILE_NAME = path.join('stage', 'connection.json');
const REQUEST_TIMEOUT_MS = 6000;

const readJson = (filePath) => {
    try {
        const text = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
};

class StageClient {
    constructor({ log }) {
        this.log = log;
        this.connection = null;
        this.connectionFile = null;
        this.lastReadAt = 0;
    }

    connectionCandidates() {
        const explicit = process.env.FOLIA_STAGE_CONNECTION_FILE;
        const candidates = [];
        if (explicit) candidates.push(explicit);
        const appData = process.env.APPDATA;
        if (appData) {
            candidates.push(path.join(appData, 'Folia', CONNECTION_FILE_NAME));
            candidates.push(path.join(appData, 'folia', CONNECTION_FILE_NAME));
        }
        // Linux：Folia 也可能把连接文件放在 XDG 运行时目录或 ~/.config 下。
        const runtimeDir = process.env.XDG_RUNTIME_DIR;
        if (runtimeDir) candidates.push(path.join(runtimeDir, 'folia', 'stage.json'));
        const home = os.homedir();
        if (home) {
            candidates.push(path.join(home, '.config', 'Folia', CONNECTION_FILE_NAME));
            candidates.push(path.join(home, '.config', 'folia', CONNECTION_FILE_NAME));
            // macOS
            candidates.push(path.join(home, 'Library', 'Application Support', 'Folia', CONNECTION_FILE_NAME));
        }
        return [...new Set(candidates)];
    }

    connectionSignature() {
        return this.connection
            ? `${this.connectionFile}|${this.connection.baseUrl}|${this.connection.token}`
            : '';
    }

    /** Reads the connection file; returns true when the connection changed. */
    refreshConnection() {
        const before = this.connectionSignature();
        let found = null;
        for (const candidate of this.connectionCandidates()) {
            const parsed = readJson(candidate);
            if (!parsed || typeof parsed !== 'object') continue;
            const port = Number(parsed.port);
            const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
            const baseUrl = typeof parsed.baseUrl === 'string' && parsed.baseUrl
                ? parsed.baseUrl.replace(/\/+$/, '')
                : (Number.isInteger(port) && port > 0 ? `http://127.0.0.1:${port}` : '');
            if (!baseUrl || !token) continue;
            found = { baseUrl, token, port, pid: Number(parsed.pid) || 0, filePath: candidate };
            break;
        }
        this.connection = found;
        this.connectionFile = found?.filePath ?? null;
        this.lastReadAt = Date.now();
        const after = this.connectionSignature();
        if (before !== after) {
            if (found) {
                this.log.info(`[Stage] Connection file: ${found.filePath} (${found.baseUrl}).`);
            } else {
                this.log.info('[Stage] No Stage API connection file; waiting for Stage mode.');
            }
            return true;
        }
        return false;
    }

    getConnection() {
        if (!this.connection && Date.now() - this.lastReadAt > 1500) {
            this.refreshConnection();
        }
        return this.connection;
    }

    async request(method, route, body, { allowAuthRetry = true } = {}) {
        const connection = this.getConnection();
        if (!connection) {
            return { ok: false, status: 0, error: 'no-connection' };
        }
        const url = `${connection.baseUrl}${route}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        let response;
        try {
            response = await fetch(url, {
                method,
                headers: {
                    Authorization: `Bearer ${connection.token}`,
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                signal: controller.signal,
            });
        } catch (error) {
            clearTimeout(timer);
            return { ok: false, status: 0, error: error?.name === 'AbortError' ? 'timeout' : (error?.message || 'network') };
        }
        clearTimeout(timer);

        let payload = null;
        let text = '';
        try {
            text = await response.text();
            payload = text ? JSON.parse(text) : null;
        } catch {
            payload = null;
        }

        if (response.status === 401 && allowAuthRetry) {
            const changed = this.refreshConnection();
            if (changed) {
                return this.request(method, route, body, { allowAuthRetry: false });
            }
        }
        return {
            ok: response.ok,
            status: response.status,
            payload,
            text: response.ok ? undefined : text.slice(0, 500),
        };
    }

    async status() {
        return this.request('GET', '/stage/status');
    }

    async pushLyrics(payload) {
        return this.request('POST', '/stage/lyrics', payload);
    }

    async pushClock(payload) {
        return this.request('POST', '/stage/lyrics/clock', payload);
    }
}

module.exports = { StageClient };
