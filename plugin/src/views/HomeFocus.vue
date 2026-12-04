<script setup>
import { t as tr } from '@uremote/shared/i18n';
import Icon from '@uremote/shared/ui/Icon.vue';
// 风格 C · 极简聚焦：超大设备码 + 一个连接框，最近设备做成头像气泡
import PasswordInput from '@uremote/shared/ui/PasswordInput.vue';
import { ref, watch, nextTick } from 'vue';
import { useHome } from '@/useHome';
import MyDeviceList from './MyDeviceList.vue';

const emit = defineEmits(['settings', 'book']);
const h = useHome();
const askPassword = ref(false);
const pwdInput = ref(null);
// 切到密码框后自动聚焦（动态插入的输入框不会响应 autofocus）
watch(askPassword, (on) => on && nextTick(() => pwdInput.value?.focus()));

function start() {
    if (!askPassword.value) {
        if (!String(h.form.code || '').trim()) return; // 还没输设备码
        askPassword.value = true;
        return;
    }
    h.connect();
}
</script>

<template>
    <div class="focus">
        <nav class="top">
            <button class="top-btn" :title="tr('地址簿：收藏常用的电脑')" @click="emit('book')">{{ tr('地址簿') }}</button>
            <button class="top-btn" :title="tr('设置')" @click="emit('settings')">{{ tr('设置') }}</button>
        </nav>
        <div v-if="h.controlled.sessions.length" class="live"><i class="live-dot"></i>{{ tr('有人正在帮你操作电脑') }} <button class="btn danger sm" @click="h.endControlled">{{ tr('结束') }}</button></div>
        <div class="hero">
            <div class="label">{{ tr('把这串数字告诉对方') }}</div>
            <div class="code">{{ h.codeText.value || '— — —' }}</div>
            <div class="pwd">{{ tr('临时密码') }} <b class="mono">{{ h.settings.tempPasswordOn === false ? tr('已关闭') : h.device.tempPassword }}</b> <button class="btn soft sm" :title="tr('复制临时密码')" @click="h.copyPassword">{{ tr('复制') }}</button><button class="btn soft sm" :title="tr('换一个临时密码')" :aria-label="tr('换一个临时密码')" @click="h.refreshPassword"><Icon name="refresh" size="15" /></button></div>
            <div class="acts"><button class="btn pill" @click="h.copyCode">{{ tr('复制设备码') }}</button><button class="btn pill" @click="h.copyCredentials">{{ tr('复制设备码和密码') }}</button><button class="btn pill" @click="h.copyInvite">{{ tr('发邀请链接') }}</button><button class="btn pill" @click="h.ui.qrOpen = true">{{ tr('扫码连接') }}</button><button class="btn pill" :disabled="Boolean(h.controlled.broadcast)" :title="tr('把本机屏幕同时给多人看（只能看不能操作）')" @click="h.beginBroadcast">{{ tr('开始演示') }}</button></div>
            <div class="state"><span class="dot" :class="{ off: !h.device.online }"></span>{{ tr(h.statusText.value) }}</div>
        </div>
        <div class="connect">
            <input v-if="!askPassword" v-model="h.form.code" :placeholder="tr('输入对方设备码或局域网 IP')" maxlength="15" inputmode="numeric" @keydown.enter="start" @paste="(e) => h.pasteCredentials(e) && h.form.password && (askPassword = true)" />
            <PasswordInput v-else ref="pwdInput" v-model="h.form.password" class="focus-pw" :placeholder="tr('对方密码（不填则请求对方允许）')" autofocus @keydown.enter="start" @paste="h.pasteCredentials" />
            <button class="btn primary pill" @click="start">{{ askPassword ? tr('连接') : tr('下一步') }}</button>
        </div>
        <button v-if="askPassword" class="back" @click="askPassword = false"><Icon name="chevron-left" size="14" />{{ tr('修改设备码') }}</button>
        <div class="recent">
            <div v-if="h.wallDevices.value.length >= 2 || h.myDevices.list.filter((d) => !d.online).length >= 2" class="acts mine-acts"><button v-if="h.wallDevices.value.length >= 2" class="btn pill" :title="tr('同时查看多台在线设备的画面（SVIP）')" @click="h.openWall">{{ tr('屏幕墙') }}</button><button v-if="h.myDevices.list.filter((d) => !d.online).length >= 2" class="btn pill" :title="tr('给所有离线的我的设备发送开机信号')" @click="h.wakeAll">{{ tr('全部开机') }}</button></div>
            <MyDeviceList :h="h" variant="bubbles" />
            <button v-for="item in h.nearby.value.slice(0, 5)" :key="'lan-' + item.code" class="bubble" :title="tr('同一局域网')" @click="(h.form.code = h.formatDeviceCode(item.code)), (askPassword = true)">
                <span class="av lan"><Icon name="switch" size="20" /></span>
                <span class="n ellipsis">{{ item.name || h.formatDeviceCode(item.code) }}</span>
            </button>
            <button v-for="item in h.recent.list.slice(0, 5)" :key="item.code" class="bubble" :title="item.note ? tr('备注：') + item.note : ''" @click="(h.form.code = h.formatDeviceCode(item.code)), (askPassword = true)">
                <span class="av"><Icon name="monitor" size="22" /></span>
                <span class="n ellipsis">{{ item.name || h.formatDeviceCode(item.code) }}</span>
            </button>
        </div>
    </div>
</template>

<style scoped>
.live-dot { display: inline-block; width: 8px; height: 8px; margin-right: 6px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.25); vertical-align: 1px; }
.focus { height: 100%; display: flex; flex-direction: column; align-items: center; padding: 18px; position: relative; overflow: auto; }
.settings { position: absolute; right: 10px; top: 10px; }
.top { position: absolute; right: 12px; top: 10px; display: flex; gap: 4px; }
.top-btn { height: 28px; padding: 0 12px; border: 0; border-radius: var(--radius-pill); background: transparent; color: var(--text-2); font-size: 12px; cursor: pointer; }
.top-btn:hover { background: var(--surface-2); color: var(--text); }
.live { display: flex; align-items: center; gap: 10px; padding: 6px 8px 6px 14px; border-radius: var(--radius-pill); background: var(--surface); box-shadow: var(--shadow); font-size: 12px; margin-bottom: 6px; }
.hero { text-align: center; margin-top: 18px; }
.code { font-size: 54px; font-weight: 800; letter-spacing: 6px; font-variant-numeric: tabular-nums; margin: 4px 0; }
.pwd { color: var(--text-2); font-size: 17px; }
.pwd b { color: var(--text); letter-spacing: 3px; }
.acts { display: flex; flex-wrap: wrap; gap: 10px; justify-content: center; margin-top: 14px; } /* 英文按钮更宽：窗口窄时换行，不溢出 */
.pwd .btn + .btn { margin-left: 8px; }
.pill { border-radius: var(--radius-pill); height: 38px; padding: 0 18px; }
.state { margin-top: 10px; font-size: 12px; color: var(--text-3); display: flex; align-items: center; gap: 6px; justify-content: center; }
.connect { margin-top: 22px; width: min(460px, 100%); display: flex; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-pill); padding: 6px; box-shadow: var(--shadow-sm); }
.connect input { flex: 1; min-width: 0; border: 0; outline: 0; font-size: 17px; padding: 0 16px; letter-spacing: 2px; background: transparent; color: var(--text); }
.connect .focus-pw { flex: 1; min-width: 0; align-self: stretch; font-size: 17px; padding: 0 6px 0 16px; letter-spacing: 2px; color: var(--text); }
.back { margin-top: 8px; border: 0; background: transparent; color: var(--text-3); cursor: pointer; font-size: 12px; }
.recent { display: flex; gap: 14px; margin-top: 22px; flex-wrap: wrap; justify-content: center; }
.bubble { width: 84px; border: 0; background: transparent; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: 6px; }
.av { width: 54px; height: 54px; border-radius: calc(18px * var(--r)); background: var(--accent-soft); display: flex; align-items: center; justify-content: center; font-size: 22px; }
.av.lan { color: var(--lan); box-shadow: inset 0 0 0 2px var(--lan); }
.n { width: 100%; font-size: 12px; font-weight: 600; text-align: center; color: var(--text); }
</style>
