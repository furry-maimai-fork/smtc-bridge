// panel.mjs
// Player-panel tab for the hook-only bridge: live PlayerCap track and clock,
// seekable progress, previous/play-pause/next controls and per-song lyric delay.
// Controls are enabled for players that expose a write-capable PlayerCap hook;
// players without one stay visibly read-only.

const OFFSET_STEP = 0.1;
const OFFSET_MIN = -3;
const OFFSET_MAX = 3;

const clampOffset = value => Math.min(OFFSET_MAX, Math.max(OFFSET_MIN, Math.round(Number(value) * 20) / 20));
const formatOffset = value => `${value > 0 ? '+' : ''}${value.toFixed(2)}s`;
const formatDuration = (ms) => {
    const total = Math.max(0, Math.round(Number(ms) || 0) / 1000);
    return `${Math.floor(total / 60)}:${String(Math.floor(total % 60)).padStart(2, '0')}`;
};

const iconSvg = (name) => {
    const paths = {
        minus: '<path d="M5 12h14"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        reset: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
        previous: '<path d="M19 20 9 12l10-8v16Z"/><path d="M5 19V5"/>',
        next: '<path d="m5 4 10 8-10 8V4Z"/><path d="M19 5v14"/>',
        play: '<path d="m8 5 11 7-11 7V5Z"/>',
        pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
        music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    };
    return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
};

const hexToRgb = (value) => {
    const text = String(value || '').trim();
    const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
    if (!match) {
        const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(text);
        return rgb ? { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]) } : null;
    }
    const hex = match[1].length === 3 ? match[1].split('').map(ch => ch + ch).join('') : match[1];
    return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16) };
};

const contrastOn = (color) => {
    const rgb = hexToRgb(color);
    if (!rgb) return '#ffffff';
    const luminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
    return luminance > 0.62 ? '#0a0a0a' : '#ffffff';
};

const cssRgb = (value) => {
    const match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/i.exec(String(value || ''));
    if (!match) return null;
    return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: match[4] === undefined ? 1 : Number(match[4]) };
};

const element = (tag, props = {}, children = []) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null) continue;
        if (key === 'text') node.textContent = String(value);
        else if (key === 'class') node.className = value;
        else if (key === 'html') node.innerHTML = value;
        else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
        else node.setAttribute(key, String(value));
    }
    for (const child of [].concat(children)) {
        if (child === null || child === undefined) continue;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
};

const PANEL_CSS = `
    .smtc-panel { display: flex; flex-direction: column; gap: 11px; padding: 15px 14px 16px; height: 100%; box-sizing: border-box; overflow-y: auto; color: var(--smtc-fg); font: inherit; }
    .smtc-panel::-webkit-scrollbar { width: 4px; }
    .smtc-panel::-webkit-scrollbar-thumb { background: var(--smtc-border-strong); border-radius: 999px; }
    .smtc-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .smtc-title { font-size: 15.5px; font-weight: 700; letter-spacing: -.015em; }
    .smtc-sub { margin-top: 4px; font-size: 11px; line-height: 1.45; color: var(--smtc-muted); }
    .smtc-badge { display: inline-flex; align-items: center; gap: 5px; height: 21px; padding: 0 7px; flex: 0 0 auto; border: 1px solid var(--smtc-border-strong); border-radius: 999px; color: var(--smtc-muted); font-size: 8.5px; font-weight: 650; letter-spacing: .08em; }
    .smtc-badge.is-live { color: var(--smtc-accent); border-color: color-mix(in srgb, var(--smtc-accent) 45%, transparent); }
    .smtc-live { width: 6px; height: 6px; border-radius: 50%; background: var(--smtc-muted); opacity: .7; }
    .smtc-badge.is-live .smtc-live { background: var(--smtc-accent); box-shadow: 0 0 7px var(--smtc-accent); opacity: 1; }
    .smtc-card { padding: 13px 14px; border: 1px solid var(--smtc-border-strong); border-radius: 16px; background: var(--smtc-card); }
    .smtc-track-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 16px; font-weight: 700; letter-spacing: -.01em; line-height: 1.35; }
    .smtc-track-artist { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 3px; min-height: 15px; font-size: 11px; line-height: 1.4; color: var(--smtc-muted); }
    .smtc-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .smtc-label { font-size: 11.5px; color: var(--smtc-muted); letter-spacing: .04em; }
    .smtc-value { font: 12.5px ui-monospace, SFMono-Regular, Consolas, monospace; font-weight: 600; color: var(--smtc-fg); }
    .smtc-slider { -webkit-appearance: none; appearance: none; width: 100%; height: 18px; margin: 10px 0 2px; background: transparent; accent-color: var(--smtc-accent); cursor: pointer; }
    .smtc-slider:disabled { opacity: .35; cursor: default; }
    .smtc-slider::-webkit-slider-runnable-track { height: 3px; border-radius: 999px; background: var(--smtc-track); }
    .smtc-slider::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 14px; height: 14px; margin-top: -5.5px; border-radius: 50%; border: 2px solid var(--smtc-thumb-ring); background: var(--smtc-accent); box-shadow: 0 1px 5px rgba(0,0,0,.32); }
    .smtc-progress-slider::-webkit-slider-runnable-track { background: linear-gradient(to right, var(--smtc-accent) 0%, var(--smtc-accent) var(--smtc-fill, 0%), var(--smtc-track) var(--smtc-fill, 0%), var(--smtc-track) 100%); }
    .smtc-time-row { display: flex; align-items: center; justify-content: space-between; margin-top: 2px; }
    .smtc-time { font: 10.5px ui-monospace, SFMono-Regular, Consolas, monospace; color: var(--smtc-muted); font-variant-numeric: tabular-nums; }
    .smtc-transport { display: flex; align-items: center; justify-content: center; gap: 12px; margin-top: 7px; }
    .smtc-transport-btn { width: 34px; height: 34px; flex: 0 0 auto; display: inline-grid; place-items: center; border: 1px solid var(--smtc-border-strong); border-radius: 50%; background: transparent; color: var(--smtc-fg); cursor: pointer; transition: color .15s, border-color .15s, background .15s, opacity .15s; }
    .smtc-transport-btn:hover:not(:disabled) { color: var(--smtc-accent); border-color: var(--smtc-accent); background: var(--smtc-hover); }
    .smtc-transport-btn:active:not(:disabled) { transform: scale(.97); }
    .smtc-transport-btn:disabled { opacity: .3; cursor: default; }
    .smtc-play-btn { width: 42px; height: 42px; border-color: transparent; background: var(--smtc-accent); color: var(--smtc-accent-contrast); }
    .smtc-play-btn:hover:not(:disabled) { color: var(--smtc-accent-contrast); background: var(--smtc-accent); filter: brightness(1.07); }
    .smtc-hint { margin-top: 8px; font-size: 10.5px; line-height: 1.55; color: var(--smtc-muted); opacity: .85; text-align: center; }
    .smtc-msg { font-size: 10.5px; line-height: 1.5; color: var(--smtc-muted); }
    .smtc-control-msg { min-height: 16px; margin-top: 5px; text-align: center; }
    .smtc-msg.is-error { color: #fb7185; }
    .smtc-msg.is-ok { color: #34d399; }
    .smtc-icon-btn { width: 30px; height: 30px; flex: 0 0 auto; display: inline-grid; place-items: center; border: 1px solid var(--smtc-border-strong); border-radius: 50%; background: transparent; color: var(--smtc-fg); opacity: .78; cursor: pointer; transition: color .15s, border-color .15s, background .15s, opacity .15s; }
    .smtc-icon-btn:hover:not(:disabled) { opacity: 1; color: var(--smtc-accent); border-color: var(--smtc-accent); background: var(--smtc-hover); }
    .smtc-icon-btn:disabled { opacity: .28; cursor: default; }
    .smtc-btn-row { display: flex; justify-content: flex-end; align-items: center; gap: 6px; margin-top: 8px; }
    .smtc-offset-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
`;

export const createHookPanel = ({
    folium,
    state,
    cacheKeyOf,
    getOffsetSec,
    setOffsetSec,
    log,
}) => {
    const mount = (container, ctx) => {
        const locale = ctx.locale || 'zh-CN';
        const zh = locale.toLowerCase().startsWith('zh');
        const t = (zhText, enText) => (zh ? zhText : enText);

        if (!container.querySelector('style[data-smtc-panel-style]')) {
            container.appendChild(element('style', { 'data-smtc-panel-style': 'hook-controls', text: PANEL_CSS }));
        }

        const sourceLine = element('div', { class: 'smtc-sub', text: t('正在连接 PlayerCap…', 'Connecting to PlayerCap…') });
        const badgeText = element('span', { text: 'HOOK' });
        const liveDot = element('span', { class: 'smtc-live' });
        const badge = element('div', { class: 'smtc-badge' }, [liveDot, badgeText]);
        const head = element('div', { class: 'smtc-head' }, [
            element('div', {}, [
                element('div', { class: 'smtc-title', text: t('播放控制', 'Player controls') }),
                sourceLine,
            ]),
            badge,
        ]);

        const trackTitle = element('div', { class: 'smtc-track-title', text: t('等待外部播放器', 'Waiting for a player') });
        const trackArtist = element('div', { class: 'smtc-track-artist', text: t('使用 PlayerCap 支持的播放器开始播放', 'Start playback in a PlayerCap-supported player') });

        const progressSlider = element('input', {
            class: 'smtc-slider smtc-progress-slider',
            type: 'range',
            min: 0,
            max: 0,
            step: 1000,
            value: 0,
            'aria-label': t('播放进度', 'Playback position'),
        });
        const currentTime = element('span', { class: 'smtc-time', text: '0:00' });
        const durationTime = element('span', { class: 'smtc-time', text: '0:00' });

        const prevButton = element('button', { class: 'smtc-transport-btn', type: 'button', title: t('上一首', 'Previous'), 'aria-label': t('上一首', 'Previous'), html: iconSvg('previous') });
        const toggleButton = element('button', { class: 'smtc-transport-btn smtc-play-btn', type: 'button', title: t('播放 / 暂停', 'Play / pause'), 'aria-label': t('播放 / 暂停', 'Play / pause'), html: iconSvg('play') });
        const nextButton = element('button', { class: 'smtc-transport-btn', type: 'button', title: t('下一首', 'Next'), 'aria-label': t('下一首', 'Next'), html: iconSvg('next') });
        const transport = element('div', { class: 'smtc-transport' }, [prevButton, toggleButton, nextButton]);
        const hint = element('div', { class: 'smtc-hint', text: t('正在等待 PlayerCap 服务…', 'Waiting for the PlayerCap service…') });
        const controlMessage = element('div', { class: 'smtc-msg smtc-control-msg' });

        const transportCard = element('div', { class: 'smtc-card smtc-transport-card' }, [
            trackTitle,
            trackArtist,
            progressSlider,
            element('div', { class: 'smtc-time-row' }, [
                currentTime,
                element('div', { class: 'smtc-time', text: t('进度', 'Position') }),
                durationTime,
            ]),
            transport,
            hint,
            controlMessage,
        ]);

        const offsetValue = element('div', { class: 'smtc-value', text: '0.00s' });
        const offsetSlider = element('input', {
            class: 'smtc-slider',
            type: 'range',
            min: OFFSET_MIN,
            max: OFFSET_MAX,
            step: 0.05,
            value: 0,
            'aria-label': t('歌词延迟', 'Lyric delay'),
        });
        const offsetButton = (name, title, onClick) => element('button', {
            class: 'smtc-icon-btn',
            type: 'button',
            title,
            'aria-label': title,
            html: iconSvg(name),
            onClick,
        });
        const minus = offsetButton('minus', t('提前 0.1 秒', '0.1s earlier'), () => nudgeOffset(-OFFSET_STEP));
        const plus = offsetButton('plus', t('延后 0.1 秒', '0.1s later'), () => nudgeOffset(OFFSET_STEP));
        const reset = offsetButton('reset', t('重置延迟', 'Reset delay'), () => applyOffset(0));
        const offsetCard = element('div', { class: 'smtc-card smtc-offset-card' }, [
            element('div', { class: 'smtc-offset-row' }, [
                element('div', { class: 'smtc-label', text: t('歌词延迟', 'Lyric delay') }),
                offsetValue,
            ]),
            offsetSlider,
            element('div', { class: 'smtc-btn-row' }, [minus, plus, reset]),
            element('div', { class: 'smtc-hint', text: t('正数 = 更晚 · 仅作用于舞台 hook 歌词', 'Positive = later · stage hook lyrics only') }),
        ]);

        const root = element('div', { class: 'smtc-panel' }, [head, transportCard, offsetCard]);
        container.appendChild(root);

        const fitHeight = (size) => {
            const height = Number(size?.height) || container.clientHeight || container.getBoundingClientRect().height;
            if (height > 120) root.style.height = `${Math.floor(height)}px`;
        };
        fitHeight();
        ctx.onDispose(ctx.onResize(fitHeight));

        let currentSong = null;
        let currentKey = null;
        let playing = false;
        let controlBusy = false;
        let requestInFlight = false;
        let disposed = false;
        let dragging = false;
        let previewMs = 0;
        let pendingSeekMs = null;
        let seekHoldUntil = 0;
        let messageTimer = null;
        let capabilityKey = null;

        const surfaceIsDark = () => {
            let node = container;
            for (let depth = 0; node && depth < 8; depth += 1, node = node.parentElement) {
                const background = getComputedStyle(node).backgroundColor;
                const rgb = cssRgb(background);
                if (!rgb || rgb.a < 0.15) continue;
                const luminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
                return luminance < 0.55;
            }
            return !ctx.getTheme().isDaylight;
        };

        const applyTheme = () => {
            const next = ctx.getTheme();
            const dark = surfaceIsDark();
            root.dataset.surface = dark ? 'dark' : 'light';
            root.style.setProperty('--smtc-fg', dark ? '#f7f7f8' : '#18181b');
            root.style.setProperty('--smtc-muted', dark ? 'rgba(247,247,248,.66)' : 'rgba(24,24,27,.6)');
            root.style.setProperty('--smtc-accent', next.accentColor || '#38bdf8');
            root.style.setProperty('--smtc-accent-contrast', contrastOn(next.accentColor || '#38bdf8'));
            root.style.setProperty('--smtc-card', dark ? 'rgba(255,255,255,.065)' : 'rgba(0,0,0,.035)');
            root.style.setProperty('--smtc-border', dark ? 'rgba(255,255,255,.11)' : 'rgba(0,0,0,.08)');
            root.style.setProperty('--smtc-border-strong', dark ? 'rgba(255,255,255,.18)' : 'rgba(0,0,0,.14)');
            root.style.setProperty('--smtc-hover', dark ? 'rgba(255,255,255,.09)' : 'rgba(0,0,0,.055)');
            root.style.setProperty('--smtc-track', dark ? 'rgba(255,255,255,.2)' : 'rgba(0,0,0,.14)');
            root.style.setProperty('--smtc-thumb-ring', dark ? 'rgba(0,0,0,.3)' : 'rgba(255,255,255,.9)');
        };
        applyTheme();
        ctx.onDispose(ctx.onChange(applyTheme));

        const setMessage = (text, tone = '', autoClear = false) => {
            if (messageTimer) clearTimeout(messageTimer);
            messageTimer = null;
            controlMessage.textContent = text || '';
            controlMessage.className = `smtc-msg smtc-control-msg${tone ? ` is-${tone}` : ''}`;
            if (autoClear && text) {
                messageTimer = setTimeout(() => {
                    messageTimer = null;
                    if (!disposed) {
                        controlMessage.textContent = '';
                        controlMessage.className = 'smtc-msg smtc-control-msg';
                    }
                }, 3000);
            }
        };

        const failureText = (reason) => {
            const zhMap = {
                'no-track': '当前没有外部歌曲',
                'read-only-player': '当前播放器未开放可写 hook，控制不可用',
                'unsupported-player': '当前播放器未开放可写 hook，控制不可用',
                'no-inspector-target': '未找到汽水音乐控制通道，请先用 PlayerCap 连接汽水音乐',
                'no-port': '汽水音乐控制通道尚未就绪',
                'no-main-window': '未找到汽水音乐主窗口',
                'cdp-unavailable': '未找到该播放器的调试控制通道，请确认 PlayerCap 已成功接入',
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
            };
            const enMap = {
                'no-track': 'No external track is playing',
                'read-only-player': 'This player exposes no write-capable hook',
                'unsupported-player': 'This player exposes no write-capable hook',
                'no-inspector-target': 'SodaMusic control channel not found; connect SodaMusic with PlayerCap first',
                'no-port': 'The SodaMusic control channel is not ready yet',
                'no-main-window': 'The SodaMusic main window was not found',
                'cdp-unavailable': 'Player debug control channel not found; make sure PlayerCap is connected',
                'cdp-target-not-found': 'Player page not found; try again in a moment',
                'control-timeout': 'Player control timed out',
                'control-bar-not-found': 'The player UI is not ready yet',
                'seek-bar-not-found': 'The player progress bar is not ready yet',
                'seek-bar-unavailable': 'This player cannot seek right now',
                'control-not-found': 'No control entry found for this player version',
                'control-disabled': 'The player has disabled this control',
                'bridge-unavailable': 'The player native bridge is not ready',
                'no-session': 'Windows found no system media session for this player; make sure it is playing',
                'not-supported': 'The player did not accept this system media command',
                'seek-not-supported': 'This player does not support system-level seeking; use its own progress bar',
                'unsupported-platform': 'This control fallback is unavailable on this platform',
                error: 'System media control failed',
                'invalid-position': 'Invalid position',
                timeout: 'Control timed out',
                'control-failed': 'The player did not accept the command',
                'unknown-action': 'Unsupported control',
            };
            const text = (zh ? zhMap : enMap)[reason] || reason || t('未知错误', 'Unknown error');
            return text;
        };

        const runnerText = (name) => {
            if (zh) return ({
                'not-started': '未启动',
                started: '正在启动内置服务',
                'existing-service': '已复用已有服务',
                'existing-process': '正在等待已有服务启动',
                'autostart-disabled': '已禁用自动启动',
                'host-disabled': '已关闭连接',
                'external-host': '使用外部地址',
                'bad-host': '地址无效',
                'no-exe': '缺少内置程序',
                'unsupported-platform': '仅 Windows 支持内置服务',
                exited: '服务已退出，等待重连',
                error: '启动失败',
            }[name] || '未连接');
            return ({
                'not-started': 'not started',
                started: 'starting bundled service',
                'existing-service': 'using existing service',
                'existing-process': 'waiting for existing service',
                'autostart-disabled': 'autostart disabled',
                'host-disabled': 'connection disabled',
                'external-host': 'using external host',
                'bad-host': 'invalid host',
                'no-exe': 'bundled executable missing',
                'unsupported-platform': 'bundled service is Windows-only',
                exited: 'service exited; reconnecting',
                error: 'start failed',
            }[name] || 'not connected');
        };

        const setDisabled = (disabled) => {
            prevButton.disabled = disabled;
            nextButton.disabled = disabled;
            toggleButton.disabled = disabled;
        };

        const updateProgressUi = (positionMs, durationMs) => {
            const max = Math.max(0, Number(durationMs) || 0);
            const shown = Math.max(0, Math.min(max > 0 ? max : Number(positionMs) || 0, Number(positionMs) || 0));
            progressSlider.max = String(max);
            progressSlider.step = String(max > 0 && max < 60000 ? 500 : 1000);
            progressSlider.value = String(shown);
            const percent = max > 0 ? Math.max(0, Math.min(100, (shown / max) * 100)) : 0;
            progressSlider.style.setProperty('--smtc-fill', `${percent}%`);
            currentTime.textContent = formatDuration(shown);
            durationTime.textContent = formatDuration(max);
            progressSlider.setAttribute('aria-valuetext', `${formatDuration(shown)} / ${formatDuration(max)}`);
        };

        const applyStatus = (status) => {
            if (disposed) return;
            if (!status) {
                sourceLine.textContent = t('正在连接 PlayerCap…', 'Connecting to PlayerCap…');
                setDisabled(true);
                progressSlider.disabled = true;
                offsetSlider.disabled = true;
                minus.disabled = true;
                plus.disabled = true;
                reset.disabled = true;
                return;
            }
            const pc = status?.playerCap || {};
            const media = status?.media || {};
            const track = status?.track || null;
            const connected = Boolean(pc.connected);
            const supported = Boolean(status?.control?.supported);
            const canControl = Boolean(connected && track && supported);
            const durationMs = Math.max(0, Number(media.durationMs) || Number(track?.durationMs) || 0);
            const player = pc.playerName || media.playerName || media.source || '';

            currentSong = track ? { ...track, title: track.title || track.name || '', artist: track.artist || '' } : null;
            const nextKey = currentSong ? cacheKeyOf(currentSong.title, currentSong.artist) : null;
            if (nextKey !== currentKey) {
                currentKey = nextKey;
                pendingSeekMs = null;
                dragging = false;
                if (!currentSong) setMessage('');
            }
            const nextCapabilityKey = `${connected}|${track?.key || ''}|${supported}`;
            if (capabilityKey !== null && nextCapabilityKey !== capabilityKey && controlMessage.classList.contains('is-ok')) {
                setMessage('');
            }
            capabilityKey = nextCapabilityKey;

            trackTitle.textContent = track
                ? (track.title || track.name || t('未知歌曲', 'Unknown track'))
                : t('等待外部播放器', 'Waiting for a player');
            trackArtist.textContent = track
                ? (track.artist || t('未知歌手', 'Unknown artist'))
                : t('使用 PlayerCap 支持的播放器开始播放', 'Start playback in a PlayerCap-supported player');

            badge.classList.toggle('is-live', Boolean(connected && track));
            if (!connected) {
                const runner = runnerText(pc.runner?.state || '');
                sourceLine.textContent = `${t('PlayerCap 未连接', 'PlayerCap disconnected')} · ${runner}`;
            } else if (!track) {
                sourceLine.textContent = `${t('PlayerCap 已连接', 'PlayerCap connected')}${pc.version ? ` v${pc.version}` : ''} · ${t('等待播放', 'waiting for playback')}`;
            } else {
                const info = status?.lyrics || {};
                const lyricText = info.hasLyrics
                    ? `${t('hook 歌词', 'hook lyrics')} · ${info.lineCount} ${t('行', 'lines')}${info.wordLevel ? ` · ${t('逐字', 'word-by-word')}` : ''}`
                    : (media.lyricsPending || info.pending
                        ? t('hook 歌词加载中…', 'loading hook lyrics…')
                        : t('未找到 hook 歌词', 'no hook lyrics'));
                sourceLine.textContent = `${player || 'PlayerCap'} · ${lyricText}`;
            }
            playing = Boolean(track && (track.status === 'Playing' || media.status === 'Playing'));
            const toggleTitle = playing ? t('暂停', 'Pause') : t('播放', 'Play');
            toggleButton.innerHTML = iconSvg(playing ? 'pause' : 'play');
            toggleButton.title = toggleTitle;
            toggleButton.setAttribute('aria-label', toggleTitle);
            setDisabled(!canControl);
            progressSlider.disabled = !canControl || durationMs <= 0;

            if (!connected) {
                hint.textContent = t('内置 PlayerCap 正在启动或未运行；服务就绪后会自动连接。', 'Bundled PlayerCap is starting or not running; it will connect automatically.');
            } else if (!track) {
                hint.textContent = t('在 PlayerCap 支持的播放器中播放歌曲后，这里会出现进度与控制。', 'Play a song in a PlayerCap-supported player to see the clock and controls here.');
            } else if (!supported) {
                hint.textContent = t('当前播放器未开放可写 hook：仍可跟随歌词，但控制按钮不可用。', 'This player exposes no write-capable hook: lyrics still follow, but controls are unavailable.');
            } else {
                const backend = status?.control?.label || 'PlayerCap hook';
                hint.textContent = t(`进度、播放/暂停与切歌走 ${backend}。`, `Seek, play/pause and skip use ${backend}.`);
            }

            let shownMs = Math.max(0, Number(media.positionMs) || 0);
            if (pendingSeekMs !== null) {
                if (Math.abs(shownMs - pendingSeekMs) <= 1200 || Date.now() >= seekHoldUntil) pendingSeekMs = null;
                else shownMs = pendingSeekMs;
            }
            if (dragging) shownMs = previewMs;
            updateProgressUi(shownMs, durationMs);

            const offset = getOffsetSec(currentSong);
            offsetSlider.value = String(offset);
            offsetValue.textContent = formatOffset(offset);
            offsetSlider.disabled = !currentSong;
            minus.disabled = !currentSong;
            plus.disabled = !currentSong;
            reset.disabled = !currentSong;
        };

        const refreshStatus = async () => {
            if (disposed || requestInFlight) return;
            requestInFlight = true;
            try {
                const status = await folium.rpc.call('status');
                state.lastStatus = status;
                applyStatus(status);
            } catch (error) {
                if (!disposed) {
                    sourceLine.textContent = t('无法连接 PlayerCap 歌词桥主进程', 'Cannot reach the PlayerCap bridge process');
                    setDisabled(true);
                    progressSlider.disabled = true;
                }
                log?.info?.('[Panel] status poll failed.', error?.message || String(error));
            } finally {
                requestInFlight = false;
            }
        };

        const sendControl = async (action, label, positionMs = null) => {
            if (controlBusy || disposed) return { ok: false, reason: 'busy' };
            controlBusy = true;
            try {
                const result = action === 'seek'
                    ? await folium.rpc.call('seek', positionMs)
                    : await folium.rpc.call('control', action);
                if (result?.ok) {
                    if (action === 'seek') setMessage(`${t('已跳转到', 'Seeking to')} ${formatDuration(positionMs)}`, 'ok', true);
                    else setMessage(`${label} · ${t('已发送', 'sent')}`, 'ok', true);
                } else {
                    if (action === 'seek') pendingSeekMs = null;
                    setMessage(failureText(result?.reason || result?.message), 'error');
                }
                await refreshStatus();
                return result;
            } catch (error) {
                if (action === 'seek') pendingSeekMs = null;
                setMessage(`${t('控制失败', 'Control failed')}：${error?.message || error}`, 'error');
                return { ok: false, reason: 'control-failed' };
            } finally {
                controlBusy = false;
            }
        };

        prevButton.addEventListener('click', () => void sendControl('previous', t('上一首', 'Previous')));
        nextButton.addEventListener('click', () => void sendControl('next', t('下一首', 'Next')));
        toggleButton.addEventListener('click', () => {
            const label = playing ? t('暂停', 'Pause') : t('播放', 'Play');
            void sendControl('toggle', label);
        });

        progressSlider.addEventListener('pointerdown', (event) => {
            if (progressSlider.disabled || (event.button !== undefined && event.button !== 0)) return;
            dragging = true;
            previewMs = Number(progressSlider.value) || 0;
        });
        progressSlider.addEventListener('pointerup', () => {
            // If the pointer did not move the thumb there is no `change` event;
            // release the local drag hold on the next task once `change` had a
            // chance to commit a real seek.
            setTimeout(() => {
                if (!disposed && dragging) {
                    dragging = false;
                    void refreshStatus();
                }
            }, 0);
        });
        progressSlider.addEventListener('input', () => {
            if (progressSlider.disabled) return;
            dragging = true;
            previewMs = Number(progressSlider.value) || 0;
            updateProgressUi(previewMs, Number(progressSlider.max) || 0);
            setMessage(`${t('松开后跳转到', 'Release to seek to')} ${formatDuration(previewMs)}`);
        });
        progressSlider.addEventListener('change', () => {
            if (progressSlider.disabled) return;
            const value = Math.max(0, Number(progressSlider.value) || 0);
            dragging = false;
            previewMs = value;
            pendingSeekMs = value;
            seekHoldUntil = Date.now() + 2200;
            updateProgressUi(value, Number(progressSlider.max) || 0);
            setMessage(`${t('正在跳转到', 'Seeking to')} ${formatDuration(value)}…`);
            void sendControl('seek', t('跳转进度', 'Seek'), value);
        });
        progressSlider.addEventListener('pointercancel', () => {
            dragging = false;
            pendingSeekMs = null;
            setMessage('');
            void refreshStatus();
        });
        progressSlider.addEventListener('blur', () => {
            if (!dragging) return;
            dragging = false;
            void refreshStatus();
        });

        const applyOffset = (value) => {
            if (!currentSong) return;
            const offset = clampOffset(value);
            setOffsetSec(currentSong, offset);
            offsetSlider.value = String(offset);
            offsetValue.textContent = formatOffset(offset);
            setMessage('');
        };
        const nudgeOffset = (delta) => {
            if (!currentSong) return;
            applyOffset(getOffsetSec(currentSong) + delta);
        };
        offsetSlider.addEventListener('input', () => applyOffset(Number(offsetSlider.value)));

        applyStatus(null);
        const timerDispose = ctx.every(500, () => void refreshStatus());
        ctx.onDispose(timerDispose);
        void refreshStatus();

        return () => {
            disposed = true;
            if (messageTimer) clearTimeout(messageTimer);
            messageTimer = null;
            root.remove();
        };
    };

    return { mount };
};
