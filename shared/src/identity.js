// 设备身份：每台设备本地生成 ECDSA P-256 密钥对，设备码由公钥派生（9 位数字）。
// 信令服务只接受用对应私钥签名的注册，设备码无法被他人冒用。
import { subtle, encoder, sha256, toBase64Url, fromBase64Url } from './bytes.js';

const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN_ALGORITHM = { name: 'ECDSA', hash: 'SHA-256' };
export const DEVICE_CODE_DIGITS = 9;
const MAX_CODE_SALT = 32;

export async function generateIdentity() {
    const pair = await subtle().generateKey(ALGORITHM, true, ['sign', 'verify']);
    const publicKey = toBase64Url(new Uint8Array(await subtle().exportKey('raw', pair.publicKey)));
    const privateJwk = await subtle().exportKey('jwk', pair.privateKey);
    return { publicKey, privateJwk };
}

async function importPrivate(privateJwk) {
    return subtle().importKey('jwk', privateJwk, ALGORITHM, false, ['sign']);
}

async function importPublic(publicKey) {
    return subtle().importKey('raw', fromBase64Url(publicKey), ALGORITHM, false, ['verify']);
}

/**
 * 由公钥派生设备码。codeSalt 用于极少数设备码冲突时换一个码（信令服务拒绝已被其他公钥占用的设备码）。
 * @returns {Promise<string>} 9 位数字，首位不为 0
 */
export async function deriveDeviceCode(publicKey, codeSalt = 0) {
    if (!Number.isInteger(codeSalt) || codeSalt < 0 || codeSalt > MAX_CODE_SALT) throw new RangeError('codeSalt 超出范围');
    const digest = await sha256(encoder.encode(`uremote-device-code|${codeSalt}|${publicKey}`));
    // 取前 48 位，保持在安全整数范围内（各平台计算结果一致）
    const view = new DataView(digest.buffer);
    const value = view.getUint32(0) * 65536 + view.getUint16(4);
    // 100000000 ~ 999999999
    return String(100000000 + (value % 900000000));
}

export function isDeviceCode(value) {
    return typeof value === 'string' && /^[1-9]\d{8}$/.test(value);
}

/** 用户输入的设备码去掉空格、横线后校验 */
export function normalizeDeviceCode(input) {
    const value = String(input ?? '').replace(/[\s-]/g, '');
    return isDeviceCode(value) ? value : null;
}

/**
 * 从对方发来的整段文字里认出设备码与密码（“复制全部”、邀请信息、聊天里转发的都行），
 * 粘贴到设备码框时自动把两项都填好。认不出返回 null。
 */
export function parseCredentials(text) {
    const s = String(text ?? '').slice(0, 2000);
    const labeled = s.match(/设备码\s*[：:]\s*([1-9][\d \t-]{8,12})/);
    const linked = s.match(/[#&?]c=([1-9]\d{8})\b/);
    const code = normalizeDeviceCode(labeled?.[1]?.trim() || linked?.[1] || '');
    if (!code) return null;
    // 密码里可能有英文逗号、分号等符号：只在空白与中文标点处截断（邀请文字里中文逗号常紧跟密码），末尾多余的英文标点去掉
    const pwd = s.match(/(?:临时|固定|演示|访问)?密码\s*[：:]\s*([^\s，。；、！]{4,128})/);
    const password = pwd ? pwd[1].replace(/[,.;!]+$/, '') : '';
    return { code, password: password.length >= 4 ? password : '' };
}

/** 显示用：387 214 905 */
export function formatDeviceCode(code) {
    return isDeviceCode(code) ? `${code.slice(0, 3)} ${code.slice(3, 6)} ${code.slice(6)}` : '';
}

export async function signText(privateJwk, text) {
    const key = await importPrivate(privateJwk);
    return toBase64Url(new Uint8Array(await subtle().sign(SIGN_ALGORITHM, key, encoder.encode(text))));
}

export async function verifyText(publicKey, text, signature) {
    try {
        const key = await importPublic(publicKey);
        return await subtle().verify(SIGN_ALGORITHM, key, fromBase64Url(signature), encoder.encode(text));
    } catch {
        return false;
    }
}

/** 注册签名内容：绑定设备码、公钥、服务端下发的一次性挑战，防止重放 */
/** 控制端发起连接时的身份签名内容（信令服务校验后把控制端设备码告诉被控端） */
export function connectPayload({ target, publicKey, codeSalt = 0, ts }) {
    return `uremote-connect-v1|${target}|${publicKey}|${codeSalt}|${ts}`;
}

export function registrationPayload({ deviceCode, publicKey, codeSalt, challenge }) {
    return `uremote-register-v1|${deviceCode}|${codeSalt}|${publicKey}|${challenge}`;
}
