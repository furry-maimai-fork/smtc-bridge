'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SystemTransport, parseResult } = require('../lib/systemTransport.cjs');

test('system fallback parses the helper JSON and forwards validated arguments', async () => {
    const calls = [];
    const transport = new SystemTransport({
        platform: 'win32',
        execFileImpl(file, args, options, callback) {
            calls.push({ file, args, options });
            callback(null, 'diagnostic line\n{"ok":true,"action":"seek","positionMs":61000,"source":"QQMusic.exe"}\n');
        },
    });
    const result = await transport.tryControl('qqmusic', 'seek', { positionMs: 61000.7 });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'QQMusic.exe');
    assert.equal(result.detail, 'QQMusic.exe');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'powershell.exe');
    assert.ok(calls[0].args.includes('-NonInteractive'));
    assert.equal(calls[0].args[calls[0].args.indexOf('-Action') + 1], 'seek');
    assert.equal(calls[0].args[calls[0].args.indexOf('-Player') + 1], 'qqmusic');
    assert.equal(calls[0].args[calls[0].args.indexOf('-PositionMs') + 1], '61001');
    assert.equal(calls[0].options.windowsHide, true);
});

test('system fallback reports helper failure reasons and non-Windows unavailability', async () => {
    const noSession = new SystemTransport({
        platform: 'win32',
        execFileImpl(file, args, options, callback) { callback(null, '{"ok":false,"reason":"no-session"}'); },
    });
    assert.deepEqual(await noSession.tryControl('wesing', 'next', {}), {
        ok: false, reason: 'no-session', detail: 'no-session',
    });
    const seekUnsupported = new SystemTransport({
        platform: 'win32',
        execFileImpl(file, args, options, callback) {
            callback(null, '{"ok":false,"reason":"seek-not-supported","message":"TryChange returned false"}');
        },
    });
    const result = await seekUnsupported.tryControl('applemusic', 'seek', { positionMs: 5000 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'seek-not-supported');
    assert.equal(result.detail, 'TryChange returned false');
    const timeout = new SystemTransport({
        platform: 'win32',
        execFileImpl(file, args, options, callback) {
            const error = new Error('killed');
            error.killed = true;
            callback(error, '');
        },
    });
    assert.equal((await timeout.tryControl('qqmusic', 'pause', {})).reason, 'control-timeout');
    const linux = new SystemTransport({ platform: 'linux' });
    assert.equal((await linux.tryControl('qqmusic', 'pause', {})).reason, 'unsupported-platform');
});

test('parseResult tolerates empty output, logs and malformed JSON', () => {
    assert.equal(parseResult(''), null);
    assert.equal(parseResult('not json'), null);
    assert.deepEqual(parseResult('log\n{"ok":false,"reason":"no-session"}\n'), { ok: false, reason: 'no-session' });
});
