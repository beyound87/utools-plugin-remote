import test from 'node:test';
import assert from 'node:assert/strict';
import {
    generateIdentity, deriveDeviceCode, isDeviceCode, normalizeDeviceCode, formatDeviceCode,
    signText, verifyText, registrationPayload
} from '../src/identity.js';
import { createLockout } from '../src/lockout.js';
import { computeEntitlement, hasFeature, limitsFor } from '../src/entitlement.js';
import { parseMessage, encodeMessage, SIGNAL_TYPES, CONTROL_TYPES, MAX_MESSAGE_BYTES } from '../src/protocol.js';
import { safeFileName, encodeChunk, decodeChunk, createReceiver, CHUNK_SIZE } from '../src/transfer.js';

test('device identity: stable code, signatures bind key and challenge', async () => {
    const id = await generateIdentity();
    const code = await deriveDeviceCode(id.publicKey);
    assert.ok(isDeviceCode(code));
    assert.equal(await deriveDeviceCode(id.publicKey), code, 'deterministic');
    assert.notEqual(await deriveDeviceCode(id.publicKey, 1), code, 'salt gives another code');
    assert.equal(normalizeDeviceCode(' 387-214 905 '), '387214905');
    assert.equal(normalizeDeviceCode('012345678'), null);
    assert.equal(formatDeviceCode('387214905'), '387 214 905');
    const payload = registrationPayload({ deviceCode: code, publicKey: id.publicKey, codeSalt: 0, challenge: 'c1' });
    const sig = await signText(id.privateJwk, payload);
    assert.equal(await verifyText(id.publicKey, payload, sig), true);
    assert.equal(await verifyText(id.publicKey, payload.replace('c1', 'c2'), sig), false, 'replayed challenge fails');
    const other = await generateIdentity();
    assert.equal(await verifyText(other.publicKey, payload, sig), false, 'other key fails');
    assert.equal(await verifyText('not-a-key', payload, sig), false);
});

test('lockout backs off after repeated failures and resets on success', () => {
    let now = 0;
    const lock = createLockout({ now: () => now });
    for (let i = 0; i < 5; i++) assert.equal(lock.failure('a').retryAfterMs, 0);
    assert.equal(lock.failure('a').retryAfterMs, 60000);
    assert.equal(lock.check('a').allowed, false);
    now += 60001;
    assert.equal(lock.check('a').allowed, true);
    assert.equal(lock.failure('a').retryAfterMs, 120000, 'doubles');
    assert.equal(lock.check('b').allowed, true, 'other sources unaffected');
    lock.success('a');
    assert.equal(lock.check('a').allowed, true);
    for (let i = 0; i < 1100; i++) lock.failure(`spam-${i}`);
    assert.ok(lock.size() <= 1000, 'bounded memory');
});

test('entitlement: launch-free, tiers, renewals and expiry', () => {
    const goods = { vipMonth: { tier: 'vip', days: 30 }, svipYear: { tier: 'svip', days: 365 } };
    const day = 86400000;
    assert.equal(computeEntitlement({ enabled: false }).tier, 'svip');
    const t0 = Date.UTC(2027, 0, 1);
    const vip = computeEntitlement({ enabled: true, goods, payments: [{ goods_id: 'vipMonth', paid_at: t0 }, { goods_id: 'vipMonth', paid_at: t0 + 10 * day }], now: t0 + 40 * day });
    assert.equal(vip.tier, 'vip', 'renewal extends from previous end');
    assert.equal(vip.expiresAt, t0 + 60 * day);
    const both = computeEntitlement({ enabled: true, goods, payments: [{ goods_id: 'vipMonth', paid_at: t0 }, { goods_id: 'svipYear', paid_at: t0 + day }], now: t0 + 2 * day });
    assert.equal(both.tier, 'svip');
    assert.equal(computeEntitlement({ enabled: true, goods, payments: [{ goods_id: 'vipMonth', paid_at: t0 }], now: t0 + 31 * day }).tier, 'free');
    assert.equal(computeEntitlement({ enabled: true, goods, payments: [{ goods_id: 'unknown', paid_at: t0 }], now: t0 }).tier, 'free');
    // uTools 时间字符串按北京时间解析
    assert.equal(computeEntitlement({ enabled: true, goods, payments: [{ goods_id: 'vipMonth', paid_at: '2027-01-01 08:00:00' }], now: t0 + day }).expiresAt, t0 + 30 * day);
    assert.equal(hasFeature({ tier: 'free' }, 'unattended'), true, 'unattended is free');
    assert.equal(hasFeature({ tier: 'free' }, 'superScreen'), false);
    assert.equal(hasFeature({ tier: 'vip' }, 'superScreen'), true);
    assert.equal(hasFeature({ tier: 'vip' }, 'portForward'), false);
    assert.throws(() => hasFeature({ tier: 'svip' }, 'nope'), /未知功能/);
    assert.equal(limitsFor({ tier: 'free' }).concurrentSessions, 2);
});

test('protocol: whitelist, size limit and field validation', () => {
    assert.deepEqual(parseMessage('{"type":"offer","to":"387214905","sid":"abcdefgh12"}', SIGNAL_TYPES), { type: 'offer', to: '387214905', sid: 'abcdefgh12' });
    assert.equal(parseMessage('{"type":"evil"}', SIGNAL_TYPES), null);
    assert.equal(parseMessage('{"type":"offer","to":"12"}', SIGNAL_TYPES), null);
    assert.equal(parseMessage('{"type":"offer","sid":"../x"}', SIGNAL_TYPES), null);
    assert.equal(parseMessage('[1]', SIGNAL_TYPES), null);
    assert.equal(parseMessage('not json', CONTROL_TYPES), null);
    assert.equal(parseMessage(JSON.stringify({ type: 'chat', text: 'x'.repeat(MAX_MESSAGE_BYTES) }), CONTROL_TYPES), null);
    assert.throws(() => encodeMessage({ type: 'chat', text: '中'.repeat(MAX_MESSAGE_BYTES) }), /过大/);
});

test('file transfer: safe names and strict chunk reassembly', async () => {
    assert.equal(safeFileName('..\\..\\Windows\\system32\\evil.dll'), 'evil.dll');
    assert.equal(safeFileName('../../etc/passwd'), 'passwd');
    assert.equal(safeFileName('con.txt'), '_con.txt');
    assert.equal(safeFileName('.env'), '.env'); // 点开头的正常文件名保留
    assert.equal(safeFileName('..'), '未命名文件'); // 与接收端 cleanName 一致：结尾的点会被去掉
    assert.equal(safeFileName('a<b>:c?.txt'), 'a_b__c_.txt');
    assert.equal(safeFileName(''), '未命名文件');
    assert.ok(safeFileName('x'.repeat(300) + '.pdf').endsWith('.pdf'));

    const size = CHUNK_SIZE * 2 + 10;
    const written = [];
    const receiver = createReceiver({ id: 7, name: 'report.pdf', size }, (data) => written.push(data.length));
    const parts = [new Uint8Array(CHUNK_SIZE), new Uint8Array(CHUNK_SIZE), new Uint8Array(10)];
    for (let i = 0; i < parts.length; i++) assert.equal(await receiver.push(decodeChunk(encodeChunk(7, i, parts[i]))), true);
    assert.equal(receiver.done, true);
    assert.deepEqual(written, [CHUNK_SIZE, CHUNK_SIZE, 10]);

    const bad = createReceiver({ id: 1, name: 'a', size: CHUNK_SIZE * 2 }, () => {});
    assert.equal(await bad.push(decodeChunk(encodeChunk(1, 1, new Uint8Array(CHUNK_SIZE)))), false, 'out of order');
    assert.equal(bad.error, '数据块顺序错误');
    const short = createReceiver({ id: 2, name: 'a', size: CHUNK_SIZE * 2 }, () => {});
    assert.equal(await short.push(decodeChunk(encodeChunk(2, 0, new Uint8Array(100)))), false, 'wrong length');
    assert.equal(decodeChunk(new Uint8Array(3)), null);
    assert.throws(() => createReceiver({ id: 3, name: 'a', size: -1 }, () => {}), /无效/);
});

test('native key codes for each platform', async () => {
    const { nativeKey, KEYS, MAC_KEYCODES } = await import('../src/keymap.js');
    assert.deepEqual(nativeKey('KeyA', 'win32'), [0x1e, 0]);
    assert.deepEqual(nativeKey('KeyA', 'darwin'), [0x00, 0]);
    assert.deepEqual(nativeKey('KeyA', 'linux'), [38, 0], 'X keycode of A');
    assert.deepEqual(nativeKey('ArrowUp', 'linux'), [111, 0]);
    assert.deepEqual(nativeKey('Delete', 'linux'), [119, 0]);
    assert.deepEqual(nativeKey('Pause', 'linux'), [127, 0]);
    assert.deepEqual(nativeKey('MetaLeft', 'linux'), [133, 0]);
    assert.deepEqual(nativeKey('Enter', 'darwin'), [0x24, 0]);
    // 每个已知按键在三个平台上都有编码
    for (const code of Object.keys(KEYS)) {
        assert.ok(nativeKey(code, 'linux'), `linux ${code}`);
        assert.ok(code in MAC_KEYCODES, `mac ${code}`);
    }
});
