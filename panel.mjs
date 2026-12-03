// panel.mjs
// The "歌词工具" player-panel tab: per-song lyric delay and a manual lyric
// search that follows Folia's own look (cards, rounded pills, accent color)
// and works for both Folium providers and the anonymous Qishui source.
//
// The host's native LyricMatchWindow is internal and refuses stage songs, so
// this panel reproduces the same workflow instead of opening that window.

const OFFSET_STEP = 0.1;
const OFFSET_MIN = -3;
const OFFSET_MAX = 3;
const SEARCH_LIMIT = 10;

const PROVIDERS = [
    { id: 'netease', label: { zh: '网易云', en: 'NetEase' } },
    { id: 'qq', label: { zh: 'QQ 音乐', en: 'QQ Music' } },
    { id: 'kugou', label: { zh: '酷狗', en: 'Kugou' } },
    { id: 'qishui', label: { zh: '汽水音乐', en: 'Qishui' } },
];

const clean = value => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');
const primaryArtist = value => clean(value).split(/\s*\/\s*/)[0] || clean(value);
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
        search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
        auto: '<path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
        music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
        check: '<path d="m5 13 4 4L19 7"/>',
    };
    return `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ''}</svg>`;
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

const button = (name, title, onClick) => element('button', {
    class: 'smtc-icon-btn',
    type: 'button',
    title,
    'aria-label': title,
    html: iconSvg(name),
    onClick,
});

export const createLyricsPanel = ({
    folium,
    state,
    cacheKeyOf,
    getOffsetSec,
    setOffsetSec,
    applyManual,
    rematchAuto,
    log,
}) => {
    const mount = (container, ctx) => {
        const locale = ctx.locale || 'zh-CN';
        const zh = locale.toLowerCase().startsWith('zh');
        const t = (zhText, enText) => (zh ? zhText : enText);
        const providerName = id => ({
            netease: t('网易云', 'NetEase'),
            qq: t('QQ 音乐', 'QQ Music'),
            kugou: t('酷狗', 'Kugou'),
            qishui: t('汽水音乐', 'Qishui'),
        }[id] || id || t('未知来源', 'Unknown'));

        if (!container.querySelector('.smtc-panel')) {
            const style = element('style', {
                text: `
                    .smtc-panel { display: flex; flex-direction: column; gap: 12px; padding: 14px; max-height: 100%; overflow-y: auto; color: var(--smtc-fg); font: inherit; }
                    .smtc-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
                    .smtc-title { font-size: 14px; font-weight: 700; letter-spacing: -.01em; }
                    .smtc-sub { margin-top: 3px; font-size: 10.5px; color: var(--smtc-muted); }
                    .smtc-card { padding: 12px; border: 1px solid var(--smtc-border); border-radius: 14px; background: var(--smtc-card); }
                    .smtc-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
                    .smtc-label { font-size: 11px; color: var(--smtc-muted); letter-spacing: .04em; }
                    .smtc-value { font: 11px ui-monospace, SFMono-Regular, Consolas, monospace; color: var(--smtc-fg); }
                    .smtc-icon-btn { width: 28px; height: 28px; flex: 0 0 auto; display: inline-grid; place-items: center; border: 1px solid var(--smtc-border); border-radius: 50%; background: transparent; color: var(--smtc-muted); cursor: pointer; transition: color .15s, border-color .15s, background .15s; }
                    .smtc-icon-btn:hover { color: var(--smtc-accent); border-color: var(--smtc-accent); }
                    .smtc-icon-btn:active { background: var(--smtc-hover); }
                    .smtc-btns { display: flex; align-items: center; gap: 6px; }
                    .smtc-slider { width: 100%; margin: 11px 0 2px; accent-color: var(--smtc-accent); cursor: pointer; }
                    .smtc-hint { margin-top: 6px; font-size: 10px; line-height: 1.55; color: var(--smtc-muted); }
                    .smtc-search-row { display: flex; align-items: center; gap: 7px; margin-top: 10px; }
                    .smtc-input { flex: 1; min-width: 0; height: 32px; padding: 0 10px; border: 1px solid var(--smtc-border); border-radius: 9px; background: transparent; color: var(--smtc-fg); font: inherit; font-size: 12px; outline: none; }
                    .smtc-input::placeholder { color: var(--smtc-muted); opacity: .75; }
                    .smtc-input:focus { border-color: var(--smtc-accent); }
                    .smtc-search-btn { height: 32px; padding: 0 12px; display: inline-flex; align-items: center; gap: 5px; border: 0; border-radius: 9px; background: var(--smtc-accent); color: var(--smtc-accent-contrast); font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; }
                    .smtc-search-btn:disabled { opacity: .55; cursor: default; }
                    .smtc-tabs { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 10px; }
                    .smtc-tab { height: 23px; padding: 0 9px; border: 1px solid var(--smtc-border); border-radius: 999px; background: transparent; color: var(--smtc-muted); font: inherit; font-size: 10px; cursor: pointer; }
                    .smtc-tab:hover { color: var(--smtc-fg); }
                    .smtc-tab.is-active { background: var(--smtc-accent); border-color: var(--smtc-accent); color: var(--smtc-accent-contrast); }
                    .smtc-msg { margin-top: 9px; font-size: 10px; line-height: 1.5; color: var(--smtc-muted); }
                    .smtc-msg.is-error { color: #fb7185; }
                    .smtc-msg.is-ok { color: #34d399; }
                    .smtc-results { display: flex; flex-direction: column; gap: 2px; max-height: 190px; overflow-y: auto; margin-top: 7px; }
                    .smtc-result { display: flex; align-items: center; gap: 8px; padding: 7px 6px; border-radius: 8px; cursor: pointer; text-align: left; border: 0; background: transparent; color: inherit; font: inherit; }
                    .smtc-result:hover { background: var(--smtc-hover); }
                    .smtc-result-main { min-width: 0; flex: 1; }
                    .smtc-result-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--smtc-fg); }
                    .smtc-result-meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 1px; font-size: 10px; color: var(--smtc-muted); }
                    .smtc-result-time { flex: 0 0 auto; font: 9.5px ui-monospace, Consolas, monospace; color: var(--smtc-muted); }
                    .smtc-empty { padding: 8px 2px; font-size: 10.5px; line-height: 1.6; color: var(--smtc-muted); }
                    .smtc-live { width: 5px; height: 5px; border-radius: 50%; background: var(--smtc-accent); box-shadow: 0 0 7px var(--smtc-accent); }
                `,
            });
            container.appendChild(style);
            container.appendChild(element('style', {
                text: `
                    .smtc-panel { height: 100%; box-sizing: border-box; gap: 11px; padding: 16px 14px 18px; }
                    .smtc-panel.is-results { overflow: hidden; }
                    .smtc-panel.is-results .smtc-offset-card { display: none; }
                    .smtc-panel.is-results .smtc-search-card { flex: 1; min-height: 0; display: flex; flex-direction: column; }
                    .smtc-panel.is-results .smtc-results { flex: 1; min-height: 0; max-height: none; }
                    .smtc-inline-actions { display: flex; align-items: center; gap: 6px; }
                    .smtc-panel .smtc-back { display: none; }
                    .smtc-panel.is-results .smtc-back { display: inline-flex; }
                    .smtc-panel::-webkit-scrollbar { width: 4px; }
                    .smtc-panel::-webkit-scrollbar-thumb { background: var(--smtc-border-strong); border-radius: 999px; }
                    .smtc-head { align-items: center; }
                    .smtc-title { font-size: 15.5px; letter-spacing: -.015em; }
                    .smtc-sub { margin-top: 4px; font-size: 11.5px; line-height: 1.45; }
                    .smtc-badge { display: inline-flex; align-items: center; gap: 5px; height: 21px; padding: 0 7px; border: 1px solid var(--smtc-border-strong); border-radius: 999px; color: var(--smtc-muted); font-size: 8.5px; font-weight: 650; letter-spacing: .08em; }
                    .smtc-badge.is-live { color: var(--smtc-accent); border-color: color-mix(in srgb, var(--smtc-accent) 45%, transparent); }
                    .smtc-source { margin-top: 6px; font-size: 10px; line-height: 1.4; color: var(--smtc-muted); opacity: .9; }
                    .smtc-source b { color: var(--smtc-fg); font-weight: 550; }
                    .smtc-card { padding: 14px; border-radius: 16px; border-color: var(--smtc-border-strong); }
                    .smtc-label { font-size: 11.5px; }
                    .smtc-value { font-size: 13px; font-weight: 600; }
                    .smtc-hint { font-size: 10.5px; line-height: 1.65; opacity: .82; }
                    .smtc-btn-row { display: flex; justify-content: flex-end; align-items: center; gap: 6px; margin-top: 9px; }
                    .smtc-icon-btn { width: 30px; height: 30px; border-color: var(--smtc-border-strong); color: var(--smtc-fg); opacity: .78; }
                    .smtc-icon-btn:hover { opacity: 1; background: var(--smtc-hover); }
                    .smtc-icon-btn:disabled { opacity: .28; cursor: default; border-color: var(--smtc-border); }
                    .smtc-icon-btn:disabled:hover { color: var(--smtc-fg); background: transparent; }
                    .smtc-slider { -webkit-appearance: none; appearance: none; height: 18px; background: transparent; margin: 12px 0 3px; }
                    .smtc-slider:disabled { opacity: .35; }
                    .smtc-slider::-webkit-slider-runnable-track { height: 3px; border-radius: 999px; background: var(--smtc-track); }
                    .smtc-slider::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 14px; height: 14px; margin-top: -5.5px; border-radius: 50%; border: 2px solid var(--smtc-thumb-ring); background: var(--smtc-accent); box-shadow: 0 1px 5px rgba(0,0,0,.32); }
                    .smtc-search-row { gap: 8px; margin-top: 12px; }
                    .smtc-input { height: 36px; border-radius: 10px; border-color: var(--smtc-border-strong); background: var(--smtc-input); font-size: 12.5px; }
                    .smtc-search-btn { height: 36px; padding: 0 13px; border-radius: 10px; font-size: 12px; }
                    .smtc-tabs { gap: 6px; margin-top: 11px; }
                    .smtc-tab { height: 25px; padding: 0 10px; font-size: 10.5px; border-color: var(--smtc-border-strong); }
                    .smtc-mini-btn { height: 26px; padding: 0 9px; display: inline-flex; align-items: center; gap: 4px; border: 1px solid var(--smtc-border-strong); border-radius: 999px; background: transparent; color: var(--smtc-muted); font: inherit; font-size: 10.5px; cursor: pointer; }
                    .smtc-mini-btn:hover { color: var(--smtc-accent); border-color: var(--smtc-accent); }
                    .smtc-mini-btn:disabled { opacity: .35; cursor: default; }
                    .smtc-msg { margin-top: 10px; font-size: 10.5px; line-height: 1.55; min-height: 0; }
                    .smtc-results { max-height: 205px; margin-top: 8px; }
                    .smtc-results::-webkit-scrollbar { width: 3px; }
                    .smtc-results::-webkit-scrollbar-thumb { background: var(--smtc-border-strong); border-radius: 999px; }
                    .smtc-result { padding: 8px 7px; gap: 9px; }
                    .smtc-result-title { font-size: 12.5px; line-height: 1.35; }
                    .smtc-result-meta { font-size: 10.5px; line-height: 1.45; }
                    .smtc-result-time { font-size: 10px; opacity: .8; }
                    .smtc-empty { padding: 9px 2px; font-size: 11px; line-height: 1.65; }
                    .smtc-live { width: 6px; height: 6px; opacity: .8; }
                `,
            }));
        }

        const root = element('div', { class: 'smtc-panel' });
        const title = element('div', { class: 'smtc-title', text: t('歌词控制', 'Lyric controls') });
        const sourceLine = element('div', { class: 'smtc-source' });
        const stageBadge = element('div', { class: 'smtc-badge' }, [
            element('span', { class: 'smtc-live' }),
            element('span', { text: 'STAGE' }),
        ]);
        const head = element('div', { class: 'smtc-head' }, [
            element('div', {}, [title, sourceLine]),
            stageBadge,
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
        const minus = button('minus', t('提前 0.1 秒', '0.1s earlier'), () => nudgeOffset(-OFFSET_STEP));
        const plus = button('plus', t('延后 0.1 秒', '0.1s later'), () => nudgeOffset(OFFSET_STEP));
        const reset = button('reset', t('重置延迟', 'Reset delay'), () => applyOffset(0));
        const offsetCard = element('div', { class: 'smtc-card smtc-offset-card' }, [
            element('div', { class: 'smtc-row' }, [
                element('div', { class: 'smtc-label', text: t('歌词延迟', 'Lyric delay') }),
                offsetValue,
            ]),
            offsetSlider,
            element('div', { class: 'smtc-btn-row' }, [minus, plus, reset]),
            element('div', { class: 'smtc-hint', text: t('正数 = 更晚 · 仅作用于舞台歌词', 'Positive = later · stage lyrics only') }),
        ]);

        const searchInput = element('input', {
            class: 'smtc-input',
            type: 'search',
            placeholder: t('搜索歌名 / 歌手', 'Search title / artist'),
            'aria-label': t('搜索歌词', 'Search lyrics'),
        });
        const searchButton = element('button', {
            class: 'smtc-search-btn',
            type: 'button',
            html: `${iconSvg('search')}<span>${t('搜索', 'Search')}</span>`,
            onClick: () => void runSearch(),
        });
        const tabs = element('div', { class: 'smtc-tabs' });
        const message = element('div', { class: 'smtc-msg' });
        const results = element('div', { class: 'smtc-results' });
        const autoButton = element('button', {
            class: 'smtc-mini-btn',
            type: 'button',
            title: t('清掉本曲的歌词缓存并重新自动匹配', 'Clear this track’s lyrics and match again'),
            html: `${iconSvg('auto')}<span>${t('自动匹配', 'Auto')}</span>`,
            onClick: () => void autoMatch(),
        });
        const backButton = element('button', {
            class: 'smtc-mini-btn smtc-back',
            type: 'button',
            text: t('← 返回', '← Back'),
            onClick: () => {
                showTools();
                clearResults();
                setMessage('');
            },
        });
        const searchCard = element('div', { class: 'smtc-card smtc-search-card' }, [
            element('div', { class: 'smtc-row' }, [
                element('div', { class: 'smtc-label', text: t('搜索歌词', 'Search lyrics') }),
                element('div', { class: 'smtc-inline-actions' }, [backButton, autoButton]),
            ]),
            element('div', { class: 'smtc-search-row' }, [searchInput, searchButton]),
            tabs,
            message,
            results,
        ]);

        root.append(head, offsetCard, searchCard);
        container.appendChild(root);

        const fitHeight = (size) => {
            const height = Number(size?.height) || container.clientHeight || container.getBoundingClientRect().height;
            if (height > 120) root.style.height = `${Math.floor(height)}px`;
        };
        fitHeight();
        ctx.onDispose(ctx.onResize(fitHeight));

        let currentSong = null;
        let currentKey = null;
        let source = 'netease';
        let searching = false;
        let disposed = false;
        let lastDefaultQuery = '';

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
            root.style.setProperty('--smtc-input', dark ? 'rgba(0,0,0,.16)' : 'rgba(255,255,255,.55)');
            root.style.setProperty('--smtc-track', dark ? 'rgba(255,255,255,.2)' : 'rgba(0,0,0,.14)');
            root.style.setProperty('--smtc-thumb-ring', dark ? 'rgba(0,0,0,.3)' : 'rgba(255,255,255,.9)');
        };
        applyTheme();
        ctx.onDispose(ctx.onChange(applyTheme));

        const songOf = () => {
            const stage = state.currentStageSong;
            if (!stage) return null;
            const track = state.currentTrack;
            if (track && cacheKeyOf(track.title, track.artist) === cacheKeyOf(stage.title, stage.artist)) {
                return track;
            }
            return stage;
        };


        const setMessage = (text, tone = '') => {
            message.textContent = text || '';
            message.className = `smtc-msg${tone ? ` is-${tone}` : ''}`;
        };

        const showTools = () => {
            root.classList.remove('is-results');
        };

        const showResults = () => {
            root.classList.add('is-results');
        };

        const syncSong = () => {
            if (disposed) return;
            const song = songOf();
            const nextKey = song ? cacheKeyOf(song.title, song.artist) : null;
            if (nextKey !== currentKey) {
                currentSong = song;
                currentKey = nextKey;
                const defaultQuery = song ? `${song.title || ''} ${primaryArtist(song.artist)}`.trim() : '';
                if (!searchInput.value || searchInput.value === lastDefaultQuery) {
                    searchInput.value = defaultQuery;
                }
                lastDefaultQuery = defaultQuery;
                showTools();
                results.replaceChildren();
                setMessage(song ? '' : t('当前没有舞台跟随歌曲。先让外部播放器播放，并在首页打开「舞台」。', 'No stage track. Start an external player and open the Stage first.'));
                clearResults();
                searchInput.disabled = !song;
                searchButton.disabled = !song || searching;
                autoButton.disabled = !song;
            }
            stageBadge.classList.toggle('is-live', Boolean(song));
            const entry = currentKey ? state.cache?.get(currentKey) : null;
            if (!song) {
                sourceLine.textContent = t('未连接舞台', 'Stage not connected');
            } else if (entry?.lines?.length) {
                const flags = [entry.isWordByWord ? t('逐字', 'word-by-word') : '', entry.manual ? t('手动', 'manual') : ''].filter(Boolean).join(' · ');
                sourceLine.textContent = `${t('当前歌词', 'Current lyrics')}：${providerName(entry.providerId)} · ${entry.lines.length} ${t('行', 'lines')}${flags ? ` · ${flags}` : ''}`;
            } else if (state.inFlight?.has(currentKey)) {
                sourceLine.textContent = t('当前歌词：自动匹配中…', 'Current lyrics: matching…');
            } else {
                sourceLine.textContent = t('当前歌词：尚未匹配', 'Current lyrics: not matched yet');
            }
            const offset = getOffsetSec(song);
            offsetSlider.value = String(offset);
            offsetValue.textContent = formatOffset(offset);
            offsetSlider.disabled = !song;
            minus.disabled = !song;
            plus.disabled = !song;
            reset.disabled = !song;
        };

        const clearResults = () => {
            results.replaceChildren();
            if (currentSong) {
                results.appendChild(element('div', { class: 'smtc-empty', text: t('输入关键词，选择一首歌把歌词应用到当前舞台歌曲。', 'Type a query and pick a song to apply its lyrics to the stage track.') }));
            }
        };

        const applyOffset = (value) => {
            if (!currentSong) return;
            const offset = clampOffset(value);
            setOffsetSec(currentSong, offset);
            offsetSlider.value = String(offset);
            offsetValue.textContent = formatOffset(offset);
        };

        const nudgeOffset = (delta) => {
            if (!currentSong) return;
            applyOffset(getOffsetSec(currentSong) + delta);
        };

        offsetSlider.addEventListener('input', () => {
            applyOffset(Number(offsetSlider.value));
        });

        const renderTabs = () => {
            tabs.replaceChildren();
            for (const provider of PROVIDERS) {
                const tab = element('button', {
                    class: `smtc-tab${provider.id === source ? ' is-active' : ''}`,
                    type: 'button',
                    text: provider.label[zh ? 'zh' : 'en'],
                    onClick: () => {
                        if (searching) return;
                        source = provider.id;
                        showTools();
                        clearResults();
                        setMessage('');
                        renderTabs();
                    },
                });
                tabs.appendChild(tab);
            }
        };
        renderTabs();

        const searchProvider = async (query) => {
            if (source === 'qishui') {
                const result = await folium.rpc.call('qishui-search', query);
                if (!result?.ok) throw new Error(result?.error?.message || 'qishui-search-failed');
                return (result.items || []).map(item => ({
                    id: item.id,
                    title: item.title,
                    artist: item.artist,
                    album: item.album,
                    durationMs: item.durationMs,
                    kind: 'qishui',
                }));
            }
            if (!folium.omni) throw new Error('folio-omni-unavailable');
            const page = await folium.omni.searchSongs(query, { providerId: source, limit: SEARCH_LIMIT });
            return (page?.items || []).map(song => {
                let durationMs = 0;
                try { durationMs = Number(folium.omni.describeSong(song)?.durationMs) || 0; } catch { /* optional */ }
                return {
                    id: song.id,
                    title: song.title,
                    artist: song.artist,
                    album: song.album,
                    durationMs,
                    kind: 'omni',
                    song,
                };
            });
        };

        const runSearch = async () => {
            if (searching || !currentSong) return;
            const query = clean(searchInput.value) || `${currentSong.title || ''} ${primaryArtist(currentSong.artist)}`.trim();
            if (!query) return;
            searching = true;
            searchButton.disabled = true;
            clearResults();
            setMessage(t('搜索中…', 'Searching…'));
            try {
                const candidates = (await searchProvider(query)).filter(item => clean(item.title));
                if (disposed) return;
                if (candidates.length === 0) {
                    showResults();
                    setMessage(t('没有搜到歌词候选。', 'No lyric candidates found.'));
                    return;
                }
                results.replaceChildren();
                for (const candidate of candidates.slice(0, SEARCH_LIMIT)) {
                    const row = element('button', { class: 'smtc-result', type: 'button' }, [
                        element('div', { class: 'smtc-result-main' }, [
                            element('div', { class: 'smtc-result-title', text: candidate.title || '?' }),
                            element('div', { class: 'smtc-result-meta', text: `${candidate.artist || t('未知歌手', 'Unknown artist')}${candidate.album ? ` · ${candidate.album}` : ''}` }),
                        ]),
                        element('div', { class: 'smtc-result-time', text: candidate.durationMs ? formatDuration(candidate.durationMs) : '' }),
                    ]);
                    row.addEventListener('click', () => void chooseCandidate(candidate, row));
                    results.appendChild(row);
                }
                setMessage(t(`找到 ${candidates.length} 条，点一条应用。`, `${candidates.length} found; pick one to apply.`));
                showResults();
            } catch (error) {
                log.warn('[Panel] lyric search failed.', error);
                setMessage(`${t('搜索失败', 'Search failed')}：${error?.message || error}`, 'error');
            } finally {
                searching = false;
                if (searchButton.isConnected) searchButton.disabled = !currentSong;
            }
        };

        const chooseCandidate = async (candidate, row) => {
            if (!currentSong || !currentKey || disposed) return;
            if (searching) return;
            searching = true;
            setMessage(t('正在读取歌词…', 'Reading lyrics…'));
            row?.style?.setProperty('opacity', '.6');
            try {
                let lines = [];
                let wordByWord = false;
                if (candidate.kind === 'qishui') {
                    const result = await folium.rpc.call('qishui-lyrics', candidate.id);
                    if (!result?.ok) throw new Error(result?.reason || 'qishui-lyrics-failed');
                    lines = result.lines || [];
                    wordByWord = Boolean(result.wordByWord);
                } else {
                    const result = await folium.omni.getLyrics(candidate.song);
                    lines = result?.lines || [];
                    wordByWord = Boolean(result?.isWordByWord);
                }
                if (!lines.length) throw new Error(t('这个候选没有歌词', 'This candidate has no lyrics'));
                if (disposed || !currentSong || cacheKeyOf(currentSong.title, currentSong.artist) !== currentKey) return;
                applyManual(currentSong, {
                    lines,
                    providerId: source,
                    sourceTitle: candidate.title,
                    sourceArtist: candidate.artist,
                    isWordByWord: wordByWord,
                    manual: true,
                    at: Date.now(),
                });
                showTools();
                clearResults();
                setMessage(t(`已应用：${candidate.title}（${lines.length} 行${wordByWord ? '，逐字' : ''}）`, `Applied: ${candidate.title} (${lines.length} lines${wordByWord ? ', word-by-word' : ''})`), 'ok');
            } catch (error) {
                log.warn('[Panel] lyric apply failed.', error);
                setMessage(`${t('应用失败', 'Apply failed')}：${error?.message || error}`, 'error');
            } finally {
                searching = false;
                row?.style?.removeProperty('opacity');
                searchButton.disabled = !currentSong;
            }
        };

        const autoMatch = async () => {
            if (!currentSong || disposed) return;
            setMessage(t('已清掉本曲缓存，重新自动匹配…', 'Cache cleared; matching again…'));
            try {
                await rematchAuto(currentSong);
                setMessage(t('已重新自动匹配。', 'Automatic match finished.'), 'ok');
            } catch (error) {
                setMessage(`${t('自动匹配失败', 'Auto match failed')}：${error?.message || error}`, 'error');
            }
        };

        searchInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                void runSearch();
            }
        });

        const timerDispose = ctx.every(700, syncSong);
        ctx.onDispose(timerDispose);
        syncSong();

        return () => {
            disposed = true;
            root.remove();
        };
    };

    return { mount };
};
