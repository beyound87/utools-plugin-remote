import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createFileHub } from '../src/files.js';

const { fileIo } = createRequire(import.meta.url)('../../plugin/public/file-io.cjs');

// 增量传输端到端：两个传输中心经模拟通道互连，接收端用真实的文件读写模块覆盖旧文件
function pair(dir, { tamper = null } = {}) {
    let a = null;
    let b = null;
    const sentBytes = { n: 0 };
    const chA = { readyState: 'open', bufferedAmount: 0, send: (d) => { sentBytes.n += d.length; const copy = tamper ? tamper(new Uint8Array(d)) : d; queueMicrotask(() => b.onChunk(copy)); } };
    a = createFileHub({ sendControl: (m) => queueMicrotask(() => b.handleControl(JSON.parse(JSON.stringify(m)))), channel: () => chA, openSink: () => null, onUpdate: () => {} });
    b = createFileHub({
        sendControl: (m) => queueMicrotask(() => a.handleControl(JSON.parse(JSON.stringify(m)))),
        channel: () => null,
        openSink: ({ name, size, canDelta }) => {
            const { token, offset, delta } = fileIo.openSink(dir, name, size, '', '', true, 0, 'overwrite', canDelta === true);
            return { write: (d) => fileIo.write(token, d), ...(delta ? { delta, writeAt: (o, d) => fileIo.writeAt(token, o, d) } : {}), finish: (v) => ({ path: fileIo.finish(token, v) }), abort: (k) => fileIo.abort(token, k), offset };
        },
        onUpdate: () => {}
    });
    return { a, b, sentBytes };
}
const source = (file) => {
    const r = fileIo.openReader(file);
    return { name: path.basename(file), size: r.size, read: async (offset, length) => fileIo.read(r.token, offset, length) };
};

test('delta transfer sends only changed blocks and produces an identical file', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'urdelta-'));
    const src = path.join(root, 'src');
    const dst = path.join(root, 'dst');
    fs.mkdirSync(src);
    fs.mkdirSync(dst);
    const size = 5 * 1024 * 1024 + 12345;
    const oldData = Buffer.alloc(size);
    for (let i = 0; i < size; i++) oldData[i] = (i * 31 + 7) & 255;
    const newData = Buffer.from(oldData);
    newData.fill(9, 2 * 1024 * 1024 + 100, 2 * 1024 * 1024 + 5000); // 只改第 3 块里的一小段
    fs.writeFileSync(path.join(dst, 'big.bin'), oldData);
    fs.writeFileSync(path.join(src, 'big.bin'), newData);
    const { a, sentBytes } = pair(dst);
    const done = new Promise((resolve) => {
        const timer = setInterval(() => {
            const out = fs.readFileSync(path.join(dst, 'big.bin'));
            if (out.equals(newData)) clearInterval(timer), resolve(true);
        }, 20);
        setTimeout(() => (clearInterval(timer), resolve(false)), 15000);
    });
    a.send(source(path.join(src, 'big.bin')));
    assert.equal(await done, true, 'receiver file equals the new file');
    assert.ok(sentBytes.n < 1.2 * 1024 * 1024, `only the changed block was sent (${sentBytes.n} bytes)`);
    assert.equal(fs.readdirSync(dst).filter((n) => n.includes('.uremote-part')).length, 0, 'no temp files left');
    fs.rmSync(root, { recursive: true, force: true });
});

test('delta transfer with corrupted data is rejected and the old file is untouched', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'urdelta-'));
    const src = path.join(root, 'src');
    const dst = path.join(root, 'dst');
    fs.mkdirSync(src);
    fs.mkdirSync(dst);
    const size = 3 * 1024 * 1024;
    const oldData = Buffer.alloc(size, 1);
    const newData = Buffer.alloc(size, 1);
    newData.fill(2, 1024 * 1024, 1024 * 1024 + 10);
    fs.writeFileSync(path.join(dst, 'f.bin'), oldData);
    fs.writeFileSync(path.join(src, 'f.bin'), newData);
    // 通道上把一个字节改坏（模拟数据出错）
    const { a } = pair(dst, { tamper: (d) => (d.length > 100 && (d[50] ^= 0xff), d) });
    const id = a.send(source(path.join(src, 'f.bin')));
    await new Promise((r) => setTimeout(r, 3000));
    assert.ok(fs.readFileSync(path.join(dst, 'f.bin')).equals(oldData), 'old file untouched');
    assert.equal(fs.readdirSync(dst).filter((n) => n.includes('.uremote-part')).length, 0, 'temp copy removed');
    assert.ok(id);
    fs.rmSync(root, { recursive: true, force: true });
});
