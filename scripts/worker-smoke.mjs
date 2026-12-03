// 信令服务本地集成测试：先在 worker 目录运行 `npx wrangler dev --port 8787 --local`，再运行本脚本。
// 覆盖：签名注册、伪造签名拒绝、设备码被占用拒绝、离线拒绝、连接牵线与消息转发、会话 ID 不可冒充、掉线通知、
// 在线状态查询、协助请求转发（发件人不可伪造、限频、对方离线）。
import assert from 'node:assert/strict';
import { generateIdentity, deriveDeviceCode, signText, registrationPayload, connectPayload } from '../shared/src/identity.js';
import { newGroupKey, groupIds } from '../shared/src/group.js';

const BASE = process.env.SIGNAL_URL || 'ws://127.0.0.1:8787';

function open(path) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${BASE}${path}`);
        const inbox = [];
        const waiters = [];
        ws.addEventListener('message', (event) => {
            const msg = JSON.parse(event.data);
            const i = waiters.findIndex((w) => w.match(msg));
            if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
            else inbox.push(msg);
        });
        ws.closed = new Promise((r) => ws.addEventListener('close', (e) => r(e.code)));
        ws.next = (type, timeout = 5000) => {
            const match = (m) => m.type === type;
            const i = inbox.findIndex(match);
            if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
            return new Promise((res, rej) => {
                const timer = setTimeout(() => rej(new Error(`timeout waiting ${type}`)), timeout);
                waiters.push({ match, resolve: (m) => (clearTimeout(timer), res(m)) });
            });
        };
        ws.json = (m) => ws.send(JSON.stringify(m));
        ws.addEventListener('open', () => resolve(ws));
        ws.addEventListener('error', reject);
    });
}

async function registerDevice(identity, codeSalt = 0, tamper = false, extra = {}) {
    const code = await deriveDeviceCode(identity.publicKey, codeSalt);
    const ws = await open(`/device/${code}`);
    const hello = await ws.next('hello');
    const payload = registrationPayload({ deviceCode: code, publicKey: identity.publicKey, codeSalt, challenge: tamper ? 'x' : hello.challenge });
    ws.json({ type: 'register', publicKey: identity.publicKey, codeSalt, signature: await signText(identity.privateJwk, payload), name: '测试设备', ...extra });
    return { ws, code, result: await ws.next('registered') };
}

const out = {};
const device = await generateIdentity();
// 伪造签名（签的是错误的挑战）
const forged = await registerDevice(device, 0, true);
out.forgedRejected = forged.result.ok === false && (await forged.ws.closed) === 4001;
// 离线时控制端被拒
const code = await deriveDeviceCode(device.publicKey);
const early = await open(`/connect/${code}`);
out.offline = (await early.next('reject')).reason;
// 正常注册
const dev = await registerDevice(device);
out.registered = dev.result.ok;
// 另一个公钥抢同一个设备码（伪造 codeSalt 使派生出同一码不可能，这里直接用同码不同钥）
const thief = await generateIdentity();
const thiefWs = await open(`/device/${code}`);
const hello = await thiefWs.next('hello');
thiefWs.json({ type: 'register', publicKey: thief.publicKey, codeSalt: 0, signature: await signText(thief.privateJwk, registrationPayload({ deviceCode: code, publicKey: thief.publicKey, codeSalt: 0, challenge: hello.challenge })) });
out.thiefRejected = (await thiefWs.next('registered')).ok === false;
// 控制端连接：双方拿到中继配置，被控端收到 incoming
const ctl = await open(`/connect/${code}`);
const ctlIce = await ctl.next('ice-servers');
const incoming = await dev.ws.next('incoming');
await dev.ws.next('ice-servers');
out.iceServers = Array.isArray(ctlIce.iceServers) && ctlIce.iceServers.length > 0;
// 控制端发 offer，试图冒充别的 sid：服务端以分配的 sid 为准
ctl.json({ type: 'offer', sid: 'forgedsid123', sdp: 'v=0' });
const offer = await dev.ws.next('offer');
out.sidEnforced = offer.sid === incoming.sid && offer.sdp === 'v=0';
// 被控端回 answer 与 ice
dev.ws.json({ type: 'answer', sid: incoming.sid, sdp: 'v=0 answer' });
dev.ws.json({ type: 'ice', sid: incoming.sid, candidate: { candidate: 'candidate:1 1 udp 1 192.168.1.2 5000 typ host' } });
out.answerRelayed = (await ctl.next('answer')).sdp === 'v=0 answer';
out.iceRelayed = !!(await ctl.next('ice')).candidate;
// 畸形消息
ctl.send('not json');
out.badMessage = (await ctl.next('error')).reason;
// 心跳自动应答
dev.ws.send('{"type":"ping"}');
out.pong = (await dev.ws.next('pong')).type === 'pong';
// 控制端断开 → 被控端收到 bye
ctl.close();
out.byeOnControllerLeave = (await dev.ws.next('bye')).sid === incoming.sid;
// 控制端身份：签名有效时被控端收到其设备码与名称；伪造签名、过期时间戳按匿名处理
const ctlId = await generateIdentity();
const ctlCode = await deriveDeviceCode(ctlId.publicKey);
async function signedPath(identity, { ts = Date.now(), tamper = false } = {}) {
    const sig = await signText(identity.privateJwk, connectPayload({ target: code, publicKey: identity.publicKey, codeSalt: 0, ts: tamper ? ts + 1 : ts }));
    return '/connect/' + code + '?' + new URLSearchParams({ pk: identity.publicKey, salt: '0', ts: String(ts), sig, name: '办公室电脑' });
}
async function incomingFor(path) {
    const ws = await open(path);
    await ws.next('ice-servers');
    const msg = await dev.ws.next('incoming');
    await dev.ws.next('ice-servers').catch(() => null);
    ws.close();
    await dev.ws.next('bye').catch(() => null);
    return msg;
}
const signedUrl = await signedPath(ctlId);
const signed = await incomingFor(signedUrl);
out.callerIdentified = signed.from === ctlCode && signed.name === '办公室电脑' && typeof signed.ip === 'string';
const replayed = await incomingFor(signedUrl); // 同一个签名地址再用一次：按匿名处理
out.callerReplayAnonymous = !('from' in replayed);
const forgedCaller = await incomingFor(await signedPath(ctlId, { tamper: true }));
out.callerForgedAnonymous = !('from' in forgedCaller);
const stale = await incomingFor(await signedPath(ctlId, { ts: Date.now() - 10 * 60 * 1000 }));
out.callerStaleAnonymous = !('from' in stale);
const anon = await incomingFor('/connect/' + code);
out.callerAnonymous = !('from' in anon);
// 在线状态查询
const HTTP = BASE.replace(/^ws/, 'http');
const presence = await (await fetch(`${HTTP}/presence?codes=${code},123456789,bad`)).json();
out.presence = presence.online[code] === true && presence.online['123456789'] === false && !('bad' in presence.online);
// 协助请求：另一台已注册设备发给本设备，发件人以服务端注册信息为准（伪造 from 无效）
const helper = await registerDevice(await generateIdentity());
helper.ws.json({ type: 'help', to: code, from: '999999999' });
const help = await dev.ws.next('help-request');
out.helpDelivered = help.from === helper.code && help.name === '测试设备';
helper.ws.json({ type: 'help', to: code });
out.helpRateLimited = (await helper.ws.next('error')).reason === 'help-rate-limited';
const asker = await registerDevice(await generateIdentity());
asker.ws.json({ type: 'help', to: '123456789' });
out.helpOffline = (await asker.ws.next('error')).reason === 'help-offline';
// 远程开机：请另一台设备代发，发件人以注册信息为准
helper.ws.json({ type: 'wake', to: asker.code, target: '123456789' });
const wakeReq = await asker.ws.next('wake-request');
out.wakeRelayed = wakeReq.from === helper.code && wakeReq.target === '123456789';
helper.ws.close();
asker.ws.close();
// 在线隐身：查询显示离线，但仍可正常连接
const hidden = await registerDevice(await generateIdentity(), 0, false, { stealth: true });
const hiddenPresence = await (await fetch(`${HTTP}/presence?codes=${hidden.code}`)).json();
const hiddenCtl = await open(`/connect/${hidden.code}`);
out.stealth = hiddenPresence.online[hidden.code] === false && Array.isArray((await hiddenCtl.next('ice-servers')).iceServers) && Boolean(await hidden.ws.next('incoming'));
hiddenCtl.close();
hidden.ws.close();
// 中继用量查询
dev.ws.json({ type: 'relay-status' });
const rs = await dev.ws.next('relay-status');
out.relayStatus = typeof rs.quota === 'number' && rs.quota > 0 && typeof rs.used === 'number';
// 我的设备分组：持有密钥才能加入；成员才能查看；查看结果带在线状态
{
    const a = await registerDevice(await generateIdentity());
    const b = await registerDevice(await generateIdentity());
    const c = await registerDevice(await generateIdentity());
    const key = newGroupKey();
    const { group, token } = await groupIds(key);
    a.ws.json({ type: 'group-join', group, token, name: '公司电脑', os: 'Windows' });
    const joinedA = await a.ws.next('group-joined');
    b.ws.json({ type: 'group-join', group, token, name: '家里电脑', os: 'Windows' });
    const joinedB = await b.ws.next('group-joined');
    const wrong = await groupIds(newGroupKey());
    c.ws.json({ type: 'group-join', group, token: wrong.token, name: '冒充', os: '' });
    const joinedC = await c.ws.next('group-joined');
    c.ws.json({ type: 'group-list', group });
    const listC = await c.ws.next('group-list');
    a.ws.json({ type: 'group-list', group });
    const listA = await a.ws.next('group-list');
    const names = (listA.members || []).map((m) => `${m.name}:${m.online}`).sort();
    out.groups = joinedA.ok === true && joinedB.ok === true && joinedC.ok === false && listC.ok === false && listA.ok === true && names.join(',') === '公司电脑:true,家里电脑:true';
    if (!out.groups) console.log('groups detail', JSON.stringify({ joinedA, joinedB, joinedC, listC, names }));
    // 组内上下线推送：B 加入时 A 收到上线；B 掉线时 A 收到离线；非成员 C 收不到
    const upA = await a.ws.next('group-presence');
    b.ws.close();
    const downA = await a.ws.next('group-presence');
    const leakC = await c.ws.next('group-presence', 800).catch(() => null);
    out.groupPresence = upA.code === b.code && upA.online === true && upA.name === '家里电脑' && downA.code === b.code && downA.online === false && leakC === null;
    if (!out.groupPresence) console.log('presence detail', JSON.stringify({ upA, downA, leakC }));
    for (const d of [a, c]) d.ws.close();
}
// 控制端发 bye：服务端关闭其连接，释放名额
const ctlBye = await open('/connect/' + code);
await ctlBye.next('ice-servers');
await dev.ws.next('incoming');
ctlBye.json({ type: 'offer', sdp: 'v=0' });
await dev.ws.next('offer');
ctlBye.json({ type: 'bye' });
out.byeClosesController = (await Promise.race([ctlBye.closed, new Promise((r) => setTimeout(() => r('open'), 3000))])) === 1000;
await dev.ws.next('bye').catch(() => null);
// 手机提醒：申请口令 → 手机凭口令绑定（只认官方推送服务地址、口令一次有效）→ 发提醒 → 手机凭订阅编号取文字
{
    dev.ws.json({ type: 'push-token' });
    const tok = await dev.ws.next('push-token');
    const endpoint = 'https://fcm.googleapis.com/fcm/send/smoke-' + Date.now();
    const post = (body) => fetch(`${HTTP}/push/bind`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) }).then((r) => r.json());
    const info = await (await fetch(`${HTTP}/push/info?code=${code}&token=${tok.token}`)).json(); // 绑定前看电脑名，不消耗口令
    const evil = await post({ code, token: tok.token, endpoint: 'https://evil.example.com/x' });
    const bound = await post({ code, token: tok.token, endpoint });
    const notify = await dev.ws.next('push-token'); // 绑定后服务端通知设备已绑定数量
    const reuse = await post({ code, token: tok.token, endpoint: endpoint + '2' });
    dev.ws.json({ type: 'push-event', text: '有人请求连接测试电脑' });
    await new Promise((r) => setTimeout(r, 500));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))).slice(0, 16);
    const id = Buffer.from(digest).toString('base64url');
    const last = await (await fetch(`${HTTP}/push/last?code=${code}&id=${id}&s=${bound.secret}`)).json();
    const noSecret = await (await fetch(`${HTTP}/push/last?code=${code}&id=${id}&s=wrong`)).json(); // 只有订阅编号（推送服务能算出）不够
    const stranger = await (await fetch(`${HTTP}/push/last?code=${code}&id=AAAAAAAAAAAAAAAAAAAAAA&s=x`)).json();
    await fetch(`${HTTP}/push/unbind`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ code, id, secret: bound.secret }) });
    const afterUnbind = await (await fetch(`${HTTP}/push/last?code=${code}&id=${id}&s=${bound.secret}`)).json();
    dev.ws.json({ type: 'push-clear' });
    const cleared = await dev.ws.next('push-clear');
    out.push = typeof tok.token === 'string' && tok.token.length >= 16 && evil.ok === false && bound.ok === true && notify.count === 1 && reuse.ok === false && last.ok === true && last.text === '有人请求连接测试电脑' && noSecret.ok === false && stranger.ok === false && afterUnbind.ok === false && info.ok === true && info.name === '测试设备' && cleared.count === 0;
    if (!out.push) console.log('push detail', JSON.stringify({ tok: Boolean(tok.token), info, evil, bound, notify, reuse, last, noSecret, stranger, afterUnbind, cleared }));
}
// 被控端掉线 → 等待中的控制端收到离线
const ctl2 = await open(`/connect/${code}`);
await ctl2.next('ice-servers');
dev.ws.close();
out.offlineOnDeviceLeave = (await ctl2.next('reject')).reason === 'offline';
console.log(JSON.stringify(out, null, 1));
assert.deepEqual(out, {
    forgedRejected: true, offline: 'offline', registered: true, thiefRejected: true, iceServers: true,
    sidEnforced: true, answerRelayed: true, iceRelayed: true, badMessage: 'bad-message', pong: true,
    byeOnControllerLeave: true, callerIdentified: true, callerForgedAnonymous: true, callerReplayAnonymous: true, callerStaleAnonymous: true, callerAnonymous: true, presence: true, helpDelivered: true, helpRateLimited: true, helpOffline: true, wakeRelayed: true, stealth: true, relayStatus: true, groups: true, groupPresence: true, byeClosesController: true, push: true, offlineOnDeviceLeave: true
});
console.log('worker smoke: all passed');
process.exit(0);
