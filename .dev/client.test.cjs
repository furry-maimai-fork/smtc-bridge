'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const waitTick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

test('client enforces hook-only lyrics, applies saved delay and exposes playback commands', async () => {
    const clientModule = await import(`${pathToFileURL(path.resolve(__dirname, '..', 'client.mjs')).href}?t=${Date.now()}`);
    const activate = clientModule.default;

    const settings = { enabled: true };
    let settingsChange = null;
    const eventHandlers = new Map();
    const rpcListeners = new Map();
    const commands = new Map();
    const rpcCalls = [];
    const toasts = [];
    let panelDefinition = null;
    let stageLayerDefinition = null;
    let refreshCount = 0;
    let openedPanel = null;
    const offsets = { '晴天|周杰伦': 0.5 };

    let statusResponse = {
        ok: true,
        playerCap: { connected: true, version: '4.0.11', runner: { state: 'existing-service' } },
        media: { hasSession: false },
        stage: { available: true },
        track: null,
    };
    let lyricsResponse = { trackKey: null, revision: 0, lines: [], hasLyrics: false, pureMusic: false };

    const folium = {
        env: { context: 'main' },
        host: { folia: '0.8.4', folium: { major: 1, minor: 10 } },
        log: { info() {}, warn() {}, error() {} },
        registries: {
            settingsSections: {
                register(definition) {
                    assert.equal(definition.id, 'bridge');
                    return {
                        settings: {
                            get: () => ({ ...settings }),
                            onChange: (listener) => { settingsChange = listener; return () => { settingsChange = null; }; },
                        },
                    };
                },
            },
            playerPanelTabs: {
                register(definition) { panelDefinition = definition; return { unregister() { panelDefinition = null; } }; },
            },
            stageLayers: {
                register(definition) { stageLayerDefinition = definition; return { unregister() { stageLayerDefinition = null; } }; },
            },
            commands: {
                register(definition) { commands.set(definition.id, definition); return { unregister() { commands.delete(definition.id); } }; },
            },
        },
        events: {
            on(name, handler) {
                eventHandlers.set(name, handler);
                return () => eventHandlers.delete(name);
            },
        },
        rpc: {
            on(name, handler) {
                rpcListeners.set(name, handler);
                return () => rpcListeners.delete(name);
            },
            async call(name, ...args) {
                rpcCalls.push({ name, args });
                if (name === 'status') return statusResponse;
                if (name === 'lyrics') return lyricsResponse;
                if (name === 'control' || name === 'seek' || name === 'set-enabled') return { ok: true };
                if (name === 'resync') return statusResponse;
                throw new Error(`unexpected rpc: ${name}`);
            },
        },
        lyrics: {
            refresh() { refreshCount += 1; },
        },
        storage: {
            async get(key) { return key === 'lyricOffsets' ? offsets : null; },
            async set() {},
        },
        ui: {
            toast(message, options) { toasts.push({ message, options }); },
            openPlayerPanel(tab) { openedPanel = tab; },
        },
    };

    const cleanup = activate(folium);
    await waitTick(20);
    assert.equal(commands.has('rematch'), false, 'online lyric rematch command must be gone');
    assert.equal(commands.has('toggle'), true);
    assert.equal(commands.has('next'), true);
    assert.equal(commands.has('previous'), true);
    assert.equal(commands.has('controls-panel'), true);
    assert.equal(commands.has('status'), true);
    assert.equal(commands.has('resync'), true);
    assert.ok(panelDefinition, 'player panel tab must be registered');
    assert.equal(panelDefinition.id, 'hook-controls');
    assert.ok(stageLayerDefinition, 'app.overlay player-bar layer must be registered');
    assert.equal(stageLayerDefinition.id, 'hook-player-bar');
    assert.equal(stageLayerDefinition.slot, 'app.overlay');
    assert.equal(stageLayerDefinition.interactive, false);
    assert.equal(typeof stageLayerDefinition.mount, 'function');
    assert.equal(commands.get('controls-panel').run(), 'opened');
    assert.equal(openedPanel, 'hook-controls');

    const transform = (song, lines = [{ fullText: 'host fallback', startTime: 0, endTime: 1 }]) => {
        const event = { song, lines };
        eventHandlers.get('lyrics.transform')(event);
        return event.lines;
    };
    const song = { source: 'stage', title: '晴天', artist: '周杰伦' };
    eventHandlers.get('playback.songChanged')({ song });

    // A stage song with no matching hook entry must never retain host/online lyrics.
    assert.deepEqual(transform(song), []);

    const track = { key: 'playercap:sodamusic:晴天|周杰伦', title: '晴天', artist: '周杰伦', source: 'sodamusic' };
    rpcListeners.get('track')(track);
    assert.deepEqual(transform(song), [], 'track without hook lyrics clears the Stage lyrics');

    const hookLines = [
        {
            fullText: '故事的小黄花', startTime: 1, endTime: 3,
            translation: 'The little yellow flower',
            words: [{ text: '故事', startTime: 1, endTime: 1.5 }, { text: '的小黄花', startTime: 1.5, endTime: 3 }],
        },
        { fullText: '从出生那年就飘着', startTime: 12, endTime: 14, words: [{ text: '从出生那年就飘着', startTime: 12, endTime: 14 }] },
    ];
    const beforeRefresh = refreshCount;
    rpcListeners.get('lyrics')({
        trackKey: track.key, revision: 7, lines: hookLines, hasLyrics: true, wordLevel: true, pureMusic: false, source: 'hook · 汽水音乐',
    });
    assert.ok(refreshCount > beforeRefresh, 'new hook lyrics trigger lyrics.refresh()');
    const shifted = transform(song, [{ fullText: 'host fallback', startTime: 0, endTime: 1 }]);
    assert.equal(shifted.length, 2);
    assert.equal(shifted[0].fullText, '故事的小黄花');
    assert.equal(shifted[0].translation, 'The little yellow flower');
    assert.equal(shifted[0].startTime, 1.5, 'saved +0.5s delay is applied');
    assert.equal(shifted[0].endTime, 3.5);
    assert.equal(shifted[0].words[0].startTime, 1.5);
    assert.equal(shifted[0].words[1].endTime, 3.5);
    assert.equal(shifted[1].startTime, 12.5);
    assert.equal(hookLines[0].startTime, 1, 'shifting does not mutate the main-process hook data');
    assert.equal(transform(song).length, 2);
    assert.equal(transform(song)[0].startTime, 1.5, 'delay is not accumulated across refreshes');

    // Other songs are not this hook bridge's responsibility.
    const localEvent = { song: { source: 'local', title: '晴天', artist: '周杰伦' }, lines: [{ fullText: 'local line' }] };
    eventHandlers.get('lyrics.transform')(localEvent);
    assert.equal(localEvent.lines[0].fullText, 'local line');

    // A different Stage track arriving before its hook lyrics clears the old lines.
    const nextSong = { source: 'stage', title: '夜曲', artist: '周杰伦' };
    rpcListeners.get('track')({ key: 'playercap:sodamusic:夜曲|周杰伦', title: '夜曲', artist: '周杰伦', source: 'sodamusic' });
    eventHandlers.get('playback.songChanged')({ song: nextSong });
    assert.deepEqual(transform(nextSong), []);

    // Disconnect / no track also clears.
    rpcListeners.get('track')(null);
    assert.deepEqual(transform(song), []);

    // Commands send hook controls, not local Folia playback controls.
    rpcCalls.length = 0;
    await commands.get('toggle').run();
    await commands.get('next').run();
    await commands.get('previous').run();
    assert.deepEqual(rpcCalls.filter(call => call.name === 'control').map(call => call.args[0]), ['toggle', 'next', 'previous']);
    assert.equal(toasts.at(-1).message.includes('已发送'), true);
    assert.equal(toasts.at(-1).options.type, 'success');

    // Disabled bridge setting is pushed to main.
    settings.enabled = false;
    settingsChange();
    assert.deepEqual(rpcCalls.filter(call => call.name === 'set-enabled').at(-1).args, [false]);

    cleanup();
}, { timeout: 10000 });
