import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import http from 'node:http';

const require = createRequire(import.meta.url);
const mcp = require('../../plugin/public/mcp-server.cjs');
const TOKEN = 'a'.repeat(64);
const PORT = 47979;

function call(body, { token = TOKEN, host = `127.0.0.1:${PORT}`, origin, method = 'POST', path = '/mcp' } = {}) {
    return new Promise((resolve, reject) => {
        const data = typeof body === 'string' ? body : JSON.stringify(body);
        const headers = { 'Content-Type': 'application/json', Host: host, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin ? { Origin: origin } : {}) };
        const req = http.request({ host: '127.0.0.1', port: PORT, path, method, headers }, (res) => {
            let text = '';
            res.on('data', (c) => (text += c));
            res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
        });
        req.on('error', reject);
        if (method === 'POST') req.write(data);
        req.end();
    });
}

test('local MCP server: auth, host and browser checks, protocol basics', async () => {
    const calls = [];
    const started = await mcp.start({ port: PORT, token: TOKEN, handler: async (method, params) => (calls.push([method, params]), method === 'tools/list' ? { tools: [{ name: 'list_devices' }] } : { content: [{ type: 'text', text: 'ok' }] }) });
    assert.equal(started.ok, true);
    try {
        const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };
        assert.equal((await call(init, { token: '' })).status, 401, 'missing token');
        assert.equal((await call(init, { token: 'b'.repeat(64) })).status, 401, 'wrong token');
        assert.equal((await call(init, { host: 'evil.example:47979' })).status, 403, 'DNS rebinding host');
        assert.equal((await call(init, { origin: 'https://evil.example' })).status, 403, 'browser origin');
        assert.equal((await call(init, { path: '/other' })).status, 404);
        assert.equal((await call(null, { method: 'GET' })).status, 405);
        const ok = await call(init);
        assert.equal(ok.status, 200);
        assert.equal(ok.body.result.serverInfo.name, 'uremote');
        assert.ok(ok.body.result.capabilities.tools);
        assert.equal((await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202, 'notifications get no body');
        const list = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        assert.equal(list.body.result.tools[0].name, 'list_devices');
        assert.equal((await call({ jsonrpc: '2.0', id: 3, method: 'resources/list' })).body.error.code, -32601);
        assert.equal((await call('{bad json')).status, 400);
        assert.equal((await call([init, init])).body.error.code, -32600, 'batch requests refused');
        const big = await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'x', arguments: { pad: 'x'.repeat(1100000) } } }).catch(() => ({ status: 413 }));
        assert.equal(big.status, 413, 'body limit');
        assert.deepEqual(calls.map((c) => c[0]), ['tools/list'], 'handler only reached after all checks');
    } finally {
        mcp.stop();
    }
    assert.equal(mcp.running(), false);
});

test('local MCP server refuses weak tokens', async () => {
    assert.equal((await mcp.start({ port: PORT, token: 'short', handler: async () => ({}) })).ok, false);
});
