// 同一局域网内的其他 uRemote 设备（UDP 组播发现，15 秒没有公告即视为离开）
import { reactive, watch } from 'vue';
import { svc } from '@/platform';
import { settings, displayName } from '@/stores/settings';
import { device } from '@/stores/device';
import { controlled } from '@/engine/controlled';

const EXPIRE_MS = 45000; // 对方 15 秒公告一次：错过两次才算离开
const MAX_PEERS = 50; // 防止局域网内伪造大量公告撑爆列表

export const lan = reactive({ peers: [], error: '' });
const seen = new Map(); // code → { code, name, address, at }
let timer = null;
let running = false;

function refresh() {
    const now = Date.now();
    for (const [code, peer] of seen) if (now - peer.at > EXPIRE_MS) seen.delete(code);
    const next = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.code.localeCompare(b.code));
    // 内容没变（只是收到了新的心跳时间）就不替换，免得首页每 5 秒整体重新渲染
    const sig = (list) => list.map((p) => [p.code, p.name, p.address, p.direct, p.os].join('|')).join(',');
    if (sig(next) !== sig(lan.peers)) lan.peers = next;
}

function self() {
    return { code: device.code || '', name: displayName(), direct: settings.lanDirect && controlled.lanDirectPort ? controlled.lanDirectPort : 0 };
}

function start() {
    if (running || !svc?.lan || !device.code) return;
    running = true;
    lan.error = '';
    try {
        svc.lan.start(
            self(),
            (peer) => {
                const isNew = !seen.has(peer.code);
                if (isNew && seen.size >= MAX_PEERS) return;
                lan.error = '';
                seen.set(peer.code, { code: peer.code, name: peer.name || '', address: peer.address || '', direct: peer.direct || 0, at: Date.now() });
                if (isNew) refresh();
            },
            (error) => (lan.error = error)
        );
    } catch (error) {
        lan.error = error.message;
        running = false;
        return;
    }
    timer = setInterval(refresh, 15000);
}

function stop() {
    if (!running) return;
    running = false;
    clearInterval(timer);
    svc?.lan?.stop();
    seen.clear();
    refresh();
}

/** 由主窗口在设备就绪后调用；跟随设置开关与本机名称、设备码变化 */
export function startLanDiscovery() {
    watch(
        () => [settings.lanDiscovery, device.code],
        ([enabled, code]) => (enabled && code ? start() : stop()),
        { immediate: true }
    );
    watch(
        () => [displayName(), device.code, settings.lanDirect, controlled.lanDirectPort],
        () => running && svc?.lan?.update(self())
    );
}
