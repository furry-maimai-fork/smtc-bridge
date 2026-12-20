'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PlayerCapSession } = require('../lib/playerCapSession.cjs');
const { PlayerCapFastWatch } = require('../lib/playerCapFastWatch.cjs');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (check, timeoutMs = 1000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (check()) return true;
        await wait(5);
    }
    return Boolean(check());
};

const song = (name, singer) => ({ name, singer, title: `${singer} - ${name}`, cover: '', cover_base64: '' });
const lyrics = (title, text, position = 2) => ({
    title, duration: 200, position, progress: position / 200, count: 1,
    lyrics: [{ index: 0, timestamp: 0, play_time: 0, text, text_detailed: {} }],
});

const fixture = ({ position = 10, intervalMs = 8, lyricsRetryMs = 150 } = {}) => {
    const session = new PlayerCapSession();
    session.handleEvent({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
    session.handleEvent({ type: 'song_info_update', player: 'sodamusic', data: song('旧歌', '旧歌手') });
    session.handleEvent({ type: 'all_lyrics', player: 'sodamusic', data: lyrics('旧歌 - 旧歌手', '旧歌词', position) });
    const state = {
        info: song('旧歌', '旧歌手'),
        all: lyrics('旧歌 - 旧歌手', '旧歌词', position),
        infoFetches: 0,
        lyricsFetches: 0,
    };
    const watcher = new PlayerCapFastWatch({
        host: '127.0.0.1:8765', getSnapshot: () => session.snapshot(Date.now()),
        intervalMs, nearEndMs: 8000, manualMs: 80, lyricsRetryMs,
        fetchImpl: async (url) => {
            if (url.endsWith('/song_info')) {
                state.infoFetches += 1;
                return { ok: true, json: async () => ({ player: 'sodamusic', data: state.info }) };
            }
            if (url.endsWith('/all_lyrics')) {
                state.lyricsFetches += 1;
                return { ok: true, json: async () => ({ player: 'sodamusic', data: state.all }) };
            }
            return { ok: false };
        },
        onEvent: (event) => {
            session.handleEvent(event, Date.now());
            watcher.noteSnapshot(session.snapshot(Date.now()));
        },
    });
    watcher.start();
    return { session, state, watcher };
};

test('manual next/previous arms fast polling until the new track and its lyrics are both available', async (t) => {
    const { session, state, watcher } = fixture();
    t.after(() => watcher.stop());
    const oldKey = session.snapshot().track.key;
    watcher.armTransition(oldKey, { reason: 'manual-next' });
    assert.equal(watcher.transition.reason, 'manual-next');
    await wait(22);
    assert.ok(state.infoFetches >= 2 && state.lyricsFetches >= 2);
    assert.equal(session.snapshot().track.name, '旧歌');

    state.info = song('新歌', '新歌手');
    state.all = lyrics('新歌手 - 新歌', '新歌歌词', 0.3);
    assert.equal(await waitFor(() => {
        const snap = session.snapshot();
        return snap.track.name === '新歌' && snap.hasLyrics && !snap.awaitingLyrics;
    }), true);
    assert.equal(session.lyricsEntry().lines[0].fullText, '新歌歌词');
    await wait(20);
    assert.equal(watcher.transition, null);
    assert.equal(watcher.lyrics, null);
});

test('while new track lyrics are pending, stale previous all_lyrics is retried and cannot overwrite the track', async (t) => {
    const { session, state, watcher } = fixture({ lyricsRetryMs: 300 });
    t.after(() => watcher.stop());
    // WS delivers the new song first; HTTP still has the previous lyrics.
    state.info = song('新歌', '新歌手');
    session.handleEvent({ type: 'song_info_update', player: 'sodamusic', data: state.info });
    watcher.noteSnapshot(session.snapshot());
    assert.equal(session.snapshot().awaitingLyrics, true);
    await wait(36);
    assert.ok(state.lyricsFetches >= 2, 'must keep retrying all_lyrics, not stop after one stale response');
    let snap = session.snapshot();
    assert.equal(snap.track.name, '新歌');
    assert.equal(snap.hasLyrics, false);
    assert.equal(snap.awaitingLyrics, true);

    state.all = lyrics('新歌手 - 新歌', '新歌歌词', 0.1);
    assert.equal(await waitFor(() => session.snapshot().hasLyrics), true);
    snap = session.snapshot();
    assert.equal(snap.track.artist, '新歌手');
    assert.equal(snap.awaitingLyrics, false);
    assert.equal(session.lyricsEntry().lines[0].fullText, '新歌歌词');
});

test('near the end of a playing track the watcher pre-arms fast polling for the next song', async (t) => {
    const { session, state, watcher } = fixture({ position: 195 });
    t.after(() => watcher.stop());
    watcher.noteSnapshot(session.snapshot());
    assert.equal(watcher.transition?.reason, 'near-end');
    state.info = song('下一首', '歌手');
    state.all = lyrics('歌手 - 下一首', '下一首歌词', 0.2);
    assert.equal(await waitFor(() => {
        const snap = session.snapshot();
        return snap.track.name === '下一首' && snap.hasLyrics && !snap.awaitingLyrics;
    }), true);
    await wait(15);
    assert.equal(watcher.transition, null);
});

test('lyrics retry keeps polling and then stops at its deadline when the player never supplies lyrics', async (t) => {
    const { session, state, watcher } = fixture({ lyricsRetryMs: 180 });
    t.after(() => watcher.stop());
    state.info = song('无歌词歌', '歌手');
    state.all = lyrics('旧歌 - 旧歌手', '旧歌词', 10);
    session.handleEvent({ type: 'song_info_update', player: 'sodamusic', data: state.info });
    watcher.noteSnapshot(session.snapshot());
    await wait(230);
    assert.ok(state.lyricsFetches >= 3);
    assert.equal(session.snapshot().track.name, '无歌词歌');
    assert.equal(session.snapshot().awaitingLyrics, true);
    assert.equal(watcher.lyrics, null, 'retry deadline stops the polling window');
    const polls = watcher.polls;
    await wait(30);
    assert.equal(watcher.polls, polls, 'no further polling after the deadline');
});
