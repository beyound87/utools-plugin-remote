<script setup>
import { t as tr } from '@uremote/shared/i18n';
import Icon from '@uremote/shared/ui/Icon.vue';
// 风格 A · 清爽卡片：左“我的设备码”、右“连接别人”、下方最近连接
import PasswordInput from '@uremote/shared/ui/PasswordInput.vue';
import { useHome } from '@/useHome';
import MyDeviceList from './MyDeviceList.vue';

const emit = defineEmits(['settings', 'book']);
const h = useHome();
</script>

<template>
    <div class="home">
        <header class="head">
            <span class="logo"></span>
            <b>{{ tr('uRemote 远程控制') }}</b>
            <span class="grow"></span>
            <span class="chip" :class="h.device.online ? 'accent' : ''"><span class="dot" :class="{ off: !h.device.online, warn: h.controlled.sessions.length }"></span>{{ tr(h.statusText.value) }}</span>
            <button class="btn ghost sm" :title="tr('地址簿：收藏常用的电脑')" @click="emit('book')">{{ tr('地址簿') }}</button>
            <button class="btn ghost icon-btn" :title="tr('设置')" :aria-label="tr('设置')" @click="emit('settings')"><Icon name="settings" size="18" /></button>
        </header>

        <div v-if="h.controlled.sessions.length" class="banner">
            <span>{{ tr('你的电脑正在被远程控制') }}</span>
            <button class="btn danger sm" @click="h.endControlled">{{ tr('全部断开') }}</button>
        </div>

        <main class="grid">
            <section class="card">
                <div class="label">{{ tr('把这串数字告诉对方 · 我的设备码') }}</div>
                <div class="row">
                    <span class="code mono">{{ h.codeText.value || '— — —' }}</span>
                    <button class="btn soft sm" :title="tr('复制设备码')" @click="h.copyCode">{{ tr('复制') }}</button>
                </div>
                <div class="label" style="margin-top: 12px">{{ tr('临时密码') }} <span class="hint">{{ h.settings.tempPasswordPolicy === 'session' ? tr('（每次远程结束后自动更换）') : h.settings.tempPasswordPolicy === 'daily' ? tr('（每天自动更换）') : '' }}</span></div>
                <div class="row">
                    <span class="pwd mono">{{ h.settings.tempPasswordOn === false ? tr('已关闭') : h.device.tempPassword }}</span>
                    <button class="btn soft sm" :title="tr('复制临时密码')" @click="h.copyPassword">{{ tr('复制') }}</button>
                    <button class="btn soft sm" :title="tr('换一个临时密码')" :aria-label="tr('换一个临时密码')" @click="h.refreshPassword"><Icon name="refresh" size="15" /></button>
                </div>
                <div class="row actions">
                    <button class="btn sm" @click="h.copyCredentials">{{ tr('复制全部') }}</button>
                    <button class="btn sm" @click="h.copyInvite">{{ tr('邀请链接') }}</button>
                    <button class="btn sm" @click="h.ui.qrOpen = true">{{ tr('扫码连接') }}</button>
                    <button class="btn sm" :disabled="Boolean(h.controlled.broadcast)" :title="tr('把本机屏幕同时给多人看（只能看不能操作）')" @click="h.beginBroadcast">{{ tr('开始演示') }}</button>
                </div>
                <div v-if="h.device.unattended" class="hint unattended">{{ tr('● 已开启无人值守：也可用固定密码连接') }}</div>
            </section>

            <section class="card">
                <div class="label">{{ tr('连接其他设备') }}</div>
                <input v-model="h.form.code" class="input code-input" :placeholder="tr('对方设备码（或局域网 IP）')" maxlength="15" inputmode="numeric" @keydown.enter="$refs.pwd.focus()" @paste="h.pasteCredentials" />
                <PasswordInput ref="pwd" v-model="h.form.password" class="input" :placeholder="tr('对方密码（不填则请求对方允许）')" style="margin-top: 10px" @keydown.enter="h.connect()" @paste="h.pasteCredentials" />
                <button class="btn primary lg block" style="margin-top: 12px" @click="h.connect()">{{ tr('远程控制') }}</button>
            </section>

            <section class="card devices">
                <div class="row" style="margin-bottom: 6px"><b>{{ h.nearby.value.length ? tr('设备') : tr('最近连接') }}</b><span class="grow"></span><span class="hint">{{ tr('同一 uTools 账号的电脑间自动同步') }}</span></div>
                <MyDeviceList :h="h" variant="list" />
                <template v-if="h.nearby.value.length">
                    <div class="sub">{{ tr('同一局域网 · 自动发现') }}</div>
                    <button v-for="item in h.nearby.value" :key="'lan-' + item.code" class="dev" @click="h.form.code = h.formatDeviceCode(item.code)">
                        <span class="ico lan"><Icon name="switch" size="16" /></span>
                        <span class="grow">
                            <span class="n ellipsis">{{ item.name || h.formatDeviceCode(item.code) }}</span>
                            <span class="s">{{ h.formatDeviceCode(item.code) }} {{ tr('· 局域网直连，速度最快') }}</span>
                        </span>
                    </button>
                    <div class="sub">{{ tr('最近连接') }}</div>
                </template>
                <div v-if="h.myDevices.list.length && !h.nearby.value.length" class="sub">{{ tr('最近连接') }}</div>
                <div v-if="!h.recent.list.length" class="empty">{{ tr('连接过的电脑会出现在这里，下次点一下即可填入') }}</div>
                <button v-for="item in h.recent.list" :key="item.code" class="dev" :title="item.note ? tr('备注：') + item.note : ''" @click="h.form.code = h.formatDeviceCode(item.code)">
                    <span class="ico" :class="{ on: h.recent.online[item.code] }" :title="h.recent.online[item.code] ? tr('在线') : ''"><Icon name="monitor" size="18" /></span>
                    <span class="grow">
                        <span class="n ellipsis">{{ item.name || h.formatDeviceCode(item.code) }}</span>
                        <span class="s ellipsis">{{ item.name ? h.formatDeviceCode(item.code) + ' · ' : '' }}{{ new Date(item.lastAt).toLocaleString() }}{{ item.note ? ' · ' + item.note : '' }}</span>
                    </span>
                </button>
            </section>
        </main>
    </div>
</template>

<style scoped>
.home { height: 100%; display: flex; flex-direction: column; }
.head { height: 48px; flex: none; display: flex; align-items: center; gap: 10px; padding: 0 12px 0 16px; background: var(--surface); border-bottom: 1px solid var(--border); }
.logo { width: 22px; height: 22px; border-radius: var(--radius-sm); background: linear-gradient(135deg, var(--accent), var(--accent-hover)); }
.banner { display: flex; align-items: center; gap: 10px; margin: 12px 16px 0; padding: 8px 12px; border-radius: var(--radius); background: var(--accent-soft); color: var(--accent); font-size: 13px; }
.banner span { flex: 1; }
.grid { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; grid-template-rows: auto 1fr; gap: 14px; padding: 14px 16px 16px; }
.code { font-size: 30px; font-weight: 700; letter-spacing: 2px; }
.pwd { font-size: 22px; font-weight: 600; letter-spacing: 2px; }
.actions { margin-top: 14px; }
.unattended { margin-top: 10px; color: var(--ok); }
.devices { grid-column: 1 / -1; min-height: 0; overflow: auto; }
.sub { font-size: 11px; color: var(--text-3); padding: 8px 6px 2px; }
.ico.lan { color: var(--lan); }
.empty { color: var(--text-3); font-size: 13px; padding: 18px 4px; }
.dev { width: 100%; display: flex; align-items: center; gap: 12px; padding: 9px 6px; border: 0; background: transparent; border-radius: var(--radius-sm); cursor: pointer; text-align: left; }
.dev:hover { background: var(--surface-2); }
.ico { position: relative; width: 34px; height: 34px; border-radius: var(--radius-sm); background: var(--accent-soft); display: flex; align-items: center; justify-content: center; flex: none; }
.ico.on::after { content: ''; position: absolute; right: -2px; bottom: -2px; width: 9px; height: 9px; border-radius: 50%; background: var(--ok); border: 2px solid var(--surface); }
.n { display: block; font-weight: 600; font-size: 13px; }
.s { display: block; font-size: 12px; color: var(--text-3); }
@media (max-width: 640px) { .grid { grid-template-columns: 1fr; } }
</style>
