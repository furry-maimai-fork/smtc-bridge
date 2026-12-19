// client.mjs
// Folia side of the PlayerCap hook bridge. The main entry owns the bundled
// PlayerCap service, the hook clock and the Stage API pushes. This file keeps
// the latest hook lyric document in sync with the displayed Stage song, applies
// the per-song lyric delay through `lyrics.transform`, and registers the
// player-panel controls and commands.

import { createHookPanel } from './panel.mjs';
import { createHookOverlay } from './overlay.mjs';
import { createStageEntryNavigator } from './stageNavigation.mjs';

const OFFSET_STORAGE_KEY = 'lyricOffsets';
const OFFSET_MIN = -3;
const OFFSET_MAX = 3;
const OFFSET_STEP = 0.1;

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
    if (folium.env?.context === 'export') return;

    const section = folium.registries.settingsSections.register({
        id: 'bridge',
        label: {
            'zh-CN': 'PlayerCap 歌词桥',
            'zh-TW': 'PlayerCap 歌詞橋',
            en: 'PlayerCap hook bridge',
            in: 'Jembatan hook PlayerCap',
            vi: 'Cầu nối hook PlayerCap',
        },
        description: {
            'zh-CN': '内置 Metabox-Nexus-PlayerCap v4.0.11：曲目、封面、进度、时钟与逐字/翻译/音译歌词只从 PlayerCap hook 读取并推给 Folia 的 Stage API，读取不使用 SMTC、MPRIS、AppleScript 或在线歌词匹配。对没有可写 hook 的播放器，控制可能回退到仅用于写入的 Windows 系统媒体会话。悬浮控制条会覆盖宿主原播放条位置。先选 Stage API 舞台模式再从首页进入舞台。',
            'zh-TW': '內建 Metabox-Nexus-PlayerCap v4.0.11：曲目、封面、進度、時鐘與逐字/翻譯/音譯歌詞只從 PlayerCap hook 讀取並推給 Folia 的 Stage API，讀取不使用 SMTC、MPRIS、AppleScript 或在線歌詞匹配。對沒有可寫 hook 的播放器，控制可能回退到僅用於寫入的 Windows 系統媒體會話。懸浮控制條會覆蓋宿主原播放條位置。先選 Stage API 舞臺模式再從首頁進入舞臺。',
            en: 'Bundles Metabox-Nexus-PlayerCap v4.0.11. Tracks, covers, positions, clocks and timed lyrics are read only from PlayerCap hooks and pushed to Folia’s Stage API; reads never use SMTC, MPRIS, AppleScript or online lyric matching. For players without a write-capable hook, controls may fall back to a write-only Windows system media session. The floating bar covers the host player bar. Select the Stage API source first, then open the Stage from home.',
            in: 'Menyertakan Metabox-Nexus-PlayerCap v4.0.11. Lagu, sampul, posisi, jam, dan lirik bertiming hanya dibaca dari hook PlayerCap lalu dikirim ke Stage API Folia; pembacaan tidak memakai SMTC, MPRIS, AppleScript, atau pencarian lirik online. Untuk pemutar tanpa hook tulis, kontrol dapat memakai sesi media sistem Windows khusus tulis sebagai cadangan. Bilah melayang menutupi bilah pemutar host. Pilih sumber Stage API lebih dulu, lalu buka Stage dari beranda.',
            vi: 'Tích hợp sẵn Metabox-Nexus-PlayerCap v4.0.11. Bài hát, ảnh bìa, vị trí, đồng hồ và lời có thời gian chỉ được đọc từ hook PlayerCap rồi đẩy tới Stage API của Folia; không dùng SMTC, MPRIS, AppleScript hay tìm lời trực tuyến để đọc. Với trình phát không có hook ghi, điều khiển có thể dùng phiên media hệ thống Windows chỉ để ghi. Thanh nổi che thanh phát của ứng dụng chủ. Hãy chọn nguồn Stage API trước, rồi mở Stage từ trang chủ.',
        },
        settings: [
            {
                key: 'enabled',
                type: 'boolean',
                label: {
                    'zh-CN': '启用桥接',
                    'zh-TW': '啟用橋接',
                    en: 'Enable bridge',
                    in: 'Aktifkan jembatan',
                    vi: 'Bật cầu nối',
                },
                description: {
                    'zh-CN': '关掉后不再向舞台推送曲目和歌词；内置 PlayerCap 服务仍会运行，方便播放器保持连接。',
                    'zh-TW': '關掉後不再向舞臺推送曲目和歌詞；內建 PlayerCap 服務仍會運行，方便播放器保持連線。',
                    en: 'Stops pushing tracks and lyrics to the Stage. The bundled PlayerCap service keeps running so players stay connected.',
                    in: 'Berhenti mengirim lagu dan lirik ke Stage. Layanan PlayerCap bawaan tetap berjalan agar pemutar tetap terhubung.',
                    vi: 'Ngừng đẩy bài hát và lời lên Stage. Dịch vụ PlayerCap tích hợp vẫn chạy để trình phát giữ kết nối.',
                },
                defaultValue: true,
            },
        ],
    });

    const values = { ...section.settings.get() };
    const state = {
        currentTrack: null,
        currentStageSong: null,
        hook: null,
        lastStatus: null,
    };
    const offsets = new Map();
    let offsetSaveTimer = null;
    const disposers = [];
    const onDispose = (disposer) => {
        if (typeof disposer === 'function') disposers.push(disposer);
    };

    const clampOffset = value => Math.min(OFFSET_MAX, Math.max(OFFSET_MIN, Math.round(Number(value) * 20) / 20));

    const refreshLyricsSafely = () => {
        try {
            folium.lyrics.refresh();
        } catch (error) {
            if (!String(error?.message || error).includes('lyrics-unavailable')) {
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

    const loadOffsets = async () => {
        try {
            const stored = await folium.storage.get(OFFSET_STORAGE_KEY);
            if (stored && typeof stored === 'object') {
                for (const [key, value] of Object.entries(stored)) {
                    const offset = Number(value);
                    if (Number.isFinite(offset)) offsets.set(key, clampOffset(offset));
                }
            }
        } catch { /* first run or storage unavailable */ }
        refreshLyricsSafely();
    };
    void loadOffsets();

    const pushEnabled = () => {
        try {
            void folium.rpc.call('set-enabled', Boolean(values.enabled)).catch(() => {});
        } catch { /* older host */ }
    };

    const applyHookEntry = (entry) => {
        if (!entry || typeof entry !== 'object' || !entry.trackKey || !Array.isArray(entry.lines)) {
            state.hook = null;
        } else {
            state.hook = { ...entry };
        }
        refreshLyricsSafely();
    };

    const fetchLyrics = async () => {
        try {
            applyHookEntry(await folium.rpc.call('lyrics'));
        } catch (error) {
            log.warn('[Hook] could not read hook lyrics.', error);
        }
    };

    const refreshFromMain = async () => {
        try {
            const status = await folium.rpc.call('status');
            state.lastStatus = status;
            state.currentTrack = status?.track || null;
            await fetchLyrics();
        } catch (error) {
            log.info('[Hook] status unavailable.', error?.message || String(error));
        }
    };

    onDispose(folium.rpc.on('track', (track) => {
        state.currentTrack = track && typeof track === 'object' ? track : null;
        if (!state.currentTrack || state.hook?.trackKey !== state.currentTrack.key) state.hook = null;
        refreshLyricsSafely();
    }));

    onDispose(folium.rpc.on('lyrics', (entry) => {
        applyHookEntry(entry);
    }));

    onDispose(folium.events.on('playback.songChanged', (event) => {
        const song = event?.song ?? null;
        state.currentStageSong = song && song.source === 'stage' ? song : null;
    }));

    onDispose(folium.events.on('lyrics.transform', (event) => {
        const song = event?.song;
        if (!song || song.source !== 'stage') return;
        const track = state.currentTrack;
        const hook = state.hook;
        const matchesTrack = Boolean(track)
            && Boolean(hook)
            && hook.trackKey === track.key
            && cacheKeyOf(track.title, track.artist) === cacheKeyOf(song.title, song.artist);
        if (matchesTrack && hook.lines.length > 0) {
            event.lines = shiftLyricLines(hook.lines, getOffsetSec(song));
        } else {
            // Hook-only: an absent hook entry, a pending all_lyrics or an
            // instrumental explicitly clears Stage lyrics. Never fall back to
            // the host's online lyric result.
            event.lines = [];
        }
    }));

    onDispose(section.settings.onChange(() => {
        Object.assign(values, section.settings.get());
        pushEnabled();
        if (values.enabled) void refreshFromMain();
    }));

    const runnerLabel = (stateName) => ({
        'not-started': '未启动',
        started: '已自动启动内置服务',
        'existing-service': '正在复用已有服务',
        'existing-process': '正在等待已有服务启动',
        'autostart-disabled': '已禁用自动启动',
        'host-disabled': '已关闭连接',
        'external-host': '使用外部 PlayerCap 地址',
        'bad-host': '地址无效',
        'no-exe': '缺少内置程序',
        'unsupported-platform': '仅 Windows 支持内置服务',
        exited: '内置服务已退出，等待重连',
        error: '启动失败',
    }[stateName] || stateName || '未知状态');

    const controlFailureText = (reason) => ({
        'no-track': '当前没有外部歌曲',
        'read-only-player': '当前播放器未开放可写 hook，控制不可用',
        'unsupported-player': '当前播放器未开放可写 hook，控制不可用',
        'no-inspector-target': '未找到汽水音乐控制通道，请先用 PlayerCap 连接汽水音乐',
        'no-port': '汽水音乐控制通道尚未就绪',
        'no-main-window': '未找到汽水音乐主窗口',
        'cdp-unavailable': '未找到播放器的调试控制通道，请确认 PlayerCap 已成功接入',
        'cdp-target-not-found': '未找到播放器页面，请稍后重试',
        'control-timeout': '播放器控制超时',
        'control-bar-not-found': '播放器界面尚未就绪',
        'seek-bar-not-found': '播放器进度条尚未就绪',
        'seek-bar-unavailable': '播放器现在不能跳转进度',
        'control-not-found': '未找到该播放器的控制入口，版本可能尚未适配',
        'control-disabled': '播放器当前禁用了该控制',
        'bridge-unavailable': '播放器原生桥接尚未就绪',
        'no-session': 'Windows 没有找到该播放器的系统媒体会话；请确认播放器正在播放',
        'not-supported': '该播放器没有接受此系统媒体控制',
        'seek-not-supported': '该播放器不支持系统级进度跳转，请使用它自带的进度条',
        'unsupported-platform': '当前平台不支持该控制回退',
        error: '系统媒体控制调用失败',
        'invalid-position': '进度无效',
        timeout: '控制超时',
        'control-failed': '播放器没有接受本次控制',
        'unknown-action': '不支持的控制',
    }[reason] || reason || '未知错误');

    const describeStatus = (status) => {
        if (!status || status.ok !== true) return 'PlayerCap 歌词桥：主进程还没有回应。';
        const pc = status.playerCap || {};
        const stage = status.stage || {};
        const stageText = `舞台：${stage.available ? '已连接' : '未连接'}${stage.error ? `（${truncate(stage.error, 60)}）` : ''}`;
        if (!pc.connected) {
            const runner = status.playerCap?.runner?.state || pc.runner?.state;
            return `PlayerCap：未连接（${runnerLabel(runner)}${pc.lastError ? `，${truncate(pc.lastError, 50)}` : ''}） | ${stageText}`;
        }
        const media = status.media || {};
        if (!media.hasSession) {
            return `PlayerCap${pc.version ? ` v${pc.version}` : ''} 已连接，等待播放器开始播放。 | ${stageText}`;
        }
        const parts = [];
        parts.push(`当前播放：${truncate(media.title || '?', 40)} — ${truncate(media.artist || '未知歌手', 30)}（${media.playerName || media.source || 'PlayerCap'} · hook）`);
        parts.push(`${media.status === 'Playing' ? '播放中' : '已暂停'} · ${formatDuration(media.positionMs)}/${formatDuration(media.durationMs)} · ${media.hasLyrics ? `hook 歌词 ${status.lyrics?.lineCount || 0} 行${status.lyrics?.wordLevel ? '（逐字）' : ''}` : (media.lyricsPending ? '等待 hook 歌词…' : '未找到 hook 歌词')}`);
        parts.push(stageText);
        if (status.lastPush) parts.push(`已推送：${truncate(status.lastPush.title, 30)} @ ${formatDuration(status.lastPush.positionMs)}`);
        return parts.join(' | ');
    };

    const showStatus = async () => {
        try {
            const status = await folium.rpc.call('status');
            state.lastStatus = status;
            folium.ui.toast(describeStatus(status), {
                type: status?.playerCap?.connected && status?.stage?.available ? 'info' : 'error',
                durationMs: 9000,
            });
            void refreshFromMain();
            return describeStatus(status);
        } catch (error) {
            folium.ui.toast(`PlayerCap 歌词桥：取状态失败（${error?.message || error}）`, { type: 'error' });
            return 'status-failed';
        }
    };

    const panel = createHookPanel({
        folium,
        state,
        cacheKeyOf,
        getOffsetSec,
        setOffsetSec,
        log,
    });
    if (folium.registries.playerPanelTabs) {
        const panelHandle = folium.registries.playerPanelTabs.register({
            id: 'hook-controls',
            label: { 'zh-CN': '播放控制', 'zh-TW': '播放控制', en: 'Playback controls', in: 'Kontrol pemutaran', vi: 'Điều khiển phát' },
            icon: 'sliders-horizontal',
            order: 460,
            mount: panel.mount,
        });
        onDispose(() => panelHandle.unregister());
    } else {
        log.warn('[Panel] playerPanelTabs is not available on this host.');
    }

    if (folium.registries.stageLayers) {
        const stageEntry = createStageEntryNavigator({ folium, log });
        onDispose(() => stageEntry.dispose());
        const overlay = createHookOverlay({ folium, log, onEnterStage: stageEntry.enter });
        const overlayHandle = folium.registries.stageLayers.register({
            id: 'hook-player-bar',
            slot: 'app.overlay',
            order: 50,
            interactive: false,
            mount: overlay.mount,
        });
        onDispose(() => overlayHandle.unregister());
    } else {
        log.warn('[Overlay] stageLayers is not available on this host.');
    }

    const commandLabel = (zh, zhTw, en) => ({
        'zh-CN': zh,
        'zh-TW': zhTw,
        en,
        in: en,
        vi: en,
    });

    onDispose(folium.registries.commands.register({
        id: 'controls-panel',
        label: commandLabel('PlayerCap 歌词桥：播放控制', 'PlayerCap 歌詞橋：播放控制', 'PlayerCap Bridge: playback controls'),
        description: {
            'zh-CN': '打开控制面板：拖动进度、上一首/下一首、播放/暂停，以及本曲歌词延迟。',
            'zh-TW': '開啟控制面板：拖動進度、上一首/下一首、播放/暫停，以及本曲歌詞延遲。',
            en: 'Open the control panel: seek, previous/next, play/pause and per-track lyric delay.',
            in: 'Buka panel kontrol: atur posisi, sebelumnya/berikutnya, putar/jeda, dan delay lirik lagu ini.',
            vi: 'Mở bảng điều khiển: tua, bài trước/bài sau, phát/tạm dừng và độ trễ lời của bài này.',
        },
        keywords: ['playercap', 'hook', '控制', '进度', '上一首', '下一首', 'seek', 'controls'],
        run: () => {
            folium.ui.openPlayerPanel('hook-controls');
            return 'opened';
        },
    }));

    onDispose(folium.registries.commands.register({
        id: 'status',
        label: commandLabel('PlayerCap 歌词桥：状态', 'PlayerCap 歌詞橋：狀態', 'PlayerCap Bridge: status'),
        description: {
            'zh-CN': '查看内置 PlayerCap 的连接、当前 hook 曲目、歌词与舞台状态。',
            'zh-TW': '檢視內建 PlayerCap 的連線、目前 hook 曲目、歌詞與舞臺狀態。',
            en: 'Show the bundled PlayerCap connection, current hook track, lyrics and Stage state.',
            in: 'Lihat koneksi PlayerCap bawaan, lagu hook, lirik, dan status Stage.',
            vi: 'Xem kết nối PlayerCap tích hợp, bài hát hook, lời và trạng thái Stage.',
        },
        run: () => showStatus(),
    }));

    onDispose(folium.registries.commands.register({
        id: 'resync',
        label: commandLabel('PlayerCap 歌词桥：重新推送', 'PlayerCap 歌詞橋：重新推送', 'PlayerCap Bridge: resync'),
        description: {
            'zh-CN': '重新读取 Stage 连接文件，并把当前 hook 曲目和歌词重新推给舞台。',
            'zh-TW': '重新讀取 Stage 連線檔案，並把目前 hook 曲目和歌詞重新推給舞臺。',
            en: 'Re-read the Stage connection and push the current hook track and lyrics again.',
            in: 'Baca ulang berkas koneksi Stage dan kirim ulang lagu serta lirik hook saat ini.',
            vi: 'Đọc lại tệp kết nối Stage và đẩy lại bài hát cùng lời hook hiện tại.',
        },
        run: async () => {
            try {
                const status = await folium.rpc.call('resync');
                folium.ui.toast(describeStatus(status), { type: status?.stage?.available ? 'success' : 'error', durationMs: 7000 });
                await refreshFromMain();
                return status;
            } catch (error) {
                folium.ui.toast(`重新推送失败：${error?.message || error}`, { type: 'error' });
                return 'resync-failed';
            }
        },
    }));

    const control = async (action, label) => {
        try {
            const result = await folium.rpc.call('control', action);
            if (result?.ok) {
                folium.ui.toast(`${label}：已发送`, { type: 'success', durationMs: 2500 });
            } else {
                folium.ui.toast(`${label}：${controlFailureText(result?.reason || result?.message)}`, { type: 'error', durationMs: 5000 });
            }
            return result;
        } catch (error) {
            folium.ui.toast(`${label}：失败（${error?.message || error}）`, { type: 'error' });
            return 'control-failed';
        }
    };

    onDispose(folium.registries.commands.register({
        id: 'toggle',
        label: commandLabel('PlayerCap：播放 / 暂停外部播放器', 'PlayerCap：播放 / 暫停外部播放器', 'PlayerCap: play/pause the external player'),
        description: {
            'zh-CN': '通过 PlayerCap 已接入的播放器 hook 控制外部播放器（汽水音乐、网易云音乐、酷狗音乐、Spotify 等）。',
            'zh-TW': '透過 PlayerCap 已接入的播放器 hook 控制外部播放器（汽水音樂、網易雲音樂、酷狗音樂、Spotify 等）。',
            en: 'Controls the external player through a PlayerCap-integrated player hook (SodaMusic, NetEase Cloud Music, KuGou, Spotify and more).',
            in: 'Kendalikan pemutar eksternal lewat hook pemutar yang terhubung ke PlayerCap (SodaMusic, NetEase Cloud Music, KuGou, Spotify, dan lainnya).',
            vi: 'Điều khiển trình phát bên ngoài qua hook trình phát đã kết nối PlayerCap (SodaMusic, NetEase Cloud Music, KuGou, Spotify và hơn nữa).',
        },
        globalShortcut: true,
        run: () => control('toggle', '播放/暂停'),
    }));
    onDispose(folium.registries.commands.register({
        id: 'next',
        label: commandLabel('PlayerCap：下一首（外部播放器）', 'PlayerCap：下一首（外部播放器）', 'PlayerCap: next (external player)'),
        description: {
            'zh-CN': '通过 PlayerCap 已接入的播放器 hook 切换到下一首。',
            'zh-TW': '透過 PlayerCap 已接入的播放器 hook 切換到下一首。',
            en: 'Skips to the next track through a PlayerCap-integrated player hook.',
            in: 'Lewati ke lagu berikutnya lewat hook pemutar yang terhubung ke PlayerCap.',
            vi: 'Chuyển bài tiếp theo qua hook trình phát đã kết nối PlayerCap.',
        },
        globalShortcut: true,
        run: () => control('next', '下一首'),
    }));
    onDispose(folium.registries.commands.register({
        id: 'previous',
        label: commandLabel('PlayerCap：上一首（外部播放器）', 'PlayerCap：上一首（外部播放器）', 'PlayerCap: previous (external player)'),
        description: {
            'zh-CN': '通过 PlayerCap 已接入的播放器 hook 切换到上一首。',
            'zh-TW': '透過 PlayerCap 已接入的播放器 hook 切換到上一首。',
            en: 'Skips to the previous track through a PlayerCap-integrated player hook.',
            in: 'Lewati ke lagu sebelumnya lewat hook pemutar yang terhubung ke PlayerCap.',
            vi: 'Chuyển về bài trước qua hook trình phát đã kết nối PlayerCap.',
        },
        globalShortcut: true,
        run: () => control('previous', '上一首'),
    }));

    pushEnabled();
    void refreshFromMain();
    log.info('[PlayerCap Bridge] client activated (hook-only reads; hook controls plus control-only system fallback).');

    return () => {
        if (offsetSaveTimer) clearTimeout(offsetSaveTimer);
        offsetSaveTimer = null;
        for (const dispose of disposers.splice(0).reverse()) {
            try { dispose(); } catch { /* best effort */ }
        }
    };
}
