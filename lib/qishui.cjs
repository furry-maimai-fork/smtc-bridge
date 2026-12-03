'use strict';

// lib/qishui.cjs
// Qishui (汽水音乐) public lyric source, ported from Folia-Lite's QishuiSource.
// It uses the car protocol's anonymous reads: /search/ to find tracks and
// /media/mget/ (through the vendored client's `lyrics` operation) to read
// KRC/LRC. No Qishui account is needed.

const {
    createQishuiApi,
    createQishuiDeviceId,
    isQishuiDeviceId,
} = require('./vendor/qishui/index.cjs');

const SEARCH_LIMIT = 12;
const LYRIC_CACHE_LIMIT = 24;
const DEVICE_STORAGE_KEY = 'qishuiDeviceId';

const decodeEntities = value => String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#10;|&#x0A;/gi, '\n')
    .replace(/&#13;|&#x0D;/gi, '\r');

const toNumber = (value, fallback = 0) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
};

const cleanText = value => decodeEntities(value).replace(/\u0000/g, '').replace(/\uFEFF/g, '').replace(/\r/g, '').trim();

const parseKrc = (raw, translationRaw = '') => {
    if (!raw || !raw.trim()) return [];
    const lines = [];
    const linePattern = /^\[(\d+),(\d+)\](.*)$/;
    for (const sourceLine of raw.replace(/\uFEFF/g, '').split('\n')) {
        const line = sourceLine.trim();
        const head = line.match(linePattern);
        if (!head) continue;
        const lineStart = toNumber(head[1], NaN);
        const lineDuration = toNumber(head[2], 0);
        if (!Number.isFinite(lineStart)) continue;
        const body = head[3];
        const tagPattern = /[<(](\d+),(\d+)(?:,\d+)?[>)]/g;
        const tags = [...body.matchAll(tagPattern)];
        if (tags.length === 0) continue;
        const words = [];
        let fullText = '';
        for (let index = 0; index < tags.length; index += 1) {
            const tag = tags[index];
            const offset = toNumber(tag[1], 0);
            const duration = toNumber(tag[2], 0);
            const textStart = tag.index + tag[0].length;
            const textEnd = index + 1 < tags.length ? tags[index + 1].index : body.length;
            if (textStart > textEnd) continue;
            const text = cleanText(body.slice(textStart, textEnd));
            if (!text) continue;
            const start = lineStart + offset;
            words.push({ text, startTime: start, endTime: start + Math.max(duration, 60) });
            fullText += text;
        }
        if (!words.length || !fullText.trim()) continue;
        const lastWordEnd = words[words.length - 1].endTime;
        const end = lineStart + Math.max(lineDuration, lastWordEnd - lineStart, 500);
        lines.push({ fullText: fullText.trim(), startTime: lineStart, endTime: end, words });
    }
    if (!lines.length) return [];
    const translations = parseLrc(translationRaw);
    return lines.map(line => {
        const translated = translations.find(item => Math.abs(item.startTime - line.startTime) < 1000);
        return {
            fullText: line.fullText,
            startTime: line.startTime / 1000,
            endTime: line.endTime / 1000,
            words: line.words.map(word => ({
                text: word.text,
                startTime: word.startTime / 1000,
                endTime: word.endTime / 1000,
            })),
            ...(translated ? { translation: translated.fullText } : {}),
        };
    });
};

const parseLrc = (raw) => {
    if (!raw || !raw.trim()) return [];
    const pending = [];
    const timePattern = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    for (const sourceLine of raw.replace(/\uFEFF/g, '').split('\n')) {
        const line = sourceLine.trim();
        if (!line) continue;
        const stamps = [];
        let contentStart = 0;
        let match;
        timePattern.lastIndex = 0;
        while ((match = timePattern.exec(line)) !== null) {
            const minutes = toNumber(match[1], 0);
            const seconds = toNumber(match[2], 0);
            const fraction = match[3] ? toNumber(match[3].padEnd(3, '0').slice(0, 3), 0) : 0;
            stamps.push((minutes * 60 + seconds) * 1000 + fraction);
            contentStart = match.index + match[0].length;
        }
        if (!stamps.length) continue;
        const text = cleanText(line.slice(contentStart));
        if (!text) continue;
        for (const stamp of stamps) pending.push({ startTime: stamp, fullText: text });
    }
    pending.sort((left, right) => left.startTime - right.startTime);
    return pending.map((item, index, array) => {
        const next = array[index + 1]?.startTime;
        const endTime = next !== undefined ? next : item.startTime + 5000;
        return {
            fullText: item.fullText,
            startTime: item.startTime / 1000,
            endTime: Math.max(item.startTime + 500, endTime) / 1000,
            words: [{ text: item.fullText, startTime: item.startTime / 1000, endTime: Math.max(item.startTime + 500, endTime) / 1000 }],
        };
    });
};

const parseLyricInfo = (info) => {
    const lyric = info?.lyric_entity;
    if (!lyric) return { lines: [], wordByWord: false };
    const content = String(lyric.content || '');
    if (!content.trim()) return { lines: [], wordByWord: false };
    const isKrc = lyric.type === 'krc' || content.includes('<') || content.includes('>');
    let lines = isKrc ? parseKrc(content) : parseLrc(content);
    if (!lines.length && isKrc) lines = parseLrc(content);
    if (!lines.length) return { lines: [], wordByWord: false };

    const translations = info.lang_translations;
    if (translations && typeof translations === 'object') {
        const entry = translations['zh-CN'] || translations['ZH-HANS-CN'] || Object.values(translations)[0];
        if (entry?.content) {
            const translated = entry.type === 'krc' || String(entry.content).includes('<')
                ? parseKrc(String(entry.content))
                : parseLrc(String(entry.content));
            if (translated.length) {
                for (const line of lines) {
                    const found = translated.find(item => Math.abs(item.startTime - line.startTime) < 1);
                    if (found && !line.translation) line.translation = found.fullText;
                }
            }
        }
    }
    return { lines, wordByWord: lines.some(line => line.words.length > 1) };
};

class QishuiLyrics {
    constructor({ api, log }) {
        this.api = api;
        this.log = log;
        this.client = null;
        this.ready = null;
        this.lyricCache = new Map();
    }

    async readDeviceId() {
        try {
            const stored = await this.api.storage.get(DEVICE_STORAGE_KEY);
            if (isQishuiDeviceId(stored)) return stored;
        } catch { /* no filesystem.data permission, or first run */ }
        const created = createQishuiDeviceId();
        try { await this.api.storage.set(DEVICE_STORAGE_KEY, created); } catch { /* in-memory only */ }
        return created;
    }

    async ensure() {
        if (this.client) return this.client;
        if (this.ready) return this.ready;
        this.ready = (async () => {
            const deviceId = await this.readDeviceId();
            const sessions = {
                deviceId,
                revision: 0,
                get: () => null,
                set: () => {},
                clear: () => {},
            };
            this.client = createQishuiApi({
                deviceId,
                sessions,
                fetch: globalThis.fetch,
                log: message => this.log.info('[Qishui]', message),
                warn: message => this.log.warn('[Qishui]', message),
            });
            return this.client;
        })();
        try {
            return await this.ready;
        } finally {
            this.ready = null;
        }
    }

    async search(query) {
        if (!query || !query.trim()) return { ok: true, items: [] };
        try {
            const client = await this.ensure();
            const result = await client.request('search', { query: query.trim(), limit: SEARCH_LIMIT, offset: 0 });
            if (!result.ok) return { ok: false, error: result.error };
            const items = Array.isArray(result.data?.items) ? result.data.items : [];
            const candidates = [];
            for (const item of items) {
                const base = item?.base_info;
                if (!base) continue;
                const id = String(base.id || '');
                if (!/^\d{1,30}$/.test(id)) continue;
                const related = item.related_info;
                const artists = Array.isArray(related?.artist_links)
                    ? related.artist_links.map(link => cleanText(link?.name)).filter(Boolean)
                    : [];
                const title = cleanText(base.name);
                if (!title) continue;
                candidates.push({
                    id,
                    title,
                    artist: artists.join(' / '),
                    album: cleanText(related?.album_link?.name),
                    durationMs: Math.max(0, toNumber(base.duration_ms, 0)),
                });
            }
            return { ok: true, items: candidates };
        } catch (error) {
            this.log.warn('[Qishui] search failed.', error);
            return { ok: false, error: { code: 'failed', message: error?.message || String(error) } };
        }
    }

    async lyrics(id) {
        const trackId = String(id || '');
        if (!/^\d{1,30}$/.test(trackId)) return { ok: false, reason: 'bad-id' };
        if (this.lyricCache.has(trackId)) return this.lyricCache.get(trackId);
        try {
            const client = await this.ensure();
            const result = await client.request('lyrics', { id: trackId });
            if (!result.ok) return { ok: false, reason: 'request-failed', error: result.error };
            const parsed = parseLyricInfo(result.data);
            if (!parsed.lines.length) return { ok: false, reason: 'no-lyrics' };
            if (this.lyricCache.size >= LYRIC_CACHE_LIMIT) {
                const oldest = this.lyricCache.keys().next().value;
                if (oldest) this.lyricCache.delete(oldest);
            }
            this.lyricCache.set(trackId, { ok: true, ...parsed });
            return { ok: true, ...parsed };
        } catch (error) {
            this.log.warn('[Qishui] lyrics failed.', error);
            return { ok: false, reason: 'failed', error: { code: 'failed', message: error?.message || String(error) } };
        }
    }
}

module.exports = { QishuiLyrics, parseKrc, parseLrc, parseLyricInfo };
