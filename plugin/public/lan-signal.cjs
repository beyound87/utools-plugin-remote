'use strict';

// 局域网直连的信令通道（不经信令服务器，断网也能用）：TCP，每行一条 JSON。
// 只负责在两台插件之间转交 WebRTC 连接信息；身份验证、密码校验与正常连接完全相同。
const net = require('net');

const PORT = 47878;
const MAX_LINE = 256 * 1024;
const MAX_CONNS = 8;
const PER_IP_PER_MINUTE = 20;

function wrap(socket, handlers) {
    let buffer = '';
    let closed = false;
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
        buffer += chunk;
        if (buffer.length > MAX_LINE) return socket.destroy();
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (line) handlers.onLine && handlers.onLine(line);
        }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
        closed = true;
        handlers.onClose && handlers.onClose();
    });
    return {
        send(line) {
            if (!closed && typeof line === 'string' && line.length < MAX_LINE) socket.write(line + '\n');
        },
        close() {
            socket.destroy();
        }
    };
}

let server = null;
let activePort = 0;
const PORT_TRIES = 10; // 47878 ~ 47887
const hits = new Map(); // ip → 最近一分钟的连接时间
const perIp = new Map(); // 来源 IP → 当前连接数（每个 IP 最多 3 个）
let active = 0;
const sockets = new Set(); // 当前所有连接（关闭服务时一并断开）
let starting = null; // 正在启动（并发调用共用同一次启动，不留下无法关闭的监听）
const MCP_PORT = 47879; // AI 控制（MCP）的固定端口：回退时跳过

/**
 * 被控端：在局域网上监听。onConnection 收到 { ip, send, close, onLine(fn), onClose(fn) }
 * @returns {Promise<{ok: boolean, port?: number, error?: string}>}
 */
function listenOn(port, onConnection) {
    return new Promise((resolve) => {
        const srv = net.createServer((socket) => {
            const ip = String(socket.remoteAddress || '').replace(/^::ffff:/, '');
            const now = Date.now();
            const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
            recent.push(now);
            hits.set(ip, recent);
            if (hits.size > 500) hits.delete(hits.keys().next().value); // 只淘汰最早的，不整表清空（否则限频随之失效）
            if (active >= MAX_CONNS || recent.length > PER_IP_PER_MINUTE || (perIp.get(ip) || 0) >= 3) return socket.destroy();
            active += 1;
            perIp.set(ip, (perIp.get(ip) || 0) + 1);
            sockets.add(socket);
            // 30 秒内必须发来第一条消息：防止慢连接（每隔几十秒发一个字节）长期占住名额
            let greeted = false;
            const greetTimer = setTimeout(() => !greeted && socket.destroy(), 30000);
            const handlers = {};
            const conn = wrap(socket, {
                onLine: (line) => {
                    greeted = true;
                    if (handlers.line) handlers.line(line);
                },
                onClose: () => {
                    clearTimeout(greetTimer);
                    sockets.delete(socket);
                    active -= 1;
                    const left = (perIp.get(ip) || 1) - 1;
                    if (left > 0) perIp.set(ip, left);
                    else perIp.delete(ip);
                    handlers.close && handlers.close();
                }
            });
            socket.setTimeout(60000, () => socket.destroy()); // 一分钟没有任何数据（连接已建立后信令空闲）即断开
            onConnection({ ip, send: conn.send, close: conn.close, onLine: (fn) => (handlers.line = fn), onClose: (fn) => (handlers.close = fn) });
        });
        srv.on('error', (error) => resolve({ ok: false, code: error.code, error: error.message }));
        srv.listen(port, '0.0.0.0', () => resolve({ ok: true, server: srv, port }));
    });
}

function startServer(onConnection) {
    if (server) return Promise.resolve({ ok: true, port: activePort });
    if (!starting) starting = doStart(onConnection).finally(() => (starting = null));
    return starting;
}
async function doStart(onConnection) {
    let last = null;
    for (let i = 0; i < PORT_TRIES; i++) {
        if (PORT + i === MCP_PORT) continue; // 不占 AI 控制的端口
        const result = await listenOn(PORT + i, onConnection);
        if (result.ok) {
            server = result.server;
            activePort = result.port;
            return { ok: true, port: activePort };
        }
        last = result;
        if (result.code !== 'EADDRINUSE' && result.code !== 'EACCES') break;
    }
    return { ok: false, error: last && (last.code === 'EADDRINUSE' || last.code === 'EACCES') ? '局域网直连的端口都被占用（可能同时运行了两份 uRemote）' : (last && last.error) || '无法监听' };
}

function currentPort() {
    return activePort;
}

function stopServer() {
    if (!server) return;
    server.close();
    for (const socket of sockets) socket.destroy(); // 已建立的连接也断开（关闭局域网直连后不再接收任何数据）
    server = null;
    activePort = 0;
}

/** 控制端：连接对方（host 为局域网地址） */
function connect(host, port, handlers) {
    if (typeof host !== 'string' || !/^[0-9a-fA-F.:]{3,45}$/.test(host)) throw new Error('地址无效');
    const socket = net.connect({ host, port: Number.isInteger(port) ? port : PORT, timeout: 5000 });
    socket.on('timeout', () => socket.destroy());
    socket.on('connect', () => {
        socket.setTimeout(0);
        handlers.onOpen && handlers.onOpen();
    });
    return wrap(socket, handlers);
}

module.exports = { startServer, stopServer, connect, currentPort, PORT, PORT_TRIES };
