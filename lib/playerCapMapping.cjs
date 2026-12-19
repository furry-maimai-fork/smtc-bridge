'use strict';

// Pure mapping from PlayerCap hook payloads to the lyric lines Folia's
// `lyrics.transform` hook accepts. PlayerCap's play_time already includes the
// player's configured lyric offset, so it is the default time basis here.

const INTERLUDE_GAP_SEC = 3;
const LAST_LINE_FALLBACK_SEC = 5;

const PLAYER_NAMES = {
    wesing: '全民K歌',
    cloudmusicv3: '网易云音乐',
    qqmusic: 'QQ 音乐',
    kugou: '酷狗音乐',
    sodamusic: '汽水音乐',
    applemusic: 'Apple Music',
    spotify: 'Spotify',
    kuwo: '酷我音乐',
    coolradio: 'COOL Radio',
};

const finiteNumber = (value) => {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
};

const cleanText = value => (typeof value === 'string' ? value.trim() : '');

const playerDisplayName = (player) => {
    const key = cleanText(player).toLowerCase();
    return PLAYER_NAMES[key] || cleanText(player);
};

const sourceLabel = (player) => {
    const name = playerDisplayName(player);
    return name ? `hook · ${name}` : 'hook';
};

const buildTrackKey = (player, name, singer) => {
    const source = cleanText(player).toLowerCase() || 'playercap';
    return `playercap:${source}:${cleanText(name)}|${cleanText(singer)}`;
};

// play_time is PlayerCap's display start (raw timestamp plus the player's
// offset). Fall back to timestamp for older payloads that lack play_time.
const fieldTime = (value) => {
    if (!value || typeof value !== 'object') return 0;
    const playTime = finiteNumber(value.play_time);
    if (playTime !== null) return playTime;
    return finiteNumber(value.timestamp) ?? 0;
};

const readWords = (detailed) => {
    if (!detailed || typeof detailed !== 'object' || !Array.isArray(detailed.words)) return [];
    const words = [];
    for (const item of detailed.words) {
        if (!item || typeof item !== 'object') continue;
        const start = fieldTime(item);
        const duration = Math.max(0, finiteNumber(item.duration) ?? 0);
        words.push({
            text: typeof item.text === 'string' ? item.text : String(item.text ?? ''),
            startTime: start,
            endTime: start + duration,
        });
    }
    return words;
};

/**
 * Map one `all_lyrics` payload. Times stay on PlayerCap's play_time basis.
 * Line starts are made monotonic in the same way as Folia's PlayerCap mapping:
 * a line may not start before the previous line's last timed word has ended.
 */
const mapPlayerCapLyrics = (data) => {
    const rows = Array.isArray(data?.lyrics) ? data.lyrics : [];
    const detailsByIndex = new Map();
    if (Array.isArray(data?.lyrics_detailed)) {
        for (const detail of data.lyrics_detailed) {
            if (!detail || typeof detail !== 'object') continue;
            const index = Number(detail.lyric_index);
            if (Number.isInteger(index) && index >= 0) detailsByIndex.set(index, detail);
        }
    }

    const usable = rows.filter((line) => {
        if (!line || typeof line !== 'object') return false;
        const index = Number(line.index);
        return Number.isInteger(index) && index >= 0;
    });

    const prepared = [];
    let previousContentEnd = Number.NEGATIVE_INFINITY;
    for (const line of usable) {
        const index = Number(line.index);
        const inlineDetail = line.text_detailed && Array.isArray(line.text_detailed.words)
            ? line.text_detailed
            : null;
        const detail = inlineDetail || detailsByIndex.get(index) || null;
        const words = readWords(detail);
        const startTime = Math.max(fieldTime(line), previousContentEnd);
        const text = typeof line.text === 'string' ? line.text : String(line.text ?? '');
        const contentEnd = words.length
            ? words.reduce((end, word) => Math.max(end, word.endTime), startTime)
            : startTime;
        previousContentEnd = contentEnd;
        prepared.push({ line, text, words, startTime });
    }

    const lines = [];
    let wordLevel = false;
    for (let index = 0; index < prepared.length; index += 1) {
        const { line, text, words, startTime } = prepared[index];
        const nextStart = prepared[index + 1]?.startTime;
        let rawEnd;
        if (words.length) {
            rawEnd = words.reduce((end, word) => Math.max(end, word.endTime), startTime);
        } else if (nextStart === undefined) {
            rawEnd = startTime + LAST_LINE_FALLBACK_SEC;
        } else {
            const gap = nextStart - startTime;
            const readingCap = text.length * 0.5 + 2;
            rawEnd = gap > readingCap && gap > 5 ? startTime + readingCap : nextStart;
        }

        let endTime;
        if (nextStart === undefined) endTime = rawEnd;
        else if (rawEnd >= nextStart || nextStart - rawEnd <= INTERLUDE_GAP_SEC) endTime = nextStart;
        else endTime = rawEnd;
        if (endTime < startTime) endTime = startTime;

        if (words.length) wordLevel = true;
        const mapped = {
            fullText: text,
            startTime,
            endTime,
            words: words.length
                ? words.map(word => ({ ...word }))
                : [{ text, startTime, endTime }],
        };
        const translation = cleanText(line.sub_text);
        if (translation) mapped.translation = translation;
        const romanization = cleanText(line.roma_text);
        if (romanization) mapped.romanization = romanization;
        lines.push(mapped);
    }

    return {
        lines,
        wordLevel,
        lineCount: lines.length,
        pureMusic: lines.length === 0,
    };
};

module.exports = {
    PLAYER_NAMES,
    buildTrackKey,
    cleanText,
    fieldTime,
    mapPlayerCapLyrics,
    playerDisplayName,
    sourceLabel,
};
