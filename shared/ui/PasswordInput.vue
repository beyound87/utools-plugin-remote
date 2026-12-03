<script setup>
// 密码输入框：右侧小眼睛可切换显示 / 隐藏，输入时能确认有没有输错。
// 外层就是“输入框”的外观（父组件传入的 class / style 作用在外层），里面的 input 透明铺满。
import { ref, computed, useAttrs } from 'vue';
import { t as tr } from '../src/i18n.js';

defineOptions({ inheritAttrs: false });
const model = defineModel({ type: String, default: '' });
const attrs = useAttrs();
const shown = ref(false);
const input = ref(null);
const inputAttrs = computed(() => {
    const { class: _class, style: _style, ...rest } = attrs;
    return rest;
});
defineExpose({ focus: () => input.value?.focus() });
</script>

<template>
    <span class="pw" :class="attrs.class" :style="attrs.style">
        <input ref="input" v-bind="inputAttrs" v-model="model" :type="shown ? 'text' : 'password'" spellcheck="false" autocapitalize="off" autocorrect="off" />
        <button type="button" class="eye" :aria-pressed="shown" :title="shown ? tr('隐藏密码') : tr('显示密码')" :aria-label="shown ? tr('隐藏密码') : tr('显示密码')" @mousedown.prevent @click="shown = !shown">
            <svg v-if="!shown" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg>
            <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-6.5 0-10-7-10-7a18.5 18.5 0 0 1 5.06-5.94" /><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.19" /><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" /><path d="M1 1l22 22" /></svg>
        </button>
    </span>
</template>

<style scoped>
.pw { display: flex; align-items: center; gap: 4px; padding-right: 4px; }
.pw.input:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-ring); }
.pw input { flex: 1; min-width: 0; height: 100%; padding: 0; border: 0; outline: 0; background: transparent; font: inherit; letter-spacing: inherit; color: inherit; }
.pw input::placeholder { color: var(--text-3); letter-spacing: normal; }
.pw input::-ms-reveal, .pw input::-ms-clear { display: none; }
.eye { flex: none; width: 30px; height: 30px; display: flex; align-items: center; justify-content: center; padding: 0; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-3); cursor: pointer; transition: color var(--t-fast), background var(--t-fast); }
.eye:hover { color: var(--text); background: var(--surface-2); }
</style>
