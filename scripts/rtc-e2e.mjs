// WebRTC 会话端到端测试：本地信令服务 + 两个浏览器页面（被控 / 控制）。
// 前置：worker 目录运行 `npx wrangler dev --port 8787 --local`；需安装 playwright-core 与 Edge 浏览器。
// 用法：node scripts/rtc-e2e.mjs [playwright-core 所在目录]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('..', import.meta.url));
const pwDir = process.argv[2];
const { chromium } = await import(pathToFileURL(join(pwDir, 'node_modules', 'playwright-core', 'index.mjs')).href);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' };

const server = createServer(async (req, res) => {
    const path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname)));
    if (!path.startsWith(root)) return res.writeHead(403).end();
    let body;
    try {
        body = await readFile(path);
    } catch {
        return res.writeHead(404).end();
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(path)] || 'application/octet-stream' });
    res.end(body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/shared/test/e2e/harness.html`;

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const errors = [];
async function page() {
    const p = await (await browser.newContext()).newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(url);
    await p.waitForFunction(() => window.uremoteReady === true);
    return p;
}
const controlled = await page();
const controller = await page();
const out = {};

const { code, tempPassword } = await controlled.evaluate(() => window.uremoteTest.startControlled());
out.code = code;
// 1. 错误密码
const wrong = await controller.evaluate(([c]) => window.uremoteTest.connect(c, 'wrong-pass').then((r) => ({ ok: r.ok, message: r.message })), [code]);
out.wrongPassword = wrong;
// 2. 正确密码（用户没输横线）
const t0 = Date.now();
const good = await controller.evaluate(([c, p]) => window.uremoteTest.connect(c, p.replace('-', '')).then((r) => ({ ok: r.ok, mode: r.mode, screens: r.screens, videoWidth: r.videoWidth, stats: r.stats, statuses: r.statuses, message: r.message })), [code, tempPassword]);
out.connectMs = Date.now() - t0;
out.good = good;
// 3. 输入：移动 + 点击 + 按键
await controller.evaluate(() => window.uremoteTest.sendInput([['m', 0.25, 0.5], ['d', 0], ['u', 0], ['kd', 'KeyA'], ['ku', 'KeyA'], ['w', 0, 120], ['kd', 'NotAKey']]));
await new Promise((r) => setTimeout(r, 800));
out.receivedInput = await controlled.evaluate(() => window.controlledState.input);
out.mappedCandidate = await controller.evaluate(async () => {
    // 端口映射补发的外网候选格式：浏览器必须能接受
    const a = new RTCPeerConnection(); const b = new RTCPeerConnection();
    a.createDataChannel('x');
    await a.setLocalDescription(await a.createOffer()); await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription(await b.createAnswer()); await a.setRemoteDescription(b.localDescription);
    try { await a.addIceCandidate({ candidate: 'candidate:9001 1 udp 1686052607 203.0.113.9 51076 typ srflx raddr 0.0.0.0 rport 0', sdpMid: '0', sdpMLineIndex: 0 }); return true; } catch (e) { return e.message; } finally { a.close(); b.close(); }
});
out.started = await controlled.evaluate(() => window.controlledState.started);

// 4. 文件：控制端 → 被控端（5 MB，多块 + 流量控制）、空文件、带路径的文件名
const t1 = Date.now();
out.upload = await controller.evaluate(() => window.uremoteTest.sendFileToControlled('报告 2026.pdf', 5 * 1024 * 1024 + 123));
out.uploadMs = Date.now() - t1;
out.empty = await controller.evaluate(() => window.uremoteTest.sendFileToControlled('empty.txt', 0));
out.traversal = await controller.evaluate(() => window.uremoteTest.sendFileToControlled('../../evil.txt', 10));
out.folder = await controller.evaluate(() => window.uremoteTest.sendFileToControlled('说明.txt', 2048, '项目资料/2026/../合同'));
out.controlledReceived = await controlled.evaluate(() => window.controlledState.received);
// 5. 文件：被控端 → 控制端
out.download = await controlled.evaluate(() => window.uremoteTest.sendFileToController('screenshot.png', 3 * 1024 * 1024));
out.controllerReceived = await controller.evaluate(() => window.controllerReceived);
// 6. 剪贴板双向
await controller.evaluate(() => window.uremoteTest.sendClipboardFromController('控制端复制的文字 ✓'));
await controlled.evaluate(() => window.uremoteTest.sendClipboardFromControlled('被控端复制的文字'));
await new Promise((r) => setTimeout(r, 600));
out.clipboardAtControlled = await controlled.evaluate(() => window.controlledState.clipboard);
out.clipboardAtController = await controller.evaluate(() => window.controllerClipboard);
// 聊天双向
await controller.evaluate(() => window.controllerSession.sendControl({ type: 'chat', text: '你好，我来帮你看看' }));
await controlled.evaluate(() => window.controlledSession.sendControl({ type: 'chat', text: '谢谢' }));
await new Promise((r) => setTimeout(r, 500));
out.chatAtControlled = await controlled.evaluate(() => window.controlledState.chat);
out.chatAtController = await controller.evaluate(() => window.controllerChat || []);
// 画质偏好与系统信息
await controller.evaluate(() => window.controllerSession.sendControl({ type: 'quality', preset: 'quality' }));
await controller.evaluate(() => window.controllerSession.sendControl({ type: 'sysinfo-request' }));
await new Promise((r) => setTimeout(r, 800));
out.preset = await controller.evaluate(() => window.controllerPreset);
out.sysinfo = await controller.evaluate(() => window.controllerSysinfo);
// 帧率上限、刷新画面、连接质量统计
await controller.evaluate(() => { window.controllerSession.sendControl({ type: 'fps', fps: 15 }); window.controllerSession.sendControl({ type: 'refresh' }); });
await new Promise((r) => setTimeout(r, 800));
out.fpsCap = await controlled.evaluate(() => {
    const sender = window.controlledSession.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    const enc = sender.getParameters().encodings[0];
    return { maxFramerate: enc.maxFramerate, active: enc.active };
});
out.qualityStats = await controller.evaluate(async () => {
    const s = await window.controllerSession.stats();
    return { codec: s.codec, hasLoss: typeof s.packetsLost === 'number', hasReceived: s.packetsReceived > 0 };
});
// 省流量线路（中继）：会话中切到 AV1 且码率上限按系数下调；恢复后切回原编码
await controlled.evaluate(() => (window.forceEfficient = true));
await controller.evaluate(() => window.controllerSession.sendControl({ type: 'quality', preset: 'balanced' }));
await new Promise((r) => setTimeout(r, 2500));
const readCodec = () => controller.evaluate(async () => (await window.controllerSession.stats()).codec);
const sendEnc = () => controlled.evaluate(() => {
    const e = window.controlledSession.pc.getSenders().find((s) => s.track && s.track.kind === 'video').getParameters().encodings[0];
    return { codec: e.codec?.mimeType || '', maxBitrate: e.maxBitrate };
});
out.efficient = { recv: await readCodec(), send: await sendEnc() };
await controlled.evaluate(() => (window.forceEfficient = false));
await controller.evaluate(() => window.controllerSession.sendControl({ type: 'quality', preset: 'balanced' }));
await new Promise((r) => setTimeout(r, 2500));
out.efficientOff = { recv: await readCodec(), send: await sendEnc() };
// 跟随鼠标切换屏幕：开启后鼠标移入另一块屏时自动切过去；关闭后不再跟随
await controlled.evaluate(() => (window.cursorAt = 'screen:1'));
await controller.evaluate(() => window.controllerSession.sendControl({ type: 'follow', on: true }));
await new Promise((r) => setTimeout(r, 1400));
await controlled.evaluate(() => (window.cursorAt = 'screen:2'));
await new Promise((r) => setTimeout(r, 1800));
out.followed = await controlled.evaluate(() => window.controlledState.captured);
await controller.evaluate(() => window.controllerSession.sendControl({ type: 'follow', on: false }));
await controlled.evaluate(() => (window.cursorAt = 'screen:1'));
await new Promise((r) => setTimeout(r, 1800));
out.unfollowed = await controlled.evaluate(() => window.controlledState.captured);
// 带宽上限：被控端码率上限取较小值，取消后恢复
await controller.evaluate(() => window.controllerSession.sendControl({ type: 'bwcap', kbps: 1000 }));
await new Promise((r) => setTimeout(r, 800));
out.bwcap = (await sendEnc()).maxBitrate;
await controller.evaluate(() => window.controllerSession.sendControl({ type: 'bwcap', kbps: 0 }));
await new Promise((r) => setTimeout(r, 800));
out.bwcapOff = (await sendEnc()).maxBitrate;
// 自动改走 TCP 中继：双方都能在会话中更换中继配置（不影响当前线路）
out.relayTcp = await controller.evaluate(async () => {
    const pc = window.controllerSession.pc;
    window.controllerSession.sendControl({ type: 'relay-tcp' });
    pc.setConfiguration({ ...pc.getConfiguration(), iceServers: [{ urls: 'turn:127.0.0.1:3478?transport=tcp', username: 'u', credential: 'c' }] });
    await new Promise((r) => setTimeout(r, 800));
    return { pc: pc.connectionState, servers: pc.getConfiguration().iceServers.length };
});
out.relayTcpControlled = await controlled.evaluate(() => window.controlledSession.pc.connectionState);
// 剪贴板图片：经文件通道传输，不进入文件列表
out.clipImage = await controller.evaluate(async () => {
    const { blobSource } = await import('/shared/src/files.js');
    const bytes = new Uint8Array(300000).map((_, i) => (i * 7) % 256);
    window.controllerHub.send({ ...blobSource(new File([bytes], 'x.png')), name: 'clipboard.png', purpose: 'clipboard' });
    await new Promise((r) => setTimeout(r, 1500));
    return { listed: window.controllerTransfers.some((t) => t.name === 'clipboard.png') };
});
out.clipImageAtControlled = await controlled.evaluate(() => ({ images: (window.controlledState.clipboardImages || []).map((f) => f.size), asFile: window.controlledState.received.some((f) => f.name === 'clipboard.png') }));
// 投屏：控制端把自己的画面推给被控端
await controller.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 360;
    const ctx = c.getContext('2d'); let n = 0;
    setInterval(() => { ctx.fillStyle = 'hsl(' + (n++ % 360) + ',80%,50%)'; ctx.fillRect(0, 0, 640, 360); }, 33);
    await window.controllerSession.setCast(c.captureStream(30).getVideoTracks()[0]);
});
await new Promise((r) => setTimeout(r, 2500));
out.cast = await controlled.evaluate(async () => {
    let bytes = 0;
    (await window.controlledSession.pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'video') bytes += s.bytesReceived; });
    return { state: window.controlledState.cast, bytes };
});
await controller.evaluate(() => window.controllerSession.setCast(null));
await new Promise((r) => setTimeout(r, 500));
out.castStopped = await controlled.evaluate(() => window.controlledState.cast);
// 远程声音：开启后控制端应收到音频数据
await controller.evaluate(() => window.controllerSession.sendControl({ type: 'audio', on: true }));
await new Promise((r) => setTimeout(r, 2500));
out.audio = await controller.evaluate(async () => {
    let bytes = 0;
    (await window.controllerSession.pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'audio') bytes = s.bytesReceived; });
    return { on: window.controllerAudio, bytes, videoTracks: document.getElementById('remote').srcObject.getVideoTracks().length };
});

// 语音通话：控制端发起（VIP），被控端开麦后双向都有音频数据
const tone = () => { const ctx = new AudioContext(); const osc = ctx.createOscillator(); const dest = ctx.createMediaStreamDestination(); osc.connect(dest); osc.start(); return dest.stream.getAudioTracks()[0]; };
await controller.evaluate(async (toneSrc) => { const tone = eval(toneSrc); window.controllerSession.sendControl({ type: 'tier', tier: 'vip' }); await new Promise((r) => setTimeout(r, 200)); await window.controllerSession.setVoice(tone()); }, '(' + tone.toString() + ')');
await new Promise((r) => setTimeout(r, 800));
out.voiceAtControlled = await controlled.evaluate(async (toneSrc) => { const tone = eval(toneSrc); const on = window.controlledState.voice; await window.controlledSession.setMic(tone()); window.controlledSession.sendControl({ type: 'voice', on: true, peerMic: true }); return on; }, '(' + tone.toString() + ')');
await new Promise((r) => setTimeout(r, 2500));
out.voiceBytes = await controller.evaluate(async () => {
    let sent = 0; let received = 0;
    (await window.controllerSession.pc.getStats()).forEach((s) => {
        if (s.type === 'outbound-rtp' && s.kind === 'audio') sent += s.bytesSent;
        if (s.type === 'inbound-rtp' && s.kind === 'audio' && s.trackIdentifier === window.controllerVoiceTrack?.id) received = s.bytesReceived;
    });
    return { sent, received, peerMic: window.controllerVoice?.peerMic === true };
});

// 端口映射：控制端开通道 → 被控端的目标服务回传数据
out.tunnel = await controller.evaluate(async () => {
    const { pipeTunnel } = await import('/shared/src/tunnel.js');
    const received = [];
    const hooks = {};
    const fake = { watch: (id, h) => Object.assign(hooks, h), write: (id, d) => (received.push(...d), 0), pause() {}, resume() {}, close() {} };
    const channel = window.controllerSession.openTunnel({ host: '127.0.0.1', port: 3389 });
    pipeTunnel(channel, fake, 1);
    await new Promise((r) => (channel.readyState === 'open' ? r() : channel.addEventListener('open', r)));
    hooks.onData(new TextEncoder().encode('hello tunnel'));
    await new Promise((r) => setTimeout(r, 600));
    return new TextDecoder().decode(new Uint8Array(received));
});
out.tunnelMeta = await controlled.evaluate(() => window.controlledState.tunnelMeta);

// 远程摄像头：被控端用另一路画面临时替换屏幕，关闭后恢复屏幕
out.camera = await controlled.evaluate(async () => {
    const s = window.controlledSession;
    const c = document.createElement('canvas'); c.width = 320; c.height = 240;
    const g = c.getContext('2d'); let n = 0; setInterval(() => { g.fillStyle = n++ % 2 ? '#f00' : '#00f'; g.fillRect(0, 0, 320, 240); }, 50);
    const sender = s.pc.getSenders().find((x) => x.track && x.track.kind === 'video');
    const screenId = sender.track.id;
    await s.setCamera(c.captureStream(15).getVideoTracks()[0]);
    const during = { camera: s.camera, replaced: sender.track.id !== screenId };
    await s.setCamera(null);
    return { ...during, restored: sender.track.id === screenId && !s.camera };
});

// 线路恢复（ICE 重启）：远程中重新协商线路，画面继续
const bytesBefore = await controller.evaluate(async () => { let b = 0; (await window.controllerSession.pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'video') b += s.bytesReceived; }); return b; });
out.restartStarted = await controller.evaluate(() => window.controllerSession.restartIce());
await new Promise((r) => setTimeout(r, 4000));
out.afterRestart = await controller.evaluate(async (before) => { let b = 0; (await window.controllerSession.pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'video') b += s.bytesReceived; }); return { pc: window.controllerSession.pc.connectionState, flowing: b > before, failed: (window.controllerStatuses || []).filter((s) => s === 'failed').length }; }, bytesBefore);
out.iceRestarts = await controlled.evaluate(() => window.controlledState.iceRestarts || 0);

// 被控端信令掉线（服务端会通知控制端“对方离线”）：已建立的远程必须继续
await controlled.evaluate(() => window.controlledLink.close());
await new Promise((r) => setTimeout(r, 2500));
out.afterSignalDrop = await controller.evaluate(() => ({ pc: window.controllerSession.pc.connectionState, failed: (window.controllerStatuses || []).filter((s) => s === 'failed' || s === 'ended').length }));

// 7. 仅查看模式：控制端发文件应被拒绝
const viewControlled = await page();
const viewController = await page();
const view = await viewControlled.evaluate(() => window.uremoteTest.startControlled({ consent: 'view' }));
out.viewConnect = await viewController.evaluate(([c, p]) => window.uremoteTest.connect(c, p).then((r) => ({ ok: r.ok, mode: r.mode })), [view.code, view.tempPassword]);
out.viewUpload = await viewController.evaluate(() => window.uremoteTest.sendFileToControlled('x.bin', 1000));
out.viewReceived = await viewControlled.evaluate(() => window.controlledState.received);
// 8. 被控端采集失败：必须结束连接，不能进入可操作状态
const capControlled = await page();
const capController = await page();
const cap = await capControlled.evaluate(() => window.uremoteTest.startControlled({ captureFails: true }));
out.captureFail = await capController.evaluate(([c, p]) => window.uremoteTest.connect(c, p).then((r) => ({ ok: r.ok, message: r.message })), [cap.code, cap.tempPassword]);
await capController.evaluate(() => window.controllerSession && window.controllerSession.sendInput([['kd', 'KeyA']]));
await new Promise((r) => setTimeout(r, 800));
out.captureFailState = await capControlled.evaluate(() => ({ started: window.controlledState.started.length, input: window.controlledState.input.length, ended: window.controlledState.ended }));
// 10. 会员档位：双方免费时远程声音、超级屏被被控端拒绝；控制端声明 VIP 后放行
const freeControlled = await page();
const freeController = await page();
const freeDev = await freeControlled.evaluate(() => window.uremoteTest.startControlled({ tier: 'free' }));
await freeController.evaluate(([c, p]) => window.uremoteTest.connect(c, p).then(() => null), [freeDev.code, freeDev.tempPassword]);
await freeController.evaluate(() => { window.controllerAudio = undefined; window.controllerSession.sendControl({ type: 'tier', tier: 'free' }); window.controllerSession.sendControl({ type: 'audio', on: true }); });
await new Promise((r) => setTimeout(r, 800));
out.tierFreeAudio = await freeController.evaluate(() => window.controllerAudio);
await freeController.evaluate(() => { window.controllerSession.sendControl({ type: 'tier', tier: 'vip' }); window.controllerSession.sendControl({ type: 'audio', on: true }); });
await new Promise((r) => setTimeout(r, 1200));
out.tierVipAudio = await freeController.evaluate(() => window.controllerAudio);
// 9. 冒充被控端：未通过密码验证就声称就绪，控制端必须忽略
const rogueControlled = await page();
const rogueController = await page();
const rogue = await rogueControlled.evaluate(() => window.uremoteTest.startControlled({ rogue: true }));
await rogueController.evaluate(([c]) => { window.uremoteTest.connect(c, 'any-password'); }, [rogue.code]);
await new Promise((r) => setTimeout(r, 4000));
out.rogue = await rogueController.evaluate(() => ({ statuses: window.controllerStatuses || [], clipboard: window.controllerClipboard || [] }));
out.errors = errors;
// 二次验证：先输错一次（提示剩余次数），再输对 → 连上；连续输错 3 次 → 结束
{
    const { totpCode } = await import(pathToFileURL(join(root, 'shared', 'src', 'totp.js')).href);
    const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    const c2 = await page();
    const k2 = await page();
    const cred = await c2.evaluate((s) => window.uremoteTest.startControlled({ totp: s }), SECRET);
    const good = await totpCode(SECRET);
    out.totpOk = await k2.evaluate(([c, p, codes]) => { window.totpCodes = codes; return window.uremoteTest.connect(c, p).then((r) => ({ ok: r.ok, statuses: r.statuses || window.controllerStatuses, texts: window.controllerStatusText })); }, [cred.code, cred.tempPassword, ['000000', good]]);
    const k3 = await page();
    out.totpBad = await k3.evaluate(([c, p]) => { window.totpCodes = ['111111', '222222', '333333']; return window.uremoteTest.connect(c, p).then((r) => ({ ok: r.ok, message: r.message })); }, [cred.code, cred.tempPassword]);
}
console.log(JSON.stringify(out, null, 1));

assert.equal(out.mappedCandidate, true, 'port-mapped candidate accepted by controller');
assert.ok(out.totpOk.ok && out.totpOk.texts.some((t) => /还可以再试 2 次/.test(t)), 'totp: wrong then right connects: ' + JSON.stringify(out.totpOk));
assert.equal(out.totpBad.ok, false, 'totp: three wrong codes end the session');
assert.equal(wrong.ok, false);
assert.equal(wrong.message, '密码错误');
assert.equal(good.ok, true, good.message);
assert.equal(good.mode, 'full');
assert.ok(good.videoWidth > 0, 'video frames arrived');
assert.ok(good.statuses.includes('verifying') && good.statuses.includes('connected'));
const kinds = out.receivedInput.map((e) => e[0]);
assert.ok(kinds.includes('d') && kinds.includes('u') && kinds.includes('kd') && kinds.includes('w'), 'input delivered');
assert.ok(!out.receivedInput.some((e) => e[1] === 'NotAKey'), 'unknown key filtered');
const downIndex = out.receivedInput.findIndex((e) => e[0] === 'd');
assert.deepEqual(out.receivedInput[downIndex - 1], ['m', 0.25, 0.5], 'click carries pointer position');
// 文件
assert.equal(out.upload.state, 'done', out.upload.error);
const up = out.controlledReceived.find((f) => f.name === '报告 2026.pdf');
assert.ok(up && up.sha === out.upload.sha && up.size === 5 * 1024 * 1024 + 123, 'upload content intact');
assert.equal(out.empty.state, 'done', out.empty.error);
assert.ok(out.controlledReceived.some((f) => f.name === 'empty.txt' && f.size === 0), 'empty file received');
assert.equal(out.traversal.state, 'done');
assert.ok(out.controlledReceived.some((f) => f.name === 'evil.txt'), 'path stripped from file name');
assert.ok(out.controlledReceived.some((f) => f.name === '说明.txt' && f.rel === '项目资料/2026/合同'), 'folder path delivered (.. removed)');
assert.equal(out.download.state, 'done', out.download.error);
const down = out.controllerReceived.find((f) => f.name === 'screenshot.png');
assert.ok(down && down.sha === out.download.sha, 'download content intact');
// 剪贴板
assert.deepEqual(out.clipboardAtControlled, ['控制端复制的文字 ✓']);
assert.deepEqual(out.clipboardAtController, ['被控端复制的文字']);
assert.deepEqual(out.chatAtControlled, ['你好，我来帮你看看']);
assert.deepEqual(out.chatAtController, ['谢谢']);
assert.equal(out.preset, 'quality');
assert.deepEqual(out.fpsCap, { maxFramerate: 15, active: true }, 'fps cap applied and video resumed after refresh');
assert.ok(out.qualityStats.codec && out.qualityStats.hasLoss && out.qualityStats.hasReceived, 'quality details available');
assert.deepEqual(out.efficient, { recv: 'AV1', send: { codec: 'video/AV1', maxBitrate: 5_600_000 } }, 'relay route switches to AV1 with lower cap: ' + JSON.stringify(out.efficient));
assert.deepEqual([out.relayTcp, out.relayTcpControlled], [{ pc: 'connected', servers: 1 }, 'connected'], 'relay config switch keeps session');
assert.ok(out.followed === 'screen:2' && out.unfollowed === 'screen:2', 'follow cursor across screens: ' + out.followed + ' / ' + out.unfollowed);
assert.ok(out.bwcap === 1_000_000 && out.bwcapOff === 8_000_000, 'bandwidth cap applied and released: ' + out.bwcap + ' / ' + out.bwcapOff);
assert.ok(out.efficientOff.recv !== 'AV1' && out.efficientOff.send.maxBitrate === 8_000_000, 'back to default codec: ' + JSON.stringify(out.efficientOff));
assert.equal(out.clipImage.listed, false, 'clipboard image hidden from transfer list');
assert.deepEqual(out.clipImageAtControlled, { images: [300000], asFile: false });
assert.equal(out.cast.state, 'live');
assert.ok(out.cast.bytes > 10000, 'cast video received');
assert.equal(out.castStopped, 'stopped');
assert.equal(out.audio.on, true);
assert.ok(out.audio.bytes > 1000, 'audio data received');
assert.equal(out.audio.videoTracks, 1, 'video track kept in merged stream');
assert.equal(out.sysinfo && out.sysinfo.hostname, 'TEST-PC');
assert.equal(out.voiceAtControlled, true, 'controlled notified of voice call');
assert.equal(out.tunnel, 'HELLO TUNNEL', 'tunnel data round trip');
assert.equal(out.restartStarted, true, 'ice restart started');
assert.deepEqual(out.afterRestart, { pc: 'connected', flowing: true, failed: 0 }, 'session survives ice restart');
assert.equal(out.iceRestarts, 1, 'controlled answered the restart offer');
assert.deepEqual(out.afterSignalDrop, { pc: 'connected', failed: 0 }, 'session survives controlled signaling drop');
assert.deepEqual(out.camera, { camera: true, replaced: true, restored: true }, 'camera replaces and restores screen track');
assert.deepEqual(JSON.parse(out.tunnelMeta), { host: '127.0.0.1', port: 3389 });
assert.ok(out.voiceBytes.sent > 1000 && out.voiceBytes.received > 1000 && out.voiceBytes.peerMic, 'two-way voice audio flows: ' + JSON.stringify(out.voiceBytes));
// 仅查看
assert.equal(out.viewConnect.mode, 'view');
assert.equal(out.viewUpload.state, 'failed');
assert.deepEqual(out.viewReceived, [], 'view-only controlled side must not receive files');
// 采集失败
assert.equal(out.captureFail.ok, false);
assert.equal(out.captureFailState.started, 0, 'session must not start when capture fails');
assert.equal(out.captureFailState.input, 0, 'no input accepted when capture fails');
assert.ok(out.captureFailState.ended.length > 0, 'controlled session ended');
assert.match(out.captureFail.message, /无法采集屏幕/);
assert.equal(out.tierFreeAudio, true, 'free tier: remote audio is free (zero-cost P2P)');
assert.equal(out.tierVipAudio, true, 'VIP keeps remote audio');
assert.ok(!out.rogue.statuses.includes('connected'), 'impersonated session-ready ignored');
assert.deepEqual(out.rogue.clipboard, [], 'no clipboard accepted before verification');
assert.deepEqual(errors, []);
console.log('rtc e2e: all passed');
await browser.close();
server.close();
process.exit(0);
