// 被控引擎集成测试：真实的 plugin/src/engine/controlled.js（模拟 uTools 平台）+ 本地信令服务 + 控制端测试页。
// 前置：worker 目录运行 `npx wrangler dev --port 8787 --local`；需安装 playwright-core 与 Edge 浏览器。
// 用法：node scripts/engine-e2e.mjs [playwright-core 所在目录]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('..', import.meta.url));
const { chromium } = await import(pathToFileURL(join(process.argv[2], 'node_modules', 'playwright-core', 'index.mjs')).href);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' };
const server = createServer(async (req, res) => {
    const path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname)));
    if (!path.startsWith(root)) return res.writeHead(403).end();
    try {
        const body = await readFile(path);
        res.writeHead(200, { 'Content-Type': TYPES[extname(path)] || 'application/octet-stream' });
        res.end(body);
    } catch {
        res.writeHead(404).end();
    }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const harness = `http://127.0.0.1:${server.address().port}/shared/test/e2e/harness.html`;

// 被控端页面需要 Vite 处理 vue 与 @ 别名
const PORT = 5197;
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

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const errors = [];
const page = async (url) => {
    const p = await browser.newPage();
    p.on('pageerror', (e) => errors.push(`${url.includes('engine') ? '被控' : '控制'}: ${e.message}`));
    await p.goto(url);
    return p;
};
const out = {};
try {
    const engine = await page(`http://localhost:${PORT}/engine-test.html`);
    await engine.waitForFunction(() => window.engineReady, null, { timeout: 20000 });
    const ready = await engine.evaluate(() => window.engineReady);
    out.online = ready.online;

    // 1. 临时密码连接 → 确认窗口（模拟点“允许”，勾选命令行）→ 完全控制
    const ctl = await page(harness);
    out.connect = await ctl.evaluate(([c, p]) => window.uremoteTest.connect(c, p).then((r) => ({ ok: r.ok, mode: r.mode, message: r.message })), [ready.code, ready.password]);
    out.consentProtected = await engine.evaluate(() => window.engineLog.windows.find((w) => w.page === 'consent')?.contentProtection);
    await sleep(500);
    // 2. 键鼠输入到达系统助手
    await ctl.evaluate(() => window.controllerSession.sendInput([['m', 0.5, 0.5], ['kd', 'KeyA'], ['ku', 'KeyA']]));
    await sleep(500);
    out.input = await engine.evaluate(() => window.engineLog.input.map((e) => e[0]));
    out.awake = await engine.evaluate(() => window.engineLog.awake.slice());
    // 3. 命令行与任务管理器
    await ctl.evaluate(() => window.controllerSession.sendControl({ type: 'shell-open' }));
    await sleep(400);
    const shellId = await ctl.evaluate(() => (window.controllerMessages || []).find((m) => m.type === 'shell-open')?.id);
    await ctl.evaluate((id) => window.controllerSession.sendControl({ type: 'shell-input', id, text: 'dir\n' }), shellId);
    await ctl.evaluate(() => window.controllerSession.sendControl({ type: 'proc-list', req: 'p1' }));
    await sleep(600);
    out.shell = await ctl.evaluate(() => (window.controllerMessages || []).filter((m) => m.type === 'shell-output').map((m) => m.data).join(''));
    out.procs = await ctl.evaluate(() => (window.controllerMessages || []).find((m) => m.type === 'proc-result')?.list?.length);
    // 4. 本机暂停：命令行被关闭
    await engine.evaluate(() => window.engine.setPaused(true));
    await sleep(300);
    out.shellsAfterPause = await engine.evaluate(() => window.engineShells.size);
    await engine.evaluate(() => window.engine.setPaused(false));
    // 5. 超级屏：切成一块屏，再切回来恢复多屏
    await ctl.evaluate(() => window.controllerSession.sendControl({ type: 'select-screen', screen: 'super' }));
    await sleep(1500);
    await ctl.evaluate(() => window.controllerSession.sendControl({ type: 'select-screen', screen: 'screen:1:0' }));
    await sleep(1500);
    out.topology = await engine.evaluate(() => window.engineLog.topology.slice());
    // 白板标注：开始后立刻画，第一笔不丢；只开一个标注窗口
    await ctl.evaluate(() => { const s = window.controllerSession; s.sendControl({ type: 'draw', op: 'start' }); s.sendControl({ type: 'draw', op: 'stroke', id: 1, color: '#ef4444', w: 3, pts: [[0.1, 0.1], [0.2, 0.2]] }); s.sendControl({ type: 'draw', op: 'stroke', id: 2, color: '#ef4444', w: 3, shape: 'arrow', pts: [[0.3, 0.3], [0.6, 0.6]] }); s.sendControl({ type: 'draw', op: 'stroke', id: 3, color: '#22c55e', w: 3, shape: 'text', pts: [[0.4, 0.4], [0.9, 0.9]], text: '点这里\n<b>' }); s.sendControl({ type: 'draw', op: 'stroke', id: 4, color: '#22c55e', w: 3, shape: 'text', pts: [[0.4, 0.4]], text: '  ' }); });
    await sleep(1500);
    out.annotate = await engine.evaluate(() => ({ windows: window.engineLog.windows.filter((w) => w.page === 'annotate').length, strokes: window.engineLog.sent.filter((x) => x.message?.op === 'stroke').map((x) => x.message.shape), text: window.engineLog.sent.find((x) => x.message?.shape === 'text')?.message }));
    // 文件管理：重命名、删除到回收站（部分失败也要回复）、路径穿越由 fs-browse 校验（此处只验证转发与回复）
    await ctl.evaluate(() => {
        const s = window.controllerSession;
        s.sendControl({ type: 'fs-rename', req: 'rn1', path: 'C:\Users\t\Desktop', name: 'a.txt', next: 'b.txt' });
        s.sendControl({ type: 'fs-trash', req: 'tr1', path: 'C:\Users\t\Desktop', names: ['b.txt', 'locked.txt', 42] });
        s.sendControl({ type: 'fs-get', req: 'sec1', path: 'C:\\Users\\t\\.ssh\\id_rsa' }); // 密钥位置不可远程读取
    });
    await sleep(800);
    out.fsOps = await engine.evaluate(() => window.engineLog.fsOps.slice());
    out.secretGet = await ctl.evaluate(() => (window.controllerMessages || []).filter((m) => m.type === 'fs-result' && m.req === 'sec1').map((m) => m.ok));
    out.fsReplies = await ctl.evaluate(() => (window.controllerMessages || []).filter((m) => m.type === 'fs-result' && (m.req === 'rn1' || m.req === 'tr1')).map((m) => ({ req: m.req, ok: m.ok, trashed: m.trashed })));
    // 快速打开：白名单内的才执行
    await ctl.evaluate(() => { window.controllerSession.sendControl({ type: 'launch', app: 'taskmgr' }); window.controllerSession.sendControl({ type: 'launch', app: 'calc && rm' }); });
    await sleep(600);
    out.launch = { launched: await engine.evaluate(() => window.engineLog.launched || []), replies: await ctl.evaluate(() => (window.controllerMessages || []).filter((m) => m.type === 'launch').map((m) => m.ok)) };
    // 窗口列表：切到前台（暂停时拒绝、非法编号拒绝）
    await ctl.evaluate(() => { const s = window.controllerSession; s.sendControl({ type: 'focus-window', id: 'window:1234:0' }); s.sendControl({ type: 'focus-window', id: 'screen:1:0' }); s.sendControl({ type: 'focus-window', id: 'window:404:0' }); s.sendControl({ type: 'focus-window', id: 'window:777:0' }); });
    await sleep(500);
    await engine.evaluate(() => window.engine.setPaused(true));
    await ctl.evaluate(() => window.controllerSession.sendControl({ type: 'focus-window', id: 'window:5678:0' }));
    await sleep(400);
    await engine.evaluate(() => window.engine.setPaused(false));
    out.focus = { focused: await engine.evaluate(() => window.engineLog.focused || []), replies: await ctl.evaluate(() => (window.controllerMessages || []).filter((m) => m.type === 'focus-window').map((m) => m.ok)) };
    // 加入我的设备：被控端保存对方的分组密钥并回复；无效密钥忽略
    // 自称同账号的自动添加被忽略；手动添加要本机在提示条上同意
    await ctl.evaluate(() => { window.controllerSession.sendControl({ type: 'pair', key: 'zz' }); window.controllerSession.sendControl({ type: 'pair', key: 'b'.repeat(64), auto: true }); window.controllerSession.sendControl({ type: 'pair', key: 'a'.repeat(64) }); });
    await sleep(500);
    out.pairBefore = await engine.evaluate(() => (window.services.local.read('groups.json') || {}).keys || []);
    await engine.evaluate(() => window.engineWindow('bar', { type: 'pair-answer', data: true }));
    await sleep(1200);
    out.pair = await engine.evaluate(() => (window.services.local.read('groups.json') || {}).keys || []);
    out.pairReply = await ctl.evaluate(() => (window.controllerMessages || []).filter((m) => m.type === 'pair').map((m) => m.ok));
    // 6. 结束远程：会话清理、防休眠关闭
    await ctl.evaluate(() => window.controllerSession.close());
    await sleep(1200);
    out.afterEnd = await engine.evaluate(() => ({ sessions: window.engine.controlled.sessions.length, awake: window.engineLog.awake.slice(-1)[0] }));

    // 交换控制方向（本机为被请求方）：只认对方自己的设备码；本机在提示条上同意后交给主窗口去连
    {
        // 上一个远程结束后临时密码会异步更换：等它稳定（连续两次读到同一个）再用，否则偶尔拿到旧密码导致连接失败
        let pwS = await engine.evaluate(() => window.engine.device.tempPassword);
        for (let i = 0; i < 20; i++) {
            await sleep(250);
            const again = await engine.evaluate(() => window.engine.device.tempPassword);
            if (again === pwS) break;
            pwS = again;
        }
        const ctlS = await page(harness);
        const me = await ctlS.evaluate(() => window.uremoteTest.newIdentity());
        out.switchConnect = (await ctlS.evaluate(([c, p, id]) => window.uremoteTest.connect(c, p, { identity: id, name: '测试A' }).then((r) => r.ok), [ready.code, pwS, me.identity]));
        await sleep(400);
        const token = 'ab'.repeat(16);
        await ctlS.evaluate(([code, token]) => window.controllerSession.sendControl({ type: 'switch-sides', code, token }), ['123456789', token]);
        await sleep(400);
        await ctlS.evaluate(([code, token]) => window.controllerSession.sendControl({ type: 'switch-sides', code, token }), [me.code, token]);
        await sleep(500);
        out.switchAsk = await engine.evaluate(() => Boolean(window.engine.controlled.switchAsk));
        await engine.evaluate(() => window.engineWindow('bar', { type: 'switch-answer', data: true }));
        await sleep(400);
        out.switchTo = await engine.evaluate(() => window.engine.controlled.switchTo && { code: window.engine.controlled.switchTo.code, token: window.engine.controlled.switchTo.token });
        out.switchExpected = { code: me.code, token };
        out.switchReplies = await ctlS.evaluate(() => (window.controllerMessages || []).filter((m) => m.type === 'switch-sides').map((m) => (m.ok ? 'ok' : m.pending ? 'pending' : 'no')));
        await engine.evaluate(() => (window.engine.controlled.switchTo = null));
        await ctlS.evaluate(() => window.controllerSession.close());
        await sleep(1200);
        // 本机为发起方：一次性口令只给那台电脑、免确认、用一次即作废
        await engine.evaluate(() => (window.consentAnswer = { ...window.consentAnswer, delay: -1 })); // 若还要确认会一直等不到
        const peer = await (await page(harness)).evaluate(() => window.uremoteTest.newIdentity());
        const once = await engine.evaluate((code) => window.engine.createSwitchToken(code), peer.code);
        const stranger = await page(harness);
        const other = await stranger.evaluate(() => window.uremoteTest.newIdentity());
        out.switchStranger = await stranger.evaluate(([c, p, id]) => window.uremoteTest.connect(c, p, { identity: id }).then((r) => r.ok), [ready.code, once, other.identity]);
        await sleep(800);
        const back = await page(harness);
        out.switchBack = await back.evaluate(([c, p, id]) => window.uremoteTest.connect(c, p, { identity: id }).then((r) => ({ ok: r.ok, mode: r.mode })), [ready.code, once, peer.identity]);
        out.switched = await engine.evaluate(() => window.engine.controlled.switched?.code);
        out.switchedExpected = peer.code;
        await back.evaluate(() => window.controllerSession.close());
        await sleep(1200);
        const again = await page(harness);
        out.switchReuse = await again.evaluate(([c, p, id]) => window.uremoteTest.connect(c, p, { identity: id }).then((r) => r.ok), [ready.code, once, peer.identity]);
        await sleep(800);
        await engine.evaluate(() => (window.consentAnswer = { ...window.consentAnswer, delay: 150 }));
    }

    // 扫码一次性口令：可以连接（仍走本机确认），只能用一次
    {
        const consentsBefore = await engine.evaluate(() => window.engineLog.windows.filter((w) => w.page === 'consent').length);
        const token = await engine.evaluate(() => window.engine.createScanToken());
        const s1 = await page(harness);
        out.scanFirst = await s1.evaluate(([c, p]) => window.uremoteTest.connect(c, p).then((r) => r.ok), [ready.code, token]);
        out.scanConsent = (await engine.evaluate(() => window.engineLog.windows.filter((w) => w.page === 'consent').length)) > consentsBefore;
        await s1.evaluate(() => window.controllerSession.close());
        await sleep(1200);
        const s2 = await page(harness);
        out.scanReuse = await s2.evaluate(([c, p]) => window.uremoteTest.connect(c, p).then((r) => r.ok), [ready.code, token]);
        await sleep(800);
    }

    // 关闭“允许他人远程协助”：陌生连接直接被拒
    {
        await engine.evaluate(() => (window.engine.settings.allowOthers = false));
        const pw = await engine.evaluate(() => window.engine.device.tempPassword);
        const x = await page(harness);
        out.othersOff = await x.evaluate(([c, p]) => window.uremoteTest.connect(c, p).then((r) => r.ok), [ready.code, pw]);
        await engine.evaluate(() => (window.engine.settings.allowOthers = true));
        await sleep(600);
    }
    // 自动录制传入会话：结束时把录像写进接收目录的“被远程录像”
    {
        await engine.evaluate(() => { window.engine.settings.recordIncoming = true; const f = window.services.files; window.recSinks = []; const orig = f.openSink; f.openSink = (...a) => (window.recSinks.push([a[1], a[3]]), orig(...a)); });
        const pw = await engine.evaluate(() => window.engine.device.tempPassword);
        const r = await page(harness);
        await r.evaluate(([c, p]) => window.uremoteTest.connect(c, p), [ready.code, pw]);
        await sleep(2500);
        await r.evaluate(() => window.controllerSession.close());
        await sleep(2000);
        out.recorded = await engine.evaluate(() => window.recSinks.filter((s) => s[1] === '被远程录像').length);
        await engine.evaluate(() => (window.engine.settings.recordIncoming = false));
    }

    // 多人同时远程：第二个人连上，第一个人收到“另有 1 人”；第二个人走后回到 0
    {
        const pwA = await engine.evaluate(() => window.engine.device.tempPassword);
        const a = await page(harness);
        await a.evaluate(([c, p]) => window.uremoteTest.connect(c, p), [ready.code, pwA]);
        await sleep(500);
        const pwB = await engine.evaluate(() => window.engine.device.tempPassword);
        const b = await page(harness);
        await b.evaluate(([c, p]) => window.uremoteTest.connect(c, p), [ready.code, pwB]);
        await sleep(800);
        const seenA = await a.evaluate(() => (window.controllerMessages || []).filter((m) => m.type === 'peers').map((m) => m.count));
        await b.evaluate(() => window.controllerSession.close());
        await sleep(1500);
        const afterA = await a.evaluate(() => (window.controllerMessages || []).filter((m) => m.type === 'peers').map((m) => m.count).at(-1));
        out.peers = { maxSeen: Math.max(0, ...seenA), after: afterA };
        await a.evaluate(() => window.controllerSession.close());
        await sleep(1200);
    }
    // 系统安全桌面（UAC / 锁屏）：进入与离开时控制端各收到一次提示
    {
        const pw = await engine.evaluate(() => window.engine.device.tempPassword);
        const t = await page(harness);
        await t.evaluate(([c, p]) => window.uremoteTest.connect(c, p), [ready.code, pw]);
        await sleep(500);
        await engine.evaluate(() => (window.mockDesktop = 'secure'));
        await sleep(2600);
        await engine.evaluate(() => (window.mockDesktop = 'Default'));
        await sleep(2600);
        out.secureDesktop = await t.evaluate(() => (window.controllerMessages || []).filter((m) => m.type === 'error' && /^secure-desktop/.test(m.code)).map((m) => m.code));
        await t.evaluate(() => window.controllerSession.close());
        await sleep(1200);
    }
    // 本机主动结束：对方收到“已结束”（不是网络中断，不会自动重连）；2 分钟内同一台设备再连，即使是信任设备也要本机确认
    {
        const me = await (await page(harness)).evaluate(() => window.uremoteTest.newIdentity());
        await engine.evaluate(() => (window.consentAnswer = { ...window.consentAnswer, trust: true, delay: 150 }));
        const pw = await engine.evaluate(() => window.engine.device.tempPassword);
        const t = await page(harness);
        out.localEndConnect = await t.evaluate(([c, p, id]) => window.uremoteTest.connect(c, p, { identity: id }).then((r) => r.ok), [ready.code, pw, me.identity]);
        await sleep(600);
        await engine.evaluate(() => window.engine.endAll('local'));
        await sleep(1500);
        out.localEndPersisted = await engine.evaluate((code) => Boolean((window.services.local.read('local-ends.json') || {})[code]), me.code);
        out.localEndStatus = await t.evaluate(() => ({ stage: window.controllerStatuses.slice(-1)[0], text: (window.controllerStatusText || []).slice(-1)[0] }));
        await engine.evaluate(() => (window.consentAnswer = { ...window.consentAnswer, trust: false }));
        const before = await engine.evaluate(() => window.engineLog.windows.filter((w) => w.page === 'consent').length);
        const pwNext = await engine.evaluate(() => window.engine.device.tempPassword);
        const t2 = await page(harness);
        out.localEndReconnect = await t2.evaluate(([c, p, id]) => window.uremoteTest.connect(c, p, { identity: id }).then((r) => r.ok), [ready.code, pwNext, me.identity]);
        out.localEndConsent = (await engine.evaluate(() => window.engineLog.windows.filter((w) => w.page === 'consent').length)) > before;
        await t2.evaluate(() => window.controllerSession.close());
        await sleep(1200);
    }

    // 7. 确认窗口未处理时对方断开：确认窗口要关闭
    await engine.evaluate(() => (window.consentAnswer = { ...window.consentAnswer, delay: -1 }));
    const pw2 = await engine.evaluate(() => window.engine.device.tempPassword);
    const ctl2 = await page(harness);
    ctl2.evaluate(([c, p]) => window.uremoteTest.connect(c, p), [ready.code, pw2]);
    await sleep(2500);
    const consentId = await engine.evaluate(() => window.engineLog.windows.filter((w) => w.page === 'consent').pop()?.id);
    await ctl2.evaluate(() => window.controllerSession?.close());
    await sleep(1500);
    out.consentClosed = await engine.evaluate((id) => window.engineLog.closed.includes(id), consentId);
} finally {
    out.errors = errors;
    console.log(JSON.stringify(out, null, 1));
    await browser.close();
    server.close();
    vite.kill();
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(vite.pid), '/T', '/F'], { stdio: 'ignore' });
}

assert.equal(out.online, true, '被控引擎已上线');
assert.deepEqual(out.connect, { ok: true, mode: 'full', message: undefined });
assert.notEqual(out.consentProtected, true, '确认窗口不能设“排除于采集”（Electron 只会涂黑：本机截图与其他远程软件里看到一块黑，像没弹窗）');
assert.ok(out.input.includes('m') && out.input.includes('kd') && out.input.includes('ku'), 'input delivered: ' + out.input);
assert.equal(out.awake[0], true, 'keep awake during session');
assert.ok(out.shell.includes('PS>') && out.shell.includes('echo dir'), 'shell round trip: ' + out.shell);
assert.equal(out.procs, 1);
assert.equal(out.shellsAfterPause, 0, 'pause closes shells');
assert.deepEqual(out.topology, ['clone', 'extend'], 'super screen switches to one screen and back');
assert.ok(out.pair.length === 2 && out.pair[1] === 'a'.repeat(64), 'paired group key saved: ' + JSON.stringify(out.pair));
assert.deepEqual(out.pairReply, [true], 'pair acknowledged once');
assert.ok(!out.pairBefore.includes('a'.repeat(64)) && !out.pairBefore.includes('b'.repeat(64)), 'pair waits for local consent, auto ignored: ' + JSON.stringify(out.pairBefore));
assert.deepEqual(out.launch, { launched: ['taskmgr'], replies: [true, false] }, 'quick launch whitelist');
assert.deepEqual(out.fsOps, [['rename', 'C:\Users\t\Desktop', 'a.txt', 'b.txt'], ['trash', 'C:\Users\t\Desktop', 'b.txt'], ['trash', 'C:\Users\t\Desktop', 'locked.txt']], 'rename/trash forwarded, non-string names dropped');
assert.deepEqual(out.secretGet, [false], 'remote read of key location refused: ' + JSON.stringify(out.secretGet));
assert.deepEqual(out.fsReplies, [{ req: 'rn1', ok: true, trashed: undefined }, { req: 'tr1', ok: true, trashed: 1 }], 'replies report partial trash');
assert.deepEqual({ windows: out.annotate.windows, strokes: out.annotate.strokes }, { windows: 1, strokes: ['pen', 'arrow', 'text'] }, 'annotation strokes delivered in order; empty text dropped');
assert.deepEqual([out.annotate.text.text, out.annotate.text.pts], ['点这里 <b>', [[0.4, 0.4]]], 'text cleaned and single point');
assert.deepEqual(out.afterEnd, { sessions: 0, awake: false });
assert.equal(out.consentClosed, true, 'consent window closed when caller leaves');
assert.deepEqual(out.focus, { focused: [1234, 404], replies: [true, false, false, false, false] }, 'focus window: listed windows only (777 not listed), refused while paused');
assert.equal(out.othersOff, false, 'allow-others off rejects strangers');
assert.ok(out.recorded >= 1, 'incoming session recorded to disk: ' + out.recorded);
assert.equal(out.scanFirst, true, 'scan token connects');
assert.equal(out.scanConsent, true, 'scan token still asks for local consent');
assert.equal(out.scanReuse, false, 'scan token is single use');
assert.equal(out.switchConnect, true);
assert.equal(out.switchAsk, true, 'switch request shown on bar');
assert.deepEqual(out.switchTo, out.switchExpected, 'accepted switch handed to main window');
assert.deepEqual(out.switchReplies, ['no', 'pending', 'ok'], 'foreign device code rejected, own code asks then accepts');
assert.equal(out.switchStranger, false, 'switch token only works for the device it was issued to');
assert.deepEqual(out.switchBack, { ok: true, mode: 'full' }, 'switch token connects without consent');
assert.equal(out.switched, out.switchedExpected, 'main window told to close its own controller window');
assert.equal(out.switchReuse, false, 'switch token is single use');
assert.deepEqual(out.peers, { maxSeen: 1, after: 0 }, 'controllers told how many others are connected');
assert.deepEqual(out.secureDesktop, ['secure-desktop', 'secure-desktop-end'], 'controller told when remote enters / leaves the secure desktop');
assert.equal(out.localEndConnect, true, 'trusted device connected');
assert.deepEqual(out.localEndStatus, { stage: 'ended', text: '对方已结束远程' }, 'local end reaches controller as a final end (no auto reconnect)');
assert.equal(out.localEndPersisted, true, 'local-end guard persisted (survives plugin restart)');
assert.equal(out.localEndReconnect, true, 'reconnect after local end still possible');
assert.equal(out.localEndConsent, true, 'reconnect within 2 min after local end requires local consent even for trusted device');
assert.deepEqual(out.errors, []);
console.log('engine e2e: all passed');
