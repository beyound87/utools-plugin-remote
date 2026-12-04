<script setup>
import { t as tr } from '@uremote/shared/i18n';
// 超级桌面的程序窗口：远程窗口经本机回环转来同一路画面，这里只显示对方某个程序窗口那一块；键鼠操作转回远程窗口发给对方
import { ref, shallowRef, reactive, onMounted, onBeforeUnmount } from 'vue';
import ScreenCrop from '@uremote/shared/ui/ScreenCrop.vue';
import { createLoopbackReceiver } from '@uremote/shared/loopback';

const child = window.child || null;
const win = window;
const stream = shallowRef(null);
const rect = ref({ x: 0, y: 0, w: 1, h: 1 });
const cfg = reactive({ enabled: true, cursor: 'default', prefs: {} });
const validRect = (r) => r && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(r[k])) && r.w > 0 && r.h > 0;
let rx = null;
const post = (m) => child?.send('app', m);
const remote = { sendInput: (batch) => Array.isArray(batch) && post({ t: 'input', batch }) };
const onFocus = () => post({ t: 'focus' });

onMounted(() => {
    child?.onInit((init) => {
        document.title = typeof init.title === 'string' ? init.title : 'uRemote';
        if (validRect(init.rect)) rect.value = init.rect;
        if (init.cfg && typeof init.cfg === 'object') Object.assign(cfg, init.cfg);
        rx = createLoopbackReceiver(post, (s) => (stream.value = s));
        post({ t: 'ready' });
    });
    child?.onMessage((m) => {
        if (!m || typeof m !== 'object') return;
        if (m.t === 'rect' && validRect(m.rect)) rect.value = m.rect;
        else if (m.t === 'cfg' && m.cfg && typeof m.cfg === 'object') Object.assign(cfg, m.cfg);
        else if (m.t === 'title' && typeof m.title === 'string') document.title = m.title;
        else rx?.onMessage(m).catch(() => {});
    });
    window.addEventListener('focus', onFocus);
});
onBeforeUnmount(() => {
    window.removeEventListener('focus', onFocus);
    rx?.close();
});
</script>

<template>
    <ScreenCrop v-if="stream" :key="stream.id" :stream="stream" :rect="rect" :remote="remote" :win="win" :enabled="() => cfg.enabled" :prefs="() => cfg.prefs" :cursor="cfg.cursor" />
    <div v-else class="aw-wait">{{ tr('正在打开…') }}</div>
</template>

<style>
body[data-page='appwin'] { margin: 0; background: #000; overflow: hidden; }
.aw-wait { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; color: rgba(255, 255, 255, 0.6); font-size: 13px; }
</style>
