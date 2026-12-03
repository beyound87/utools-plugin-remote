<script setup>
import { t as tr } from '@uremote/shared/i18n';
// 被控端：显示对方投过来的画面（盖在主窗口上，可全屏、可关闭）
import { ref, watch, onMounted, nextTick } from 'vue';
import { controlled, castTrack } from '@/engine/controlled';

const video = ref(null);
const hidden = ref(false);
// 收起后再打开：视频元素是重新创建的，要重新挂上画面
watch(hidden, (h) => !h && nextTick(() => attach()));

function attach() {
    const track = castTrack();
    if (video.value && track) {
        video.value.srcObject = new MediaStream([track]);
        video.value.play?.().catch(() => {});
    }
}
onMounted(attach);
watch(() => controlled.cast, (value) => {
    hidden.value = false;
    if (value) setTimeout(attach);
});

function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else video.value?.parentElement?.requestFullscreen?.();
}
</script>

<template>
    <div v-if="controlled.cast && !hidden" class="cast">
        <video ref="video" autoplay playsinline muted></video>
        <div class="bar">
            <span class="grow">{{ controlled.cast.name }} {{ tr('正在给你投屏') }}</span>
            <button class="btn sm" @click="fullscreen">{{ tr('全屏') }}</button>
            <button class="btn sm" @click="hidden = true">{{ tr('收起') }}</button>
        </div>
    </div>
    <button v-else-if="controlled.cast" class="reopen btn primary sm" @click="hidden = false">{{ tr('查看对方的投屏') }}</button>
</template>

<style scoped>
.cast { position: fixed; inset: 0; z-index: 45; background: #000; display: flex; flex-direction: column; }
.cast video { flex: 1; min-height: 0; width: 100%; object-fit: contain; }
.bar { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: rgba(20, 20, 30, 0.92); color: #fff; font-size: 13px; }
.reopen { position: fixed; left: 12px; bottom: 12px; z-index: 45; }
</style>
