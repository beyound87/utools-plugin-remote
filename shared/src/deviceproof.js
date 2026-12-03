// 被控端设备身份证明：防止“冒充被控端的中间人”骗走密码证明后离线爆破。
//
// 被控端用设备私钥对本次连接的双方 DTLS 指纹与挑战随机数签名，随验证挑战一起发出。
// 控制端在交出任何密码证明之前先核验：签名有效、公钥推导出的设备码就是自己拨的号、与上次记住的公钥一致。
// 首次连接后记住公钥（之后公钥变了、或不再提供证明，都视为可能被冒充，拒绝连接）。
import { signText, verifyText, deriveDeviceCode, isDeviceCode } from './identity.js';

const PINS_KEY = 'uremote.pins';
const IP_PINS_KEY = 'uremote.ipPins';
const MAX_PINS = 500;

/** 被签名的内容：双方指纹 + 挑战随机数（换了线路或挑战，签名就不能复用） */
export function proofText({ controllerFingerprint, controlledFingerprint }, serverNonce) {
    return `uremote-device-proof|v1|${controllerFingerprint}|${controlledFingerprint}|${serverNonce}`;
}

/** 被控端：生成证明 */
export async function makeDeviceProof(identity, codeSalt, fps, serverNonce) {
    if (!identity?.publicKey || !identity?.privateJwk) return null;
    return { pub: identity.publicKey, salt: codeSalt, sig: await signText(identity.privateJwk, proofText(fps, serverNonce)) };
}

/** 记住的公钥（设备码 → 公钥）；存不了时只在本次运行内有效 */
const memoryPins = new Map();
function readPins() {
    try {
        const raw = globalThis.localStorage?.getItem(PINS_KEY);
        return raw ? JSON.parse(raw) || {} : Object.fromEntries(memoryPins);
    } catch {
        return Object.fromEntries(memoryPins);
    }
}
export function pinnedKey(code) {
    return isDeviceCode(code) ? readPins()[code] || '' : '';
}
export function pinKey(code, pub) {
    if (!isDeviceCode(code) || typeof pub !== 'string' || !pub || pub.length > 2000) return;
    const pins = readPins();
    if (pins[code] === pub) return;
    delete pins[code];
    pins[code] = pub;
    const keys = Object.keys(pins);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_PINS))) delete pins[k];
    memoryPins.set(code, pub);
    try {
        globalThis.localStorage?.setItem(PINS_KEY, JSON.stringify(pins));
    } catch {
        /* 存不了：只在本次运行内有效 */
    }
}

/** 按局域网 IP 直连时记住的设备码（地址 → 设备码）：按 IP 直连没有设备码可对照，用首次连接记下的来核对 */
const memoryIpPins = new Map();
function readIpPins() {
    try {
        const raw = globalThis.localStorage?.getItem(IP_PINS_KEY);
        return raw ? JSON.parse(raw) || {} : Object.fromEntries(memoryIpPins);
    } catch {
        return Object.fromEntries(memoryIpPins);
    }
}
export function ipPinnedCode(host) {
    const code = typeof host === 'string' && host ? readIpPins()[host] : '';
    return isDeviceCode(code) ? code : '';
}
export function pinIp(host, code) {
    if (typeof host !== 'string' || !host || host.length > 64 || !isDeviceCode(code)) return;
    const pins = readIpPins();
    if (pins[host] === code) return;
    delete pins[host];
    pins[host] = code;
    const keys = Object.keys(pins);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_PINS))) delete pins[k];
    memoryIpPins.set(host, code);
    try {
        globalThis.localStorage?.setItem(IP_PINS_KEY, JSON.stringify(pins));
    } catch {
        /* 存不了：只在本次运行内有效 */
    }
}

/**
 * 控制端：核验对方的证明。code 为拨的设备码（按局域网 IP 直连时可能为空：只核验签名与记住的公钥）。
 * @returns {Promise<{ok: true, pub?: string} | {ok: false, error: string}>}
 */
export async function checkDeviceProof(proof, code, fps, serverNonce, pinned = pinnedKey(code)) {
    if (!proof) {
        // 老版本被控端不提供证明：没记住过公钥时放行；记住过却突然不提供（降级），视为可能被冒充
        return pinned ? { ok: false, error: '对方没有提供设备身份证明，可能被冒充，连接已中止（如果对方刚降级了旧版本，请让对方更新）' } : { ok: true };
    }
    const { pub, salt, sig } = proof;
    if (typeof pub !== 'string' || typeof sig !== 'string' || !Number.isInteger(salt) || pub.length > 2000 || sig.length > 2000) return { ok: false, error: '对方的设备身份证明无效，连接已中止' };
    let valid = false;
    try {
        valid = await verifyText(pub, proofText(fps, serverNonce), sig);
    } catch {
        valid = false;
    }
    if (!valid) return { ok: false, error: '对方的设备身份证明无效，可能被冒充，连接已中止' };
    let derived = '';
    try {
        derived = await deriveDeviceCode(pub, salt);
    } catch {
        derived = '';
    }
    if (isDeviceCode(code) && derived !== code) return { ok: false, error: '对方的设备身份与设备码不符，可能被冒充，连接已中止', derived };
    if (pinned && pinned !== pub) return { ok: false, error: '对方的设备身份与上次连接时不同，可能被冒充，连接已中止', derived };
    return { ok: true, pub, code: derived };
}
