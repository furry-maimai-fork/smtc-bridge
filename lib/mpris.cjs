'use strict';

// lib/mpris.cjs
// Linux media-session reader: MPRIS 2 over the session D-Bus. It polls every
// player that exports org.mpris.MediaPlayer2, prefers a playing one, and turns
// its metadata and Position into the same snapshot shape the Windows SMTC
// reader produces. The D-Bus wire/client under lib/dbus is vendored from Folia
// (AGPL-3.0) so the mod needs no native dependency.

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { connectBus } = require('./dbus/dbusConnection.cjs');
const { sessionBusAddress } = require('./dbus/dbusWire.cjs');

const PLAYER_PREFIX = 'org.mpris.MediaPlayer2.';
const PLAYER_PATH = '/org/mpris/MediaPlayer2';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
const PLAYER_INTERFACE = 'org.mpris.MediaPlayer2.Player';
const BUS_NAME = 'org.freedesktop.DBus';
const BUS_PATH = '/org/freedesktop/DBus';
const POLL_MS = 500;
const RECONNECT_MS = 2500;
const CALL_TIMEOUT_MS = 2500;
const MAX_COVER_BYTES = 1.2 * 1024 * 1024;

const variantValue = (map, key) => {
    const entry = map.get(key);
    return entry && typeof entry === 'object' && 'value' in entry ? entry.value : undefined;
};

const toNumber = (value, fallback = 0) => {
    if (typeof value === 'bigint') {
        const numeric = Number(value);
        return Number.isFinite(numeric) ? numeric : fallback;
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
};

const textOf = value => (typeof value === 'string' ? value.trim() : '');

const isSelfPlayer = (name) => /(?:^|\.)(folia|foliamajor)(?:$|\.)/i.test(name);

class MprisSource extends EventEmitter {
    constructor({ log }) {
        super();
        this.log = log;
        this.connection = null;
        this.connecting = null;
        this.stopping = false;
        this.timer = null;
        this.polling = false;
        this.snapshot = null;
        this.players = new Map();
        this.coverCache = new Map();
        this.selfCache = new Map();
        this.lastPollAt = 0;
    }

    start() {
        if (process.platform !== 'linux') {
            this.emit('error-message', { type: 'unsupported-platform', platform: process.platform });
            return;
        }
        if (this.timer || this.stopping) return;
        this.stopping = false;
        this.schedule(0);
    }

    stop() {
        this.stopping = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        const connection = this.connection;
        this.connection = null;
        this.connecting = null;
        this.players.clear();
        try { connection?.close(); } catch { /* already gone */ }
    }

    isRunning() {
        return Boolean(this.connection);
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

    async connect() {
        if (this.connection) return true;
        if (this.connecting) return this.connecting;
        this.connecting = (async () => {
            try {
                const address = sessionBusAddress(process.env);
                const connection = await connectBus({
                    address,
                    uid: typeof process.getuid === 'function' ? process.getuid() : 0,
                    timeoutMs: 4000,
                });
                if (this.stopping) {
                    connection.close();
                    return false;
                }
                this.connection = connection;
                connection.onClose(() => {
                    if (this.connection === connection) {
                        this.connection = null;
                        this.log.warn('[MPRIS] D-Bus connection closed; reconnecting.');
                        this.emit('down', { reason: 'bus-closed' });
                    }
                });
                this.log.info('[MPRIS] connected to the session bus.');
                this.emit('started');
                return true;
            } catch (error) {
                this.log.warn('[MPRIS] could not connect to the session bus.', error);
                this.emit('error-message', { type: 'bus-connect-failed', message: error?.message || String(error) });
                return false;
            } finally {
                this.connecting = null;
            }
        })();
        return this.connecting;
    }

    async poll() {
        if (this.stopping) return;
        if (this.polling) {
            this.schedule(POLL_MS);
            return;
        }
        this.polling = true;
        try {
            if (!await this.connect()) {
                this.schedule(RECONNECT_MS);
                return;
            }
            const namesResult = await this.connection.call({
                destination: BUS_NAME,
                path: BUS_PATH,
                interface: BUS_NAME,
                member: 'ListNames',
                timeoutMs: CALL_TIMEOUT_MS,
            });
            const names = Array.isArray(namesResult?.body?.[0]) ? namesResult.body[0] : [];
            const candidates = names.filter(name => typeof name === 'string'
                && name.startsWith(PLAYER_PREFIX)
                && !isSelfPlayer(name));

            const playerNames = [];
            for (const name of candidates) {
                if (!await this.isSelf(name)) playerNames.push(name);
            }

            const players = [];
            for (const name of playerNames) {
                try {
                    const player = await this.readPlayer(name);
                    if (player) players.push(player);
                } catch (error) {
                    this.log.info(`[MPRIS] ${name} did not answer GetAll.`, error?.message || String(error));
                }
            }
            this.players = new Map(players.map(player => [player.source, player]));
            const chosen = this.choose(players);
            this.snapshot = this.buildSnapshot(chosen, players);
            this.lastPollAt = Date.now();
            this.emit('snapshot', this.snapshot);
            this.schedule(POLL_MS);
        } catch (error) {
            this.log.warn('[MPRIS] poll failed.', error);
            this.emit('error-message', { type: 'poll-failed', message: error?.message || String(error) });
            try { this.connection?.close(); } catch { /* already gone */ }
            this.connection = null;
            this.emit('down', { reason: 'poll-failed' });
            this.schedule(RECONNECT_MS);
        } finally {
            this.polling = false;
        }
    }

    async isSelf(name) {
        const cached = this.selfCache.get(name);
        if (cached && Date.now() - cached.at < 10000) return cached.self;
        let self = false;
        try {
            const pidResult = await this.connection.call({
                destination: BUS_NAME,
                path: BUS_PATH,
                interface: BUS_NAME,
                member: 'GetConnectionUnixProcessID',
                signature: 's',
                body: [name],
                timeoutMs: CALL_TIMEOUT_MS,
            });
            if (Number(pidResult?.body?.[0]) === process.pid) self = true;
        } catch { /* the owner may have gone away */ }
        if (!self) {
            try {
                const identityResult = await this.connection.call({
                    destination: name,
                    path: PLAYER_PATH,
                    interface: PROPERTIES,
                    member: 'Get',
                    signature: 'ss',
                    body: ['org.mpris.MediaPlayer2', 'Identity'],
                    timeoutMs: CALL_TIMEOUT_MS,
                });
                const identity = identityResult?.body?.[0];
                const text = identity && typeof identity === 'object' && 'value' in identity
                    ? String(identity.value)
                    : String(identity ?? '');
                if (/folia/i.test(text)) self = true;
            } catch { /* Identity is optional */ }
        }
        this.selfCache.set(name, { at: Date.now(), self });
        return self;
    }

    async readPlayer(name) {
        const result = await this.connection.call({
            destination: name,
            path: PLAYER_PATH,
            interface: PROPERTIES,
            member: 'GetAll',
            signature: 's',
            body: [PLAYER_INTERFACE],
            timeoutMs: CALL_TIMEOUT_MS,
        });
        const pairs = Array.isArray(result?.body?.[0]) ? result.body[0] : [];
        const properties = new Map(pairs.map(([key, value]) => [key, value]));

        const status = textOf(variantValue(properties, 'PlaybackStatus')) || 'Stopped';
        const rate = toNumber(variantValue(properties, 'Rate'), 1) || 1;
        const metadataVariant = properties.get('Metadata');
        const metadataPairs = Array.isArray(metadataVariant?.value) ? metadataVariant.value : [];
        const metadata = new Map(metadataPairs.map(([key, value]) => [key, value?.value]));
        const title = textOf(metadata.get('xesam:title'));
        const artistValue = metadata.get('xesam:artist');
        const artist = Array.isArray(artistValue) ? artistValue.map(textOf).filter(Boolean).join(' / ') : textOf(artistValue);
        const album = textOf(metadata.get('xesam:album'));
        const durationMs = Math.max(0, toNumber(metadata.get('mpris:length'), 0) / 1000);
        const artUrl = textOf(metadata.get('mpris:artUrl'));

        let positionMs = 0;
        let hasPosition = false;
        const positionValue = variantValue(properties, 'Position');
        if (positionValue !== undefined) {
            positionMs = Math.max(0, toNumber(positionValue, 0) / 1000);
            hasPosition = true;
        } else {
            try {
                const positionResult = await this.connection.call({
                    destination: name,
                    path: PLAYER_PATH,
                    interface: PROPERTIES,
                    member: 'Get',
                    signature: 'ss',
                    body: [PLAYER_INTERFACE, 'Position'],
                    timeoutMs: CALL_TIMEOUT_MS,
                });
                const value = positionResult?.body?.[0];
                if (value && typeof value === 'object' && 'value' in value) {
                    positionMs = Math.max(0, toNumber(value.value, 0) / 1000);
                    hasPosition = true;
                }
            } catch { /* Position is optional for some players */ }
        }

        if (!title) return null;
        return {
            source: name,
            status,
            title,
            artist,
            album,
            durationMs,
            positionMs,
            hasPosition,
            artUrl,
            rate,
            hasThumbnail: Boolean(artUrl),
        };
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
        const livePosition = chosen.hasPosition && chosen.status === 'Playing';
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
            // MPRIS Position is read live; timestamp it at the read. A player that
            // only exposes it on state changes still gets a sane extrapolation.
            lastUpdatedMs: chosen.hasPosition ? now : 0,
            rate: chosen.rate,
            hasThumbnail: chosen.hasThumbnail,
            hasTimeline: chosen.durationMs > 0,
            available,
            isLivePosition: livePosition,
        };
    }

    async extractCover(source) {
        const player = this.players.get(source);
        const artUrl = player?.artUrl;
        if (!artUrl) return null;
        if (this.coverCache.has(artUrl)) return this.coverCache.get(artUrl);
        try {
            let mimeType = 'image/jpeg';
            let bytes = null;
            if (artUrl.startsWith('file://')) {
                const filePath = decodeURIComponent(artUrl.slice('file://'.length));
                const extension = path.extname(filePath).toLowerCase();
                if (extension === '.png') mimeType = 'image/png';
                else if (extension === '.webp') mimeType = 'image/webp';
                else if (extension === '.gif') mimeType = 'image/gif';
                bytes = await fs.promises.readFile(filePath);
            } else if (artUrl.startsWith('data:')) {
                const match = /^data:([^;,]+);base64,(.*)$/s.exec(artUrl);
                if (!match) return null;
                mimeType = match[1];
                bytes = Buffer.from(match[2], 'base64');
            } else if (/^https?:\/\//i.test(artUrl)) {
                const response = await fetch(artUrl, { signal: AbortSignal.timeout(6000) });
                if (!response.ok) return null;
                mimeType = response.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
                bytes = Buffer.from(await response.arrayBuffer());
            } else {
                return null;
            }
            if (!bytes || bytes.length === 0 || bytes.length > MAX_COVER_BYTES) return null;
            const cover = { mimeType, data: bytes.toString('base64'), bytes: bytes.length };
            if (this.coverCache.size > 12) this.coverCache.clear();
            this.coverCache.set(artUrl, cover);
            return cover;
        } catch (error) {
            this.log.warn('[MPRIS] cover read failed.', error);
            return null;
        }
    }

    async control(action, source = '') {
        if (!this.connection) return { ok: false, reason: 'not-connected' };
        const methods = { toggle: 'PlayPause', play: 'Play', pause: 'Pause', next: 'Next', previous: 'Previous' };
        const member = methods[action];
        if (!member) return { ok: false, reason: 'unknown-action' };
        const chosen = this.players.get(source)
            || this.choose(Array.from(this.players.values()));
        if (!chosen) return { ok: false, reason: 'no-player' };
        try {
            await this.connection.call({
                destination: chosen.source,
                path: PLAYER_PATH,
                interface: PLAYER_INTERFACE,
                member,
                timeoutMs: CALL_TIMEOUT_MS,
            });
            return { ok: true, source: chosen.source, action };
        } catch (error) {
            return { ok: false, reason: 'call-failed', message: error?.message || String(error) };
        }
    }
}

module.exports = { MprisSource };

