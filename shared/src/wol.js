// 网络唤醒（WOL）：魔术包 = 6 个 0xFF + 目标网卡 MAC 重复 16 次；只在同一网段内广播有效

export function normalizeMac(mac) {
    const hex = String(mac || '').toLowerCase().replace(/[^0-9a-f]/g, '');
    if (hex.length !== 12 || hex === '000000000000' || hex === 'ffffffffffff') return '';
    return hex.match(/../g).join(':');
}

export function magicPacket(mac) {
    const hex = normalizeMac(mac).replace(/:/g, '');
    if (!hex) throw new Error('网卡地址无效');
    const bytes = new Uint8Array(6 + 16 * 6).fill(0xff);
    for (let i = 0; i < 16; i++) for (let j = 0; j < 6; j++) bytes[6 + i * 6 + j] = parseInt(hex.slice(j * 2, j * 2 + 2), 16);
    return bytes;
}

function ipToInt(ip) {
    const parts = String(ip).split('.').map(Number);
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
    return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function intToIp(n) {
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** 网段（网络地址/掩码位数）与广播地址 */
export function subnetOf(address, netmask) {
    const ip = ipToInt(address);
    const mask = ipToInt(netmask);
    if (ip === null || mask === null || mask === 0) return null;
    const network = (ip & mask) >>> 0;
    const bits = mask.toString(2).replace(/0/g, '').length;
    return { subnet: `${intToIp(network)}/${bits}`, broadcast: intToIp((network | (~mask >>> 0)) >>> 0) };
}
