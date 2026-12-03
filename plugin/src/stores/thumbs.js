// 设备画面缩略图（参考 UU 远程首页的桌面预览）：远程时定期保存一张小图，首页设备卡片与详情显示“上次看到的桌面”。
// 只存在本机（不同步），每台最多一张，最多保存 40 台。
import { reactive } from 'vue';
import { local } from '@/platform';
import { isDeviceCode } from '@uremote/shared/identity';

const FILE = 'thumbs.json';
const MAX = 40;
const MAX_BYTES = 80000;

function load() {
    try {
        const data = local.read(FILE) || {};
        const out = {};
        for (const [code, v] of Object.entries(data)) if (isDeviceCode(code) && v && typeof v.img === 'string' && v.img.startsWith('data:image/jpeg;base64,')) out[code] = { img: v.img, at: Number(v.at) || 0 };
        return out;
    } catch {
        return {};
    }
}

export const thumbs = reactive(load());
let timer = null;

function persist() {
    clearTimeout(timer);
    timer = setTimeout(() => {
        try {
            // 超出本机文件上限（2MB）时从最旧的开始删
            const total = () => Object.values(thumbs).reduce((n, v) => n + v.img.length + 64, 0);
            const byAge = Object.keys(thumbs).sort((a, b) => thumbs[a].at - thumbs[b].at);
            while (byAge.length && total() > 1800000) delete thumbs[byAge.shift()];
            local.write(FILE, { ...thumbs });
        } catch {
            /* 忽略 */
        }
    }, 1000);
}

export function removeThumb(code) {
    if (!thumbs[code]) return;
    delete thumbs[code];
    persist();
}

export function saveThumb(code, img) {
    if (!isDeviceCode(code) || typeof img !== 'string' || !img.startsWith('data:image/jpeg;base64,') || img.length > MAX_BYTES) return;
    thumbs[code] = { img, at: Date.now() };
    const codes = Object.keys(thumbs).sort((a, b) => thumbs[b].at - thumbs[a].at);
    for (const c of codes.slice(MAX)) delete thumbs[c];
    persist();
}
