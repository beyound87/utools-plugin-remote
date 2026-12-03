<script setup>
import { t as tr } from '@uremote/shared/i18n';
// 键鼠共享细条：贴在本机屏幕边缘的无边框小窗。鼠标碰到（或点一下）就锁定指针，
// 之后的鼠标、滚轮、键盘都换算成对方屏幕上的操作，经主窗口转给远程会话窗口发出去。
// 用浏览器的指针锁定，按 Esc 一定能退出，不会锁死本机键鼠。
import { ref, onMounted, onBeforeUnmount } from 'vue';
import { isKnownKey } from '@uremote/shared/keymap';
import { coalesce } from '@uremote/shared/input';

const child = window.child;
const strip = ref(null);
const locked = ref(false);
let cfg = { edge: 'right', width: 1920, height: 1080 };
let cursor = [0, 0.5];
let armed = true; // 回到本机后，鼠标离开细条才能再次进入
let queue = [];
let frame = 0;
const pressedKeys = new Set();
const pressedButtons = new Set();
const LINE = 40;

function flush() {
    frame = 0;
    if (!queue.length) return;
    const batch = coalesce(queue);
    queue = [];
    child?.send('share-input', batch);
}
function push(...events) {
    queue.push(...events);
    if (!frame) frame = requestAnimationFrame(flush);
}
function pushNow(...events) {
    queue.push(...events);
    cancelAnimationFrame(frame);
    flush();
}
const clamp = (v) => Math.min(1, Math.max(0, v));

function enter(event) {
    if (!armed || locked.value) return;
    // 从细条的哪个位置进入：对方屏幕上从相对的那条边、对应的位置出现
    const along = cfg.edge === 'top' || cfg.edge === 'bottom' ? event.clientX / Math.max(1, window.innerWidth) : event.clientY / Math.max(1, window.innerHeight);
    const pos = 0.15 + 0.7 * clamp(along); // 细条占屏幕边长的 15%~85%
    cursor = cfg.edge === 'left' ? [1, pos] : cfg.edge === 'top' ? [pos, 1] : cfg.edge === 'bottom' ? [pos, 0] : [0, pos];
    strip.value?.requestPointerLock?.()?.catch?.(() => {});
}
function releaseAll() {
    const events = [...pressedKeys].map((c) => ['ku', c]).concat([...pressedButtons].map((b) => ['u', b]));
    pressedKeys.clear();
    pressedButtons.clear();
    if (events.length) pushNow(...events);
}
function exitToLocal() {
    armed = false;
    releaseAll();
    document.exitPointerLock?.();
}
function onMove(event) {
    if (!locked.value) return;
    const nx = cursor[0] + event.movementX / Math.max(1, cfg.width);
    const ny = cursor[1] + event.movementY / Math.max(1, cfg.height);
    // 越过进入的那条边：回到本机
    if ((cfg.edge === 'right' && nx < 0) || (cfg.edge === 'left' && nx > 1) || (cfg.edge === 'top' && ny > 1) || (cfg.edge === 'bottom' && ny < 0)) return exitToLocal();
    cursor = [clamp(nx), clamp(ny)];
    push(['m', cursor[0], cursor[1]]);
}
function onDown(event) {
    if (!locked.value) return;
    event.preventDefault();
    if (event.button >= 0 && event.button <= 4) {
        pressedButtons.add(event.button);
        pushNow(['m', cursor[0], cursor[1]], ['d', event.button]);
    }
}
function onUp(event) {
    if (!locked.value) return;
    event.preventDefault();
    if (pressedButtons.delete(event.button)) pushNow(['u', event.button]);
}
function onWheel(event) {
    if (!locked.value) return;
    event.preventDefault();
    const f = event.deltaMode === 1 ? LINE : event.deltaMode === 2 ? 800 : 1;
    push(['w', event.deltaX * f, event.deltaY * f]);
}
function onKeyDown(event) {
    if (!locked.value || !isKnownKey(event.code)) return;
    event.preventDefault();
    pressedKeys.add(event.code);
    pushNow(['kd', event.code]);
}
function onKeyUp(event) {
    if (!pressedKeys.has(event.code)) return;
    event.preventDefault();
    pressedKeys.delete(event.code);
    pushNow(['ku', event.code]);
}
function onLockChange() {
    locked.value = document.pointerLockElement === strip.value;
    if (!locked.value) releaseAll(); // 按 Esc 退出时同样抬起所有按键
    child?.send('share-state', locked.value);
}
function stop() {
    releaseAll();
    child?.send('share-stop');
}

onMounted(() => {
    child?.onInit((init) => {
        if (['right', 'left', 'top', 'bottom'].includes(init.edge)) cfg.edge = init.edge;
        if (Number.isFinite(init.width) && init.width > 100) cfg.width = init.width;
        if (Number.isFinite(init.height) && init.height > 100) cfg.height = init.height;
    });
    child?.onMessage((m) => m?.type === 'dims' && Number.isFinite(m.width) && ((cfg.width = m.width), (cfg.height = m.height)));
    document.addEventListener('pointerlockchange', onLockChange);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', releaseAll);
});
onBeforeUnmount(() => {
    releaseAll();
    document.removeEventListener('pointerlockchange', onLockChange);
});
</script>

<template>
    <div
        ref="strip"
        class="strip"
        :class="{ on: locked }"
        :title="tr('鼠标移到这里（或点一下）进入对方电脑；Esc 或把鼠标移回来回到本机；右键退出键鼠共享')"
        @mouseenter="enter"
        @mouseleave="armed = true"
        @click="(armed = true), enter($event)"
        @contextmenu.prevent="stop"
        @pointermove="onMove"
        @pointerdown="onDown"
        @pointerup="onUp"
        @wheel="onWheel"
    ></div>
</template>

<style>
html:has(body[data-page='sharebar']), body[data-page='sharebar'], body[data-page='sharebar'] #app { height: 100%; margin: 0; background: transparent !important; overflow: hidden; }
</style>
<style scoped>
.strip { position: fixed; inset: 0; background: var(--accent, #4f46e5); opacity: 0.55; cursor: pointer; }
.strip:hover, .strip.on { opacity: 1; }
</style>
