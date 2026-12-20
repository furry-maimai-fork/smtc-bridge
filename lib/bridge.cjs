'use strict';

// Ties the bundled PlayerCap hook to Folia's Stage API. PlayerCap supplies the
// track, cover, clock and timed lyrics; the client entry applies those hook
// lines through `lyrics.transform`. There is deliberately no system-media
// reader, online lyric lookup or fallback path in this bridge.

const { PlayerCapClient, normalizePlayerCapHost } = require('./playerCapClient.cjs');
const { PlayerCapRunner } = require('./playerCapRunner.cjs');
const { PlayerCapSession } = require('./playerCapSession.cjs');
const { PlayerCapFastWatch } = require('./playerCapFastWatch.cjs');
const { playerDisplayName, sourceLabel } = require('./playerCapMapping.cjs');
const { StageClient } = require('./stage.cjs');
const { ControlTransport, controlCapability } = require('./hookTransport.cjs');
const { HostAutoSetup } = require('./hostAutoSetup.cjs');

const CLOCK_TICK_MS = 1000;
const CLOCK_PUSH_INTERVAL_MS = 4000;
const CLOCK_PUSH_MIN_MOVE_MS = 800;
const STAGE_POLL_MS = 2500;
const STAGE_STATUS_REFRESH_MS = 10000;
const PUBLISH_DEBOUNCE_MS = 180;

class Bridge {
    constructor({ api, dir }) {
        this.api = api;
        this.dir = dir;
        this.log = api.log;
        this.host = normalizePlayerCapHost(process.env.FOLIA_PLAYERCAP_HOST || '127.0.0.1:8765');
        this.session = new PlayerCapSession();
        this.fastWatch = new PlayerCapFastWatch({
            host: this.host,
            log: api.log,
            onEvent: event => this.handleEvent(event),
            getSnapshot: () => this.session.snapshot(Date.now()),
        });
        this.client = new PlayerCapClient({ host: this.host, log: api.log });
        this.runner = new PlayerCapRunner({ dir, host: this.host, log: api.log, env: process.env });
        this.hooks = new ControlTransport({ log: api.log });
        this.stage = new StageClient({ log: api.log });
        this.hostAutoSetup = new HostAutoSetup({ log: api.log, env: process.env });

        this.enabled = true;
        this.started = false;
        this.timers = [];
        this.publishTimer = null;
        this.pendingPublishForce = false;
        this.publishGeneration = 0;
        this.lastPublishedKey = null;
        this.stageSessionUpdatedAt = 0;
        this.lastClockPushAt = 0;
        this.lastClockPushPosition = 0;
        this.stageAvailable = false;
        this.stageBaseUrl = null;
        this.stageFile = null;
        this.stageError = null;
        this.stageOkAt = 0;
        this.lastStageStatusAt = 0;
        this.lastPush = null;
        this.autoSetupState = { state: 'pending', result: null };

        this.client.on('event', event => this.handleEvent(event));
        this.client.on('connected', () => this.handleConnected());
        this.client.on('disconnected', () => this.handleDisconnected('disconnected'));
        this.client.on('unavailable', reason => this.handleDisconnected(reason));
    }

    start() {
        if (this.started) return;
        this.started = true;
        this.log.info(`[Bridge] starting PlayerCap hook bridge on ${process.platform}`);
        this.fastWatch.start();
        this.client.start();
        void this.hostAutoSetup.start().then((result) => {
            this.autoSetupState = {
                state: result?.ok ? 'ready' : (result?.disabled ? 'disabled' : 'failed'),
                result: result || null,
            };
            if (this.started && result?.ok) {
                // The host just wrote stage/connection.json and started its
                // local API. Connect now instead of waiting for the next poll,
                // then push the current hook track if there is one.
                this.lastPublishedKey = null;
                this.stageSessionUpdatedAt = 0;
                void this.refreshStage(true).then(() => {
                    if (this.started && this.session.track) this.schedulePublish(true);
                });
            }
        }).catch((error) => {
            this.autoSetupState = { state: 'failed', result: { ok: false, reason: 'unexpected-error' } };
            this.log.warn('[AutoSetup] unexpected failure', error);
        });
        void this.runner.ensureStarted().then((runner) => {
            if (this.started) this.log.info('[Bridge] PlayerCap runner', runner);
        }).catch(error => this.log.warn('[Bridge] PlayerCap runner failed', error));
        this.timers.push(setInterval(() => this.tickClock(), CLOCK_TICK_MS));
        this.timers.push(setInterval(() => this.tickStage(), STAGE_POLL_MS));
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
        this.client.stop();
        this.fastWatch.stop();
        this.runner.stop();
        this.hostAutoSetup.stop();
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
            this.publishGeneration += 1;
            void this.refreshStage(true);
            this.schedulePublish();
        } else {
            this.fastWatch.reset();
        }
        return this.status();
    }

    handleConnected() {
        const snapshot = this.session.snapshot(Date.now());
        if (snapshot.track) {
            this.broadcastTrack();
            this.broadcastLyrics();
        }
        this.fastWatch.noteSnapshot(snapshot);
    }

    handleEvent(event) {
        let change;
        try {
            change = this.session.handleEvent(event, Date.now());
        } catch (error) {
            this.log.warn('[Bridge] could not reduce PlayerCap event', error);
            return;
        }
        this.fastWatch.noteSnapshot(this.session.snapshot(Date.now()));
        if (!change.changed && !change.forceClock) return;

        if (change.trackChanged) {
            this.lastPublishedKey = null;
            this.stageSessionUpdatedAt = 0;
            this.publishGeneration += 1;
            this.broadcastTrack();
            this.schedulePublish(Boolean(change.durationChanged || change.coverChanged));
        } else if (change.durationChanged || change.coverChanged) {
            this.schedulePublish(true);
        }
        if (!change.trackChanged && (change.durationChanged || change.statusChanged)) {
            this.broadcastTrack();
        }
        if (change.lyricsChanged) this.broadcastLyrics();
        if (change.statusChanged || change.forceClock) void this.pushClock({ force: true });
    }

    handleDisconnected(reason) {
        const before = this.session.snapshot(Date.now());
        const change = this.session.reset(Date.now());
        if (!change.changed) {
            this.fastWatch.reset();
            return;
        }
        this.fastWatch.reset();
        this.log.info(`[Bridge] PlayerCap unavailable (${reason}); hook state cleared`);
        this.holdStageClock(before);
        this.lastPublishedKey = null;
        this.stageSessionUpdatedAt = 0;
        this.publishGeneration += 1;
        this.broadcastTrack();
        this.broadcastLyrics();
    }

    holdStageClock(snapshot) {
        if (!this.stageAvailable || !snapshot.track || !this.stageSessionUpdatedAt) return;
        const sessionUpdatedAt = this.stageSessionUpdatedAt;
        void this.stage.pushClock({
            positionMs: snapshot.positionMs,
            paused: true,
            ...(snapshot.durationMs > 0 ? { durationMs: snapshot.durationMs } : {}),
            sessionUpdatedAt,
        }).catch(error => this.log.warn('[Stage] could not hold the clock', error));
    }

    schedulePublish(force = false) {
        if (!this.enabled || !this.session.track) return;
        this.pendingPublishForce = this.pendingPublishForce || force;
        if (this.publishTimer) clearTimeout(this.publishTimer);
        this.publishTimer = setTimeout(() => {
            this.publishTimer = null;
            const pendingForce = this.pendingPublishForce;
            this.pendingPublishForce = false;
            void this.publishTrack({ force: pendingForce });
        }, PUBLISH_DEBOUNCE_MS);
        this.publishTimer.unref?.();
    }

    async publishTrack({ force = false } = {}) {
        const now = Date.now();
        const snapshot = this.session.snapshot(now);
        const track = snapshot.track;
        if (!this.enabled || !track) return;
        if (!this.stageAvailable) return;
        if (!force && this.lastPublishedKey === track.key && this.stageSessionUpdatedAt > 0) return;
        const generation = ++this.publishGeneration;
        const payload = {
            title: track.name || 'Now Playing',
            ...(track.artist ? { artist: track.artist } : {}),
            ...(snapshot.durationMs > 0 ? { durationMs: snapshot.durationMs } : {}),
            positionMs: snapshot.positionMs,
            paused: snapshot.status !== 'playing',
            ...(track.coverData ? { cover: { mimeType: track.coverMime || 'image/jpeg', data: track.coverData } } : {}),
        };

        const result = await this.stage.pushLyrics(payload);
        if (generation !== this.publishGeneration) return;
        const current = this.session.snapshot(Date.now());
        if (!current.track || current.track.key !== track.key) return;
        if (!result.ok) {
            this.stageError = result.error || result.text || `HTTP ${result.status}`;
            if (result.status === 409) this.lastPublishedKey = null;
            this.log.warn('[Stage] push failed', { status: result.status, error: this.stageError });
            return;
        }

        const sessionUpdatedAt = Number(result.payload?.lyricsSession?.updatedAt) || 0;
        this.stageSessionUpdatedAt = sessionUpdatedAt;
        this.lastPublishedKey = track.key;
        this.lastClockPushAt = now;
        this.lastClockPushPosition = snapshot.positionMs;
        this.stageError = null;
        this.stageOkAt = now;
        this.lastPush = {
            at: now,
            key: track.key,
            title: track.name,
            artist: track.artist,
            source: sourceLabel(track.player),
            durationMs: snapshot.durationMs,
            positionMs: snapshot.positionMs,
            paused: payload.paused,
            sessionUpdatedAt,
            coverBytes: track.coverBytes || 0,
        };
        this.log.info('[Stage] session pushed', {
            title: track.name,
            artist: track.artist,
            positionMs: snapshot.positionMs,
            paused: payload.paused,
            sessionUpdatedAt,
            coverBytes: track.coverBytes || 0,
        });
    }

    async pushClock({ force = false, pausedOverride = null, positionOverride = null } = {}) {
        const snapshot = this.session.snapshot(Date.now());
        if (!this.enabled || !snapshot.track || !this.stageAvailable || !this.stageSessionUpdatedAt) return;
        const now = Date.now();
        const paused = pausedOverride === null ? snapshot.status !== 'playing' : Boolean(pausedOverride);
        const positionMs = Math.round(positionOverride === null ? snapshot.positionMs : positionOverride);
        if (!force) {
            if (now - this.lastClockPushAt < CLOCK_PUSH_INTERVAL_MS) return;
            if (Math.abs(positionMs - this.lastClockPushPosition) < CLOCK_PUSH_MIN_MOVE_MS) return;
        }
        const payload = {
            positionMs,
            paused,
            ...(snapshot.durationMs > 0 ? { durationMs: snapshot.durationMs } : {}),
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
            this.lastPublishedKey = null;
            this.stageSessionUpdatedAt = 0;
            this.schedulePublish(true);
            return;
        }
        this.stageError = result.error || result.text || `HTTP ${result.status}`;
    }

    tickClock() {
        this.fastWatch.noteSnapshot(this.session.snapshot(Date.now()));
        void this.pushClock();
    }

    tickStage() {
        void this.refreshStage(false);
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
            }
            return;
        }
        this.stageBaseUrl = connection.baseUrl;
        this.stageFile = connection.filePath;
        if (!force && !changed && Date.now() - this.lastStageStatusAt < STAGE_STATUS_REFRESH_MS) return;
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
            if (!this.stageSessionUpdatedAt || this.lastPublishedKey !== this.session.track?.key) {
                this.schedulePublish();
            }
        } else {
            this.stageError = result.error || result.text || `HTTP ${result.status}`;
            this.lastPublishedKey = null;
            this.stageSessionUpdatedAt = 0;
        }
    }

    control(payload) {
        const request = typeof payload === 'string' ? { action: payload } : (payload || {});
        const action = String(request.action || 'toggle').toLowerCase();
        const allowed = new Set(['play', 'pause', 'toggle', 'next', 'previous', 'seek']);
        if (!allowed.has(action)) return Promise.resolve({ ok: false, reason: 'unknown-action' });
        const snapshot = this.session.snapshot(Date.now());
        if (!snapshot.track) return Promise.resolve({ ok: false, reason: 'no-track' });
        const capability = controlCapability(snapshot.track.player);
        if (!capability.supported) return Promise.resolve({ ok: false, reason: 'read-only-player' });
        let positionMs = 0;
        if (action === 'seek') {
            const requested = Number(request.positionMs);
            if (!Number.isFinite(requested)) return Promise.resolve({ ok: false, reason: 'invalid-position' });
            positionMs = Math.max(0, requested);
            if (snapshot.durationMs > 0) positionMs = Math.min(positionMs, snapshot.durationMs);
        }
        return this.hooks.tryControl(snapshot.track.player, action, {
            positionMs,
            durationMs: snapshot.durationMs,
            currentlyPlaying: snapshot.status === 'playing',
        }).then((result) => {
            this.log.info('[Hook] control', {
                action,
                source: snapshot.track.player,
                backend: result.backend || capability.backend,
                ok: result.ok,
                reason: result.reason || '',
            });
            if (result.ok && (action === 'next' || action === 'previous')) {
                this.fastWatch.armTransition(snapshot.track.key, {
                    reason: `manual-${action}`,
                    waitMs: 8000,
                });
            }
            return result;
        });
    }

    async resync() {
        this.stage.refreshConnection();
        this.lastPublishedKey = null;
        this.stageSessionUpdatedAt = 0;
        this.publishGeneration += 1;
        await this.refreshStage(true);
        const snapshot = this.session.snapshot(Date.now());
        this.broadcastTrack();
        this.broadcastLyrics();
        if (snapshot.track) await this.publishTrack({ force: true });
        return this.status();
    }

    controlCapability(snapshot) {
        if (!snapshot.track) return { supported: false, reason: 'no-track', backend: null };
        return controlCapability(snapshot.track.player);
    }

    status() {
        const snapshot = this.session.snapshot(Date.now());
        const client = this.client.status();
        const track = snapshot.track;
        const playerName = playerDisplayName(track?.player || snapshot.player);
        const playing = snapshot.status === 'playing';
        const media = {
            hasSession: Boolean(track),
            source: track?.player || '',
            playerName,
            status: playing ? 'Playing' : 'Paused',
            title: track?.name || '',
            artist: track?.artist || '',
            album: '',
            durationMs: snapshot.durationMs,
            positionMs: snapshot.positionMs,
            hasTimeline: Boolean(track),
            rate: 1,
            lyricsSource: sourceLabel(track?.player || ''),
            hasLyrics: snapshot.hasLyrics,
            lyricsPending: snapshot.lyricsPending,
            pureMusic: snapshot.pureMusic,
        };
        return {
            ok: true,
            version: 2,
            platform: process.platform,
            enabled: this.enabled,
            clockQuality: !track ? 'unsynced' : (playing ? 'precise' : 'paused'),
            playerCap: {
                ...client,
                runner: this.runner.status(),
                playerName,
            },
            media,
            control: this.controlCapability(snapshot),
            track: track ? {
                key: track.key,
                source: track.player,
                title: track.name,
                artist: track.artist,
                album: '',
                durationMs: snapshot.durationMs,
                status: playing ? 'Playing' : 'Paused',
            } : null,
            lyrics: {
                revision: snapshot.lyricsRevision,
                hasLyrics: snapshot.hasLyrics,
                lineCount: snapshot.hasLyrics ? this.session.lyricsEntry().lineCount : 0,
                wordLevel: Boolean(this.session.lyrics?.wordLevel),
                pending: snapshot.lyricsPending,
                pureMusic: snapshot.pureMusic,
                source: sourceLabel(track?.player || ''),
            },
            stage: {
                available: this.stageAvailable,
                baseUrl: this.stageBaseUrl,
                file: this.stageFile,
                error: this.stageError,
                okAt: this.stageOkAt || null,
                sessionUpdatedAt: this.stageSessionUpdatedAt || null,
            },
            lastPush: this.lastPush,
            autoSetup: this.autoSetupState,
        };
    }

    lyricsPayload() {
        return this.session.lyricsEntry();
    }

    broadcastTrack() {
        try {
            const snapshot = this.session.snapshot(Date.now());
            const track = snapshot.track;
            if (!track) {
                this.api.rpc.send('track', null);
                return;
            }
            this.api.rpc.send('track', {
                key: track.key,
                source: track.player,
                title: track.name,
                artist: track.artist,
                album: '',
                durationMs: snapshot.durationMs,
                status: snapshot.status === 'playing' ? 'Playing' : 'Paused',
            });
        } catch { /* the client may not be listening */ }
    }

    broadcastLyrics() {
        try {
            this.api.rpc.send('lyrics', this.session.lyricsEntry());
        } catch { /* the client may not be listening */ }
    }
}

module.exports = { Bridge };
