<script setup>
import { t as tr } from '../src/i18n.js';
// 网络诊断面板（插件设置页与网页端设置页共用）
import { ref } from 'vue';
import { checkNetwork, explainNetwork } from '../src/netcheck.js';

const props = defineProps({
    signalUrl: { type: String, required: true },
    extra: { type: Function, default: null } // 附加检测项（插件：路由器端口映射），返回 [{ level, title, text }]
});
const running = ref(false);
const items = ref([]);
const publicIp = ref('');
const raw = ref(null); // 原始检测结果（复制诊断信息用）
const copied = ref(false);

async function run() {
    running.value = true;
    items.value = [];
    try {
        const result = await checkNetwork(props.signalUrl);
        publicIp.value = result.publicIp;
        raw.value = result;
        items.value = explainNetwork(result);
        if (props.extra) items.value = [...items.value, ...(await props.extra().catch(() => []))];
    } catch (error) {
        items.value = [{ level: 'bad', title: '诊断失败', text: error.message || '请稍后重试' }];
    } finally {
        running.value = false;
    }
}
/** 复制诊断信息：发给客服或技术人员排查（公网 IP 只保留前两段） */
async function copyReport() {
    const r = raw.value || {};
    const ip = String(publicIp.value || '').replace(/^(\d+\.\d+)\..*/, '$1.x.x');
    const lines = [
        'uRemote ' + tr('网络诊断') + ' ' + new Date().toLocaleString(),
        ...items.value.map((it) => '[' + it.level + '] ' + tr(it.title) + ' - ' + tr(it.text)),
        'nat=' + (r.nat || '') + ' multiExit=' + Boolean(r.multiExit) + ' ipv6=' + r.ipv6 + ' signalMs=' + r.signalMs + ' ip=' + ip,
        navigator.userAgent
    ];
    const text = lines.join('\n');
    let ok = false;
    try {
        await navigator.clipboard.writeText(text);
        ok = true;
    } catch {
        // 不允许写剪贴板：退回旧的选中复制
        const area = document.createElement('textarea');
        area.value = text;
        area.style.cssText = 'position:fixed;left:-9999px;top:0';
        document.body.appendChild(area);
        area.select();
        try {
            ok = document.execCommand('copy');
        } catch {
            ok = false;
        }
        area.remove();
    }
    copied.value = ok ? 'ok' : 'fail';
    setTimeout(() => (copied.value = false), ok ? 2000 : 4000);
}
</script>

<template>
    <div class="netcheck">
        <div class="row">
            <button class="btn primary sm" :disabled="running" @click="run">{{ running ? tr('正在检测…') : items.length ? tr('重新检测') : tr('开始检测') }}</button>
            <span class="hint">{{ tr('约需 5 秒：检测连接服务、本机网络类型') }}{{ extra ? tr('、路由器端口映射') : '' }}</span>
        </div>
        <div v-for="item in items" :key="item.title" class="item" :class="item.level">
            <b><i></i>{{ item.title }}</b>
            <p>{{ item.text }}</p>
        </div>
        <button v-if="items.length && !running" class="btn soft sm copy-btn" @click="copyReport">{{ copied === 'ok' ? tr('已复制') : copied === 'fail' ? tr('复制失败，请截图') : tr('复制诊断信息') }}</button>
        <p v-if="items.length && publicIp" class="hint">{{ tr('本机公网地址：') }}{{ publicIp }}</p>
    </div>
</template>

<style scoped>
.netcheck { display: flex; flex-direction: column; gap: 10px; }
.row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.item { padding: 10px 12px; border-radius: var(--radius); background: var(--surface-2); }
.item b { display: flex; align-items: center; gap: 8px; font-size: 13px; }
.item i { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); flex: none; }
.item.warn i { background: var(--warn, #f59e0b); }
.item.bad i { background: var(--danger); }
.item p { margin: 4px 0 0 16px; font-size: 12px; color: var(--text-2); line-height: 1.6; }
p.hint { margin: 0; }
.copy-btn { align-self: flex-start; }
</style>
