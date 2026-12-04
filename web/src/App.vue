<script setup>
import Icon from '@uremote/shared/ui/Icon.vue';
// 网页控制端（PWA）：连接页 → 远程画面。手机、平板、任意电脑浏览器可用。
import PasswordInput from '@uremote/shared/ui/PasswordInput.vue';
import { ref, shallowRef, computed, watch, onMounted, nextTick } from 'vue';
import RemoteView from '@uremote/shared/ui/RemoteView.vue';
import { useRemoteSession } from '@uremote/shared/ui/useRemoteSession.js';
import NetCheck from '@uremote/shared/ui/NetCheck.vue';
import ScreenHelp from './ScreenHelp.vue';
import { applyAppearance, STYLES, ACCENTS, RADIUS_MAX } from '@uremote/shared/theme';
import { t, locale, setLocale } from '@uremote/shared/i18n';
import { normalizeDeviceCode, formatDeviceCode, parseCredentials } from '@uremote/shared/identity';
import { store, touchRecent, removeRecent, renameRecent, thumbs, saveThumb, signalUrl, DEFAULT_SIGNAL_URL, webIdentity, webDeviceName, toggleFav, hasSavedPassword, savePassword, loadPassword, forgetPassword, forgetAllPasswords } from './store.js';
import { bindPush, pushInfo, boundDevices, unbindPush } from './push.js';

const touch = Boolean(window.matchMedia?.('(pointer: coarse)').matches || (navigator.maxTouchPoints > 0 && !window.matchMedia?.('(any-pointer: fine)').matches)); // 触屏笔记本有触控板 / 鼠标：按电脑处理
const view = ref('home'); // home | session | settings | help
const canHelpShare = !('ontouchstart' in window) && Boolean(navigator.mediaDevices?.getDisplayMedia); // 网页求助：电脑浏览器才能共享屏幕
const code = ref('');
const password = ref('');
const step = ref('code'); // 极简风格：先输设备码再输密码
const pwdInput = ref(null);
watch(step, (v) => v === 'password' && nextTick(() => pwdInput.value?.focus()));
const error = ref('');
// 会话对象不能深度响应化（其中的 stream 是 shallowRef，会被自动解包）
const remote = shallowRef(null);
// 手机上传、接收文件时不让屏幕自动熄灭（熄屏后网页被挂起，传输会中断）；传完或页面切到后台即释放
let transferWake = null;
let wakePending = false;
const transferBusy = computed(() => Boolean(remote.value?.state.transfers?.some((t) => ['queued', 'waiting', 'sending', 'receiving'].includes(t.state))) || (touch && view.value === 'session' && remote.value?.state.stage === 'connected')); // 传文件，或手机上正在远程：不让屏幕熄灭
async function syncTransferWake() {
    const want = transferBusy.value && document.visibilityState === 'visible';
    if (want && !transferWake && !wakePending && navigator.wakeLock) {
        wakePending = true;
        try {
            const lock = await navigator.wakeLock.request('screen');
            lock.addEventListener?.('release', () => transferWake === lock && (transferWake = null));
            transferWake = lock;
        } catch {
            /* 浏览器不允许 */
        } finally {
            wakePending = false;
        }
        if (!(transferBusy.value && document.visibilityState === 'visible')) syncTransferWake(); // 申请期间传完了或切到后台：按最新状态再对一次
    } else if (!transferBusy.value && transferWake) {
        const lock = transferWake;
        transferWake = null;
        lock.release().catch(() => {});
    }
}
watch(transferBusy, syncTransferWake);
document.addEventListener('visibilitychange', syncTransferWake); // 切回前台：浏览器已在后台自动释放，传输还没完就重新申请
const darkQuery = window.matchMedia?.('(prefers-color-scheme: dark)');
const applied = ref(applyAppearance(store.appearance, darkQuery?.matches));
watch(() => ({ ...store.appearance }), (value) => (applied.value = applyAppearance(value, darkQuery?.matches)), { deep: true });
darkQuery?.addEventListener?.('change', () => (applied.value = applyAppearance(store.appearance, darkQuery.matches)));

// 安装提示：Android 原生提示；iOS 图文引导
const installEvent = ref(null);
const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone;
const showInstall = computed(() => !standalone && !store.installHintDismissed && (installEvent.value || isIos));
window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installEvent.value = event;
});
async function install() {
    if (installEvent.value) {
        installEvent.value.prompt();
        installEvent.value = null;
    }
}

// 手机提醒绑定（电脑上的二维码：#push=设备码.口令）
const pushBind = ref(null); // { code, token, busy, done, msg, name }
const pushList = ref([]); // 已绑定的电脑
async function removePush(code) {
    await unbindPush(code);
    pushList.value = await boundDevices();
}
async function doBindPush() {
    const b = pushBind.value;
    if (!b || b.busy) return;
    b.busy = true;
    b.msg = '';
    try {
        const r = await bindPush(b.code, b.token);
        b.done = Boolean(r.ok);
        if (r.ok) pushList.value = await boundDevices();
        b.msg = r.ok ? t('已开启：「{name}」被连接或有人请求控制时，这部手机会收到提醒。可以关闭本页。', { name: r.name || t('这台电脑') }) : r.error || t('绑定失败');
    } catch (error) {
        b.msg = t('绑定失败：') + (error.message || t('网络错误'));
    } finally {
        b.busy = false;
    }
}
onMounted(() => {
    const pm = /[#&]push=(\d{9})\.([A-Za-z0-9_-]{8,64})/.exec(location.hash);
    if (pm) {
        pushBind.value = { code: pm[1], token: pm[2], busy: false, done: false, msg: '', name: null };
        history.replaceState(null, '', location.pathname);
        pushInfo(pm[1], pm[2]).then((r) => pushBind.value && (pushBind.value.name = r.ok ? r.name || '' : false, !r.ok && (pushBind.value.msg = r.error || t('绑定码无效'))));
    }
    boundDevices().then((list) => (pushList.value = list));
});
onMounted(() => {
    // 邀请链接 #c=设备码
    const match = /c=(\d{9})/.exec(location.hash);
    const key = /[#&]k=([A-Z2-9]{12})\b/.exec(location.hash); // 扫码一次性口令（只在内存里，不保存）
    if (match) {
        code.value = formatDeviceCode(match[1]);
        step.value = 'password';
        hubPwd.value = true; // 设备中心风格：露出密码框（只设 step 时那里看不到，扫码后还得再点“下一步”）
        if (key) [scanKey.value, scanFor] = [key[1], match[1]]; // 一次性扫码口令：不填进密码框（和对方电脑上的临时密码不是一回事）
        history.replaceState(null, '', location.pathname);
        // 不自动连接：链接可能是别人发来、指向陌生电脑的。设备码已填好，看一眼再点“连接”（对方电脑仍需点允许）
        if (key) error.value = t('已填好设备码 {code}，确认是你要连接的电脑后点“连接”（已带上一次性扫码口令，无需输入密码）', { code: code.value });
    }
});

const scanKey = ref(''); // 扫码带来的一次性口令（只能用一次；密码框里填了密码就用密码）
let scanFor = ''; // 口令对应的设备码
watch(code, (value) => scanKey.value && normalizeDeviceCode(value) !== scanFor && (scanKey.value = '')); // 改了设备码：口令不属于新电脑，清掉（占位文字也随之恢复）
const pad = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'paste', '0', 'del'];
/** 数字键盘上的“粘贴”：读取剪贴板里对方发来的设备码（整段邀请也能识别） */
async function pastePad() {
    try {
        const text = await navigator.clipboard.readText();
        const parsed = parseCredentials(text);
        const digits = parsed ? parsed.code : String(text || '').replace(/\D/g, '').slice(0, 9);
        if (!normalizeDeviceCode(digits)) return (error.value = t('剪贴板里没有设备码'));
        code.value = formatDeviceCode(digits);
        if (parsed?.password) password.value = parsed.password;
        error.value = '';
    } catch {
        error.value = t('浏览器没有允许读取剪贴板，请手动输入');
    }
}
function press(key) {
    const digits = code.value.replace(/\D/g, '');
    if (key === 'del') code.value = formatDeviceCode(digits.slice(0, -1)) || digits.slice(0, -1);
    else if (key !== 'paste' && digits.length < 9) {
        const next = digits + key;
        code.value = next.length === 9 ? formatDeviceCode(next) : next;
    }
}

/** 粘贴对方发来的整段信息（含设备码和密码）：两项一起填好 */
function onPaste(event) {
    const parsed = parseCredentials(event.clipboardData?.getData('text') || '');
    if (!parsed) return;
    event.preventDefault();
    code.value = formatDeviceCode(parsed.code);
    if (parsed.password) password.value = parsed.password;
    error.value = '';
}

function connect(target = code.value) {
    error.value = '';
    const deviceCode = normalizeDeviceCode(target);
    if (!deviceCode) return (error.value = t('设备码应为 9 位数字'));
    // 已在输入密码这一步仍不填：向对方请求控制（对方需开启该功能并点允许）
    if (!password.value.trim() && !scanKey.value && applied.value.style === 'focus' && step.value !== 'password') {
        step.value = 'password';
        return (error.value = t('请输入对方的密码；不填则向对方请求控制'));
    }
    // 浏览器剪贴板：读取需要用户点击触发并授权，写入在页面有焦点时可用；失败时可在剪贴板面板手动复制
    const session = useRemoteSession({
        touch: Boolean(touch), // 触屏：不请求本机绘制光标（屏幕上没有本机光标，对方的光标不能藏）
        clipboard: {
            read: () => {
                if (!navigator.clipboard?.readText) throw new Error(t('浏览器不支持读取剪贴板'));
                return navigator.clipboard.readText();
            },
            write: async (text, html) => {
                if (!navigator.clipboard?.writeText) throw new Error(t('浏览器不支持写入剪贴板'));
                // 带格式的内容：浏览器支持时一起写入（粘到文档、邮件里保留格式），否则只写纯文字
                if (html && navigator.clipboard.write && globalThis.ClipboardItem) {
                    try {
                        return await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })]);
                    } catch {
                        /* 不允许写入 HTML：退回纯文字 */
                    }
                }
                return navigator.clipboard.writeText(text);
            },
            readImage: async () => {
                if (!navigator.clipboard?.read) return null;
                for (const item of await navigator.clipboard.read()) {
                    const type = item.types.find((t) => t.startsWith('image/'));
                    if (type) return item.getType(type);
                }
                return null;
            }
        }
    });
    remote.value = session;
    view.value = 'session';
    if (history.state?.uremote !== 'session') history.pushState({ uremote: 'session' }, '');
    // 扫码口令只用一次、且只用于扫到的那台电脑：取出后立刻清掉（再次连接留空密码时走“请求对方允许”，不再发已失效的口令）
    const oneTime = !password.value.trim() && scanKey.value && scanFor === deviceCode ? scanKey.value : '';
    scanKey.value = '';
    webIdentity().then((identity) => session.connect({ signalUrl: signalUrl(), code: deviceCode, password: password.value.trim() || oneTime, scan: Boolean(oneTime), identity, name: webDeviceName(), prefs: { preset: store.ctlPreset, audio: store.ctlAudio } }));
    lastCode.value = deviceCode;
    const name = store.recent.find((item) => item.code === deviceCode)?.name || '';
    const entered = password.value;
    const fromVault = usedSaved;
    usedSaved = false;
    const stop = watch(
        () => [session.state.stage, session.state.authKind],
        ([stage, authKind]) => {
            if (stage === 'connected' && authKind) { // 两者到达先后不定：等对方告知密码类型后再处理
                touchRecent(deviceCode, name);
                password.value = '';
                // 只记固定密码（临时密码会变、扫码口令一次性，不记）
                if (authKind === 'fixed' && entered && !fromVault) {
                    if (store.rememberPasswords && hasSavedPassword(deviceCode)) savePassword(deviceCode, entered).catch(() => {}); // 已记住过这台：更新为新密码
                    else if (!store.rememberDeclined.includes(deviceCode)) rememberOffer.value = { code: deviceCode, name, password: entered }; // 每台设备单独问一次（同意过别的设备不代表这台也静默保存）
                }
                stop();
            } else if (stage === 'failed' || stage === 'ended') {
                // 用保存的密码却被拒（对方改了密码）：删掉，下次手动输入
                if (fromVault && session.state.message === '密码错误') forgetPassword(deviceCode); // 只在明确的密码错误时删（被锁定、对方关了临时密码时密码本身没错）
                stop();
            }
        }
    );
    // 横屏全屏体验
    if (touch) document.documentElement.requestFullscreen?.().catch(() => {});
}

// 记住密码的一步确认：密码在确认前只放在内存里（关掉页面即丢弃）
const rememberOffer = ref(null);
async function acceptRemember() {
    const offer = rememberOffer.value;
    rememberOffer.value = null;
    if (!offer) return;
    store.rememberPasswords = true;
    try {
        await savePassword(offer.code, offer.password);
    } catch {
        error.value = t('这个浏览器无法加密保存密码');
    }
}
function declineRemember() {
    const offer = rememberOffer.value;
    rememberOffer.value = null;
    if (offer && !store.rememberDeclined.includes(offer.code)) store.rememberDeclined = [...store.rememberDeclined, offer.code].slice(-100);
}

// 返回键：远程中按一次提示，2.5 秒内再按才退出（误触侧滑返回不会断开）
let backArmedAt = 0;
window.addEventListener('popstate', () => {
    if (view.value !== 'session' || !remote.value) return;
    if (Date.now() - backArmedAt < 2500) return leave();
    backArmedAt = Date.now();
    history.pushState({ uremote: 'session' }, '');
    remote.value.notify?.('再按一次返回退出远程', 2500);
});
window.addEventListener('beforeunload', (event) => {
    if (view.value === 'session' && ['connected', 'reconnecting'].includes(remote.value?.state.stage)) {
        event.preventDefault();
        event.returnValue = '';
    }
});

const lastCode = ref('');
function leave() {
    setTimeout(refreshOnline, 500);
    remote.value?.disconnect();
    remote.value = null;
    view.value = 'home';
    if (history.state?.uremote === 'session') history.back(); // 撤掉进入远程时加的那层历史
    if (window.__uremoteReload) setTimeout(() => location.reload(), 300); // 远程期间网页已更新：回到首页后换成新版
    if (document.fullscreenElement) document.exitFullscreen?.();
}

// 最近连接的在线状态：页面可见时每 30 秒查一次
const online = ref({});
async function refreshOnline() {
    const codes = store.recent.map((r) => r.code).slice(0, 20);
    if (!codes.length || document.visibilityState !== 'visible' || view.value !== 'home') return;
    try {
        const base = signalUrl().replace(/^ws/i, 'http').replace(/\/+$/, '');
        const res = await fetch(`${base}/presence?codes=${codes.join(',')}`, { cache: 'no-store' });
        if (res.ok) online.value = (await res.json()).online || {};
    } catch {
        /* 离线时保留上次结果 */
    }
}
onMounted(() => {
    refreshOnline();
    setInterval(refreshOnline, 30000);
    document.addEventListener('visibilitychange', refreshOnline);
});
// 改名
const renaming = ref('');
const renameDraft = ref('');
function startRename(item) {
    renaming.value = item.code;
    renameDraft.value = item.name || '';
}
function commitRename() {
    if (renaming.value) renameRecent(renaming.value, renameDraft.value);
    renaming.value = '';
}

let usedSaved = false;
function clearSaved() {
    forgetAllPasswords();
    error.value = '';
}
watch(() => store.rememberPasswords, (on) => !on && forgetAllPasswords()); // 关掉即清空已记住的密码
/** 点最近连接：记住了密码就直接连接，否则填好设备码等输入密码 */
async function pickRecent(item) {
    code.value = formatDeviceCode(item.code);
    step.value = 'password';
    hubPwd.value = true; // 设备中心：在连接栏露出密码框
    if (!store.rememberPasswords || !hasSavedPassword(item.code)) nextTick(() => (window.scrollTo({ top: 0, behavior: 'smooth' }), hubPwdInput.value?.focus?.()));
    if (!store.rememberPasswords || !hasSavedPassword(item.code)) return; // 关掉“记住密码”后不再自动使用
    const saved = await loadPassword(item.code);
    if (!saved) return;
    password.value = saved;
    usedSaved = true;
    connect(item.code);
}
const recentSorted = computed(() => [...store.recent].sort((a, b) => Number(Boolean(b.fav)) - Number(Boolean(a.fav))));
// ---------- 设备中心风格 ----------
const HUB_TABS = [['all', '全部'], ['online', '在线'], ['fav', '收藏']];
const hubTab = ref('all');
const hubMenu = ref('');
const hubPwd = ref(false);
const hubPwdInput = ref(null);
const hubFilter = (tab) => (item) => (tab === 'online' ? online.value[item.code] : tab === 'fav' ? item.fav : true);
const hubCount = (tab) => store.recent.filter(hubFilter(tab)).length;
// 在线的排前面，其次收藏，再按最近连接
const hubList = computed(() => recentSorted.value.filter(hubFilter(hubTab.value)).sort((a, b) => Number(Boolean(online.value[b.code])) - Number(Boolean(online.value[a.code]))));
/** 连接栏：先填设备码点“下一步”再出密码框；已出密码框时直接连接 */
function hubGo() {
    if (hubPwd.value) return connect();
    if (!normalizeDeviceCode(code.value)) return (error.value = t('设备码应为 9 位数字'));
    error.value = '';
    hubPwd.value = true;
    nextTick(() => hubPwdInput.value?.focus?.());
}
const removeArmed = ref('');
let removeTimer = null;
function removeRecentItem(code) {
    if (removeArmed.value !== code) {
        removeArmed.value = code;
        clearTimeout(removeTimer);
        removeTimer = setTimeout(() => (removeArmed.value = ''), 3000);
        return;
    }
    removeArmed.value = '';
    forgetPassword(code);
    removeRecent(code);
}

function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.();
}
</script>

<template>
    <RemoteView v-if="view === 'session' && remote" :remote="remote" :style="applied.style" :touch="touch" :fit="store.ctlFit" :show-stats="store.ctlStats" :auto-clipboard="store.ctlClipboard && !touch" :title="t('正在连接')" @close="leave" @fullscreen="fullscreen" @thumb="(img) => remote?.state.stage === 'connected' && lastCode && saveThumb(lastCode, img)" />

    <ScreenHelp v-else-if="view === 'help'" @close="view = 'home'" />
    <main v-else-if="view === 'settings'" class="page">
        <header class="bar"><button class="btn ghost sm back-btn" @click="view = 'home'"><Icon name="chevron-left" size="16" />{{ t('返回') }}</button><b>{{ t('设置') }}</b></header>
        <section class="card">
            <div class="label">{{ t('连接') }}</div>
            <label class="row toggle"><input v-model="store.rememberPasswords" type="checkbox" /> <span class="tl">{{ t('记住密码') }}<small>{{ t('每台设备用固定密码连上后询问一次；加密保存在本浏览器，关掉即全部清除') }}</small></span></label>
            <p class="hint">{{ t('只记固定密码（临时密码、扫码口令不记），加密后只保存在这个浏览器里，不会上传。公用电脑请不要开启。') }}</p>
            <button class="btn soft sm" style="margin-top: 8px" @click="clearSaved">{{ t('清除所有已记住的密码') }}</button>
        </section>
        <section v-if="pushList.length" class="card">
            <div class="label">{{ t('手机提醒') }}</div>
            <p class="hint">{{ t('这部手机会收到以下电脑的远程提醒：') }}</p>
            <div v-for="d in pushList" :key="d.code" class="row" style="margin-top: 8px">
                <span class="grow">{{ d.name || t('电脑') }} <span class="hint mono">{{ formatDeviceCode(d.code) }}</span></span>
                <button class="btn soft warn-text sm" @click="removePush(d.code)">{{ t('不再接收') }}</button>
            </div>
        </section>
        <section class="card">
            <div class="label">语言 / Language</div>
            <div class="seg"><button :class="{ on: locale === 'zh' }" @click="setLocale('zh')">中文</button><button :class="{ on: locale === 'en' }" @click="setLocale('en')">English</button></div>
        </section>
        <section class="card">
            <div class="label">{{ t('界面风格') }}</div>
            <div class="seg wrap"><button v-for="s in STYLES" :key="s.id" :class="{ on: store.appearance.style === s.id }" @click="store.appearance.style = s.id">{{ t(s.name) }}</button></div>
            <p class="hint">{{ t('手机上远程时会自动换成可拖动的“工具”悬浮按钮，不挡画面。') }}</p>
            <div class="label" style="margin-top: 14px">{{ t('亮暗模式') }}</div>
            <div class="seg"><button v-for="m in [['auto', t('跟随系统')], ['light', t('亮色')], ['dark', t('暗色')]]" :key="m[0]" :class="{ on: store.appearance.mode === m[0] }" @click="store.appearance.mode = m[0]">{{ m[1] }}</button></div>
            <div class="label" style="margin-top: 14px">{{ t('主题色') }}</div>
            <div class="swatches">
                <button v-for="a in ACCENTS" :key="a.id" class="swatch" :class="{ on: store.appearance.accent === a.color }" :style="{ background: a.color }" :aria-label="t(a.name)" @click="store.appearance.accent = a.color"></button>
                <label class="swatch custom" :aria-label="t('自定义颜色')" :title="t('自定义颜色')"><input type="color" :value="store.appearance.accent" @input="store.appearance.accent = $event.target.value" /><Icon name="plus" size="16" /></label>
            </div>
            <div class="label" style="margin-top: 14px">{{ t('圆角') }}</div>
            <input v-model.number="store.appearance.radius" class="range" type="range" min="0" :max="RADIUS_MAX" step="0.05" />
        </section>
        <section class="card">
            <div class="label">{{ t('远程画面') }}</div>
            <div class="seg wrap"><button v-for="p in [['saver', t('省流')], ['smooth', t('流畅')], ['balanced', t('均衡')], ['quality', t('画质')], ['ultra', t('原画')]]" :key="p[0]" :class="{ on: store.ctlPreset === p[0] }" @click="store.ctlPreset = p[0]">{{ p[1] }}</button></div>
            <p class="hint">{{ t('默认画质。流畅保帧率，画质保清晰；远程中也可在工具条“画面”里切换。') }}</p>
            <div class="label" style="margin-top: 14px">{{ t('显示方式') }}</div>
            <div class="seg"><button :class="{ on: store.ctlFit === 'contain' }" @click="store.ctlFit = 'contain'">{{ t('适应屏幕') }}</button><button :class="{ on: store.ctlFit === 'fill' }" @click="store.ctlFit = 'fill'">{{ t('铺满屏幕') }}</button></div>
            <label class="toggle"><input v-model="store.ctlStats" type="checkbox" /> <span class="tl">{{ t('显示线路、延迟与帧率') }}</span></label>
            <label class="toggle"><input v-model="store.ctlAudio" type="checkbox" /> <span class="tl">{{ t('连接后自动开启对方电脑的声音') }}</span></label>
            <label v-if="!touch" class="toggle"><input v-model="store.ctlClipboard" type="checkbox" /> <span class="tl">{{ t('切回远程页面时自动把复制的文字发给对方') }}<small>{{ t('浏览器会询问剪贴板权限') }}</small></span></label>
        </section>
        <section class="card">
            <div class="label">{{ t('网络诊断') }}</div>
            <NetCheck :signal-url="signalUrl()" />
        </section>
        <details class="card adv-card" :open="Boolean(store.customSignalUrl)">
            <summary class="label">{{ t('高级：信令服务地址') }}</summary>
            <input v-model.trim="store.customSignalUrl" class="input mono" :placeholder="DEFAULT_SIGNAL_URL" />
            <p v-if="store.customSignalUrl && !/^wss:\/\/\S+$/.test(store.customSignalUrl)" class="hint" style="color: var(--danger)">{{ t('地址需以 wss:// 开头，否则不会保存') }}</p>
            <p class="hint">{{ t('留空使用默认地址，一般无需修改。') }}</p>
        </details>
    </main>

    <main v-else class="page home" :data-style="applied.style">
        <header class="bar">
            <span class="logo"></span><b>uRemote</b><span class="grow"></span>
            <button class="btn ghost icon-btn" :aria-label="t('设置')" :title="t('设置')" @click="view = 'settings'"><Icon name="settings" size="20" /></button>
        </header>
        <p class="lead">{{ t('用手机、平板或浏览器控制你的电脑') }}</p>

        <div v-if="showInstall" class="install">
            <span class="grow">{{ isIos ? t('点击 Safari 底部的“分享”，选择“添加到主屏幕”，像 App 一样使用') : t('安装到主屏幕，像 App 一样使用') }}</span>
            <button v-if="installEvent" class="btn primary sm" @click="install">{{ t('安装') }}</button>
            <button class="btn ghost sm" :aria-label="t('关闭')" @click="store.installHintDismissed = true"><Icon name="x" size="16" /></button>
        </div>

        <div v-if="rememberOffer" class="card remember">
            <b>{{ t('记住「{name}」的密码，下次点一下就连？', { name: rememberOffer.name || formatDeviceCode(rememberOffer.code) }) }}</b>
            <p class="hint">{{ t('密码加密后只保存在这台设备的浏览器里，可在设置里随时清空。') }}<template v-if="isIos && !standalone">{{ t('建议先“添加到主屏幕”：iPhone 长时间不打开的网页，Safari 可能清掉保存的数据。') }}</template></p>
            <div class="row"><span class="grow"></span><button class="btn sm" @click="declineRemember">{{ t('不用') }}</button><button class="btn primary sm" @click="acceptRemember">{{ t('记住') }}</button></div>
        </div>

        <!-- 风格 0 · 设备中心：上方一条连接栏，下面是带画面缩略图的设备卡片墙（在线的一眼看到，点一下就连） -->
        <template v-if="applied.style === 'hub'">
            <section class="card hub-connect">
                <div class="hub-row">
                    <input v-model="code" class="input code-input" inputmode="numeric" maxlength="11" :placeholder="t('输入对方设备码')" @paste="onPaste" @keydown.enter="hubGo" />
                    <button class="btn primary hub-go" @click="hubGo">{{ hubPwd ? t('连接') : t('下一步') }}</button>
                </div>
                <PasswordInput v-if="hubPwd" ref="hubPwdInput" v-model="password" class="input" :placeholder="scanKey ? t('已带上一次性扫码口令，无需输入密码') : t('对方的密码（不填则请求对方允许）')" @keydown.enter="connect()" @paste="onPaste" />
            </section>
            <div v-if="error" class="error">{{ error }}</div>
            <template v-if="store.recent.length">
                <div class="hub-tabs" role="tablist">
                    <button v-for="tb in HUB_TABS" :key="tb[0]" role="tab" :aria-selected="hubTab === tb[0]" :class="{ on: hubTab === tb[0] }" @click="hubTab = tb[0]">{{ t(tb[1]) }}<small>{{ hubCount(tb[0]) }}</small></button>
                </div>
                <div v-if="hubList.length" class="hub-grid">
                    <div v-for="item in hubList" :key="item.code" class="hub-card" :class="{ off: !online[item.code] }">
                        <button class="hub-shot" :aria-label="t('连接 ') + (item.name || formatDeviceCode(item.code))" @click="pickRecent(item)">
                            <img v-if="thumbs[item.code]" :src="thumbs[item.code]" alt="" />
                            <Icon v-else name="monitor" size="30" />
                            <span class="hub-state" :class="{ on: online[item.code] }"><i></i>{{ online[item.code] ? t('在线') : t('离线') }}</span>
                            <Icon v-if="item.fav" class="hub-fav" name="star" size="14" />
                        </button>
                        <div class="hub-meta">
                            <template v-if="renaming === item.code">
                                <input v-model="renameDraft" class="input rename" maxlength="40" :placeholder="t('给这台电脑起个名字')" autofocus @keydown.enter="commitRename" @keydown.esc="renaming = ''" @blur="commitRename" />
                            </template>
                            <template v-else>
                                <div class="grow hub-text">
                                    <b class="ellipsis">{{ item.name || formatDeviceCode(item.code) }}</b>
                                    <small class="ellipsis">{{ item.name ? formatDeviceCode(item.code) : t('上次 ') + new Date(item.lastAt).toLocaleDateString() }}{{ hasSavedPassword(item.code) ? t(' · 已记住密码') : '' }}</small>
                                </div>
                                <button class="btn ghost sm act32" :aria-label="t('更多操作')" :title="t('收藏、改名、移除')" @click="hubMenu = hubMenu === item.code ? '' : item.code"><Icon name="more" size="16" /></button>
                            </template>
                        </div>
                        <div v-if="hubMenu === item.code" class="hub-menu">
                            <button class="btn soft sm" @click="(toggleFav(item.code), (hubMenu = ''))">{{ item.fav ? t('取消收藏') : t('收藏') }}</button>
                            <button class="btn soft sm" @click="(startRename(item), (hubMenu = ''))">{{ t('改名') }}</button>
                            <button class="btn soft sm warn-text" :class="{ armed: removeArmed === item.code }" @click="removeRecentItem(item.code)">{{ removeArmed === item.code ? t('确认') : t('移除') }}</button>
                        </div>
                    </div>
                </div>
                <p v-else class="hint hub-empty">{{ hubTab === 'online' ? t('暂时没有在线的电脑') : t('还没有收藏的电脑：点设备卡片右下角的“…”可以收藏') }}</p>
            </template>
        </template>

        <!-- 风格 C：大号数字键盘 -->
        <section v-else-if="applied.style === 'focus'" class="focus-box">
            <template v-if="step === 'code'">
                <div class="hint">{{ t('输入电脑上显示的设备码') }}</div>
                <div class="big-code mono">{{ code || '— — —' }}</div>
                <div class="numpad">
                    <button v-for="k in pad" :key="k" class="key" :class="{ small: k === 'paste' }" @click="k === 'paste' ? pastePad() : press(k)">{{ k === 'del' ? '⌫' : k === 'paste' ? t('粘贴') : k }}</button>
                </div>
                <button class="btn primary lg block" @click="normalizeDeviceCode(code) ? (step = 'password') : (error = t('设备码应为 9 位数字'))">{{ t('下一步') }}</button>
            </template>
            <template v-else>
                <div class="hint">{{ t('设备码') }} {{ code }} <button class="link" @click="step = 'code'">{{ t('修改') }}</button></div>
                <PasswordInput ref="pwdInput" v-model="password" class="input lg-input" :placeholder="scanKey ? t('已带上一次性扫码口令，无需输入密码') : t('对方的密码（不填则请求对方允许）')" autofocus @keydown.enter="connect()" />
                <button class="btn primary lg block" @click="connect()">{{ t('连接') }}</button>
            </template>
        </section>

        <!-- 风格 A / B：表单 -->
        <section v-else class="card form">
            <div class="label">{{ t('对方设备码') }}</div>
            <input v-model="code" class="input code-input" inputmode="numeric" maxlength="11" :placeholder="t('9 位数字')" @paste="onPaste" />
            <div class="label" style="margin-top: 12px">{{ t('密码') }}</div>
            <PasswordInput v-model="password" class="input" :placeholder="scanKey ? t('已带上一次性扫码口令，无需输入密码') : t('对方的密码（不填则请求对方允许）')" @keydown.enter="connect()" @paste="onPaste" />
            <button class="btn primary lg block" style="margin-top: 14px" @click="connect()">{{ t('连接') }}</button>
        </section>

        <div v-if="error && applied.style !== 'hub'" class="error">{{ error }}</div>

        <section v-if="store.recent.length && applied.style !== 'hub'" class="card recent">
            <div class="label">{{ t('最近连接') }}</div>
            <div v-for="item in recentSorted" :key="item.code" class="item">
                <template v-if="renaming === item.code">
                    <input v-model="renameDraft" class="input rename" maxlength="40" :placeholder="t('给这台电脑起个名字')" autofocus @keydown.enter="commitRename" @keydown.esc="renaming = ''" @blur="commitRename" />
                </template>
                <button v-else class="pick" @click="pickRecent(item)">
                    <span class="ico" :class="{ shot: thumbs[item.code] }" :style="thumbs[item.code] ? { backgroundImage: `url(${thumbs[item.code]})` } : null"><Icon v-if="!thumbs[item.code]" name="monitor" size="22" /><i class="dot-on" :class="{ on: online[item.code] }"></i></span>
                    <span class="grow"><b class="ellipsis">{{ item.name || formatDeviceCode(item.code) }}<i v-if="hasSavedPassword(item.code)" class="saved" :title="t('已记住密码，点一下直接连接')">{{ t('已记住密码') }}</i></b><small class="ellipsis">{{ online[item.code] ? t('在线 · ') : '' }}{{ item.name ? formatDeviceCode(item.code) : t('上次 ') + new Date(item.lastAt).toLocaleDateString() }}</small></span>
                </button>
                <button v-if="renaming !== item.code" class="btn ghost sm act40 fav" :class="{ on: item.fav }" :aria-label="item.fav ? t('取消收藏') : t('收藏')" :title="item.fav ? t('取消收藏') : t('收藏（排在最前面）')" @click="toggleFav(item.code)"><Icon name="star" size="16" /></button>
                <button v-if="renaming !== item.code" class="btn ghost sm act40" :aria-label="t('改名')" :title="t('改名')" @click="startRename(item)"><Icon name="edit" size="16" /></button>
                <button class="btn ghost sm act40 act-del" :class="{ armed: removeArmed === item.code }" :aria-label="removeArmed === item.code ? t('再点一次移除') : t('移除')" :title="removeArmed === item.code ? t('再点一次确认移除') : t('从最近连接移除')" @click="removeRecentItem(item.code)"><Icon :name="removeArmed === item.code ? 'check' : 'x'" size="16" /></button>
            </div>
        </section>
        <section v-if="!store.recent.length" class="card guide">
            <div class="label">{{ t('第一次使用') }}</div>
            <ol>
                <li>{{ t('在要被控制的电脑上安装 uTools，在插件市场搜索并安装“uRemote远程控制”。') }}</li>
                <li>{{ t('打开插件，首页会显示这台电脑的设备码和临时密码。') }}</li>
                <li>{{ t('在上面输入设备码和密码，点“连接”，对方电脑上点“允许”即可。') }}</li>
            </ol>
            <p class="hint">{{ t('经常远程自己的电脑？在插件“设置 → 被控与安全”里开启无人值守，用固定密码直接连，不用每次确认。') }}</p>
        </section>
        <button v-if="canHelpShare" class="btn ghost block help-entry" @click="view = 'help'">{{ t('需要别人帮忙？让对方看我的屏幕（本机不用装软件）') }}</button>
        <p class="foot hint">{{ t('画面与操作端到端加密。没有安装任何软件，关闭页面即结束。') }}</p>
    </main>
    <!-- 手机提醒绑定（覆盖在任何页面上方，不参与上面的页面切换） -->
    <div v-if="pushBind" class="push-mask">
        <section class="card push-card">
            <div class="label">{{ t('手机提醒') }}</div>
            <b>{{ t('接收「{name}」（{code}）的远程提醒', { name: pushBind.name || t('电脑'), code: formatDeviceCode(pushBind.code) }) }}</b>
            <p class="hint">{{ t('有人连接这台电脑、或请求控制它时，这部手机会弹出通知（不用打开本页）。') }}<b class="warn">{{ t('请确认这是你自己的电脑，不要扫别人给的二维码。') }}</b></p>
            <p v-if="pushBind.msg" class="hint" :class="{ err: !pushBind.done }">{{ pushBind.msg }}</p>
            <div class="row" style="margin-top: 12px; gap: 8px">
                <button v-if="!pushBind.done" class="btn primary grow" :disabled="pushBind.busy || pushBind.name === false" @click="doBindPush">{{ pushBind.busy ? t('正在开启…') : t('开启提醒') }}</button>
                <button class="btn soft" @click="pushBind = null">{{ pushBind.done ? t('完成') : t('取消') }}</button>
            </div>
        </section>
    </div>
</template>

<style>
html, body, #app { height: 100%; }
body { overscroll-behavior: none; }
</style>
<style scoped>
.hub-connect { display: flex; flex-direction: column; gap: 10px; }
.hub-row { display: flex; gap: 8px; }
.hub-row .input { flex: 1; min-width: 0; height: 46px; font-size: 17px; }
.hub-go { flex: none; height: 46px; padding: 0 18px; }
.hub-connect :deep(.input) { height: 46px; }
.hub-tabs { display: flex; gap: 6px; }
.hub-tabs button { display: inline-flex; align-items: center; gap: 5px; height: 32px; padding: 0 14px; border: 1px solid var(--border); border-radius: var(--radius-pill); background: var(--surface); color: var(--text-2); font-size: 13px; white-space: nowrap; cursor: pointer; }
.hub-tabs button small { color: var(--text-3); font-size: 11px; }
.hub-tabs button.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.hub-tabs button.on small { color: inherit; }
.hub-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
@media (min-width: 640px) { .hub-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
.hub-card { position: relative; display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); overflow: hidden; box-shadow: var(--shadow-sm); }
.hub-shot { position: relative; aspect-ratio: 16 / 10; display: flex; align-items: center; justify-content: center; border: 0; padding: 0; background: linear-gradient(135deg, var(--accent-soft), var(--surface-2)); color: var(--accent); cursor: pointer; }
.hub-shot img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.hub-card.off .hub-shot img { filter: grayscale(0.7) brightness(0.9); }
.hub-state { position: absolute; left: 6px; top: 6px; display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: var(--radius-pill); background: rgba(20, 20, 30, 0.62); color: #fff; font-size: 11px; }
.hub-state i { width: 6px; height: 6px; border-radius: 50%; background: #9ca3af; }
.hub-state.on i { background: #22c55e; }
.hub-fav { position: absolute; right: 6px; top: 6px; color: #f59e0b; fill: currentColor; }
.hub-meta { display: flex; align-items: center; gap: 4px; padding: 8px 6px 8px 10px; min-height: 52px; }
.hub-text { min-width: 0; display: flex; flex-direction: column; }
.hub-text b { font-size: 14px; }
.hub-text small { color: var(--text-3); font-size: 11px; }
.act32 { flex: none; min-width: 32px; height: 32px; padding: 0; }
.hub-menu { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 8px 10px; }
.hub-menu { display: grid !important; grid-template-columns: 1.4fr 1fr 1fr; }
.hub-menu .btn { min-width: 0; padding: 0 4px; font-size: 12px; white-space: nowrap; justify-content: center; }
.hub-menu .armed { background: var(--danger); color: #fff; }
.hub-empty { text-align: center; padding: 18px 0; }
.act-del.armed { color: var(--danger); background: color-mix(in srgb, var(--danger) 12%, transparent); }
.adv-card summary { cursor: pointer; list-style: none; }
.adv-card summary::-webkit-details-marker { display: none; }
.adv-card summary::before { content: ''; display: inline-block; width: 6px; height: 6px; margin: 0 8px 2px 2px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor; transform: rotate(-45deg); transition: transform 0.15s; }
.adv-card[open] summary::before { transform: rotate(45deg); }
.push-mask { position: fixed; inset: 0; z-index: 50; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(0, 0, 0, 0.4); }
.push-card { width: min(420px, 100%); }
.push-card b { display: block; margin: 6px 0 4px; font-size: 16px; }
.push-card .err { color: var(--danger); }
.push-card .warn { display: inline; margin: 0; font-size: inherit; color: var(--danger); }
.fav { color: var(--text-3); }
.fav.on { color: #d97706; }
.fav.on :deep(svg) { fill: currentColor; }
.saved { margin-left: 6px; padding: 1px 6px; border-radius: var(--radius-pill); background: var(--surface-2); color: var(--text-3); font-size: 10px; font-style: normal; font-weight: 400; vertical-align: 2px; }
.act40 { min-width: 40px; height: 40px; padding: 0; }
.act-del { margin-left: 4px; color: var(--text-3); }
.page { max-width: 520px; margin: 0 auto; min-height: 100%; padding: max(12px, env(safe-area-inset-top)) 16px max(16px, env(safe-area-inset-bottom)); display: flex; flex-direction: column; gap: 12px; }
.bar { display: flex; align-items: center; gap: 10px; height: 44px; }
.logo { width: 24px; height: 24px; border-radius: var(--radius-sm); background: linear-gradient(135deg, var(--accent), var(--accent-hover)); }
.lead { margin: 0; color: var(--text-2); font-size: 15px; }
.install { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-radius: var(--radius); background: var(--accent-soft); color: var(--accent); font-size: 13px; }
.form .input, .lg-input { height: 48px; font-size: 17px; }
.error { color: var(--danger); font-size: 13px; text-align: center; }
.remember { display: flex; flex-direction: column; gap: 8px; padding: 14px 16px; }
.remember .hint { margin: 0; line-height: 1.6; }
.remember .row { display: flex; gap: 8px; align-items: center; }
.recent .item { display: flex; align-items: center; gap: 6px; }
.guide ol { margin: 6px 0 4px; padding-left: 20px; font-size: 13px; line-height: 1.8; color: var(--text-2); }
.guide .hint { margin: 4px 0 0; }
.pick { flex: 1; min-width: 0; display: flex; align-items: center; gap: 12px; padding: 10px 4px; border: 0; background: transparent; text-align: left; cursor: pointer; }
.pick b { display: block; font-size: 14px; }
.pick small { color: var(--text-3); font-size: 12px; }
.ico { position: relative; width: 38px; height: 38px; border-radius: var(--radius); background: var(--accent-soft); display: flex; align-items: center; justify-content: center; flex: none; }
.recent .ico { width: 56px; }
.ico.shot { background-size: cover; background-position: center; }
.dot-on { position: absolute; right: -2px; bottom: -2px; width: 9px; height: 9px; border-radius: 50%; background: var(--text-3); border: 2px solid var(--surface); }
.dot-on.on { background: var(--ok); }
.rename { flex: 1; height: 38px; }
.focus-box { display: flex; flex-direction: column; align-items: center; gap: 14px; padding-top: 12px; }
.big-code { font-size: 34px; font-weight: 800; letter-spacing: 4px; min-height: 44px; }
.numpad { display: grid; grid-template-columns: repeat(3, 76px); gap: 12px; }
.key { height: 58px; border-radius: var(--radius-lg); border: 1px solid var(--border); background: var(--surface); font-size: 22px; cursor: pointer; color: var(--text); }
.key.small { font-size: 15px; color: var(--accent); }
.key:active { background: var(--surface-2); }
.link { border: 0; background: none; color: var(--accent); cursor: pointer; }
.seg { display: inline-flex; background: var(--surface-2); border-radius: var(--radius); padding: 3px; gap: 2px; }
.seg.wrap { flex-wrap: wrap; }
.seg button { border: 0; background: transparent; padding: 7px 12px; border-radius: var(--radius-sm); cursor: pointer; color: var(--text-2); }
.seg button.on { background: var(--surface); color: var(--text); box-shadow: var(--shadow-sm); }
.swatches { display: flex; gap: 10px; flex-wrap: wrap; }
.swatch { width: 32px; height: 32px; border-radius: 50%; border: 0; cursor: pointer; position: relative; display: flex; align-items: center; justify-content: center; }
.swatch.on { box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--text); }
.swatch.custom { background: var(--surface); color: var(--text-2); overflow: hidden; box-shadow: inset 0 0 0 1.5px var(--text-3); }
.swatch.custom:hover { color: var(--accent); box-shadow: inset 0 0 0 1.5px var(--accent); }
.swatch.custom input { position: absolute; inset: 0; opacity: 0; }
.range { width: 100%; accent-color: var(--accent); }
.toggle { display: flex; flex-direction: row-reverse; justify-content: space-between; align-items: flex-start; gap: 16px; margin-top: 12px; font-size: 14px; line-height: 20px; cursor: pointer; }
.toggle .tl { display: flex; flex-direction: column; min-width: 0; }
.toggle .tl small { margin-top: 1px; font-size: 12px; line-height: 18px; color: var(--text-3); }
.toggle input[type='checkbox'] { appearance: none; -webkit-appearance: none; flex: none; position: relative; width: 34px; height: 20px; margin: 0; border-radius: 10px; background: #a3acbd; cursor: pointer; transition: background 0.15s; }
.toggle input[type='checkbox']::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25); transition: transform 0.15s; }
.toggle input[type='checkbox']:checked { background: var(--accent); }
.toggle input[type='checkbox']:checked::after { transform: translateX(14px); }
.foot { text-align: center; margin-top: auto; }
</style>
