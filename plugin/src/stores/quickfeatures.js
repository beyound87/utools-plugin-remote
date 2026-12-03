// uTools 快捷指令：把“我的设备”和地址簿里的设备注册成搜索框指令，
// 在 uTools 里直接输入“远程 设备名”回车即可连接（不用先打开插件再找设备）。
import { watch } from 'vue';
import { ut } from '@/platform';
import { myDevices } from '@/stores/mydevices';
import { book } from '@/stores/addressbook';
import { device } from '@/stores/device';
import { formatDeviceCode } from '@uremote/shared/identity';

const PREFIX = 'conn-';
const MAX_FEATURES = 40;

function wanted() {
    const out = new Map();
    for (const d of myDevices.list) if (d.code !== device.code) out.set(d.code, d.name || formatDeviceCode(d.code));
    for (const item of book.items) if (!out.has(item.code)) out.set(item.code, item.name || formatDeviceCode(item.code));
    return [...out].slice(0, MAX_FEATURES);
}

let hadAny = false;
function sync() {
    if (!ut?.setFeature || !ut?.getFeatures) return;
    try {
        const want = wanted();
        if (!want.length && !hadAny) return; // 列表还没加载好：不动已有指令（加载过之后清空了，就删掉旧指令）
        if (want.length) hadAny = true;
        const codes = new Set(want.map(([code]) => PREFIX + code));
        // 删除已不在列表里的旧指令
        for (const f of ut.getFeatures() || []) if (f.code?.startsWith(PREFIX) && !codes.has(f.code)) ut.removeFeature(f.code);
        for (const [code, name] of want) {
            const label = String(name).replace(/[\r\n]/g, ' ').slice(0, 30);
            ut.setFeature({ code: PREFIX + code, explain: `远程连接「${label}」`, cmds: [`远程 ${label}`, `远程${label}`, `uRemote ${label}`] });
        }
    } catch {
        /* 旧版 uTools 不支持动态指令 */
    }
}

let timer = null;
export function startQuickFeatures() {
    watch(
        () => [myDevices.list.map((d) => d.code + d.name).join(), book.items.map((i) => i.code + i.name).join(), device.code],
        () => {
            clearTimeout(timer);
            timer = setTimeout(sync, 1500);
        },
        { immediate: true }
    );
}

/** 从快捷指令进入：返回要连接的设备码（不是快捷指令时返回空） */
export function codeFromFeature(featureCode) {
    return typeof featureCode === 'string' && featureCode.startsWith(PREFIX) ? featureCode.slice(PREFIX.length) : '';
}
