'use strict';

// AI 操作我的设备：本机 MCP 服务（Streamable HTTP，只回 JSON，不用 SSE）。
// 安全边界：
//   只监听 127.0.0.1；Host 必须是本机地址（防 DNS 重绑定）；带 Origin 头的请求一律拒绝（网页里的脚本不能调用）；
//   Authorization: Bearer <令牌>，定长比较；请求体最大 1 MB，同时最多处理 4 个请求。
// 具体工具由插件页面实现（handler），这里只做协议与鉴权。
const http = require('http');
const crypto = require('crypto');

const MAX_BODY = 1024 * 1024;
const MAX_ACTIVE = 4;
const PROTOCOL = '2025-06-18';
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
let server = null;
let state = { port: 0, token: '', handler: null };
let active = 0;
let starting = null;

function sameToken(given, expected) {
    const a = Buffer.from(String(given || ''));
    const b = Buffer.from(String(expected || ''));
    if (!b.length || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function reply(res, status, body, headers = {}) {
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(text);
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function dispatch(message) {
    const { id, method, params } = message || {};
    if (message?.jsonrpc !== '2.0' || typeof method !== 'string') return rpcError(id, -32600, 'Invalid Request');
    if (id === undefined || id === null) return null; // 通知：不回复
    if (method === 'initialize') {
        return { jsonrpc: '2.0', id, result: { protocolVersion: SUPPORTED.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'uremote', title: 'uRemote 远程控制', version: '1.0.0' }, instructions: '操作“我的设备”里已开启免密连接的电脑：先 list_devices，再 connect，用 screenshot 看画面后用 click / type_text 等操作，结束时 disconnect。坐标以最近一次 screenshot 的像素为准。' } };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method !== 'tools/list' && method !== 'tools/call') return rpcError(id, -32601, 'Method not found');
    try {
        const result = await state.handler(method, params || {});
        return { jsonrpc: '2.0', id, result };
    } catch (error) {
        // 工具执行失败按 MCP 约定放在结果里（isError），让 AI 能看到原因
        if (method === 'tools/call') return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(error?.message || error) }], isError: true } };
        return rpcError(id, -32603, String(error?.message || error));
    }
}

function onRequest(req, res) {
    const host = String(req.headers.host || '');
    if (host !== `127.0.0.1:${state.port}` && host !== `localhost:${state.port}`) return reply(res, 403, rpcError(null, -32000, 'Forbidden host'));
    if (req.headers.origin) return reply(res, 403, rpcError(null, -32000, 'Browser requests are not allowed'));
    const url = String(req.url || '').split('?')[0];
    if (url !== '/mcp') return reply(res, 404, rpcError(null, -32000, 'Not found'));
    const auth = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
    if (!auth || !sameToken(auth[1], state.token)) return reply(res, 401, rpcError(null, -32001, 'Unauthorized'), { 'WWW-Authenticate': 'Bearer' });
    if (req.method === 'DELETE') return reply(res, 200, undefined);
    if (req.method !== 'POST') return reply(res, 405, rpcError(null, -32000, 'Method not allowed'), { Allow: 'POST' });
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return reply(res, 415, rpcError(null, -32000, 'Content-Type must be application/json'));
    if (active >= MAX_ACTIVE) return reply(res, 429, rpcError(null, -32000, 'Too many requests'));
    active += 1;
    let size = 0;
    const chunks = [];
    let done = false;
    const finish = () => {
        if (!done) {
            done = true;
            active -= 1;
        }
    };
    req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) {
            finish();
            reply(res, 413, rpcError(null, -32000, 'Payload too large'));
            req.destroy();
        } else chunks.push(chunk);
    });
    req.on('error', finish);
    req.on('end', async () => {
        if (done) return;
        let message;
        try {
            message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
            finish();
            return reply(res, 400, rpcError(null, -32700, 'Parse error'));
        }
        try {
            // 新版 MCP 已去掉批量请求；批量会绕过并发限制、打乱同一台电脑的操作顺序，不支持
            if (Array.isArray(message)) return reply(res, 400, rpcError(null, -32600, 'Batch requests are not supported'));
            const out = await dispatch(message);
            return out ? reply(res, 200, out) : reply(res, 202, undefined);
        } finally {
            finish();
        }
    });
}

/** 启动（已在运行则更新令牌与处理函数）；返回 { ok, port, error } */
function start({ port, token, handler }) {
    if (!/^[0-9a-f]{32,128}$/.test(String(token || '')) || typeof handler !== 'function') return Promise.resolve({ ok: false, error: '参数无效' });
    const wanted = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 47879;
    if (server && state.port === wanted) {
        state = { port: wanted, token, handler };
        return Promise.resolve({ ok: true, port: wanted });
    }
    if (starting) return starting.then(() => start({ port, token, handler })); // 并发启动：等前一次完成再处理
    stop();
    starting = new Promise((resolve) => {
        const srv = http.createServer(onRequest);
        srv.requestTimeout = 150000;
        let settled = false;
        srv.on('error', (error) => {
            if (settled) return;
            settled = true;
            resolve({ ok: false, error: error.code === 'EADDRINUSE' ? `端口 ${wanted} 已被占用` : error.message });
        });
        srv.listen(wanted, '127.0.0.1', () => {
            settled = true;
            server = srv;
            state = { port: wanted, token, handler };
            resolve({ ok: true, port: wanted });
        });
    }).finally(() => (starting = null));
    return starting;
}

function stop() {
    if (server) {
        try {
            server.close();
            server.closeAllConnections?.();
        } catch {
            /* 已关闭 */
        }
    }
    server = null;
    state = { port: 0, token: '', handler: null };
}

module.exports = { start, stop, running: () => Boolean(server) };
