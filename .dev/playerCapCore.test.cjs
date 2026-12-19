'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mapPlayerCapLyrics, buildTrackKey, playerDisplayName, sourceLabel } = require('../lib/playerCapMapping.cjs');
const { PlayerCapSession, parseCover } = require('../lib/playerCapSession.cjs');

const BASE_LYRICS = {
    title: '晴天 - 周杰伦',
    duration: 269,
    position: 12.5,
    progress: 0.0465,
    count: 2,
    lyrics: [
        {
            index: 0,
            timestamp: 1,
            play_time: 1.1,
            text: '故事的小黄花',
            sub_text: 'The little yellow flower',
            roma_text: 'gu shi de xiao huang hua',
            text_detailed: {
                play_time: 1.1,
                timestamp: 1,
                duration: 2,
                words: [
                    { text: '故事', timestamp: 1, play_time: 1.1, duration: 1 },
                    { text: '的小黄花', timestamp: 2, play_time: 2.1, duration: 1 },
                ],
            },
        },
        {
            index: 1,
            timestamp: 12,
            play_time: 12.2,
            text: '从出生那年就飘着',
            sub_text: '',
            roma_text: '',
            text_detailed: {},
        },
    ],
};

test('mapping keeps PlayerCap play_time word timing, translation and romanization', () => {
    const mapped = mapPlayerCapLyrics(BASE_LYRICS);
    assert.equal(mapped.wordLevel, true);
    assert.equal(mapped.lineCount, 2);
    assert.equal(mapped.pureMusic, false);
    assert.equal(mapped.lines[0].fullText, '故事的小黄花');
    assert.equal(mapped.lines[0].startTime, 1.1);
    assert.equal(mapped.lines[0].endTime, 3.1);
    assert.deepEqual(mapped.lines[0].words, [
        { text: '故事', startTime: 1.1, endTime: 2.1 },
        { text: '的小黄花', startTime: 2.1, endTime: 3.1 },
    ]);
    assert.equal(mapped.lines[0].translation, 'The little yellow flower');
    assert.equal(mapped.lines[0].romanization, 'gu shi de xiao huang hua');
    assert.equal(mapped.lines[1].fullText, '从出生那年就飘着');
    assert.deepEqual(mapped.lines[1].words, [{ text: '从出生那年就飘着', startTime: 12.2, endTime: 17.2 }]);
    assert.equal('translation' in mapped.lines[1], false);
});

test('mapping falls back to lyrics_detailed and filters negative indexes', () => {
    const data = {
        lyrics: [
            { index: -1, play_time: 0, text: '', text_detailed: {} },
            { index: 0, timestamp: 2, play_time: 2.05, text: 'abc', sub_text: '', text_detailed: {} },
            { index: 1, timestamp: 1.5, play_time: 1.6, text: 'too early', sub_text: '', text_detailed: {} },
        ],
        lyrics_detailed: [
            {
                lyric_index: 0,
                timestamp: 2,
                play_time: 2.05,
                duration: 0.8,
                words: [
                    { text: 'a', timestamp: 2, play_time: 2.05, duration: 0.25 },
                    { text: 'bc', timestamp: 2.3, play_time: 2.35, duration: 0.5 },
                ],
            },
        ],
    };
    const mapped = mapPlayerCapLyrics(data);
    assert.equal(mapped.lines.length, 2);
    assert.equal(mapped.wordLevel, true);
    assert.equal(mapped.lines[0].startTime, 2.05);
    assert.equal(mapped.lines[0].endTime, 2.85);
    assert.equal(mapped.lines[0].words[1].text, 'bc');
    // The next line's raw start precedes the previous timed word's end.
    assert.equal(mapped.lines[1].startTime, 2.85);
});

test('mapping an empty all_lyrics payload is instrumental, not an error', () => {
    const mapped = mapPlayerCapLyrics({ lyrics: [], count: 0, duration: 100, position: 0 });
    assert.deepEqual(mapped.lines, []);
    assert.equal(mapped.pureMusic, true);
    assert.equal(mapped.wordLevel, false);
});

test('mapping preserves long instrumental gaps instead of stretching the line', () => {
    const mapped = mapPlayerCapLyrics({
        lyrics: [
            { index: 0, play_time: 0, text: 'hello', text_detailed: {} },
            { index: 1, play_time: 20, text: 'later', text_detailed: {} },
        ],
    });
    // readingCap = 5 * 0.5 + 2 = 4.5s, which is longer than the 3s snap window.
    assert.equal(mapped.lines[0].endTime, 4.5);
    assert.equal(mapped.lines[1].startTime, 20);
});

test('track identity and display helpers are stable', () => {
    assert.equal(buildTrackKey('SodaMusic', ' Song ', ' Artist '), 'playercap:sodamusic:Song|Artist');
    assert.equal(playerDisplayName('sodamusic'), '汽水音乐');
    assert.equal(sourceLabel('qqmusic'), 'hook · QQ 音乐');
    assert.equal(sourceLabel(''), 'hook');
});

test('cover parser accepts data URIs and bare base64, keeps remote URLs as fallback', () => {
    const dataUri = parseCover('data:image/png;base64,QUJD', '');
    assert.equal(dataUri.coverMime, 'image/png');
    assert.equal(dataUri.coverData, 'QUJD');
    assert.equal(dataUri.coverBytes, 3);
    const bare = parseCover('QUJD', 'https://example.test/cover.jpg');
    assert.equal(bare.coverMime, 'image/jpeg');
    assert.equal(bare.coverData, 'QUJD');
    assert.equal(bare.coverUrl, 'https://example.test/cover.jpg');
    const remote = parseCover('', 'https://example.test/cover.jpg');
    assert.equal(remote.coverData, '');
    assert.equal(remote.coverUrl, 'https://example.test/cover.jpg');
});

const makeSession = () => {
    const clock = { now: 1_000 };
    const session = new PlayerCapSession({ now: () => clock.now });
    return { session, clock };
};

const songInfo = (player, name, singer, title = `${name} - ${singer}`) => ({
    type: 'song_info_update', player, data: { name, singer, title, cover: '', cover_base64: '' },
});

const allLyrics = (player, data = {}) => ({ type: 'all_lyrics', player, data });

test('session reduces the normal Playing -> track -> lyrics -> clock sequence', () => {
    const { session, clock } = makeSession();
    const changes = [];
    session.on('change', change => changes.push(change));
    session.handleEvent({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
    session.handleEvent(songInfo('sodamusic', '晴天', '周杰伦'));
    const afterInfo = session.snapshot();
    assert.equal(afterInfo.track.name, '晴天');
    assert.equal(afterInfo.hasLyrics, false);
    assert.equal(afterInfo.lyricsPending, true);
    session.handleEvent(allLyrics('sodamusic', BASE_LYRICS));
    const afterLyrics = session.snapshot();
    assert.equal(afterLyrics.track.key, 'playercap:sodamusic:晴天|周杰伦');
    assert.equal(afterLyrics.hasLyrics, true);
    assert.equal(afterLyrics.lyricsPending, false);
    assert.equal(afterLyrics.durationMs, 269_000);
    assert.equal(afterLyrics.positionMs, 12_500);
    assert.equal(afterLyrics.status, 'playing');
    clock.now += 1_500;
    assert.equal(session.snapshot().positionMs, 14_000);
    assert.equal(session.lyricsEntry().lines.length, 2);
    assert.equal(session.lyricsEntry().wordLevel, true);
    assert.equal(session.lyricsEntry().trackKey, afterLyrics.track.key);
    assert.equal(session.lyricsEntry().source, 'hook · 汽水音乐');
    assert.ok(changes.some(change => change.lyricsChanged));
});

test('session handles SodaMusic sending all_lyrics before song_info on a song change', () => {
    const { session, clock } = makeSession();
    session.handleEvent({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
    session.handleEvent(songInfo('sodamusic', '旧歌', '旧歌手'));
    session.handleEvent(allLyrics('sodamusic', { ...BASE_LYRICS, title: '旧歌 - 旧歌手' }));
    const oldRevision = session.lyricsRevision;

    session.handleEvent(allLyrics('sodamusic', {
        ...BASE_LYRICS,
        title: '新歌 - 新歌手',
        duration: 180,
        position: 3,
        lyrics: [{ index: 0, play_time: 0, timestamp: 0, text: '新歌歌词', text_detailed: {} }],
    }));
    // Soda's early payload is already usable provisionally.
    assert.equal(session.snapshot().track.name, '新歌 - 新歌手');
    assert.equal(session.snapshot().hasLyrics, true);
    assert.equal(session.lyricsEntry().lines[0].fullText, '新歌歌词');
    assert.equal(session.snapshot().durationMs, 180_000);

    clock.now += 10;
    session.handleEvent(songInfo('sodamusic', '新歌', '新歌手'));
    const snapshot = session.snapshot();
    assert.equal(snapshot.track.name, '新歌');
    assert.equal(snapshot.track.artist, '新歌手');
    assert.equal(snapshot.track.key, 'playercap:sodamusic:新歌|新歌手');
    assert.equal(snapshot.hasLyrics, true);
    assert.equal(snapshot.lyricsPending, false);
    assert.equal(snapshot.pureMusic, false);
    assert.equal(snapshot.durationMs, 180_000);
    assert.equal(snapshot.positionMs, 3_010);
    assert.equal(session.lyricsEntry().trackKey, snapshot.track.key);
    assert.equal(session.lyricsEntry().lines[0].text, undefined);
    assert.equal(session.lyricsEntry().lines[0].fullText, '新歌歌词');
    assert.ok(session.lyricsRevision > oldRevision);
});

test('session keeps pure-music all_lyrics across the following song_info rekey', () => {
    const { session } = makeSession();
    session.handleEvent({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
    session.handleEvent(allLyrics('sodamusic', { title: '纯音乐 - 作者', duration: 90, position: 4, count: 0, lyrics: [] }));
    assert.equal(session.snapshot().pureMusic, true);
    assert.equal(session.snapshot().hasLyrics, false);
    session.handleEvent(songInfo('sodamusic', '纯音乐', '作者'));
    const snapshot = session.snapshot();
    assert.equal(snapshot.track.key, 'playercap:sodamusic:纯音乐|作者');
    assert.equal(snapshot.pureMusic, true);
    assert.equal(snapshot.hasLyrics, false);
    assert.equal(snapshot.lyricsPending, false);
    assert.equal(snapshot.durationMs, 90_000);
    assert.equal(snapshot.positionMs, 4_000);
});

test('session never keeps the previous song lyrics when a new song_info has no lyrics yet', () => {
    const { session, clock } = makeSession();
    session.handleEvent({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
    session.handleEvent(songInfo('sodamusic', '晴天', '周杰伦'));
    session.handleEvent(allLyrics('sodamusic', BASE_LYRICS));
    session.handleEvent(songInfo('sodamusic', '夜曲', '周杰伦'));
    let snapshot = session.snapshot();
    assert.equal(snapshot.track.name, '夜曲');
    assert.equal(snapshot.hasLyrics, false);
    assert.equal(snapshot.pureMusic, false);
    assert.equal(snapshot.lyricsPending, true);
    assert.equal(snapshot.durationMs, 0);
    assert.equal(session.lyricsEntry().lines.length, 0);
    assert.equal(session.lyricsEntry().trackKey, 'playercap:sodamusic:夜曲|周杰伦');

    clock.now += 2_499;
    assert.equal(session.snapshot().lyricsPending, true);
    clock.now += 1;
    snapshot = session.snapshot();
    assert.equal(snapshot.lyricsPending, false);
    assert.equal(snapshot.hasLyrics, false);
});

test('session turns count=0 all_lyrics into a final instrumental state', () => {
    const { session } = makeSession();
    session.handleEvent({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
    session.handleEvent(songInfo('sodamusic', '晴天', '周杰伦'));
    session.handleEvent(allLyrics('sodamusic', { ...BASE_LYRICS, lyrics: [], count: 0 }));
    const snapshot = session.snapshot();
    assert.equal(snapshot.hasLyrics, false);
    assert.equal(snapshot.pureMusic, true);
    assert.equal(snapshot.lyricsPending, false);
});

test('lyric_update re-anchors, pause freezes and playback_resume handles a seek', () => {
    const { session, clock } = makeSession();
    session.handleEvent({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
    session.handleEvent(songInfo('sodamusic', '晴天', '周杰伦'));
    session.handleEvent(allLyrics('sodamusic', BASE_LYRICS));
    clock.now += 1_000;
    session.handleEvent({ type: 'lyric_update', player: 'sodamusic', data: { position: 33.5, index: 2 } });
    assert.equal(session.snapshot().positionMs, 33_500);
    clock.now += 1_250;
    assert.equal(session.snapshot().positionMs, 34_750);
    session.handleEvent({ type: 'playback_pause', player: 'sodamusic', data: { position: 35.25 } });
    assert.equal(session.snapshot().status, 'paused');
    clock.now += 8_000;
    assert.equal(session.snapshot().positionMs, 35_250);
    const change = session.handleEvent({ type: 'playback_resume', player: 'sodamusic', data: { position: 20 } });
    assert.equal(change.forceClock, true);
    assert.equal(session.snapshot().status, 'playing');
    assert.equal(session.snapshot().positionMs, 20_000);
    clock.now += 500;
    assert.equal(session.snapshot().positionMs, 20_500);
    assert.equal(session.snapshot().positionMs <= session.snapshot().durationMs, true);
});

test('session emits lyric_idle without dropping the track and resets fully on player loss', () => {
    const { session, clock } = makeSession();
    session.handleEvent({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
    session.handleEvent(songInfo('sodamusic', '晴天', '周杰伦'));
    session.handleEvent(allLyrics('sodamusic', BASE_LYRICS));
    const beforeIdle = session.lyricsRevision;
    session.handleEvent({ type: 'lyric_idle', player: 'sodamusic', data: {} });
    assert.ok(session.lyricsRevision > beforeIdle);
    assert.equal(session.snapshot().hasLyrics, false);
    assert.equal(session.snapshot().track.name, '晴天');
    const reset = session.reset(clock.now);
    assert.equal(reset.changed, true);
    assert.equal(reset.trackChanged, true);
    assert.equal(reset.lyricsChanged, true);
    const snapshot = session.snapshot();
    assert.equal(snapshot.track, null);
    assert.equal(snapshot.hasLyrics, false);
    assert.equal(snapshot.status, 'idle');
    assert.equal(snapshot.positionMs, 0);
    const secondReset = session.reset(clock.now);
    assert.equal(secondReset.changed, false);
});

test('player_switch and player_clear discard the previous player content', () => {
    const { session } = makeSession();
    session.handleEvent({ type: 'status_update', player: 'qqmusic', data: { status: 'playing' } });
    session.handleEvent(songInfo('qqmusic', '晴天', '周杰伦'));
    session.handleEvent(allLyrics('qqmusic', BASE_LYRICS));
    session.handleEvent({ type: 'player_switch', player: 'sodamusic', data: { from: 'qqmusic', to: 'sodamusic' } });
    assert.equal(session.snapshot().track, null);
    assert.equal(session.player, 'sodamusic');
    session.handleEvent({ type: 'player_clear', player: '', data: {} });
    assert.equal(session.player, '');
    assert.equal(session.snapshot().track, null);
});

test('two-stage cover updates keep the track key and report the cover change', () => {
    const { session, clock } = makeSession();
    session.handleEvent({ type: 'status_update', player: 'sodamusic', data: { status: 'playing' } });
    session.handleEvent({
        type: 'song_info_update',
        player: 'sodamusic',
        data: { name: '晴天', singer: '周杰伦', title: '晴天 - 周杰伦', cover: 'https://example.test/a.jpg', cover_base64: '' },
    });
    const key = session.snapshot().track.key;
    assert.equal(session.snapshot().track.coverUrl, 'https://example.test/a.jpg');
    assert.equal(session.snapshot().track.coverData, '');
    clock.now += 100;
    const change = session.handleEvent({
        type: 'song_info_update',
        player: 'sodamusic',
        data: { name: '晴天', singer: '周杰伦', title: '晴天 - 周杰伦', cover: '', cover_base64: 'data:image/png;base64,QUJD' },
    });
    assert.equal(change.coverChanged, true);
    const snapshot = session.snapshot();
    assert.equal(snapshot.track.key, key);
    assert.equal(snapshot.track.coverMime, 'image/png');
    assert.equal(snapshot.track.coverData, 'QUJD');
    assert.equal(snapshot.track.coverBytes, 3);

    // A later info refresh without base64 must not drop the received cover.
    session.handleEvent(songInfo('sodamusic', '晴天', '周杰伦'));
    const kept = session.snapshot().track;
    assert.equal(kept.coverData, 'QUJD');
    assert.equal(kept.coverMime, 'image/png');
});
