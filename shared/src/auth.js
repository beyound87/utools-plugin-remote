// 密码验证：在 WebRTC 加密通道建立之后、传输画面之前进行。
// 双方都用“密码派生密钥”对两端的 DTLS 证书指纹签名。若信令服务器在中间替换了连接信息（中间人），
// 两端看到的指纹不同，证明就对不上；没有密码的人也算不出证明。双向验证：控制端也要确认对方确实知道密码。
//
// 被控端可同时启用多种密码（临时密码、固定密码），挑战中列出每种密码的盐与规整方式，
// 控制端对每种都计算证明，被控端报告匹配的是哪一种（决定是否需要弹窗确认、授予哪些权限）。
import { subtle, encoder, randomBytes, toBase64Url, fromBase64Url, equalBytes } from './bytes.js';

export const KDF_ITERATIONS = 210000; // 固定密码：PBKDF2-SHA256，手机端约 0.1~0.5 秒
export const TEMP_KDF_ITERATIONS = 100000; // 临时密码本身随机且常更换，配合错误锁定
const MIN_ITERATIONS = 100000;
const MAX_ITERATIONS = 2000000;
const MAX_ENTRIES = 8; // 旧版控制端只接受 4 项：被控端把常用的排在前面，超过 4 项时才会不兼容

/** 临时密码字母表：去掉易混淆的 0/O、1/l/I */
const TEMP_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** 生成临时密码：字母数字 8 位（xxxx-xxxx）；纯数字 10 位（xxxxx-xxxxx，手机输入方便，长度弥补字符种类少） */
export function generateTempPassword(style = 'mixed') {
    const alphabet = style === 'digits' ? '0123456789' : TEMP_ALPHABET;
    const length = style === 'digits' ? 10 : style === 'strong' ? 12 : 8; // strong：12 位字母数字（更安全）
    let out = '';
    const limit = Math.floor(256 / alphabet.length) * alphabet.length;
    while (out.length < length) {
        for (const byte of randomBytes(16)) {
            // 拒绝采样避免取模偏差
            if (byte >= limit) continue;
            out += alphabet[byte % alphabet.length];
            if (out.length === length) break;
        }
    }
    if (style === 'strong') return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8)}`;
    const half = length / 2;
    return `${out.slice(0, half)}-${out.slice(half)}`;
}

/**
 * 按密码类型规整输入：
 * - temp：去掉所有空白和横线（用户可能不输横线）
 * - fixed：只去掉首尾空白
 */
export function normalizePassword(input, kind) {
    const value = String(input ?? '');
    return kind === 'temp' ? value.replace(/[\s-]/g, '') : value.trim();
}

/**
 * 无密码“请求控制”使用的公开口令：被控端开启该功能后才接受，且每次都必须由被控端本人点“允许”。
 * 因为口令公开，无法防范信令服务器冒充，确认窗口会提示风险。
 */
export const REQUEST_PASSWORD = 'uremoterequestcontrol';

// 猜测时最先试的那批：常见词 + 数字（password123、abc12345）、键盘 / 字母数字连排、字符种类太少
const WEAK_WORDS = new Set(['password', 'passw', 'passwd', 'pass', 'admin', 'administrator', 'qwerty', 'qwer', 'qwe', 'asdf', 'asd', 'zxcv', 'zxc', 'abc', 'abcd', 'abcde', 'abcdef', 'a', 'aa', 'aaa', 'aaaa', 'iloveyou', 'welcome', 'test', 'root', 'user', 'woaini', 'qaz', 'wsx', 'qazwsx', 'qwerasdf', 'qwertyuiop', 'asdfgh', 'zxcvbn', 'qweasd', 'qweasdzxc', 'qwaszx', 'q', 'w', 'e', 'r', 'qw', 'qwerty', 'p', 'pw', 'pwd', 'abcabc', 'aabb', 'utools', 'uremote', 'remote', 'china', 'love']);
function isWeakPassword(value) {
    const lower = value.toLowerCase();
    if (WEAK_WORDS.has(lower.replace(/[^a-z]/g, ''))) return true;
    if (/^[a-z]*(1q2w3e|q1w2e3|1qaz2wsx|a1b2c3|z1x2c3)/.test(lower)) return true;
    if ('abcdefghijklmnopqrstuvwxyz0123456789'.includes(lower) || 'qwertyuiopasdfghjklzxcvbnm1234567890'.includes(lower) || '1234567890qwertyuiop'.includes(lower)) return true;
    return new Set(lower).size <= 3;
}

/** 固定密码强度要求：8~64 位，包含字母和数字，且不是常见的弱密码 */
export function checkFixedPassword(password) {
    const value = normalizePassword(password, 'fixed');
    if (value.length < 8) return '密码至少 8 位';
    if (value.length > 64) return '密码最多 64 位';
    if (!/[a-zA-Z]/.test(value) || !/\d/.test(value)) return '密码需同时包含字母和数字';
    if (isWeakPassword(value)) return '这个密码太常见，容易被猜中，请换一个';
    return null;
}

export async function deriveKey(password, salt, iterations, kind) {
    if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
        throw new RangeError('密钥派生参数无效');
    }
    const material = await subtle().importKey('raw', encoder.encode(normalizePassword(password, kind)), 'PBKDF2', false, ['deriveBits']);
    const bits = await subtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: fromBase64Url(salt), iterations }, material, 256);
    return new Uint8Array(bits);
}

/**
 * 被控端保存的校验材料（只保存派生密钥，不保存明文）。
 * @param {'temp'|'fixed'} kind
 * @returns {Promise<{id: string, kind: string, salt: string, iterations: number, key: string}>}
 */
export async function createVerifier(password, kind, id = kind) {
    const iterations = kind === 'temp' ? TEMP_KDF_ITERATIONS : KDF_ITERATIONS;
    const salt = toBase64Url(randomBytes(16));
    const key = await deriveKey(password, salt, iterations, kind);
    return { id, kind, salt, iterations, key: toBase64Url(key) };
}

async function hmac(keyBytes, message) {
    const key = await subtle().importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await subtle().sign('HMAC', key, encoder.encode(message)));
}

/** 从 SDP 中取出 DTLS 证书指纹（规范化为小写算法名 + 大写十六进制，去重后用 , 连接） */
export function sdpFingerprint(sdp) {
    const found = [];
    for (const line of String(sdp || '').split(/\r?\n/)) {
        const match = /^a=fingerprint:(\S+)\s+([0-9A-Fa-f:]+)\s*$/.exec(line.trim());
        if (match) {
            const value = `${match[1].toLowerCase()} ${match[2].toUpperCase()}`;
            if (!found.includes(value)) found.push(value);
        }
    }
    if (!found.length) throw new Error('连接信息中缺少加密指纹');
    return found.join(',');
}

/** 按角色把“本机 / 对方”的指纹对应到 controller / controlled */
export function fingerprintPair(localFingerprint, remoteFingerprint, role) {
    return role === 'controller'
        ? { controllerFingerprint: localFingerprint, controlledFingerprint: remoteFingerprint }
        : { controllerFingerprint: remoteFingerprint, controlledFingerprint: localFingerprint };
}

function transcript(role, entryId, { controllerFingerprint, controlledFingerprint, serverNonce, clientNonce }) {
    return `uremote-auth-v1|${role}|${entryId}|${controllerFingerprint}|${controlledFingerprint}|${serverNonce}|${clientNonce}`;
}

/** 被控端：根据当前启用的密码发起挑战 */
export function createChallenge(verifiers) {
    if (!Array.isArray(verifiers) || !verifiers.length) throw new Error('没有可用的密码');
    return {
        serverNonce: toBase64Url(randomBytes(16)),
        entries: verifiers.slice(0, MAX_ENTRIES).map(({ id, kind, salt, iterations }) => ({ id, kind, salt, iterations }))
    };
}

function validChallenge(challenge) {
    return challenge && typeof challenge.serverNonce === 'string' && Array.isArray(challenge.entries)
        && challenge.entries.length > 0 && challenge.entries.length <= MAX_ENTRIES
        && challenge.entries.every((entry) => entry && typeof entry.id === 'string' && entry.id.length <= 32
            && (entry.kind === 'temp' || entry.kind === 'fixed') && typeof entry.salt === 'string');
}

/**
 * 控制端：对挑战中的每种密码计算证明。
 * @param {{controllerFingerprint, controlledFingerprint}} fingerprints
 */
export async function answerChallenge(password, challenge, fingerprints) {
    if (!validChallenge(challenge)) throw new Error('对方的验证请求格式不正确');
    const clientNonce = toBase64Url(randomBytes(16));
    const context = { ...fingerprints, serverNonce: challenge.serverNonce, clientNonce };
    const keys = new Map();
    const proofs = [];
    // 各项并行计算（PBKDF2 在浏览器里多线程执行，手机上连接更快）；明显不可能匹配的“无密码请求”项跳过
    const entries = challenge.entries.filter((entry) => entry.id !== 'request' || password === REQUEST_PASSWORD);
    const results = await Promise.all(
        entries.map(async (entry) => {
            const key = await deriveKey(password, entry.salt, entry.iterations, entry.kind);
            return { id: entry.id, key, proof: toBase64Url(await hmac(key, transcript('controller', entry.id, context))) };
        })
    );
    for (const r of results) {
        keys.set(r.id, r.key);
        proofs.push({ id: r.id, proof: r.proof });
    }
    return {
        answer: { clientNonce, proofs },
        /** 校验被控端返回的证明，确认对方也知道密码（防止连到冒充的被控端） */
        async verifyServerProof(result) {
            const key = result && keys.get(result.id);
            if (!key || typeof result.serverProof !== 'string') return false;
            const expected = await hmac(key, transcript('controlled', result.id, context));
            try {
                return equalBytes(expected, fromBase64Url(result.serverProof));
            } catch {
                return false;
            }
        }
    };
}

/**
 * 被控端：校验控制端的证明。通过时返回匹配的密码 id 与自己的证明。
 * @returns {Promise<{ok: false} | {ok: true, id: string, kind: string, serverProof: string}>}
 */
export async function verifyAnswer(verifiers, challenge, answer, fingerprints) {
    if (!answer || typeof answer.clientNonce !== 'string' || !Array.isArray(answer.proofs) || answer.proofs.length > MAX_ENTRIES) {
        return { ok: false };
    }
    const context = { ...fingerprints, serverNonce: challenge.serverNonce, clientNonce: answer.clientNonce };
    // 公开类口令（无密码请求、演示、扫码、共享）先验：否则攻击者可在一个答案里同时放“固定密码的猜测”和一个公开口令，
    // 猜错时落到公开口令（不计错误次数），猜对时返回固定密码——等于绕过错误锁定无限猜密码
    const isPublic = (id) => id === 'request' || id === 'broadcast' || id === 'scan' || String(id).startsWith('share:');
    const ordered = [...verifiers].sort((a, b) => Number(isPublic(b.id)) - Number(isPublic(a.id)));
    for (const verifier of ordered) {
        if (!challenge.entries.some((entry) => entry.id === verifier.id)) continue;
        const provided = answer.proofs.find((item) => item && item.id === verifier.id);
        if (!provided || typeof provided.proof !== 'string') continue;
        let proofBytes;
        try {
            proofBytes = fromBase64Url(provided.proof);
        } catch {
            continue;
        }
        const key = fromBase64Url(verifier.key);
        const expected = await hmac(key, transcript('controller', verifier.id, context));
        if (!equalBytes(expected, proofBytes)) continue;
        const serverProof = toBase64Url(await hmac(key, transcript('controlled', verifier.id, context)));
        return { ok: true, id: verifier.id, kind: verifier.kind, serverProof };
    }
    return { ok: false };
}
