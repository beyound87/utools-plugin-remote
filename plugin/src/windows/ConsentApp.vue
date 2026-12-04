<script setup>
import { t as tr } from '@uremote/shared/i18n';
import Icon from '@uremote/shared/ui/Icon.vue';
// 被控端确认窗口：有人用临时密码连接时询问是否允许。30 秒不处理自动拒绝（主窗口同样计时，以先到者为准）
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { applyAppearance } from '@uremote/shared/theme';
import { PERMISSIONS, sanitizePerms } from '@uremote/shared/permissions';

const style = ref('clean');
const left = ref(30);
const who = ref(null); // { from, name, mine }
const request = ref(false); // 对方没有输入密码，直接请求控制
const loc = ref('');
const ip = ref('');
const trust = ref(false);
const perms = ref(sanitizePerms(null));
const fromText = computed(() => {
    if (!who.value) return tr('未知设备（未提供身份）');
    const code = who.value.from.replace(/(\d{3})(?=\d)/g, '$1 ');
    const name = who.value.name ? tr(who.value.name) : tr('未命名设备'); // 默认设备名（如“Windows 网页版”）也翻译
    return tr('{mine}{name}（{code}）', { mine: who.value.mine ? tr('我的设备 · ') : '', name, code });
});
let timer = null;

const text = computed(() =>
    style.value === 'focus'
        ? { title: tr('有人想帮你操作电脑'), body: (request.value ? tr('对方没有输入密码。不认识对方请点“拒绝”。') : '') + tr('对方会看到你的屏幕并能使用鼠标键盘。不想继续时，点被控提示条上的“结束”。'), full: tr('允许'), view: tr('只让他看'), deny: tr('拒绝') }
        : { title: tr('远程控制请求'), body: request.value ? tr('对方没有输入密码，只凭设备码请求查看并控制你的电脑。不认识对方请直接拒绝。允许后可随时点被控提示条上的“断开”结束。') : tr('对方请求查看并控制你的电脑。允许后你可以随时点被控提示条上的“断开”结束。'), full: tr('允许控制'), view: tr('仅允许查看'), deny: tr('拒绝') }
);

const armed = ref(false); // 弹出后 0.8 秒内按钮不响应，防止正在打字时误触
setTimeout(() => (armed.value = true), 800);
function answer(mode) {
    if (!armed.value && mode !== 'deny') return;
    clearInterval(timer);
    window.child?.send('result', { mode, trust: trust.value && mode === 'full', perms: { ...perms.value } });
}

onMounted(() => {
    window.child?.onInit((init) => {
        const applied = applyAppearance({ ...init.appearance, style: init.style }, Boolean(init.systemDark));
        style.value = applied.style;
        left.value = init.timeoutSec || 30;
        who.value = init.who && typeof init.who.from === 'string' ? init.who : null;
        loc.value = typeof init.loc === 'string' ? init.loc : '';
        ip.value = typeof init.ip === 'string' ? init.ip : '';
        request.value = init.request === true;
        perms.value = sanitizePerms(init.perms);
    });
    timer = setInterval(() => {
        left.value -= 1;
        if (left.value <= 0) answer('deny');
    }, 1000);
});
onBeforeUnmount(() => clearInterval(timer));
</script>

<template>
    <main class="consent" :data-style="style" tabindex="-1" @keydown.esc.prevent="answer('deny')">
        <header>
            <span class="mark" :aria-label="style === 'focus' ? tr('求助') : tr('远程')"><Icon :name="style === 'focus' ? 'hand' : 'monitor'" size="20" /></span>
            <div class="grow">
                <h1>{{ tr(text.title) }}</h1>
                <p>{{ text.body }}</p>
            </div>
        </header>
        <!-- 中间内容可滚动，按钮始终固定在底部可见（权限项多时也不会被挤出窗口） -->
        <div class="mid">
            <div class="who">
                <div><span>{{ tr('来自') }}</span><b>{{ fromText }}</b></div>
                <div v-if="loc || ip"><span>{{ tr('位置') }}</span><b>{{ [loc, ip].filter(Boolean).join(' · ') }}</b></div>
            </div>
            <div v-if="request" class="warn">{{ tr('对方') }}<b>{{ tr('没有输入密码') }}</b>{{ tr('，是直接请求控制。请确认你认识对方再允许；不认识的请求请拒绝。') }}</div>
            <div class="perms">
                <span class="ptitle">{{ tr('允许对方') }}</span>
                <label v-for="p in PERMISSIONS" :key="p.key" :class="{ on: perms[p.key] }"><input v-model="perms[p.key]" type="checkbox" />{{ tr(p.name) }}</label>
            </div>
            <label v-if="who && !request" class="trust" :class="{ dim: perms.input === false }"><input v-model="trust" type="checkbox" :disabled="perms.input === false" /> {{ tr('信任这台设备，以后用密码连接时不再询问') }}</label>
        </div>
        <div class="actions">
            <button class="btn" autofocus :title="tr('{n} 秒后自动拒绝', { n: left }) + tr('（Esc 拒绝）')" @click="answer('deny')">{{ text.deny }} {{ left }}s</button>
            <span class="grow"></span>
            <button class="btn" :disabled="!armed" @click="answer('view')">{{ text.view }}</button>
            <button class="btn primary" :disabled="!armed" @click="answer('full')">{{ perms.input === false ? tr('允许（仅查看）') : text.full }}</button>
        </div>
    </main>
</template>

<style scoped>
.consent { height: 100vh; box-sizing: border-box; overflow: hidden; padding: 18px 20px 16px; display: flex; flex-direction: column; gap: 12px; background: var(--surface); }
.mid { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
header { display: flex; gap: 12px; align-items: flex-start; }
.mark { flex: none; width: 40px; height: 40px; border-radius: var(--radius); background: var(--accent-soft); color: var(--accent); display: flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 700; }
h1 { margin: 0 0 4px; font-size: 16px; }
p { margin: 0; color: var(--text-2); font-size: 12px; line-height: 1.7; }
.warn { font-size: 12px; line-height: 1.6; padding: 8px 12px; border-radius: var(--radius); background: color-mix(in srgb, var(--danger) 10%, transparent); color: var(--text); border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent); }
.who { font-size: 12px; background: var(--surface-2); border-radius: var(--radius); padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
.who span { display: inline-block; min-width: 36px; margin-right: 8px; color: var(--text-3); }
.who b { font-weight: 500; word-break: break-all; }
.perms { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; font-size: 12px; }
.perms .ptitle { grid-column: 1 / -1; color: var(--text-3); }
.perms label { display: flex; align-items: center; gap: 6px; padding: 7px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); cursor: pointer; color: var(--text-2); }
.perms label.on { border-color: var(--accent); background: var(--accent-soft); color: var(--text); }
.perms input { accent-color: var(--accent); margin: 0; }
.trust { font-size: 12px; color: var(--text-2); display: flex; align-items: center; gap: 6px; cursor: pointer; }
.trust input { accent-color: var(--accent); margin: 0; }
.actions { flex: none; display: flex; gap: 8px; align-items: center; }
.actions .btn { height: 34px; padding: 0 16px; }
</style>
