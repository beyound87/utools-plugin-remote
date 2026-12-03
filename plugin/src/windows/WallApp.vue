<script setup>
import { t as tr } from '@uremote/shared/i18n';
// 屏幕墙：同时以低帧率查看多台“我的设备”的画面（只看不操作），点某一台打开完整远程窗口
import { shallowRef, computed, onMounted, onBeforeUnmount, isRef } from 'vue';
import { useRemoteSession, ROUTE_TEXT } from '@uremote/shared/ui/useRemoteSession.js';
import { applyAppearance } from '@uremote/shared/theme';

const child = window.child;
// 普通对象 + shallowRef：避免会话对象被深度代理（其中的画面流 ref 会被自动解包）
const tiles = shallowRef([]); // { code, name, remote, el }
const streamOf = (t) => (isRef(t.remote.stream) ? t.remote.stream.value : t.remote.stream);
const columns = computed(() => (tiles.value.length <= 1 ? 1 : tiles.value.length <= 4 ? 2 : 3));
const WALL_FPS = 5;

function stageText(t) {
    const s = t.remote.state;
    if (s.stage === 'connected') return [ROUTE_TEXT[s.stats?.route] || '', s.stats?.fps != null ? `${s.stats.fps} 帧` : ''].filter(Boolean).join(' · ');
    if (s.stage === 'failed' || s.stage === 'ended') return s.message || '未连接';
    return s.message || '连接中…';
}

function bindVideo(t, el) {
    if (!el || t.el === el) return;
    t.el = el;
    const stream = streamOf(t);
    if (stream) el.srcObject = stream;
}

onMounted(() => {
    child?.onInit((init) => {
        applyAppearance(init.appearance, Boolean(init.systemDark));
        document.title = '屏幕墙 - uRemote';
        const list = Array.isArray(init.devices) ? init.devices.slice(0, 9) : [];
        tiles.value = list.map((d) => {
            const remote = useRemoteSession({ tier: init.tier, fpsCap: WALL_FPS, monitor: true, extraIceServers: () => init.extraIceServers || [] });
            return { code: d.code, name: d.name, remote, el: null, stop: null };
        });
        for (const t of tiles.value) {
            // 画面到达后挂到对应的格子上
            let failedAt = 0;
            const stop = setInterval(() => {
                const stream = streamOf(t);
                if (stream && t.el && t.el.srcObject !== stream) t.el.srcObject = stream;
                // 断开后 15 秒自动重连
                const stage = t.remote.state.stage;
                if (stage === 'failed') {
                    if (!failedAt) failedAt = Date.now();
                    else if (Date.now() - failedAt > 15000 && t.remote.state.canRetry) {
                        failedAt = 0;
                        t.remote.reconnect();
                    }
                } else failedAt = 0;
            }, 500);
            t.stop = stop;
            t.remote.connect({ signalUrl: init.signalUrl, code: t.code, password: init.password, identity: init.identity || null, name: init.name || '', prefs: { preset: 'smooth' } });
        }
    });
});

onBeforeUnmount(() => {
    for (const t of tiles.value) {
        clearInterval(t.stop);
        t.remote.disconnect();
    }
});

function open(t) {
    child?.send('open', t.code);
}
function retry(t) {
    t.remote.reconnect();
}
</script>

<template>
    <main class="wall" :style="{ gridTemplateColumns: `repeat(${columns}, 1fr)` }">
        <section v-for="t in tiles" :key="t.code" class="tile">
            <video :ref="(el) => bindVideo(t, el)" autoplay playsinline muted></video>
            <div class="cap">
                <b class="ellipsis">{{ t.name || t.code }}</b>
                <span class="grow ellipsis">{{ stageText(t) }}</span>
                <button v-if="t.remote.state.stage === 'failed' || t.remote.state.stage === 'ended'" class="btn sm" @click="retry(t)">{{ tr('重试') }}</button>
                <button class="btn sm primary" @click="open(t)">{{ tr('远程控制') }}</button>
            </div>
        </section>
        <div v-if="!tiles.length" class="empty">{{ tr('没有可查看的设备') }}</div>
    </main>
</template>

<style>
html:has(body[data-page='wall']), body[data-page='wall'], body[data-page='wall'] #app { height: 100%; margin: 0; background: #0b0f17 !important; overflow: hidden; }
</style>
<style scoped>
.wall { height: 100vh; display: grid; gap: 6px; padding: 6px; box-sizing: border-box; grid-auto-rows: 1fr; }
.tile { position: relative; min-height: 0; background: #000; border-radius: var(--radius); overflow: hidden; display: flex; }
.tile video { width: 100%; height: 100%; object-fit: contain; }
.cap { position: absolute; left: 0; right: 0; bottom: 0; display: flex; align-items: center; gap: 8px; padding: 6px 8px; background: linear-gradient(transparent, rgba(0, 0, 0, 0.8)); color: #fff; font-size: 12px; }
.cap b { max-width: 40%; }
.grow { flex: 1; min-width: 0; color: rgba(255, 255, 255, 0.7); }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { color: #9ca3af; display: flex; align-items: center; justify-content: center; }
</style>
