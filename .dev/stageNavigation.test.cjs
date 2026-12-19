'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStageEntryNavigator } = require('../stageNavigation.mjs');

const fakeTimers = () => {
    let nextId = 0;
    const handlers = new Map();
    return {
        setTimer(fn) {
            const id = ++nextId;
            handlers.set(id, fn);
            return id;
        },
        clearTimer(id) { handlers.delete(id); },
        tick() {
            const current = [...handlers.entries()];
            for (const [id, fn] of current) {
                if (!handlers.has(id)) continue;
                handlers.delete(id);
                fn();
            }
        },
        pending() { return handlers.size; },
    };
};

const fakeStageButton = (visible = true) => ({
    disabled: false,
    clicks: 0,
    getBoundingClientRect() { return visible ? { width: 92, height: 34 } : { width: 0, height: 0 }; },
    click() { this.clicks += 1; },
});

const makeNavigator = ({ buttons, timers, timeoutMs = 150 }) => {
    const navCalls = [];
    const toasts = [];
    const folium = {
        ui: {
            navigate: view => navCalls.push(view),
            toast: (message, options) => toasts.push({ message, options }),
        },
    };
    const documentRef = { querySelectorAll: selector => selector === '[data-stage-active]' ? buttons : [] };
    const windowRef = {
        getComputedStyle: () => ({ display: 'flex', visibility: 'visible', pointerEvents: 'auto' }),
    };
    const navigator = createStageEntryNavigator({
        folium, log: { warn() {} }, documentRef, windowRef,
        timeoutMs, intervalMs: 50,
        setTimer: timers.setTimer, clearTimer: timers.clearTimer,
        notFoundMessage: 'stage-entry-missing',
    });
    return { navigator, navCalls, toasts };
};

test('clicking control bar navigates home and clicks the real Folia Stage entry', () => {
    const timers = fakeTimers();
    const button = fakeStageButton(true);
    const { navigator, navCalls, toasts } = makeNavigator({ buttons: [button], timers });
    navigator.enter();
    assert.deepEqual(navCalls, ['home'], 'first leave the player view so the Stage entry can mount');
    assert.equal(button.clicks, 0);
    assert.equal(timers.pending(), 1);
    timers.tick();
    assert.equal(button.clicks, 1, 'the host Stage entry onClick opens Stage playback context + player view');
    assert.deepEqual(navCalls, ['home'], 'plain navigate(player) must not be used when Stage entry exists');
    assert.equal(toasts.length, 0);
    assert.equal(timers.pending(), 0);
});

test('hidden Stage entries are skipped and missing entries fall back to player with a clear toast', () => {
    const timers = fakeTimers();
    const hidden = fakeStageButton(false);
    const { navigator, navCalls, toasts } = makeNavigator({ buttons: [hidden], timers, timeoutMs: 150 });
    navigator.enter();
    for (let i = 0; i < 10 && timers.pending() > 0; i += 1) timers.tick();
    assert.equal(hidden.clicks, 0);
    assert.deepEqual(navCalls, ['home', 'player']);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].message, 'stage-entry-missing');
    assert.equal(toasts[0].options.type, 'error');
    assert.equal(timers.pending(), 0);
});

test('dispose cancels a pending Stage-entry probe when the mod or overlay unmounts', () => {
    const timers = fakeTimers();
    const button = fakeStageButton(true);
    const { navigator, navCalls } = makeNavigator({ buttons: [], timers });
    navigator.enter();
    assert.equal(timers.pending(), 1);
    navigator.dispose();
    assert.equal(timers.pending(), 0);
    button.clicks = 0;
    timers.tick();
    assert.equal(button.clicks, 0);
    assert.deepEqual(navCalls, ['home']);
});
