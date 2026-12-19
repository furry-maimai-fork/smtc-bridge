// stageNavigation.mjs
// Folia's public mod UI API can navigate only between `home` and `player`.
// The actual Stage player is opened by the host's Stage home entry
// (`[data-stage-active]`), whose click switches playback context to Stage and
// then enters the player view. Clicking the overlay capsule uses that real
// entry instead of plain navigate('player'), which would only show the normal
// Folia lyric visualizer (not the Stage session's moving clock/lyrics).

const DEFAULT_NOT_FOUND = '没有找到舞台入口：请确认「舞台模式」已开启并选择 Stage API。';

export const createStageEntryNavigator = ({
    folium,
    log = null,
    documentRef = globalThis.document,
    windowRef = globalThis.window,
    timeoutMs = 2600,
    intervalMs = 50,
    setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimer = id => globalThis.clearTimeout(id),
    notFoundMessage = DEFAULT_NOT_FOUND,
} = {}) => {
    let active = true;
    let sequence = 0;
    const timers = new Map();

    const schedule = (fn, ms) => {
        if (!active) return null;
        const id = ++sequence;
        const handle = setTimer(() => {
            timers.delete(id);
            if (active) fn();
        }, Math.max(0, ms));
        timers.set(id, handle);
        return id;
    };

    const findVisibleStageEntry = () => {
        let nodes = [];
        try {
            nodes = [...(documentRef?.querySelectorAll?.('[data-stage-active]') || [])];
        } catch {
            return null;
        }
        for (const node of nodes) {
            if (!node || node.disabled) continue;
            try {
                const rect = node.getBoundingClientRect?.();
                if (!rect || !(rect.width > 0 && rect.height > 0)) continue;
                const style = windowRef?.getComputedStyle?.(node);
                if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.pointerEvents === 'none')) continue;
                return node;
            } catch {
                // A stale node from a view transition is skipped.
            }
        }
        return null;
    };

    const enter = () => {
        if (!active) return;
        let waitedMs = 0;
        const probe = () => {
            if (!active) return;
            const stageEntry = findVisibleStageEntry();
            if (stageEntry) {
                try {
                    stageEntry.click();
                } catch (error) {
                    log?.warn?.('[StageEntry] Could not click the host Stage entry.', error?.message || String(error));
                }
                return;
            }
            if (waitedMs >= timeoutMs) {
                // Older hosts or a missing Stage entry: keep the old, safe
                // behavior and tell the user how to make the real Stage entry
                // available.
                try { folium?.ui?.navigate?.('player'); } catch { /* best effort */ }
                try { folium?.ui?.toast?.(notFoundMessage, { type: 'error', durationMs: 4200 }); } catch { /* best effort */ }
                return;
            }
            waitedMs += intervalMs;
            schedule(probe, intervalMs);
        };

        try {
            folium?.ui?.navigate?.('home');
        } catch (error) {
            log?.warn?.('[StageEntry] Could not navigate home to reach Stage.', error?.message || String(error));
            try { folium?.ui?.navigate?.('player'); } catch { /* best effort */ }
            return;
        }
        // Let the home surface render its Stage entry after navigating home.
        schedule(probe, intervalMs);
    };

    const dispose = () => {
        active = false;
        for (const handle of timers.values()) {
            try { clearTimer(handle); } catch { /* already gone */ }
        }
        timers.clear();
    };

    return { enter, dispose };
};
