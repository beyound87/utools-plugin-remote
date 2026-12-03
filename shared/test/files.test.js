import test from 'node:test';
import assert from 'node:assert/strict';
import { createFileHub } from '../src/files.js';
import { explainNetwork, classifyNat } from '../src/netcheck.js';
import { localizeLocation } from '../src/geo.js';
import { generateTempPassword, normalizePassword } from '../src/auth.js';

/** 两个 hub 直连：控制消息与数据块分开排队，可控制投递顺序 */
function pair({ holdChunks = false } = {}) {
    const received = [];
    const heldChunks = [];
    let a = null;
    let b = null;
    const channelTo = (target) => ({
        readyState: 'open',
        bufferedAmount: 0,
        send: (data) => {
            const copy = data.slice().buffer;
            if (holdChunks) heldChunks.push(() => target().onChunk(copy));
            else queueMicrotask(() => target().onChunk(copy));
        }
    });
    a = createFileHub({ sendControl: (m) => queueMicrotask(() => b.handleControl(structuredClone(m))), channel: () => channelTo(() => b), openSink: () => null, onUpdate: (l) => (a.list = l) });
    b = createFileHub({
        sendControl: (m) => queueMicrotask(() => a.handleControl(structuredClone(m))),
        channel: () => channelTo(() => a),
        openSink: ({ name, size }) => {
            const parts = [];
            return { write: (d) => parts.push(...d), finish: () => received.push({ name, size, bytes: parts }), abort: () => (parts.length = 0) };
        },
        onUpdate: (l) => (b.list = l)
    });
    return { a, b, received, release: () => heldChunks.splice(0).forEach((fn) => fn()) };
}

const source = (bytes, name = 'a.bin') => ({ name, size: bytes.length, read: async (o, l) => bytes.slice(o, o + l) });
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test('file-done arriving before the last chunks still completes the transfer', async () => {
    const { a, received, release } = pair({ holdChunks: true });
    const bytes = new Uint8Array(200_000).map((_, i) => i % 251);
    a.send(source(bytes));
    await tick(50); // offer/accept 完成，数据块被扣住，file-done 已经先到
    assert.equal(received.length, 0, 'must not finish before data arrives');
    release();
    await tick(50);
    assert.equal(received.length, 1);
    assert.deepEqual(Uint8Array.from(received[0].bytes), bytes);
    assert.equal(a.list[0].state, 'done');
});

test('receiver can reject; sender can cancel', async () => {
    const { a, b } = pair();
    // a 的 openSink 返回 null：b 发给 a 会被拒绝
    b.send(source(new Uint8Array(10)));
    await tick();
    assert.equal(b.list[0].state, 'failed');
    assert.equal(b.list[0].error, '对方未开放文件接收');

    const { a: sender, received } = pair({ holdChunks: true });
    const id = sender.send(source(new Uint8Array(500_000)));
    await tick();
    sender.cancel(id);
    await tick();
    assert.equal(sender.list[0].state, 'canceled');
    assert.equal(received.length, 0);
});

test('network diagnosis wording covers each case', () => {
    assert.equal(explainNetwork({ online: true, signalMs: 120, nat: 'open' }).every((i) => i.level === 'ok'), true);
    assert.equal(explainNetwork({ online: true, signalMs: null, nat: 'open' })[0].level, 'bad');
    assert.equal(explainNetwork({ online: true, signalMs: 120, nat: 'symmetric' })[1].level, 'warn');
    assert.equal(explainNetwork({ online: true, signalMs: 120, nat: 'blocked' })[1].level, 'bad');
});

test('NAT classification compares mapped addresses with local interfaces', () => {
    assert.equal(classifyNat({ hosts: 1, mapped: 1 }), 'open');
    assert.equal(classifyNat({ hosts: 2, mapped: 2 }), 'open', 'two NICs behind a normal NAT');
    assert.equal(classifyNat({ hosts: 1, mapped: 2 }), 'symmetric');
    assert.equal(classifyNat({ hosts: 2, mapped: 4 }), 'symmetric');
    assert.equal(classifyNat({ hosts: 1, mapped: 0 }), 'unknown');
    assert.equal(classifyNat({ hosts: 1, mapped: 2, maxPerIp: 1 }), 'open', 'multi-exit: two public IPs, one port each');
    assert.equal(classifyNat({ hosts: 1, mapped: 2, maxPerIp: 2 }), 'symmetric', 'same public IP, different ports');
    assert.equal(classifyNat({ hosts: 3, mapped: 2, maxPerIp: 2 }), 'symmetric', 'virtual adapters must not mask a symmetric NAT');
    assert.equal(classifyNat({ hosts: 2, mapped: 2, maxPerIp: 1 }), 'open', 'two NICs, one mapping each');
});

test('locations are shown in Chinese', () => {
    assert.equal(localizeLocation('Shenzhen, Guangdong, CN'), '广东 深圳');
    assert.equal(localizeLocation('Beijing, Beijing, CN'), '北京');
    assert.equal(localizeLocation('Tokyo, Tokyo, JP'), '日本 Tokyo');
    assert.equal(localizeLocation(''), '');
});

test('digit-only temporary passwords', () => {
    const p = generateTempPassword('digits');
    assert.match(p, /^\d{5}-\d{5}$/);
    assert.equal(normalizePassword(p, 'temp').length, 10);
    assert.match(generateTempPassword(), /^[A-Za-z2-9]{4}-[A-Za-z2-9]{4}$/);
    const strong = generateTempPassword('strong');
    assert.match(strong, /^[A-Za-z2-9]{4}-[A-Za-z2-9]{4}-[A-Za-z2-9]{4}$/);
    assert.equal(normalizePassword(strong, 'temp').length, 12);
});

test('upload target folder reaches the receiver; clipboard purpose is validated', async () => {
    const offers = [];
    let a = null;
    let b = null;
    const channel = (target) => ({ readyState: 'open', bufferedAmount: 0, send: (d) => { const c = d.slice().buffer; queueMicrotask(() => target().onChunk(c)); } });
    a = createFileHub({ sendControl: (m) => queueMicrotask(() => b.handleControl(structuredClone(m))), channel: () => channel(() => b), openSink: () => null, onUpdate: (l) => (a.list = l) });
    b = createFileHub({
        sendControl: (m) => queueMicrotask(() => a.handleControl(structuredClone(m))),
        channel: () => channel(() => a),
        openSink: (offer) => {
            offers.push(offer);
            return { write() {}, finish: () => ({}), abort() {} };
        },
        onUpdate: () => {}
    });
    a.send({ name: 'x.txt', size: 3, dir: 'D:\工作\项目', read: async () => new Uint8Array(3) });
    b.handleControl({ type: 'file-offer', id: 77, name: 'y', size: 1, purpose: 'evil' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(offers.length, 1, 'unknown purpose rejected before opening a sink');
    assert.equal(offers[0].dir, 'D:\工作\项目');
    assert.equal(a.list[0].state, 'done');

    // 剪贴板文件：用途与批次目录传给接收方，进度可见；超过单文件上限直接拒绝
    a.send({ name: 'c.txt', size: 2, rel: 'clip-abc', purpose: 'clipboard-files', read: async () => new Uint8Array(2) });
    b.handleControl({ type: 'file-offer', id: 78, name: 'huge', size: 3 * 1024 ** 3, purpose: 'clipboard-files' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(offers.length, 2, 'oversize clipboard file rejected');
    assert.equal(offers[1].purpose, 'clipboard-files');
    assert.equal(offers[1].rel, 'clip-abc');
    assert.equal(a.list.find((t) => t.name === 'c.txt')?.state, 'done', 'clipboard file transfer listed');
});

test('resume: receiver reports an offset and sender continues from there', async () => {
    const CHUNK = 64 * 1024;
    const written = [];
    let a = null;
    let b = null;
    const channel = (target) => ({ readyState: 'open', bufferedAmount: 0, send: (d) => { const c = d.slice().buffer; queueMicrotask(() => target().onChunk(c)); } });
    a = createFileHub({ sendControl: (m) => queueMicrotask(() => b.handleControl(structuredClone(m))), channel: () => channel(() => a ? b : null), openSink: () => null, onUpdate: (l) => (a.list = l) });
    b = createFileHub({
        sendControl: (m) => queueMicrotask(() => a.handleControl(structuredClone(m))),
        channel: () => channel(() => a),
        openSink: ({ rel, key }) => ({ offset: 2 * CHUNK, rel, key, write: (d) => written.push(d.length), finish: () => ({}), abort() {} }),
        onUpdate: (l) => (b.list = l)
    });
    const size = 5 * CHUNK + 10;
    const reads = [];
    a.send({ name: 'big.bin', size, rel: '文件夹/子目录', key: 'k1', read: async (o, l) => (reads.push(o), new Uint8Array(l)) });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(reads[0], 2 * CHUNK, 'sender starts at the resume offset');
    assert.equal(written.reduce((x, y) => x + y, 0), size - 2 * CHUNK, 'only the rest is transferred');
    assert.equal(a.list[0].state, 'done');
    assert.equal(a.list[0].resumed, 2 * CHUNK);
    assert.equal(b.list[0].rel, '文件夹/子目录');
});

test('pausing keeps the receiver partial so the resend resumes', async () => {
    const aborts = [];
    let a = null;
    let b = null;
    const channel = (target) => ({ readyState: 'open', bufferedAmount: 0, send: (d) => { const c = d.slice().buffer; setTimeout(() => target().onChunk(c), 5); } });
    a = createFileHub({ sendControl: (m) => queueMicrotask(() => b.handleControl(structuredClone(m))), channel: () => channel(() => b), openSink: () => null, onUpdate: (l) => (a.list = l) });
    b = createFileHub({
        sendControl: (m) => queueMicrotask(() => a.handleControl(structuredClone(m))),
        channel: () => channel(() => a),
        openSink: () => ({ write() {}, finish: () => ({}), abort: (keep) => aborts.push(keep) }),
        onUpdate: () => {}
    });
    const id = a.send({ name: 'big.bin', size: 5 * 1024 * 1024, read: async (o, l) => (await new Promise((r) => setTimeout(r, 3)), new Uint8Array(l)) });
    await new Promise((r) => setTimeout(r, 60));
    a.pause(id);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(a.list.find((t) => t.id === id).state, 'paused');
    assert.deepEqual(aborts, [true], 'receiver keeps partial on pause');
});

test('原地暂停 / 继续：接收方、发送方都能暂停，继续后完整收齐', async () => {
    const { a, b, received } = pair();
    const bytes = new Uint8Array(64 * 1024 * 40).map((_, i) => i % 253);
    const slow = { name: 'big.bin', size: bytes.length, read: async (o, l) => (await tick(3), bytes.slice(o, o + l)) };
    a.send(slow);
    await tick(40);
    const inId = b.list[0].id;
    assert.equal(b.hold(inId, true), true); // 接收方暂停：请发送方停发
    await tick(250); // 列表刷新有 120ms 合并
    const pausedAt = b.list[0].done;
    await tick(300);
    assert.ok(pausedAt < bytes.length && b.list[0].done === pausedAt, 'sender must stop while receiver holds');
    assert.equal(a.list[0].peerHeld, true);
    b.hold(inId, false);
    await tick(40);
    a.hold(a.list[0].id, true); // 发送方暂停
    await tick(250);
    const sentAt = b.list[0].done;
    await tick(300);
    assert.ok(sentAt < bytes.length && b.list[0].done === sentAt, 'sender hold stops sending');
    a.hold(a.list[0].id, false);
    for (let i = 0; i < 100 && !received.length; i++) await tick(20);
    assert.equal(received.length, 1);
    assert.deepEqual(Uint8Array.from(received[0].bytes), bytes);
    assert.equal(a.list[0].state, 'done');
});
