'use strict';

// lib/macos.cjs
// macOS media reader for the two players with a public scripting interface:
// Spotify and Music (Apple Music). Their AppleScript dictionaries expose the
// current track, player state and a live position. Other macOS players have no
// public now-playing API; without a MediaRemote helper this mod cannot see them.
//
// The running apps are found with `ps` first, so an AppleScript block is only
// built for a player that is actually open. Asking AppleScript about an app
// that is not installed can make it show a "Where is …?" dialog.

const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const path = require('path');

const POLL_MS = 750;
const RUNNING_CACHE_MS = 3000;
const CALL_TIMEOUT_MS = 5000;
const MAX_COVER_BYTES = 1.2 * 1024 * 1024;

const execFileAsync = (file, args, options) => new Promise((resolve) => {
    execFile(file, args, options, (error, stdout, stderr) => {
        resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
});

const spotifyBlock = `
    try
        tell application "Spotify"
            set stateText to (player state as text)
            set trackTitle to name of current track
            set trackArtist to artist of current track
            set trackAlbum to album of current track
            set trackDuration to duration of current track
            set trackPosition to player position
            set artUrl to ""
            try
                set artUrl to artwork url of current track
            end try
            set output to output & "spotify" & tab & stateText & tab & trackTitle & tab & trackArtist & tab & trackAlbum & tab & trackDuration & tab & trackPosition & tab & artUrl & linefeed
        end tell
    end try
`;

const musicBlock = `
    try
        tell application "Music"
            set stateText to (player state as text)
            set trackTitle to name of current track
            set trackArtist to artist of current track
            set trackAlbum to album of current track
            set trackDuration to duration of current track
            set trackPosition to player position
            set output to output & "music" & tab & stateText & tab & trackTitle & tab & trackArtist & tab & trackAlbum & tab & (trackDuration * 1000) & tab & trackPosition & tab & "" & linefeed
        end tell
    end try
`;

const clean = value => (typeof value === 'string' ? value.trim() : '');

const toNumber = (value, fallback = 0) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
};

class MacSource extends EventEmitter {
    constructor({ log }) {
        super();
        this.log = log;
        this.timer = null;
        this.polling = false;
        this.stopping = false;
        this.snapshot = null;
        this.players = new Map();
        this.coverCache = new Map();
        this.running = false;
        this.runningCache = { at: 0, apps: new Set() };
    }

    start() {
        if (process.platform !== 'darwin') {
            this.emit('error-message', { type: 'unsupported-platform', platform: process.platform });
            return;
        }
        if (this.timer || this.stopping) return;
        this.stopping = false;
        this.running = true;
        this.emit('started');
        this.schedule(0);
    }

    stop() {
        this.stopping = true;
        this.running = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.players.clear();
    }

    isRunning() {
        return this.running;
    }

    getSnapshot() {
        return this.snapshot;
    }

    schedule(ms) {
        if (this.stopping || this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.poll();
        }, ms);
        this.timer.unref?.();
    }

    async runningApps() {
        const now = Date.now();
        if (now - this.runningCache.at < RUNNING_CACHE_MS) {
            return this.runningCache.apps;
        }
        const apps = new Set();
        try {
            const { stdout, error } = await execFileAsync('/bin/ps', ['-axo', 'comm='], {
                timeout: 2000,
                maxBuffer: 2 * 1024 * 1024,
            });
            if (!error) {
                for (const line of stdout.split(/\r?\n/)) {
                    const name = path.basename(clean(line));
                    if (name === 'Spotify' || name === 'Music') apps.add(name);
                }
            }
        } catch { /* ps missing or failing: treat as no players */ }
        this.runningCache = { at: now, apps };
        return apps;
    }

    buildScript(apps) {
        const blocks = [];
        if (apps.has('Spotify')) blocks.push(spotifyBlock);
        if (apps.has('Music')) blocks.push(musicBlock);
        if (blocks.length === 0) return '';
        return `set output to ""${blocks.join('')}\nreturn output`;
    }

    async poll() {
        if (this.stopping) return;
        if (this.polling) {
            this.schedule(POLL_MS);
            return;
        }
        this.polling = true;
        try {
            const apps = await this.runningApps();
            const script = this.buildScript(apps);
            if (!script) {
                this.players.clear();
                this.snapshot = this.buildSnapshot(null, []);
                this.emit('snapshot', this.snapshot);
                this.schedule(POLL_MS);
                return;
            }
            const { stdout, stderr, error } = await execFileAsync('/usr/bin/osascript', ['-e', script], {
                timeout: CALL_TIMEOUT_MS,
                maxBuffer: 512 * 1024,
            });
            if (error) {
                // A denied Automation permission or a player that did not answer.
                const message = stderr.trim() || error.message;
                if (!this.snapshot || this.snapshot.hasSession) {
                    this.log.warn('[macOS] AppleScript query failed.', message.slice(0, 300));
                }
                this.emit('error-message', { type: 'applescript-failed', message: message.slice(0, 500) });
            }
            const players = this.parse(stdout);
            this.players = new Map(players.map(player => [player.source, player]));
            const chosen = this.choose(players);
            this.snapshot = this.buildSnapshot(chosen, players);
            this.emit('snapshot', this.snapshot);
            this.schedule(POLL_MS);
        } catch (error) {
            this.log.warn('[macOS] poll failed.', error);
            this.emit('error-message', { type: 'poll-failed', message: error?.message || String(error) });
            this.schedule(POLL_MS);
        } finally {
            this.polling = false;
        }
    }

    parse(stdout) {
        const players = [];
        for (const line of String(stdout || '').split(/\r?\n/)) {
            if (!line.trim()) continue;
            const fields = line.split('\t');
            if (fields.length < 8) continue;
            const [app, rawState, title, artist, album, duration, position, artUrl] = fields;
            if (!title || !title.trim()) continue;
            const state = rawState.toLowerCase();
            const status = state === 'playing' ? 'Playing' : state === 'paused' ? 'Paused' : 'Stopped';
            players.push({
                source: app,
                status,
                title: clean(title),
                artist: clean(artist),
                album: clean(album),
                durationMs: Math.max(0, toNumber(duration, 0)),
                positionMs: Math.max(0, toNumber(position, 0) * 1000),
                artUrl: clean(artUrl),
                rate: 1,
                hasThumbnail: Boolean(clean(artUrl)),
            });
        }
        return players;
    }

    choose(players) {
        if (players.length === 0) return null;
        const sticky = players.find(player => player.source === this.snapshot?.source);
        const playing = players.filter(player => player.status === 'Playing');
        if (playing.length > 0) {
            return playing.find(player => player.source === sticky?.source) || playing[0];
        }
        const paused = players.filter(player => player.status === 'Paused');
        if (paused.length > 0) {
            return paused.find(player => player.source === sticky?.source) || paused[0];
        }
        return sticky || players[0];
    }

    buildSnapshot(chosen, players) {
        const now = Date.now();
        const available = players.map(player => ({ source: player.source, status: player.status }));
        if (!chosen) {
            return {
                at: now,
                hasSession: false,
                source: '',
                status: 'Unknown',
                title: '',
                artist: '',
                album: '',
                trackNumber: 0,
                durationMs: 0,
                positionMs: 0,
                lastUpdatedMs: 0,
                rate: 1,
                hasThumbnail: false,
                hasTimeline: false,
                available,
            };
        }
        return {
            at: now,
            hasSession: true,
            source: chosen.source,
            status: chosen.status,
            title: chosen.title,
            artist: chosen.artist,
            album: chosen.album,
            trackNumber: 0,
            durationMs: chosen.durationMs,
            positionMs: chosen.positionMs,
            lastUpdatedMs: now,
            rate: 1,
            hasThumbnail: chosen.hasThumbnail,
            hasTimeline: chosen.durationMs > 0,
            available,
        };
    }

    async extractCover(source) {
        const player = this.players.get(source);
        const artUrl = player?.artUrl;
        if (!artUrl || !/^https?:\/\//i.test(artUrl)) return null;
        if (this.coverCache.has(artUrl)) return this.coverCache.get(artUrl);
        try {
            const response = await fetch(artUrl, { signal: AbortSignal.timeout(6000) });
            if (!response.ok) return null;
            const mimeType = response.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
            const bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.length === 0 || bytes.length > MAX_COVER_BYTES) return null;
            const cover = { mimeType, data: bytes.toString('base64'), bytes: bytes.length };
            if (this.coverCache.size > 12) this.coverCache.clear();
            this.coverCache.set(artUrl, cover);
            return cover;
        } catch (error) {
            this.log.warn('[macOS] cover read failed.', error);
            return null;
        }
    }

    async control(action, source = '') {
        const commands = { toggle: 'playpause', play: 'play', pause: 'pause', next: 'next track', previous: 'previous track' };
        const command = commands[action];
        if (!command) return { ok: false, reason: 'unknown-action' };
        const chosen = this.players.get(source)
            || this.choose(Array.from(this.players.values()));
        if (!chosen) return { ok: false, reason: 'no-player' };
        const appName = chosen.source === 'music' ? 'Music' : 'Spotify';
        const script = `tell application "${appName}" to ${command}`;
        const { error, stderr } = await execFileAsync('/usr/bin/osascript', ['-e', script], {
            timeout: CALL_TIMEOUT_MS,
            maxBuffer: 64 * 1024,
        });
        if (error) {
            return { ok: false, reason: 'applescript-failed', message: stderr.trim() || error.message };
        }
        return { ok: true, source: chosen.source, action };
    }
}

module.exports = { MacSource };
