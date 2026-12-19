// overlay.mjs
// An in-app overlay registered as a Folium `stageLayers` entry in the
// `app.overlay` slot. While PlayerCap has an active external track it covers
// the host's own bottom playback capsule at exactly the same rect/bottom and
// renders a Folia-style glass capsule for the external player instead.
// The top-level layer is click-through; only the capsule takes pointer input.

const HIDE_STYLE_ID = 'smtc-bridge-hook-bar-hide';
const ROOT_CLASS = 'smtc-hook-bar-overlay-active';

const formatDuration = (ms) => {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

const iconSvg = (name, size = 18, fill = false) => {
    const paths = {
        previous: '<polygon points="19 20 9 12 19 4 19 20"></polygon><line x1="5" y1="19" x2="5" y2="5"></line>',
        next: '<polygon points="5 4 15 12 5 20 5 4"></polygon><line x1="19" y1="5" x2="19" y2="19"></line>',
        play: '<polygon points="6 3 20 12 6 21 6 3"></polygon>',
        pause: '<rect x="14" y="4" width="4" height="16" rx="1"></rect><rect x="6" y="4" width="4" height="16" rx="1"></rect>',
    };
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="${fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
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

const OVERLAY_CSS = `
    .hook-overlay-root { position: fixed; inset: 0; z-index: 1001; pointer-events: none; color: var(--text-primary, #f7f7f8); font-family: inherit; }
    .hook-overlay-root[data-visible="false"] { display: none; }
    .hook-overlay-anchor { position: fixed; box-sizing: border-box; padding: 0 16px; pointer-events: none; transform: translateX(-50%); }
    .hook-overlay-capsule {
        position: relative; width: 100%; box-sizing: border-box; padding: 12px; overflow: hidden;
        border: 1px solid rgba(255, 255, 255, .05); border-radius: 9999px;
        background: rgba(0, 0, 0, .4); color: var(--text-primary, #f7f7f8);
        -webkit-backdrop-filter: blur(24px); backdrop-filter: blur(24px);
        box-shadow: 0 25px 50px -12px rgba(0, 0, 0, .42); pointer-events: auto; cursor: pointer;
        transition: background-color .3s, border-color .3s;
    }
    .hook-overlay-root[data-daylight="1"] .hook-overlay-capsule { background: rgba(255, 255, 255, .6); border-color: rgba(255, 255, 255, .2); }
    .hook-overlay-grid { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; column-gap: 16px; row-gap: 8px; width: 100%; }
    .hook-overlay-play {
        grid-column: 1; grid-row: 1 / span 2; width: 48px; height: 48px; flex: 0 0 auto; padding: 0;
        display: flex; align-items: center; justify-content: center; border: 0; border-radius: 9999px;
        background: var(--text-primary, #fff); color: var(--bg-color, #09090b); box-shadow: 0 10px 15px -3px rgba(0, 0, 0, .28), 0 4px 6px -4px rgba(0, 0, 0, .28);
        cursor: pointer; transition: transform .16s cubic-bezier(.2, .8, .2, 1), opacity .15s;
    }
    .hook-overlay-play:hover:not(:disabled) { transform: scale(1.05); }
    .hook-overlay-play:active:not(:disabled) { transform: scale(.97); }
    .hook-overlay-play:disabled { opacity: .45; cursor: not-allowed; }
    .hook-overlay-center { grid-column: 2; grid-row: 1 / span 2; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
    .hook-overlay-title {
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
        color: var(--text-primary, #f7f7f8); font-size: 14px; font-weight: 700; line-height: 20px; text-align: center;
        user-select: none; -webkit-user-select: none;
    }
    .hook-overlay-progress-row { display: flex; align-items: center; gap: 12px; width: 100%; min-width: 0; }
    .hook-overlay-time {
        flex: 0 0 auto; width: 32px; overflow: visible; color: var(--text-primary, #f7f7f8); opacity: .6;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
        font-size: 10px; font-weight: 500; line-height: 15px; white-space: nowrap; user-select: none; -webkit-user-select: none;
    }
    .hook-overlay-time.is-current { text-align: right; }
    .hook-overlay-time.is-duration { text-align: left; }
    .hook-overlay-progress { position: relative; flex: 1 1 auto; min-width: 0; height: 6px; border-radius: 9999px; background: rgba(255, 255, 255, .1); cursor: pointer; }
    .hook-overlay-root[data-daylight="1"] .hook-overlay-progress { background: rgba(0, 0, 0, .05); }
    .hook-overlay-progress.is-disabled { opacity: .6; cursor: not-allowed; }
    .hook-overlay-fill { position: absolute; inset: 0 auto 0 0; width: 0%; height: 100%; border-radius: 9999px; background: var(--text-primary, #fff); pointer-events: none; }
    .hook-overlay-thumb {
        position: absolute; top: 50%; left: 0%; width: 12px; height: 12px; border-radius: 50%;
        background: var(--text-primary, #fff); transform: translate(-50%, -50%); opacity: 0; pointer-events: none; transition: opacity .15s;
    }
    .hook-overlay-progress:hover .hook-overlay-thumb, .hook-overlay-progress:focus-within .hook-overlay-thumb { opacity: 1; }
    .hook-overlay-range {
        position: absolute; left: 0; top: 50%; width: 100%; height: 22px; margin: 0; padding: 0; transform: translateY(-50%);
        opacity: 0; cursor: pointer; -webkit-appearance: none; appearance: none; background: transparent;
    }
    .hook-overlay-range:disabled { cursor: not-allowed; }
    .hook-overlay-range::-webkit-slider-runnable-track { height: 22px; background: transparent; }
    .hook-overlay-range::-webkit-slider-thumb { -webkit-appearance: none; width: 2px; height: 22px; background: transparent; }
    .hook-overlay-side { grid-column: 3; grid-row: 1 / span 2; display: flex; align-items: center; justify-content: flex-end; gap: 4px; }
    .hook-overlay-side-btn {
        width: 34px; height: 34px; padding: 8px; flex: 0 0 auto; display: flex; align-items: center; justify-content: center;
        border: 0; border-radius: 9999px; background: transparent; color: var(--text-primary, #f7f7f8);
        opacity: .4; cursor: pointer; user-select: none; -webkit-user-select: none;
        transition: opacity .15s, background-color .15s, transform .18s cubic-bezier(.2, .8, .2, 1);
    }
    .hook-overlay-side-btn:hover:not(:disabled) { opacity: 1; background: rgba(255, 255, 255, .1); }
    .hook-overlay-root[data-daylight="1"] .hook-overlay-side-btn:hover:not(:disabled) { background: rgba(0, 0, 0, .05); }
    .hook-overlay-side-btn:active:not(:disabled) { transform: scale(.9); }
    .hook-overlay-side-btn:disabled { opacity: .2; cursor: not-allowed; }
    .hook-overlay-toast {
        position: absolute; left: 50%; bottom: calc(100% + 10px); transform: translateX(-50%) translateY(4px);
        max-width: min(440px, calc(100vw - 48px)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        padding: 6px 12px; border-radius: 9999px; border: 1px solid rgba(255, 255, 255, .1); background: rgba(9, 12, 20, .82);
        color: #e8f0ff; font-size: 12px; line-height: 18px; pointer-events: none; opacity: 0;
        -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px); transition: opacity .16s, transform .16s;
    }
    .hook-overlay-toast[data-show="1"] { opacity: 1; transform: translateX(-50%) translateY(0); }
    .hook-overlay-toast[data-tone="error"] { color: #fecdd3; border-color: rgba(251, 113, 133, .32); }
    .hook-overlay-toast[data-tone="ok"] { color: #bbf7d0; border-color: rgba(74, 222, 128, .28); }
`;

const HIDE_ORIGINAL_CSS = `
    html.${ROOT_CLASS} [data-ponder="player-bar"] { opacity: 0 !important; pointer-events: none !important; }
`;

const failureText = (reason, zh) => {
    const zhMap = {
        'no-track': '当前没有外部歌曲',
        'read-only-player': '当前播放器未开放可写 hook，控制不可用',
        'unsupported-player': '当前播放器未开放可写 hook，控制不可用',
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
    return (zh ? zhMap : enMap)[reason] || reason || (zh ? '控制失败' : 'Control failed');
};

const originalBarAncestorsVisible = (bar) => {
    let node = bar.parentElement;
    while (node && node !== document.documentElement) {
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
        const opacity = Number(style.opacity);
        if (Number.isFinite(opacity) && opacity <= 0.05) return false;
        node = node.parentElement;
    }
    return true;
};

export const createHookOverlay = ({ folium, log, onEnterStage = null }) => {
    const mount = (container, ctx) => {
        const locale = ctx.locale || 'zh-CN';
        const zh = locale.toLowerCase().startsWith('zh');
        const t = (zhText, enText) => (zh ? zhText : enText);

        let hideStyle = document.getElementById(HIDE_STYLE_ID);
        let ownsHideStyle = false;
        if (!hideStyle) {
            hideStyle = document.createElement('style');
            hideStyle.id = HIDE_STYLE_ID;
            hideStyle.textContent = HIDE_ORIGINAL_CSS;
            document.head.appendChild(hideStyle);
            ownsHideStyle = true;
        }
        if (!container.querySelector('style[data-smtc-overlay-style]')) {
            container.appendChild(element('style', { 'data-smtc-overlay-style': 'hook-bar', text: OVERLAY_CSS }));
        }

        const playIcon = element('span', { class: 'hook-overlay-play-icon', html: iconSvg('play', 20, true) });
        const playButton = element('button', {
            class: 'hook-overlay-play', type: 'button',
            title: t('播放', 'Play'), 'aria-label': t('播放', 'Play'),
        }, [playIcon]);
        const title = element('div', { class: 'hook-overlay-title' });
        const currentTime = element('span', { class: 'hook-overlay-time is-current', text: '0:00' });
        const durationTime = element('span', { class: 'hook-overlay-time is-duration', text: '0:00' });
        const fill = element('div', { class: 'hook-overlay-fill' });
        const thumb = element('div', { class: 'hook-overlay-thumb' });
        const range = element('input', {
            class: 'hook-overlay-range', type: 'range', min: 0, max: 0, step: 100, value: 0,
            'aria-label': t('播放进度', 'Playback position'),
        });
        const track = element('div', { class: 'hook-overlay-progress' }, [fill, thumb, range]);
        const progressRow = element('div', { class: 'hook-overlay-progress-row' }, [currentTime, track, durationTime]);
        const center = element('div', { class: 'hook-overlay-center' }, [title, progressRow]);

        const previousButton = element('button', {
            class: 'hook-overlay-side-btn', type: 'button',
            title: t('上一首', 'Previous track'), 'aria-label': t('上一首', 'Previous track'),
            html: iconSvg('previous', 18, false),
        });
        const nextButton = element('button', {
            class: 'hook-overlay-side-btn', type: 'button',
            title: t('下一首', 'Next track'), 'aria-label': t('下一首', 'Next track'),
            html: iconSvg('next', 18, false),
        });
        const side = element('div', { class: 'hook-overlay-side' }, [previousButton, nextButton]);
        const grid = element('div', { class: 'hook-overlay-grid' }, [playButton, center, side]);
        const toast = element('div', { class: 'hook-overlay-toast', role: 'status', 'aria-live': 'polite' });
        const capsule = element('div', { class: 'hook-overlay-capsule', role: 'group', 'aria-label': t('外部播放器控制条', 'External player controls') }, [grid]);
        const anchor = element('div', { class: 'hook-overlay-anchor' }, [capsule, toast]);
        const root = element('div', { class: 'hook-overlay-root', 'data-visible': 'false', 'data-daylight': '0' }, [anchor]);
        container.appendChild(root);

        let disposed = false;
        let lastStatus = null;
        let currentTrackKey = null;
        let currentSong = null;
        let playing = false;
        let supported = false;
        let controlBusy = false;
        let requestInFlight = false;
        let dragging = false;
        let previewMs = 0;
        let pendingSeekMs = null;
        let seekHoldUntil = 0;
        let messageTimer = null;
        let rootActivated = false;
        let capabilityKey = null;

        const applyTheme = () => {
            const theme = ctx.getTheme();
            root.dataset.daylight = theme?.isDaylight ? '1' : '0';
        };
        applyTheme();
        ctx.onDispose(ctx.onChange(applyTheme));

        const setOverlayActive = (active) => {
            if (active === rootActivated) return;
            rootActivated = active;
            document.documentElement.classList.toggle(ROOT_CLASS, active);
        };

        const showToast = (text, tone = '', durationMs = 2400) => {
            if (messageTimer) clearTimeout(messageTimer);
            messageTimer = null;
            toast.textContent = text || '';
            toast.dataset.tone = tone || '';
            toast.dataset.show = text ? '1' : '0';
            if (text) {
                messageTimer = setTimeout(() => {
                    messageTimer = null;
                    if (!disposed) {
                        toast.dataset.show = '0';
                        toast.textContent = '';
                    }
                }, durationMs);
            }
        };

        const updateProgressUi = (positionMs, durationMs) => {
            const max = Math.max(0, Number(durationMs) || 0);
            const shown = Math.max(0, Math.min(max > 0 ? max : Number(positionMs) || 0, Number(positionMs) || 0));
            range.max = String(max);
            range.step = String(max > 0 && max < 60000 ? 100 : 100);
            range.value = String(shown);
            range.setAttribute('aria-valuetext', `${formatDuration(shown)} / ${formatDuration(max)}`);
            const percent = max > 0 ? Math.max(0, Math.min(100, (shown / max) * 100)) : 0;
            fill.style.width = `${percent}%`;
            thumb.style.left = `${percent}%`;
            currentTime.textContent = formatDuration(shown);
            durationTime.textContent = formatDuration(max);
        };

        const setControlsEnabled = (enabled) => {
            previousButton.disabled = !enabled;
            nextButton.disabled = !enabled;
            playButton.disabled = !enabled;
        };

        const applyStatus = (status) => {
            if (disposed) return;
            lastStatus = status;
            const pc = status?.playerCap || {};
            const media = status?.media || {};
            const trackInfo = status?.track || null;
            const connected = Boolean(pc.connected);
            supported = Boolean(status?.control?.supported);
            playing = Boolean(trackInfo && (trackInfo.status === 'Playing' || media.status === 'Playing'));
            const durationMs = Math.max(0, Number(media.durationMs) || Number(trackInfo?.durationMs) || 0);

            if (!connected || !trackInfo) {
                currentTrackKey = null;
                currentSong = null;
                capabilityKey = null;
                pendingSeekMs = null;
                dragging = false;
                setOverlayActive(false);
                root.dataset.visible = 'false';
                return;
            }

            currentSong = { ...trackInfo, title: trackInfo.title || trackInfo.name || '', artist: trackInfo.artist || '' };
            const nextKey = currentSong.key || `${currentSong.title}|${currentSong.artist}`;
            if (nextKey !== currentTrackKey) {
                currentTrackKey = nextKey;
                pendingSeekMs = null;
                dragging = false;
                seekHoldUntil = 0;
                showToast('', '');
            }
            title.textContent = currentSong.title || t('未知歌曲', 'Unknown track');
            title.title = currentSong.artist
                ? `${currentSong.title} — ${currentSong.artist}`
                : (currentSong.title || '');
            const playTitle = playing ? t('暂停', 'Pause') : t('播放', 'Play');
            playIcon.innerHTML = iconSvg(playing ? 'pause' : 'play', 20, true);
            playButton.title = playTitle;
            playButton.setAttribute('aria-label', playTitle);
            setControlsEnabled(supported);
            range.disabled = !supported || durationMs <= 0;
            track.classList.toggle('is-disabled', !supported || durationMs <= 0);

            const nextCapabilityKey = `${supported}|${status?.control?.backend || ''}`;
            if (capabilityKey !== null && nextCapabilityKey !== capabilityKey) showToast('', '');
            capabilityKey = nextCapabilityKey;

            let shownMs = Math.max(0, Number(media.positionMs) || 0);
            if (pendingSeekMs !== null) {
                if (Math.abs(shownMs - pendingSeekMs) <= 1200 || Date.now() >= seekHoldUntil) pendingSeekMs = null;
                else shownMs = pendingSeekMs;
            }
            if (dragging) shownMs = previewMs;
            updateProgressUi(shownMs, durationMs);
            syncGeometry();
        };

        const refreshStatus = async () => {
            if (disposed || requestInFlight) return;
            requestInFlight = true;
            try {
                applyStatus(await folium.rpc.call('status'));
            } catch (error) {
                log?.info?.('[Overlay] status poll failed.', error?.message || String(error));
            } finally {
                requestInFlight = false;
            }
        };

        const syncGeometry = () => {
            if (disposed) return;
            if (!lastStatus?.track || !lastStatus?.playerCap?.connected) {
                setOverlayActive(false);
                root.dataset.visible = 'false';
                return;
            }
            const original = document.querySelector('[data-ponder="player-bar"]');
            if (!original || !original.isConnected) {
                setOverlayActive(false);
                root.dataset.visible = 'false';
                return;
            }
            const rect = original.getBoundingClientRect();
            if (!(rect.width > 30 && rect.height > 12) || !originalBarAncestorsVisible(original)) {
                setOverlayActive(false);
                root.dataset.visible = 'false';
                return;
            }
            const width = Math.min(512, window.innerWidth);
            anchor.style.width = `${width}px`;
            anchor.style.left = `${rect.left + rect.width / 2}px`;
            anchor.style.bottom = `${Math.max(0, Math.round(window.innerHeight - rect.bottom))}px`;
            root.dataset.visible = 'true';
            setOverlayActive(true);
        };

        const sendAction = async (action, label) => {
            if (controlBusy || disposed) return;
            controlBusy = true;
            try {
                const result = await folium.rpc.call('control', action);
                if (result?.ok) showToast(`${label} · ${t('已发送', 'sent')}`, 'ok', 1500);
                else showToast(failureText(result?.reason || result?.message, zh), 'error', 3600);
                await refreshStatus();
            } catch (error) {
                showToast(`${t('控制失败', 'Control failed')}：${error?.message || error}`, 'error', 3600);
            } finally {
                controlBusy = false;
            }
        };

        const sendSeek = async (positionMs) => {
            if (controlBusy || disposed) {
                pendingSeekMs = null;
                return;
            }
            controlBusy = true;
            try {
                const result = await folium.rpc.call('seek', positionMs);
                if (result?.ok) showToast(`${t('已跳转到', 'Seeking to')} ${formatDuration(positionMs)}`, 'ok', 1600);
                else {
                    pendingSeekMs = null;
                    showToast(failureText(result?.reason || result?.message, zh), 'error', 3600);
                }
                await refreshStatus();
            } catch (error) {
                pendingSeekMs = null;
                showToast(`${t('跳转失败', 'Seek failed')}：${error?.message || error}`, 'error', 3600);
            } finally {
                controlBusy = false;
            }
        };

        previousButton.addEventListener('click', () => void sendAction('previous', t('上一首', 'Previous')));
        nextButton.addEventListener('click', () => void sendAction('next', t('下一首', 'Next')));
        playButton.addEventListener('click', () => {
            const label = playing ? t('暂停', 'Pause') : t('播放', 'Play');
            void sendAction('toggle', label);
        });
        // Like Folia's own capsule, clicking its body enters the player/stage.
        // Controls and the seek bar keep their own behavior and never navigate.
        capsule.addEventListener('click', (event) => {
            const target = event.target;
            if (target && typeof target.closest === 'function'
                && target.closest('button, input, .hook-overlay-progress')) return;
            try {
                if (typeof onEnterStage === 'function') onEnterStage();
                else folium.ui?.navigate?.('player');
            } catch (error) {
                log?.info?.('[Overlay] could not enter the player/stage.', error?.message || String(error));
            }
        });

        range.addEventListener('pointerdown', (event) => {
            if (range.disabled || (event.button !== undefined && event.button !== 0)) return;
            dragging = true;
            previewMs = Number(range.value) || 0;
        });
        range.addEventListener('input', () => {
            if (range.disabled) return;
            dragging = true;
            previewMs = Number(range.value) || 0;
            updateProgressUi(previewMs, Number(range.max) || 0);
            showToast(`${t('松开后跳转到', 'Release to seek to')} ${formatDuration(previewMs)}`, '', 700);
        });
        range.addEventListener('change', () => {
            if (range.disabled) return;
            const value = Math.max(0, Math.min(Number(range.max) || 0, Number(range.value) || 0));
            dragging = false;
            previewMs = value;
            pendingSeekMs = value;
            seekHoldUntil = Date.now() + 2200;
            updateProgressUi(value, Number(range.max) || 0);
            void sendSeek(value);
        });
        range.addEventListener('pointerup', () => {
            setTimeout(() => {
                if (!disposed && dragging) {
                    dragging = false;
                    void refreshStatus();
                }
            }, 0);
        });
        range.addEventListener('pointercancel', () => {
            dragging = false;
            pendingSeekMs = null;
            void refreshStatus();
        });
        range.addEventListener('blur', () => {
            if (!dragging) return;
            dragging = false;
            void refreshStatus();
        });

        const onResize = () => syncGeometry();
        window.addEventListener('resize', onResize);

        ctx.every(400, () => void refreshStatus());
        ctx.every(180, syncGeometry);
        void refreshStatus();

        return () => {
            disposed = true;
            if (messageTimer) clearTimeout(messageTimer);
            window.removeEventListener('resize', onResize);
            setOverlayActive(false);
            document.documentElement.classList.remove(ROOT_CLASS);
            if (ownsHideStyle) {
                try { hideStyle?.remove(); } catch { /* already removed */ }
            }
            root.remove();
        };
    };

    return { mount };
};
