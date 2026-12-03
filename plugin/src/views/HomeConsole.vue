<script setup>
import { t as tr } from '@uremote/shared/i18n';
import Icon from '@uremote/shared/ui/Icon.vue';
// 风格 B · 专业控制台：左侧导航，设备以卡片墙展示，显示网络状态
import PasswordInput from '@uremote/shared/ui/PasswordInput.vue';
import { useHome } from '@/useHome';
import MyDeviceList from './MyDeviceList.vue';

const emit = defineEmits(['settings', 'book']);
const h = useHome();
</script>

<template>
    <div class="console">
        <nav class="side">
            <span class="it on" :title="tr('首页')">⌂<small>{{ tr('首页') }}</small></span>
            <button class="it" :title="tr('地址簿：收藏常用的电脑')" @click="emit('book')"><Icon name="menu" size="18" /><small>{{ tr('地址簿') }}</small></button>
            <span class="grow"></span>
            <button class="it" :title="tr('设置')" @click="emit('settings')"><Icon name="settings" size="18" /><small>{{ tr('设置') }}</small></button>
        </nav>
        <main class="content">
            <div class="hero">
                <section class="panel grow">
                    <div class="label up">{{ tr('本机设备码') }}</div>
                    <div class="row"><span class="code mono">{{ h.codeText.value || '— — —' }}</span><button class="btn soft sm" :title="tr('复制设备码')" @click="h.copyCode">{{ tr('复制') }}</button></div>
                    <div class="label up" style="margin-top: 10px">{{ tr('临时密码') }}</div>
                    <div class="row"><span class="pwd mono">{{ h.settings.tempPasswordOn === false ? tr('已关闭') : h.device.tempPassword }}</span><button class="btn soft sm" :title="tr('复制临时密码')" @click="h.copyPassword">{{ tr('复制') }}</button><button class="btn soft sm" :title="tr('换一个临时密码')" :aria-label="tr('换一个临时密码')" @click="h.refreshPassword"><Icon name="refresh" size="15" /></button></div>
                    <div class="row" style="margin-top: 12px"><button class="btn sm" @click="h.copyCredentials">{{ tr('复制全部') }}</button><button class="btn sm" @click="h.copyInvite">{{ tr('邀请链接') }}</button><button class="btn sm" @click="h.ui.qrOpen = true">{{ tr('扫码') }}</button><button class="btn sm" :disabled="Boolean(h.controlled.broadcast)" :title="tr('把本机屏幕同时给多人看（只能看不能操作）')" @click="h.beginBroadcast">{{ tr('开始演示') }}</button></div>
                </section>
                <section class="panel grow">
                    <div class="label up">{{ tr('连接远程设备') }}</div>
                    <input v-model="h.form.code" class="input code-input" :placeholder="tr('设备码 / 局域网 IP')" maxlength="15" inputmode="numeric" @paste="h.pasteCredentials" />
                    <PasswordInput v-model="h.form.password" class="input" :placeholder="tr('密码（不填则请求对方允许）')" style="margin-top: 10px" @keydown.enter="h.connect()" @paste="h.pasteCredentials" />
                    <button class="btn primary lg block" style="margin-top: 10px" @click="h.connect()"><Icon name="zap" size="16" />{{ tr('连接') }}</button>
                    <div class="net"><span class="dot" :class="{ off: !h.device.online }"></span>{{ tr(h.statusText.value) }}</div>
                </section>
            </div>
            <div v-if="h.controlled.sessions.length" class="alert"><Icon name="alert" size="15" />{{ tr('本机正在被远程控制') }} <span class="grow"></span><button class="btn danger sm" @click="h.endControlled">{{ tr('全部断开') }}</button></div>
            <div class="wall">
                <MyDeviceList :h="h" variant="tiles" />
                <button v-for="item in h.nearby.value" :key="'lan-' + item.code" class="tile lan" @click="h.form.code = h.formatDeviceCode(item.code)">
                    <span class="thumb"><span class="tag mono">{{ h.formatDeviceCode(item.code) }}</span><span class="tag lan-tag">{{ tr('局域网') }}</span></span>
                    <span class="n ellipsis">{{ item.name || tr('未命名设备') }}</span>
                    <span class="s">{{ tr('同一局域网 · 在线') }}</span>
                </button>
                <button v-for="item in h.recent.list" :key="item.code" class="tile" :title="item.note ? tr('备注：') + item.note : ''" @click="h.form.code = h.formatDeviceCode(item.code)">
                    <span class="thumb"><span class="tag mono">{{ h.formatDeviceCode(item.code) }}</span></span>
                    <span class="n ellipsis">{{ item.name || tr('未命名设备') }}</span>
                    <span class="s">{{ new Date(item.lastAt).toLocaleDateString() }}</span>
                </button>
                <div v-if="!h.recent.list.length && !h.nearby.value.length && !h.myDevices.list.length" class="empty"><b>{{ tr('还没有设备') }}</b><span>{{ tr('连接过的电脑、同一 uTools 账号的电脑、同一局域网的电脑会以卡片显示在这里') }}</span></div>
            </div>
        </main>
    </div>
</template>

<style scoped>
.console { height: 100%; display: flex; --extras-left: 60px; }
.side { width: 60px; flex: none; display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 14px 0; background: var(--surface); border-right: 1px solid var(--border); }
.it { width: 48px; height: 48px; border-radius: var(--radius); display: flex; flex-direction: column; gap: 1px; align-items: center; justify-content: center; color: var(--text-3); font-size: 17px; border: 0; background: transparent; cursor: pointer; }
.it small { font-size: 10px; line-height: 1; }
.it:hover { color: var(--text); background: var(--surface-2); }
.it.on { background: var(--surface-2); color: var(--accent); box-shadow: inset 2px 0 0 var(--accent); }
.content { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 14px; padding: 16px; overflow: auto; }
.hero { display: flex; gap: 14px; }
.panel { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 16px; }
.up { text-transform: uppercase; letter-spacing: 1px; font-size: 11px; }
.code { font-size: 30px; font-weight: 700; letter-spacing: 3px; }
.pwd { font-size: 19px; letter-spacing: 3px; color: var(--accent); }
.net { margin-top: 10px; font-size: 12px; color: var(--text-3); display: flex; align-items: center; gap: 6px; }
.alert { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-radius: var(--radius); border: 1px solid var(--danger); color: var(--danger); font-size: 13px; }
.wall { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 10px; }
.tile { text-align: left; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 10px; cursor: pointer; display: flex; flex-direction: column; gap: 4px; }
.tile:hover { border-color: var(--accent); }
.thumb { height: 70px; border-radius: var(--radius); background: linear-gradient(160deg, var(--accent-soft), var(--surface-3)); position: relative; margin-bottom: 4px; }
.tag { position: absolute; left: 6px; top: 6px; font-size: 10px; padding: 2px 6px; border-radius: var(--radius-pill); background: var(--surface); color: var(--text-2); }
.lan-tag { left: auto; right: 6px; background: var(--lan); color: #fff; }
.n { font-weight: 600; font-size: 13px; }
.s { font-size: 11px; color: var(--text-3); }
.empty { grid-column: 1 / -1; display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 36px 16px; border: 1px dashed var(--border); border-radius: var(--radius-lg); color: var(--text-3); font-size: 12px; text-align: center; }
.empty b { font-size: 14px; color: var(--text-2); }
@media (max-width: 640px) { .hero { flex-direction: column; } }
</style>
