'use strict';

// Event-stream state for the hook-only bridge. It reduces PlayerCap's
// WebSocket events into a playhead clock, the current track and the exact
// lyric lines for that track. No online lookup or system-media fallback lives
// here: an absent or empty all_lyrics payload simply means no hook lyrics.

const { EventEmitter } = require('events');
const {
    buildTrackKey,
    cleanText,
    mapPlayerCapLyrics,
    playerDisplayName,
    sourceLabel,
} = require('./playerCapMapping.cjs');

const LYRICS_PENDING_GRACE_MS = 2500;
const NEW_SONG_LYRICS_RECENCY_MS = 1000;

const finiteNumber = (value) => {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
};

const parseCover = (base64, url) => {
    const rawBase64 = cleanText(base64);
    const rawUrl = cleanText(url);
    if (!rawBase64 || /^https?:\/\//i.test(rawBase64)) {
        return { coverMime: '', coverData: '', coverBytes: 0, coverUrl: rawUrl || rawBase64 };
    }
    const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/is.exec(rawBase64);
    const mime = match ? (cleanText(match[1]) || 'image/jpeg') : 'image/jpeg';
    const data = (match ? match[2] : rawBase64).replace(/\s+/g, '');
    if (!data) return { coverMime: '', coverData: '', coverBytes: 0, coverUrl: rawUrl };
    let bytes = 0;
    try {
        bytes = Buffer.byteLength(data, 'base64');
    } catch {
        bytes = Math.floor((data.length * 3) / 4);
    }
    return { coverMime: mime, coverData: data, coverBytes: bytes, coverUrl: rawUrl };
};

const titlesEquivalent = (left, right) => {
    const a = cleanText(left);
    const b = cleanText(right);
    return a.length > 0 && b.length > 0 && a.toLowerCase() === b.toLowerCase();
};

class PlayerCapSession extends EventEmitter {
    constructor({ now = () => Date.now() } = {}) {
        super();
        this.now = now;
        this.player = '';
        this.track = null;
        this.status = 'idle';
        this.clock = { positionSec: 0, durationSec: 0, anchorAtMs: now(), playing: false };
        this.lyrics = null;
        this.lyricsRevision = 0;
        this.lyricsFingerprint = '';
        this.allLyricsReceived = false;
        this.allLyricsTitle = '';
        this.allLyricsAtMs = 0;
        this.lyricsPending = false;
        this.lyricsPendingSinceMs = 0;
        this.pureMusic = false;
    }

    positionSec(now = this.now()) {
        let position = Math.max(0, Number(this.clock.positionSec) || 0);
        if (this.clock.playing) {
            position += Math.max(0, now - this.clock.anchorAtMs) / 1000;
        }
        if (this.clock.durationSec > 0) position = Math.min(position, this.clock.durationSec);
        return Math.max(0, position);
    }

    lyricsPendingLocked(now = this.now()) {
        if (!this.track || !this.lyricsPending || this.allLyricsReceived) return false;
        const elapsed = now - this.lyricsPendingSinceMs;
        return elapsed >= 0 && elapsed < LYRICS_PENDING_GRACE_MS;
    }

    _summary() {
        return {
            key: this.track?.key || null,
            name: this.track?.name || '',
            artist: this.track?.artist || '',
            fullTitle: this.track?.fullTitle || '',
            player: this.track?.player || '',
            coverData: this.track?.coverData || '',
            coverMime: this.track?.coverMime || '',
            coverUrl: this.track?.coverUrl || '',
            durationSec: this.clock.durationSec,
            revision: this.lyricsRevision,
            status: this.status,
            playing: this.clock.playing,
        };
    }

    _emitChange(before, { forceClock = false } = {}) {
        const after = this._summary();
        const trackChanged = before.key !== after.key
            || before.name !== after.name
            || before.artist !== after.artist
            || before.fullTitle !== after.fullTitle
            || before.player !== after.player
            || before.coverData !== after.coverData
            || before.coverMime !== after.coverMime
            || before.coverUrl !== after.coverUrl;
        const coverChanged = before.coverData !== after.coverData
            || before.coverMime !== after.coverMime
            || before.coverUrl !== after.coverUrl;
        const durationChanged = before.durationSec !== after.durationSec;
        const lyricsChanged = before.revision !== after.revision;
        const statusChanged = before.status !== after.status || before.playing !== after.playing;
        const changed = trackChanged || durationChanged || lyricsChanged || statusChanged;
        const change = {
            changed,
            trackChanged,
            coverChanged,
            durationChanged,
            lyricsChanged,
            statusChanged,
            forceClock: Boolean(forceClock),
        };
        if (changed || forceClock) this.emit('change', change);
        return change;
    }

    _bumpLyrics() {
        this.lyricsRevision += 1;
    }

    _clearLyrics({ pending = false, now = this.now() } = {}) {
        this.lyrics = null;
        this.lyricsFingerprint = '';
        this.allLyricsReceived = false;
        this.allLyricsTitle = '';
        this.allLyricsAtMs = 0;
        this.lyricsPending = Boolean(pending);
        this.lyricsPendingSinceMs = pending ? now : 0;
        this.pureMusic = false;
        this._bumpLyrics();
    }

    _clearContent(now) {
        this._clearLyrics({ pending: false, now });
        this.track = null;
        this.status = 'idle';
        this.clock = { positionSec: 0, durationSec: 0, anchorAtMs: now, playing: false };
    }

    reset(now = this.now()) {
        const hadContent = Boolean(this.track)
            || Boolean(this.lyrics)
            || this.status !== 'idle'
            || this.clock.playing
            || this.allLyricsReceived
            || Boolean(this.player);
        const before = this._summary();
        if (hadContent) {
            this.player = '';
            this._clearContent(now);
        }
        return this._emitChange(before);
    }

    _titleMatchesTrack(title, track = this.track) {
        const wanted = cleanText(title);
        if (!wanted) return true;
        if (!track) return false;
        if (titlesEquivalent(wanted, track.fullTitle)
            || titlesEquivalent(wanted, track.name)
            || titlesEquivalent(wanted, track.title)) return true;
        if (track.artist) {
            if (titlesEquivalent(wanted, `${track.name} - ${track.artist}`)
                || titlesEquivalent(wanted, `${track.artist} - ${track.name}`)) return true;
        }
        return false;
    }

    _heldLyricsBelongTo(fullTitle, name, now) {
        if (!this.allLyricsReceived) return false;
        const held = cleanText(this.allLyricsTitle);
        const next = cleanText(fullTitle);
        if (held && next) {
            if (titlesEquivalent(held, next) || titlesEquivalent(held, name)) return true;
            return false;
        }
        return this.allLyricsAtMs > 0 && now - this.allLyricsAtMs <= NEW_SONG_LYRICS_RECENCY_MS;
    }

    _onSongInfo(data, eventPlayer, now) {
        let name = cleanText(data.name) || cleanText(data.title);
        const artist = cleanText(data.singer);
        const fullTitle = cleanText(data.title) || name;
        if (!name) return;
        const player = cleanText(eventPlayer) || this.player || 'playercap';
        if (!this.player) this.player = player;
        const key = buildTrackKey(player, name, artist);
        const cover = parseCover(data.cover_base64, data.cover);

        if (!this.track || this.track.key !== key) {
            const held = this._heldLyricsBelongTo(fullTitle, name, now);
            if (held) {
                if (this.lyrics) {
                    this.lyrics = { ...this.lyrics, key };
                    this.lyricsFingerprint = JSON.stringify({ key, lines: this.lyrics.lines });
                }
                this.allLyricsTitle = cleanText(this.allLyricsTitle);
                this.lyricsPending = false;
                this._bumpLyrics();
            } else {
                this._clearLyrics({ pending: true, now });
                this.clock.durationSec = 0;
                this.clock.positionSec = 0;
                this.clock.anchorAtMs = now;
                this.clock.playing = this.status === 'playing';
            }
        }

        const previous = this.track;
        const keepCover = Boolean(previous?.coverData) && previous.key === key;
        this.track = {
            key,
            player,
            name,
            artist,
            title: fullTitle,
            fullTitle,
            coverMime: cover.coverData ? cover.coverMime : (keepCover ? previous.coverMime : ''),
            coverData: cover.coverData || (keepCover ? previous.coverData : ''),
            coverBytes: cover.coverData ? cover.coverBytes : (keepCover ? previous.coverBytes : 0),
            coverUrl: cover.coverUrl || (keepCover ? previous.coverUrl : ''),
        };
    }

    _onAllLyrics(data, eventPlayer, now) {
        const title = cleanText(data.title);
        const player = cleanText(eventPlayer) || this.player || 'playercap';
        if (!this.player) this.player = player;
        const durationSec = Math.max(0, finiteNumber(data.duration) ?? 0);
        let positionSec = finiteNumber(data.position);
        if (positionSec === null) {
            const progress = finiteNumber(data.progress) ?? 0;
            positionSec = progress * durationSec;
        }
        positionSec = Math.max(0, positionSec);

        let target = this.track;
        if (!target || (title && !this._titleMatchesTrack(title, target))) {
            // A new song_info_update has already moved us to this track and is
            // waiting for its lyrics. A mismatched all_lyrics arriving now is
            // the previous song's cached payload (common right after next/
            // previous); never let it replace the new track or its pending
            // state. Soda's legitimate all_lyrics-before-song_info order runs
            // while the old track is not pending and still gets its
            // provisional target below.
            if (target && this.lyricsPending && !this.allLyricsReceived) return;
            const provisionalName = title || 'PlayerCap';
            const provisionalTitle = title || provisionalName;
            target = {
                key: buildTrackKey(player, provisionalName, ''),
                player,
                name: provisionalName,
                artist: '',
                title: provisionalTitle,
                fullTitle: provisionalTitle,
                coverMime: '',
                coverData: '',
                coverBytes: 0,
                coverUrl: '',
            };
            this.track = target;
        }

        const mapped = mapPlayerCapLyrics(data);
        const fingerprint = JSON.stringify({ key: target.key, lines: mapped.lines });
        if (fingerprint !== this.lyricsFingerprint) {
            this.lyricsFingerprint = fingerprint;
            this._bumpLyrics();
        }
        this.lyrics = mapped.lines.length
            ? {
                key: target.key,
                lines: mapped.lines,
                wordLevel: mapped.wordLevel,
                lineCount: mapped.lineCount,
                title,
            }
            : null;
        this.pureMusic = mapped.lines.length === 0;
        this.allLyricsReceived = true;
        this.allLyricsTitle = title;
        this.allLyricsAtMs = now;
        this.lyricsPending = false;
        this.clock.durationSec = durationSec > 0 ? durationSec : this.clock.durationSec;
        this.clock.positionSec = positionSec;
        this.clock.anchorAtMs = now;
        this.clock.playing = this.status === 'playing';
    }

    _setPlaying(playing, positionSec, now) {
        this.status = playing ? 'playing' : 'paused';
        this.clock.positionSec = positionSec;
        this.clock.anchorAtMs = now;
        this.clock.playing = playing;
    }

    handleEvent(event, now = this.now()) {
        const before = this._summary();
        if (!event || typeof event !== 'object') return this._emitChange(before);
        const type = typeof event.type === 'string' ? event.type : '';
        let data = event.data;
        if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch { data = {}; }
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
        const eventPlayer = typeof event.player === 'string' ? event.player : '';
        let forceClock = false;

        switch (type) {
            case 'player_clear':
                this.player = '';
                this._clearContent(now);
                break;
            case 'player_switch': {
                this._clearContent(now);
                this.player = cleanText(data.to);
                break;
            }
            case 'status_update': {
                const status = cleanText(data.status).toLowerCase();
                if (status === 'waiting_process' || status === 'offline' || status === 'error') {
                    this.player = '';
                    this._clearContent(now);
                } else {
                    const current = this.positionSec(now);
                    this.clock.positionSec = current;
                    this.clock.anchorAtMs = now;
                    this.clock.playing = status === 'playing';
                    this.status = this.clock.playing ? 'playing' : (this.track ? 'paused' : 'idle');
                    forceClock = Boolean(this.track);
                }
                break;
            }
            case 'song_info_update':
                this._onSongInfo(data, eventPlayer, now);
                break;
            case 'all_lyrics':
                this._onAllLyrics(data, eventPlayer, now);
                forceClock = true;
                break;
            case 'lyric_update': {
                const position = finiteNumber(data.position);
                if (position !== null) {
                    this.clock.positionSec = Math.max(0, position);
                    this.clock.anchorAtMs = now;
                }
                break;
            }
            case 'playback_pause': {
                const position = finiteNumber(data.position);
                this._setPlaying(false, position !== null ? Math.max(0, position) : this.positionSec(now), now);
                forceClock = true;
                break;
            }
            case 'playback_resume': {
                const position = finiteNumber(data.position);
                this._setPlaying(true, position !== null ? Math.max(0, position) : this.positionSec(now), now);
                forceClock = true;
                break;
            }
            case 'lyric_idle':
                if (this.lyrics || this.allLyricsReceived || this.pureMusic) {
                    this._clearLyrics({ pending: false, now });
                }
                break;
            default:
                break;
        }

        return this._emitChange(before, { forceClock });
    }

    snapshot(now = this.now()) {
        const track = this.track
            ? {
                key: this.track.key,
                player: this.track.player,
                source: this.track.player,
                name: this.track.name,
                title: this.track.name,
                artist: this.track.artist,
                album: '',
                fullTitle: this.track.fullTitle,
                coverMime: this.track.coverMime,
                coverData: this.track.coverData,
                coverBytes: this.track.coverBytes,
                coverUrl: this.track.coverUrl,
            }
            : null;
        return {
            track,
            player: this.player,
            status: this.status,
            playing: this.clock.playing,
            positionMs: Math.round(this.positionSec(now) * 1000),
            durationMs: Math.round(Math.max(0, this.clock.durationSec) * 1000),
            hasLyrics: Boolean(this.lyrics?.lines?.length),
            pureMusic: this.pureMusic,
            lyricsPending: this.lyricsPendingLocked(now),
            awaitingLyrics: Boolean(this.track && this.lyricsPending && !this.allLyricsReceived),
            lyricsRevision: this.lyricsRevision,
        };
    }

    lyricsEntry() {
        const track = this.track;
        const player = track?.player || this.player || '';
        const lines = this.lyrics?.lines || [];
        return {
            trackKey: track?.key || null,
            revision: this.lyricsRevision,
            player,
            playerName: playerDisplayName(player),
            source: sourceLabel(player),
            lines,
            wordLevel: Boolean(this.lyrics?.wordLevel),
            hasLyrics: lines.length > 0,
            lineCount: lines.length,
            pureMusic: this.pureMusic,
            title: this.lyrics?.title || '',
        };
    }
}

module.exports = { LYRICS_PENDING_GRACE_MS, PlayerCapSession, parseCover, titlesEquivalent };
