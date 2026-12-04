// uRemote 信令服务：只负责“牵线”（转发 WebRTC 连接信息）和发放短时效中继凭证，不经手画面与数据。
//
// 路由：
//   GET /health                    健康检查
//   WS  /device/<设备码>           被控端常驻长连接（签名注册）
//   WS  /connect/<设备码>          控制端发起连接（插件或网页）
//   GET /presence?codes=a,b,c      查询设备是否在线（“我的设备”列表用，最多 20 个）
//   /admin/*                       管理接口（需 ADMIN_TOKEN）：中继白名单、设备中继用量
//
// 中继按设备记账：每发一张 TURN 凭证，把凭证用户名记到被控设备名下；按月汇总 Cloudflare 统计中这些用户名的流量，
// 超过该设备的月额度后不再发放中继（只能直连），并吊销本月已发的凭证。白名单中的设备不受额度限制。
//
// 每个设备码对应一个 Durable Object（DeviceRoom），被控端与控制端的 WebSocket 都在其中，消息在房间内转发。
// 使用 WebSocket 休眠 API：空闲长连接不计 Durable Object 运行时长，心跳由运行时自动应答，不唤醒对象。
import { DurableObject } from 'cloudflare:workers';
import { PROTOCOL_VERSION, parseMessage, encodeMessage, SIGNAL_TYPES } from '@uremote/shared/protocol';
import { isDeviceCode, deriveDeviceCode, verifyText, registrationPayload, connectPayload } from '@uremote/shared/identity';
import { LIMITS } from '@uremote/shared/entitlement';
import { validPushEndpoint, pushId, vapidPublicKey, sendEmptyPush } from './push.js';

const MAX_PER_IP = 3; // 同一 IP 同时连同一台设备的上限（演示期间不限）
const MAX_CONTROLLERS = 8; // 同一设备同时进行中的连接请求上限
const CONNECT_PER_MINUTE = 20; // 同一来源 IP 每分钟向同一设备发起连接的上限
const REGISTER_TIMEOUT_MS = 15000;
const CONTROLLER_IDLE_MS = 20000; // 控制端连上后 20 秒内必须发起协商
// 中继凭证有效期：Cloudflare 在凭证过期后会断开中继分配，会话中途无法续期，所以要覆盖一次远程的最长时长
const TURN_TTL_SECONDS = 12 * 60 * 60; // 会话可依赖的中继有效期（控制端信令最多保留这么久）
const CRED_TTL_SECONDS = 14 * 60 * 60; // 实际申请的凭证有效期：备用凭证最多放 2 小时，发出后仍有 12 小时
const ANSWER_TIMEOUT_MS = 60000;
const SPARE_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 备用中继凭证最多放 2 小时（保证发出后仍有约 10 小时有效期） // 控制端发出 offer 后，被控端 60 秒内没应答就释放名额
// Cloudflare Realtime 每月免费 1000 GB（与 SFU 共用）：留 40 GB 余量，超过 960 GB 停止发放中继凭证
const RELAY_MONTHLY_CAP_BYTES = 960 * 1e9;
const USAGE_REFRESH_MS = 60 * 60 * 1000;
const PRESENCE_MAX_CODES = 20;
const PRESENCE_CACHE_MS = 15000; // 同一设备的在线状态在本实例内缓存 15 秒，减少对设备房间的请求
const HELP_INTERVAL_MS = 10000; // 同一设备发出协助请求的最小间隔
// 每台设备每月中继额度（字节；2026-12-02 老板二次调整：免费 0.4GB / VIP 1.5GB / SVIP 4GB）
// 与会员页显示共用一处定义（shared/src/entitlement.js 的 relayBytes）
const RELAY_QUOTA = Object.fromEntries(Object.entries(LIMITS).map(([tier, l]) => [tier, l.relayBytes]));
const RELAY_CHECK_MS = 15 * 60 * 1000; // 有控制端连着、且有中继凭证时每 15 分钟核对一次用量
const RELAY_CHECK_IDLE_MS = 60 * 60 * 1000; // 没有控制端连着（凭证仍在有效期内）时每小时核对一次：照样能发现超额，查询少四分之三
const RELAY_USAGE_TTL_MS = 10 * 60 * 1000; // 设备用量查询结果缓存 10 分钟
const MAX_USERNAMES = 900; // 每台设备每月记录的凭证数上限（账本整份存一个值，单值上限 128 KiB，每条约 130 字节）
const CONFIG_ROOM = '__config__'; // 存放白名单的特殊房间
let whitelistCache = { at: 0, codes: new Set() };
let whitelistRefreshing = null;
const presenceCache = new Map(); // code → { at, online }
// 按来源 IP 的简单限流（单个运行实例内；配合 Durable Object 内的按设备限流）
const IP_LIMITS = { presence: 60, device: 20, connect: 60, push: 30, admin: 10 }; // 每分钟
const PUSH_MAX_SUBS = 5; // 每台电脑最多绑定的手机
const PUSH_TOKEN_MS = 10 * 60 * 1000; // 绑定口令有效期
/** 限流用的来源标识：IPv4 原样；IPv6 取前 64 位（运营商通常给用户整段 /64，按完整地址计可随意换地址绕过） */
function rateKey(ip) {
    const s = String(ip || '').slice(0, 45);
    if (!s.includes(':')) return s || 'unknown';
    const [head, tail = ''] = s.toLowerCase().split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const full = s.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
    return full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}
const ipHits = new Map(); // "类型|ip" → 时间戳数组
function overLimit(kind, ip) {
    const key = `${kind}|${rateKey(ip)}`;
    const now = Date.now();
    const recent = (ipHits.get(key) || []).filter((t) => now - t < 60000);
    recent.push(now);
    ipHits.set(key, recent);
    if (ipHits.size > 5000) ipHits.delete(ipHits.keys().next().value);
    return recent.length > IP_LIMITS[kind];
}
const CORS = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };

async function presenceOf(env, code) {
    const cached = presenceCache.get(code);
    if (cached && Date.now() - cached.at < PRESENCE_CACHE_MS) return cached.online;
    let online = false;
    try {
        online = Boolean(await env.DEVICE.get(env.DEVICE.idFromName(code)).isOnline());
    } catch {
        online = false;
    }
    presenceCache.set(code, { at: Date.now(), online });
    if (presenceCache.size > 5000) presenceCache.clear();
    return online;
}
let usageCache = { at: 0, bytes: null };
let usageRefreshing = null;

/**
 * 本月（UTC 自然月）整个账户的中继出口流量（字节），来自 Cloudflare GraphQL 统计。
 * 未配置统计令牌时返回 null（不限制；未绑定付款方式时 Cloudflare 本身不会产生费用）。
 * 查询失败时沿用上一次的结果。
 */
async function relayUsageThisMonth(env, waitUntil = null) {
    if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID) return null;
    if (Date.now() - usageCache.at < USAGE_REFRESH_MS) return usageCache.bytes;
    // 连接路径上不等外部查询：有旧值就先用，后台刷新（只有实例刚启动、还没有值时才等）
    if (waitUntil && usageCache.at) {
        if (!usageRefreshing) waitUntil((usageRefreshing = relayUsageThisMonth(env).catch(() => null).finally(() => (usageRefreshing = null)))); // 同时只刷新一次
        return usageCache.bytes;
    }
    const now = new Date();
    const from = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
    const to = now.toISOString().slice(0, 10);
    const query = `query ($account: String!, $from: Date!, $to: Date!) {
        viewer { accounts(filter: { accountTag: $account }) {
            callsTurnUsageAdaptiveGroups(limit: 1, filter: { date_geq: $from, date_leq: $to }) { sum { egressBytes } }
        } }
    }`;
    try {
        const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
            signal: AbortSignal.timeout(2000),
            method: 'POST',
            headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ query, variables: { account: env.CF_ACCOUNT_ID, from, to } })
        });
        const data = await res.json();
        const groups = data?.data?.viewer?.accounts?.[0]?.callsTurnUsageAdaptiveGroups;
        if (!res.ok || !Array.isArray(groups)) throw new Error('bad analytics response');
        const bytes = groups.reduce((sum, group) => sum + (Number(group?.sum?.egressBytes) || 0), 0);
        usageCache = { at: Date.now(), bytes };
    } catch {
        // 统计接口暂时不可用：沿用上次结果，10 分钟后重试
        usageCache = { at: Date.now() - USAGE_REFRESH_MS + 10 * 60 * 1000, bytes: usageCache.bytes };
    }
    return usageCache.bytes;
}
// 公共 STUN（2026-12-02 国内实测可达）。必须同时有国内与国外的：
// 公司等多线网络访问国内、国外走不同公网出口，只有国外 STUN 时拿到的是国际出口地址，
// 国内对端往这个地址打洞必然失败、被迫走中继；有国内 STUN 才能拿到国内出口地址。
const STUN_SERVERS = [{ urls: ['stun:stun.chat.bilibili.com:3478', 'stun:stun.cloudflare.com:3478'] }];

const CONNECT_SIG_WINDOW_MS = 2 * 60 * 1000;
const GROUP_MAX = 50; // 每个分组最多设备数
// 每个 IP 每小时最多领取的中继凭证次数（同一实例内统计，尽力而为）
const TURN_PER_IP_HOUR = 40;
const NEW_DEVICE_MS = 24 * 3600000; // 新设备观察期
const turnIssued = new Map(); // ip → { count, reset }
function turnQuota(ip) {
    const key = rateKey(ip);
    const now = Date.now();
    const rec = turnIssued.get(key);
    if (!rec || rec.reset < now) {
        turnIssued.set(key, { count: 1, reset: now + 3600000 });
        if (turnIssued.size > 5000) turnIssued.delete(turnIssued.keys().next().value);
        return true;
    }
    rec.count += 1;
    return rec.count <= TURN_PER_IP_HOUR;
}
const GROUP_STALE_MS = 120 * 86400000; // 120 天没登记的设备自动移出
async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 控制端信息：签名有效时给出其设备码与名称；另附来源 IP 与 Cloudflare 判断的大致位置。
 * 签名只证明“控制端持有该设备的私钥”，不代替密码验证。
 */
async function callerInfo(request, url, target, env = null, claimSig = null) {
    const info = { ip: (request.headers.get('CF-Connecting-IP') || '').slice(0, 45), loc: '' };
    const cf = request.cf || {};
    info.loc = [cf.city, cf.region, cf.country].filter(Boolean).join(', ').slice(0, 80);
    const pk = url.searchParams.get('pk') || '';
    const sig = url.searchParams.get('sig') || '';
    const ts = Number(url.searchParams.get('ts'));
    const salt = Number(url.searchParams.get('salt') || 0);
    if (!pk || pk.length > 200 || !sig || sig.length > 200 || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > CONNECT_SIG_WINDOW_MS || !Number.isInteger(salt) || salt < 0 || salt > 32) return info;
    try {
        if (!(await verifyText(pk, connectPayload({ target, publicKey: pk, codeSalt: salt, ts }), sig))) return info;
        // 同一个签名只认一次：截获的连接地址在有效期内重放，也冒充不了对方的设备身份（信任、我的设备）
        if (claimSig && !(await claimSig(sig, ts))) return info;
        const from = await deriveDeviceCode(pk, salt);
        if (from === target) return info; // 自己连自己没有意义
        // 设备码只有约 30 位：有人可能暴力算出一个与别人设备码相同的密钥。该设备码已在本服务登记过公钥时必须一致，否则按匿名处理
        if (env) {
            const bound = await env.DEVICE.get(env.DEVICE.idFromName(from)).boundKey().catch(() => null);
            if (bound && bound !== pk) return info;
        }
        info.from = from;
        info.fromName = String(url.searchParams.get('name') || '').replace(/[\u0000-\u001f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 40);
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pk)));
        info.fp = [...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
        /* 签名无效：按匿名处理 */
    }
    return info;
}

function monthKey(date = new Date()) {
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthRange(date = new Date()) {
    const from = `${monthKey(date)}-01`;
    return { from, to: date.toISOString().slice(0, 10) };
}

/** 一组凭证用户名本月的中继流量（字节）；查询失败返回 null */
async function usageOfUsernames(env, usernames) {
    if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID || !usernames.length) return usernames.length ? null : 0;
    const { from, to } = monthRange();
    let total = 0;
    for (let i = 0; i < usernames.length; i += 100) {
        const query = `query ($account: String!, $from: Date!, $to: Date!, $names: [String!]) {
            viewer { accounts(filter: { accountTag: $account }) {
                callsTurnUsageAdaptiveGroups(limit: 1, filter: { date_geq: $from, date_leq: $to, username_in: $names }) { sum { egressBytes } }
            } }
        }`;
        try {
            const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
                signal: AbortSignal.timeout(2000),
                method: 'POST',
                headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ query, variables: { account: env.CF_ACCOUNT_ID, from, to, names: usernames.slice(i, i + 100) } })
            });
            const data = await res.json();
            const groups = data?.data?.viewer?.accounts?.[0]?.callsTurnUsageAdaptiveGroups;
            if (!res.ok || !Array.isArray(groups)) return null;
            total += groups.reduce((sum, g) => sum + (Number(g?.sum?.egressBytes) || 0), 0);
        } catch {
            return null;
        }
    }
    return total;
}

/** 中继白名单（存放在特殊房间里，本实例缓存 60 秒） */
async function whitelist(env, waitUntil = null) {
    if (Date.now() - whitelistCache.at < 60000) return whitelistCache.codes;
    if (waitUntil && whitelistCache.at) {
        if (!whitelistRefreshing) waitUntil((whitelistRefreshing = whitelist(env).catch(() => null).finally(() => (whitelistRefreshing = null)))); // 同上：先用旧名单，后台刷新
        return whitelistCache.codes;
    }
    try {
        const codes = await env.DEVICE.get(env.DEVICE.idFromName(CONFIG_ROOM)).getWhitelist();
        whitelistCache = { at: Date.now(), codes: new Set(codes) };
    } catch {
        /* 读取失败沿用缓存 */
    }
    return whitelistCache.codes;
}

/** 上架期统一档位（开通收费并接入服务端支付校验前，服务端无法独立核实会员档位） */
function relayTier(env) {
    return ['free', 'vip', 'svip'].includes(env.RELAY_TIER) ? env.RELAY_TIER : 'svip';
}

function equalText(a, b) {
    const x = new TextEncoder().encode(String(a));
    const y = new TextEncoder().encode(String(b));
    let diff = x.length ^ y.length;
    for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
    return diff === 0;
}

/** 管理接口：Authorization: Bearer <ADMIN_TOKEN> */
async function handleAdmin(request, env, url) {
    const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    if (!env.ADMIN_TOKEN || !token || !equalText(token, env.ADMIN_TOKEN)) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const config = env.DEVICE.get(env.DEVICE.idFromName(CONFIG_ROOM));
    if (url.pathname === '/admin/whitelist') {
        if (request.method === 'POST') {
            const body = await request.json().catch(() => ({}));
            if (!isDeviceCode(body.code) || !['add', 'remove'].includes(body.action)) return Response.json({ error: 'bad request' }, { status: 400 });
            const codes = await config.updateWhitelist(body.action, body.code, String(body.note || '').slice(0, 60));
            whitelistCache = { at: 0, codes: new Set() };
            return Response.json({ ok: true, codes });
        }
        return Response.json({ codes: await config.getWhitelist(true) });
    }
    if (url.pathname === '/admin/relay') {
        const code = url.searchParams.get('code');
        if (url.searchParams.get('fresh')) usageCache = { at: 0, bytes: usageCache.bytes }; // 立即重新统计
        if (!isDeviceCode(code)) return Response.json({ total: await relayUsageThisMonth(env), cap: RELAY_MONTHLY_CAP_BYTES, tier: relayTier(env), quota: RELAY_QUOTA });
        return Response.json(await env.DEVICE.get(env.DEVICE.idFromName(code)).relayStatus(true, code));
    }
    return Response.json({ error: 'not found' }, { status: 404 });
}

function randomId(length = 16) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        // 健康检查允许跨域（网页端与插件的“网络诊断”用来测信令服务的连通与延迟），不含任何敏感信息
        if (url.pathname === '/health') return Response.json({ ok: true, protocol: PROTOCOL_VERSION }, { headers: CORS });
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (url.pathname.startsWith('/admin/')) return overLimit('admin', ip) ? new Response('请求过于频繁', { status: 429 }) : handleAdmin(request, env, url); // 限频：防止爆破管理令牌
        if (url.pathname === '/presence') {
            if (overLimit('presence', ip)) return Response.json({ online: {} }, { status: 429, headers: CORS });
            const codes = [...new Set(String(url.searchParams.get('codes') || '').split(','))].filter(isDeviceCode).slice(0, PRESENCE_MAX_CODES);
            const online = {};
            await Promise.all(codes.map(async (code) => (online[code] = await presenceOf(env, code))));
            return Response.json({ online }, { headers: CORS });
        }
        // 手机提醒：公钥 / 绑定 / 取最近一条提醒（手机收到无内容推送后来取文字）
        if (url.pathname.startsWith('/push/')) {
            if (overLimit('push', ip)) return Response.json({ ok: false, error: '请求过于频繁' }, { status: 429, headers: CORS });
            if (url.pathname === '/push/key') return Response.json({ key: await vapidPublicKey(env) }, { headers: CORS });
            if (url.pathname === '/push/info') {
                // 绑定页先显示是哪台电脑（防止被骗扫了别人的二维码）；不消耗口令
                const code = String(url.searchParams.get('code') || '');
                const token = String(url.searchParams.get('token') || '').slice(0, 64);
                if (!isDeviceCode(code) || !token) return Response.json({ ok: false }, { status: 400, headers: CORS });
                return Response.json(await env.DEVICE.get(env.DEVICE.idFromName(code)).pushInfo(token), { headers: CORS });
            }
            if ((url.pathname === '/push/bind' || url.pathname === '/push/unbind') && request.method === 'POST') {
                let body = null;
                try {
                    const text = await request.text();
                    body = text.length <= 2048 ? JSON.parse(text) : null; // 请求体最多 2KB
                } catch {
                    body = null;
                }
                if (url.pathname === '/push/unbind') {
                    const code = String(body?.code || '');
                    if (!isDeviceCode(code) || typeof body?.id !== 'string' || typeof body?.secret !== 'string') return Response.json({ ok: false }, { status: 400, headers: CORS });
                    return Response.json(await env.DEVICE.get(env.DEVICE.idFromName(code)).pushUnbind(body.id.slice(0, 64), body.secret.slice(0, 64)), { headers: CORS });
                }
                const code = String(body?.code || '');
                if (!isDeviceCode(code) || typeof body?.token !== 'string' || !validPushEndpoint(body?.endpoint)) return Response.json({ ok: false, error: '参数无效' }, { status: 400, headers: CORS });
                const room = env.DEVICE.get(env.DEVICE.idFromName(code));
                return Response.json(await room.bindPush(body.token.slice(0, 64), body.endpoint), { headers: CORS });
            }
            if (url.pathname === '/push/last') {
                const code = String(url.searchParams.get('code') || '');
                const id = String(url.searchParams.get('id') || '').slice(0, 64);
                const secret = String(url.searchParams.get('s') || '').slice(0, 64);
                if (!isDeviceCode(code) || !id || !secret) return Response.json({ ok: false }, { status: 400, headers: CORS });
                const room = env.DEVICE.get(env.DEVICE.idFromName(code));
                return Response.json(await room.pushLast(id, secret), { headers: CORS });
            }
            return new Response('Not Found', { status: 404, headers: CORS });
        }
        const match = /^\/(device|connect)\/(\d{9})$/.exec(url.pathname);
        if (!match || !isDeviceCode(match[2])) return new Response('Not Found', { status: 404 });
        if (request.headers.get('Upgrade') !== 'websocket') return new Response('需要 WebSocket', { status: 426 });
        if (overLimit(match[1], ip)) return new Response('请求过于频繁', { status: 429 });
        const room = env.DEVICE.get(env.DEVICE.idFromName(match[2]));
        return room.fetch(request);
    }
};

export class DeviceRoom extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.env = env;
        // 心跳由运行时自动应答，不唤醒对象（不消耗运行时长）
        this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
        this.connectLog = new Map(); // ip → 最近一分钟的连接时间戳
        this.turnByIp = new Map(); // ip → 最近一小时向本设备的连接发放中继凭证的时间戳（同一设备对象内计数，跨 Worker 实例也准确）
    }

    async fetch(request) {
        const url = new URL(request.url);
        const [, kind, code] = /^\/(device|connect)\/(\d{9})$/.exec(url.pathname);
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        if (kind === 'device') {
            const challenge = randomId();
            this.ctx.acceptWebSocket(server);
            server.serializeAttachment({ role: 'pending-device', code, challenge, at: Date.now() });
            server.send(encodeMessage({ type: 'hello', challenge, protocol: PROTOCOL_VERSION }));
            this.lastCode = code;
            await this.scheduleAlarm(Date.now() + REGISTER_TIMEOUT_MS);
        } else {
            const refusal = this.refuseController(request);
            this.ctx.acceptWebSocket(server);
            if (refusal) {
                server.send(encodeMessage({ type: 'reject', reason: refusal }));
                server.close(4000, refusal);
            } else {
                const sid = randomId(12);
                // 先同步登记（含 IP）：等身份校验（await）期间并发进来的连接也算进名额，不能绕过“每 IP 3 个”
                server.serializeAttachment({ role: 'controller', code, sid, at: Date.now(), ip: (request.headers.get('CF-Connecting-IP') || '').slice(0, 45) });
                server.serializeAttachment({ role: 'controller', code, sid, at: Date.now(), ...(await callerInfo(request, url, code, this.env, (sig, ts) => this.claimSig(sig, ts))) });
                await this.scheduleAlarm(Date.now() + CONTROLLER_IDLE_MS + 1000);
                await this.startSession(server, sid);
            }
        }
        return new Response(null, { status: 101, webSocket: client });
    }

    // ---------- 手机提醒 ----------
    /** RPC：手机凭一次性口令绑定（口令由这台电脑在线时申请，10 分钟有效，用一次作废） */
    async bindPush(token, endpoint) {
        const pending = await this.ctx.storage.get('pushToken');
        if (!pending || pending.token !== token || Date.now() > pending.until) return { ok: false, error: '绑定码已失效，请在电脑上重新打开二维码' };
        await this.ctx.storage.delete('pushToken');
        const id = await pushId(endpoint);
        const secret = randomId(24); // 取提醒文字的凭据（推送服务知道订阅地址、能算出编号，但拿不到它）
        const subs = ((await this.ctx.storage.get('pushSubs')) || []).filter((s) => s.id !== id);
        subs.push({ id, endpoint, secret, at: Date.now() });
        while (subs.length > PUSH_MAX_SUBS) subs.shift();
        await this.ctx.storage.put('pushSubs', subs);
        for (const ws of this.ctx.getWebSockets()) if (ws.deserializeAttachment()?.role === 'device') ws.send(encodeMessage({ type: 'push-token', bound: true, count: subs.length }));
        const device = this.ctx.getWebSockets().map((w) => w.deserializeAttachment()).find((m) => m?.role === 'device');
        return { ok: true, name: device?.name || '', id, secret };
    }
    /** RPC：绑定前查看电脑名（口令有效时）；不消耗口令 */
    async pushInfo(token) {
        const pending = await this.ctx.storage.get('pushToken');
        if (!pending || pending.token !== token || Date.now() > pending.until) return { ok: false, error: '绑定码已失效，请在电脑上重新打开二维码' };
        const device = this.ctx.getWebSockets().map((w) => w.deserializeAttachment()).find((m) => m?.role === 'device');
        return { ok: true, name: device?.name || '' };
    }
    /** RPC：手机端解绑这台电脑 */
    async pushUnbind(id, secret) {
        const subs = (await this.ctx.storage.get('pushSubs')) || [];
        const next = subs.filter((s) => !(s.id === id && s.secret === secret));
        if (next.length !== subs.length) await this.ctx.storage.put('pushSubs', next);
        return { ok: true };
    }
    /** RPC：已绑定的手机取最近一条提醒（编号 + 绑定时发的密钥） */
    async pushLast(id, secret) {
        const subs = (await this.ctx.storage.get('pushSubs')) || [];
        if (!subs.some((s) => s.id === id && s.secret && s.secret === secret)) return { ok: false };
        const last = (await this.ctx.storage.get('pushLast')) || null;
        const device = this.ctx.getWebSockets().map((w) => w.deserializeAttachment()).find((m) => m?.role === 'device');
        return { ok: true, text: last?.text || '', at: last?.at || 0, name: device?.name || '' };
    }
    async onPush(ws, meta, message) {
        if (message.type === 'push-token') {
            const token = randomId(24);
            await this.ctx.storage.put('pushToken', { token, until: Date.now() + PUSH_TOKEN_MS });
            const subs = (await this.ctx.storage.get('pushSubs')) || [];
            return ws.send(encodeMessage({ type: 'push-token', token, count: subs.length, ttl: PUSH_TOKEN_MS }));
        }
        if (message.type === 'push-clear') {
            await this.ctx.storage.delete(['pushSubs', 'pushLast']); // 解绑全部：最后一条提醒也删掉
            return ws.send(encodeMessage({ type: 'push-clear', count: 0 }));
        }
        if (message.type === 'push-event') {
            // 限频：同一台电脑 20 秒内最多一条（对方反复尝试连接时不轰炸手机）；时间存起来，对象被回收也不重置
            const subs = (await this.ctx.storage.get('pushSubs')) || [];
            if (!subs.length) return;
            const lastAt = (await this.ctx.storage.get('pushAt')) || 0;
            if (Date.now() - lastAt < 20000) return;
            await this.ctx.storage.put('pushAt', Date.now());
            await this.ctx.storage.put('pushLast', { text: String(message.text || '').slice(0, 120), at: Date.now() });
            const results = await Promise.all(subs.map((s) => sendEmptyPush(this.env, s.endpoint)));
            const alive = subs.filter((s, i) => results[i] !== 404 && results[i] !== 410); // 手机取消了订阅：删掉
            if (alive.length !== subs.length) await this.ctx.storage.put('pushSubs', alive);
        }
    }

    /** RPC（特殊房间）：白名单设备码列表；detail=true 时附带备注 */
    async getWhitelist(detail = false) {
        const list = (await this.ctx.storage.get('whitelist')) || [];
        return detail ? list : list.map((item) => item.code);
    }

    async updateWhitelist(action, code, note) {
        let list = (await this.ctx.storage.get('whitelist')) || [];
        list = list.filter((item) => item.code !== code);
        if (action === 'add') list.push({ code, note, at: Date.now() });
        await this.ctx.storage.put('whitelist', list.slice(0, 1000));
        return list.map((item) => item.code);
    }

    /** 本设备本月的中继记账：{ month, usernames: [{ name, at }], used, checkedAt, revoked } */
    async relayBook() {
        const month = monthKey();
        const book = await this.ctx.storage.get('relay');
        return book && book.month === month ? book : { month, code: book?.code || null, usernames: [], used: 0, checkedAt: 0, revoked: false };
    }

    /** 后台申请一份备用中继凭证（同一时刻只申请一次） */
    refillSpare() {
        const { TURN_KEY_ID, TURN_KEY_API_TOKEN } = this.env;
        if (this.spareFilling || !TURN_KEY_ID || !TURN_KEY_API_TOKEN) return;
        this.spareFilling = true;
        fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`, { signal: AbortSignal.timeout(5000), method: 'POST', headers: { Authorization: `Bearer ${TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl: CRED_TTL_SECONDS }) })
            .then(async (res) => {
                const d = res.ok ? await res.json() : null;
                if (Array.isArray(d?.iceServers) && d.iceServers.length) await this.ctx.storage.put('turnSpare', { iceServers: d.iceServers, at: Date.now() });
            })
            .catch(() => {})
            .finally(() => (this.spareFilling = false));
    }

    /** 本设备的中继额度档位：首次注册不满 24 小时的新设备降一档（批量注册新设备码刷中继流量时，每个新码只拿到小额度） */
    async quotaTier() {
        const tier = relayTier(this.env);
        const boundAt = await this.ctx.storage.get('boundAt');
        return boundAt && Date.now() - boundAt < NEW_DEVICE_MS && tier === 'svip' ? 'vip' : tier; // 降一档，不至于影响新用户正常使用
    }

    /** 快速额度判断：本月还没发过凭证就是 0；否则用缓存的用量，过期时后台刷新（不阻塞连接） */
    async relayStatusFast() {
        const book = await this.relayBook();
        const tier = await this.quotaTier();
        if (book.usernames.some((u) => !u.exempt) && Date.now() - book.checkedAt > RELAY_USAGE_TTL_MS && !this.usageRefreshing) {
            this.usageRefreshing = true;
            this.relayStatus().catch(() => {}).finally(() => (this.usageRefreshing = false));
        }
        return { used: book.usernames.some((u) => !u.exempt) ? book.used : 0, quota: RELAY_QUOTA[tier] };
    }

    /** RPC：本设备中继用量与额度；force 时立即查询最新用量 */
    async relayStatus(force = false, codeHint = null) {
        const book = await this.relayBook();
        const code = this.deviceCode(book) || codeHint;
        let queryOk = null;
        const listed = code ? (await whitelist(this.env)).has(code) : false;
        if (force || Date.now() - book.checkedAt > RELAY_USAGE_TTL_MS) {
            // 白名单发起的连接（exempt）不计入本设备额度
            const used = await usageOfUsernames(this.env, book.usernames.filter((u) => !u.exempt).map((u) => u.name));
            // 实际用量（含白名单免计的部分）：只用于显示，让用户知道确实走了多少中继
            const usedAll = book.usernames.some((u) => u.exempt) ? await usageOfUsernames(this.env, book.usernames.map((u) => u.name)) : used;
            queryOk = used !== null;
            // 外部查询期间可能有新凭证写入：重新读取再合并，避免覆盖丢账
            const fresh = await this.relayBook();
            if (used !== null) {
                fresh.used = used;
                fresh.usedAll = Math.max(used, usedAll ?? used);
                fresh.checkedAt = Date.now();
            } else fresh.checkedAt = Date.now() - RELAY_USAGE_TTL_MS + 5 * 60000; // 查询失败：5 分钟后再试，不让每次连接都去查
            await this.ctx.storage.put('relay', fresh);
            book.used = fresh.used;
            book.usedAll = fresh.usedAll;
        }
        const tier = await this.quotaTier();
        return { code, month: book.month, used: book.used, usedAll: book.usedAll ?? book.used, quota: RELAY_QUOTA[tier], tier, whitelisted: listed, credentials: book.usernames.length, revoked: book.revoked, queryOk };
    }

    deviceCode(book = null) {
        return this.deviceSocket()?.deserializeAttachment()?.code || this.lastCode || book?.code || null;
    }

    /** 连接签名防重放：有效期内用过的签名记在本设备房间里（最多 300 个，过期即清） */
    async claimSig(sig, ts) {
        const now = Date.now();
        const seen = ((await this.ctx.storage.get('sigSeen')) || []).filter((x) => now - x.ts <= CONNECT_SIG_WINDOW_MS + 60000);
        if (seen.some((x) => x.sig === sig)) return false;
        seen.push({ sig, ts });
        await this.ctx.storage.put('sigSeen', seen.slice(-300));
        return true;
    }

    /** 只安排最早的一次闹钟（多个超时共用一个闹钟） */
    async scheduleAlarm(at) {
        const current = await this.ctx.storage.getAlarm();
        if (!current || current > at) await this.ctx.storage.setAlarm(at);
    }

    /** RPC：该设备码登记的公钥（未登记过返回 null） */
    async boundKey() {
        return (await this.ctx.storage.get('publicKey')) || null;
    }

    /** RPC：设备是否在线（已完成签名注册的长连接） */
    /** 在线状态：开启“在线隐身”的设备对外显示为离线（连接不受影响） */
    isOnline() {
        const device = this.deviceSocket();
        return Boolean(device) && !device.deserializeAttachment()?.stealth;
    }

    /** RPC：请本设备代为唤醒同一局域网内的另一台设备（是否同账号、目标是否登记由本设备核对） */
    deliverWake(from, target) {
        const device = this.deviceSocket();
        if (!device || device.deserializeAttachment()?.stealth) return false; // 隐身：不能借此探测在线
        device.send(encodeMessage({ type: 'wake-request', from, target }));
        return true;
    }

    /** RPC：把另一台设备发来的协助请求转给本设备（是否同账号由客户端用同步数据核对） */
    deliverHelp(from, name) {
        const device = this.deviceSocket();
        if (!device || device.deserializeAttachment()?.stealth) return false; // 隐身：不能借此探测在线
        device.send(encodeMessage({ type: 'help-request', from, name: String(name || '').slice(0, 60) }));
        return true;
    }

    /** RPC：同分组的设备上线 / 掉线 */
    deliverPresence(code, name, online) {
        const device = this.deviceSocket();
        if (!device) return false;
        device.send(encodeMessage({ type: 'group-presence', code, name: String(name || '').slice(0, 40), online: Boolean(online) }));
        return true;
    }

    deviceSocket() {
        return this.ctx.getWebSockets().find((ws) => ws.deserializeAttachment()?.role === 'device') || null;
    }

    controllers() {
        return this.ctx.getWebSockets().filter((ws) => ws.deserializeAttachment()?.role === 'controller');
    }

    controllerBySid(sid) {
        return this.controllers().find((ws) => ws.deserializeAttachment().sid === sid) || null;
    }

    refuseController(request) {
        if (!this.deviceSocket()) return 'offline';
        if (this.controllers().length >= MAX_CONTROLLERS) return 'busy';
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        // 同一 IP 最多同时 3 个连接（防止少数几个 IP 占满全部名额，让正常的远程协助连不上）；一对多演示期间不限
        const ipKey = request.headers.get('CF-Connecting-IP') ? rateKey(request.headers.get('CF-Connecting-IP')) : ''; // IPv6 按 /64 计
        if (ipKey && !this.deviceSocket()?.deserializeAttachment()?.broadcast && this.controllers().filter((c) => rateKey(c.deserializeAttachment()?.ip) === ipKey).length >= MAX_PER_IP) return 'busy';
        const now = Date.now();
        const recent = (this.connectLog.get(rateKey(ip)) || []).filter((t) => now - t < 60000);
        if (recent.length >= CONNECT_PER_MINUTE) return 'rate-limited';
        recent.push(now);
        this.connectLog.set(rateKey(ip), recent);
        if (this.connectLog.size > 500) this.connectLog.delete(this.connectLog.keys().next().value);
        return null;
    }

    async startSession(controller, sid) {
        const meta = controller.deserializeAttachment() || {};
        const device = this.deviceSocket();
        if (!device) {
            controller.send(encodeMessage({ type: 'reject', reason: 'offline' }));
            controller.close(4000, 'offline');
            return;
        }
        const flags = {};
        const iceServers = await this.iceServers(meta, flags);
        if (this.controllerBySid(sid)?.readyState !== 1) return void (await this.revokeSid(sid).catch(() => {})); // 等凭证期间控制端已断开：作废，不再通知被控端
        // limited：因次数限制没发中继凭证（控制端据此给出准确的失败原因，而不是笼统的“网络限制”）
        controller.send(encodeMessage({ type: 'ice-servers', sid, iceServers, ...(flags.limited ? { limited: true } : {}) }));
        device.send(encodeMessage({ type: 'ice-servers', sid, iceServers }));
        device.send(encodeMessage({ type: 'incoming', sid, ...(meta.from ? { from: meta.from, name: meta.fromName, fp: meta.fp } : {}), ip: meta.ip || '', loc: meta.loc || '' }));
    }

    /**
     * STUN 始终提供；中继在以下情况才发放：账户总量未超上限，且（本设备或发起方在白名单 / 本设备本月未超额度）。
     * 能直连时浏览器不会使用中继（优先级最低），中继只是兜底。
     */
    async iceServers(meta = {}, flags = {}) {
        const { TURN_KEY_ID, TURN_KEY_API_TOKEN } = this.env;
        if (!TURN_KEY_ID || !TURN_KEY_API_TOKEN) return STUN_SERVERS;
        // 中继凭证只发给带签名身份的发起方，并按 IP 限频（防止匿名连接白拿凭证去中转别的流量）
        if (meta.role === 'controller' && (!meta.from || !turnQuota(meta.ip))) return (flags.limited = Boolean(meta.from)), STUN_SERVERS;
        // 每台被控设备每小时最多发 120 次中继凭证（持久计数，跨实例有效）：防止有人反复连接把这台设备的额度刷光
        if (meta.role === 'controller') {
            const now = Date.now();
            // 同一来源（IPv6 按 /64）对本设备每小时最多 30 张：先查这个，超额的请求不再消耗这台设备的总额度
            const ip = rateKey(meta.ip);
            const recent = (this.turnByIp.get(ip) || []).filter((t) => now - t < 3600000);
            if (recent.length >= 30) return (flags.limited = true), STUN_SERVERS;
            recent.push(now);
            this.turnByIp.set(ip, recent);
            if (this.turnByIp.size > 500) this.turnByIp.delete(this.turnByIp.keys().next().value);
            const rate = (await this.ctx.storage.get('turnRate')) || { at: now, n: 0 };
            if (now - rate.at > 3600000) Object.assign(rate, { at: now, n: 0 });
            rate.n += 1;
            await this.ctx.storage.put('turnRate', rate);
            if (rate.n > 120) return (flags.limited = true), STUN_SERVERS; // 曾放宽到 300 应对手机循环重连（根因：扫码口令被重用，已修复）
        }
        // 连接速度：申请凭证与额度检查同时进行（原先串行，首次连接要多等 1 秒多）；检查不通过时丢弃凭证（未使用的凭证不产生费用）
        const turnFetch = fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`, {
            signal: AbortSignal.timeout(3000),
            method: 'POST',
            headers: { Authorization: `Bearer ${TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ttl: CRED_TTL_SECONDS })
        }).catch(() => null);
        const fresh = turnFetch
            .then(async (res) => {
                if (!res?.ok) return null;
                const d = await res.json();
                return Array.isArray(d.iceServers) && d.iceServers.length ? { iceServers: d.iceServers, at: Date.now() } : null;
            })
            .catch(() => null);
        // 账户月度总闸：本月中继流量达到上限后只下发 STUN（只能直连），下个月自动恢复
        const later = (p) => this.ctx.waitUntil(p);
        const [used, listed] = await Promise.all([relayUsageThisMonth(this.env, later), whitelist(this.env, later)]);
        if (used !== null && used >= RELAY_MONTHLY_CAP_BYTES) return STUN_SERVERS;
        const code = this.deviceCode();
        const exempt = (code && listed.has(code)) || (meta.from && listed.has(meta.from));
        if (!exempt) {
            // 本设备额度：用记账缓存判断，不等外部查询（过期时后台刷新；超额后由定时核对吊销，不影响额度控制）
            const status = await this.relayStatusFast();
            if (status.used >= status.quota) {
                this.notifyQuota(status, true);
                fresh.then((d) => d && this.ctx.storage.put('turnSpare', d)).catch(() => {}); // 留作以后（下月或额度恢复后）的备用
                return STUN_SERVERS;
            }
        }
        try {
            // 备用凭证（上次连接时并行申请、没用上的）：直接发出，省去现场申请的约 0.4 秒；这次申请到的留作下一份备用
            const spare = await this.ctx.storage.get('turnSpare');
            let data = null;
            if (spare && Date.now() - spare.at < SPARE_MAX_AGE_MS) {
                await this.ctx.storage.delete('turnSpare');
                data = spare;
                fresh.then((d) => d && this.ctx.storage.put('turnSpare', d)).catch(() => {});
            } else {
                if (spare) await this.ctx.storage.delete('turnSpare'); // 过期的备用作废（先删，等待期间别的连接补上的不受影响）
                data = await fresh;
                this.refillSpare(); // 后台补一份备用，下次连接直接用
            }
            if (!data) return STUN_SERVERS;
            // 记账：凭证用户名记到本设备名下（白名单设备同样记录，便于查看用量）
            const names = [...new Set(data.iceServers.map((s) => s.username).filter((n) => typeof n === 'string' && n))];
            if (names.length) {
                const book = await this.relayBook();
                book.code = code || book.code || null;
                for (const name of names) book.usernames.push({ name, at: Date.now(), gen: data.at || Date.now(), ...(meta.sid ? { sid: meta.sid } : {}), ...(exempt ? { exempt: true } : {}) });
                book.usernames = book.usernames.slice(-MAX_USERNAMES);
                await this.ctx.storage.put('relay', book);
                if (!exempt) await this.scheduleAlarm(Date.now() + RELAY_CHECK_MS);
            }
            // STUN 与 Cloudflare 返回的 TURN 中继一起下发：能直连就直连，直连失败自动走中继
            return [...STUN_SERVERS, ...data.iceServers];
        } catch {
            return STUN_SERVERS;
        }
    }

    async webSocketMessage(ws, raw) {
        if (typeof raw !== 'string') return ws.close(4002, 'binary not allowed');
        const message = parseMessage(raw, SIGNAL_TYPES);
        const meta = ws.deserializeAttachment() || {};
        if (!message) return ws.send(encodeMessage({ type: 'error', reason: 'bad-message' }));
        if (meta.role === 'pending-device') return this.register(ws, meta, message);
        if (meta.role === 'device') return this.fromDevice(ws, meta, message);
        if (meta.role === 'controller') return this.fromController(meta, message, ws);
    }

    async register(ws, meta, message) {
        if (message.type !== 'register') return ws.close(4001, 'register first');
        const { publicKey, codeSalt, signature } = message;
        const valid = typeof publicKey === 'string' && publicKey.length < 200 && Number.isInteger(codeSalt)
            && typeof signature === 'string' && signature.length < 200
            && (await deriveDeviceCode(publicKey, codeSalt).catch(() => null)) === meta.code
            && (await verifyText(publicKey, registrationPayload({ deviceCode: meta.code, publicKey, codeSalt, challenge: meta.challenge }), signature));
        if (!valid) {
            ws.send(encodeMessage({ type: 'registered', ok: false, reason: 'bad-signature' }));
            return ws.close(4001, 'bad-signature');
        }
        // 设备码首次注册时与公钥绑定；之后只认同一个公钥（设备码极少数冲突时客户端换 codeSalt）
        const bound = await this.ctx.storage.get('publicKey');
        if (bound && bound !== publicKey) {
            ws.send(encodeMessage({ type: 'registered', ok: false, reason: 'code-taken' }));
            return ws.close(4003, 'code-taken');
        }
        if (!bound) {
            await this.ctx.storage.put('publicKey', publicKey);
            await this.ctx.storage.put('boundAt', Date.now()); // 首次注册时间：新设备头 24 小时中继额度降一档
        }
        // 同一设备重复上线（例如网络切换）：关闭旧连接
        for (const old of this.ctx.getWebSockets()) {
            if (old !== ws && old.deserializeAttachment()?.role === 'device') {
                old.serializeAttachment({ ...old.deserializeAttachment(), role: 'replaced' }); // 先改掉身份：关闭期间不再被当成在线设备
                old.close(4004, 'replaced');
            }
        }
        ws.serializeAttachment({ role: 'device', code: meta.code, name: String(message.name || '').slice(0, 60), stealth: message.stealth === true });
        ws.send(encodeMessage({ type: 'registered', ok: true }));
    }

    async fromDevice(ws, meta, message) {
        if (message.type === 'help') return this.sendHelp(ws, meta, message);
        if (message.type === 'wake') return this.sendWake(ws, meta, message);
        if (message.type === 'group-join' || message.type === 'group-leave' || message.type === 'group-list') return this.onGroup(ws, meta, message);
        if (message.type === 'relay-revoke') return void (await this.revokeSid(String(message.sid || '')).catch(() => {}));
        if (message.type === 'broadcast') return void ws.serializeAttachment({ ...meta, broadcast: message.on === true });
        if (message.type === 'push-token' || message.type === 'push-event' || message.type === 'push-clear') return this.onPush(ws, meta, message);
        if (message.type === 'relay-status') {
            if (this.lastRelayStatusAt && Date.now() - this.lastRelayStatusAt < 10000) return;
            this.lastRelayStatusAt = Date.now();
            const status = await this.relayStatus(false, meta.code);
            return ws.send(encodeMessage({ type: 'relay-status', used: status.used, usedAll: status.usedAll, quota: status.quota, tier: status.tier, whitelisted: status.whitelisted, month: status.month }));
        }
        // 被控端发往某个控制端：offer/answer/ice/reject/bye 必须带 sid
        if (!['offer', 'answer', 'ice', 'reject', 'bye'].includes(message.type) || !message.sid) return;
        const controller = this.controllerBySid(message.sid);
        if (!controller) return;
        controller.send(encodeMessage(message));
        if (message.type === 'answer' && !controller.deserializeAttachment()?.answered) controller.serializeAttachment({ ...controller.deserializeAttachment(), answered: true });
        if (message.type === 'reject' || message.type === 'bye') controller.close(1000, message.type);
    }

    /** 我的设备分组：登记 / 退出 / 查询成员（成员身份取自本连接的签名注册，不可冒充） */
    async onGroup(ws, meta, message) {
        const group = String(message.group || '');
        if (!/^[0-9a-f]{64}$/.test(group)) return;
        const room = this.env.DEVICE.get(this.env.DEVICE.idFromName(`grp:${group}`));
        if (message.type === 'group-join' || message.type === 'group-leave') {
            const token = String(message.token || '');
            if (!/^[0-9a-f]{64}$/.test(token)) return;
            if (message.type === 'group-leave') return void (await room.groupLeave(meta.code, token).catch(() => false));
            // 每台设备每小时最多登记 60 次分组（正常只有几个分组、重连时各登记一次），防止被用来无限创建分组
            const now = Date.now();
            const rate = (await this.ctx.storage.get('gjRate')) || { at: now, n: 0 };
            if (now - rate.at > 3600000) Object.assign(rate, { at: now, n: 0 });
            if (++rate.n > 60) return ws.send(encodeMessage({ type: 'group-joined', group, ok: false }));
            await this.ctx.storage.put('gjRate', rate);
            const ok = await room.groupJoin(meta.code, token, String(message.name || meta.name || '').slice(0, 40), String(message.os || '').slice(0, 20)).catch(() => false);
            ws.send(encodeMessage({ type: 'group-joined', group, ok }));
            // 等待期间本连接可能已被顶替或关闭：只有仍是当前在线设备时才记录、才通知
            if (ok && this.deviceSocket() === ws) {
                // 记下本连接加入的分组：掉线时通知组内其他设备（附件有大小上限，最多记 5 个）
                const fresh = ws.deserializeAttachment() || {};
                const joined = fresh.groups || [];
                const first = !joined.includes(group);
                if (first) ws.serializeAttachment({ ...fresh, groups: [...joined, group].slice(-5) });
                if (first && !fresh.stealth) await room.groupNotify(meta.code, true).catch(() => {});
            }
            return;
        }
        const now = Date.now();
        if (this.lastGroupList?.[group] && now - this.lastGroupList[group] < 5000) return; // 限频
        this.lastGroupList = { ...(this.lastGroupList || {}), [group]: now };
        const members = await room.groupList(meta.code).catch(() => null);
        if (!members) return ws.send(encodeMessage({ type: 'group-list', group, ok: false }));
        const list = await Promise.all(
            members.map(async (m) => ({ ...m, online: m.code === meta.code || Boolean(await this.env.DEVICE.get(this.env.DEVICE.idFromName(m.code)).isOnline().catch(() => false)) }))
        );
        ws.send(encodeMessage({ type: 'group-list', group, ok: true, members: list }));
    }

    /** RPC（分组房间）：加入；第一次加入时记下凭证摘要，之后必须一致 */
    async groupJoin(code, token, name, os) {
        if (!isDeviceCode(code)) return false;
        const hash = await sha256Hex(token);
        const verifier = await this.ctx.storage.get('g:verifier');
        if (verifier && verifier !== hash) return false;
        if (!verifier) await this.ctx.storage.put('g:verifier', hash);
        const members = (await this.ctx.storage.get('g:members')) || {};
        const now = Date.now();
        for (const [c, m] of Object.entries(members)) if (now - m.at > GROUP_STALE_MS) delete members[c]; // 很久没上线的设备移出
        if (!members[code] && Object.keys(members).length >= GROUP_MAX) return false;
        members[code] = { name, os, at: now };
        await this.ctx.storage.put('g:members', members);
        await this.scheduleAlarm(now + GROUP_STALE_MS + 86400000); // 到期清理：成员都很久没登记的分组整个删除
        return true;
    }

    /** 分组房间的到期清理：移出很久没登记的设备，没人了就删掉整个分组 */
    async groupExpire(now) {
        const members = await this.ctx.storage.get('g:members');
        if (!members) return false;
        for (const [c, m] of Object.entries(members)) if (now - m.at > GROUP_STALE_MS) delete members[c];
        const left = Object.values(members);
        if (!left.length) {
            await this.ctx.storage.deleteAll();
            return true;
        }
        await this.ctx.storage.put('g:members', members);
        await this.ctx.storage.setAlarm(Math.min(...left.map((m) => m.at)) + GROUP_STALE_MS + 86400000);
        return true;
    }

    async groupLeave(code, token) {
        const verifier = await this.ctx.storage.get('g:verifier');
        if (!verifier || verifier !== (await sha256Hex(token))) return false;
        const members = (await this.ctx.storage.get('g:members')) || {};
        delete members[code];
        await this.ctx.storage.put('g:members', members);
        return true;
    }

    /** RPC（分组房间）：成员上线 / 掉线时转告组内其他在线设备（“我的设备”上下线提醒） */
    //   只投递给组内在线的设备（g:online 由上下线维护）；已在线的设备重连不再重复广播
    async groupNotify(code, online) {
        const members = (await this.ctx.storage.get('g:members')) || {};
        if (!members[code]) return;
        const live = (await this.ctx.storage.get('g:online')) || {};
        const was = Boolean(live[code]);
        if (online) live[code] = Date.now();
        else delete live[code];
        for (const c of Object.keys(live)) if (!members[c]) delete live[c];
        await this.ctx.storage.put('g:online', live);
        if (was === online) return;
        const name = members[code].name || '';
        const targets = Object.keys(live).filter((c) => c !== code);
        await Promise.all(targets.map((c) => this.env.DEVICE.get(this.env.DEVICE.idFromName(c)).deliverPresence(code, name, online).catch(() => false)));
    }

    /** 只有成员可以查看成员列表 */
    async groupList(code) {
        const members = (await this.ctx.storage.get('g:members')) || {};
        if (!members[code]) return null;
        return Object.entries(members).map(([c, m]) => ({ code: c, name: m.name, os: m.os, at: m.at }));
    }

    /** 唤醒请求：限频；发件人取自注册信息 */
    async sendWake(ws, meta, message) {
        if (!isDeviceCode(message.to) || !isDeviceCode(message.target) || message.to === meta.code) return;
        const now = Date.now();
        if (this.lastWakeAt && now - this.lastWakeAt < HELP_INTERVAL_MS) return ws.send(encodeMessage({ type: 'error', reason: 'wake-rate-limited' }));
        this.lastWakeAt = now;
        const delivered = await this.env.DEVICE.get(this.env.DEVICE.idFromName(message.to)).deliverWake(meta.code, message.target).catch(() => false);
        if (!delivered) ws.send(encodeMessage({ type: 'error', reason: 'wake-helper-offline', to: message.to }));
    }

    /** 已注册的设备向另一台设备发协助请求：限频，发件人取自注册信息不可伪造 */
    async sendHelp(ws, meta, message) {
        if (!isDeviceCode(message.to) || message.to === meta.code) return;
        const now = Date.now();
        if (this.lastHelpAt && now - this.lastHelpAt < HELP_INTERVAL_MS) return ws.send(encodeMessage({ type: 'error', reason: 'help-rate-limited' }));
        this.lastHelpAt = now;
        const delivered = await this.env.DEVICE.get(this.env.DEVICE.idFromName(message.to)).deliverHelp(meta.code, meta.name).catch(() => false);
        if (!delivered) ws.send(encodeMessage({ type: 'error', reason: 'help-offline', to: message.to }));
    }

    fromController(meta, message, ws) {
        if (!['offer', 'answer', 'ice', 'bye'].includes(message.type)) return;
        // 每个控制端连接的信令频率上限（按分钟计，不按总数：长时间远程里的线路重启不会用完额度）：防止灌消息拖垮被控端
        if (message.type !== 'bye') {
            this.signalCounts = this.signalCounts || new Map();
            const now = Date.now();
            const c = this.signalCounts.get(meta.sid) || { at: now, offer: 0, answer: 0, ice: 0 };
            if (now - c.at > 60000) Object.assign(c, { at: now, offer: 0, answer: 0, ice: 0 });
            c[message.type] = (c[message.type] || 0) + 1;
            this.signalCounts.set(meta.sid, c);
            if (this.signalCounts.size > 50) this.signalCounts.delete(this.signalCounts.keys().next().value);
            if (c.offer > 10 || c.answer > 10 || c.ice > 300) return; // answer 也限频：防止匿名者循环灌消息拖垮被控端
        }
        if (message.type === 'offer' && !meta.offered && ws) {
            ws.serializeAttachment({ ...meta, offered: true, offeredAt: Date.now() });
            this.scheduleAlarm(Date.now() + ANSWER_TIMEOUT_MS + 1000).catch(() => {});
        }
        const device = this.deviceSocket();
        const { from, to, ...forward } = message; // 发起方身份只以服务端登记的为准，不转发客户端自填的
        if (device) device.send(encodeMessage({ ...forward, sid: meta.sid })); // 控制端不能冒充其他会话：sid 以服务端分配的为准
        if (message.type === 'bye' && ws) ws.close(1000, 'bye'); // 控制端结束：释放名额
    }

    async webSocketClose(ws) {
        const meta = ws.deserializeAttachment() || {};
        if (meta.role === 'controller') {
            const device = this.deviceSocket();
            if (device) device.send(encodeMessage({ type: 'bye', sid: meta.sid }));
            if (!meta.offered || !meta.answered) await this.revokeSid(meta.sid).catch(() => {}); // 没走到协商：拿到的中继凭证作废
        } else if (meta.role === 'device') {
            // 新连接顶替了旧连接（网络切换、重连）：设备仍在线，什么都不做
            if (this.deviceSocket() && this.deviceSocket() !== ws) return;
            if (meta.groups?.length && !meta.stealth) {
                await Promise.all(meta.groups.map((group) => this.env.DEVICE.get(this.env.DEVICE.idFromName(`grp:${group}`)).groupNotify(meta.code, false).catch(() => {})));
            }
            // 被控端掉线：只通知还在等待牵线的控制端；已建立的远程不经信令，保留其信令连接以便恢复线路
            for (const controller of this.controllers()) {
                if (controller.deserializeAttachment()?.offered) continue;
                controller.send(encodeMessage({ type: 'reject', reason: 'offline' }));
                controller.close(4000, 'offline');
            }
        }
    }

    async webSocketError(ws) {
        await this.webSocketClose(ws);
    }

    /** 告诉被控端（及其控制端）中继额度状态 */
    notifyQuota(status, exceeded) {
        const gb = (bytes) => (bytes / 1e9).toFixed(1);
        const message = { type: 'relay-quota', exceeded, used: status.used, quota: status.quota, message: exceeded ? `这台电脑本月中继额度（${gb(status.quota)} GB）已用完，只能直连或局域网连接，下个月自动恢复` : '' };
        for (const ws of this.ctx.getWebSockets()) {
            const role = ws.deserializeAttachment()?.role;
            if (role === 'device' || role === 'controller') {
                try {
                    ws.send(encodeMessage(message));
                } catch {
                    /* 已断开 */
                }
            }
        }
    }

    /**
     * 吊销某次连接拿到的中继凭证：控制端没走到协商就断开、或被控端报告对方没通过验证时调用。
     * 中继凭证必须在验证前发放（验证要经数据通道，纯中继网络先得有中继），这样白拿的凭证用不了多久
     */
    async revokeSid(sid) {
        const { TURN_KEY_ID, TURN_KEY_API_TOKEN } = this.env;
        if (!sid || !TURN_KEY_ID || !TURN_KEY_API_TOKEN) return;
        const book = await this.relayBook();
        const targets = book.usernames.filter((u) => u.sid === sid && !u.dropped && Date.now() - (u.gen || u.at) < CRED_TTL_SECONDS * 1000);
        if (!targets.length) return;
        await Promise.all(targets.map((u) => fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/${encodeURIComponent(u.name)}/revoke`, { method: 'POST', signal: AbortSignal.timeout(3000), headers: { Authorization: `Bearer ${TURN_KEY_API_TOKEN}` } }).catch(() => null)));
        const fresh = await this.relayBook(); // 重新读取再标记，避免覆盖期间新增的记账
        for (const u of fresh.usernames) if (u.sid === sid) u.dropped = true;
        await this.ctx.storage.put('relay', fresh);
    }

    /** 超额：吊销本月仍在有效期内的凭证（正在走中继的会话会失去中继，能直连的不受影响） */
    async revokeActive(book) {
        const { TURN_KEY_ID, TURN_KEY_API_TOKEN } = this.env;
        const alive = book.usernames.filter((u) => !u.exempt && Date.now() - (u.gen || u.at) < CRED_TTL_SECONDS * 1000);
        for (const u of alive) {
            await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/${encodeURIComponent(u.name)}/revoke`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${TURN_KEY_API_TOKEN}` }
            }).catch(() => null);
        }
        book.revoked = true;
        await this.ctx.storage.put('relay', book);
    }

    /** 闹钟：注册超时、控制端空闲、中继用量核对（共用一个闹钟，处理完后按最早的待办重新安排） */
    async alarm() {
        const now = Date.now();
        if (await this.groupExpire(now)) return; // 分组房间（grp:*）只有成员数据，没有连接与中继账本
        let next = Infinity;
        let controllers = 0;
        for (const ws of this.ctx.getWebSockets()) {
            const meta = ws.deserializeAttachment() || {};
            if (meta.role === 'controller') controllers += 1;
            if (meta.role === 'pending-device') {
                if (now - meta.at >= REGISTER_TIMEOUT_MS) ws.close(4001, 'register timeout');
                else next = Math.min(next, meta.at + REGISTER_TIMEOUT_MS);
            }
            if (meta.role === 'controller' && !meta.offered && meta.at) {
                if (now - meta.at >= CONTROLLER_IDLE_MS) ws.close(4005, 'idle');
                else next = Math.min(next, meta.at + CONTROLLER_IDLE_MS + 1000);
            }
            // 已牵线的控制端信令最多保留到中继凭证到期（防止设备重连后陈旧连接长期占名额）
            if (meta.role === 'controller' && meta.offered && !meta.answered && meta.offeredAt) {
                if (now - meta.offeredAt >= ANSWER_TIMEOUT_MS) {
                    ws.close(4007, 'no answer');
                    continue;
                }
                next = Math.min(next, meta.offeredAt + ANSWER_TIMEOUT_MS + 1000);
            }
            if (meta.role === 'controller' && meta.offered && meta.at) {
                const limit = meta.at + TURN_TTL_SECONDS * 1000;
                if (now >= limit) ws.close(4006, 'expired');
                else next = Math.min(next, limit + 1000);
            }
        }
        // 中继额度：本月有仍在有效期内的凭证时定期核对，超额则吊销
        const book = await this.relayBook();
        const alive = book.usernames.some((u) => !u.exempt && now - (u.gen || u.at) < CRED_TTL_SECONDS * 1000);
        if (alive && !book.revoked) {
            const code = this.deviceCode(book);
            const listed = code ? (await whitelist(this.env)).has(code) : false;
            if (!listed) {
                const status = await this.relayStatus(true);
                if (status.used >= status.quota) {
                    await this.revokeActive(await this.relayBook());
                    this.notifyQuota(status, true);
                } else next = Math.min(next, now + (controllers ? RELAY_CHECK_MS : RELAY_CHECK_IDLE_MS));
            }
        }
        if (next !== Infinity) await this.scheduleAlarm(next); // 不覆盖处理期间新安排的更早闹钟
    }
}
