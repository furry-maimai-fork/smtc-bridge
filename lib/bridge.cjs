'use strict';

// lib/bridge.cjs
// Ties a system media reader (SMTC / MPRIS / AppleScript) to Folia's Stage API: one Stage lyrics session
// per track (title, artist, album, duration, position, paused, cover) and clock
// corrections while it plays.

const { createMediaSource } = require('./mediaSource.cjs');
const { StageClient } = require('./stage.cjs');
const { createSpectrumSource } = require('./spectrum.cjs');
const { QishuiLyrics } = require('./qishui.cjs');

/** 模组的 cache 目录（api.storage.paths.cache）；拿不到就返回 null，调用方自己退回系统临时目录。 */
const modCacheDir = (api) => {
    try {
        return api?.storage?.paths?.cache ?? null;
    } catch {
        return null;
    }
};

const WATCHDOG_INTERVAL_MS = 4000;
const WATCHDOG_STALE_MS = 9000;
const CLOCK_TICK_MS = 1000;
const CLOCK_PUSH_INTERVAL_MS = 4000;
const CLOCK_PUSH_MIN_MOVE_MS = 800;
const STAGE_POLL_MS = 2500;
const STAGE_STATUS_REFRESH_MS = 10000;
const PUBLISH_DEBOUNCE_MS = 180;

const cleanText = value => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');

const normalizeKeyPart = value => cleanText(value).toLowerCase();

// Qishui (com.luna.music / Qishui.exe) sometimes puts the current lyric line in
// TITLE and "song - artist" in ARTIST after a track change. Mirror Folia-Lite:
// split ARTIST only for Qishui sources, so the rest of the pipeline sees the
// real song and singer.
const QISHUI_SOURCE_RE = /(?:qishui|luna|soda|汽水)/i;
const QISHUI_ARTIST_SEPARATOR = /\s+(?:-|–|—)\s+/;

const normalizeQishuiSnapshot = (snapshot) => {
    if (!snapshot || !QISHUI_SOURCE_RE.test(snapshot.source || '')) return snapshot;
    const artist = cleanText(snapshot.artist);
    if (!QISHUI_ARTIST_SEPARATOR.test(artist)) return snapshot;
    const parts = artist.split(QISHUI_ARTIST_SEPARATOR).map(cleanText).filter(Boolean);
    if (parts.length < 2) return snapshot;
    return {
        ...snapshot,
        title: parts[0],
        artist: parts.slice(1).join(' / '),
        album: '',
    };
};

const trackKeyOf = (snapshot) => {
    const title = normalizeKeyPart(snapshot.title);
    const artist = normalizeKeyPart(snapshot.artist);
    const durationBucket = snapshot.durationMs > 0 ? Math.round(snapshot.durationMs / 2000) : 'x';
    return `${snapshot.source}|${title}|${artist}|${durationBucket}`;
};

class Bridge {
    constructor({ api, dir }) {
        this.api = api;
        this.dir = dir;
        this.log = api.log;
        this.media = createMediaSource({ dir, log: api.log, cacheDir: modCacheDir(api) });
        this.stage = new StageClient({ log: api.log });
        this.spectrum = createSpectrumSource({ log: api.log });
        this.qishui = new QishuiLyrics({ api, log: api.log });

        this.enabled = true;
        this.snapshot = null;
        this.lastSnapshotAt = 0;
        this.track = null;
        this.anchor = null;
        this.lastPublishedKey = null;
        this.stageSessionUpdatedAt = 0;
        this.lastClockPushAt = 0;
        this.lastClockPushPosition = 0;
        this.lastStatusAt = 0;
        this.lastStatusSignature = '';
        this.stageAvailable = false;
        this.stageBaseUrl = null;
        this.stageFile = null;
        this.stageError = null;
        this.stageOkAt = 0;
        this.lastStageStatusAt = 0;
        this.publishGeneration = 0;
        this.publishTimer = null;
        this.timers = [];
        this.coverCache = new Map();
        this.coverJobs = new Map();
        this.coverRepushing = null;
        this.lastPush = null;
        this.started = false;
        this.clockQuality = 'unsynced';
        this.watcherRunning = false;

        this.media.on('snapshot', snapshot => this.handleSnapshot(snapshot));
        this.media.on('started', () => {
            this.watcherRunning = true;
            this.broadcastStatus(true);
        });
        this.media.on('down', () => {
            this.watcherRunning = false;
            this.broadcastStatus(true);
        });
        this.media.on('stderr', text => this.log.info('[Media] watcher stderr', text));
        this.media.on('error-message', message => this.log.warn('[Media] watcher reported a problem', message));
    }

    start() {
        if (this.started) return;
        this.started = true;
        this.log.info(`[Bridge] starting on ${process.platform} (system media -> Folia Stage API)`);
        this.media.start();
        this.timers.push(setInterval(() => this.tickClock(), CLOCK_TICK_MS));
        this.timers.push(setInterval(() => this.tickStage(), STAGE_POLL_MS));
        this.timers.push(setInterval(() => this.tickWatchdog(), WATCHDOG_INTERVAL_MS));
        for (const timer of this.timers) timer.unref?.();
        void this.refreshStage(true);
    }

    stop() {
        if (!this.started) return;
        this.started = false;
        for (const timer of this.timers) clearInterval(timer);
        this.timers = [];
        if (this.publishTimer) {
            clearTimeout(this.publishTimer);
            this.publishTimer = null;
        }
        this.media.stop();
        this.spectrum.dispose();
        this.log.info('[Bridge] stopped');
    }

    setEnabled(enabled) {
        const next = Boolean(enabled);
        if (next === this.enabled) return this.status();
        this.enabled = next;
        this.log.info(`[Bridge] ${next ? 'enabled' : 'disabled'}`);
        if (next) {
            this.lastPublishedKey = null;
            this.stageSessionUpdatedAt = 0;
            void this.refreshStage(true);
            this.schedulePublish();
        }
        this.broadcastStatus(true);
        return this.status();
    }

    setSpectrumOptions(patch = {}) {
        const options = this.spectrum.setOptions(patch);
        if (options.enabled) this.spectrum.start();
        this.broadcastStatus(true);
        return { ok: true, spectrum: options };
    }

    handleSnapshot(snapshot) {
        const now = Date.now();
        snapshot = normalizeQishuiSnapshot(snapshot);
        const previous = this.snapshot;
        this.snapshot = snapshot;
        this.lastSnapshotAt = now;

        if (!snapshot.hasSession || !snapshot.title || /^(?:folia(?:\.exe)?|top\.izuna\.foliamajor)$/i.test(snapshot.source)) {
            if (previous?.hasSession && this.stageSessionUpdatedAt > 0) {
                // The player closed or stopped reporting: hold the Stage clock where it was.
                void this.pushClock({ force: true, pausedOverride: true, positionOverride: this.estimate(now) });
            }
            this.clockQuality = 'paused';
            this.broadcastStatus();
            return;
        }

        const key = trackKeyOf(snapshot);
        if (!this.track || this.track.key !== key) {
            const previousTrack = this.track;
            this.track = {
                key,
                source: snapshot.source,
                title: snapshot.title,
                artist: snapshot.artist,
                album: snapshot.album,
                durationMs: snapshot.durationMs,
                status: snapshot.status,
                changedAt: now,
            };
            this.anchor = this.buildAnchor(snapshot, now);
            this.lastPublishedKey = null;
            this.stageSessionUpdatedAt = 0;
            this.lastClockPushAt = 0;
            this.clockQuality = this.computeQuality(snapshot, now);
            this.log.info('[Bridge] track changed', {
                from: previousTrack ? `${previousTrack.title} / ${previousTrack.artist}` : null,
                to: `${this.track.title} / ${this.track.artist}`,
                source: this.track.source,
                status: this.track.status,
                durationMs: this.track.durationMs,
            });
            this.broadcastTrack();
            this.schedulePublish();
            this.maybeLoadCover();
            this.broadcastStatus(true);
            return;
        }

        const statusChanged = this.track.status !== snapshot.status;
        const timelineValid = snapshot.hasTimeline && snapshot.lastUpdatedMs > 0;
        const candidate = timelineValid ? this.candidatePosition(snapshot, now) : 0;
        const estimate = this.estimate(now);
        const jumped = timelineValid && Math.abs(candidate - estimate) > 2000;
        const rateChanged = this.anchor && Math.abs((snapshot.rate || 1) - this.anchor.rate) > 0.01;
        this.track.status = snapshot.status;
        this.track.title = snapshot.title;
        this.track.artist = snapshot.artist;
        this.track.album = snapshot.album;
        this.track.durationMs = snapshot.durationMs || this.track.durationMs;

        if (statusChanged) {
            // Pausing or resuming: keep the estimated position, switch the clock's state.
            this.anchor = {
                positionMs: estimate,
                lastUpdatedMs: 0,
                rate: snapshot.rate > 0 ? snapshot.rate : 1,
                status: snapshot.status,
                wallAt: now,
            };
            this.clockQuality = this.computeQuality(snapshot, now);
            void this.pushClock({ force: true });
            this.broadcastStatus(true);
            return;
        }

        if (timelineValid && (jumped || rateChanged)) {
            // A seek or a correction from the player: re-anchor and tell the Stage.
            this.anchor = this.buildAnchor(snapshot, now);
            this.clockQuality = this.computeQuality(snapshot, now);
            void this.pushClock({ force: true });
            this.broadcastStatus();
            return;
        }

        if (timelineValid) {
            const anchorChanged = !this.anchor
                || snapshot.positionMs !== this.anchor.positionMs
                || snapshot.lastUpdatedMs !== this.anchor.lastUpdatedMs;
            if (anchorChanged) {
                this.anchor = this.buildAnchor(snapshot, now);
                this.clockQuality = this.computeQuality(snapshot, now);
            }
        } else if (rateChanged && this.anchor) {
            // No timeline at all: keep extrapolating from the last estimate at the new rate.
            this.anchor = {
                positionMs: estimate,
                lastUpdatedMs: 0,
                rate: snapshot.rate > 0 ? snapshot.rate : 1,
                status: snapshot.status,
                wallAt: now,
            };
            this.clockQuality = this.computeQuality(snapshot, now);
        }
        this.broadcastStatus();
    }

    buildAnchor(snapshot, now) {
        const positionMs = Math.max(0, snapshot.positionMs);
        return {
            positionMs,
            lastUpdatedMs: snapshot.lastUpdatedMs > 0 ? snapshot.lastUpdatedMs : 0,
            rate: snapshot.rate > 0 ? snapshot.rate : 1,
            status: snapshot.status,
            wallAt: now,
        };
    }

    candidatePosition(snapshot, now) {
        if (snapshot.status !== 'Playing') return Math.max(0, snapshot.positionMs);
        const position = Math.max(0, snapshot.positionMs);
        const reference = snapshot.lastUpdatedMs > 0 ? snapshot.lastUpdatedMs : now;
        const elapsed = Math.max(0, now - reference) * (snapshot.rate > 0 ? snapshot.rate : 1);
        return this.clampPosition(position + elapsed, snapshot.durationMs);
    }

    estimate(now) {
        const anchor = this.anchor;
        if (!anchor) return 0;
        const playing = anchor.status === 'Playing';
        const reference = anchor.lastUpdatedMs > 0 ? anchor.lastUpdatedMs : anchor.wallAt;
        const elapsed = playing ? Math.max(0, now - reference) * anchor.rate : 0;
        return this.clampPosition(anchor.positionMs + elapsed, this.track?.durationMs || 0);
    }

    clampPosition(value, durationMs) {
        const safe = Math.max(0, Number(value) || 0);
        if (durationMs > 0) return Math.min(safe, durationMs);
        return safe;
    }

    computeQuality(snapshot, now) {
        if (snapshot.status !== 'Playing') {
            return snapshot.hasTimeline || snapshot.lastUpdatedMs > 0 ? 'paused' : 'unsynced';
        }
        if (!snapshot.hasTimeline || snapshot.lastUpdatedMs <= 0) return 'unsynced';
        return now - snapshot.lastUpdatedMs <= 6000 ? 'precise' : 'extrapolated';
    }

    schedulePublish() {
        if (!this.enabled || !this.track) return;
        if (this.publishTimer) clearTimeout(this.publishTimer);
        this.publishTimer = setTimeout(() => {
            this.publishTimer = null;
            void this.publishTrack();
        }, PUBLISH_DEBOUNCE_MS);
        this.publishTimer.unref?.();
    }

    maybeLoadCover() {
        const track = this.track;
        if (!track || !this.snapshot?.hasThumbnail) return null;
        if (this.coverCache.has(track.key)) return null;
        if (this.coverJobs.has(track.key)) return this.coverJobs.get(track.key);
        const job = this.media.extractCover(track.source).then(cover => {
            if (!cover) return null;
            if (this.coverCache.size > 12) {
                this.coverCache.clear();
            }
            this.coverCache.set(track.key, cover);
            this.log.info('[Bridge] cover cached', { key: track.key, bytes: cover.bytes, mimeType: cover.mimeType });
            this.maybeRepushWithCover(track.key);
            return cover;
        }).finally(() => {
            this.coverJobs.delete(track.key);
        });
        this.coverJobs.set(track.key, job);
        return job;
    }

    maybeRepushWithCover(trackKey) {
        if (!this.stageAvailable || this.track?.key !== trackKey) return;
        if (!this.coverCache.has(trackKey)) return;
        if (this.lastPush?.key !== trackKey || this.lastPush.coverBytes > 0) return;
        if (this.coverRepushing === trackKey) return;
        this.coverRepushing = trackKey;
        setTimeout(() => {
            if (this.coverRepushing === trackKey) this.coverRepushing = null;
            if (this.track?.key !== trackKey) return;
            if (this.lastPush?.key !== trackKey || this.lastPush.coverBytes > 0) return;
            // The session went out before the thumbnail was read; push it once more with the cover.
            this.publishTrack({ force: true }).catch(error => {
                this.log.warn('[Bridge] cover re-push failed', error);
            });
        }, 80).unref?.();
    }

    async publishTrack({ force = false } = {}) {
        if (!this.enabled || !this.track) return;
        if (!this.stageAvailable) return;
        if (!force && this.lastPublishedKey === this.track.key && this.stageSessionUpdatedAt > 0) return;
        const generation = ++this.publishGeneration;
        const track = { ...this.track };
        const cover = this.coverCache.get(track.key) || null;
        this.maybeLoadCover();
        if (generation !== this.publishGeneration) return;
        if (!this.track || this.track.key !== track.key) return;
        if (!this.stageAvailable) return;

        const now = Date.now();
        const positionMs = Math.round(this.estimate(now));
        const payload = {
            title: track.title || 'Now Playing',
            ...(track.artist ? { artist: track.artist } : {}),
            ...(track.album ? { album: track.album } : {}),
            ...(track.durationMs > 0 ? { durationMs: Math.round(track.durationMs) } : {}),
            positionMs,
            paused: track.status !== 'Playing',
            ...(cover ? { cover: { mimeType: cover.mimeType, data: cover.data } } : {}),
        };

        const result = await this.stage.pushLyrics(payload);
        if (generation !== this.publishGeneration) return;
        if (!result.ok) {
            this.stageError = result.error || result.text || `HTTP ${result.status}`;
            if (result.status === 409) {
                // A newer push won the race; the next track/clock will retry.
                this.lastPublishedKey = null;
            }
            this.log.warn('[Stage] push failed', { status: result.status, error: this.stageError });
            this.broadcastStatus(true);
            return;
        }

        const sessionUpdatedAt = Number(result.payload?.lyricsSession?.updatedAt) || 0;
        this.stageSessionUpdatedAt = sessionUpdatedAt;
        this.lastPublishedKey = track.key;
        this.lastClockPushAt = now;
        this.lastClockPushPosition = positionMs;
        this.stageError = null;
        this.stageOkAt = now;
        this.lastPush = {
            at: now,
            key: track.key,
            title: track.title,
            artist: track.artist,
            durationMs: track.durationMs,
            positionMs,
            paused: payload.paused,
            sessionUpdatedAt,
            coverBytes: cover?.bytes ?? 0,
        };
        this.log.info('[Stage] session pushed', {
            title: track.title,
            artist: track.artist,
            positionMs,
            paused: payload.paused,
            sessionUpdatedAt,
            coverBytes: cover?.bytes ?? 0,
        });
        if (!cover) {
            this.maybeRepushWithCover(track.key);
        }
        this.broadcastStatus(true);
    }

    async pushClock({ force = false, pausedOverride = null, positionOverride = null } = {}) {
        if (!this.enabled || !this.track || !this.stageAvailable || !this.stageSessionUpdatedAt) return;
        const now = Date.now();
        const paused = pausedOverride === null ? this.track.status !== 'Playing' : Boolean(pausedOverride);
        const positionMs = Math.round(positionOverride === null ? this.estimate(now) : positionOverride);
        if (!force) {
            if (now - this.lastClockPushAt < CLOCK_PUSH_INTERVAL_MS) return;
            if (Math.abs(positionMs - this.lastClockPushPosition) < CLOCK_PUSH_MIN_MOVE_MS) return;
        }
        const payload = {
            positionMs,
            paused,
            ...(this.track.durationMs > 0 ? { durationMs: Math.round(this.track.durationMs) } : {}),
            sessionUpdatedAt: this.stageSessionUpdatedAt,
        };
        const result = await this.stage.pushClock(payload);
        if (result.ok) {
            this.lastClockPushAt = now;
            this.lastClockPushPosition = positionMs;
            this.stageError = null;
            return;
        }
        if (result.status === 409) {
            // The session changed (a new track was pushed) or it no longer accepts an external clock.
            this.lastPublishedKey = null;
            this.stageSessionUpdatedAt = 0;
            this.schedulePublish();
            return;
        }
        this.stageError = result.error || result.text || `HTTP ${result.status}`;
        this.broadcastStatus();
    }

    tickClock() {
        void this.pushClock();
    }

    tickStage() {
        void this.refreshStage(false);
    }

    tickWatchdog() {
        if (!this.started) return;
        if (this.media.isRunning() && this.lastSnapshotAt > 0 && Date.now() - this.lastSnapshotAt > WATCHDOG_STALE_MS) {
            this.log.warn('[Media] watcher went quiet; restarting it.');
            this.media.stop();
            this.media.start();
        }
    }

    async refreshStage(force = false) {
        const changed = this.stage.refreshConnection();
        const connection = this.stage.getConnection();
        if (!connection) {
            if (this.stageAvailable) {
                this.stageAvailable = false;
                this.stageBaseUrl = null;
                this.stageFile = null;
                this.stageError = 'no-connection';
                this.lastPublishedKey = null;
                this.stageSessionUpdatedAt = 0;
                this.log.info('[Stage] Stage API is no longer available.');
                this.broadcastStatus(true);
            }
            return;
        }
        this.stageBaseUrl = connection.baseUrl;
        this.stageFile = connection.filePath;
        if (!force && !changed && Date.now() - this.lastStageStatusAt < STAGE_STATUS_REFRESH_MS) {
            return;
        }
        this.lastStageStatusAt = Date.now();
        const wasAvailable = this.stageAvailable;
        const result = await this.stage.status();
        const available = result.ok;
        if (available !== wasAvailable) {
            this.log.info(`[Stage] Stage API ${available ? 'available' : 'unavailable'} at ${connection.baseUrl}.`);
        }
        this.stageAvailable = available;
        if (available) {
            this.stageOkAt = Date.now();
            this.stageError = null;
            if (!this.stageSessionUpdatedAt || this.lastPublishedKey !== this.track?.key) {
                this.schedulePublish();
            }
        } else {
            this.stageError = result.error || result.text || `HTTP ${result.status}`;
            this.lastPublishedKey = null;
            this.stageSessionUpdatedAt = 0;
        }
        this.broadcastStatus(force || available !== wasAvailable);
    }

    async control(action) {
        const allowed = new Set(['play', 'pause', 'toggle', 'next', 'previous']);
        if (!allowed.has(action)) {
            return { ok: false, reason: 'unknown-action' };
        }
        const result = await this.media.control(action, this.track?.source || '');
        this.log.info('[SMTC] control', { action, result });
        return result;
    }

    async resync() {
        this.stage.refreshConnection();
        this.lastPublishedKey = null;
        this.stageSessionUpdatedAt = 0;
        this.publishGeneration += 1;
        await this.refreshStage(true);
        if (this.track) {
            await this.publishTrack();
        }
        return this.status();
    }

    status() {
        const now = Date.now();
        const snapshot = this.snapshot;
        const positionMs = Math.round(this.estimate(now));
        const media = snapshot ? {
            hasSession: snapshot.hasSession,
            source: snapshot.source,
            status: snapshot.status,
            title: snapshot.title,
            artist: snapshot.artist,
            album: snapshot.album,
            durationMs: snapshot.durationMs,
            positionMs,
            reportedPositionMs: snapshot.positionMs,
            lastUpdatedAgeMs: snapshot.lastUpdatedMs > 0 ? now - snapshot.lastUpdatedMs : null,
            hasTimeline: snapshot.hasTimeline,
            rate: snapshot.rate,
            sessions: snapshot.available,
        } : null;
        return {
            ok: true,
            version: 1,
            platform: process.platform,
            enabled: this.enabled,
            watcherRunning: this.watcherRunning,
            clockQuality: this.clockQuality,
            media,
            // Older clients read this key; keep it as an alias for one release.
            smtc: media,
            track: this.track ? {
                key: this.track.key,
                source: this.track.source,
                title: this.track.title,
                artist: this.track.artist,
                album: this.track.album,
                durationMs: this.track.durationMs,
                status: this.track.status,
            } : null,
            stage: {
                available: this.stageAvailable,
                baseUrl: this.stageBaseUrl,
                file: this.stageFile,
                error: this.stageError,
                okAt: this.stageOkAt || null,
                sessionUpdatedAt: this.stageSessionUpdatedAt || null,
            },
            spectrum: this.spectrum.status(),
            lastPush: this.lastPush,
        };
    }

    broadcastTrack() {
        if (!this.track) return;
        try {
            this.api.rpc.send('track', {
                key: this.track.key,
                source: this.track.source,
                title: this.track.title,
                artist: this.track.artist,
                album: this.track.album,
                durationMs: this.track.durationMs,
                status: this.track.status,
            });
        } catch { /* the client may not be listening yet */ }
    }

    broadcastStatus(force = false) {
        const now = Date.now();
        if (!force && now - this.lastStatusAt < 900) return;
        this.lastStatusAt = now;
        try {
            const status = this.status();
            const signature = JSON.stringify({
                available: status.stage.available,
                quality: status.clockQuality,
                source: status.smtc?.source,
                title: status.smtc?.title,
                status: status.smtc?.status,
                error: status.stage.error,
            });
            if (!force && signature === this.lastStatusSignature) return;
            this.lastStatusSignature = signature;
            this.api.rpc.send('status', status);
        } catch { /* the client may not be listening yet */ }
    }
}

module.exports = { Bridge, normalizeQishuiSnapshot };
