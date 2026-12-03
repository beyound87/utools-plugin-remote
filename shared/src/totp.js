// 动态验证码（TOTP，RFC 6238，与微软 / 谷歌身份验证器、1Password 等通用）：30 秒一换的 6 位数字。
// 用于“二次验证”：固定密码或我的设备免密连接本机时，还要输入手机上的动态码。
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes) {
    let bits = 0;
    let value = 0;
    let out = '';
    for (const b of bytes) {
        value = (value << 8) | b;
        bits += 8;
        while (bits >= 5) {
            out += ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
    return out;
}

export function base32Decode(text) {
    const clean = String(text || '').toUpperCase().replace(/[\s=-]/g, '');
    let bits = 0;
    let value = 0;
    const out = [];
    for (const ch of clean) {
        const idx = ALPHABET.indexOf(ch);
        if (idx < 0) throw new Error('密钥格式不对');
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return new Uint8Array(out);
}

/** 新密钥：20 字节随机数（base32 共 32 个字符） */
export function newTotpSecret() {
    return base32Encode(crypto.getRandomValues(new Uint8Array(20)));
}

async function hotp(secretBytes, counter, digits = 6) {
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    view.setUint32(0, Math.floor(counter / 2 ** 32));
    view.setUint32(4, counter >>> 0);
    const key = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf));
    const offset = mac[mac.length - 1] & 15;
    const code = ((mac[offset] & 127) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
    return String(code % 10 ** digits).padStart(digits, '0');
}

export async function totpCode(secret, now = Date.now(), digits = 6) {
    return hotp(typeof secret === 'string' ? base32Decode(secret) : secret, Math.floor(now / 30000), digits);
}

/** 校验动态码：允许前后各差一个时间片（手机时间略有偏差）；同一个码只能用一次由调用方记录 */
export async function verifyTotp(secret, code, now = Date.now(), window = 1) {
    const value = String(code || '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(value)) return false;
    const bytes = base32Decode(secret);
    const step = Math.floor(now / 30000);
    for (let i = -window; i <= window; i++) {
        if ((await hotp(bytes, step + i)) === value) return step + i;
    }
    return false;
}

/** 身份验证器扫码用的地址 */
export function otpauthUrl(secret, account, issuer = 'uRemote') {
    const label = encodeURIComponent(`${issuer}:${account}`);
    return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
