<script setup>
// 网页求助页：共享本机屏幕给帮忙的人看（对方用 uRemote 输入设备码和临时密码，本页点允许后只能看、不能操作）
import { ref, onBeforeUnmount } from 'vue';
import { t } from '@uremote/shared/i18n';
import { formatDeviceCode } from '@uremote/shared/identity';
import { signalUrl, webIdentity, webDeviceName } from './store.js';
import { startScreenHelp } from './screenHelp.js';

const emit = defineEmits(['close']);
const stage = ref('idle'); // idle | starting | sharing | error
const error = ref('');
const code = ref('');
const online = ref(false);
const password = ref('');
const viewers = ref([]);
const asks = ref([]); // 等待本页确认的人：{ id, caller, resolve }
const chats = ref([]);
const chatText = ref('');
let helper = null;
let askSeq = 0;

async function start() {
    error.value = '';
    stage.value = 'starting';
    let stream;
    try {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
    } catch {
        stage.value = 'idle';
        error.value = t('没有选择要共享的屏幕');
        return;
    }
    try {
        const identity = await webIdentity();
        if (!identity) throw new Error(t('浏览器不支持生成身份，请换个浏览器'));
        helper = await startScreenHelp({
            signalUrl: signalUrl(),
            identity,
            name: `${webDeviceName()}（${t('网页求助')}）`,
            stream,
            onState: (s) => {
                online.value = s.online;
                if (s.code) code.value = s.code;
            },
            onRequest: (caller) =>
                new Promise((resolve) => {
                    const id = ++askSeq;
                    asks.value = [...asks.value, { id, caller, resolve }];
                    setTimeout(() => answer(id, false), 60000); // 一分钟没处理：拒绝
                }),
            onViewers: (list) => (viewers.value = list),
            onChat: (m) => (chats.value = [...chats.value.slice(-49), { from: m.name || t('对方'), text: m.text }])
        });
        password.value = helper.password;
        stage.value = 'sharing';
        stream.getVideoTracks()[0]?.addEventListener('ended', () => stop());
    } catch (e) {
        stream.getTracks().forEach((tr) => tr.stop());
        stage.value = 'error';
        error.value = e.message || t('启动失败');
    }
}
function answer(id, ok) {
    const item = asks.value.find((a) => a.id === id);
    if (!item) return;
    asks.value = asks.value.filter((a) => a.id !== id);
    item.resolve(ok);
}
function sendChat() {
    const text = chatText.value.trim();
    if (!text || !helper) return;
    helper.chat(text);
    chats.value = [...chats.value.slice(-49), { from: t('我'), text }];
    chatText.value = '';
}
function stop() {
    for (const a of asks.value) a.resolve(false);
    asks.value = [];
    helper?.stop();
    helper = null;
    stage.value = 'idle';
    viewers.value = [];
    code.value = '';
    password.value = '';
}
function close() {
    stop();
    emit('close');
}
onBeforeUnmount(stop);
</script>

<template>
    <main class="page help-page">
        <header class="help-top">
            <button class="btn ghost sm" @click="close">‹ {{ t('返回') }}</button>
            <b>{{ t('让别人看我的屏幕') }}</b>
        </header>
        <section v-if="stage !== 'sharing'" class="card">
            <p>{{ t('这台电脑没装 uTools 也能求助：共享屏幕后，把设备码和临时密码告诉帮你的人，对方用 uRemote 连进来就能看到你的屏幕，边看边指导。') }}</p>
            <p class="hint">{{ t('对方只能看、不能操作你的电脑；每个人连进来都要你在这里点“允许”；关闭本页即结束。') }}</p>
            <button class="btn primary lg block" :disabled="stage === 'starting'" @click="start">{{ stage === 'starting' ? t('正在准备…') : t('开始共享屏幕') }}</button>
            <p v-if="error" class="err">{{ error }}</p>
        </section>
        <template v-else>
            <section class="card creds">
                <div class="row"><span class="hint">{{ t('设备码') }}</span><b class="mono big">{{ code ? formatDeviceCode(code) : '…' }}</b></div>
                <div class="row"><span class="hint">{{ t('临时密码') }}</span><b class="mono big">{{ password }}</b></div>
                <p class="hint">{{ online ? t('已就绪：把上面两项告诉帮你的人') : t('正在连接服务…') }}</p>
                <button class="btn block" @click="stop">{{ t('停止共享') }}</button>
            </section>
            <section v-for="a in asks" :key="a.id" class="card ask">
                <b>{{ t('{name} 想看你的屏幕', { name: a.caller.name || t('有人') }) }}</b>
                <p class="hint">{{ a.caller.loc ? t('位置：') + a.caller.loc : '' }}</p>
                <div class="row gap">
                    <button class="btn primary" @click="answer(a.id, true)">{{ t('允许查看') }}</button>
                    <button class="btn" @click="answer(a.id, false)">{{ t('拒绝') }}</button>
                </div>
            </section>
            <section class="card">
                <div class="label">{{ t('正在看的人') }}（{{ viewers.length }}）</div>
                <p v-if="!viewers.length" class="hint">{{ t('还没有人连进来') }}</p>
                <div v-for="v in viewers" :key="v.sid" class="row">
                    <span class="grow">{{ v.name || t('对方') }}<small v-if="v.loc" class="hint"> · {{ v.loc }}</small></span>
                    <button class="btn sm" @click="helper?.kick(v.sid)">{{ t('断开') }}</button>
                </div>
            </section>
            <section v-if="viewers.length" class="card">
                <div class="label">{{ t('聊天') }}</div>
                <div class="chat-list">
                    <p v-for="(c, i) in chats" :key="i"><b>{{ c.from }}：</b>{{ c.text }}</p>
                </div>
                <form class="row gap" @submit.prevent="sendChat">
                    <input v-model="chatText" class="input grow" maxlength="500" :placeholder="t('发消息给帮你的人')" />
                    <button class="btn primary" type="submit">{{ t('发送') }}</button>
                </form>
            </section>
        </template>
    </main>
</template>

<style scoped>
.help-page { max-width: 560px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
.help-top { display: flex; align-items: center; gap: 10px; }
.creds .row, .card .row { display: flex; align-items: center; gap: 10px; padding: 4px 0; }
.big { font-size: 22px; letter-spacing: 1px; }
.gap { gap: 8px; }
.grow { flex: 1; min-width: 0; }
.err { color: var(--danger); }
.ask { border-color: var(--accent); }
.chat-list { max-height: 200px; overflow: auto; font-size: 13px; }
.chat-list p { margin: 4px 0; word-break: break-word; }
</style>
