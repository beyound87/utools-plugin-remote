// 手机网页推送（Web Push，参考向日葵 / UU 的手机提醒）：
// 只发“无内容”的推送（不需要实现消息加密，推送服务也看不到内容），手机收到后凭订阅编号来取事件文字。
// 只允许把推送发往各浏览器官方的推送服务（防止被利用去请求任意网址）。

const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/, /^web\.push\.apple\.com$/];

/** 订阅地址是否可接受：https 且主机属于官方推送服务 */
export function validPushEndpoint(endpoint) {
    try {
        const u = new URL(String(endpoint));
        return u.protocol === 'https:' && String(endpoint).length <= 1000 && PUSH_HOSTS.some((re) => re.test(u.hostname));
    } catch {
        return false;
    }
}

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)), (c) => c.charCodeAt(0));

/** 订阅编号：订阅地址的 SHA-256 前 16 字节（手机端用同样方法算出，凭它取事件；地址本身不外传） */
export async function pushId(endpoint) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(endpoint)));
    return b64url(new Uint8Array(digest).slice(0, 16));
}

let keyCache = null;
async function vapid(env) {
    if (keyCache && keyCache.raw === env.VAPID_PRIVATE_JWK) return keyCache;
    const jwk = JSON.parse(env.VAPID_PRIVATE_JWK);
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const pub = new Uint8Array(65);
    pub[0] = 4;
    pub.set(fromB64url(jwk.x), 1);
    pub.set(fromB64url(jwk.y), 33);
    keyCache = { raw: env.VAPID_PRIVATE_JWK, key, publicKey: b64url(pub) };
    return keyCache;
}

/** 公钥（手机订阅时作为 applicationServerKey）；未配置时返回空 */
export async function vapidPublicKey(env) {
    if (!env.VAPID_PRIVATE_JWK) return '';
    return (await vapid(env)).publicKey;
}

/**
 * 发送一条无内容推送。返回 HTTP 状态码（404 / 410 表示订阅已失效，应删除）；未配置或出错返回 0。
 */
export async function sendEmptyPush(env, endpoint) {
    if (!env.VAPID_PRIVATE_JWK || !validPushEndpoint(endpoint)) return 0;
    const { key, publicKey } = await vapid(env);
    const aud = new URL(endpoint).origin;
    const head = b64url(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const body = b64url(new TextEncoder().encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://remote.richlyva.com' })));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${head}.${body}`));
    try {
        const res = await fetch(endpoint, {
            method: 'POST',
            redirect: 'manual', // 不跟随重定向：签名头只发给官方推送服务
            signal: AbortSignal.timeout(5000),
            headers: { TTL: '600', Urgency: 'high', Authorization: `vapid t=${head}.${body}.${b64url(sig)}, k=${publicKey}`, 'Content-Length': '0' }
        });
        return res.status;
    } catch {
        return 0;
    }
}
