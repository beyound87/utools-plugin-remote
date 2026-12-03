// 生成占位图标（圆角渐变底 + 白色显示器轮廓）。正式图标在界面原型确认后替换。
// 用法：node scripts/gen-icons.mjs
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

function crc32(buf) {
    let c = ~0;
    for (const byte of buf) {
        c ^= byte;
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
}

function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
}

function png(size) {
    const raw = Buffer.alloc((size * 4 + 1) * size);
    const r = size * 0.22; // 圆角半径
    const inside = (x, y, x0, y0, x1, y1) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
    for (let y = 0; y < size; y++) {
        raw[y * (size * 4 + 1)] = 0;
        for (let x = 0; x < size; x++) {
            const i = y * (size * 4 + 1) + 1 + x * 4;
            // 圆角矩形遮罩
            const cx = Math.min(Math.max(x, r), size - 1 - r);
            const cy = Math.min(Math.max(y, r), size - 1 - r);
            const outside = (x - cx) ** 2 + (y - cy) ** 2 > r * r;
            if (outside) continue;
            // 靛蓝到紫的对角渐变
            const t = (x + y) / (2 * size);
            let R = Math.round(79 + (124 - 79) * t);
            let G = Math.round(70 + (58 - 70) * t);
            let B = Math.round(229 + (237 - 229) * t);
            // 白色显示器：屏幕边框 + 底座
            const s = size;
            const frame = inside(x, y, s * 0.22, s * 0.26, s * 0.78, s * 0.64) && !inside(x, y, s * 0.27, s * 0.31, s * 0.73, s * 0.59);
            const stand = inside(x, y, s * 0.46, s * 0.64, s * 0.54, s * 0.72) || inside(x, y, s * 0.36, s * 0.72, s * 0.64, s * 0.76);
            // 屏幕内的光标三角（代表远程控制）
            const px = x - s * 0.44;
            const py = y - s * 0.36;
            const cursor = px >= 0 && py >= 0 && py <= s * 0.18 && px <= py * 0.62;
            if (frame || stand || cursor) R = G = B = 255;
            raw[i] = R;
            raw[i + 1] = G;
            raw[i + 2] = B;
            raw[i + 3] = 255;
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; // 位深
    ihdr[9] = 6; // RGBA
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0))
    ]);
}

writeFileSync(new URL('../plugin/public/logo.png', import.meta.url), png(256));
writeFileSync(new URL('../web/public/icon-192.png', import.meta.url), png(192));
writeFileSync(new URL('../web/public/icon-512.png', import.meta.url), png(512));
console.log('icons written');
