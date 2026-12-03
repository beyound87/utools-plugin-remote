// IP 白名单（参考 RustDesk）：只允许这些 IP / 网段经互联网连接本机。
// 每行一个 IPv4 地址或 CIDR 网段，也可用空格、逗号分隔；留空表示不限制。

function toNum(value) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(value || '').trim());
    if (!m || m.slice(1).some((x) => Number(x) > 255)) return null;
    return m.slice(1).reduce((n, x) => n * 256 + Number(x), 0);
}

/** 私网 / 本机 / 链路本地地址（局域网直连的来源） */
export function isPrivateIp(ip) {
    const v = String(ip || '').replace(/^::ffff:/i, '');
    return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.)/.test(v) || /^(fe80:|fd|fc|::1$)/i.test(v);
}

export function parseIpRules(text) {
    return String(text || '')
        .split(/[\s,;，；]+/)
        .map((r) => r.trim())
        .filter(Boolean);
}

/** 规则是否写得对（设置页提示用） */
export function invalidIpRules(text) {
    return parseIpRules(text).filter((rule) => {
        const [base, bits] = rule.split('/');
        return toNum(base) === null || (bits !== undefined && !(/^\d{1,2}$/.test(bits) && Number(bits) <= 32));
    });
}

/** 列表为空时不限制；对方 IP 未知或不在列表里时拒绝 */
export function ipAllowed(ip, text) {
    const rules = parseIpRules(text);
    if (!rules.length) return true;
    const addr = toNum(String(ip || '').replace(/^::ffff:/i, ''));
    if (addr === null) return false;
    return rules.some((rule) => {
        const [base, bitsText] = rule.split('/');
        const net = toNum(base);
        const bits = bitsText === undefined ? 32 : Number(bitsText);
        if (net === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
        const size = 2 ** (32 - bits);
        return Math.floor(addr / size) === Math.floor(net / size);
    });
}
