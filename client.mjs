// client.mjs
// Folia side of the system media bridge: settings, status/control commands,
// lyric matching and the lyrics-tools player panel. The main entry owns the
// platform reader (SMTC on Windows, MPRIS on Linux, AppleScript on macOS) and
// the Stage API; this file matches the displayed Stage track against Folia's
// online sources and supplies the lines through `lyrics.transform` +
// `lyrics.refresh()`.

import { createLyricsPanel } from './panel.mjs';

const PROVIDER_LABELS = {
    auto: '自动（按可用音源）',
    netease: '网易云音乐',
    qq: 'QQ 音乐',
    kugou: '酷狗音乐',
};

const LYRIC_CACHE_LIMIT = 40;
const SEARCH_TIMEOUT_MS = 8000;
const MIN_SCORE = 70;
const MIN_QISHUI_SCORE = 45;

const clean = value => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');

const normalize = (value) => {
    const text = clean(value)
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\u3000\s]+/g, ' ')
        .replace(/[“”"'’‘`]/g, '')
        .replace(/[（(【\[].*?[）)】\]]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return text;
};

const cacheKeyOf = (title, artist) => `${normalize(title)}|${normalize(artist)}`;

const primaryArtist = (artist) => clean(artist).split(/\s*\/\s*/)[0] || clean(artist);

const scoreCandidate = (candidate, queryTitle, queryArtist, queryDurationMs) => {
    const title = normalize(candidate?.title);
    const artist = normalize(candidate?.artist);
    const wantedTitle = normalize(queryTitle);
    const wantedArtist = normalize(queryArtist);
    let score = 0;

    if (title && wantedTitle) {
        if (title === wantedTitle) score += 100;
        else if (title.includes(wantedTitle) || wantedTitle.includes(title)) score += 60;
    }
    if (artist && wantedArtist) {
        if (artist === wantedArtist) score += 35;
        else if (artist.includes(wantedArtist) || wantedArtist.includes(artist)) score += 18;
        else score -= 30;
    }
    if (queryDurationMs > 0 && candidate?.durationMs > 0) {
        const diff = Math.abs(candidate.durationMs - queryDurationMs);
        if (diff <= 2000) score += 20;
        else if (diff <= 5000) score += 10;
        else if (diff > 12000) score -= 15;
    }
    return score;
};

const withAbort = async (ms, run) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
        return await run(controller.signal);
    } finally {
        clearTimeout(timer);
    }
};

const formatDuration = (ms) => {
    const total = Math.max(0, Math.round(Number(ms) || 0) / 1000);
    const minutes = Math.floor(total / 60);
    const seconds = Math.floor(total % 60).toString().padStart(2, '0');
    return `${minutes}:${seconds}`;
};

const truncate = (value, max) => {
    const text = clean(value);
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

export default function activate(folium) {
    const log = folium.log;
    const isMainContext = folium.env?.context !== 'export';
    if (!isMainContext) return;

    const section = folium.registries.settingsSections.register({
        id: 'bridge',
        label: { 'zh-CN': '系统媒体桥', en: 'SMTC Bridge' },
        description: {
            'zh-CN': '读取 Windows / Linux / macOS 的系统媒体会话（SMTC / MPRIS / AppleScript），通过 Folia 的 Stage API 显示曲目、封面、进度和歌词。先在「连接与集成 → 舞台模式」开启 Stage API，再从首页进入舞台。',
            en: 'Reads the Windows / Linux / macOS system media session (SMTC / MPRIS / AppleScript) and drives Folia’s Stage API. Turn on Stage mode (Stage API source) first, then open the Stage from home.',
        },
        settings: [
            {
                key: 'enabled',
                type: 'boolean',
                label: { 'zh-CN': '启用桥接', en: 'Enable bridge' },
                description: { 'zh-CN': '关掉后不再向舞台推送任何内容。', en: 'Stops pushing to the Stage.' },
                defaultValue: true,
            },
            {
                key: 'matchLyrics',
                type: 'boolean',
                label: { 'zh-CN': '自动匹配歌词', en: 'Match lyrics automatically' },
                description: {
                    'zh-CN': '用 Folia 已启用的在线音源按歌名/歌手搜索并取歌词；关掉后舞台上只有曲目和封面。',
                    en: 'Search the host’s online sources by title/artist. Off leaves the Stage with the track and cover only.',
                },
                defaultValue: true,
            },
            {
                key: 'provider',
                type: 'select',
                label: { 'zh-CN': '歌词来源', en: 'Lyrics source' },
                description: {
                    'zh-CN': '自动会依次尝试网易云、QQ、酷狗、汽水；QQ/酷狗搜索需要登录。',
                    en: 'Auto tries NetEase, QQ, Kugou and Qishui in order; QQ/Kugou search needs a signed-in account.',
                },
                defaultValue: 'auto',
                options: [
                    { value: 'auto', label: { 'zh-CN': '自动', en: 'Auto' } },
                    { value: 'netease', label: { 'zh-CN': '网易云音乐', en: 'NetEase Cloud Music' } },
                    { value: 'qq', label: { 'zh-CN': 'QQ 音乐', en: 'QQ Music' } },
                    { value: 'kugou', label: { 'zh-CN': '酷狗音乐', en: 'Kugou Music' } },
                    { value: 'qishui', label: { 'zh-CN': '汽水音乐', en: 'Qishui' } },
                ],
            },
            {
                key: 'spectrumEnabled',
                type: 'boolean',
                label: { 'zh-CN': '系统音频频谱（占位）', en: 'System-audio spectrum (placeholder)' },
                description: {
                    'zh-CN': '采集系统音频并驱动内置样式的频谱需要上游 Folia 开放写入接口；现在只保存开关，等 API 开放后接入。',
                    en: 'Feeding built-in visualizers needs an upstream Folia write API. For now this only stores the switch.',
                },
                defaultValue: false,
            },
            {
                key: 'spectrumGain',
                type: 'number',
                label: { 'zh-CN': '频谱增益', en: 'Spectrum gain' },
                description: {
                    'zh-CN': '将来采集系统音频时应用到频段/频谱的倍数（0.25–3）。',
                    en: 'Multiplier applied to captured system-audio bands/spectrum (0.25–3).',
                },
                defaultValue: 1,
                min: 0.25,
                max: 3,
                step: 0.05,
            },
        ],
    });

    const settings = () => section.settings.get();
    const values = { ...settings() };

    const disposers = [];
    const onDispose = (disposer) => {
        if (typeof disposer === 'function') disposers.push(disposer);
    };

    const statusSection = {
        currentTrack: null,
        currentStageSong: null,
        lastStatus: null,
        cache: new Map(),
        inFlight: new Set(),
        lastMatchKey: null,
    };

    const OFFSET_STORAGE_KEY = 'lyricOffsets';
    const OFFSET_MIN = -3;
    const OFFSET_MAX = 3;
    const offsets = new Map();
    let offsetSaveTimer = null;

    const clampOffset = value => Math.min(OFFSET_MAX, Math.max(OFFSET_MIN, Math.round(Number(value) * 20) / 20));

    const refreshLyricsSafely = () => {
        try {
            folium.lyrics.refresh();
        } catch (error) {
            if (!String(error?.message || error).includes('lyrics-unavailable-in-main-context')) {
                log.warn('[Lyrics] refresh failed.', error);
            }
        }
    };

    const getOffsetSec = (song) => {
        if (!song) return 0;
        return offsets.get(cacheKeyOf(song.title, song.artist)) || 0;
    };

    const scheduleSaveOffsets = () => {
        if (offsetSaveTimer) clearTimeout(offsetSaveTimer);
        offsetSaveTimer = setTimeout(() => {
            offsetSaveTimer = null;
            const stored = {};
            for (const [key, value] of offsets) stored[key] = value;
            try {
                void folium.storage.set(OFFSET_STORAGE_KEY, stored).catch(error => {
                    log.warn('[Lyrics] could not save delays.', error);
                });
            } catch { /* storage unavailable */ }
        }, 350);
        offsetSaveTimer.unref?.();
    };

    const setOffsetSec = (song, value) => {
        if (!song) return 0;
        const key = cacheKeyOf(song.title, song.artist);
        const offset = clampOffset(value);
        if (offset === 0) offsets.delete(key);
        else offsets.set(key, offset);
        if (offsets.size > 200) {
            const oldest = offsets.keys().next().value;
            if (oldest) offsets.delete(oldest);
        }
        scheduleSaveOffsets();
        refreshLyricsSafely();
        return offset;
    };

    const shiftLyricLines = (lines, offsetSec) => {
        if (!offsetSec || !Array.isArray(lines)) return lines;
        return lines.map(line => {
            const startTime = Math.max(0, line.startTime + offsetSec);
            const endTime = Math.max(startTime + 0.001, line.endTime + offsetSec);
            return {
                ...line,
                startTime,
                endTime,
                ...(Array.isArray(line.words) ? {
                    words: line.words.map(word => ({
                        ...word,
                        startTime: Math.max(0, word.startTime + offsetSec),
                        endTime: Math.max(0, word.endTime + offsetSec),
                    })),
                } : {}),
            };
        });
    };

    const applyManualLyrics = (song, entry) => {
        if (!song || !entry?.lines?.length) return false;
        const key = cacheKeyOf(song.title, song.artist);
        if (statusSection.cache.size >= LYRIC_CACHE_LIMIT) {
            const oldest = statusSection.cache.keys().next().value;
            if (oldest) statusSection.cache.delete(oldest);
        }
        statusSection.cache.set(key, { ...entry, manual: true });
        statusSection.lastMatchKey = key;
        refreshLyricsSafely();
        log.info('[Lyrics] manual lyrics applied.', { key, provider: entry.providerId, lines: entry.lines.length });
        return true;
    };

    const rematchAuto = async (song) => {
        if (!song) return;
        const key = cacheKeyOf(song.title, song.artist);
        statusSection.cache.delete(key);
        statusSection.lastMatchKey = null;
        const stageSong = statusSection.currentStageSong;
        if (stageSong) await maybeMatch(stageSong);
    };

    const loadOffsets = async () => {
        try {
            const stored = await folium.storage.get(OFFSET_STORAGE_KEY);
            if (stored && typeof stored === 'object') {
                for (const [key, value] of Object.entries(stored)) {
                    const offset = Number(value);
                    if (Number.isFinite(offset)) offsets.set(key, clampOffset(offset));
                }
            }
        } catch { /* no filesystem.data, or first run */ }
        if (statusSection.currentStageSong) refreshLyricsSafely();
    };
    void loadOffsets();

    const pushEnabled = () => {
        try {
            void folium.rpc.call('set-enabled', Boolean(values.enabled)).catch(() => {});
        } catch { /* older host without rpc? */ }
    };

    const pushSpectrumOptions = () => {
        try {
            void folium.rpc.call('set-spectrum-options', {
                enabled: Boolean(values.spectrumEnabled),
                gain: Number(values.spectrumGain) || 1,
            }).catch(() => {});
        } catch { /* older host without rpc? */ }
    };

    const stringSimilarity = (left, right) => {
        const a = normalize(left);
        const b = normalize(right);
        if (!a || !b) return 0;
        if (a === b) return 1;
        if (a.includes(b) || b.includes(a)) {
            return Math.min(a.length, b.length) / Math.max(a.length, b.length);
        }
        const setA = new Set([...a]);
        const setB = new Set([...b]);
        let shared = 0;
        for (const ch of setA) if (setB.has(ch)) shared += 1;
        const union = setA.size + setB.size - shared;
        return union > 0 ? shared / union : 0;
    };

    const artistSimilarity = (left, right) => {
        const split = value => normalize(value)
            .split(/\s*(?:\/|&|,|、|feat\.?|ft\.?|featuring|和)\s*/)
            .filter(Boolean);
        const a = split(left);
        const b = split(right);
        if (a.length === 0) return 1;
        if (b.length === 0) return 0;
        let best = 0;
        for (const one of a) {
            for (const other of b) {
                best = Math.max(best, stringSimilarity(one, other));
            }
        }
        return best;
    };

    const qishuiDurationMultiplier = (targetMs, candidateMs) => {
        if (!targetMs || !candidateMs) return 0.9;
        const diff = Math.abs(targetMs - candidateMs);
        const normal = diff <= 1000 ? 1 : diff <= 3000 ? 0.95 : diff <= 5000 ? 0.75 : diff <= 10000 ? 0.35 : 0.1;
        return Math.max(0.85, normal);
    };

    const scoreQishui = (candidate, title, artist, durationMs) => {
        const targetTitle = normalize(title);
        const candidateTitle = normalize(candidate.title);
        if (!targetTitle || !candidateTitle) return { score: 0, accept: false };
        const titleContained = targetTitle.includes(candidateTitle);
        const rawTitle = stringSimilarity(targetTitle, candidateTitle);
        const titleSim = titleContained ? Math.max(rawTitle, 0.85) : rawTitle;
        const artistSim = artist ? artistSimilarity(artist, candidate.artist) : 1;
        const titleMatched = titleSim >= 0.35;
        const artistMatched = !artist || artistSim >= 0.5;
        let identity = titleSim * 45 + artistSim * 25 + 30;
        if (titleMatched && artistMatched) identity = Math.max(identity, 95);
        if (!titleMatched || !artistMatched) identity = Math.min(identity, 74);
        const score = Math.round(Math.min(100, Math.max(0, identity * qishuiDurationMultiplier(durationMs, candidate.durationMs))));
        const accept = titleMatched && artistMatched && (titleContained || titleSim >= 0.5) && score >= MIN_QISHUI_SCORE;
        return { score, accept };
    };

    const matchQishui = async (title, artist, durationMs) => {
        const queries = [`${title} ${primaryArtist(artist)}`.trim(), title].filter((value, index, all) => value && all.indexOf(value) === index);
        for (const query of queries) {
            let result;
            try {
                result = await folium.rpc.call('qishui-search', query);
            } catch (error) {
                log.info('[Lyrics] qishui search failed.', error?.message || String(error));
                continue;
            }
            if (!result?.ok || !Array.isArray(result.items) || result.items.length === 0) continue;
            const candidates = result.items
                .map(candidate => ({ ...candidate, ...scoreQishui(candidate, title, artist, durationMs) }))
                .filter(candidate => candidate.accept)
                .sort((left, right) => right.score - left.score)
                .slice(0, 3);
            for (const candidate of candidates) {
                let lyric;
                try {
                    lyric = await folium.rpc.call('qishui-lyrics', candidate.id);
                } catch (error) {
                    log.info('[Lyrics] qishui lyric read failed.', error?.message || String(error));
                    continue;
                }
                if (!lyric?.ok || !Array.isArray(lyric.lines) || lyric.lines.length === 0) continue;
                log.info('[Lyrics] matched Qishui', {
                    title: candidate.title,
                    artist: candidate.artist,
                    score: candidate.score,
                    lines: lyric.lines.length,
                    wordByWord: Boolean(lyric.wordByWord),
                });
                return {
                    lines: lyric.lines,
                    providerId: 'qishui',
                    sourceTitle: candidate.title,
                    sourceArtist: candidate.artist,
                    isWordByWord: Boolean(lyric.wordByWord),
                    at: Date.now(),
                };
            }
        }
        return null;
    };

    const matchSong = async (song) => {
        if (!song?.title) return null;
        const omniAvailable = Boolean(folium.omni) && (folium.host?.folium?.minor ?? 0) >= 7;
        const title = clean(song.title);
        const artist = clean(song.artist);
        const durationMs = Number(song.durationMs) || 0;
        const providerChoice = values.provider || 'auto';

        let providers;
        if (providerChoice === 'qishui') {
            providers = ['qishui'];
        } else {
            try {
                const available = omniAvailable
                    ? folium.omni
                        .listProviders()
                        .filter(provider => provider.configured !== false && provider.supports?.search && provider.supports?.lyrics)
                        .map(provider => provider.providerId)
                    : [];
                const wanted = providerChoice === 'auto' ? ['netease', 'qq', 'kugou'] : [providerChoice];
                providers = wanted.filter(id => available.includes(id));
                if (providerChoice === 'auto') providers.push('qishui');
            } catch (error) {
                log.warn('[Lyrics] could not list Folia sources.', error);
                if (providerChoice !== 'auto') return null;
                providers = ['qishui'];
            }
        }
        if (providers.length === 0) {
            log.warn('[Lyrics] no enabled Folia source can search lyrics.');
            return null;
        }

        for (const providerId of providers) {
            try {
                if (providerId === 'qishui') {
                    const matched = await matchQishui(title, artist, durationMs);
                    if (matched) return matched;
                    continue;
                }
                if (!omniAvailable) continue;
                const query = `${title} ${primaryArtist(artist)}`.trim();
                const page = await withAbort(SEARCH_TIMEOUT_MS, signal => (
                    folium.omni.searchSongs(query, { providerId, limit: 6, signal })
                ));
                const candidates = (page?.items ?? [])
                    .map(candidate => {
                        let duration = 0;
                        try {
                            duration = Number(folium.omni.describeSong(candidate)?.durationMs) || 0;
                        } catch { /* unknown duration is fine */ }
                        return { candidate, duration };
                    })
                    .map(entry => ({
                        ...entry,
                        score: scoreCandidate(
                            { title: entry.candidate.title, artist: entry.candidate.artist, durationMs: entry.duration },
                            title,
                            artist,
                            durationMs,
                        ),
                    }))
                    .sort((left, right) => right.score - left.score);

                const best = candidates[0];
                if (!best || best.score < MIN_SCORE) continue;
                const lyrics = await withAbort(SEARCH_TIMEOUT_MS, signal => (
                    folium.omni.getLyrics(best.candidate, { signal })
                ));
                if (!lyrics || lyrics.isPureMusic || !Array.isArray(lyrics.lines) || lyrics.lines.length === 0) {
                    continue;
                }
                log.info('[Lyrics] matched', {
                    providerId,
                    title: best.candidate.title,
                    artist: best.candidate.artist,
                    score: best.score,
                    lines: lyrics.lines.length,
                    wordByWord: Boolean(lyrics.isWordByWord),
                });
                return {
                    lines: lyrics.lines,
                    providerId,
                    sourceTitle: best.candidate.title,
                    sourceArtist: best.candidate.artist,
                    isWordByWord: Boolean(lyrics.isWordByWord),
                    at: Date.now(),
                };
            } catch (error) {
                if (error?.name === 'AbortError') {
                    log.warn(`[Lyrics] ${providerId} search timed out.`);
                } else {
                    log.info(`[Lyrics] ${providerId} did not answer with lyrics.`, error?.message || String(error));
                }
            }
        }
        return null;
    };

    const applyCachedLyrics = (song) => {
        if (!song || song.source !== 'stage') return false;
        const track = statusSection.currentTrack;
        if (track && cacheKeyOf(track.title, track.artist) !== cacheKeyOf(song.title, song.artist)) {
            return false;
        }
        const entry = statusSection.cache.get(cacheKeyOf(song.title, song.artist));
        if (!entry || entry.lines.length === 0) return false;
        return entry;
    };

    const maybeMatch = async (song) => {
        if (!values.matchLyrics || !song) return;
        if (song.source !== 'stage') return;
        const track = statusSection.currentTrack;
        if (!track) return;
        if (cacheKeyOf(track.title, track.artist) !== cacheKeyOf(song.title, song.artist)) return;

        const key = cacheKeyOf(song.title, song.artist);
        if (statusSection.cache.has(key) || statusSection.inFlight.has(key)) return;
        if (statusSection.lastMatchKey === key) return;
        statusSection.lastMatchKey = key;
        statusSection.inFlight.add(key);
        try {
            const match = await matchSong({
                title: track.title || song.title,
                artist: track.artist || song.artist,
                durationMs: track.durationMs,
            });
            if (!match) {
                log.info('[Lyrics] no match', { title: track.title, artist: track.artist });
                return;
            }
            if (statusSection.cache.size >= LYRIC_CACHE_LIMIT) {
                const oldest = statusSection.cache.keys().next().value;
                if (oldest) statusSection.cache.delete(oldest);
            }
            statusSection.cache.set(key, match);
            log.info('[Lyrics] cached; refreshing the stage lyrics.', { key, lines: match.lines.length });
            folium.lyrics.refresh();
        } catch (error) {
            log.warn('[Lyrics] match failed', error);
        } finally {
            statusSection.inFlight.delete(key);
        }
    };

    const syncStageSong = () => {
        const stageSong = statusSection.currentStageSong;
        if (!stageSong) return;
        const track = statusSection.currentTrack;
        if (!track) return;
        if (cacheKeyOf(track.title, track.artist) !== cacheKeyOf(stageSong.title, stageSong.artist)) return;
        void maybeMatch(stageSong);
    };

    onDispose(folium.rpc.on('track', (track) => {
        statusSection.currentTrack = track && typeof track === 'object' ? track : null;
        // The track may arrive before or after playback.songChanged for the Stage song.
        syncStageSong();
    }));

    onDispose(folium.rpc.on('status', (status) => {
        statusSection.lastStatus = status;
        if (status?.track) {
            const previous = statusSection.currentTrack;
            statusSection.currentTrack = status.track;
            if (!previous || cacheKeyOf(previous.title, previous.artist) !== cacheKeyOf(status.track.title, status.track.artist)) {
                syncStageSong();
            }
        }
    }));

    onDispose(folium.events.on('playback.songChanged', (event) => {
        const song = event?.song ?? null;
        if (!song || song.source !== 'stage') {
            statusSection.currentStageSong = null;
            return;
        }
        statusSection.currentStageSong = song;
        syncStageSong();
    }));

    onDispose(folium.events.on('lyrics.transform', (event) => {
        const song = event?.song;
        if (!song || song.source !== 'stage') return;
        const entry = applyCachedLyrics(song);
        if (entry) {
            event.lines = shiftLyricLines(entry.lines, getOffsetSec(song));
        }
    }));

    onDispose(section.settings.onChange(() => {
        Object.assign(values, section.settings.get());
        pushSpectrumOptions();
        if (!values.enabled) {
            pushEnabled();
            return;
        }
        pushEnabled();
        if (values.matchLyrics) {
            statusSection.lastMatchKey = null;
            syncStageSong();
            if (statusSection.currentStageSong) void maybeMatch(statusSection.currentStageSong);
        }
    }));

    const describeStatus = (status) => {
        if (!status || status.ok !== true) return '系统媒体桥：主进程还没有回应。';
        const media = status.media ?? status.smtc;
        const stage = status.stage;
        const clock = status.clockQuality === 'precise'
            ? '精确'
            : status.clockQuality === 'extrapolated'
                ? '外推'
                : status.clockQuality === 'paused'
                    ? '暂停'
                    : '未同步';
        const parts = [];
        if (media?.hasSession) {
            parts.push(`当前播放：${truncate(media.title || '?', 40)} — ${truncate(media.artist || '?', 30)}`);
            parts.push(`${media.source || '?'} · ${media.status} · ${formatDuration(media.positionMs)}/${formatDuration(media.durationMs)} · 时钟${clock}`);
        } else {
            parts.push('当前播放：没有其他播放器在播。');
        }
        parts.push(`舞台：${stage?.available ? '已连接' : '未连接'}${stage?.error ? `（${truncate(stage.error, 60)}）` : ''}`);
        if (status.spectrum) {
            const spectrum = status.spectrum;
            parts.push(`频谱：${spectrum.available ? '可用' : '占位（等待上游 API）'} · 增益 ${spectrum.gain}${spectrum.enabled ? ' · 开' : ' · 关'}`);
        }
        if (status.lastPush) {
            parts.push(`已推送：${truncate(status.lastPush.title, 30)} @ ${formatDuration(status.lastPush.positionMs)}`);
        }
        return parts.join(' | ');
    };

    const showStatus = async () => {
        try {
            const status = await folium.rpc.call('status');
            statusSection.lastStatus = status;
            if (status?.track) statusSection.currentTrack = status.track;
            folium.ui.toast(describeStatus(status), {
                type: status?.stage?.available ? 'info' : 'error',
                durationMs: 9000,
            });
            syncStageSong();
            return describeStatus(status);
        } catch (error) {
            folium.ui.toast(`系统媒体桥：取状态失败（${error?.message || error}）`, { type: 'error' });
            return 'status-failed';
        }
    };

    const lyricsPanel = createLyricsPanel({
        folium,
        state: statusSection,
        cacheKeyOf,
        getOffsetSec,
        setOffsetSec,
        applyManual: applyManualLyrics,
        rematchAuto,
        log,
    });
    if (folium.registries.playerPanelTabs) {
        const panelHandle = folium.registries.playerPanelTabs.register({
            id: 'lyrics-tools',
            label: { 'zh-CN': '歌词控制', en: 'Lyric controls' },
            icon: 'sliders-horizontal',
            order: 460,
            mount: lyricsPanel.mount,
        });
        onDispose(() => panelHandle.unregister());
    } else {
        log.warn('[Panel] playerPanelTabs is not available on this host.');
    }

    onDispose(folium.registries.commands.register({
        id: 'lyrics-panel',
        label: { 'zh-CN': '系统媒体桥：歌词控制', en: 'SMTC Bridge: lyric controls' },
        description: {
            'zh-CN': '打开歌词控制：本曲延迟调整、手动搜索歌词并应用。',
            en: 'Open lyric tools: per-track delay and manual lyric search.',
        },
        keywords: ['歌词', '延迟', '搜索', 'lyrics', 'delay', 'search'],
        run: () => {
            folium.ui.openPlayerPanel('lyrics-tools');
            return 'opened';
        },
    }));

    onDispose(folium.registries.commands.register({
        id: 'status',
        label: { 'zh-CN': '系统媒体桥：状态', en: 'SMTC Bridge: status' },
        description: { 'zh-CN': '查看当前系统播放曲目、时钟质量与 Stage 连接。', en: 'Show the current system track, clock quality and Stage connection.' },
        run: () => showStatus(),
    }));
    onDispose(folium.registries.commands.register({
        id: 'resync',
        label: { 'zh-CN': '系统媒体桥：重新推送', en: 'SMTC Bridge: resync' },
        description: { 'zh-CN': '重新读 Stage 连接文件并推送当前曲目。', en: 'Re-read the Stage connection and push the current track again.' },
        run: async () => {
            try {
                const status = await folium.rpc.call('resync');
                folium.ui.toast(describeStatus(status), { type: status?.stage?.available ? 'success' : 'error', durationMs: 7000 });
                return status;
            } catch (error) {
                folium.ui.toast(`重新推送失败：${error?.message || error}`, { type: 'error' });
                return 'resync-failed';
            }
        },
    }));
    onDispose(folium.registries.commands.register({
        id: 'rematch',
        label: { 'zh-CN': '系统媒体桥：重新匹配歌词', en: 'SMTC Bridge: rematch lyrics' },
        description: { 'zh-CN': '清掉当前这首的歌词缓存，重新搜索。', en: 'Drop the cached lyrics for the current track and search again.' },
        run: async () => {
            const song = statusSection.currentStageSong;
            if (!song) {
                folium.ui.toast('当前没有舞台歌曲。', { type: 'error' });
                return 'no-stage-song';
            }
            statusSection.cache.delete(cacheKeyOf(song.title, song.artist));
            statusSection.lastMatchKey = null;
            await maybeMatch(song);
            return 'rematched';
        },
    }));

    const control = async (action, label) => {
        try {
            const result = await folium.rpc.call('control', action);
            if (result?.ok) {
                folium.ui.toast(`${label}：已发送`, { type: 'success', durationMs: 2500 });
            } else {
                folium.ui.toast(`${label}：失败（${result?.reason || result?.message || 'unknown'}）`, { type: 'error' });
            }
            return result;
        } catch (error) {
            folium.ui.toast(`${label}：失败（${error?.message || error}）`, { type: 'error' });
            return 'control-failed';
        }
    };

    onDispose(folium.registries.commands.register({
        id: 'toggle',
        label: { 'zh-CN': '系统媒体桥：播放 / 暂停系统播放器', en: 'SMTC Bridge: play/pause the system player' },
        description: { 'zh-CN': '向系统播放器发 play/pause（不是 Folia 自己）。', en: 'Sends play/pause to the system player, not Folia.' },
        globalShortcut: true,
        run: () => control('toggle', '播放/暂停'),
    }));
    onDispose(folium.registries.commands.register({
        id: 'next',
        label: { 'zh-CN': '系统媒体桥：下一首（系统播放器）', en: 'SMTC Bridge: next (system player)' },
        description: { 'zh-CN': '向系统播放器发 skip next。', en: 'Sends skip-next to the system player.' },
        globalShortcut: true,
        run: () => control('next', '下一首'),
    }));
    onDispose(folium.registries.commands.register({
        id: 'previous',
        label: { 'zh-CN': '系统媒体桥：上一首（系统播放器）', en: 'SMTC Bridge: previous (system player)' },
        description: { 'zh-CN': '向系统播放器发 skip previous。', en: 'Sends skip-previous to the system player.' },
        globalShortcut: true,
        run: () => control('previous', '上一首'),
    }));

    pushEnabled();
    pushSpectrumOptions();
    try {
        void folium.rpc.call('status').then((status) => {
            statusSection.lastStatus = status;
            if (status?.track) {
                statusSection.currentTrack = status.track;
                syncStageSong();
            }
        }).catch(() => {});
    } catch { /* older host */ }

    log.info('[SMTC Bridge] client activated.');
    return () => {
        for (const dispose of disposers.splice(0).reverse()) {
            try { dispose(); } catch { /* best effort */ }
        }
    };
}
