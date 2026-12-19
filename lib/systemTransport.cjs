'use strict';

// Generic control-only fallback. This is deliberately not part of the read
// path: tracks, lyrics and clocks still come exclusively from PlayerCap's hook.
// Players without a write-capable hook are controlled through the Windows
// global media session (SMTC) by a one-shot PowerShell helper. The selected
// session is matched to the PlayerCap player id.

const { execFile } = require('child_process');
const path = require('path');

const SCRIPT_PATH = path.join(__dirname, 'systemControl.ps1');
const SHELL = 'powershell.exe';
const TIMEOUT_MS = 9000;

const parseResult = (stdout) => {
    const text = String(stdout || '').trim();
    if (!text) return null;
    const line = text.split(/\r?\n/).filter(Boolean).at(-1) || '';
    try { return JSON.parse(line); } catch { return null; }
};

class SystemTransport {
    constructor({ log = null, execFileImpl = execFile, platform = process.platform, scriptPath = SCRIPT_PATH } = {}) {
        this.log = log;
        this.execFileImpl = execFileImpl;
        this.platform = platform;
        this.scriptPath = scriptPath;
    }

    tryControl(player, action, request = {}) {
        if (this.platform !== 'win32') {
            return Promise.resolve({ ok: false, reason: 'unsupported-platform', detail: 'unsupported-platform' });
        }
        const args = [
            '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-File', this.scriptPath,
            '-Action', action,
            '-Player', String(player || ''),
        ];
        if (action === 'seek') args.push('-PositionMs', String(Math.max(0, Math.round(Number(request.positionMs) || 0))));
        return new Promise((resolve) => {
            try {
                this.execFileImpl(SHELL, args, {
                    windowsHide: true,
                    timeout: TIMEOUT_MS,
                    maxBuffer: 128 * 1024,
                    encoding: 'utf8',
                }, (error, stdout) => {
                    const parsed = parseResult(stdout);
                    if (parsed?.ok === true) {
                        this.log?.info?.(`[SystemControl] ${action} -> ${parsed.source || 'ok'}`);
                        resolve({ ok: true, detail: parsed.source || 'system-media', source: parsed.source || '' });
                        return;
                    }
                    const reason = parsed?.reason || (error?.killed ? 'control-timeout' : 'control-failed');
                    const detail = parsed?.message || error?.message || reason;
                    this.log?.info?.(`[SystemControl] ${action} failed: ${detail}`);
                    resolve({ ok: false, reason, detail });
                });
            } catch (error) {
                resolve({ ok: false, reason: 'control-failed', detail: error?.message || String(error) });
            }
        });
    }
}

module.exports = { SHELL, SCRIPT_PATH, SystemTransport, parseResult };
