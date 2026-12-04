// 信令客户端（插件与网页端共用，依赖标准 WebSocket）
import { parseMessage, encodeMessage, SIGNAL_TYPES } from './protocol.js';
import { deriveDeviceCode, signText, verifyText, registrationPayload, connectPayload } from './identity.js';

const HEARTBEAT_MS = 25000;
// 超过这么久没收到任何消息（含心跳回应）即视为“半死”连接（休眠唤醒、切换网络后常见），立即重连
const mono = () => (globalThis.performance?.now ? performance.now() : Date.now()); // 单调时钟：校时、时钟回拨不影响心跳判断
const PONG_TIMEOUT_MS = 45000; // 心跳发出后这么久没有任何回应：连接已半死（中继跑满带宽时 TCP 可能停顿十几二十秒，不能太急）
const MAX_CODE_SALT = 32;

function wsUrl(base, path) {
    return `${String(base).replace(/\/+$/, '')}${path}`;
}

/** 带身份签名的连接地址：被控端据此知道“谁在连接”，可用于信任设备、黑名单与连接记录 */
async function connectPath(deviceCode, identity, name) {
    let path = `/connect/${deviceCode}`;
    if (!identity?.publicKey || !identity?.privateJwk) return path;
    try {
        const ts = Date.now();
        const codeSalt = Number.isInteger(identity.codeSalt) ? identity.codeSalt : 0;
        const sig = await signText(identity.privateJwk, connectPayload({ target: deviceCode, publicKey: identity.publicKey, codeSalt, ts }));
        const query = new URLSearchParams({ pk: identity.publicKey, salt: String(codeSalt), ts: String(ts), sig, name: String(name || '').slice(0, 40) });
        path += `?${query}`;
    } catch {
        /* 签名失败时匿名连接 */
    }
    return path;
}

/**
 * 控制端：向指定设备发起连接。
 * @param {object} [options]
 * @param {{publicKey: string, privateJwk: object, codeSalt?: number}} [options.identity] 控制端身份（插件用设备身份，网页端用浏览器本地生成的身份）
 * @param {string} [options.name] 控制端名称（显示在对方的确认窗口与连接记录中）
 * @returns {Promise<{iceServers: object[], send: (m: object) => void, close: () => void, on: (type: string, fn: Function) => void}>}
 */
export async function connectAsController(baseUrl, deviceCode, { timeoutMs = 10000, identity = null, name = '' } = {}) {
    const path = await connectPath(deviceCode, identity, name);
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl(baseUrl, path));
        const listeners = new Map();
        let settled = false;
        const timer = setTimeout(() => fail(Object.assign(new Error('连接信令服务超时'), { reason: 'timeout' })), timeoutMs);
        // 心跳：防止运营商 NAT / 代理掐断空闲的长连接（服务端自动应答，不唤醒服务）；太久没收到任何消息说明连接已半死
        let lastSeen = mono();
        let closeNotified = false;
        const notifyClose = () => {
            if (closeNotified) return;
            closeNotified = true;
            listeners.get('close')?.();
        };
        // 判定半死：发出的心跳 20 秒没有任何回应（不能按“多久没收到消息”算：窗口在后台时浏览器把定时器放慢到每分钟一次，
        // 心跳间隔本身就超过 60 秒，好好的连接会被误判断开）
        let pingAt = 0;
        const heartbeat = setInterval(() => {
            if (settled && pingAt && lastSeen < pingAt && mono() - pingAt > PONG_TIMEOUT_MS) {
                clearInterval(heartbeat);
                try {
                    ws.close();
                } catch {
                    /* 已关闭 */
                }
                notifyClose(); // 半死的连接关闭事件可能很久才来：立即按已断开处理
                return;
            }
            if (ws.readyState === WebSocket.OPEN) {
                ws.send('{"type":"ping"}');
                if (!(pingAt && lastSeen < pingAt)) pingAt = mono(); // 还有没回应的心跳：按最早那次算
            }
        }, HEARTBEAT_MS);
        function fail(error) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearInterval(heartbeat);
            try {
                ws.close();
            } catch {
                /* 已关闭 */
            }
            reject(error);
        }
        const api = {
            iceServers: [],
            get open() {
                return ws.readyState === WebSocket.OPEN;
            },
            send(message) {
                if (ws.readyState === WebSocket.OPEN) ws.send(encodeMessage(message));
            },
            close() {
                clearInterval(heartbeat);
                try {
                    ws.close(1000);
                } catch {
                    /* 已关闭 */
                }
            },
            on(type, fn) {
                listeners.set(type, fn);
            }
        };
        ws.addEventListener('message', (event) => {
            lastSeen = mono(); // 包括服务端对心跳的应答
            const message = parseMessage(event.data, SIGNAL_TYPES);
            if (!message) return;
            if (!settled) {
                if (message.type === 'ice-servers') {
                    settled = true;
                    clearTimeout(timer);
                    api.iceServers = Array.isArray(message.iceServers) ? message.iceServers : [];
                    api.relayLimited = message.limited === true; // 服务端因次数限制没发中继凭证
                    resolve(api);
                } else if (message.type === 'reject') {
                    fail(Object.assign(new Error(rejectText(message.reason)), { reason: message.reason }));
                }
                return;
            }
            listeners.get(message.type)?.(message);
        });
        ws.addEventListener('close', () => {
            clearInterval(heartbeat);
            if (!settled) fail(Object.assign(new Error('无法连接到信令服务'), { reason: 'network' }));
            else notifyClose();
        });
        ws.addEventListener('error', () => {
            if (!settled) fail(Object.assign(new Error('无法连接到信令服务，请检查网络'), { reason: 'network' }));
        });
    });
}

// ---------- 局域网直连（不经信令服务器） ----------
const LAN_SIG_WINDOW_MS = 5 * 60 * 1000;

/** 局域网签名内容：目标设备码（按 IP 直连时为空）+ 被控端的一次性随机数 + 名称 */
const lanTarget = (target, nonce, name) => `lan|${target || ''}|${nonce}|${name}`;

/** 控制端身份签名 */
async function signedHello(target, identity, name, nonce) {
    const hello = { type: 'hello', v: 2, target, name: String(name || '').replace(/[\u0000-\u001f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 40) };
    if (!identity?.publicKey || !identity?.privateJwk) return hello;
    try {
        const ts = Date.now();
        const codeSalt = Number.isInteger(identity.codeSalt) ? identity.codeSalt : 0;
        Object.assign(hello, { pk: identity.publicKey, salt: codeSalt, ts, sig: await signText(identity.privateJwk, connectPayload({ target: lanTarget(target, nonce, hello.name), publicKey: identity.publicKey, codeSalt, ts })) });
    } catch {
        /* 匿名 */
    }
    return hello;
}

/**
 * 控制端：经局域网直接连接对方插件。
 * @param {(handlers: {onOpen: Function, onLine: Function, onClose: Function}) => {send: Function, close: Function}} openTransport
 * @returns {Promise<{iceServers: object[], send: Function, close: Function, on: Function, lan: true}>}
 */
export function connectViaLan(openTransport, deviceCode, { identity = null, name = '', timeoutMs = 8000 } = {}) {
    return new Promise((resolve, reject) => {
        const listeners = new Map();
        let settled = false;
        let transport = null;
        let ping = null;
        const timer = setTimeout(() => fail(new Error('局域网内连接对方超时：请确认对方开启了“局域网直连”，且两台电脑在同一网络')), timeoutMs);
        function fail(error) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            transport?.close();
            reject(error);
        }
        const api = {
            iceServers: [],
            lan: true,
            send: (message) => transport?.send(encodeMessage(message)),
            close: () => (clearInterval(ping), transport?.close()),
            on: (type, fn) => listeners.set(type, fn)
        };
        try {
            let challenged = false;
            transport = openTransport({
                onOpen: () => {},
                async onLine(line) {
                    // 第一行是被控端的一次性随机数
                    if (!challenged) {
                        let nonce = '';
                        try {
                            const first = JSON.parse(line);
                            nonce = first?.type === 'challenge' && typeof first.nonce === 'string' && /^[A-Za-z0-9]{16,64}$/.test(first.nonce) ? first.nonce : '';
                        } catch {
                            nonce = '';
                        }
                        if (!nonce) return fail(new Error('对方的版本不支持局域网直连，请对方更新'));
                        challenged = true;
                        transport.send(JSON.stringify(await signedHello(deviceCode || '', identity, name, nonce)));
                        return;
                    }
                    const message = parseMessage(line, SIGNAL_TYPES);
                    if (!message) return;
                    if (!settled) {
                        if (message.type === 'ice-servers') {
                            settled = true;
                            clearTimeout(timer);
                            // 心跳：被控端一分钟收不到数据会断开局域网信令（之后就无法恢复线路）
                            ping = setInterval(() => transport?.send('{"type":"ping"}'), 25000);
                            resolve(api);
                        } else if (message.type === 'reject') fail(Object.assign(new Error(rejectText(message.reason)), { reason: message.reason }));
                        return;
                    }
                    listeners.get(message.type)?.(message);
                },
                onClose: () => (clearInterval(ping), settled ? listeners.get('close')?.() : fail(new Error('无法在局域网内连接对方：请确认对方开启了“局域网直连”，且两台电脑在同一网络')))
            });
        } catch (error) {
            fail(error);
        }
    });
}

/** 被控端：校验局域网直连的身份签名，返回 { from, name, fp }（无效则匿名） */
export async function verifyLanHello(hello, selfCode, nonce) {
    const out = { name: typeof hello?.name === 'string' ? hello.name.replace(/[\u0000-\u001f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 40) : '' };
    const { pk, sig, ts, salt, target } = hello || {};
    if (typeof pk !== 'string' || pk.length > 200 || typeof sig !== 'string' || sig.length > 200 || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > LAN_SIG_WINDOW_MS || !Number.isInteger(salt) || salt < 0 || salt > MAX_CODE_SALT) return { name: '' };
    try {
        if (typeof nonce !== 'string' || !nonce) return { name: '' };
        if (!(await verifyText(pk, connectPayload({ target: lanTarget(target, nonce, out.name), publicKey: pk, codeSalt: salt, ts }), sig))) return { name: '' };
        const from = await deriveDeviceCode(pk, salt);
        if (from === selfCode) return { name: '' };
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pk)));
        return { ...out, from, fp: [...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('') };
    } catch {
        return { name: '' };
    }
}

export function rejectText(reason) {
    return {
        offline: '对方不在线：请让对方打开电脑并启动 uTools',
        busy: '对方正在处理其他连接，请稍后再试',
        'rate-limited': '连接尝试过于频繁，请 1 分钟后再试',
        denied: '对方拒绝了你的连接请求',
        timeout: '对方没有响应连接请求'
    }[reason] || '对方无法接受连接';
}

/**
 * 被控端：保持与信令服务的长连接（签名注册、断线自动重连、设备码冲突时换码）。
 * @param {object} options
 * @param {string} options.baseUrl
 * @param {{publicKey: string, privateJwk: object}} options.identity
 * @param {number} [options.codeSalt]
 * @param {string} [options.name]
 * @param {(state: {online: boolean, code: string, codeSalt: number, error?: string}) => void} options.onState
 * @param {(message: object) => void} options.onMessage incoming / offer / ice / bye / ice-servers
 */
export function createDeviceLink({ baseUrl, identity, codeSalt = 0, name = '', stealth = false, onState, onMessage }) {
    let ws = null;
    let closed = false;
    let retryTimer = null;
    let heartbeat = null;
    let attempt = 0;
    let salt = codeSalt;
    let code = null;

    function schedule() {
        if (closed) return;
        clearTimeout(retryTimer); // 只保留一个重连计时器（否则可能同时连两次）
        // 1s, 2s, 4s … 最长 30s，带随机抖动，避免大量设备同时重连
        const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5)) * (0.75 + Math.random() * 0.5);
        attempt += 1;
        retryTimer = setTimeout(() => open().catch(() => schedule()), delay);
    }

    /** 当前连接作废并按退避策略重连（不等待浏览器慢慢判定关闭） */
    function drop(socket) {
        if (ws !== socket) return; // 旧连接迟到的关闭事件：不能清掉新连接的心跳
        clearInterval(heartbeat);
        ws = null;
        onState?.({ online: false, code, codeSalt: salt });
        try {
            socket.close();
        } catch {
            /* 已关闭 */
        }
        schedule();
    }

    let opening = false;
    async function open() {
        if (closed || opening) return;
        opening = true;
        try {
            code = await deriveDeviceCode(identity.publicKey, salt);
        } finally {
            opening = false;
        }
        if (closed) return; // 等待期间已关闭：不要再建出关不掉的连接
        const socket = new WebSocket(wsUrl(baseUrl, `/device/${code}`));
        ws = socket;
        let lastSeen = mono();
        let registered = false;
        setTimeout(() => !registered && drop(socket), 15000); // 15 秒内没注册上：作废重连
        socket.addEventListener('message', async (event) => {
            lastSeen = mono();
            const message = parseMessage(event.data, SIGNAL_TYPES);
            if (!message) return;
            if (message.type === 'hello') {
                const payload = registrationPayload({ deviceCode: code, publicKey: identity.publicKey, codeSalt: salt, challenge: message.challenge });
                socket.send(encodeMessage({ type: 'register', publicKey: identity.publicKey, codeSalt: salt, signature: await signText(identity.privateJwk, payload), name, ...(stealth ? { stealth: true } : {}) }));
            } else if (message.type === 'registered') {
                if (message.ok) {
                    registered = true;
                    attempt = 0;
                    onState?.({ online: true, code, codeSalt: salt });
                    clearInterval(heartbeat);
                    let pingAt = 0;
                    heartbeat = setInterval(() => {
                        // 同上：按“心跳没回应”判定，主窗口隐藏时定时器被放慢也不会误判、把正在进行的远程踢掉
                        if (pingAt && lastSeen < pingAt && mono() - pingAt > PONG_TIMEOUT_MS) return drop(socket);
                        if (socket.readyState === WebSocket.OPEN) {
                            socket.send('{"type":"ping"}');
                            if (!(pingAt && lastSeen < pingAt)) pingAt = mono();
                        }
                    }, HEARTBEAT_MS);
                } else if (message.reason === 'code-taken' && salt < MAX_CODE_SALT) {
                    // 极少数设备码冲突：换一个设备码重新注册
                    salt += 1;
                    attempt = 0;
                }
            } else if (message.type !== 'pong') {
                onMessage?.(message);
            }
        });
        socket.addEventListener('close', () => drop(socket));
        socket.addEventListener('error', () => {
            /* close 事件中统一重连 */
        });
    }

    open().catch((error) => {
        onState?.({ online: false, code, codeSalt: salt, error: error.message });
        schedule();
    });

    return {
        get code() {
            return code;
        },
        send(message) {
            if (ws && ws.readyState === WebSocket.OPEN) ws.send(encodeMessage(message));
        },
        /** 网络恢复、休眠唤醒时立即重连 */
        reconnectNow() {
            if (closed) return;
            clearTimeout(retryTimer);
            attempt = 0;
            // 网络切换后旧连接可能已半死：直接丢掉重连，不等心跳超时（否则可能显示离线一分多钟）
            if (ws) drop(ws);
            else if (!opening) open().catch(() => schedule());
        },
        close() {
            closed = true;
            clearTimeout(retryTimer);
            clearInterval(heartbeat);
            try {
                ws?.close(1000);
            } catch {
                /* 已关闭 */
            }
            ws = null;
        }
    };
}
