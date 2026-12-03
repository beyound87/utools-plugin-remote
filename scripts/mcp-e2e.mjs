// AI 操作（MCP）集成测试：真实的本机 MCP 服务（plugin/public/mcp-server.cjs）+ 真实的工具实现（plugin/src/engine/mcp.js，
// 在模拟 uTools 的页面里运行）；远程窗口用假的代替（记录收到的操作），走 HTTP 调用全部工具。
// 用法：node scripts/mcp-e2e.mjs [playwright-core 所在目录]
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import http from 'node:http';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const server = require(join(root, 'plugin/public/mcp-server.cjs'));
const { chromium } = await import(pathToFileURL(join(process.argv[2], 'node_modules', 'playwright-core', 'index.mjs')).href);
const PORT = 5197;
const MCP = 47989;
const vite = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['vite', '--port', String(PORT), '--strictPort'], { cwd: join(root, 'plugin'), shell: process.platform === 'win32', stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 40; i++) {
    try {
        if ((await fetch(`http://localhost:${PORT}/engine-test.html`)).ok) break;
    } catch {
        /* 等待启动 */
    }
    await sleep(500);
}
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const out = {};
const errors = [];
let rpcId = 0;
function rpc(method, params, token) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params });
        const req = http.request({ host: '127.0.0.1', port: MCP, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } }, (res) => {
            let text = '';
            res.on('data', (c) => (text += c));
            res.on('end', () => resolve(JSON.parse(text)));
        });
        req.on('error', reject);
        req.end(body);
    });
}
const tool = async (token, name, args = {}) => {
    const r = (await rpc('tools/call', { name, arguments: args }, token)).result;
    return { error: Boolean(r.isError), text: r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), image: r.content.find((c) => c.type === 'image') };
};
try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://localhost:${PORT}/engine-test.html`);
    await page.waitForFunction(() => window.engineReady, null, { timeout: 20000 });
    // 页面里：真实 mcp.js；处理函数交给 Node 里的真实服务；假远程窗口
    const token = await page.evaluate(async () => {
        const m = await import('/src/engine/mcp.js');
        // 用 mcp.js 实际加载的那份模块（开发服务器可能带不同查询参数，直接导入会得到另一份实例）
        const url = performance.getEntriesByType('resource').map((e) => e.name).filter((n) => n.includes('/stores/mydevices.js')).pop();
        const devices = await import(url);
        window.utools.dbCryptoStorage.setItem('ur.account.key', 'k'.repeat(43));
        devices.myDevices.list = [
            { code: '111222333', name: '公司电脑', os: 'Windows', trust: true, online: true, nets: [] },
            { code: '444555666', name: '没开免密', os: 'Windows', trust: false, online: true, nets: [] },
            { code: '777888999', name: '家里电脑', os: 'Windows', trust: true, online: false, nets: [] }
        ];
        const sessions = [];
        window.dropSession = (code) => sessions.splice(sessions.findIndex((s) => s.code === code), 1);
        window.mcpOps = [];
        m.setMcpHost({
            connectMine: (item) => {
                const s = { id: `session-${item.code}`, code: item.code, stage: 'finding' };
                sessions.push(s);
                setTimeout(() => (s.stage = 'connected'), 300);
            },
            sessions: () => sessions,
            send: (id, message) => {
                if (message.type === 'disconnect') {
                    sessions.splice(sessions.findIndex((s) => s.id === id), 1);
                    setTimeout(() => m.onMcpWindowClosed(id), 10); // 真实窗口关闭后会发 closed
                    return true;
                }
                window.mcpOps.push([message.op, message.args]);
                const result = message.op === 'screenshot' ? { data: 'QUJD', width: 1000, height: 500 } : message.op === 'shell' ? 'C:\\> echo hi\nhi\n' : true;
                setTimeout(() => m.onMcpResult({ id: message.id, ok: true, result }), 20);
                return true;
            }
        });
        window.services.mcp = { start: (o) => ((window.mcpHandler = o.handler), Promise.resolve({ ok: true, port: o.port })), stop: () => {}, running: () => true };
        await m.setMcpEnabled(true);
        return m.mcp.token;
    });
    const started = await server.start({ port: MCP, token, handler: (method, params) => page.evaluate(([a, b]) => window.mcpHandler(a, b), [method, params]) });
    assert.equal(started.ok, true);

    out.tools = (await rpc('tools/list', {}, token)).result.tools.map((t) => t.name);
    out.list = JSON.parse((await tool(token, 'list_devices')).text).map((d) => d.code);
    out.notMine = await tool(token, 'connect', { code: '444555666' });
    out.offline = await tool(token, 'connect', { code: '777888999' });
    out.beforeConnect = await tool(token, 'screenshot', { code: '111222333' });
    out.connect = await tool(token, 'connect', { code: '111 222 333' });
    out.clickBeforeShot = await tool(token, 'click', { code: '111222333', x: 10, y: 10 });
    out.shot = await tool(token, 'screenshot', { code: '111222333' });
    await tool(token, 'click', { code: '111222333', x: 500, y: 125, button: 'right' });
    await tool(token, 'key_combo', { code: '111222333', keys: ['ctrl', 'shift', 't'] });
    out.launcherOff = await tool(token, 'key_combo', { code: '111222333', keys: ['win', 'r'] }); // 未允许执行命令：能打开运行框的快捷键被拒
    out.taskMgrOff = await tool(token, 'key_combo', { code: '111222333', keys: ['ctrl', 'shift', 'esc'] });
    out.badKey = await tool(token, 'key_combo', { code: '111222333', keys: ['ctrl', 'nope'] });
    await tool(token, 'type_text', { code: '111222333', text: '你好' });
    out.cmdOff = await tool(token, 'run_command', { code: '111222333', command: 'echo hi' });
    await page.evaluate(async () => (await import('/src/engine/mcp.js')).setMcpCommands(true));
    out.cmdOn = await tool(token, 'run_command', { code: '111222333', command: 'echo hi' });
    out.disconnect = await tool(token, 'disconnect', { code: '111222333' });
    out.afterDisconnect = await tool(token, 'click', { code: '111222333', x: 1, y: 1 });
    // 用户手动关掉 AI 打开的窗口：暂停 AI 连接
    await tool(token, 'connect', { code: '111222333' });
    await page.evaluate(async () => { const m = await import('/src/engine/mcp.js'); m.onMcpWindowClosed('session-111222333'); });
    await page.evaluate(() => window.dropSession('111222333'));
    out.paused = await tool(token, 'connect', { code: '111222333' });
    out.ops = await page.evaluate(() => window.mcpOps);
    out.log = await page.evaluate(async () => (await import('/src/engine/mcp.js')).mcp.log.map((l) => `${l.tool}:${l.ok}`));
} finally {
    out.errors = errors;
    server.stop();
    await browser.close();
    vite.kill();
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(vite.pid), '/T', '/F'], { stdio: 'ignore' });
}
console.log(JSON.stringify(out, null, 1));
assert.deepEqual(out.tools, ['list_devices', 'wake_device', 'connect', 'screenshot', 'click', 'move', 'scroll', 'type_text', 'key_combo', 'run_command', 'disconnect']);
assert.deepEqual(out.list, ['111222333', '777888999'], 'only my devices with keyless access');
assert.ok(out.notMine.error && /只能操作/.test(out.notMine.text), 'device without keyless access refused');
assert.ok(out.offline.error && /不在线/.test(out.offline.text));
assert.ok(out.beforeConnect.error && /connect/.test(out.beforeConnect.text));
assert.ok(!out.connect.error && /已连接/.test(out.connect.text), 'connect waits for the session');
assert.ok(out.clickBeforeShot.error && /screenshot/.test(out.clickBeforeShot.text), 'coordinates need a screenshot first');
assert.equal(out.shot.image?.data, 'QUJD');
assert.ok(/1000×500/.test(out.shot.text));
assert.ok(out.badKey.error && /nope/.test(out.badKey.text));
assert.ok(out.launcherOff.error && out.taskMgrOff.error, 'launcher shortcuts refused while commands are off');
assert.ok(out.cmdOff.error && /没有允许 AI 执行命令/.test(out.cmdOff.text), 'commands are off by default');
assert.ok(!out.cmdOn.error && out.cmdOn.text.includes('hi'));
assert.ok(!out.disconnect.error);
assert.ok(out.afterDisconnect.error, 'no session after disconnect');
const ops = out.ops.map((o) => o[0]);
assert.deepEqual(ops, ['screenshot', 'input', 'input', 'text', 'shell'], 'ops reach the remote window in order: ' + ops);
assert.deepEqual(out.ops[1][1].events, [['m', 0.5, 0.25], ['d', 2], ['u', 2]], 'screenshot pixels mapped to 0~1, right button');
assert.deepEqual(out.ops[2][1].events, [['kd', 'ControlLeft'], ['kd', 'ShiftLeft'], ['kd', 'KeyT'], ['ku', 'KeyT'], ['ku', 'ShiftLeft'], ['ku', 'ControlLeft']]);
assert.ok(out.log.includes('run_command:false') && out.log.includes('run_command:true'), 'every call is logged');
assert.ok(out.paused.error && /5 分钟/.test(out.paused.text), 'user closing an AI window pauses AI connects');
assert.deepEqual(out.errors, []);
console.log('mcp e2e: all passed');
process.exit(0);
