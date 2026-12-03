<script setup>
import { t as tr } from '@uremote/shared/i18n';
// 被控提示条：被控期间常驻屏幕顶部，显示时长并可一键断开；可展开与对方聊天。不会出现在对方看到的画面里
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue';
import { applyAppearance } from '@uremote/shared/theme';

const BAR_HEIGHT = 44;
const OPEN_HEIGHT = 340;
const place = ref('right');
// 收起尺寸：右侧贴边是竖向小标签，其他位置是小胶囊
const compactSize = computed(() => (place.value === 'right' ? { width: 52, height: 78 } : { width: 150, height: 30 }));

const style = ref('clean');
const info = ref({ count: 1, viewOnly: false, startedAt: Date.now() });
const now = ref(Date.now());
const messages = ref([]);
const open = ref(false);
const unread = ref(0);
const draft = ref('');
const paused = ref(false);
const privacy = ref(false);
const power = ref(null); // { action, at, delay } 已安排的重启 / 关机
const voice = ref(null); // { mic } 语音通话中
const camera = ref(null); // { asking } 对方请求 / 正在查看摄像头
const switchAsk = ref(null); // { name } 对方请本机反过来控制他
function switchAnswer(ok) {
    window.child?.send('switch-answer', ok);
}
const pairAsk = ref(null); // { name } 对方请求把本机加入他的设备列表
function pairAnswer(ok) {
    window.child?.send('pair-answer', ok);
}
function cameraAnswer(ok) {
    window.child?.send('camera-answer', ok);
}
function cameraStop() {
    window.child?.send('camera-stop');
}
function cancelPower() {
    window.child?.send('power-cancel');
}
const powerLeft = computed(() => (power.value ? Math.max(0, Math.ceil((power.value.at + power.value.delay * 1000 - now.value) / 1000)) : 0));
// 模板里不能直接访问 window：通过函数发消息
function voiceMic(on) {
    window.child?.send('voice-mic', on);
}
function hangup() {
    window.child?.send('voice-hangup');
}
function privacyOff() {
    window.child?.send('privacy-off');
}
function togglePause() {
    window.child?.send('pause', !paused.value);
}
const list = ref(null);
let timer = null;

const elapsed = computed(() => {
    const seconds = Math.max(0, Math.floor((now.value - info.value.startedAt) / 1000));
    const h = Math.floor(seconds / 3600);
    const m = String(Math.floor((seconds % 3600) / 60)).padStart(2, '0');
    const s = String(seconds % 60).padStart(2, '0');
    return h ? `${h}:${m}:${s}` : `${m}:${s}`;
});
const label = computed(() => {
    if (info.value.broadcast) return tr(`演示中 · ${info.value.count} 人观看`);
    const who = info.value.count > 1 ? tr('{a} 人', { a: info.value.count }) : tr('对方');
    // 显示时按模式翻译（“对方 / N 人”也会一并翻译）
    if (style.value === 'focus') return tr(info.value.viewOnly ? `${who}正在看你的屏幕` : `${who}正在帮你操作`);
    return tr(info.value.viewOnly ? `${who}正在查看你的屏幕` : `${who}正在远程控制你的电脑`);
});

/** 额外按钮（摄像头、语音、隐私屏、取消重启）越多窗口越宽，保证“断开”始终可见 */
const extraButtons = computed(() => (camera.value ? (camera.value.asking ? 3 : 1) : 0) + (voice.value ? 2 : 0) + (privacy.value ? 1 : 0) + (power.value ? 1 : 0) + (info.value.blockable ? 1 : 0));
// 断开并拉黑：点两次确认（3 秒内）
const blockArmed = ref(false);
let blockTimer = null;
function pressBlock() {
    if (!blockArmed.value) {
        blockArmed.value = true;
        clearTimeout(blockTimer);
        blockTimer = setTimeout(() => (blockArmed.value = false), 3000);
        return;
    }
    window.child?.send('disconnect-block');
}
const barWidth = computed(() => 440 + extraButtons.value * 84);
// 收起：远程开始几秒后缩成屏幕边上的小胶囊（只显示时长），少挡住被控电脑的内容；指针移上去或有事需要处理时展开
const compact = ref(false);
const needsAttention = computed(() => open.value || Boolean(switchAsk.value) || Boolean(pairAsk.value) || Boolean(camera.value?.asking) || (Boolean(power.value) && powerLeft.value > 0) || unread.value > 0);
let compactTimer = null;
function scheduleCompact(ms = 5000) {
    clearTimeout(compactTimer);
    compactTimer = setTimeout(() => !needsAttention.value && (compact.value = true), ms);
}
function expand() {
    compact.value = false;
    scheduleCompact(6000);
}
watch(needsAttention, (on) => (on ? (compact.value = false) : scheduleCompact()));
function syncSize() {
    if (compact.value) return window.child?.send('resize', compactSize.value);
    window.child?.send('resize', { height: open.value ? OPEN_HEIGHT : BAR_HEIGHT, width: barWidth.value });
}
watch([barWidth, compact], syncSize);
function setOpen(value, focus = true) {
    open.value = value;
    if (value) unread.value = 0;
    syncSize();
    if (value) nextTick(() => {
        if (list.value) list.value.scrollTop = list.value.scrollHeight;
        if (focus) document.getElementById('bar-chat')?.focus(); // 自动展开时不抢焦点（本机用户可能正在别处打字）
    });
}

function onMessages(next) {
    const added = next.filter((m) => m.from === 'peer').length - messages.value.filter((m) => m.from === 'peer').length;
    messages.value = next;
    if (added > 0 && !open.value) {
        unread.value += added;
        setOpen(true, false); // 对方发来消息时自动展开，避免漏看
    } else nextTick(() => list.value && (list.value.scrollTop = list.value.scrollHeight));
}

function send() {
    const text = draft.value.trim();
    if (!text) return;
    window.child?.send('chat-send', text);
    draft.value = '';
}

function time(at) {
    const d = new Date(at);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

onMounted(() => {
    window.child?.onInit((init) => {
        style.value = applyAppearance({ ...init.appearance, style: init.style }, Boolean(init.systemDark)).style;
        if (['right', 'top', 'top-right', 'bottom-right'].includes(init.place)) place.value = init.place;
        info.value = { count: init.count, viewOnly: init.viewOnly, broadcast: Boolean(init.broadcast), startedAt: init.startedAt, blockable: Boolean(init.blockable) };
        paused.value = Boolean(init.paused);
        privacy.value = Boolean(init.privacy);
        power.value = init.power && typeof init.power === 'object' ? init.power : null;
        voice.value = init.voice && typeof init.voice === 'object' ? init.voice : null;
        camera.value = init.camera && typeof init.camera === 'object' ? init.camera : null;
        switchAsk.value = init.switchAsk && typeof init.switchAsk === 'object' ? init.switchAsk : null;
        pairAsk.value = init.pairAsk && typeof init.pairAsk === 'object' ? init.pairAsk : null;
        if (Array.isArray(init.messages) && init.messages.length) onMessages(init.messages);
    });
    window.child?.onMessage((message) => {
        if (message.type === 'update') {
            info.value = { count: message.count, viewOnly: message.viewOnly, broadcast: Boolean(message.broadcast), startedAt: message.startedAt, blockable: Boolean(message.blockable) };
            paused.value = Boolean(message.paused);
            privacy.value = Boolean(message.privacy);
            power.value = message.power && typeof message.power === 'object' ? message.power : null;
            voice.value = message.voice && typeof message.voice === 'object' ? message.voice : null;
            camera.value = message.camera && typeof message.camera === 'object' ? message.camera : null;
            switchAsk.value = message.switchAsk && typeof message.switchAsk === 'object' ? message.switchAsk : null;
            pairAsk.value = message.pairAsk && typeof message.pairAsk === 'object' ? message.pairAsk : null;
        }
        else if (message.type === 'chat' && Array.isArray(message.messages)) onMessages(message.messages);
    });
    timer = setInterval(() => (now.value = Date.now()), 1000);
    scheduleCompact();
});
onBeforeUnmount(() => (clearInterval(timer), clearTimeout(compactTimer)));

function disconnect() {
    window.child?.send('disconnect');
}
</script>

<template>
    <div class="wrap" :data-style="style" @pointermove="!compact && scheduleCompact(6000)" @pointerdown="!compact && scheduleCompact(6000)">
        <button v-if="compact" class="pill" :class="{ paused, edge: place === 'right' }" :title="(paused ? tr('已暂停对方操作') : label) + tr('，点击展开（暂停、聊天、断开）')" @click="expand">
            <span class="live"></span><span class="pill-label">{{ paused ? tr('已暂停') : tr('被控中') }}</span><span class="pill-time">{{ elapsed }}</span>
        </button>
        <div v-else class="bar">
            <span class="live"></span>
            <span class="text ellipsis">{{ paused ? tr('已暂停对方操作') : label }} · {{ elapsed }}</span>
            <button v-if="power && powerLeft > 0" class="end" :title="tr('取消对方安排的重启或关机')" @click="cancelPower">{{ tr('取消') }}{{ power.action === 'restart' ? tr('重启') : tr('关机') }}（{{ powerLeft }}）</button>
            <template v-if="switchAsk">
                <span class="ask" :title="`${switchAsk.name || '对方'}请你反过来控制他的电脑`">{{ switchAsk.name || tr('对方') }} {{ tr('请你控制他') }}</span>
                <button class="chat-btn on" :title="tr('打开远程窗口控制对方的电脑')" @click="switchAnswer(true)">{{ tr('开始控制') }}</button>
                <button class="chat-btn hang" @click="switchAnswer(false)">{{ tr('拒绝') }}</button>
            </template>
            <template v-if="pairAsk">
                <span class="ask" :title="`${pairAsk.name || '对方'}想把本机加入他的设备列表（之后他能看到本机是否在线，并可不受“只允许信任设备”限制发起连接）`">{{ pairAsk.name || tr('对方') }} {{ tr('想添加本机') }}</span>
                <button class="chat-btn on" @click="pairAnswer(true)">{{ tr('同意') }}</button>
                <button class="chat-btn hang" @click="pairAnswer(false)">{{ tr('拒绝') }}</button>
            </template>
            <template v-if="camera?.asking">
                <span class="ask">{{ tr('对方请求看摄像头') }}</span>
                <button class="chat-btn on" @click="cameraAnswer(true)">{{ tr('允许') }}</button>
                <button class="chat-btn hang" @click="cameraAnswer(false)">{{ tr('拒绝') }}</button>
            </template>
            <button v-else-if="camera" class="chat-btn hang" :title="tr('关闭摄像头，恢复为屏幕画面')" @click="cameraStop">{{ tr('关摄像头') }}</button>
            <template v-if="voice">
                <button class="chat-btn" :class="{ on: voice.mic }" :title="voice.mic ? tr('关闭麦克风（对方仍能说话）') : tr('打开麦克风和对方说话')" @click="voiceMic(!voice.mic)">{{ voice.mic ? tr('闭麦') : tr('开麦') }}</button>
                <button class="chat-btn hang" :title="tr('挂断语音通话')" @click="hangup">{{ tr('挂断语音') }}</button>
            </template>
            <button v-if="privacy" class="chat-btn on" :title="tr('关闭隐私屏，恢复本机显示')" @click="privacyOff">{{ tr('关隐私屏') }}</button>
            <button v-if="!info.viewOnly" class="chat-btn" :class="{ on: paused }" :title="paused ? tr('恢复对方的键鼠操作') : tr('临时禁止对方操作键鼠（对方仍可查看）')" @click="togglePause">{{ paused ? tr('恢复操作') : tr('暂停操作') }}</button>
            <button class="chat-btn" :class="{ on: open }" :title="tr('和对方聊天')" @click="setOpen(!open)">{{ tr('聊天') }}<b v-if="unread">{{ unread }}</b></button>
            <button v-if="info.blockable" class="chat-btn block-btn" :title="blockArmed ? tr('再点一次：断开并拉黑，对方以后连不上本机') : tr('不认识对方？断开并拉黑（在设置 → 连接记录里可移出黑名单）')" @click="pressBlock">{{ blockArmed ? tr('确认拉黑') : tr('断开并拉黑') }}</button>
            <button class="end" @click="disconnect">{{ style === 'focus' ? tr('结束') : tr('断开') }}</button>
        </div>
        <div v-if="open" class="chat">
            <div ref="list" class="list">
                <div v-if="!messages.length" class="empty">{{ tr('可以在这里给对方留言，对方会在远程窗口里看到。') }}</div>
                <div v-for="(m, i) in messages" :key="i" class="msg" :class="m.from">
                    <span class="bubble">{{ m.text }}</span><small>{{ m.name ? m.name + ' · ' : '' }}{{ time(m.at) }}</small>
                </div>
            </div>
            <div class="input-row">
                <input id="bar-chat" v-model="draft" maxlength="2000" :placeholder="tr('输入消息，回车发送')" @keydown.enter.prevent="send" />
                <button :disabled="!draft.trim()" @click="send">{{ tr('发送') }}</button>
            </div>
        </div>
    </div>
</template>

<style>
/* 只作用于本窗口（所有窗口共用一份样式表，不能写成全局 html, body） */
html:has(body[data-page='bar']), body[data-page='bar'], body[data-page='bar'] #app { background: transparent !important; overflow: hidden; }
</style>
<style scoped>
.wrap { height: 100vh; display: flex; flex-direction: column; gap: 6px; }
.bar { height: 44px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 6px 0 14px; background: rgba(24, 26, 36, 0.94); color: #fff; border-radius: var(--radius-pill); font-size: 12px; -webkit-app-region: drag; }
.wrap[data-style='console'] .bar { background: rgba(60, 12, 24, 0.94); border: 1px solid rgba(244, 63, 94, 0.5); border-radius: var(--radius); }
.pill { -webkit-app-region: no-drag; align-self: flex-end; flex: none; height: 30px; width: auto; min-width: 100px; display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 0 12px; border: 0; border-radius: var(--radius-pill); background: rgba(24, 26, 36, 0.86); color: #fff; font-size: 12px; font-variant-numeric: tabular-nums; cursor: pointer; }
.pill.edge { flex-direction: column; gap: 4px; padding: 0; min-width: 0; width: 52px; border-radius: 12px 0 0 12px; height: 78px; font-size: 11px; }
.pill-label { font-weight: 600; letter-spacing: 1px; }
.pill-time { opacity: 0.8; font-size: 10px; }
.pill:hover { background: rgba(24, 26, 36, 0.96); }
.pill.paused .live { background: #f59e0b; box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.25); }
.live { width: 8px; height: 8px; border-radius: 50%; background: #ef4444; flex: none; box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.3); animation: livePulse 1.6s ease-in-out infinite; } /* 红色呼吸点：提醒正在被远程 */
@keyframes livePulse { 50% { box-shadow: 0 0 0 6px rgba(239, 68, 68, 0.08); } }
.text { flex: 1; min-width: 0; }
.chat-btn, .end { -webkit-app-region: no-drag; height: 28px; padding: 0 12px; border: 0; border-radius: var(--radius-pill); cursor: pointer; font-size: 12px; flex: none; }
.chat-btn { background: rgba(255, 255, 255, 0.2); color: #fff; }
.chat-btn:hover { background: rgba(255, 255, 255, 0.3); }
.chat-btn.on { background: rgba(255, 255, 255, 0.28); }
.chat-btn b { display: inline-block; min-width: 16px; margin-left: 4px; padding: 0 4px; border-radius: 8px; background: #ef4444; font-size: 10px; line-height: 16px; }
.end { background: #dc2626; color: #fff; }
.chat-btn.hang { background: rgba(220, 38, 38, 0.6); }
.chat-btn.block-btn { background: transparent; box-shadow: inset 0 0 0 1px rgba(252, 165, 165, 0.7); color: #fecaca; }
.chat-btn.block-btn:hover { background: rgba(220, 38, 38, 0.25); }
.ask { -webkit-app-region: no-drag; color: #fbbf24; flex: none; }
.chat { flex: 1; min-height: 0; display: flex; flex-direction: column; background: rgba(24, 26, 36, 0.96); border-radius: var(--radius-lg); padding: 10px; color: #fff; }
.list { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 6px; }
.empty { color: rgba(255, 255, 255, 0.55); font-size: 12px; padding: 6px; line-height: 1.6; }
.msg { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; }
.msg.me { align-items: flex-end; }
.bubble { max-width: 85%; padding: 6px 10px; border-radius: var(--radius); background: rgba(255, 255, 255, 0.12); font-size: 13px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
.msg.me .bubble { background: #4f46e5; }
.msg small { font-size: 10px; color: rgba(255, 255, 255, 0.45); }
.input-row { display: flex; gap: 6px; margin-top: 8px; }
.input-row input { flex: 1; min-width: 0; height: 32px; padding: 0 10px; border: 1px solid rgba(255, 255, 255, 0.2); border-radius: var(--radius-sm); background: rgba(255, 255, 255, 0.08); color: #fff; outline: none; }
.input-row button { height: 32px; padding: 0 14px; border: 0; border-radius: var(--radius-sm); background: #4f46e5; color: #fff; cursor: pointer; }
.input-row button:disabled { opacity: 0.5; cursor: default; }
</style>
