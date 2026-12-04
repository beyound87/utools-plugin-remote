<script setup>
// 手机自定义按键（游戏、常用键）：屏幕上叠一层可拖动摆放的按键，按住 = 按下、松手 = 抬起，可多指同时按（如 W + Shift + 空格）
import { ref, watch, onBeforeUnmount } from 'vue';
import { t as tr } from '../src/i18n.js';

const props = defineProps({
    remote: { type: Object, required: true },
    active: { type: Boolean, default: true } // false：按键不可用（面板打开、断线等），按住的键全部抬起
});
const emit = defineEmits(['close']);

const STORE = 'uremote.keypad';
// 可添加的按键（KeyboardEvent.code → 显示文字）
const CHOICES = [
    ['KeyW', 'W'], ['KeyA', 'A'], ['KeyS', 'S'], ['KeyD', 'D'], ['KeyQ', 'Q'], ['KeyE', 'E'], ['KeyR', 'R'], ['KeyF', 'F'], ['KeyG', 'G'], ['KeyC', 'C'], ['KeyV', 'V'], ['KeyX', 'X'], ['KeyZ', 'Z'], ['KeyB', 'B'], ['KeyM', 'M'], ['KeyT', 'T'], ['KeyI', 'I'], ['KeyJ', 'J'], ['KeyK', 'K'], ['KeyL', 'L'],
    ['Digit1', '1'], ['Digit2', '2'], ['Digit3', '3'], ['Digit4', '4'], ['Digit5', '5'],
    ['Space', '空格'], ['ShiftLeft', 'Shift'], ['ControlLeft', 'Ctrl'], ['AltLeft', 'Alt'], ['Tab', 'Tab'], ['Escape', 'Esc'], ['Enter', '回车'], ['Backspace', '退格'],
    ['ArrowUp', '↑'], ['ArrowDown', '↓'], ['ArrowLeft', '←'], ['ArrowRight', '→'],
    ['F1', 'F1'], ['F2', 'F2'], ['F5', 'F5'], ['F11', 'F11']
];
const LABEL = Object.fromEntries(CHOICES);
// 默认布局：左下 WASD，右下空格 / Shift / 常用键（位置为屏幕宽高的百分比）
const DEFAULT = [
    { code: 'KeyW', x: 16, y: 50 }, { code: 'KeyA', x: 1, y: 70 }, { code: 'KeyS', x: 16, y: 70 }, { code: 'KeyD', x: 31, y: 70 },
    { code: 'Space', x: 74, y: 72 }, { code: 'ShiftLeft', x: 54, y: 72 }, { code: 'KeyE', x: 72, y: 50 }, { code: 'KeyR', x: 86, y: 50 }, { code: 'Escape', x: 1, y: 28 }
];

const PRESETS = [
    ['射击 / 动作', DEFAULT],
    ['MOBA', [{ code: 'KeyQ', x: 54, y: 70 }, { code: 'KeyW', x: 64, y: 55 }, { code: 'KeyE', x: 76, y: 45 }, { code: 'KeyR', x: 84, y: 64 }, { code: 'KeyD', x: 42, y: 66 }, { code: 'KeyF', x: 30, y: 66 }, { code: 'KeyB', x: 1, y: 70 }, { code: 'Tab', x: 1, y: 28 }, { code: 'Space', x: 16, y: 70 }]],
    ['方向键', [{ code: 'ArrowUp', x: 16, y: 55 }, { code: 'ArrowLeft', x: 1, y: 72 }, { code: 'ArrowDown', x: 16, y: 72 }, { code: 'ArrowRight', x: 31, y: 72 }, { code: 'KeyZ', x: 70, y: 72 }, { code: 'KeyX', x: 84, y: 60 }, { code: 'Enter', x: 84, y: 80 }, { code: 'Escape', x: 1, y: 28 }]],
    ['演示 / 看图', [{ code: 'ArrowLeft', x: 1, y: 72 }, { code: 'ArrowRight', x: 84, y: 72 }, { code: 'Space', x: 42, y: 80 }, { code: 'F5', x: 1, y: 28 }, { code: 'Escape', x: 84, y: 28 }]]
];
let presetIndex = 0;
function nextPreset() {
    presetIndex = (presetIndex + 1) % PRESETS.length;
    keys.value = PRESETS[presetIndex][1].map((k) => ({ ...k }));
    presetName.value = PRESETS[presetIndex][0];
}

function load() {
    try {
        const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
        if (Array.isArray(saved)) return saved.filter((k) => LABEL[k.code] && Number.isFinite(k.x) && Number.isFinite(k.y)).slice(0, 30);
    } catch {
        /* 用默认 */
    }
    return DEFAULT.map((k) => ({ ...k }));
}
const keys = ref(load());
const editing = ref(false);
const presetName = ref('');
const picking = ref(false);
const held = ref(new Set()); // 正按着的键
watch(keys, (v) => {
    try {
        localStorage.setItem(STORE, JSON.stringify(v));
    } catch {
        /* 存不了：本次有效 */
    }
}, { deep: true });

function press(code, down, event) {
    if (editing.value) return;
    const on = held.value.has(code);
    if (down === on) return;
    if (down && !props.active) return;
    if (down) event?.currentTarget?.setPointerCapture?.(event.pointerId); // 手指滑出按键也能收到抬起
    const next = new Set(held.value);
    down ? next.add(code) : next.delete(code);
    held.value = next;
    props.remote.sendInput([[down ? 'kd' : 'ku', code]]);
    if (down) navigator.vibrate?.(8);
}
function releaseAll() {
    for (const code of [...held.value]) press(code, false);
}
watch(() => props.active, (on) => !on && releaseAll());
onBeforeUnmount(releaseAll);

// ---------- 编辑：拖动摆放、删除、添加 ----------
function drag(index, event) {
    if (!editing.value) return;
    const start = { x: event.clientX, y: event.clientY, kx: keys.value[index].x, ky: keys.value[index].y };
    const move = (e) => {
        const k = keys.value[index];
        if (!k) return;
        k.x = Math.min(94, Math.max(0, start.kx + ((e.clientX - start.x) / window.innerWidth) * 100));
        k.y = Math.min(92, Math.max(0, start.ky + ((e.clientY - start.y) / window.innerHeight) * 100));
    };
    const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
}
function add(code) {
    keys.value = [...keys.value, { code, x: 45, y: 45 }];
    picking.value = false;
}
function remove(index) {
    keys.value = keys.value.filter((_, i) => i !== index);
}
function reset() {
    keys.value = DEFAULT.map((k) => ({ ...k }));
    presetName.value = '';
    presetIndex = 0;
}
function startEdit() {
    releaseAll();
    editing.value = true;
}
</script>

<template>
    <div class="keypad" :class="{ editing }">
        <button
            v-for="(k, i) in keys"
            :key="i + k.code"
            class="kp-key"
            :class="{ on: held.has(k.code) }"
            :style="{ left: `min(${k.x}%, calc(100% - 64px))`, top: `min(${k.y}%, calc(100% - 56px))` }"
            @pointerdown.prevent="editing ? drag(i, $event) : press(k.code, true, $event)"
            @pointerup="press(k.code, false)"
            @pointercancel="press(k.code, false)"
            @contextmenu.prevent
        >
            {{ tr(LABEL[k.code]) }}<i v-if="editing" class="kp-del" @pointerdown.stop.prevent="remove(i)">×</i>
        </button>
        <div class="kp-bar">
            <template v-if="editing">
                <button class="kp-tool" @click="picking = !picking">{{ tr('添加按键') }}</button>
                <button class="kp-tool" :title="tr('换成常用的按键布局，再拖动微调')" @click="nextPreset">{{ presetName ? tr('模板：') + tr(presetName) : tr('换个模板') }}</button>
                <button class="kp-tool" @click="reset">{{ tr('恢复默认') }}</button>
                <button class="kp-tool primary" @click="(editing = false), (picking = false)">{{ tr('完成') }}</button>
            </template>
            <template v-else>
                <button class="kp-tool" @click="startEdit">{{ tr('摆放按键') }}</button>
                <button class="kp-tool" @click="emit('close')">{{ tr('收起按键') }}</button>
            </template>
        </div>
        <div v-if="picking" class="kp-pick">
            <button v-for="c in CHOICES" :key="c[0]" class="kp-choice" @click="add(c[0])">{{ tr(c[1]) }}</button>
        </div>
        <p v-if="editing" class="kp-hint">{{ tr('拖动按键摆到顺手的位置，点 × 删除；布局会自动保存') }}</p>
    </div>
</template>

<style scoped>
.keypad { position: absolute; inset: 0 env(safe-area-inset-right) 0 env(safe-area-inset-left); z-index: 4; pointer-events: none; } /* 横屏刘海处不放按键 */
.kp-key { position: absolute; pointer-events: auto; min-width: 50px; height: 50px; padding: 0 10px; transform: translate(0, 0); border: 1px solid rgba(255, 255, 255, 0.35); border-radius: 50%; background: rgba(20, 20, 30, 0.42); color: #fff; font-size: 14px; font-weight: 600; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.kp-key.on { background: var(--accent); border-color: var(--accent); }
.editing .kp-key { border-style: dashed; background: rgba(20, 20, 30, 0.6); }
.kp-del { position: absolute; top: -6px; right: -6px; width: 20px; height: 20px; border-radius: 50%; background: var(--danger); color: #fff; font-style: normal; font-size: 13px; line-height: 20px; }
.kp-bar { position: absolute; top: calc(8px + env(safe-area-inset-top)); left: 50%; transform: translateX(-50%); display: flex; gap: 6px; pointer-events: auto; }
.kp-tool { height: 38px; padding: 0 14px; border: 0; border-radius: var(--radius-pill); background: rgba(20, 20, 30, 0.7); color: #fff; font-size: 12px; }
.kp-tool.primary { background: var(--accent); }
.kp-pick { position: absolute; top: calc(54px + env(safe-area-inset-top)); left: 50%; transform: translateX(-50%); width: min(92%, 420px); max-height: 50%; overflow: auto; display: flex; flex-wrap: wrap; gap: 6px; padding: 10px; border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-lg); pointer-events: auto; }
.kp-choice { min-width: 44px; height: 36px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); color: var(--text); font-size: 13px; }
.kp-hint { position: absolute; bottom: 12px; left: 50%; transform: translateX(-50%); margin: 0; padding: 6px 12px; border-radius: var(--radius-pill); background: rgba(20, 20, 30, 0.75); color: #fff; font-size: 12px; white-space: nowrap; pointer-events: none; }
</style>
