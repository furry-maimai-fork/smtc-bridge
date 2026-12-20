'use strict';

// Fast recovery around track transitions. PlayerCap normally pushes changes on
// /ws, but some clients report a stale song_info/all_lyrics pair for several
// seconds after a manual next/previous or around the natural end of a track.
// During those short windows (and while a new song is waiting for lyrics) poll
// PlayerCap's own read-only HTTP state much faster, feeding the same raw events
// into PlayerCapSession. No data is read from anywhere else.

class PlayerCapFastWatch {
    constructor({
        host,
        log = null,
        onEvent,
        getSnapshot,
        fetchImpl = globalThis.fetch,
        now = () => Date.now(),
        setTimer = (fn, ms) => setTimeout(fn, ms),
        clearTimer = id => clearTimeout(id),
        intervalMs = 120,
        nearEndMs = 8000,
        manualMs = 8000,
        lyricsRetryMs = 15000,
    } = {}) {
        this.baseUrl = `http://${host}`;
        this.log = log;
        this.onEvent = onEvent;
        this.getSnapshot = getSnapshot;
        this.fetchImpl = fetchImpl;
        this.now = now;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.intervalMs = intervalMs;
        this.nearEndMs = nearEndMs;
        this.manualMs = manualMs;
        this.lyricsRetryMs = lyricsRetryMs;
        this.started = false;
        this.stopped = true;
        this.timer = null;
        this.busy = false;
        this.transition = null;
        this.lyrics = null;
        this.polls = 0;
        this.lastError = '';
    }

    start() {
        this.started = true;
        this.stopped = false;
    }

    stop() {
        this.started = false;
        this.stopped = true;
        this.transition = null;
        this.lyrics = null;
        this._clearTimer();
    }

    reset() {
        this.transition = null;
        this.lyrics = null;
        this._clearTimer();
    }

    _clearTimer() {
        if (this.timer !== null) {
            try { this.clearTimer(this.timer); } catch { /* already fired */ }
            this.timer = null;
        }
    }

    _prune() {
        const now = this.now();
        if (this.transition && now >= this.transition.deadline) this.transition = null;
        if (this.lyrics && now >= this.lyrics.deadline) this.lyrics = null;
    }

    _hasWork() {
        this._prune();
        return Boolean(this.transition || this.lyrics);
    }

    _schedule(delay = this.intervalMs) {
        if (!this.started || this.stopped || this.timer !== null || this.busy) return;
        if (!this._hasWork()) return;
        this.timer = this.setTimer(() => {
            this.timer = null;
            void this._runTick();
        }, Math.max(0, delay));
        this.timer?.unref?.();
    }

    /** A successful manual next/previous: watch for a different track key. */
    armTransition(baselineKey, { reason = 'manual', waitMs = this.manualMs } = {}) {
        if (!this.started || this.stopped || !baselineKey) return;
        this.transition = {
            baselineKey,
            reason,
            deadline: this.now() + Math.max(0, waitMs) + this.lyricsRetryMs,
        };
        this._schedule(0);
    }

    /** Called after every PlayerCap event, manual control, and 1s clock tick. */
    noteSnapshot(snapshot, { nearEnd = true } = {}) {
        if (!this.started || this.stopped || !snapshot) return;
        const now = this.now();
        const trackKey = snapshot.track?.key || null;

        if (this.transition && trackKey && trackKey !== this.transition.baselineKey && !snapshot.awaitingLyrics) {
            this.transition = null;
        }

        if (snapshot.awaitingLyrics && trackKey) {
            if (!this.lyrics || this.lyrics.key !== trackKey) {
                this.lyrics = { key: trackKey, deadline: now + this.lyricsRetryMs };
            }
        } else if (this.lyrics && (!trackKey || this.lyrics.key !== trackKey || !snapshot.awaitingLyrics)) {
            this.lyrics = null;
        }

        if (nearEnd && !this.transition && trackKey && snapshot.playing && snapshot.durationMs > 0) {
            const remaining = snapshot.durationMs - snapshot.positionMs;
            if (remaining <= this.nearEndMs && remaining >= -1000) {
                this.armTransition(trackKey, {
                    reason: 'near-end',
                    waitMs: Math.max(remaining, 0) + 800,
                });
            }
        }
        this._schedule();
    }

    async _getJson(pathname) {
        if (typeof this.fetchImpl !== 'function') return null;
        const options = { headers: { Accept: 'application/json' } };
        try {
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                options.signal = AbortSignal.timeout(1500);
            }
        } catch { /* optional timeout */ }
        const response = await this.fetchImpl(`${this.baseUrl}${pathname}`, options);
        if (!response?.ok) return null;
        const body = await response.json();
        const data = body?.data;
        if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
        return {
            player: typeof body.player === 'string' ? body.player : '',
            data,
        };
    }

    _emit(type, payload) {
        if (this.stopped || !this.started || !payload) return;
        try {
            this.onEvent({ type, player: payload.player, data: payload.data });
        } catch (error) {
            this._noteError(error);
        }
    }

    _noteError(error) {
        const text = error?.message || String(error);
        if (text !== this.lastError) {
            this.lastError = text;
            try { this.log?.warn?.('[FastWatch] poll failed', text); } catch { /* best effort */ }
        }
    }

    async _pollOnce() {
        const info = await this._getJson('/song_info');
        if (this.stopped || !this.started) return;
        const infoData = info?.data;
        if (infoData && (infoData.name || infoData.title)) {
            this._emit('song_info_update', info);
        }

        const lyrics = await this._getJson('/all_lyrics');
        if (this.stopped || !this.started) return;
        const lyricData = lyrics?.data;
        const shaped = lyricData && (lyricData.title || lyricData.name)
            && (Array.isArray(lyricData.lyrics) || Array.isArray(lyricData.lyrics_detailed) || typeof lyricData.count === 'number');
        if (shaped) this._emit('all_lyrics', lyrics);
    }

    async _runTick() {
        if (!this.started || this.stopped || this.busy) return;
        if (!this._hasWork()) return;
        this.busy = true;
        try {
            this.polls += 1;
            await this._pollOnce();
            this.lastError = '';
            if (!this.stopped && this.started) {
                let snapshot = null;
                try { snapshot = this.getSnapshot?.() || null; } catch (error) { this._noteError(error); }
                this.noteSnapshot(snapshot);
            }
        } catch (error) {
            this._noteError(error);
        } finally {
            this.busy = false;
            this._schedule();
        }
    }
}

module.exports = { PlayerCapFastWatch };
