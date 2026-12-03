<script setup>
// 白板标注：透明、鼠标可穿透的置顶层，显示控制端画在本机屏幕上的笔迹（不进入远程画面）
import { ref, onMounted, onBeforeUnmount } from 'vue';
import { drawInk, LASER_MS } from '@uremote/shared/ink';

const canvas = ref(null);
const strokes = new Map(); // id → { color, w, pts: [[x, y]] }（坐标为 0~1）
let ctx = null;

function resize() {
    const el = canvas.value;
    if (!el) return;
    const dpr = window.devicePixelRatio || 1;
    el.width = Math.round(window.innerWidth * dpr);
    el.height = Math.round(window.innerHeight * dpr);
    ctx = el.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    redraw();
}

function drawStroke(s) {
    if (ctx) drawInk(ctx, s, window.innerWidth, window.innerHeight, s.w);
}

function redraw() {
    if (!ctx) return;
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    for (const s of strokes.values()) drawStroke(s);
}

function onMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.op === 'stroke') {
        const s = strokes.get(message.id) || { color: message.color, w: message.w, shape: message.shape, pts: [] };
        if (message.shape === 'text') s.text = message.text;
        if (message.shape === 'arrow' || message.shape === 'rect' || message.shape === 'text') s.pts = message.pts; // 形状、文字：整体替换
        else s.pts.push(...message.pts);
        s.at = Date.now();
        strokes.set(message.id, s);
        if (strokes.size > 300) strokes.delete(strokes.keys().next().value);
        redraw();
    } else if (message.op === 'undo') {
        const last = [...strokes.entries()].reverse().find(([, s]) => s.shape !== 'laser')?.[0];
        if (last != null) strokes.delete(last);
        redraw();
    } else if (message.op === 'clear') {
        strokes.clear();
        redraw();
    }
}

let laserTimer = null;
onMounted(() => {
    // 激光笔笔迹停笔后自动消失
    laserTimer = setInterval(() => {
        let changed = false;
        for (const [id, s] of strokes) if (s.shape === 'laser' && Date.now() - s.at > LASER_MS) changed = strokes.delete(id) || changed;
        if (changed) redraw();
    }, 150);
    resize();
    window.addEventListener('resize', resize);
    window.child?.onMessage(onMessage);
});
onBeforeUnmount(() => {
    window.removeEventListener('resize', resize);
    clearInterval(laserTimer);
});
</script>

<template>
    <canvas ref="canvas" class="ink"></canvas>
</template>

<style>
/* 只作用于本窗口：整页透明 */
html:has(body[data-page='annotate']), body[data-page='annotate'], body[data-page='annotate'] #app { height: 100%; margin: 0; background: transparent !important; overflow: hidden; }
</style>
<style scoped>
.ink { position: fixed; inset: 0; width: 100vw; height: 100vh; pointer-events: none; }
</style>
