'use strict';

// 端口映射用的 TCP 收发（插件对插件）：
// - 控制端：在本机 127.0.0.1 上监听端口，每个连接对应一条 WebRTC 数据通道
// - 被控端：按对方请求连接目标地址，把数据在数据通道与 TCP 之间转发
// 只暴露按编号操作的最小接口，页面拿不到 socket 对象本身。
const net = require('net');

const sockets = new Map(); // id → { socket, watchers }
const servers = new Map(); // 本机端口 → server
let seq = 0;

function track(socket) {
    const id = ++seq;
    const entry = { socket, onData: null, onClose: null, onConnect: null, early: [], closed: false };
    sockets.set(id, entry);
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
        const data = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice();
        if (entry.onData) entry.onData(data);
        else entry.early.push(data);
    });
    socket.on('connect', () => entry.onConnect && entry.onConnect());
    socket.on('error', () => {});
    socket.on('close', () => {
        entry.closed = true;
        sockets.delete(id);
        if (entry.onClose) entry.onClose();
    });
    return id;
}

/** 在本机回环地址上监听（只允许本机程序连接） */
function listen(port, onAccept) {
    return new Promise((resolve) => {
        if (!Number.isInteger(port) || port < 1 || port > 65535) return resolve({ ok: false, error: '端口应在 1~65535 之间' });
        if (servers.has(port)) return resolve({ ok: false, error: '该端口已在映射中' });
        const server = net.createServer((socket) => {
            socket.pause(); // 数据通道建立后再开始读
            onAccept(track(socket));
        });
        server.on('error', (error) => resolve({ ok: false, error: error.code === 'EADDRINUSE' ? '本机该端口已被其他程序占用' : error.code === 'EACCES' ? '没有权限使用该端口' : error.message }));
        server.listen(port, '127.0.0.1', () => {
            servers.set(port, server);
            resolve({ ok: true });
        });
    });
}

function unlisten(port) {
    const server = servers.get(port);
    if (!server) return;
    servers.delete(port);
    server.close();
}

/** 连接目标（被控端使用）；返回编号，结果经 watch 的 onConnect / onClose 通知 */
function connect(host, port) {
    if (typeof host !== 'string' || !host || host.length > 253 || /[\s/\\]/.test(host)) throw new Error('目标地址无效');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('目标端口无效');
    const socket = net.connect({ host, port, timeout: 10000 });
    socket.on('timeout', () => socket.destroy()); // 只用于连接超时
    socket.on('connect', () => socket.setTimeout(0)); // 连上后不限空闲时间（SSH、数据库等长连接）
    return track(socket);
}

function watch(id, { onData, onClose, onConnect } = {}) {
    const entry = sockets.get(id);
    if (!entry) {
        if (onClose) onClose();
        return false;
    }
    entry.onData = onData || null;
    entry.onClose = onClose || null;
    entry.onConnect = onConnect || null;
    for (const data of entry.early.splice(0)) onData && onData(data);
    return true;
}

/** 写入；返回尚未发出的字节数（用于流量控制） */
function write(id, data) {
    const entry = sockets.get(id);
    if (!entry || entry.closed) return -1;
    entry.socket.write(Buffer.from(data));
    return entry.socket.writableLength;
}

function pause(id) {
    sockets.get(id)?.socket.pause();
}
function resume(id) {
    sockets.get(id)?.socket.resume();
}
function close(id) {
    const entry = sockets.get(id);
    if (entry) entry.socket.destroy();
}

function closeAll() {
    for (const port of [...servers.keys()]) unlisten(port);
    for (const id of [...sockets.keys()]) close(id);
}

module.exports = { listen, unlisten, connect, watch, write, pause, resume, close, closeAll };
