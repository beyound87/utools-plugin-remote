<script setup>
// 独立窗口里的一块屏：共用同一路远程画面，只显示这块屏，键鼠输入照常发给对方
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { attachInput } from '../src/pointer.js';
import { cropStyle } from './screenCrop.js';

const props = defineProps({
    stream: { type: Object, default: null },
    rect: { type: Object, required: true }, // 0~1，目标屏在合成画面中的位置
    remote: { type: Object, required: true },
    win: { type: Object, required: true }, // 所在的弹出窗口（键盘事件、帧调度、尺寸都以它为准）
    enabled: { type: Function, default: () => true },
    prefs: { type: Function, default: () => ({}) },
    cursor: { type: String, default: 'default' }
});
const box = ref(null);
const video = ref(null);
const size = ref({ w: 0, h: 0 });
const vsize = ref({ w: 0, h: 0 });
const style = computed(() => cropStyle(size.value, vsize.value, props.rect));
let input = null;
let observer = null;
function measure() {
    if (box.value) size.value = { w: box.value.clientWidth, h: box.value.clientHeight };
}
function onMeta() {
    if (video.value) vsize.value = { w: video.value.videoWidth, h: video.value.videoHeight };
}
onMounted(() => {
    if (video.value && props.stream) {
        video.value.srcObject = props.stream;
        video.value.play?.().catch(() => {});
    }
    measure();
    props.win.addEventListener('resize', measure);
    const RO = props.win.ResizeObserver || globalThis.ResizeObserver;
    if (RO && box.value) {
        observer = new RO(measure);
        observer.observe(box.value);
    }
    input = attachInput(video.value, {
        send: (batch) => props.remote.sendInput(batch),
        enabled: () => props.enabled(),
        prefs: props.prefs,
        keyTarget: props.win,
        raf: (cb) => props.win.requestAnimationFrame(cb), // 主窗口最小化时它的帧调度会暂停，用本窗口的
        caf: (id) => props.win.cancelAnimationFrame(id)
    });
});
onBeforeUnmount(() => {
    props.win.removeEventListener('resize', measure);
    observer?.disconnect();
    input?.dispose();
    if (video.value) video.value.srcObject = null;
});
</script>

<template>
    <div ref="box" class="sc-box">
        <video ref="video" class="sc-video" :class="'cursor-' + cursor" :style="style || { visibility: 'hidden' }" autoplay playsinline muted @loadedmetadata="onMeta" @resize="onMeta"></video>
    </div>
</template>

<style scoped>
.sc-box { position: fixed; inset: 0; overflow: hidden; background: #000; }
.sc-video { display: block; outline: none; }
.sc-video.cursor-none { cursor: none; }
.sc-video.cursor-dot { cursor: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><circle cx='5' cy='5' r='3' fill='%23ffffff' stroke='%23000000' stroke-width='1'/></svg>") 5 5, crosshair; }
</style>
