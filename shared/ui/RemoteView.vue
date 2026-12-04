<script setup>
// 远程画面与工具栏（插件会话窗口与网页端共用）。工具栏形态随界面风格变化：
//   clean   顶部收起式横条（鼠标移到顶部出现）
//   console 右侧竖排悬浮条 + 性能信息
//   focus   可拖动悬浮球 + 菜单
import { t as tr, locale } from '../src/i18n.js';
import { ref, isRef, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { attachInput, contentRect, normalizePoint } from '../src/pointer.js';
import { createLoopbackSender } from '../src/loopback.js';
import { shortcutsFor } from '../src/keymap.js';
import { ROUTE_TEXT, CLIPBOARD_MAX, CHAT_MAX } from './useRemoteSession.js';
import { formatBytes, PRINT_TYPES } from '../src/files.js';
import { requiredTierName } from '../src/entitlement.js';
import { fastRenderSupported } from '../src/fastrender.js';
import { viewPrefs, FPS_OPTIONS, CODEC_OPTIONS, TRACKPAD_SPEEDS, SPEEDS } from './viewPrefs.js';
import { drawInk, LASER_MS, cleanInkText, INK_TEXT_MAX } from '../src/ink.js';
import FileManager from './FileManager.vue';
import KeyPad from './KeyPad.vue';
import { attachGamepad, PAD_TEMPLATES } from '../src/gamepad.js';
import PasswordInput from './PasswordInput.vue';
import ScreenCrop from './ScreenCrop.vue';
import { cropStyle } from './screenCrop.js';
import Icon from './Icon.vue';

const props = defineProps({
    remote: { type: Object, required: true }, // useRemoteSession() 的返回值
    style: { type: String, default: 'clean' },
    title: { type: String, default: '' },
    touch: { type: Boolean, default: false }, // 触控设备（手机、平板）
    openWindow: { type: Function, default: null }, // 插件：请主窗口开独立窗口（超级桌面），返回 { send, close }
    askAi: { type: Function, default: null }, // 命令行 AI 助手（插件里经 uTools 自带 AI；网页端没有）
    autoClipboard: { type: Boolean, default: false }, // 窗口获得焦点时自动把本机剪贴板同步给对方（插件）
    canReveal: { type: Boolean, default: false }, // 收到的文件可“在文件夹中显示”（插件）
    canMini: { type: Boolean, default: false }, // 可缩成置顶小窗（插件独立窗口）
    startPanel: { type: String, default: '' }, // 连上后自动打开的面板：fm / shell / tunnel
    watchOnly: { type: Boolean, default: false }, // 观看模式：只看不操作（可随时切换为控制）
    otherSessions: { type: Array, default: () => [] }, // 其他打开的远程窗口 [{ id, name, stage }]
    fit: { type: String, default: 'contain' }, // 画面显示：contain 适应窗口（保持比例）/ fill 铺满
    showStats: { type: Boolean, default: true } // 显示线路、延迟、帧率
});
const emit = defineEmits(['close', 'fullscreen', 'reveal', 'mini', 'thumb', 'switch', 'opacity', 'fit']);
// 置顶小窗：缩到屏幕角落保持在最上层，边看远程边做别的事；只留画面，悬停显示“还原”
const mini = ref(false);
function toggleMini() {
    mini.value = !mini.value;
    panel.value = '';
    menuOpen.value = false;
    if (!mini.value) miniOpacity.value = 1;
    else {
        miniSince = Date.now();
        fmOpen.value = false; // 小窗放不下文件管理
    }
    emit('mini', mini.value);
}
// 小窗不透明度（参考 UU）：叠在别的窗口上时可以调淡
const miniOpacity = ref(1);
let miniSince = 0; // 进入小窗时窗口会先恢复原尺寸再缩小：这段时间的尺寸变化不算用户放大
function setMiniOpacity(v) {
    miniOpacity.value = Math.min(1, Math.max(0.3, Number(v) || 1));
    emit('opacity', miniOpacity.value);
}
// 小窗被手动放大（点最大化、拖大）：自动退出小窗模式，保持放大后的尺寸（不再残留“还原”按钮）
function onMiniResize() {
    if (!mini.value || window.innerWidth < 720 || Date.now() - miniSince < 1000) return;
    mini.value = false;
    miniOpacity.value = 1;
    emit('mini', 'release');
}
window.addEventListener('resize', onMiniResize);
onBeforeUnmount(() => window.removeEventListener('resize', onMiniResize));

// 首页的“设备中心”风格在远程窗口里沿用清爽卡片的顶部工具条
// 手机屏幕放不下顶部横条（十多个按钮要左右滑）：触屏手机上改用悬浮球（与 ToDesk、UU 远程手机端一致），平板照旧
const phoneQuery = typeof matchMedia === 'function' ? matchMedia('(max-width: 600px), (max-height: 500px)') : null;
const phone = ref(Boolean(phoneQuery?.matches));
const onPhoneChange = (e) => (phone.value = e.matches);
phoneQuery?.addEventListener?.('change', onPhoneChange);
onBeforeUnmount(() => phoneQuery?.removeEventListener?.('change', onPhoneChange));
// 手机上悬浮球菜单用底部抽屉（宫格大图标，单手好点）
const sheetMode = computed(() => props.touch && phone.value);
const keypadOn = ref(false); // 手机自定义按键层（游戏、常用键）
// 实体手柄映射成键鼠：插上手柄自动启用（模板记在本机），可切换“游戏 / 办公 / 关闭”
const padName = ref(''); // 已连接的手柄名（未连接为空）
const PAD_ORDER = ['game', 'office', 'off'];
const savedPad = (() => {
    try {
        return globalThis.localStorage?.getItem('uremote.padTemplate');
    } catch {
        return null; // 浏览器禁用了本地存储
    }
})();
const padTemplate = ref(PAD_ORDER.includes(savedPad) ? savedPad : 'game');
const padLabel = computed(() => (padTemplate.value === 'off' ? '手柄映射：关' : `手柄：${PAD_TEMPLATES[padTemplate.value].name}`));
function nextPadTemplate() {
    padTemplate.value = PAD_ORDER[(PAD_ORDER.indexOf(padTemplate.value) + 1) % PAD_ORDER.length];
    try {
        localStorage.setItem('uremote.padTemplate', padTemplate.value);
    } catch {
        /* 本地存储不可用：仅本次有效 */
    }
    gamepad?.refresh();
    props.remote.notify?.(padTemplate.value === 'off' ? '已关闭手柄映射' : `手柄已映射为：${PAD_TEMPLATES[padTemplate.value].name}`, 3000);
}
let gamepad = null;
// 手机竖屏：画面靠上，下方空出的黑边放悬浮球和滚轮条（底部面板弹出时也不挡画面，单手拇指也够得着）
const portraitQuery = typeof matchMedia === 'function' ? matchMedia('(orientation: portrait)') : null;
const screenPortrait = () => {
    const type = globalThis.screen?.orientation?.type;
    return type ? type.startsWith('portrait') : Boolean(portraitQuery?.matches);
};
const portrait = ref(screenPortrait());
const onPortraitChange = () => (portrait.value = screenPortrait());
portraitQuery?.addEventListener?.('change', onPortraitChange);
globalThis.screen?.orientation?.addEventListener?.('change', onPortraitChange);
onBeforeUnmount(() => {
    portraitQuery?.removeEventListener?.('change', onPortraitChange);
    globalThis.screen?.orientation?.removeEventListener?.('change', onPortraitChange);
});
const portraitSheet = computed(() => sheetMode.value && portrait.value);
const sheetItems = computed(() => {
    const close = (fn) => () => {
        fn();
        menuOpen.value = false;
    };
    return [
        { key: 'kb', icon: 'keyboard', label: '键盘', disabled: viewOnly.value, run: close(openKeyboard) },
        { key: 'keys', icon: 'command', label: '组合键', disabled: viewOnly.value, run: close(() => togglePanel('keys')) },
        { key: 'pad', icon: 'grid', label: keypadOn.value ? '收起按键' : '游戏按键', on: keypadOn.value, disabled: viewOnly.value, run: close(() => (keypadOn.value = !keypadOn.value)) },
        ...(padName.value ? [{ key: 'gamepad', icon: 'grid', label: padTemplate.value === 'off' ? '手柄：关' : PAD_TEMPLATES[padTemplate.value].name.replace(/（.*$/, '手柄'), on: padTemplate.value !== 'off', disabled: viewOnly.value, run: close(nextPadTemplate) }] : []),
        { key: 'text', icon: 'type', label: '发送文字', disabled: viewOnly.value, run: close(() => togglePanel('text')) },
        { key: 'file', icon: 'transfer', label: '传文件', badge: activeTransfers.value.length || '', run: close(openTransfer) },
        { key: 'clip', icon: 'clipboard', label: '剪贴板', disabled: viewOnly.value, run: close(() => togglePanel('clipboard')) },
        { key: 'chat', icon: 'message', label: '聊天', badge: state.value.unread || '', run: close(() => togglePanel('chat')) },
        { key: 'shot', icon: 'camera', label: '截图', run: close(takeScreenshot) },
        { key: 'rec', icon: 'video', label: state.value.recording ? '停止录制' : '录制', on: Boolean(state.value.recording), run: close(toggleRecording) },
        { key: 'info', icon: 'info', label: '电脑信息', run: close(() => togglePanel('info')) },
        ...(state.value.platform === 'win32' && !viewOnly.value && state.value.perms?.input !== false ? [{ key: 'privacy', icon: 'lock', label: state.value.privacy ? '关闭隐私屏' : '隐私屏', on: Boolean(state.value.privacy), run: close(() => props.remote.setPrivacy(!state.value.privacy)) }] : []),
        { key: 'touch', icon: touchMode.value === 'trackpad' ? 'target' : touchMode.value === 'direct' ? 'pointer' : 'hand', label: TOUCH_TEXT[touchMode.value], run: () => nextTouchMode() },
        { key: 'audio', icon: state.value.audio ? 'volume' : 'volume-off', label: state.value.audio ? '声音已开' : '声音已关', on: state.value.audio, run: () => toggleAudio() },
        { key: 'screen', icon: 'monitor', label: '画面', run: close(() => togglePanel('view')) },
        ...(props.otherSessions.length ? [{ key: 'sess', icon: 'switch', label: `切换 ${props.otherSessions.length}`, run: close(() => togglePanel('sessions')) }] : []),
        ...(canFullscreen ? [{ key: 'fs', icon: 'maximize', label: '全屏', run: close(() => emit('fullscreen')) }] : []),
        { key: 'more', icon: 'more', label: '更多', run: close(() => togglePanel('more')) }
    ];
});
const uiStyle = computed(() => {
    const style = ['clean', 'console', 'focus'].includes(props.style) ? props.style : 'clean';
    return style === 'clean' && props.touch && phone.value ? 'focus' : style;
});
const video = ref(null);
const root = ref(null);
// 显示方式：本机偏好优先，否则跟随设置
const deviceView = ref('');
const remoteWindows = computed(() => (props.remote.state.screens || []).filter((x) => x.kind === 'window' && x.name).slice(0, 40)); // 这台设备单独记住的显示方式
const viewMode = computed(() => {
    const mode = deviceView.value || viewPrefs.view || props.fit;
    return props.touch && mode === 'original' ? 'contain' : mode; // 触屏不支持原始大小（画面靠触摸操作，出现的滚动条拖不动）：以前存过的也按适应窗口显示
});
const videoSize = ref({ w: 0, h: 0 });
const originalStyle = computed(() => {
    if (viewMode.value !== 'original' || !videoSize.value.w) return null;
    const dpr = globalThis.devicePixelRatio || 1; // 1:1 按物理像素显示
    return { width: `${videoSize.value.w / dpr}px`, height: `${videoSize.value.h / dpr}px` };
});
function onVideoResize() {
    if (video.value) videoSize.value = { w: video.value.videoWidth, h: video.value.videoHeight };
}
const VIEW_MODES = [
    ['contain', '适应窗口'],
    ['fill', '铺满'],
    ['original', '原始尺寸']
];
const devicePrefsSaved = computed(() => Boolean(props.remote.hasDevicePrefs?.()));
function resetDevicePrefs() {
    props.remote.forgetDevicePrefs?.();
    deviceView.value = '';
    props.remote.notice?.('已恢复为默认设置，下次连接这台电脑按全局设置');
}
function setView(mode) {
    viewPrefs.view = mode;
    deviceView.value = mode;
    props.remote.rememberDevicePref?.({ view: mode });
    zoom.value = { scale: 1, x: 0, y: 0 };
}
const codecChanged = ref(false);
function setCodec(codec) {
    if (viewPrefs.codec === codec) return;
    viewPrefs.codec = codec;
    codecChanged.value = true;
}
function percentText(part, total) {
    return total > 0 ? `${((part / total) * 100).toFixed(part / total < 0.01 ? 2 : 1)}%` : '0%';
}
const CANDIDATE_TEXT = { host: '本机地址', srflx: '公网地址', prflx: '公网地址', relay: '中继' };
const LIMIT_TEXT = { cpu: '对方电脑性能不足', bandwidth: '网络带宽不足', other: '其他原因', none: '无' };
/** 对方发送端实况：远程卡顿时看出是对方电脑采集 / 编码跟不上，还是网络的问题 */
function peerPerfRows() {
    const p = state.value.peerPerf;
    if (!p) return [];
    const hw = /MediaFoundation|VideoToolbox|Vaapi|NVENC|QSV|AMF|Hardware|External/i.test(p.encoder);
    return [
        ['对方采集 / 编码', tr('{a} / {b} 帧/秒', { a: p.captureFps, b: p.encodeFps })],
        ['对方编码器', `${p.encoder ? (hw ? tr('硬件编码') : tr('软件编码')) : '—'}${p.encodeMs ? tr('（每帧 {n} ms）', { n: p.encodeMs }) : ''}`],
        ['发送排队', `${p.queueMs} ms`],
        ['对方受限', tr(LIMIT_TEXT[p.limit] || '无')]
    ];
}
const qualityRows = computed(() => {
    const s = stats.value;
    if (!s) return [];
    const lost = s.packetsLost || 0;
    return [
        ['线路', routeLabel(s) || '—'],
        ['连接方式', `${CANDIDATE_TEXT[s.local?.type] || '—'} ↔ ${CANDIDATE_TEXT[s.remote?.type] || '—'}${s.local?.protocol ? `（${s.local.protocol.toUpperCase()}）` : ''}`],
        ['延迟', s.rttMs != null ? `${s.rttMs} ms` : '—'],
        ['分辨率', s.width ? `${s.width} × ${s.height}` : '—'],
        ['帧率', s.fps != null ? `${s.fps} 帧/秒${state.value.fps ? `（上限 ${state.value.fps}）` : ''}` : '—'],
        ['码率', s.kbps != null ? (s.kbps >= 1000 ? `${(s.kbps / 1000).toFixed(1)} Mbps` : `${s.kbps} kbps`) : '—'],
        ['丢包率', percentText(lost, lost + (s.packetsReceived || 0))],
        ['抖动', s.jitterMs != null ? `${s.jitterMs} ms` : '—'],
        ['丢帧', String(s.framesDropped || 0)],
        ['编码', s.codec ? `${s.codec}${s.decoder ? `（${/External|Hardware|D3D|VideoToolbox|MediaCodec|VAAPI/i.test(s.decoder) ? '硬件解码' : '软件解码'}）` : ''}` : '—'],
        ['已接收', formatBytes(s.bytesReceived || 0)],
        ...peerPerfRows(),
        ...(state.value.punch ? [['打洞测试', punchText(state.value.punch)]] : [])
    ];
});
/** 打洞测试（只测量）的简短结果：走中继时在后台试试两边能否自己打通 */
function punchText(p) {
    if (p.state === 'running') return '进行中…';
    if (p.state === 'failed') return `没测成（${p.reason || ''}）`;
    return p.ok ? `能打通（${(p.ms / 1000).toFixed(1)} 秒）` : '20 秒内没打通';
}
// 手机双指缩放：只放大本地显示，不影响对方电脑
const zoom = ref({ scale: 1, x: 0, y: 0 });
const MAX_ZOOM = 4;
const videoStyle = computed(() => (zoom.value.scale > 1 ? { transform: `translate(${zoom.value.x}px, ${zoom.value.y}px) scale(${zoom.value.scale})`, transformOrigin: '0 0' } : null));

// 旋转屏幕、弹出 / 收起键盘后画面区域变了：放大位置重新夹到范围内（否则露出黑边、画面偏出）
const reclampZoom = () => zoom.value.scale > 1 && (zoom.value = clampZoom(zoom.value));
window.addEventListener('resize', reclampZoom);
onBeforeUnmount(() => window.removeEventListener('resize', reclampZoom));
function clampZoom({ scale, x, y }) {
    const box = root.value?.getBoundingClientRect();
    if (!box || scale <= 1.001) return { scale: 1, x: 0, y: 0 };
    return { scale, x: Math.min(0, Math.max(box.width - box.width * scale, x)), y: Math.min(0, Math.max(box.height - box.height * scale, y)) };
}
function onPinch({ factor, centerX, centerY, dx, dy }) {
    if (viewMode.value === 'original') return; // 原始尺寸下用滚动查看，不再缩放
    const box = root.value.getBoundingClientRect();
    const { scale, x, y } = zoom.value;
    const next = Math.min(MAX_ZOOM, Math.max(1, scale * factor));
    const cx = centerX - box.left;
    const cy = centerY - box.top;
    // 以双指中点为中心缩放，再跟随双指平移
    zoom.value = clampZoom({ scale: next, x: cx - (cx - x) * (next / scale) + dx, y: cy - (cy - y) * (next / scale) + dy });
}
/** 放大后，触控板模式的光标移到可视区域边缘时自动平移画面 */
function followCursor(cursor) {
    if (zoom.value.scale <= 1 || !video.value || !root.value) return;
    const box = root.value.getBoundingClientRect();
    const rect = contentRect(video.value);
    const px = rect.left + cursor[0] * rect.width - box.left;
    const py = rect.top + cursor[1] * rect.height - box.top;
    const margin = Math.min(box.width, box.height) * 0.12;
    let { x, y } = zoom.value;
    if (px < margin) x += margin - px;
    else if (px > box.width - margin) x -= px - (box.width - margin);
    if (py < margin) y += margin - py;
    else if (py > box.height - margin) y -= py - (box.height - margin);
    zoom.value = clampZoom({ scale: zoom.value.scale, x, y });
}
function resetZoom() {
    zoom.value = { scale: 1, x: 0, y: 0 };
    menuOpen.value = false;
}
const showBar = ref(true);
const menuOpen = ref(false);
const panel = ref(''); // '' | 'screens' | 'keys' | 'text' | 'files' | 'clipboard'
// 防窥未设置提示（参考 UU）：连上 Windows 电脑、完全控制、没开隐私屏也没设自动开启时显示；点“去设置”跳到设置项
const privacyHintClosed = ref(false);
const showPrivacyHint = computed(() => connected.value && state.value.platform === 'win32' && state.value.mode === 'full' && !viewOnly.value && state.value.perms?.input !== false && viewPrefs.privacyHint !== false && !viewPrefs.autoPrivacy && !state.value.privacy && !privacyHintClosed.value && !panel.value && !keypadOn.value); // 打开面板、游戏按键时先收起，免得叠在一起
// 提示条盖在画面上方：显示 10 秒后自动收起（本次连接不再出现），免得挡住对方屏幕顶部（手机上尤其明显）
let privacyHintTimer = null;
onMounted(() => {
    // 放在挂载后再监听：showPrivacyHint 依赖的 connected 等在后面才定义（setup 期间立即求值会报错白屏）
    watch(showPrivacyHint, (on) => {
        clearTimeout(privacyHintTimer);
        if (on) privacyHintTimer = setTimeout(() => (privacyHintClosed.value = true), 10000);
    }, { immediate: true });
});
onBeforeUnmount(() => clearTimeout(privacyHintTimer));
function goPrivacySetting() {
    panel.value = 'view';
    nextTick(() => {
        const el = document.querySelector('.privacy-auto');
        el?.scrollIntoView({ block: 'center' });
        el?.classList.add('flash');
        setTimeout(() => el?.classList.remove('flash'), 1600);
    });
}
const textValue = ref('');
const clipDraft = ref('');
const chatDraft = ref('');
const chatList = ref(null);
const fileInput = ref(null);
const printInput = ref(null);
const PRINT_ACCEPT = PRINT_TYPES.map((t) => '.' + t).join(',');
function onPrintPicked(event) {
    props.remote.printFiles?.(event.target.files);
    event.target.value = '';
}
const folderInput = ref(null);
const dragging = ref(false);
const touchMode = ref('trackpad');
const keyboardInput = ref(null);
let input = null;
let hideTimer = null;

const state = computed(() => props.remote.state);
const plainScreens = computed(() => (state.value.screens || []).filter((x) => String(x.id).startsWith('screen:')).length);
const connected = computed(() => state.value.stage === 'connected' || state.value.stage === 'reconnecting');
// 仅查看：对方只授予查看，或没有授予键鼠权限
const watching = ref(props.watchOnly);
watch(
    () => props.watchOnly,
    (v) => (watching.value = v)
);
watch(watching, (v) => props.remote.setWatching?.(v), { immediate: true });
const viewOnly = computed(() => watching.value || state.value.mode === 'view' || state.value.perms?.input === false);
const stats = computed(() => state.value.stats);
/** 线路名称：IPv6 直连单独标出 */
function routeLabel(s) {
    if (!s) return '';
    return s.ipv6 && s.route === 'direct' ? 'IPv6 直连' : ROUTE_TEXT[s.route] || '';
}
const routeText = computed(() => routeLabel(stats.value));
const qualityText = computed(() => {
    const s = stats.value;
    if (!s) return '';
    const parts = [];
    if (s.rttMs != null) parts.push(`${s.rttMs}ms`);
    if (s.height) parts.push(`${s.height}p`);
    if (s.fps != null) parts.push(tr('{n}帧', { n: s.fps }));
    return parts.join(' · ');
});
const shortcuts = computed(() => Object.entries(shortcutsFor(state.value.platform)).filter(([, codes]) => codes));
const transfers = computed(() => state.value.transfers || []);
const activeTransfers = computed(() => transfers.value.filter((t) => ['queued', 'waiting', 'sending', 'receiving'].includes(t.state)));
const STATE_TEXT = { queued: '排队中', waiting: '等待对方接收', sending: '发送中', receiving: '接收中', done: '完成', failed: '失败', canceled: '已取消', paused: '已暂停' };
function percent(t) {
    return t.size ? Math.min(100, Math.round((t.done / t.size) * 100)) : t.state === 'done' ? 100 : 0;
}
// 传输速度：按 2 秒窗口估算
const speedSamples = new Map(); // id → { at, done, speed }
function speedOf(t) {
    const now = Date.now();
    const s = speedSamples.get(t.id);
    if (!s) {
        speedSamples.set(t.id, { at: now, done: Math.max(t.done, t.resumed || 0), speed: 0 });
        return 0;
    }
    if (now - s.at >= 2000) {
        s.speed = Math.max(0, ((t.done - s.done) * 1000) / (now - s.at));
        s.at = now;
        s.done = t.done;
    }
    return s.speed;
}
function transferLine(t) {
    if ((t.state === 'sending' || t.state === 'receiving') && t.error && !t.held) return tr(t.error); // 例如对方版本不支持暂停接收
    if ((t.state === 'sending' || t.state === 'receiving') && (t.held || t.peerHeld)) return tr(t.held ? '已暂停 · {a} / {b}，点“继续”接着传' : '对方暂停了 · {a} / {b}', { a: formatBytes(t.done), b: formatBytes(t.size) });
    if (t.state === 'paused') return tr('已暂停 · {a} / {b}，点“继续”从断点接着传', { a: formatBytes(t.done), b: formatBytes(t.size) });
    if (t.state === 'failed' || t.state === 'canceled') return tr(t.error || STATE_TEXT[t.state]);
    if (t.state !== 'sending' && t.state !== 'receiving') speedSamples.delete(t.id);
    if (t.state === 'done' && t.print) return tr('已交给对方的打印机');
    if (t.state === 'done') return tr(t.dir === 'out' ? (t.resumed ? '已发送 · {a}（断点续传）' : '已发送 · {a}') : t.resumed ? '已接收 · {a}（断点续传）' : '已接收 · {a}', { a: formatBytes(t.size) });
    const speed = t.state === 'sending' || t.state === 'receiving' ? speedOf(t) : 0;
    const left = speed > 0 ? Math.ceil((t.size - t.done) / speed) : 0;
    // 逐段翻译后再拼（整句拼好再翻译只能靠模糊匹配，英文界面常常对不上）
    const parts = [tr(STATE_TEXT[t.state]), `${formatBytes(t.done)} / ${formatBytes(t.size)}`];
    if (speed > 0) parts.push(`${formatBytes(speed)}/s`);
    if (speed > 0 && left > 0) parts.push(left > 90 ? tr('约 {n} 分钟', { n: Math.ceil(left / 60) }) : tr('约 {n} 秒', { n: left }));
    return parts.join(' · ');
}

// 新的接收任务出现时提示一次
watch(
    () => transfers.value.filter((t) => t.dir === 'in').length,
    (count, old) => {
        if (count > (old || 0) && panel.value !== 'files') incoming.value = true;
    }
);
const incoming = ref(false);

function pickFiles() {
    fileInput.value?.click();
}
function pickFolder() {
    folderInput.value?.click();
}

/** 拖入的条目里可能有文件夹：递归展开，保留相对路径（最多 10000 个文件） */
async function collectDropped(dataTransfer) {
    const items = [...(dataTransfer?.items || [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
    if (!items.length || items.every((e) => e.isFile)) return [...(dataTransfer?.files || [])];
    const out = [];
    const readFile = (entry) => new Promise((resolve) => entry.file(resolve, () => resolve(null)));
    const readDir = (reader) => new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
    async function visit(entry, rel, depth) {
        if (out.length >= 10000 || depth > 8) return;
        if (entry.isFile) {
            const file = await readFile(entry);
            if (file) out.push({ file, rel });
        } else if (entry.isDirectory) {
            const reader = entry.createReader();
            const next = rel ? `${rel}/${entry.name}` : entry.name;
            for (let batch = await readDir(reader); batch.length; batch = await readDir(reader)) {
                for (const child of batch) await visit(child, next, depth + 1);
            }
        }
    }
    for (const entry of items) await visit(entry, '', 0);
    return out;
}
function onPicked(event) {
    const count = props.remote.sendFiles(event.target.files);
    event.target.value = '';
    if (count) panel.value = 'files';
}
function hasFiles(event) {
    return [...(event.dataTransfer?.types || [])].includes('Files');
}
function onDragOver(event) {
    if (!hasFiles(event)) return;
    event.preventDefault(); // 始终阻止默认行为：否则窗口会被导航到该文件，远程随之断开
    const allow = connected.value && !viewOnly.value && !(fmInline.value && !fmDocked.value);
    if (event.dataTransfer) event.dataTransfer.dropEffect = allow ? 'copy' : 'none';
    dragging.value = allow;
}
function onDrop(event) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragging.value = false;
    if (fmInline.value && !fmDocked.value) return; // 全屏的文件传输窗口自己处理拖放（停靠在右侧时，拖到左边画面照常发给对方）
    if (!connected.value || viewOnly.value) return;
    collectDropped(event.dataTransfer).then((files) => {
        const count = props.remote.sendFiles(files);
        if (count) panel.value = 'files';
    });
}

// 剪贴板
async function copyLocal(text) {
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        // 旧浏览器或未授权：用临时文本框复制
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
    }
}
async function sendLocalClipboard() {
    clipHint.value = '';
    if (await props.remote.pushClipboard(true)) panel.value = '';
    else clipHint.value = props.canReveal ? '本机剪贴板里没有文字（或剪贴板同步已在设置里关闭），可把文字粘贴到下面的输入框' : '浏览器没有允许读取剪贴板（或剪贴板为空），请把文字粘贴到下面的输入框';
}
const clipHint = ref('');
async function copyImage() {
    try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': state.value.remoteImage.blob })]);
        props.remote.notify('图片已复制到本机剪贴板');
    } catch {
        props.remote.notify('浏览器不允许写入图片，请点“保存”');
    }
}
/** 粘贴到剪贴板面板里的图片，直接发到对方剪贴板 */
function onClipPaste(event) {
    const item = [...(event.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (!item) return;
    event.preventDefault();
    props.remote.sendClipboardImage(item.getAsFile()).then((ok) => ok && (panel.value = ''));
}
function sendClipDraft() {
    if (props.remote.sendClipboard(clipDraft.value)) {
        clipDraft.value = '';
        panel.value = '';
    }
}
function scrollChat() {
    if (chatList.value) chatList.value.scrollTop = chatList.value.scrollHeight;
}
function sendChat() {
    if (props.remote.sendChat(chatDraft.value)) {
        chatDraft.value = '';
        nextTick(scrollChat);
    }
}
// 聊天面板开着时，新消息直接已读并滚到底部
watch(
    () => state.value.chat?.[state.value.chat.length - 1]?.seq ?? state.value.chat?.length, // 满 200 条后长度不变：按最后一条的序号判断
    () => {
        if (panel.value === 'chat') {
            props.remote.markChatRead();
            nextTick(scrollChat);
        }
    }
);
function chatTime(at) {
    const d = new Date(at);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

async function takeScreenshot() {
    menuOpen.value = false;
    try {
        await props.remote.screenshot(video.value);
    } catch (error) {
        props.remote.notify(error.message);
    }
}
function toggleRecording() {
    menuOpen.value = false;
    if (state.value.recording) props.remote.stopRecording();
    else props.remote.startRecording();
}
// 录制时长每秒刷新
const nowTick = ref(Date.now());
let tickTimer = null;
watch(
    () => [Boolean(state.value.recording), Boolean(state.value.watermark)],
    ([rec, mark]) => {
        clearInterval(tickTimer);
        // 录制时每秒刷新时长；有水印时每 30 秒刷新时间；都没有就不跑定时器
        tickTimer = rec || mark ? setInterval(() => (nowTick.value = Date.now()), rec ? 1000 : 30000) : null;
        nowTick.value = Date.now();
    },
    { immediate: true }
);
const canCast = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getDisplayMedia);
const canFullscreen = typeof document !== 'undefined' && Boolean(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen);
// 全屏时接管系统快捷键（Keyboard Lock，参考 UU / Parsec）：Win、Alt+Tab、Alt+F4 等发给对方，长按 Esc 退出全屏
// Ctrl+Alt+Del 受系统保护无法接管，仍走“更多 → 快捷键”
const kbLockable = typeof navigator !== 'undefined' && typeof navigator.keyboard?.lock === 'function';
let kbLocked = false;
function syncKeyboardLock() {
    const want = kbLockable && Boolean(document.fullscreenElement) && connected.value && !viewOnly.value && !props.touch;
    if (want && !kbLocked) {
        kbLocked = true;
        navigator.keyboard.lock().then(
            () => props.remote.notice?.('已接管系统快捷键：Win、Alt+Tab 等会发给对方；长按 Esc 退出全屏', 4000),
            () => (kbLocked = false)
        );
    } else if (!want && kbLocked) {
        kbLocked = false;
        navigator.keyboard.unlock();
    }
}
if (typeof document !== 'undefined') document.addEventListener('fullscreenchange', syncKeyboardLock);
watch([connected, viewOnly], syncKeyboardLock);
onBeforeUnmount(() => {
    document.removeEventListener('fullscreenchange', syncKeyboardLock);
    if (kbLocked) navigator.keyboard.unlock();
});
const POWER_ACTIONS = [['lock', '锁屏'], ['logoff', '注销'], ['restart', '重启'], ['shutdown', '关机']];
// 电源操作需要点两次确认（3 秒内）
const powerArmed = ref('');
let powerArmTimer = null;
function pressPower(action) {
    if (powerArmed.value !== action) {
        powerArmed.value = action;
        clearTimeout(powerArmTimer);
        powerArmTimer = setTimeout(() => (powerArmed.value = ''), 3000);
        return;
    }
    powerArmed.value = '';
    panel.value = '';
    props.remote.power(action);
}
// 麦克风列表：打开“输入 → 键鼠设置”时读取（未授权时名称为空，显示为“麦克风 N”）
const mics = ref([]);
async function loadMics() {
    try {
        const list = await navigator.mediaDevices?.enumerateDevices?.();
        mics.value = (list || []).filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
    } catch {
        mics.value = [];
    }
}
// 失败卡片的密码输入：只在和密码有关的失败时出现（被锁定时不出现，免得引导继续试）
const PASSWORD_FAILS = ['密码错误', '对方没有开启“无密码请求控制”，请向对方要设备码和密码', '扫码口令只能用一次，请在对方电脑上重新扫码', '对方拒绝了你的连接请求', '对方没有确认连接请求'];
const fastRenderOk = fastRenderSupported() && !props.touch && (typeof matchMedia !== 'function' || matchMedia('(any-pointer: fine)').matches); // 触屏设备不用低延迟显示（与 useRemoteSession 一致），不显示无效的开关
const localMac = /Mac|iPhone|iPad/i.test(navigator.platform || '');
const REQUEST_FAILS = ['对方拒绝了你的连接请求', '对方没有确认连接请求']; // 无密码请求被拒 / 超时：可以直接再请求一次
const canRequestAgain = computed(() => REQUEST_FAILS.includes(state.value.message));
const needsPassword = computed(() => state.value.stage === 'failed' && PASSWORD_FAILS.includes(state.value.message) && typeof props.remote.reconnect === 'function');
const retryPwd = ref('');
function retryWithPassword() {
    const pwd = retryPwd.value.trim();
    if (!pwd) return;
    retryPwd.value = '';
    props.remote.reconnect({ password: pwd });
}
const MORE_TABS = [
    ['tools', '工具'],
    ['pc', '对方电脑']
];
const moreTab = ref('tools');
const viewAdv = ref(false); // 画面面板的“更多画面设置”
watch(panel, (p) => p === 'inputprefs' && loadMics()); // 麦克风选择在“输入 → 键鼠设置”
// 切到“操作”页时刷新对方的窗口列表（窗口随时在开关）
watch(moreTab, (tab) => tab === 'pc' && state.value.platform === 'win32' && props.remote.refreshWindows?.());
const PRESET_LIST = [
    ['saver', '省流', '流量最少：适合手机热点、按流量计费，或中继很卡时；帧率最高 15'],
    ['smooth', '流畅', '优先保证帧率，网络较差时自动降低清晰度，适合操作'],
    ['balanced', '均衡', '自动平衡清晰度与流畅度（推荐）'],
    ['quality', '画质', '优先保证清晰度，适合看文字、设计稿；帧率最高 30'],
    ['ultra', '原画', '直连或局域网时码率最高、原始分辨率 60 帧，适合设计稿和视频（会员）；走中继时按“画质”处理']
];
/** 声音：点击（用户手势）后取消静音，满足手机浏览器的自动播放限制，再通知对方开始传声音 */
function toggleAudio() {
    const on = !state.value.audio;
    if (on && !props.remote.can('remoteAudio')) return;
    if (video.value) {
        video.value.muted = !on;
        if (on) video.value.play?.().catch(() => {});
    }
    props.remote.setAudio(on);
    menuOpen.value = false;
}
watch(
    () => state.value.audio,
    (on) => video.value && (video.value.muted = !on)
);
// ---------- 文件传输窗口（双栏文件管理） ----------
// 宽窗口：停靠在右侧，与远程画面并排，互不遮挡（参考 ToDesk / UU 的独立传输界面），宽度可拖动并记住；
// 窄窗口、手机：全屏面板，期间请对方暂停发送画面省流量（看不到画面），关闭后立即恢复
const fmOpen = ref(false);
const winWidth = ref(typeof window === 'undefined' ? 1280 : window.innerWidth);
const onWinResize = () => (winWidth.value = window.innerWidth);
window.addEventListener('resize', onWinResize);
onBeforeUnmount(() => window.removeEventListener('resize', onWinResize));
const fmDocked = computed(() => !sheetMode.value && !mini.value && winWidth.value >= 900);
const FM_WIDTH_KEY = 'uremote.fmWidth';
const fmWidthPref = ref(Number(globalThis.localStorage?.getItem(FM_WIDTH_KEY)) || 0);
const fmWidth = computed(() => {
    const min = dual.value ? 560 : 380; // 双栏（本机 + 对方）需要更宽
    const max = Math.max(min, winWidth.value - 320);
    return Math.round(Math.min(max, Math.max(min, fmWidthPref.value || winWidth.value * (dual.value ? 0.6 : 0.46))));
});
function dragFmSplit(event) {
    event.currentTarget.setPointerCapture?.(event.pointerId); // 拖动经过画面时不把鼠标移动发给对方
    const move = (e) => (fmWidthPref.value = window.innerWidth - e.clientX);
    const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        try {
            globalThis.localStorage?.setItem(FM_WIDTH_KEY, String(fmWidth.value));
        } catch {
            /* 忽略 */
        }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    event.preventDefault();
}
// ---------- 每块屏单独窗口（与超级屏互斥） ----------
const splitOn = ref(false);
const splitWins = ref([]); // [{ id, name, win, target }]
let splitTried = false;
const splitTag = Math.random().toString(36).slice(2, 8);
let splitWaiting = false;
const splitLayout = computed(() => (state.value.screens || []).find((s) => s.id === 'all')?.layout || null);
const canSplit = computed(() => !props.touch && !sheetMode.value && typeof window.open === 'function' && (splitLayout.value?.length || 0) > 1 && props.remote.can?.('multiScreenView', false) && (props.canMini || state.value.screen === 'all')); // canMini：插件远程窗口（网页端异步弹窗会被浏览器拦）
// 主窗口显示主屏（没有主屏信息时用第一块）
const splitMain = computed(() => {
    const layout = splitLayout.value || [];
    const primary = (state.value.screens || []).find((s) => s.primary && s.kind !== 'window');
    return layout.find((r) => r.id === primary?.id) || layout[0] || null;
});
const stageSize = ref({ w: 0, h: 0 });
function measureStage() {
    const el = root.value?.querySelector('.stage');
    if (el) stageSize.value = { w: el.clientWidth, h: el.clientHeight };
}
const splitStyle = computed(() => (splitOn.value && state.value.screen === 'all' && splitMain.value ? cropStyle(stageSize.value, videoSize.value, splitMain.value) : null));
// ---------- 超级桌面：对方的程序窗口各开一个本机窗口（共用同一路画面按窗口位置裁切，不增加流量；操作照常发给对方） ----------
const appWins = ref([]); // [{ id, name, rect, handle, tx }]
// 插件里由主窗口创建独立窗口（uTools 窗口不能 window.open），画面经本机回环转过去
const canAppWins = computed(() => Boolean(props.canMini) && Boolean(props.openWindow) && !props.touch && state.value.platform === 'win32' && !String(state.value.screen || '').startsWith('window:') && state.value.screen !== 'super');
const currentStream = () => (isRef(props.remote.stream) ? props.remote.stream.value : props.remote.stream);
const appWinCfg = () => ({ enabled: connected.value && !viewOnly.value, cursor: viewOnly.value ? 'default' : cursorMode.value === 'remote' ? 'default' : cursorMode.value, prefs: { ...viewPrefs } });
const appWinTitle = (e, gone = false) => `${gone ? tr('（对方已最小化或关闭这个窗口）') : ''}${e.name || tr('程序窗口')} - ${props.title || tr('远程')}`;
/**
 * 开一个只显示画面某一块的独立窗口（插件：由主窗口创建，画面经本机回环转过去）。
 * entry 需有 rect；返回 false 表示开不了。onFocus / onClosed 由调用方处理各自的逻辑
 */
function openCropWindow(entry, title, { onFocus, onClosed }) {
    if (!props.openWindow || !currentStream()?.getVideoTracks?.()[0]) return false;
    const vw = videoSize.value.w || 1920;
    const vh = videoSize.value.h || 1080;
    const r = entry.rect;
    const scale = Math.min(1, (screen.availWidth * 0.9) / Math.max(1, r.w * vw), (screen.availHeight * 0.9) / Math.max(1, r.h * vh));
    entry.handle = props.openWindow({ title, width: Math.max(360, Math.round(r.w * vw * scale)), height: Math.max(240, Math.round(r.h * vh * scale)), rect: { x: r.x, y: r.y, w: r.w, h: r.h }, cfg: appWinCfg() }, (m) => {
        if (!m || typeof m !== 'object') return;
        if (m.t === 'ready') {
            const now = currentStream()?.getVideoTracks?.()[0];
            if (now) {
                entry.tx = createLoopbackSender(now, (x) => entry.handle?.send(x), () => entry.rect);
                if (entry.tx.cropped) entry.handle?.send({ t: 'rect', rect: { x: 0, y: 0, w: 1, h: 1 } }); // 已裁好：整幅显示
            }
        } else if (m.t === 'input' && Array.isArray(m.batch)) {
            // 先裁再转时，独立窗口里的坐标是相对裁出的那一块：换算回整屏坐标再发给对方
            const r = entry.rect;
            const fit = (v, o, w) => (Number.isFinite(v) ? o + v * w : v);
            const batch = entry.tx?.cropped ? m.batch.map((ev) => (Array.isArray(ev) && ev[0] === 'm' ? ['m', fit(ev[1], r.x, r.w), fit(ev[2], r.y, r.h)] : Array.isArray(ev) && ev[0] === 't' ? ['t', ev[1], ev[2], fit(ev[3], r.x, r.w), fit(ev[4], r.y, r.h)] : ev)) : m.batch;
            if (connected.value && !viewOnly.value) props.remote.sendInput(batch);
        } else if (m.t === 'focus') {
            onWindowFocus();
            onFocus?.();
        } else if (m.t === 'closed') {
            if (m.error) props.remote.notify(m.error);
            entry.tx?.close();
            entry.tx = null;
            onClosed();
        } else entry.tx?.onMessage(m);
    });
    return Boolean(entry.handle);
}
function closeCropWindow(entry) {
    entry.tx?.close();
    entry.tx = null;
    entry.handle?.close();
}
function openAppWindow(item) {
    if (appWins.value.some((x) => x.id === item.id)) return;
    const entry = { id: item.id, name: item.name, rect: { x: item.x, y: item.y, w: item.w, h: item.h }, handle: null, tx: null };
    const ok = openCropWindow(entry, appWinTitle(entry), {
        onFocus: () => !viewOnly.value && props.remote.focusWindow?.(entry.id), // 在本机切到这个窗口：对方也把它切到最前面，裁出来的才是它本身
        onClosed: () => closeAppWindow(entry, false)
    });
    if (!ok) return props.remote.notify(currentStream() ? '当前环境不支持独立窗口' : '画面还没准备好，请稍后再试');
    appWins.value = [...appWins.value, entry];
    if (!viewOnly.value) props.remote.focusWindow?.(item.id); // 把对方这个窗口切到最前面：裁出来的才是它本身，不会被别的窗口挡住
}
function closeAppWindow(entry, closeWin = true) {
    appWins.value = appWins.value.filter((x) => x.id !== entry.id);
    if (closeWin) closeCropWindow(entry);
    else entry.tx?.close();
}
// 断线重连后画面换了一路：已开着的程序窗口换上新画面
watch(currentStream, (stream) => {
    const track = stream?.getVideoTracks?.()[0];
    if (track) for (const e of [...appWins.value, ...splitWins.value]) e.tx?.setTrack(track);
});
// 只看、光标样式、操作偏好变了：同步给程序窗口（cursorMode 在后面定义：挂载后再开始监听）
onMounted(() =>
    watch(() => JSON.stringify(appWinCfg()), () => {
        const cfg = appWinCfg();
        for (const e of [...appWins.value, ...splitWins.value]) e.handle?.send({ t: 'cfg', cfg });
    })
);
// 列出窗口：2.5 秒还没有结果就说明原因（对方是旧版本，或屏幕上没有程序窗口）
const winAskEmpty = ref(false);
let winAskTimer = null;
function askWinRects() {
    winAskEmpty.value = false;
    props.remote.requestWinRects?.();
    clearTimeout(winAskTimer);
    winAskTimer = setTimeout(() => (winAskEmpty.value = !state.value.winRects?.length), 2500);
}
function closeAllAppWindows() {
    for (const e of [...appWins.value]) closeAppWindow(e);
}
// 打开着的窗口：每 1.5 秒同步一次对方窗口的位置（对方拖动、缩放窗口后跟着变）
let appPoll = null;
watch(
    () => appWins.value.length > 0 && connected.value,
    (on) => {
        clearInterval(appPoll);
        appPoll = on ? setInterval(() => props.remote.requestWinRects?.(), 1500) : null;
    }
);
watch(
    () => state.value.winRects,
    (list) => {
        for (const e of appWins.value) {
            const r = (list || []).find((x) => x.id === e.id);
            if (r && (r.x !== e.rect.x || r.y !== e.rect.y || r.w !== e.rect.w || r.h !== e.rect.h)) {
                e.rect = { x: r.x, y: r.y, w: r.w, h: r.h };
                if (!e.tx?.cropped) e.handle?.send({ t: 'rect', rect: { ...e.rect } }); // 先裁再转时发送端按 e.rect 实时裁，不用通知
            }
            const gone = !r && Array.isArray(list);
            if (gone !== Boolean(e.gone)) {
                e.gone = gone;
                e.handle?.send({ t: 'title', title: appWinTitle(e, gone) });
            }
        }
    }
);
// 断开、换到单窗口 / 超级屏：裁切不再对应，关掉这些窗口
watch(canAppWins, (ok) => !ok && closeAllAppWindows());
watch(connected, (ok) => !ok && closeAllAppWindows());
watch(() => state.value.screen, (now, before) => before !== undefined && now !== before && closeAllAppWindows()); // 换了屏：程序窗口的位置是按原来那块屏算的
window.addEventListener('pagehide', () => {
    closeAllAppWindows(); // 远程窗口被直接关掉（不走卸载流程）：弹出的窗口别留成黑屏死窗口
    for (const e of [...splitWins.value]) closeScreenWindow(e);
});
onBeforeUnmount(() => {
    clearInterval(appPoll);
    closeAllAppWindows();
});
onMounted(() => {
    gamepad = attachGamepad({
        send: (events) => props.remote.sendInput(events),
        enabled: () => connected.value && !viewOnly.value && !panel.value && !menuOpen.value,
        template: () => padTemplate.value,
        onConnect: (name) => {
            padName.value = name;
            const c = input?.cursor?.();
            if (c) gamepad?.setCursor(c[0], c[1]);
            props.remote.notify?.(padTemplate.value === 'off' ? `已连接手柄：${name}（映射已关闭，可在菜单里打开）` : `已连接手柄：${name}，按键已映射为${PAD_TEMPLATES[padTemplate.value].name}`, 5000);
        }
    });
    if (gamepad.active()) padName.value = '手柄';
    window.addEventListener('gamepaddisconnected', onPadGone);
});
function onPadGone() {
    if (!gamepad?.active()) padName.value = '';
}
onBeforeUnmount(() => {
    gamepad?.dispose();
    window.removeEventListener('gamepaddisconnected', onPadGone);
});
function screenName(id) {
    return (state.value.screens || []).find((s) => s.id === id)?.name || '屏幕';
}
function openScreenWindow(rect, index) {
    if (props.openWindow) {
        const entry = { id: rect.id, rect, handle: null, tx: null };
        return openCropWindow(entry, `${screenName(rect.id)} - ${props.title || '远程'}`, { onClosed: () => closeScreenWindow(entry, false) }) ? entry : null;
    }
    const w = window.open('', `uremote-screen-${splitTag}-${index}`, 'width=1280,height=760,resizable=yes');
    if (!w || !w.document) return null;
    const doc = w.document;
    doc.open();
    doc.write('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
    doc.close();
    const baseEl = doc.createElement('base');
    baseEl.href = location.href;
    doc.head.appendChild(baseEl);
    for (const node of document.head.querySelectorAll('style, link[rel="stylesheet"]')) doc.head.appendChild(node.cloneNode(true));
    for (const attr of document.documentElement.attributes) doc.documentElement.setAttribute(attr.name, attr.value);
    doc.title = `${screenName(rect.id)} - ${props.title || '远程'}`;
    doc.body.style.cssText = 'margin:0;background:#000;overflow:hidden';
    const mount = doc.createElement('div');
    doc.body.appendChild(mount);
    const entry = { id: rect.id, rect, win: w, target: mount };
    w.addEventListener('pagehide', () => closeScreenWindow(entry, false));
    // 与主窗口一致：回到窗口恢复帧率与同步剪贴板，本地快捷键在弹窗里同样有效
    w.addEventListener('focus', onWindowFocus);
    w.addEventListener('blur', onWindowBlur);
    w.addEventListener('keydown', onHotkey, true);
    return entry;
}
function closeScreenWindow(entry, closeWin = true) {
    splitWins.value = splitWins.value.filter((x) => x.id !== entry.id); // 按编号比较：列表里的是响应式代理，与关窗回调里的原对象不相等
    if (entry.handle) {
        if (closeWin) closeCropWindow(entry);
        else entry.tx?.close();
    } else if (closeWin) {
        try {
            entry.win.close();
        } catch {
            /* 已关闭 */
        }
    }
    if (splitOn.value && !splitWins.value.length) {
        // 其余窗口都关了：回到主屏单窗口
        const main = splitMain.value?.id;
        stopSplit();
        if (main && state.value.screen === 'all') props.remote.selectScreen(main);
    }
}
let splitPoll = null;
function startSplit() {
    if (splitOn.value) return true; // 已在分屏：不重复开（同名窗口会被重写，旧画面的键鼠会失效）
    if (!canSplit.value) return false;
    if (state.value.screen !== 'all') {
        splitWaiting = true; // 先切到多屏同时看，收到新的屏幕信息后再开窗口
        props.remote.selectScreen('all');
        return true;
    }
    const others = (splitLayout.value || []).filter((r) => r !== splitMain.value);
    const opened = [];
    for (const [i, r] of others.entries()) {
        const entry = openScreenWindow(r, i + 2);
        if (!entry) {
            opened.forEach((e) => (e.handle ? closeCropWindow(e) : e.win.close()));
            props.remote.notify?.('当前环境不允许弹出新窗口，已改为在一个窗口里同时看多块屏');
            return false;
        }
        opened.push(entry);
    }
    splitWins.value = opened;
    splitOn.value = true;
    nextTick(measureStage);
    clearInterval(splitPoll);
    splitPoll = setInterval(() => splitWins.value.filter((e) => e.win?.closed).forEach((e) => closeScreenWindow(e, false)), 800); // 部分环境关窗不触发 pagehide
    return true;
}
function stopSplit() {
    splitWaiting = false;
    clearInterval(splitPoll);
    splitPoll = null;
    splitOn.value = false;
    const list = splitWins.value;
    splitWins.value = [];
    for (const e of list) {
        if (e.handle) closeCropWindow(e);
        else
            try {
                e.win.close();
            } catch {
                /* 已关闭 */
            }
    }
}
watch(() => splitOn.value || appWins.value.length > 0, (on) => props.remote.setPopupsOpen?.(on)); // 分屏、开着程序窗口时主窗口最小化也不暂停画面
function toggleSplit(on) {
    viewPrefs.splitScreens = on;
    viewPrefs.splitChosen = true;
    if (on) return void startSplit();
    const main = splitMain.value?.id;
    stopSplit();
    if (main && state.value.screen === 'all') props.remote.selectScreen(main);
}
/** 对方改了分辨率、拔插显示器：各屏窗口按新的布局裁切；那块屏没了就关掉它的窗口 */
function syncSplitRects() {
    const layout = splitLayout.value || [];
    for (const e of [...splitWins.value]) {
        const next = layout.find((r) => r.id === e.id);
        if (!next) closeScreenWindow(e);
        else if (next.x !== e.rect.x || next.y !== e.rect.y || next.w !== e.rect.w || next.h !== e.rect.h) {
            e.rect = next;
            if (!e.tx?.cropped) e.handle?.send({ t: 'rect', rect: { x: next.x, y: next.y, w: next.w, h: next.h } });
        }
    }
    nextTick(measureStage);
}
// 屏幕信息到了：首次连上且偏好开启时自动分屏；等待切到多屏后开窗口；切走（单屏 / 超级屏）就退出分屏
watch(
    () => [state.value.screen, splitLayout.value],
    ([screen]) => {
        if (splitWaiting && screen === 'all') {
            splitWaiting = false;
            startSplit();
        } else if (splitOn.value && screen !== 'all') stopSplit();
        else if (splitOn.value) syncSplitRects();
        else if (!splitTried && props.canMini && connected.value && viewPrefs.splitScreens && canSplit.value && !watching.value) {
            splitTried = true;
            startSplit();
        }
    }
);
watch(connected, (on) => {
    if (on) return;
    splitTried = false;
    if (splitOn.value) stopSplit();
});
window.addEventListener('resize', measureStage);
let stageObserver = null;
watch(splitOn, (on) => {
    stageObserver?.disconnect();
    stageObserver = null;
    const el = on ? root.value?.querySelector('.stage') : null;
    if (el && typeof ResizeObserver === 'function') {
        stageObserver = new ResizeObserver(measureStage);
        stageObserver.observe(el);
    }
});
window.addEventListener('pagehide', stopSplit);
onBeforeUnmount(() => {
    window.removeEventListener('resize', measureStage);
    window.removeEventListener('pagehide', stopSplit);
    stageObserver?.disconnect();
    stopSplit();
});
// 独立窗口（参考 ToDesk / 向日葵的文件传输窗口）：桌面上默认弹出单独的窗口，和远程画面互不挤压，可各自移动、最大化；
// 窗口与远程共用同一个连接和页面状态（Vue Teleport 渲染到弹出窗口），不用重新连接、对方也不用再确认。
// 环境不允许弹窗时退回停靠在右侧；用户也可以在窗口里点“停靠”改回并排（记住选择）。
const FM_DETACH_KEY = 'uremote.fmDetach';
const fmPrefDetach = ref(globalThis.localStorage?.getItem(FM_DETACH_KEY) !== '0');
const fmTarget = ref(null); // 弹出窗口里的挂载点
let fmWin = null;
let fmWinTimer = null;
const canDetach = computed(() => !props.openWindow && !props.touch && !sheetMode.value && typeof window !== 'undefined' && typeof window.open === 'function'); // 插件里 uTools 拦截 window.open：不显示“弹出”，停靠在右侧可拖宽
const fmInline = computed(() => fmOpen.value && connected.value && !fmTarget.value);
function setDetachPref(on) {
    fmPrefDetach.value = on;
    try {
        globalThis.localStorage?.setItem(FM_DETACH_KEY, on ? '1' : '0');
    } catch {
        /* 忽略 */
    }
}
function openFmWindow() {
    if (fmWin && !fmWin.closed) {
        fmWin.focus();
        return true;
    }
    let w = null;
    try {
        w = window.open('', 'uremote-files', 'width=1060,height=700,resizable=yes');
        if (!w || !w.document) return false;
        const doc = w.document;
        doc.open();
        doc.write('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
        doc.close();
        const base = doc.createElement('base');
        base.href = location.href; // 样式里的相对地址（字体、图片）照常解析
        doc.head.appendChild(base);
        for (const node of document.head.querySelectorAll('style, link[rel="stylesheet"]')) doc.head.appendChild(node.cloneNode(true));
        for (const attr of document.documentElement.attributes) doc.documentElement.setAttribute(attr.name, attr.value); // 主题、强调色、圆角
        doc.title = `文件传输 - ${props.title || '远程'}`;
        doc.body.style.cssText = 'margin:0;height:100vh;overflow:hidden;background:var(--bg)';
        const mount = doc.createElement('div');
        mount.style.cssText = 'position:fixed;inset:0';
        doc.body.appendChild(mount);
        doc.addEventListener('keydown', (e) => e.key === 'Escape' && !e.defaultPrevented && closeFmWindow());
        doc.addEventListener('dragover', (e) => e.preventDefault());
        doc.addEventListener('drop', (e) => e.preventDefault());
        w.addEventListener('pagehide', onFmWindowGone);
        fmWin = w;
        fmTarget.value = mount;
        clearInterval(fmWinTimer);
        fmWinTimer = setInterval(() => fmWin?.closed && onFmWindowGone(), 800); // 部分环境关窗不触发 pagehide
        return true;
    } catch {
        try {
            w?.close();
        } catch {
            /* 忽略 */
        }
        return false;
    }
}
function onFmWindowGone() {
    clearInterval(fmWinTimer);
    fmWinTimer = null;
    fmWin = null;
    if (fmTarget.value) {
        fmTarget.value = null;
        fmOpen.value = false;
    }
}
function closeFmWindow() {
    const w = fmWin;
    onFmWindowGone();
    try {
        w?.close();
    } catch {
        /* 已关闭 */
    }
}
/** 停靠回远程窗口右侧（记住选择） */
function dockFm() {
    setDetachPref(false);
    const w = fmWin;
    fmTarget.value = null; // 先切回停靠，保持打开
    onFmWindowGone();
    fmOpen.value = true;
    try {
        w?.close();
    } catch {
        /* 已关闭 */
    }
}
/** 从停靠改为独立窗口（记住选择） */
function popFm() {
    if (!openFmWindow()) return props.remote.notify('当前环境不允许弹出新窗口，已保持停靠在右侧');
    setDetachPref(true);
}
// 打开文件传输时：优先弹出独立窗口；关闭时连同窗口一起关
watch(fmOpen, (on) => {
    if (on && !fmTarget.value && fmPrefDetach.value && canDetach.value && connected.value) openFmWindow();
    else if (!on && fmTarget.value) closeFmWindow();
});
watch(connected, (on) => !on && fmTarget.value && closeFmWindow());
onBeforeUnmount(closeFmWindow);
if (typeof window !== 'undefined') window.addEventListener('pagehide', closeFmWindow); // 远程窗口关掉：文件窗口一起关
onBeforeUnmount(() => window.removeEventListener('pagehide', closeFmWindow));
watch(
    () => fmInline.value && !fmDocked.value,
    (on) => props.remote.holdVideo?.('fm', on)
);
const dual = computed(() => props.remote.hasLocalFiles && props.remote.can('dualPaneFiles', false));
/** 传文件：能浏览对方文件时直接打开双栏文件传输窗口，否则打开简单的发送面板 */
function openTransfer() {
    if (watching.value) return props.remote.notify('观看模式下不能传文件，点“切换为控制”后再用');
    if (state.value.mode === 'full' && state.value.perms?.browse !== false && props.remote.can('fileManager', false)) {
        incoming.value = false;
        if (!fmDocked.value) panel.value = '';
        fmOpen.value = !fmOpen.value;
        return;
    }
    togglePanel('files');
}
function openFiles() {
    if (!fmOpen.value && !props.remote.can('fileManager')) return;
    if (!fmDocked.value) panel.value = '';
    fmOpen.value = !fmOpen.value;
}
/** 会员功能标记：本次远程不可用时在按钮旁显示 VIP / SVIP */
function lock(feature) {
    return props.remote.can && !props.remote.can(feature, false) ? requiredTierName(feature) : '';
}
// ---------- 命令行 / 任务管理器 ----------
const shellOut = ref(null);
const shellDraft = ref('');
const shellLog = [];
let shellCursor = 0;
// 首页设备预览图：连上 4 秒后和之后每分钟截一张小图（只在本机保存）；对方开了水印时不截
let thumbTimer = null;
function captureThumb() {
    const v = video.value;
    if (!v || !v.videoWidth || state.value.watermark || state.value.privacy || !connected.value || document.hidden) return; // 窗口看不见时不截缩略图
    const w = 320;
    const h = Math.round((v.videoHeight / v.videoWidth) * w) || 200;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    try {
        canvas.getContext('2d').drawImage(v, 0, 0, w, h);
        emit('thumb', canvas.toDataURL('image/jpeg', 0.6));
    } catch {
        /* 忽略 */
    }
}
watch(connected, (on) => {
    if (on) {
        const v = props.remote.devicePref?.().view;
        deviceView.value = ['contain', 'fill', 'original'].includes(v) ? v : '';
    }
    clearInterval(thumbTimer);
    if (!on) return;
    setTimeout(captureThumb, 4000);
    thumbTimer = setInterval(captureThumb, 60000);
});
onBeforeUnmount(() => clearInterval(thumbTimer));
// 二次验证：输入对方身份验证器上的动态码，满 6 位自动提交
const totpCode = ref('');
const totpInput = ref(null);
function submitTotp() {
    const code = totpCode.value.replace(/\D/g, '');
    if (code.length !== 6) return;
    totpCode.value = '';
    props.remote.sendTotp?.(code);
}
watch(totpCode, (v) => v.replace(/\D/g, '').length === 6 && submitTotp());
watch(
    () => state.value.stage === 'totp',
    (on) => on && nextTick(() => totpInput.value?.focus())
);
// 从首页的快捷入口进入：第一次连上时打开对应面板
let startOpened = false;
watch(
    () => [connected.value, state.value.mode],
    () => {
        const ready = connected.value && state.value.mode === 'full';
        if (startOpened || !props.startPanel) return;
        if (connected.value && state.value.mode !== 'full' && !startOpened) {
            startOpened = true;
            return props.remote.notify('对方只允许查看，不能打开文件传输、终端或端口映射', 6000);
        }
        if (!ready) return;
        startOpened = true;
        nextTick(() => {
            if (props.startPanel === 'fm') openTransfer();
            else if (props.startPanel === 'shell') openShell();
            else if (props.startPanel === 'tunnel') props.remote.hasTcp ? togglePanel('tunnel') : props.remote.notify('当前版本不支持端口映射');
        });
    }
);
function openShell() {
    togglePanel('shell');
    if (panel.value !== 'shell') return;
    if (state.value.perms?.shell === false) return; // 对方没开命令行权限：只显示说明，不去尝试打开
    if (!state.value.shell.id) props.remote.shellOpen();
    nextTick(() => {
        document.getElementById('ur-shell')?.focus();
        if (shellOut.value) shellOut.value.scrollTop = shellOut.value.scrollHeight;
    });
}
function sendShell() {
    const text = shellDraft.value;
    if (!props.remote.shellSend(text)) return;
    if (text.trim() && shellLog[shellLog.length - 1] !== text) shellLog.push(text);
    if (shellLog.length > 100) shellLog.shift();
    shellCursor = shellLog.length;
    shellDraft.value = '';
}
/** 输入框里 Ctrl+C：选中了文字就照常复制，否则中断命令 */
function shellCtrlC(event) {
    const el = event.target;
    if (el.selectionStart !== el.selectionEnd) return;
    event.preventDefault();
    props.remote.shellInterrupt();
}
function shellHistory(step) {
    if (!shellLog.length) return;
    shellCursor = Math.max(0, Math.min(shellLog.length, shellCursor + step));
    shellDraft.value = shellLog[shellCursor] || '';
}
// 常用命令（参考向日葵 / ToDesk 运维版）：内置按对方系统给出，可收藏自己的；点一下填入输入框（可先修改参数），回车才执行
const SNIPPET_KEY = 'uremote.snippets';
const BUILTIN_SNIPPETS = {
    win32: [
        ['网络配置', 'ipconfig /all'],
        ['磁盘空间', 'Get-PSDrive -PSProvider FileSystem'],
        ['占用 CPU 最多', 'Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Name,Id,CPU,WS'],
        ['监听端口', 'netstat -ano | Select-String LISTENING'],
        ['系统信息', 'systeminfo | Select-Object -First 25'],
        ['测试外网', 'Test-NetConnection www.baidu.com -Port 443']
    ],
    posix: [
        ['网络配置', 'ip addr 2>/dev/null || ifconfig'],
        ['磁盘空间', 'df -h'],
        ['占用 CPU 最多', 'ps aux | sort -rk 3 | head -15'],
        ['内存', 'free -h 2>/dev/null || vm_stat'],
        ['运行时长', 'uptime'],
        ['测试外网', 'ping -c 4 www.baidu.com']
    ]
};
function loadSnippets() {
    try {
        const list = JSON.parse(globalThis.localStorage?.getItem(SNIPPET_KEY) || '[]');
        return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x.trim()).slice(0, 30) : [];
    } catch {
        return [];
    }
}
const mySnippets = ref(loadSnippets());
const builtinSnippets = computed(() => BUILTIN_SNIPPETS[state.value.platform === 'win32' ? 'win32' : 'posix']);
function saveSnippets() {
    try {
        globalThis.localStorage?.setItem(SNIPPET_KEY, JSON.stringify(mySnippets.value));
    } catch {
        /* 不可写 */
    }
}
function useSnippet(text) {
    shellDraft.value = text;
    nextTick(() => document.getElementById('ur-shell')?.focus());
}
function starSnippet() {
    const text = (shellDraft.value || shellLog[shellLog.length - 1] || '').trim();
    if (!text) return props.remote.notice?.('先输入或执行一条命令，再点收藏');
    if (text.length > 500) return props.remote.notice?.('命令太长，最多 500 个字符');
    if (builtinSnippets.value.some((x) => x[1] === text)) return props.remote.notice?.('这条已在常用命令里');
    if (!mySnippets.value.includes(text)) mySnippets.value = [text, ...mySnippets.value].slice(0, 30);
    saveSnippets();
    props.remote.notice?.('已收藏，所有电脑的命令行里都能直接用');
}
function dropSnippet(text) {
    mySnippets.value = mySnippets.value.filter((x) => x !== text);
    saveSnippets();
}
function focusShell() {
    nextTick(() => document.getElementById('ur-shell')?.focus());
}
// 命令行字号（本机记住）
const SHELL_FONT_KEY = 'uremote.shellFont';
const shellFont = ref(Math.min(20, Math.max(11, Number(globalThis.localStorage?.getItem(SHELL_FONT_KEY)) || 12)));
function setShellFont(step) {
    shellFont.value = Math.min(20, Math.max(11, shellFont.value + step));
    try {
        globalThis.localStorage?.setItem(SHELL_FONT_KEY, String(shellFont.value));
    } catch {
        /* 不可写 */
    }
}
function restartShell() {
    const key = state.value.shell.key;
    props.remote.shellClose();
    setTimeout(() => {
        props.remote.shellSwitch(key);
        props.remote.shellOpen();
    }, 300);
}
watch(
    () => [state.value.shell?.key, state.value.shell?.output],
    () => nextTick(() => shellOut.value && (shellOut.value.scrollTop = shellOut.value.scrollHeight))
);
const procFilter = ref('');
const procRows = computed(() => {
    const q = procFilter.value.trim().toLowerCase();
    const list = state.value.procs?.list || [];
    return q ? list.filter((p) => p.name.toLowerCase().includes(q) || String(p.pid) === q || (p.title || '').toLowerCase().includes(q)) : list;
});
function openTasks() {
    togglePanel('tasks');
    if (panel.value === 'tasks') props.remote.procList();
}
function cpuText(seconds) {
    if (seconds < 60) return tr('{a} 秒', { a: seconds });
    if (seconds < 3600) return tr('{a} 分', { a: Math.floor(seconds / 60) });
    return tr('{a} 时', { a: (seconds / 3600).toFixed(1) });
}
const killArmed = ref(0);
let killTimer = null;
function pressKill(p) {
    if (killArmed.value !== p.pid) {
        killArmed.value = p.pid;
        clearTimeout(killTimer);
        killTimer = setTimeout(() => (killArmed.value = 0), 3000);
        return;
    }
    killArmed.value = 0;
    props.remote.procKill(p.pid, p.name);
}

/** 适配本窗口：不超过当前窗口实际像素的模式里，面积最大、长宽比最接近的那个（与当前分辨率相同则不显示） */
/** 和当前远程窗口（物理像素）最接近、且不超过窗口的分辨率 */
function bestFit(modes) {
    const el = root.value;
    if (!modes?.length || !el) return null;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(el.clientWidth * dpr);
    const H = Math.round(el.clientHeight * dpr);
    const fits = modes.filter((m) => m.w <= W && m.h <= H && m.w >= 800);
    if (!fits.length) return null;
    const ratio = W / H;
    return [...fits].sort((a, b) => b.w * b.h - a.w * a.h || Math.abs(a.w / a.h - ratio) - Math.abs(b.w / b.h - ratio))[0];
}
const fitMode = computed(() => {
    const best = bestFit(state.value.resolution?.modes || []);
    const cur = state.value.resolution?.current;
    return !best || (cur && cur.w === best.w && cur.h === best.h) ? null : best;
});
// 对方分辨率跟随窗口（参考 AnyDesk / RustDesk / Parsec）：拖动窗口停下 1.2 秒后，把对方切到最接近窗口大小的分辨率（1:1 显示，文字最清楚）
let autoFitTimer = null;
function autoFitReady() {
    return viewPrefs.autoFitRes && connected.value && state.value.stage === 'connected' && !viewOnly.value && state.value.platform === 'win32' && props.remote.can('remoteResolution', false) && resScreens.value.some((s) => s.id === state.value.screen);
}
function scheduleAutoFit(delay = 1200) {
    clearTimeout(autoFitTimer);
    if (autoFitReady()) autoFitTimer = setTimeout(runAutoFit, delay);
}
function runAutoFit() {
    if (!autoFitReady() || mini.value) return;
    const r = state.value.resolution;
    if (!r || r.screen !== state.value.screen || !r.modes?.length) return props.remote.resolution('list', 0, 0, state.value.screen); // 读到列表后再适配
    if (r.busy) return scheduleAutoFit(1500);
    const best = bestFit(r.modes);
    if (best && !(r.current && r.current.w === best.w && r.current.h === best.h)) props.remote.resolution('set', best.w, best.h, state.value.screen);
}
watch(() => [state.value.resolution?.screen, state.value.resolution?.modes?.length], () => viewPrefs.autoFitRes && scheduleAutoFit(300));
watch(() => [connected.value, state.value.screen], () => scheduleAutoFit(2500));
function toggleAutoFit(on) {
    viewPrefs.autoFitRes = on;
    if (on) scheduleAutoFit(100);
}
// 可调分辨率的显示器（每块屏单独设置；不含多屏同看、超级屏、单个窗口）
const resScreens = computed(() => (state.value.screens || []).filter((s) => s.kind !== 'window' && !['all', 'super', 'super-exit'].includes(s.id)));
function durationText(ms) {
    const m = Math.round(ms / 60000);
    return m < 1 ? tr('不到 1 分钟') : m < 60 ? tr('{a} 分钟', { a: m }) : tr('{a} 小时 {b} 分钟', { a: Math.floor(m / 60), b: m % 60 });
}
function openResolution() {
    togglePanel('resolution');
    if (panel.value !== 'resolution') return;
    const current = resScreens.value.find((s) => s.id === state.value.screen) || resScreens.value[0];
    props.remote.resolution('list', 0, 0, current?.id);
}

// ---------- 触控方式：触控板 → 直接点按 → 触屏（对方是 Windows 触摸屏电脑，会员） ----------
const TOUCH_TEXT = { trackpad: '触控板', direct: '直接点按', touch: '触屏' };
function nextTouchMode() {
    if (touchMode.value === 'trackpad') {
        touchMode.value = 'direct';
        props.remote.notify('直接点按：点哪里点哪里，单指拖动 = 按住左键拖（拖滚动条、选文字），双指滑动 = 滚动', 4000);
    }
    else if (touchMode.value === 'direct' && state.value.platform === 'win32' && props.remote.can('touchInjection', false)) {
        touchMode.value = 'touch';
        props.remote.notify('触屏模式：手指操作原样发给对方的触摸屏（多指缩放、滑动），对方电脑需要有触摸屏', 4000);
    } else {
        touchMode.value = 'trackpad';
        props.remote.notify('触控板：单指移动光标，轻点 = 左键，双指轻点 = 右键，长按后拖动 = 按住左键拖，双指滑动 = 滚动', 4000);
    }
}

// 断开：可设置为需要点两次（防止误点）
const disconnectArmed = ref(false);
let disconnectTimer = null;
function pressDisconnect() {
    if (viewPrefs.confirmDisconnect && !disconnectArmed.value) {
        disconnectArmed.value = true;
        clearTimeout(disconnectTimer);
        disconnectTimer = setTimeout(() => (disconnectArmed.value = false), 3000);
        return;
    }
    disconnectArmed.value = false;
    props.remote.disconnect();
}

// ---------- 键鼠共享 ----------
const SHARE_EDGES = [
    ['right', '右边缘'],
    ['left', '左边缘'],
    ['top', '上边缘'],
    ['bottom', '下边缘']
];
function startShare(edge) {
    panel.value = '';
    menuOpen.value = false;
    if (document.fullscreenElement) document.exitFullscreen?.();
    if (props.remote.startShare(edge, { width: video.value?.videoWidth, height: video.value?.videoHeight })) props.remote.notify('键鼠共享已开启：鼠标移到屏幕边缘的细条上（或点一下）进入对方电脑；Esc 或把鼠标移回来回到本机', 6000);
}

// ---------- 游戏模式（相对鼠标）与本地快捷键 ----------
const gameMode = ref(false);
function startGameMode() {
    panel.value = '';
    menuOpen.value = false;
    if (state.value.platform !== 'win32') return props.remote.notify('游戏模式只支持对方是 Windows 电脑');
    if (!props.remote.can('relativeMouse') || viewOnly.value) return;
    video.value?.requestPointerLock?.();
}
function onLockChange() {
    gameMode.value = document.pointerLockElement === video.value && !state.value.sharing;
}
// 本机绘制对方光标：偏好为“跟随对方”且对方已隐藏自己的光标时，用对方的光标形状；游戏模式（锁定鼠标）时关闭
const cursorMode = computed(() => {
    const pref = viewPrefs.cursor === 'dot' || viewPrefs.cursor === 'default' ? viewPrefs.cursor : 'remote';
    if (pref !== 'remote') return pref;
    // 本机光标始终显示（主光标、跟手）：对方支持时用对方的光标样子，否则普通箭头
    return state.value.localCursor && !gameMode.value ? 'remote' : 'default';
});
watch(
    () => (viewPrefs.cursor === 'remote' && !gameMode.value && connected.value ? 'on' : 'off'),
    (now, before) => before !== undefined && props.remote.setLocalCursor?.(now === 'on')
);
watch(
    () => [video.value, state.value.cursorShape],
    () => video.value?.style.setProperty('--remote-cursor', state.value.cursorShape || 'default'),
    { immediate: true }
);
/** 下一块屏幕（只在单块屏之间轮换） */
function nextScreen() {
    const list = state.value.screens.filter((s) => s.kind !== 'window' && s.id !== 'all' && s.id !== 'super');
    if (list.length < 2) return;
    if (splitOn.value) toggleSplit(false); // 分屏时：退出分屏，回到主屏的下一块
    const cur = state.value.screen === 'all' ? splitMain.value?.id : state.value.screen;
    const index = list.findIndex((s) => s.id === cur);
    selectScreen(list[(index + 1) % list.length].id);
}
/** 打开面板时点画面空白处即关闭（这一下不会发给对方）；Esc 也能关闭 */
// 断线 / 失败：收起面板和菜单，失败卡片上的按钮第一下就能点到
watch(connected, (on) => {
    if (on) return;
    if (document.pointerLockElement) document.exitPointerLock?.(); // 游戏模式中断线：先放开鼠标
    panel.value = '';
    menuOpen.value = false;
});
/** 悬浮球菜单：下方空间不够时向上展开，始终完整显示在窗口内 */
const menuStyle = computed(() => {
    const h = root.value?.clientHeight || 600;
    const below = h - (ball.value.y + 56) - 10;
    const above = ball.value.y - 18;
    // 下方够放（或比上方宽敞）才向下；高度不超过可用空间，横屏矮窗口也不会被裁掉
    if (below >= 260 || below >= above) return { top: ball.value.y + 56 + 'px', maxHeight: Math.max(120, below) + 'px' };
    return { bottom: h - ball.value.y + 8 + 'px', top: 'auto', maxHeight: Math.max(120, above) + 'px' };
});
function onOutside(event) {
    if (!panel.value) return;
    const byTouch = event.pointerType === 'touch' || event.pointerType === 'pen';
    const t = event.target;
    if (t.closest?.('.panel, .fm, .topbar, .dock, .menu, .ball, .ink-bar, .rec-chip, .xfer-chip, .chat-chip, .zoom-chip, .overlay, .keys-bar, .tap-play, .mini-restore, .view-only')) return;
    panel.value = '';
    if (byTouch) swallowUntil = Date.now() + 600; // 触屏：这次触摸随后的 touchstart / touchend 不发给对方（长于长按 450 毫秒，按住不放也不会变成拖拽）
    event.stopPropagation();
    event.preventDefault();
}
let swallowUntil = 0;
function onPanelEsc(event) {
    if (event.key !== 'Escape' || document.pointerLockElement) return;
    if (panel.value) panel.value = '';
    else if (fmInline.value && fmOpen.value && !/^(INPUT|TEXTAREA)$/.test(event.target?.tagName || '')) fmOpen.value = false; // 内嵌文件管理：Esc 关闭（正在输入时不关）
}
/** 本地快捷键：Ctrl+Alt+Shift+字母，拦下来不发给对方 */
function onHotkey(event) {
    if (viewPrefs.hotkeys === false) return;
    if (!event.ctrlKey || !event.altKey || !event.shiftKey || !connected.value) return;
    const actions = {
        KeyF: () => emit('fullscreen'),
        KeyM: () => togglePanel('more'),
        KeyS: () => takeScreenshot(),
        KeyR: () => toggleRecording(),
        KeyC: () => togglePanel('chat'),
        KeyG: () => (gameMode.value ? document.exitPointerLock() : startGameMode()),
        KeyN: () => nextScreen(),
        KeyQ: () => (state.value.sharing ? props.remote.stopShare() : !viewOnly.value && startShare(viewPrefs.shareEdge || 'right'))
    };
    const action = actions[event.code];
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (!viewOnly.value) {
        input?.sendShortcut(['ScrollLock']);
        input?.sendShortcut(['ScrollLock']);
    }
    action();
}

// ---------- 端口映射 ----------
const tunDraft = ref({ localPort: null, host: '127.0.0.1', port: null });
const tunError = ref('');
async function addTunnel(rule = tunDraft.value) {
    tunError.value = await props.remote.addTunnel({ ...rule });
    if (!tunError.value && rule === tunDraft.value) tunDraft.value = { localPort: null, host: tunDraft.value.host, port: null };
}
// 常用服务预设：本机端口避开常见占用（如本机自己的 3389）
const TUN_PRESETS = [
    ['远程桌面', 3389, 13389],
    ['SSH', 22, 2222],
    ['网页', 80, 8080],
    ['MySQL', 3306, 13306],
    ['VNC', 5900, 15900]
];
function presetTunnel(p) {
    let local = p[2];
    while (state.value.tunnels.some((t) => t.localPort === local) && local < 65535) local += 1;
    addTunnel({ localPort: local, host: '127.0.0.1', port: p[1] }); // 预设固定指向对方电脑本身，不动自定义表单
}
const tunSaved = computed(() => props.remote.savedTunnels?.().filter((r) => !state.value.tunnels.some((t) => t.localPort === r.localPort)) || []);
const tunCopied = ref(0);
async function copyTunnel(t) {
    await copyLocal(`127.0.0.1:${t.localPort}`);
    tunCopied.value = t.localPort;
    setTimeout(() => tunCopied.value === t.localPort && (tunCopied.value = 0), 1500);
}

// ---------- 白板标注 ----------
const INK = ['#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#ffffff'];
const annotating = ref(false);
const inkColor = ref(INK[0]);
const INK_TOOLS = [
    ['laser', '激光笔'],
    ['pen', '画笔'],
    ['arrow', '箭头'],
    ['rect', '方框'],
    ['text', '文字']
];
// 文字标注：点一下出现输入框，回车放到对方屏幕上，Esc 取消
const textDraft = ref(null); // { p: [x, y], left, top, value }
const textInput = ref(null);
function placeText(event) {
    const p = inkPoint(event);
    if (!p) return;
    const box = root.value.getBoundingClientRect();
    textDraft.value = { p, left: event.clientX - box.left, top: event.clientY - box.top, value: '' };
    nextTick(() => textInput.value?.focus());
}
function onTextEnter(event) {
    if (event.isComposing || event.keyCode === 229) return; // 输入法正在组词：回车是上屏，不是确认
    event.preventDefault();
    commitText();
}
function commitText() {
    const draft = textDraft.value;
    textDraft.value = null;
    if (!annotating.value) return; // 已退出标注（切换屏幕、断线）
    const text = cleanInkText(draft?.value);
    if (!text) return;
    const p = [Math.round(draft.p[0] * 10000) / 10000, Math.round(draft.p[1] * 10000) / 10000];
    const stroke = { id: ++inkId, color: inkColor.value, shape: 'text', pts: [p], text, at: Date.now() };
    inkStrokes.push(stroke);
    redrawInk();
    props.remote.draw({ op: 'stroke', id: stroke.id, color: stroke.color, w: 3, shape: 'text', pts: [p], text });
}
const inkTool = ref('pen');
const inkCanvas = ref(null);
const inkStrokes = []; // { color, pts }
let inkId = 0;
let current = null;
let pendingPts = [];
let inkTimer = null;
// 激光笔笔迹停笔后自动淡出（被控端同样处理）
const laserTimer = setInterval(() => {
    if (!annotating.value) return;
    const now = Date.now();
    if (current?.shape === 'laser' && now - current.at > 400) {
        current.at = now;
        const last = current.pts[current.pts.length - 1];
        props.remote.draw({ op: 'stroke', id: current.id, color: current.color, w: 3, shape: 'laser', pts: [last] });
    }
    const before = inkStrokes.length;
    for (let i = inkStrokes.length - 1; i >= 0; i--) if (inkStrokes[i].shape === 'laser' && inkStrokes[i] !== current && now - inkStrokes[i].at > LASER_MS) inkStrokes.splice(i, 1);
    if (inkStrokes.length !== before || inkStrokes.some((s) => s !== current && now - (s.at || 0) < 1700)) redrawInk(); // 本地预览到时淡出
}, 150);
const CHIP_KEY = 'uremote.xferChip';
const chipPos = ref((() => {
    try {
        const v = JSON.parse(globalThis.localStorage?.getItem(CHIP_KEY) || 'null');
        return v && Number.isFinite(v.x) && Number.isFinite(v.y) ? v : null;
    } catch {
        return null;
    }
})());
const chipDragged = ref(false);
function dragChip(event) {
    if (event.button !== 0) return;
    const el = event.currentTarget;
    const box = root.value?.getBoundingClientRect();
    if (!box) return;
    const start = { x: event.clientX, y: event.clientY };
    const origin = { x: el.offsetLeft, y: box.height - el.offsetTop - el.offsetHeight };
    let moved = false;
    const move = (e) => {
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        if (!moved && Math.hypot(dx, dy) < 5) return;
        moved = true;
        chipPos.value = {
            x: Math.round(Math.min(box.width - el.offsetWidth - 4, Math.max(4, origin.x + dx))),
            y: Math.round(Math.min(box.height - el.offsetHeight - 4, Math.max(4, origin.y - dy)))
        };
    };
    const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        if (!moved) return;
        chipDragged.value = true; // 紧接着的 click 不打开传输面板
        try {
            globalThis.localStorage?.setItem(CHIP_KEY, JSON.stringify(chipPos.value));
        } catch {
            /* 忽略 */
        }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
}
/** 传输面板只显示进行中的 + 最近结束的 100 条（大文件夹可能上千条，全部渲染会卡） */
// 延迟数字按好坏变色：一眼看出线路状况
const rttClass = computed(() => { const r = stats.value?.rttMs; return r == null ? '' : r > 300 ? 'rtt-bad' : r > 120 ? 'rtt-warn' : 'rtt-ok'; });
const visibleTransfers = computed(() => {
    const list = [...transfers.value].reverse();
    if (list.length <= 120) return list;
    const order = { sending: 0, receiving: 0, waiting: 1, paused: 2, queued: 3 }; // 正在传的不被排队的挤出前 50 条
    const active = transfers.value.filter((t) => t.state in order).sort((a, b) => order[a.state] - order[b.state]);
    const activeSet = new Set(active);
    const rest = list.filter((t) => !activeSet.has(t)); // 几千个文件时 includes 逐个比是 O(n²)，每次刷新都卡
    return [...active.slice(0, 50), ...[...rest.filter((t) => t.state !== 'done'), ...rest.filter((t) => t.state === 'done')].slice(0, 100)]; // 失败的排在已完成前面，不被挤出列表
});
// 连接诊断：线路尝试详情 + 上面的统计，复制到剪贴板
const diagCopied = ref(false);
async function copyConnDiag() {
    try {
        const text = await props.remote.connDiag();
        const head = qualityRows.value.map(([k, v]) => `${k}：${v}`).join('\n');
        await navigator.clipboard.writeText(`uRemote 连接诊断 ${new Date().toLocaleString()}\n${head}\n${text}`);
        diagCopied.value = true;
        setTimeout(() => (diagCopied.value = false), 2000);
    } catch {
        props.remote.notify?.('复制失败');
    }
}
function startAnnotate() {
    panel.value = '';
    menuOpen.value = false;
    if (!props.remote.can('annotation')) return;
    if (state.value.mode !== 'full') return props.remote.notify('仅完全控制时可以标注');
    if (state.value.screen === 'all') return props.remote.notify(splitOn.value ? '标注只能在单块屏上使用：请先在“画面”里关闭“每块屏单独窗口”' : '标注只能在单块屏上使用：请先在“画面”里切换到某一块屏');
    annotating.value = true;
    props.remote.draw({ op: 'start' }); // 让对方先建好标注层，第一笔不丢
    nextTick(resizeInk);
}
function stopAnnotate() {
    annotating.value = false;
    textDraft.value = null;
    inkStrokes.length = 0;
    props.remote.draw({ op: 'end' });
}
function resizeInk() {
    const el = inkCanvas.value;
    if (!el || !video.value) return;
    const r = contentRect(video.value);
    const box = root.value.getBoundingClientRect();
    Object.assign(el.style, { left: `${r.left - box.left}px`, top: `${r.top - box.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    const dpr = window.devicePixelRatio || 1;
    el.width = Math.round(r.width * dpr);
    el.height = Math.round(r.height * dpr);
    redrawInk();
}
function redrawInk() {
    const el = inkCanvas.value;
    if (!el) return;
    const g = el.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, el.width, el.height);
    // 标注层会出现在远程画面里：本地只画最近 1.5 秒的笔迹（盖住画面延迟），更早的以画面为准，避免重影
    const now = Date.now();
    for (const s of inkStrokes) if (s === current || now - (s.at || 0) < 1500) drawInk(g, s, el.width, el.height, 3 * (window.devicePixelRatio || 1));
}
function flushInk() {
    inkTimer = null;
    if (!current || !pendingPts.length || current.shape === 'arrow' || current.shape === 'rect') return; // 箭头、方框在松手时一次发送
    props.remote.draw({ op: 'stroke', id: current.id, color: current.color, w: 3, shape: current.shape, pts: pendingPts.map(([x, y]) => [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000]) });
    pendingPts = [];
}
function inkPoint(event) {
    return normalizePoint(video.value, event.clientX, event.clientY);
}
function inkDown(event) {
    if (inkTool.value === 'text') {
        if (textDraft.value) return commitText(); // 再点一下画面：先放下正在输入的文字
        return placeText(event);
    }
    const p = inkPoint(event);
    if (!p) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const streaming = inkTool.value === 'pen' || inkTool.value === 'laser'; // 画笔、激光笔边画边发
    current = { id: ++inkId, color: inkColor.value, shape: inkTool.value, pts: streaming ? [p] : [p, p], at: Date.now() };
    inkStrokes.push(current);
    pendingPts = [p];
    redrawInk();
    flushInk();
}
function inkMove(event) {
    if (!current) return;
    const p = inkPoint(event);
    if (!p) return;
    if (current.shape === 'arrow' || current.shape === 'rect') {
        current.pts[1] = p; // 形状：只更新终点
        return redrawInk();
    }
    current.at = Date.now();
    current.pts.push(p);
    pendingPts.push(p);
    redrawInk();
    if (!inkTimer) inkTimer = setTimeout(flushInk, 40);
}
function inkUp() {
    clearTimeout(inkTimer);
    if (current && (current.shape === 'arrow' || current.shape === 'rect')) props.remote.draw({ op: 'stroke', id: current.id, color: current.color, w: 3, shape: current.shape, pts: current.pts.map(([x, y]) => [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000]) });
    else flushInk();
    if (current) current.at = Date.now(); // 松手后本地预览再保留一会儿
    current = null;
}
function inkUndo() {
    for (let i = inkStrokes.length - 1; i >= 0; i--) if (inkStrokes[i].shape !== 'laser') {
        inkStrokes.splice(i, 1);
        break;
    }
    redrawInk();
    props.remote.draw({ op: 'undo' });
}
function inkClear() {
    inkStrokes.length = 0;
    redrawInk();
    props.remote.draw({ op: 'clear' });
}
watch(() => [state.value.screen, connected.value], () => annotating.value && stopAnnotate());

function openInfo() {
    props.remote.requestSysinfo();
    togglePanel('info');
}
// 系统信息面板打开期间每 3 秒刷新一次（CPU、内存实时变化）
let infoTimer = null;
watch(panel, (p) => {
    clearInterval(infoTimer);
    if (p === 'info') infoTimer = setInterval(() => connected.value && props.remote.requestSysinfo(), 3000);
});
onBeforeUnmount(() => clearInterval(infoTimer));
function uptimeText(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return d ? tr('{a} 天 {b} 小时', { a: d, b: h }) : h ? tr('{a} 小时 {b} 分钟', { a: h, b: m }) : tr('{a} 分钟', { a: m });
}
const infoRows = computed(() => {
    const i = state.value.sysinfo;
    if (!i) return [];
    const rows = [
        ['电脑名称', i.hostname],
        ['操作系统', [i.os, i.arch].filter(Boolean).join(' · ')],
        ['处理器', i.cpu ? `${i.cpu}（${i.cores} 线程）` : ''],
        ['CPU 占用', Number.isFinite(i.cpuLoad) ? `${Math.min(100, Math.max(0, i.cpuLoad))}%` : ''],
        ['内存', i.memTotal ? `已用 ${Math.round((1 - i.memFree / i.memTotal) * 100)}%（共 ${formatBytes(i.memTotal)}，可用 ${formatBytes(i.memFree)}）` : ''],
        ['显示器', Array.isArray(i.displays) ? i.displays.map((d) => `${d.width}×${d.height}${d.scale !== 1 ? `（缩放 ${Math.round(d.scale * 100)}%）` : ''}`).join('，') : ''],
        ['已开机', Number.isFinite(i.uptime) ? uptimeText(i.uptime) : ''],
        ['版本', [i.utools && `uTools ${i.utools}`, i.uremote && `uRemote ${i.uremote}`].filter(Boolean).join(' · ')]
    ];
    return rows.filter(([, v]) => v).map(([k, v]) => [k, String(v).slice(0, 200)]);
});
const watermarkTime = computed(() => {
    const d = new Date(nowTick.value);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
});
const recordText = computed(() => {
    const r = state.value.recording;
    if (!r) return '';
    const s = Math.max(0, Math.floor((nowTick.value - r.startedAt) / 1000));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
});

// 走中继时窗口看不见（最小化、被完全挡住）超过 20 秒：临时降到 5 帧省流量（置顶小窗、录制、键鼠共享时不降），回到窗口立即恢复。
// 只是失去焦点不算：远程画面放在副屏上看、同时在别的程序里打字，很常见
let blurTimer = null;
let backgrounded = false;
function onWindowBlur() {
    clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
        if (!connected.value || mini.value || state.value.recording || state.value.sharing || stats.value?.route !== 'relay' || document.hasFocus() || document.visibilityState !== 'hidden') return;
        if (appWins.value.length || splitWins.value.some((e) => e.handle || !e.win.closed)) return; // 画面在弹出的窗口里看着（主窗口最小化、只在程序窗口里操作）：不降帧
        backgrounded = true;
        props.remote.background?.(true);
    }, 20000);
}
function onVisibilityForFps() {
    if (document.visibilityState === 'hidden') onWindowBlur();
    else leaveBackground();
}
function leaveBackground() {
    clearTimeout(blurTimer);
    if (!backgrounded) return;
    backgrounded = false;
    props.remote.background?.(false);
}
watch(mini, (on) => on && leaveBackground());
function onWindowFocus() {
    leaveBackground();
    if (props.autoClipboard && !watching.value) props.remote.pushClipboard();
}

// remote 可能被调用方放进 reactive / ref（会自动解包 stream），两种形式都兼容
watch(
    () => (isRef(props.remote.stream) ? props.remote.stream.value : props.remote.stream),
    async (stream) => {
        await nextTick();
        if (!video.value || !stream) return;
        video.value.srcObject = stream;
        tryPlay();
    },
    { immediate: true }
);

// 部分手机浏览器（尤其 iPhone Safari）不会可靠地自动播放实时画面：主动播放，被拦截时提示用户轻点
const needTap = ref(false);
function tryPlay() {
    const element = video.value;
    if (!element) return;
    const result = element.play?.();
    if (result && typeof result.catch === 'function') {
        result.then(() => (needTap.value = false)).catch(() => (needTap.value = true));
    }
}

onMounted(() => {
    input = attachInput(video.value, {
        send: (batch) => props.remote.sendInput(batch),
        enabled: () => connected.value && !viewOnly.value && !panel.value && !annotating.value && Date.now() > swallowUntil,
        touchMode: () => touchMode.value,
        prefs: () => viewPrefs,
        remoteMac: () => state.value.platform === 'darwin',
        onPinch: props.touch ? onPinch : undefined,
        onCursor: followCursor
    });
    if (uiStyle.value === 'clean' && !props.touch) scheduleHide();
    window.addEventListener('focus', onWindowFocus);
    // 输入从可用变为不可用（打开面板、开始标注、切到仅查看）：先抬起所有按住的键和鼠标键，免得对方粘键
    watch(() => connected.value && !viewOnly.value && !panel.value && !annotating.value, (on, was) => was && !on && input?.releaseAll());
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityForFps); // 最小化 / 被挡住时也开始计时，重新可见立即恢复
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onHotkey, true);
    window.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('keydown', onPanelEsc);
    document.addEventListener('pointerlockchange', onLockChange);
});
function onResize() {
    if (annotating.value) resizeInk();
    scheduleAutoFit();
}
onBeforeUnmount(() => {
    clearTimeout(autoFitTimer);
    input?.dispose();
    clearInterval(tickTimer);
    clearInterval(laserTimer);
    window.removeEventListener('focus', onWindowFocus);
    window.removeEventListener('blur', onWindowBlur);
    document.removeEventListener('visibilitychange', onVisibilityForFps);
    clearTimeout(blurTimer);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('keydown', onHotkey, true);
    window.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('keydown', onPanelEsc);
    document.removeEventListener('pointerlockchange', onLockChange);
    if (document.pointerLockElement) document.exitPointerLock();
});

// 面板关闭后照常自动收起工具条
watch(panel, (p) => !p && scheduleHide());
function scheduleHide(ms = 2500) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
        if (!panel.value && !viewPrefs.pinBar) showBar.value = false;
    }, ms);
}
// 原始尺寸时鼠标贴边自动滚动：离边缘 28px 内开始，越靠边越快
const EDGE_PX = 28;
let edgeVec = [0, 0];
let edgeFrame = 0;
function edgeStep() {
    edgeFrame = 0;
    const el = root.value?.querySelector('.stage.scroll');
    if (!el || (!edgeVec[0] && !edgeVec[1])) return;
    el.scrollLeft += edgeVec[0];
    el.scrollTop += edgeVec[1];
    edgeFrame = requestAnimationFrame(edgeStep);
}
function edgeScroll(event) {
    const el = viewMode.value === 'original' && !panel.value ? root.value?.querySelector('.stage.scroll') : null;
    if (!el || (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)) return void (edgeVec = [0, 0]);
    const r = el.getBoundingClientRect();
    const speed = (d) => (d < EDGE_PX ? Math.ceil(((EDGE_PX - d) / EDGE_PX) * 18) : 0);
    edgeVec = [speed(r.right - event.clientX) - speed(event.clientX - r.left), speed(r.bottom - event.clientY) - speed(event.clientY - r.top)];
    if ((edgeVec[0] || edgeVec[1]) && !edgeFrame) edgeFrame = requestAnimationFrame(edgeStep);
}
onBeforeUnmount(() => cancelAnimationFrame(edgeFrame));
function onMouseMove(event) {
    // 鼠标在画面上移动说明正在看：恢复帧率，并重新计时
    if (backgrounded || (blurTimer && !document.hasFocus())) {
        leaveBackground();
        if (!document.hasFocus()) onWindowBlur();
    }
    if (viewMode.value === 'original') edgeScroll(event);
    else if (edgeVec[0] || edgeVec[1]) edgeVec = [0, 0];
    if (uiStyle.value !== 'clean' || props.touch) return;
    if (!showBar.value && event.clientY > 6) {
        if (revealTimer) {
            clearTimeout(revealTimer);
            revealTimer = null;
        }
        return; // 工具条收起且鼠标不在最顶端：不用读布局（每次移动都读会频繁触发布局计算）
    }
    const bar = root.value?.querySelector('.topbar')?.getBoundingClientRect();
    const overSpan = bar && event.clientX >= bar.left - 24 && event.clientX <= bar.right + 24;
    if (showBar.value) {
        // 已显示：指针还在工具条上就保持，离开到下方 0.8 秒后收起
        if (bar && event.clientY <= bar.bottom + 12 && overSpan) scheduleHide();
        else if (!panel.value && !viewPrefs.pinBar) scheduleHide(800);
        return;
    }
    if (event.clientY <= 6 && overSpan) {
        if (!revealTimer) revealTimer = setTimeout(() => ((revealTimer = null), (showBar.value = true), scheduleHide()), 250);
    } else if (revealTimer) {
        clearTimeout(revealTimer);
        revealTimer = null;
    }
}
let revealTimer = null;

const BW_OPTIONS = [[0, '不限'], [500, '0.5M'], [1000, '1M'], [2000, '2M'], [4000, '4M'], [8000, '8M']];
// 快速打开（对方电脑上的系统工具，白名单由被控端决定）
const LAUNCH_NAMES = { taskmgr: '任务管理器', thispc: '此电脑', explorer: '资源管理器', control: '控制面板', settings: '系统设置', cmd: '命令提示符', powershell: 'PowerShell', devmgmt: '设备管理器', services: '服务', network: '网络连接', notepad: '记事本', regedit: '注册表', activity: '活动监视器', finder: '访达', terminal: '终端', textedit: '文本编辑', files: '文件管理器' };
// 输入类面板（组合键、发送文字、剪贴板）合成一个入口，用分页切换，工具条更短
const INPUT_TABS = [
    ['keys', '组合键'],
    ['text', '发送文字'],
    ['clipboard', '剪贴板'],
    ['inputprefs', '键鼠设置']
];
const INPUT_PANELS = INPUT_TABS.map((t) => t[0]);
let lastInput = 'keys';
function openInput(name = lastInput) {
    if (panel.value === name) return;
    lastInput = name;
    panel.value = '';
    togglePanel(name);
}
function toggleInput() {
    if (INPUT_PANELS.includes(panel.value)) panel.value = '';
    else openInput(viewOnly.value ? 'inputprefs' : lastInput); // 仅查看：只能用键鼠设置（如通话麦克风）
}
function togglePanel(name) {
    panel.value = panel.value === name ? '' : name;
    if (panel.value && INPUT_PANELS.includes(name)) lastInput = name; // 从悬浮球菜单等处打开也记住，下次点“输入”回到它
    menuOpen.value = false;
    if (name === 'files') incoming.value = false;
    if (name === 'chat' && panel.value) {
        props.remote.markChatRead();
        nextTick(() => {
            document.getElementById('ur-chat')?.focus();
            scrollChat();
        });
    }
    if (name === 'text' && panel.value) nextTick(() => document.getElementById('ur-text')?.focus());
}
function sendShortcut(codes) {
    panel.value = '';
    menuOpen.value = false;
    if (!connected.value || viewOnly.value) return;
    input?.sendShortcut(codes);
}
function saveSnippet() {
    const t = textValue.value.trim();
    if (!t) return;
    if (t.length > 500) return props.remote.notify('常用文字每条最多 500 字');
    if (viewPrefs.snippets.includes(t)) return props.remote.notify('这条已经在常用文字里了', 2500);
    viewPrefs.snippets = [t, ...viewPrefs.snippets].slice(0, 20);
    props.remote.notify('已存为常用文字，点一下就能发送', 2500);
}
function sendSnippet(t) {
    props.remote.sendText(t);
    panel.value = '';
}
function sendText() {
    if (!textValue.value) return;
    props.remote.sendText(textValue.value);
    textValue.value = '';
    panel.value = '';
}
const showWindows = ref(false);
/** 窗口列表的小图标：取标题第一个有意义的字 */
function winInitial(name) {
    const c = String(name || '').trim().replace(/^[^\p{L}\p{N}]+/u, '')[0] || '窗';
    return /[a-z]/i.test(c) ? c.toUpperCase() : c;
}
function selectScreen(id) {
    props.remote.selectScreen(id);
    panel.value = '';
    menuOpen.value = false;
}

// 手机虚拟键盘：隐藏输入框接收文字（含中文输入法），以“发送文字”方式输入；退格、回车走按键
// 同时显示功能键栏：Esc、Tab、方向键、F1~F12，以及可粘住的 Ctrl / Alt / Shift / Win（点一下亮起，配合下一个键组合发送）
const keysBar = ref(false);
// 软键盘遮挡的高度（visualViewport 比布局视口矮的部分）：功能键栏上移这么多
const kbOffset = ref(0);
function onViewportResize() {
    const vv = window.visualViewport;
    kbOffset.value = vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
}
window.visualViewport?.addEventListener('resize', onViewportResize);
window.visualViewport?.addEventListener('scroll', onViewportResize);
onBeforeUnmount(() => {
    window.visualViewport?.removeEventListener('resize', onViewportResize);
    window.visualViewport?.removeEventListener('scroll', onViewportResize);
});
const sticky = ref(new Set());
const MOD_KEYS = [
    ['ControlLeft', 'Ctrl'],
    ['AltLeft', 'Alt'],
    ['ShiftLeft', 'Shift'],
    ['MetaLeft', 'Win']
];
const FN_KEYS = [
    ['Escape', 'Esc'], ['Tab', 'Tab'], ['ArrowLeft', '←'], ['ArrowUp', '↑'], ['ArrowDown', '↓'], ['ArrowRight', '→'],
    ['Delete', 'Del'], ['Home', 'Home'], ['End', 'End'], ['PageUp', 'PgUp'], ['PageDown', 'PgDn'],
    ...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `F${i + 1}`])
];
function openKeyboard() {
    keysBar.value = true;
    keyboardInput.value?.focus();
}
function toggleSticky(code) {
    const next = new Set(sticky.value);
    next.has(code) ? next.delete(code) : next.add(code);
    sticky.value = next;
}
/** 发一个键（带上粘住的修饰键），发完修饰键自动松开 */
// ---------- 命令行 AI 助手（uTools 自带 AI：只解释和建议，命令由用户自己看过后执行） ----------
const aiBusy = ref(false);
const aiAnswer = ref('');
const aiError = ref('');
const aiParts = computed(() => {
    // 把回答拆成文字段和代码块（代码块可一键填入命令框）
    const out = [];
    const re = /```[\w-]*\n?([\s\S]*?)```/g;
    let last = 0;
    let m;
    while ((m = re.exec(aiAnswer.value))) {
        if (m.index > last) out.push({ code: false, text: aiAnswer.value.slice(last, m.index).trim() });
        out.push({ code: true, text: m[1].trim() });
        last = re.lastIndex;
    }
    if (last < aiAnswer.value.length) out.push({ code: false, text: aiAnswer.value.slice(last).trim() });
    return out.filter((p) => p.text);
});
async function aiExplain() {
    if (!props.askAi || aiBusy.value) return;
    const output = String(state.value.shell.output || '').slice(-4000);
    if (!output.trim()) return;
    aiBusy.value = true;
    aiError.value = '';
    aiAnswer.value = '';
    const os = state.value.platform === 'darwin' ? 'macOS' : state.value.platform === 'linux' ? 'Linux' : 'Windows';
    const en = locale.value === 'en';
    const system = en
        ? `You are an IT support assistant. The user is remotely viewing a command line on another ${os} computer. Explain briefly what the output means (errors, causes) and suggest the next commands to run, each in its own code block. Never invent output. Be concise.`
        : `你是电脑运维助手。用户正在远程查看另一台 ${os} 电脑的命令行。请用中文简要解释输出的含义（报错、原因），并给出下一步可以执行的命令，每条命令单独放在代码块里。不要编造输出，回答简洁。`;
    try {
        aiAnswer.value = (await props.askAi([{ role: 'system', content: system }, { role: 'user', content: (en ? 'Command line output:\n' : '命令行输出：\n') + output }])) || tr('AI 没有给出回答');
    } catch (error) {
        aiError.value = tr(error.message || 'AI 调用失败');
    } finally {
        aiBusy.value = false;
    }
}
function sendKey(code) {
    if (!connected.value || viewOnly.value) return;
    input?.sendShortcut([...sticky.value, code]);
    sticky.value = new Set();
}
function onKeyboardInput(event) {
    const value = event.target.value;
    if (value && !event.isComposing) {
        // 粘住了 Ctrl 等修饰键时，输入的单个字母 / 数字按组合键发送（如 Ctrl+C）
        if (sticky.value.size && /^[a-z0-9]$/i.test(value)) sendKey(/\d/.test(value) ? `Digit${value}` : `Key${value.toUpperCase()}`);
        else props.remote.sendText(value);
        event.target.value = '';
    }
}
function onKeyboardBeforeInput(event) {
    // 安卓输入法：空输入框里按退格，keydown 常给不出 Backspace（key=Unidentified），这里兜底
    if (event.inputType === 'deleteContentBackward' && !event.target.value) {
        event.preventDefault();
        input?.sendShortcut(['Backspace']);
    }
}
function onKeyboardKey(event) {
    if ((event.key === 'Backspace' || event.keyCode === 8) && !event.target.value) {
        event.preventDefault();
        input?.sendShortcut(['Backspace']);
    }
    else if (event.key === 'Enter') {
        event.preventDefault();
        input?.sendShortcut(['Enter']);
    }
}

// 悬浮球拖动（风格 C）
const ball = ref({ x: null, y: 16 });
let ballMoved = false; // 用户拖过悬浮球：之后不再自动摆放
/** 悬浮球默认位置：手机竖屏放右下（画面下方的黑边里），其他情况右上 */
function placeBall() {
    if (ballMoved || typeof window === 'undefined') return;
    const inset = safeInsets();
    ball.value = { x: null, y: portraitSheet.value ? Math.max(16, window.innerHeight - 52 - 28 - inset.bottom) : 16 };
}
watch(portraitSheet, () => nextTick(placeBall), { immediate: true });
// 转屏、窗口变小时把拖过的悬浮球拉回可见范围
// ---------- 手机滚轮条 ----------
// ---------- 手机竖屏的鼠标左右键 ----------
const heldButtons = ref(new Set());
function mouseKey(button, down, event) {
    const held = heldButtons.value.has(button);
    if (down === held) return;
    if (down) event?.currentTarget?.setPointerCapture?.(event.pointerId); // 手指滑出按钮也能收到抬起
    const next = new Set(heldButtons.value);
    down ? next.add(button) : next.delete(button);
    heldButtons.value = next;
    props.remote.sendInput([[down ? 'd' : 'u', button]]);
    if (down) navigator.vibrate?.(10);
}
// 面板打开、换方式、断开时按钮消失：按住的键要抬起，免得对方一直按着
watch(() => connected.value && portraitSheet.value && touchMode.value === 'trackpad' && !viewOnly.value && !menuOpen.value && !panel.value, (on) => {
    if (!on) for (const b of [...heldButtons.value]) mouseKey(b, false);
});
const wheelDrag = ref(false);
let wheelY = 0;
function wheelStart(event) {
    wheelDrag.value = true;
    wheelY = event.clientY;
    event.currentTarget.setPointerCapture?.(event.pointerId);
}
function wheelMove(event) {
    if (!wheelDrag.value) return;
    const dy = event.clientY - wheelY;
    if (Math.abs(dy) < 4) return;
    wheelY = event.clientY;
    const speed = viewPrefs.wheelSpeed || 1;
    const dir = viewPrefs.invertWheel ? -1 : 1; // 与“键鼠设置”里的滚轮方向、速度一致
    props.remote.sendInput([['w', 0, Math.round(-dy * 4 * speed * dir)]]); // 手指往上推 = 页面往下走（与触屏滚动习惯一致）
}
function wheelEnd() {
    wheelDrag.value = false;
}
const ballIdle = ref(false);
let ballIdleTimer = null;
function wakeBall() {
    ballIdle.value = false;
    clearTimeout(ballIdleTimer);
    ballIdleTimer = setTimeout(() => (ballIdle.value = true), 3000);
}
watch(menuOpen, (open) => !open && wakeBall());
watch(connected, (on) => on && wakeBall());
// 手机竖着看横向的电脑画面只占中间一条：第一次连上时提示一次可以横过来（之后不再打扰）
watch(connected, (on) => {
    if (!on || !props.touch || window.innerHeight <= window.innerWidth) return;
    try {
        if (localStorage.getItem('uremote.rotateTip')) return;
        localStorage.setItem('uremote.rotateTip', '1');
    } catch {
        return;
    }
    setTimeout(() => connected.value && window.innerHeight > window.innerWidth && props.remote.notify?.('把手机横过来，画面会更大', 4000), 1500);
});
onMounted(wakeBall);
onBeforeUnmount(() => clearTimeout(ballIdleTimer));
/** 刘海 / 状态栏 / 圆角的安全区（iPhone 全屏 PWA 下悬浮球不能落进去） */
function safeInsets() {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe);
    const out = { top: parseFloat(cs.paddingTop) || 0, right: parseFloat(cs.paddingRight) || 0, bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0 };
    probe.remove();
    return out;
}
function clampBall() {
    const b = ball.value;
    const inset = safeInsets();
    const x = b.x == null ? null : Math.min(window.innerWidth - 52 - inset.right, Math.max(4 + inset.left, b.x));
    const y = Math.min(window.innerHeight - 52 - inset.bottom, Math.max(4 + inset.top, b.y));
    if (x !== b.x || y !== b.y) ball.value = { x, y };
}
const onBallResize = () => (ballMoved ? clampBall() : placeBall()); // 没拖过：按新尺寸放回默认位置（软键盘收起后回到右下角）
window.addEventListener('resize', onBallResize);
onBeforeUnmount(() => window.removeEventListener('resize', onBallResize));
function dragBall(event) {
    const startX = event.clientX;
    const startY = event.clientY;
    const origin = { x: ball.value.x ?? window.innerWidth - 64, y: ball.value.y };
    let moved = false;
    const move = (e) => {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) > 4) moved = ballMoved = true;
        ball.value = { x: Math.min(window.innerWidth - 52, Math.max(4, origin.x + e.clientX - startX)), y: Math.min(window.innerHeight - 52, Math.max(4, origin.y + e.clientY - startY)) };
    };
    const up = (e) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        if (!moved && e.type === 'pointerup') {
            menuOpen.value = !menuOpen.value;
            // 触屏：抬起手指后浏览器还会补发一次点击，落在刚弹出的菜单上（球在下方时正好压着菜单格子）就会误点一项：吞掉这次点击
            if (e.pointerType !== 'mouse') {
                const kill = (ev) => {
                    if (!ev.target?.closest?.('.sheet, .menu')) return; // 只拦落在刚弹出菜单上的那次
                    ev.stopPropagation();
                    ev.preventDefault();
                };
                window.addEventListener('click', kill, { capture: true, once: true });
                setTimeout(() => window.removeEventListener('click', kill, true), 400);
            }
        }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
}
</script>

<template>
    <div ref="root" class="remote" :class="{ mini, 'sheet-mode': sheetMode, portrait: portraitSheet, 'fm-docked': fmInline && fmDocked }" :style="fmInline && fmDocked ? { '--fmw': fmWidth + 'px' } : null" :data-style="uiStyle" @mousemove="onMouseMove" @mouseleave="edgeVec = [0, 0]" @dragover="onDragOver" @dragleave="dragging = false" @drop="onDrop">
        <div class="stage" :class="{ scroll: viewMode === 'original' }" :style="fmInline && fmDocked ? { right: fmWidth + 'px' } : null" @scroll="annotating && resizeInk()">
        <svg v-if="viewPrefs.sharpen" class="filter-defs" aria-hidden="true"><filter id="ur-sharpen" color-interpolation-filters="sRGB"><feConvolveMatrix order="3" preserveAlpha="true" kernelMatrix="0 -0.5 0 -0.5 3 -0.5 0 -0.5 0" /></filter></svg>
        <video ref="video" class="screen" :class="[{ fill: viewMode === 'fill' || viewMode === 'original', original: viewMode === 'original', sharp: viewPrefs.sharpen }, 'cursor-' + (viewOnly ? 'default' : cursorMode)]" :style="splitStyle || originalStyle || videoStyle" autoplay playsinline muted @resize="onVideoResize" @loadedmetadata="onVideoResize"></video>
        </div>
        <button v-if="connected && state.unread && panel !== 'chat'" class="chat-chip" @click="togglePanel('chat')">{{ tr('对方：') }}{{ state.chat[state.chat.length - 1]?.text }}</button>
        <template v-if="annotating && connected">
            <canvas ref="inkCanvas" class="ink" :class="{ text: inkTool === 'text' }" @pointerdown.prevent="inkDown" @pointermove="inkMove" @pointerup="inkUp" @pointercancel="inkUp"></canvas>
            <input
                v-if="textDraft"
                ref="textInput"
                v-model="textDraft.value"
                class="ink-text"
                :maxlength="INK_TEXT_MAX"
                :style="{ left: textDraft.left + 'px', top: textDraft.top + 'px', color: inkColor }"
                :placeholder="tr('输入文字，回车放置')"
                @keydown.enter="onTextEnter"
                @keydown.esc.stop.prevent="textDraft = null"
                @blur="commitText"
            />
            <div class="ink-bar">
                <button v-for="t in INK_TOOLS" :key="t[0]" class="tb" :class="{ on: inkTool === t[0] }" @click="inkTool = t[0]">{{ tr(t[1]) }}</button>
                <span class="sep"></span>
                <button v-for="c in INK" :key="c" class="ink-color" :class="{ on: inkColor === c }" :style="{ background: c }" @click="inkColor = c"></button>
                <span class="sep"></span>
                <button class="tb" @click="inkUndo">{{ tr('撤销') }}</button>
                <button class="tb" @click="inkClear">{{ tr('清除') }}</button>
                <button class="tb end" @click="stopAnnotate">{{ tr('退出标注') }}</button>
            </div>
        </template>
        <button v-if="state.sharing && connected" class="rec-chip share-chip" @click="remote.stopShare()">{{ tr('● 键鼠共享中：鼠标移到屏幕') }}{{ SHARE_EDGES.find((e) => e[0] === state.sharing)?.[1] }}{{ tr('进入对方电脑 · 点击结束') }}</button>
        <div v-if="state.watermark && connected" class="watermark" aria-hidden="true">
            <span v-for="n in 24" :key="n">{{ state.watermark }} · {{ watermarkTime }}</span>
        </div>
        <div v-if="gameMode && connected" class="game-chip">{{ tr('游戏模式 · 按 Esc 退出') }}</div>
        <button v-if="zoom.scale > 1 && connected" class="zoom-chip" @click="resetZoom">{{ zoom.scale.toFixed(1) }}{{ tr('× · 还原') }}</button>
        <input ref="fileInput" type="file" multiple hidden @change="onPicked" />
        <input ref="printInput" type="file" multiple hidden :accept="PRINT_ACCEPT" @change="onPrintPicked" />
        <input ref="folderInput" type="file" webkitdirectory multiple hidden @change="onPicked" />
        <div v-if="dragging" class="drop">{{ tr('松开鼠标，把文件发送到对方电脑') }}</div>

        <div v-if="state.waitingRestart" class="overlay">
            <div class="status-card">
                <div class="spinner"></div>
                <div class="status-title">{{ tr('对方电脑正在重启') }}</div>
                <div class="status-text">{{ tr('开机并启动 uTools 后会自动重新连接') }}</div>
                <button class="btn" @click="remote.cancelWaitRestart(); emit('close')">{{ tr('不等了') }}</button>
            </div>
        </div>
        <!-- 连接过程与失败提示 -->
        <div v-if="!connected && !state.waitingRestart" class="overlay">
            <div class="status-card">
                <div v-if="state.stage === 'failed' || state.stage === 'ended'" class="status-icon"><Icon :name="state.stage === 'failed' ? 'alert' : 'check'" size="22" /></div>
                <div v-else-if="state.stage === 'totp'" class="status-icon"><Icon name="lock" size="22" /></div>
                <div v-else class="spinner"></div>
                <div class="status-title">{{ state.stage === 'failed' ? tr('连接失败') : state.stage === 'ended' ? tr('远程已结束') : title || tr('正在连接') }}</div>
                <div class="status-text">{{ tr(state.message) }}</div>
                <div v-if="(state.stage === 'failed' || state.stage === 'ended') && state.summary" class="summary">{{ tr('本次远程') }} {{ tr(durationText(state.summary.ms)) }} {{ tr('· 接收') }} {{ formatBytes(state.summary.bytes) }}<template v-if="state.summary.routes.length"> · {{ state.summary.routes.map((r) => ROUTE_TEXT[r] || r).join(' → ') }}</template></div>
                <form v-if="state.stage === 'totp'" class="totp-form" @submit.prevent="submitTotp">
                    <input ref="totpInput" v-model="totpCode" class="input totp-input mono" inputmode="numeric" autocomplete="one-time-code" maxlength="7" :placeholder="tr('6 位动态码')" />
                    <button class="btn primary" :disabled="totpCode.replace(/\D/g, '').length !== 6">{{ tr('验证') }}</button>
                </form>
                <!-- 和密码有关的失败（快捷入口没带密码、密码错误、对方没开无密码请求）：直接在这里输入密码重连，不用回首页 -->
                <form v-if="needsPassword" class="retry-pwd" @submit.prevent="retryWithPassword">
                    <PasswordInput v-model="retryPwd" class="input" :placeholder="tr('输入对方的密码')" autofocus />
                    <button class="btn primary" :disabled="!retryPwd.trim()">{{ tr('连接') }}</button>
                </form>
                <div v-if="state.stage !== 'failed' && state.stage !== 'ended'" class="row">
                    <button class="btn" @click="emit('close')">{{ tr('取消') }}</button>
                </div>
                <div v-if="state.stage === 'failed' || state.stage === 'ended'" class="row">
                    <button v-if="state.canRetry && (!needsPassword || canRequestAgain)" class="btn" :class="{ primary: !needsPassword }" @click="remote.reconnect()">{{ canRequestAgain ? tr('再次请求') : tr('重新连接') }}</button>
                    <button class="btn" :class="{ primary: !state.canRetry }" @click="emit('close')">{{ tr('关闭') }}</button>
                </div>
            </div>
        </div>

        <button v-if="needTap && connected" class="tap-play" @click="tryPlay">{{ tr('轻点这里显示画面') }}</button>
        <div v-if="state.notice" class="notice">{{ tr(state.notice) }}</div>
        <div v-if="state.peers && connected && !mini && !sheetMode" class="peers-chip" :title="tr(state.peers === 1 ? '同一台电脑上另有 1 人在远程' : '同一台电脑上另有 {n} 人在远程', { n: state.peers })"><Icon name="monitor" size="13" />{{ tr(state.peers === 1 ? '另有 1 人在远程' : '另有 {n} 人在远程', { n: state.peers }) }}</div>
        <div v-if="state.secureDesktop && connected" class="secure-tip"><Icon name="lock" size="16" /><span>{{ tr('对方正在 UAC 确认框或锁屏界面，远程暂时看不到、也操作不了，请让对方本人处理') }}</span></div>
        <button v-if="state.privacy" class="rec-chip privacy-chip" @click="remote.setPrivacy(false)">{{ tr('● 隐私屏已开启 · 点击关闭') }}</button>
        <div v-else-if="showPrivacyHint" class="privacy-hint">
            <span>{{ tr('被控端防窥（隐私屏）未设置，对方电脑旁的人能看到你的操作') }}</span>
            <button class="ph-go" @click="goPrivacySetting">{{ tr('去设置') }}</button>
            <button class="ph-x" :title="tr('不再提示')" @click="viewPrefs.privacyHint = false">{{ tr('不再提示') }}</button>
            <button class="ph-x" :aria-label="tr('关闭')" @click="privacyHintClosed = true">×</button>
        </div>
        <button v-if="state.casting" class="rec-chip cast-chip" @click="remote.stopCast()">{{ tr('● 正在投屏 · 点击停止') }}</button>
        <button v-if="state.camera === 'on'" class="rec-chip cam-chip" @click="remote.camera(false)">{{ tr('● 正在看对方摄像头（不能操作） · 点击关闭') }}</button>
        <div v-if="state.voice" class="rec-chip voice-chip"><span>{{ tr('语音通话中') }}{{ state.voice.peerMic ? '' : tr('（等待对方开麦）') }}</span><button class="vc-btn" :title="state.voice.muted ? tr('取消静音') : tr('静音我的麦克风')" @click="remote.toggleMute()"><Icon :name="state.voice.muted ? 'mic-off' : 'mic'" size="14" />{{ state.voice.muted ? tr('已静音') : tr('静音') }}</button><button class="vc-btn" :title="tr('挂断语音')" @click="remote.stopVoice()"><Icon name="phone-off" size="14" />{{ tr('挂断') }}</button></div>
        <button v-if="state.recording" class="rec-chip" @click="toggleRecording">{{ tr('● 录制中') }} {{ tr(recordText) }} {{ tr('· 点击停止') }}</button>
        <div v-if="viewOnly && connected" class="view-only">
            <template v-if="watching && state.mode === 'full' && state.perms?.input !== false">{{ tr('观看模式：鼠标键盘不会操作对方电脑') }} <button class="vo-btn" @click="watching = false">{{ tr('切换为控制') }}</button></template>
            <template v-else>{{ state.mode === 'view' ? tr('仅查看模式：对方只允许你查看屏幕') : tr('对方没有允许你控制鼠标和键盘') }}</template>
        </div>
        <div v-if="state.stage === 'reconnecting'" class="recovering"><span class="spinner small"></span>{{ tr('网络不稳定，正在恢复连接…') }}</div>
        <button v-if="connected && panel !== 'files' && !fmOpen && (activeTransfers.length || incoming)" class="xfer-chip" :style="chipPos ? { left: chipPos.x + 'px', bottom: chipPos.y + 'px' } : null" :title="tr('点击查看传输；按住可拖动位置')" @pointerdown="dragChip" @click="chipDragged ? (chipDragged = false) : openTransfer()">
            {{ activeTransfers.length ? tr('传输中 {n} 个文件 · {p}%', { n: activeTransfers.length, p: percent(activeTransfers[0]) }) : tr('收到新文件，点击查看') }}
        </button>

        <div v-if="mini" class="mini-ctl">
            <label class="mini-op" :title="tr('小窗不透明度')"><Icon name="mini" size="14" /><input type="range" min="0.3" max="1" step="0.05" :value="miniOpacity" @input="setMiniOpacity($event.target.value)" /></label>
            <button class="mini-restore" :title="tr('还原窗口')" @click="toggleMini">{{ tr('还原') }}</button>
        </div>

        <!-- 风格 A：顶部横条 -->
        <!-- 工具条收起后在顶部留一个小把手：知道它在哪，鼠标碰到就展开 -->
        <div v-if="connected && uiStyle === 'clean' && !showBar && !touch && !mini" class="bar-handle" :title="tr('显示工具条')" @mouseenter="(showBar = true), scheduleHide()"></div>
        <div v-if="connected && uiStyle === 'clean'" class="topbar" :class="{ hidden: !showBar && !touch }">
            <button v-if="showStats" class="route" :class="stats?.route" :title="qualityText ? tr(`${routeText}：${qualityText}（点击查看连接质量）`) : tr('连接质量详情')" @click="togglePanel('quality')"><i class="route-dot"></i>{{ tr(routeText) }}<small v-if="stats?.rttMs != null" :class="rttClass">{{ stats.rttMs }}ms</small></button>
            <span class="sep"></span>
            <button class="tb" :class="{ on: panel === 'view' }" :title="tr('画面：切换屏幕、画质、帧率、显示方式')" @click="togglePanel('view')"><Icon name="monitor" size="15" /><span class="lbl">{{ tr('画面') }}</span><Icon class="dd" name="chevron-down" size="12" /></button>
            <button class="tb" :class="{ on: INPUT_PANELS.includes(panel) }" :title="tr('输入：组合键、发送文字、剪贴板、键鼠设置')" @click="toggleInput"><Icon name="keyboard" size="15" /><span class="lbl">{{ tr('输入') }}</span><Icon class="dd" name="chevron-down" size="12" /></button>
            <button class="tb" :title="tr('传文件')" @click="openTransfer"><Icon name="transfer" size="15" /><span class="lbl">{{ tr('传文件') }}</span><b v-if="activeTransfers.length" class="badge">{{ activeTransfers.length }}</b></button>
            <button class="tb" :title="tr('聊天')" @click="togglePanel('chat')"><Icon name="message" size="15" /><span class="lbl">{{ tr('聊天') }}</span><b v-if="state.unread" class="badge">{{ state.unread }}</b></button>
            <button class="tb" :class="{ on: state.audio }" :title="state.audio ? tr('关闭远程声音') : tr('开启远程声音')" @click="toggleAudio"><Icon :name="state.audio ? 'volume' : 'volume-off'" size="15" /><span class="lbl">{{ tr('声音') }}</span></button>
            <button v-if="state.platform === 'win32' && !viewOnly && state.perms?.input !== false" class="tb" :class="{ on: state.privacy }" :title="state.privacy ? tr('关闭隐私屏') : tr('隐私屏：对方电脑本机屏幕变黑，旁人看不到你的操作，你这边照常')" @click="remote.setPrivacy(!state.privacy)"><Icon name="lock" size="15" /><span class="lbl">{{ tr('隐私屏') }}</span></button>
            <button class="tb" :class="{ rec: state.recording }" :title="tr('更多：截图、录制、文件、命令行、对方电脑')" @click="togglePanel('more')"><Icon name="more" size="15" /><span class="lbl">{{ tr('更多') }}</span><Icon class="dd" name="chevron-down" size="12" /></button>
            <button v-if="touch" class="tb" :title="tr('切换触控方式')" @click="nextTouchMode"><Icon :name="touchMode === 'trackpad' ? 'target' : touchMode === 'direct' ? 'pointer' : 'hand'" size="15" /><span class="lbl">{{ TOUCH_TEXT[touchMode] }}</span></button>
            <button v-if="touch" class="tb" :title="tr('键盘')" :disabled="viewOnly" @click="openKeyboard"><Icon name="keyboard" size="15" /><span class="lbl">{{ tr('键盘') }}</span></button>
            <button v-if="otherSessions.length" class="tb" :title="tr('切换到另一台正在远程的电脑')" @click="togglePanel('sessions')"><Icon name="switch" size="15" /><span class="lbl">{{ tr('切换') }} {{ otherSessions.length }}</span><Icon class="dd" name="chevron-down" size="12" /></button>
            <button v-if="canMini" class="tb" :title="tr('缩成置顶小窗，边看边干别的')" @click="toggleMini"><Icon name="mini" size="15" /><span class="lbl">{{ tr('小窗') }}</span></button>
            <button v-if="canFullscreen" class="tb" :title="tr('全屏')" @click="emit('fullscreen')"><Icon name="maximize" size="15" /><span class="lbl">{{ tr('全屏') }}</span></button>
            <span class="sep"></span>
            <button class="tb pin" :class="{ on: viewPrefs.pinBar }" :title="viewPrefs.pinBar ? tr('取消固定（工具条不用时自动收起）') : tr('固定工具条（不自动收起）')" @click="(viewPrefs.pinBar = !viewPrefs.pinBar), scheduleHide()">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5" /><path d="M9 10.76V6h6v4.76l2 3.24H7z" /><path d="M8 3h8" /></svg>
            </button>
            <button class="tb end" :class="{ armed: disconnectArmed }" :title="tr('断开连接（不会影响对方电脑）')" @click="pressDisconnect"><Icon name="logout" size="15" /><span class="lbl">{{ disconnectArmed ? tr('再点断开') : tr('断开') }}</span></button>
        </div>

        <!-- 风格 B：右侧竖排悬浮条 + 性能信息 -->
        <template v-if="connected && uiStyle === 'console'">
            <div v-if="showStats" class="hud clickable" role="button" :title="tr('查看连接质量、切换画面编码')" @click="togglePanel('quality')"><span class="route" :class="stats?.route"><i class="route-dot"></i>{{ routeText || '—' }}</span><span v-if="qualityText">{{ tr(qualityText) }}</span></div>
            <div class="dock">
                <button class="dk" :class="{ on: panel === 'view' }" :title="tr('画面：切换屏幕、画质、显示方式')" @click="togglePanel('view')"><Icon name="monitor" size="18" /></button>
                <button class="dk" :class="{ on: INPUT_PANELS.includes(panel) }" :title="tr('输入：组合键、发送文字、剪贴板、键鼠设置')" @click="toggleInput"><Icon name="keyboard" size="18" /></button>
                <button class="dk" :title="tr('传文件')" @click="openTransfer"><Icon name="transfer" size="18" /><b v-if="activeTransfers.length" class="badge">{{ activeTransfers.length }}</b></button>
                <button class="dk" :title="tr('聊天')" @click="togglePanel('chat')"><Icon name="message" size="18" /><b v-if="state.unread" class="badge">{{ state.unread }}</b></button>
                <button class="dk" :class="{ on: state.audio }" :title="state.audio ? tr('关闭远程声音') : tr('开启远程声音')" @click="toggleAudio"><Icon :name="state.audio ? 'volume' : 'volume-off'" size="18" /></button>
                <button class="dk" :class="{ rec: state.recording }" :title="tr('更多：截图、录制、系统信息')" @click="togglePanel('more')"><Icon name="more" size="18" /></button>
                <button v-if="touch" class="dk" :title="tr('切换触控模式')" @click="nextTouchMode"><Icon :name="touchMode === 'trackpad' ? 'target' : touchMode === 'direct' ? 'pointer' : 'hand'" size="18" /></button>
                <button v-if="touch" class="dk" :title="tr('键盘')" :disabled="viewOnly" @click="openKeyboard"><Icon name="keyboard" size="18" /></button>
                <button v-if="otherSessions.length" class="dk" :title="`切换到另一台电脑（${otherSessions.length}）`" @click="togglePanel('sessions')"><Icon name="switch" size="18" /></button>
                <button v-if="canMini" class="dk" :title="tr('置顶小窗')" @click="toggleMini"><Icon name="mini" size="18" /></button>
                <button v-if="canFullscreen" class="dk" :title="tr('全屏')" @click="emit('fullscreen')"><Icon name="maximize" size="18" /></button>
                <button class="dk end" :title="disconnectArmed ? tr('再点一次断开') : tr('断开')" :class="{ armed: disconnectArmed }" @click="pressDisconnect"><Icon name="logout" size="18" /></button>
            </div>
        </template>

        <!-- 手机滚轮条：画面右侧一条细竖条，上下拖动 = 鼠标滚轮（不必记双指滚动），平时半透明不挡画面 -->
        <!-- 手机竖屏 + 触控板：画面下方的黑边当触控板用，左下角放鼠标左右键（像笔记本触控板：一指按住左键、另一指移动 = 拖动） -->
        <div v-if="connected && portraitSheet && touchMode === 'trackpad' && !viewOnly && !menuOpen && !panel" class="mouse-keys" :style="touch && keysBar ? { bottom: `calc(${(kbOffset || 0) + 60}px + env(safe-area-inset-bottom))` } : null">
            <button v-for="mb in [[0, '左键'], [2, '右键']]" :key="mb[0]" class="mk" :class="{ on: heldButtons.has(mb[0]) }" @pointerdown.prevent="mouseKey(mb[0], true, $event)" @pointerup="mouseKey(mb[0], false)" @pointercancel="mouseKey(mb[0], false)" @contextmenu.prevent>{{ tr(mb[1]) }}</button>
        </div>
        <KeyPad v-if="touch && keypadOn && connected && !viewOnly" :remote="remote" :active="!panel && !menuOpen" @close="keypadOn = false" />
        <div v-if="connected && touch && viewPrefs.touchWheel && !viewOnly && !menuOpen" class="twheel" :class="{ active: wheelDrag }" :title="tr('上下拖动滚动页面')" @pointerdown.prevent="wheelStart" @pointermove.prevent="wheelMove" @pointerup="wheelEnd" @pointercancel="wheelEnd"><Icon name="chevron-up" size="14" /><i></i><Icon name="chevron-down" size="14" /></div>
        <!-- 风格 C：悬浮球 + 菜单 -->
        <template v-if="connected && uiStyle === 'focus'">
            <div class="ball" :class="{ idle: ballIdle && !menuOpen }" :title="tr('远程工具（可拖动）')" :style="{ left: (ball.x ?? 'auto') + (ball.x != null ? 'px' : ''), right: ball.x == null ? '16px' : 'auto', top: ball.y + 'px' }" @pointerdown.prevent="(wakeBall(), dragBall($event))"><Icon name="grid" size="18" /><span class="ball-lbl">{{ tr('工具') }}</span></div>
            <!-- 手机：底部抽屉（大图标宫格，结束远程单独放底部） -->
            <template v-if="menuOpen && sheetMode">
                <div class="sheet-mask" @pointerdown.self="menuOpen = false"></div>
                <div class="sheet" role="dialog" :aria-label="tr('远程菜单')">
                    <div class="sheet-grip"></div>
                    <div class="sheet-q route" :class="stats?.route"><i class="route-dot"></i>{{ tr(routeText) }}<small v-if="stats?.rttMs != null">{{ stats.rttMs }}ms</small></div>
                    <div class="sheet-grid">
                        <button v-for="it in sheetItems" :key="it.key" class="sheet-it" :class="{ on: it.on }" :disabled="it.disabled" @click="it.run()"><Icon :name="it.icon" size="22" /><span>{{ tr(it.label) }}</span><b v-if="it.badge" class="badge">{{ it.badge }}</b></button>
                    </div>
                    <button class="sheet-end" :class="{ armed: disconnectArmed }" @click="pressDisconnect"><Icon name="logout" size="18" />{{ disconnectArmed ? tr('再点一次结束远程') : tr('结束远程') }}</button>
                </div>
            </template>
            <div v-if="menuOpen && !sheetMode" class="menu" :style="menuStyle">
                <div class="menu-q" :class="stats?.route" role="button" :title="tr('查看连接质量')" @click="(menuOpen = false), togglePanel('quality')">● {{ tr(routeText) }} {{ tr(qualityText) }}</div>
                <button class="mi" @click="togglePanel('view')">{{ tr('画面') }}</button>
                <button class="mi" :disabled="viewOnly" @click="togglePanel('keys')">{{ tr('组合键') }}</button>
                <button class="mi" :disabled="viewOnly" @click="togglePanel('text')">{{ tr('发送文字') }}</button>
                <button class="mi" @click="openTransfer">{{ tr('传文件') }}{{ activeTransfers.length ? `（${activeTransfers.length}）` : '' }}</button>
                <button class="mi" :disabled="viewOnly" @click="togglePanel('clipboard')">{{ tr('剪贴板') }}</button>
                <button class="mi" @click="togglePanel('chat')">{{ tr('聊天') }}{{ state.unread ? `（${state.unread} 条新消息）` : '' }}</button>
                <button class="mi" @click="takeScreenshot">{{ tr('截图') }}</button>
                <button class="mi" @click="toggleRecording">{{ state.recording ? tr('停止录制') : tr('录制画面') }}</button>
                <button class="mi" @click="openInfo">{{ tr('对方电脑信息') }}</button>
                <button class="mi" @click="toggleAudio">{{ state.audio ? tr('关闭远程声音') : tr('开启远程声音') }}</button>
                <button v-if="touch" class="mi" @click="nextTouchMode">{{ tr('触控方式：') }}{{ TOUCH_TEXT[touchMode] }}</button>
                <button v-if="touch" class="mi" :disabled="viewOnly" @click="openKeyboard">{{ tr('键盘') }}</button>
                <button v-if="touch && !sheetMode" class="mi" :disabled="viewOnly" @click="keypadOn = !keypadOn">{{ keypadOn ? tr('收起按键') : tr('游戏按键') }}</button>
                <button v-if="padName" class="mi" :disabled="viewOnly" :title="padName" @click="nextPadTemplate">{{ tr(padLabel) }}</button>
                <button class="mi" @click="togglePanel('more')">{{ tr('更多：文件管理、命令行、投屏…') }}</button>
                <button v-if="otherSessions.length" class="mi" @click="togglePanel('sessions')">{{ tr('切换到另一台电脑（') }}{{ otherSessions.length }}）</button>
                <button v-if="canMini" class="mi" @click="toggleMini">{{ tr('置顶小窗') }}</button>
                <button v-if="canFullscreen" class="mi" @click="emit('fullscreen')">{{ tr('全屏') }}</button>
                <button class="mi end" @click="pressDisconnect">{{ disconnectArmed ? tr('再点一次结束') : tr('结束远程') }}</button>
            </div>
        </template>

        <!-- 面板 -->
        <div v-if="fmInline && fmDocked" class="fm-split" :style="{ right: fmWidth - 3 + 'px' }" :title="tr('拖动调整宽度')" @pointerdown="dragFmSplit"></div>
        <FileManager v-if="fmInline" :class="{ docked: fmDocked }" :style="fmDocked ? { width: fmWidth + 'px' } : null" :remote="remote" :dual="dual" :can-reveal="canReveal" :lock="lock" :percent="percent" :line="transferLine" :can-pop="canDetach" @pop="popFm" @close="fmOpen = false" @reveal="(p) => emit('reveal', p)" />
        <Teleport v-for="sw in splitWins.filter((x) => x.target)" :key="sw.id" :to="sw.target">
            <ScreenCrop :stream="isRef(remote.stream) ? remote.stream.value : remote.stream" :rect="sw.rect" :remote="remote" :win="sw.win" :enabled="() => connected && !viewOnly" :prefs="() => viewPrefs" :cursor="viewOnly ? 'default' : cursorMode === 'remote' ? 'default' : cursorMode" />
        </Teleport>
        <Teleport v-if="fmTarget && fmOpen && connected" :to="fmTarget">
            <FileManager class="popped" :remote="remote" :dual="dual" :can-reveal="canReveal" :lock="lock" :percent="percent" :line="transferLine" popped @dock="dockFm" @close="fmOpen = false" @reveal="(p) => emit('reveal', p)" />
        </Teleport>
        <div v-if="panel" class="panel">
            <div v-if="INPUT_PANELS.includes(panel)" class="tabs">
                <button v-for="t in INPUT_TABS" :key="t[0]" :class="{ on: panel === t[0] }" :disabled="viewOnly && t[0] !== 'inputprefs'" @click="openInput(t[0])">{{ tr(t[1]) }}</button>
            </div>
            <template v-if="panel === 'screens' || panel === 'view'">
                <template v-if="state.screens.length > 1">
                <div class="panel-title">{{ tr('切换屏幕') }}</div>
                <button v-for="s in state.screens.filter((x) => x.kind !== 'window')" :key="s.id" class="mi" :class="{ on: s.id === state.screen }" @click="selectScreen(s.id)">{{ s.name }}<small v-if="s.primary">{{ tr('（主屏）') }}</small><i v-if="s.id === 'all' && lock('multiScreenView')" class="tier">{{ tr(lock('multiScreenView')) }}</i><i v-if="s.id === 'super' && lock('superScreen')" class="tier">{{ tr(lock('superScreen')) }}</i></button>
                <template v-if="state.screens.some((x) => x.kind === 'window')">
                    <button class="win-toggle" :class="{ open: showWindows }" @click="showWindows = !showWindows">
                        <span class="grow">{{ tr('只看某个窗口') }} <small>{{ state.screens.filter((x) => x.kind === 'window').length }} {{ tr('个') }}</small></span>
                        <i v-if="lock('windowShare')" class="tier">{{ tr(lock('windowShare')) }}</i><Icon class="chev" name="chevron-right" size="14" />
                    </button>
                    <button v-if="canMini && String(state.screen || '').startsWith('window:') && videoSize.w" class="btn soft sm fit-btn" :title="tr('把本机远程窗口调成对方那个程序窗口的比例，像在本机打开它一样')" @click="emit('fit', { w: videoSize.w, h: videoSize.h })">{{ tr('窗口贴合画面') }}</button>
                    <div v-if="showWindows || state.screens.some((x) => x.kind === 'window' && x.id === state.screen)" class="win-list">
                        <button v-for="s in state.screens.filter((x) => x.kind === 'window')" :key="s.id" class="win-item" :class="{ on: s.id === state.screen }" :title="s.name" @click="selectScreen(s.id)">
                            <span class="win-ico">{{ winInitial(s.name) }}</span><span class="ellipsis">{{ s.name }}</span>
                        </button>
                    </div>
                </template>
                </template>
                <template v-if="panel === 'view' && canAppWins">
                    <div class="row"><span class="panel-title grow">{{ tr('超级桌面') }}</span><button class="btn soft sm" @click="askWinRects">{{ state.winRects?.length ? tr('刷新') : tr('列出程序窗口') }}</button></div>
                    <p class="hint">{{ tr('把对方的某个程序单独开成本机窗口，像本机程序一样摆放和操作（不增加流量）') }}</p>
                    <p v-if="winAskEmpty && !state.winRects?.length" class="hint">{{ tr('没有找到可单独打开的窗口：对方需要更新到最新版 uRemote，或对方当前屏幕上没有打开的程序窗口') }}</p>
                    <div v-if="state.winRects?.length" class="win-list">
                        <button v-for="w in state.winRects" :key="w.id" class="win-item" :class="{ on: appWins.some((x) => x.id === w.id) }" :title="w.name" @click="appWins.some((x) => x.id === w.id) ? closeAppWindow(appWins.find((x) => x.id === w.id)) : openAppWindow(w)">
                            <span class="win-ico">{{ winInitial(w.name) }}</span><span class="ellipsis grow">{{ w.name }}</span><small>{{ appWins.some((x) => x.id === w.id) ? tr('关闭') : tr('单独打开') }}</small>
                        </button>
                    </div>
                </template>
                <template v-if="panel === 'view'">
                <div class="panel-title">{{ tr('画质') }}</div>
                <div class="presets">
                    <button v-for="p in PRESET_LIST" :key="p[0]" :class="{ on: state.preset === p[0] }" :title="tr(p[2])" @click="p[0] === 'ultra' && !remote.can('ultraQuality') ? null : remote.setPreset(p[0])">{{ tr(p[1]) }}<i v-if="p[0] === 'ultra' && lock('ultraQuality')" class="tier">{{ tr(lock('ultraQuality')) }}</i></button>
                </div>
                <div class="hint pad">{{ tr(PRESET_LIST.find((p) => p[0] === state.preset)?.[2] || '') }}</div>
                <div class="panel-title">{{ tr('显示方式') }}</div>
                <div class="presets">
                    <button v-for="m in VIEW_MODES.filter((v) => !touch || v[0] !== 'original')" :key="m[0]" :class="{ on: viewMode === m[0] }" @click="setView(m[0])">{{ tr(m[1]) }}</button>
                </div>
                <label v-if="canSplit || splitOn" class="check" :title="tr('对方每块屏各开一个窗口（一路连接，不增加流量）；与超级屏不能同时使用')"><input :checked="splitOn" type="checkbox" @change="toggleSplit($event.target.checked)" />{{ tr('每块屏单独窗口（与超级屏互斥）') }}</label>
                <label v-if="plainScreens > 1 && !splitOn" class="check" :title="tr('对方鼠标移到另一块屏时，画面自动跟过去')"><input :checked="viewPrefs.followScreen" type="checkbox" @change="remote.setFollow($event.target.checked)" />{{ tr('跟随鼠标切换屏幕') }}</label>
                <label v-if="plainScreens > 1 && state.platform === 'win32'" class="check" :title="tr('对方切换到另一块屏上的窗口时，画面自动跟过去')"><input :checked="viewPrefs.followFocus" type="checkbox" @change="remote.setFollowFocus($event.target.checked)" />{{ tr('跟随对方当前窗口切换屏幕') }}</label>
                <button class="adv-row" :aria-expanded="viewAdv" @click="viewAdv = !viewAdv"><Icon :name="viewAdv ? 'chevron-down' : 'chevron-right'" size="14" />{{ tr('更多画面设置') }}<small>{{ tr('帧率、流量上限、锐化') }}</small></button>
                <template v-if="viewAdv">
                    <div class="panel-title">{{ tr('帧率上限') }}</div>
                    <div class="presets">
                        <button v-for="f in FPS_OPTIONS" :key="f" :class="{ on: state.fps === f }" @click="remote.setFps(f)">{{ f ? f : tr('自动') }}</button>
                    </div>
                    <div class="panel-title">{{ tr('流量上限') }} <small>{{ tr('（手机流量、按量计费时用）') }}</small></div>
                    <div class="presets">
                        <button v-for="b in BW_OPTIONS" :key="b[0]" :class="{ on: state.bwcap === b[0] }" @click="remote.setBwcap(b[0])">{{ tr(b[1]) }}</button>
                    </div>
                    <label class="check" :title="tr('缩小显示时文字更清楚；只在本机处理，不增加流量')"><input v-model="viewPrefs.sharpen" type="checkbox" />{{ tr('画面锐化（缩小显示时文字更清楚，较耗电）') }}</label>
                    <label v-if="state.platform === 'win32'" class="check privacy-auto" :title="tr('对方电脑本机屏幕变黑，旁人看不到你的操作')"><input v-model="viewPrefs.autoPrivacy" type="checkbox" @change="$event.target.checked && !state.privacy && remote.setPrivacy(true)" />{{ tr('连接后自动开启隐私屏') }}</label>
                    <button v-if="state.platform === 'win32' && !viewOnly && state.perms?.input !== false" class="btn sm" :class="state.privacy ? '' : 'primary'" style="margin-top: 6px" @click="remote.setPrivacy(!state.privacy)">{{ state.privacy ? tr('关闭隐私屏') : tr('现在开启隐私屏') }}</button>
                </template>
                <div class="hint pad dev-prefs">{{ tr('以上设置按这台电脑单独记住，下次连接自动套用') }}<button v-if="devicePrefsSaved" class="link-btn" @click="resetDevicePrefs">{{ tr('恢复默认') }}</button></div>
                <div class="row two">
                    <button class="btn sm grow" @click="remote.refresh(); panel = ''">{{ tr('刷新画面') }}</button>
                    <button class="btn sm grow" @click="togglePanel('quality')">{{ tr('连接质量') }}</button>
                </div>
                </template>
            </template>
            <template v-else-if="panel === 'keys'">
                <div class="key-grid">
                    <button v-for="[name, codes] in shortcuts" :key="name" class="key-btn" @click="sendShortcut(codes)">
                        <span>{{ tr(name.split(' ').slice(1).join(' ')) || tr('按键') }}</span><kbd>{{ name.split(' ')[0] }}</kbd>
                    </button>
                </div>
                <div v-if="state.platform !== 'darwin' && state.platform !== 'linux'" class="hint">{{ tr('Ctrl+Alt+Del 由系统保护，远程软件无法发送；要打开任务管理器，点上面的“任务管理器”即可。') }}</div>
            </template>
            <template v-else-if="panel === 'text'">
                <div class="panel-title">{{ tr('发送到对方当前的输入位置（支持中文）') }}</div>
                <textarea id="ur-text" v-model="textValue" class="input text" rows="3" :placeholder="tr('输入要发送的文字（支持中文）')" @keydown.ctrl.enter="sendText"></textarea>
                <div class="row"><span class="hint grow">{{ tr('Ctrl+Enter 发送') }}</span><button class="btn soft sm" :disabled="!textValue || textValue.length > 500" :title="tr('存成常用文字，以后一点就发（只存在本机；不要存密码）')" @click="saveSnippet">{{ tr('存为常用') }}</button><button class="btn primary sm" @click="sendText">{{ tr('发送') }}</button></div>
                <template v-if="viewPrefs.snippets.length">
                    <div class="panel-title">{{ tr('常用文字') }} <small>{{ tr('点一下直接发送') }}</small></div>
                    <div class="snippets">
                        <span v-for="(t, i) in viewPrefs.snippets" :key="i" class="snip"><button class="snip-send" :title="t" @click="sendSnippet(t)">{{ t.length > 24 ? t.slice(0, 24) + '…' : t }}</button><button class="snip-del" :aria-label="tr('删除')" :title="tr('删除这条常用文字')" @click="viewPrefs.snippets.splice(i, 1)"><Icon name="x" size="12" /></button></span>
                    </div>
                </template>
            </template>
            <template v-else-if="panel === 'inputprefs'">
                <template v-if="!touch">
                    <label class="check"><input v-model="viewPrefs.invertWheel" type="checkbox" />{{ tr('反转滚轮方向') }}</label>
                    <label v-if="state.platform === 'darwin' && !localMac" class="check" :title="tr('Ctrl+C / V / A 等在 Mac 上直接生效；需要真正的 Control 键（如终端里的 Ctrl+C）时关掉')"><input v-model="viewPrefs.macCtrlCmd" type="checkbox" />{{ tr('Ctrl 当 Command 用') }}</label>
                    <label class="check"><input v-model="viewPrefs.swapButtons" type="checkbox" />{{ tr('交换左右键') }}</label>
                    <div class="row field-inline"><span class="hint">{{ tr('滚轮速度') }}</span>
                        <div class="presets"><button v-for="sp in SPEEDS" :key="'w' + sp[0]" :class="{ on: (viewPrefs.wheelSpeed || 1) === sp[0] }" @click="viewPrefs.wheelSpeed = sp[0]">{{ tr(sp[1]) }}</button></div>
                    </div>
                    <div v-if="state.platform === 'win32'" class="row field-inline"><span class="hint">{{ tr('游戏模式灵敏度') }}</span>
                        <div class="presets"><button v-for="sp in SPEEDS" :key="'r' + sp[0]" :class="{ on: (viewPrefs.relSpeed || 1) === sp[0] }" @click="viewPrefs.relSpeed = sp[0]">{{ tr(sp[1]) }}</button></div>
                    </div>
                    <div class="row field-inline"><span class="hint">{{ tr('本机光标') }}</span>
                        <div class="presets"><button v-for="c in [['remote', tr('跟随对方')], ['default', tr('箭头')], ['dot', tr('小圆点')]]" :key="c[0]" :class="{ on: (['default', 'dot'].includes(viewPrefs.cursor) ? viewPrefs.cursor : 'remote') === c[0] }" :title="c[0] === 'remote' ? tr('在本机按对方的光标样子画（跟手，推荐）；对方需要是 Windows 且已更新') : ''" @click="viewPrefs.cursor = c[0]">{{ tr(c[1]) }}</button></div>
                    </div>
                    <div v-if="state.platform === 'win32'" class="tiles one"><button class="tile" :disabled="viewOnly" @click="startGameMode">{{ tr('游戏模式') }}<small>{{ tr('鼠标锁定在画面里、相对移动，适合 3D 软件和游戏；按 Esc 退出') }}</small><i v-if="lock('relativeMouse')" class="tier">{{ tr(lock('relativeMouse')) }}</i></button></div>
                    <div v-if="remote.hasShare" class="tiles one">
                        <button class="tile" :disabled="viewOnly" @click="startShare(viewPrefs.shareEdge || 'right')">{{ tr('键鼠共享') }}<small>{{ tr('对方电脑就在旁边时：远程窗口缩成屏幕边缘的细条，鼠标移过去就能操作对方，移回来回到本机') }}</small><i v-if="lock('sharedInput')" class="tier">{{ tr(lock('sharedInput')) }}</i></button>
                    </div>
                    <div v-if="remote.hasShare" class="row field-inline"><span class="hint">{{ tr('对方电脑在本机的') }}</span>
                        <div class="presets"><button v-for="e in SHARE_EDGES" :key="e[0]" :class="{ on: (viewPrefs.shareEdge || 'right') === e[0] }" @click="viewPrefs.shareEdge = e[0]">{{ tr(e[1]) }}</button></div>
                    </div>
                    <div class="panel-title" :title="tr('这些组合键由本机处理，不会发给对方')">{{ tr('本地快捷键：') }}<b class="kmods">Ctrl+Alt+Shift</b> {{ tr('+ 字母，只在本机生效') }}</div>
                    <div class="keys-help">
                        <span><kbd>F</kbd>{{ tr('全屏') }}</span><span><kbd>M</kbd>{{ tr('打开菜单') }}</span>
                        <span><kbd>S</kbd>{{ tr('截图') }}</span><span><kbd>R</kbd>{{ tr('开始 / 停止录制') }}</span>
                        <span><kbd>C</kbd>{{ tr('聊天') }}</span><span><kbd>G</kbd>{{ tr('游戏模式') }}</span>
                        <span><kbd>N</kbd>{{ tr('下一块屏幕') }}</span>
                        <span v-if="remote.hasShare"><kbd>Q</kbd>{{ tr('开关键鼠共享') }}</span>
                    </div>
                </template>
                <template v-else>
                    <div class="panel-title">{{ tr('触控板速度') }}</div>
                    <div class="presets">
                        <button v-for="sp in TRACKPAD_SPEEDS" :key="sp[0]" :class="{ on: viewPrefs.trackpadSpeed === sp[0] }" @click="viewPrefs.trackpadSpeed = sp[0]">{{ tr(sp[1]) }}</button>
                    </div>
                    <label class="check"><input v-model="viewPrefs.touchWheel" type="checkbox" />{{ tr('画面右侧显示滚轮条（上下拖动滚动页面）') }}</label>
                </template>
                <div v-if="mics.length > 1" class="row field-inline"><span class="hint">{{ tr('通话麦克风') }}</span>
                    <select v-model="viewPrefs.micId" class="input mic-sel" :title="tr('语音通话使用的麦克风（下次开麦生效）')">
                        <option value="">{{ tr('系统默认') }}</option>
                        <option v-for="(m, i) in mics" :key="m.deviceId" :value="m.deviceId">{{ m.label || tr('麦克风 {n}', { n: i + 1 }) }}</option>
                    </select>
                </div>
            </template>
            <template v-else-if="panel === 'files'">
                <div class="panel-title">{{ tr('文件传输') }}</div>
                <div class="row">
                    <button class="btn primary sm grow" :disabled="viewOnly" @click="pickFiles">{{ tr('发送文件') }}</button>
                    <button v-if="!touch" class="btn sm grow" :disabled="viewOnly" @click="pickFolder">{{ tr('发送文件夹') }}</button>
                    <button v-if="remote.printFiles" class="btn sm grow" :disabled="viewOnly" :title="tr('选择文件，直接用对方电脑的默认打印机打印（支持 PDF、文本和图片；Office 文档请先另存为 PDF）')" @click="printInput?.click()">{{ tr('远程打印') }}</button>
                </div>
                <div class="hint pad">{{ viewOnly ? tr('仅查看模式下不能发送文件，对方仍可发文件给你') : touch ? tr('对方发来的文件会自动下载到本机') : tr('也可以直接把文件拖到画面上；对方发来的文件会保存到下载目录') }}</div>
                <div v-for="t in visibleTransfers" :key="t.id" class="xfer">
                    <div class="row"><span class="dir">{{ t.dir === 'out' ? '↑' : '↓' }}</span><span class="grow ellipsis name" :title="t.rel ? `${t.rel}/${t.name}` : t.name">{{ t.rel ? `${t.rel}/` : '' }}{{ tr(t.name) }}</span>
                        <button v-if="(t.state === 'sending' || t.state === 'receiving') && remote.holdFile" class="btn ghost sm" @click="remote.holdFile(t.id, !t.held)">{{ t.held ? tr('继续') : tr('暂停') }}</button>
                        <button v-if="['queued', 'waiting', 'sending', 'receiving'].includes(t.state)" class="btn ghost sm" @click="remote.cancelFile(t.id)">{{ tr('取消') }}</button>
                        <button v-else-if="(t.state === 'failed' || t.state === 'canceled' || t.state === 'paused') && t.dir === 'out' && remote.canRetryFile?.(t.id)" class="btn ghost sm" @click="remote.retryFile(t.id)">{{ t.state === 'paused' ? tr('继续') : tr('重试') }}</button>
                        <button v-else-if="t.state === 'done' && t.result?.path && canReveal" class="btn ghost sm" @click="emit('reveal', t.result.path)">{{ tr('打开位置') }}</button>
                    </div>
                    <div class="bar-track"><i :class="t.state" :style="{ width: percent(t) + '%' }"></i></div>
                    <div class="hint" :class="{ err: t.state === 'failed' }">{{ tr(transferLine(t)) }}</div>
                </div>
                <button v-if="transfers.length > activeTransfers.length" class="btn ghost sm" @click="remote.clearFiles()">{{ tr('清除已结束的记录') }}</button>
            </template>
            <template v-else-if="panel === 'more'">
                <div class="tabs">
                    <button v-for="t in MORE_TABS" :key="t[0]" :class="{ on: moreTab === t[0] }" @click="moreTab = t[0]">{{ tr(t[1]) }}</button>
                </div>
                <template v-if="moreTab === 'tools'">
                    <div class="tiles">
                        <button v-if="!sheetMode" class="tile" @click="takeScreenshot(); panel = ''">{{ tr('截图') }}<small>{{ tr('保存并复制到剪贴板') }}</small><i v-if="lock('screenshot')" class="tier">{{ tr(lock('screenshot')) }}</i></button>
                        <button v-if="!sheetMode" class="tile" :class="{ rec: state.recording }" @click="toggleRecording(); panel = ''">{{ state.recording ? tr('停止录制') : tr('录制') }}<small>{{ state.recording ? tr('保存录像') : tr('录下远程画面') }}</small><i v-if="lock('screenshotRecord')" class="tier">{{ tr(lock('screenshotRecord')) }}</i></button>
                        <button class="tile" :disabled="viewOnly" @click="openFiles">{{ tr('文件管理') }}<small>{{ tr('浏览对方的文件、上传下载') }}</small><i v-if="lock('fileManager')" class="tier">{{ tr(lock('fileManager')) }}</i></button>
                        <button v-if="!touch || !phone" class="tile" :disabled="viewOnly" @click="startAnnotate">{{ tr('白板标注') }}<small>{{ tr('画笔、箭头、文字、激光笔') }}</small><i v-if="lock('annotation')" class="tier">{{ tr(lock('annotation')) }}</i></button>
                        <button class="tile" :class="{ rec: state.voice }" @click="(state.voice ? remote.stopVoice() : remote.startVoice()), (panel = '')">{{ state.voice ? tr('挂断语音') : tr('语音通话') }}<small>{{ tr('和对方说话') }}</small><i v-if="lock('voiceCall')" class="tier">{{ tr(lock('voiceCall')) }}</i></button>
                        <button v-if="canCast" class="tile" :class="{ rec: state.casting }" @click="(state.casting ? remote.stopCast() : remote.startCast()), (panel = '')">{{ state.casting ? tr('停止投屏') : tr('投屏') }}<small>{{ tr('把我的画面给对方看') }}</small><i v-if="lock('castScreen')" class="tier">{{ tr(lock('castScreen')) }}</i></button>
                        <button class="tile" :class="{ rec: state.camera === 'on' }" :disabled="viewOnly || state.camera === 'pending'" @click="remote.camera(state.camera !== 'on'), (panel = '')">{{ state.camera === 'on' ? tr('关摄像头') : tr('远程摄像头') }}<small>{{ state.camera === 'pending' ? tr('等待对方允许…') : tr('点了之后对方要确认') }}</small><i v-if="lock('remoteCamera')" class="tier">{{ tr(lock('remoteCamera')) }}</i></button>
                        <button class="tile" :disabled="viewOnly || state.perms?.shell === false" @click="openShell">{{ tr('命令行') }}<small>{{ state.perms?.shell === false ? tr('对方没有开放这项权限') : tr('在对方电脑执行命令') }}</small><i v-if="lock('remoteShell')" class="tier">{{ tr(lock('remoteShell')) }}</i></button>
                        <button class="tile" :disabled="viewOnly || state.perms?.shell === false" @click="openTasks">{{ tr('任务管理器') }}<small>{{ state.perms?.shell === false ? tr('对方没有开放这项权限') : tr('查看、结束进程') }}</small><i v-if="lock('taskManager')" class="tier">{{ tr(lock('taskManager')) }}</i></button>
                        <button v-if="remote.hasTcp" class="tile" :disabled="viewOnly || state.perms?.tunnel === false" @click="togglePanel('tunnel')">{{ tr('端口映射') }}<small>{{ state.perms?.tunnel === false ? tr('对方没有开放这项权限') : tr('访问对方网络的服务') }}</small><i v-if="lock('portForward')" class="tier">{{ tr(lock('portForward')) }}</i></button>
                    </div>
                </template>
                <template v-else-if="moreTab === 'pc'">
                    <template v-if="state.platform === 'win32' && remoteWindows.length">
                        <div class="row"><span class="panel-title grow">{{ tr('对方打开的窗口') }}<small>{{ tr('（点一下切到前台）') }}</small></span><button class="link-btn" @click="remote.refreshWindows()">{{ tr('刷新') }}</button></div>
                        <div class="win-list">
                            <button v-for="w in remoteWindows" :key="w.id" class="win-item rw-item" :disabled="viewOnly" :title="tr('切到前台：') + w.name" @click="(remote.focusWindow(w.id), (panel = ''))"><Icon name="monitor" size="15" /><span class="grow ellipsis">{{ w.name }}</span><small class="rw-go">{{ tr('切到前台') }}</small></button>
                        </div>
                    </template>
                    <template v-if="state.apps?.length">
                        <div class="panel-title">{{ tr('快速打开') }}</div>
                        <div class="launch">
                            <button v-for="a in state.apps.filter((x) => LAUNCH_NAMES[x])" :key="a" :disabled="viewOnly" :title="tr('在对方电脑上打开') + LAUNCH_NAMES[a]" @click="(remote.launch(a), (panel = ''))">{{ LAUNCH_NAMES[a] }}</button>
                        </div>
                    </template>
                    <div class="panel-title">{{ tr('电源') }}</div>
                    <div class="power">
                        <button v-for="p in POWER_ACTIONS" :key="p[0]" :style="p[0] === 'logoff' ? { gridColumn: '3' } : null" :class="{ armed: powerArmed === p[0], risky: p[0] !== 'lock' }" :disabled="viewOnly || (p[0] !== 'lock' && state.perms?.power === false)" :title="p[0] !== 'lock' && state.perms?.power === false ? tr('对方没有允许重启、关机或注销') : ''" @click="pressPower(p[0])">{{ powerArmed === p[0] ? tr('再点确认') : p[1] }}</button>
                    </div>
                    <div class="tiles">
                        <button v-if="remote.canSwitch?.()" class="tile" :disabled="watching" @click="remote.switchSides(); panel = ''">{{ tr('交换控制方向') }}<small>{{ tr('请对方反过来控制本机（对方确认）') }}</small></button>
                        <button v-if="remote.canPair?.()" class="tile" :class="{ on: state.paired }" :disabled="viewOnly || state.paired" @click="remote.pairDevice()">{{ state.paired ? tr('已在我的设备') : tr('加入我的设备') }}<small>{{ state.paired ? tr('首页“我的设备”里可直接看到') : tr('以后在首页直接看到它和在线状态') }}</small></button>
                        <button class="tile" @click="openInfo">{{ tr('电脑信息') }}<small>{{ tr('系统、配置、显示器') }}</small><i v-if="lock('systemInfo')" class="tier">{{ tr(lock('systemInfo')) }}</i></button>
                        <button v-if="state.platform === 'win32'" class="tile" :disabled="viewOnly" @click="openResolution">{{ tr('调整分辨率') }}<small>{{ tr('临时调整，结束恢复') }}</small><i v-if="lock('remoteResolution')" class="tier">{{ tr(lock('remoteResolution')) }}</i></button>
                        <button v-if="state.mode === 'full' && state.perms?.input !== false" class="tile" :class="{ rec: watching }" @click="(watching = !watching), (panel = '')">{{ watching ? tr('切换为控制') : tr('仅观看') }}<small>{{ watching ? tr('恢复鼠标键盘操作') : tr('只看不操作，防止误点') }}</small></button>
                        <button v-if="state.platform === 'win32'" class="tile" :class="{ rec: state.privacy }" :disabled="viewOnly || state.perms?.input === false" @click="remote.setPrivacy(!state.privacy), (panel = '')">{{ state.privacy ? tr('关闭隐私屏') : tr('隐私屏') }}<small>{{ tr('对方屏幕变黑，你照常看') }}</small></button>
                    </div>
                </template>
            </template>
            <template v-else-if="panel === 'sessions'">
                <div class="panel-title">{{ tr('切换到另一台电脑') }}</div>
                <button v-for="s in otherSessions" :key="s.id" class="mi" @click="(emit('switch', s.id), (panel = ''))">{{ s.name }}<small>{{ s.stage === 'connected' ? tr('（已连接）') : s.stage === 'failed' ? tr('（已断开）') : tr('（连接中）') }}</small></button>
            </template>
            <template v-else-if="panel === 'shell' && state.perms?.shell === false">
                <div class="perm-off">
                    <div class="perm-off-icon"><Icon name="lock" size="22" /></div>
                    <b>{{ tr('对方没有允许命令行') }}</b>
                    <p>{{ tr('命令行与任务管理器属于高风险权限，默认不开启。请对方在确认窗口勾选“命令行与任务管理器”，或在 uRemote 设置 → 被控与安全 → 权限与访问控制 中开启后重新连接。') }}</p>
                    <button class="btn sm" @click="panel = ''">{{ tr('关闭') }}</button>
                </div>
            </template>
            <template v-else-if="panel === 'shell'">
                <div class="row"><span class="panel-title grow">{{ tr('对方的命令行') }}</span>
                    <button class="btn soft sm" :title="tr('缩小字号')" :disabled="shellFont <= 11" @click="setShellFont(-1)">A-</button>
                    <button class="btn soft sm" :title="tr('放大字号')" :disabled="shellFont >= 20" @click="setShellFont(1)">A+</button>
                    <button v-if="state.shell.id" class="btn soft sm warn-text" :title="tr('中断正在运行的命令（Ctrl+C）')" @click="remote.shellInterrupt()">{{ tr('中断') }}</button>
                    <button class="btn soft sm" @click="remote.clearShell()">{{ tr('清屏') }}</button>
                    <button v-if="state.shell.id" class="btn soft sm" :title="tr('结束当前命令行（连同其中运行的程序），再开一个新的')" @click="restartShell">{{ tr('结束并重开') }}</button>
                </div>
                <div class="sh-tabs" role="tablist">
                    <span v-for="t in state.shells" :key="t.key" class="sh-tab" :class="{ on: t.key === state.shell.key }" role="tab" :aria-selected="t.key === state.shell.key">
                        <button class="sh-tab-name" @click="remote.shellSwitch(t.key), focusShell()"><i class="sh-dot" :class="{ live: t.id }"></i>{{ tr(t.title) }}</button>
                        <button v-if="state.shells.length > 1 || t.id" class="sh-tab-x" :title="t.id ? tr('关闭（结束其中运行的程序）') : tr('关闭')" @click="remote.shellCloseTab(t.key)"><Icon name="x" size="12" /></button>
                    </span>
                    <button v-if="state.shells.length < 4" class="sh-tab-add" :title="tr('新开一个命令行')" @click="remote.shellNewTab(), focusShell()"><Icon name="plus" size="14" /></button>
                </div>
                <pre ref="shellOut" class="shell-out" :style="{ fontSize: shellFont + 'px' }">{{ state.shell.output || (state.shell.opening ? tr('正在打开…') : '') }}</pre>
                <div v-if="state.shell.error" class="hint pad err">{{ tr(state.shell.error) }}</div>
                <div class="snips">
                    <button v-for="sn in builtinSnippets" :key="sn[1]" class="snip" :title="tr(sn[1])" :disabled="!state.shell.id" @click="useSnippet(sn[1])">{{ tr(sn[0]) }}</button>
                    <span v-for="sn in mySnippets" :key="sn" class="snip mine" :title="sn"><button class="snip-text" :disabled="!state.shell.id" @click="useSnippet(sn)">{{ sn }}</button><button class="snip-x" :title="tr('删除这条收藏')" @click="dropSnippet(sn)">×</button></span>
                    <button class="snip star" :title="tr('把输入框里（或最后执行）的命令收藏起来')" @click="starSnippet"><Icon name="star" size="13" /> {{ tr('收藏') }}</button>
                </div>
                <div class="row shell-in">
                    <span class="mono">&gt;</span>
                    <input id="ur-shell" v-model="shellDraft" class="input mono grow" :disabled="!state.shell.id" :placeholder="tr('输入命令，回车执行（↑↓ 历史）')" autocomplete="off" spellcheck="false" @keydown.enter.prevent="sendShell" @keydown.up.prevent="shellHistory(-1)" @keydown.down.prevent="shellHistory(1)" @keydown.ctrl.exact.c="shellCtrlC" />
                    <button v-if="!state.shell.id && !state.shell.opening" class="btn primary sm" @click="remote.shellOpen()">{{ tr('打开') }}</button>
                </div>
                <div v-if="askAi" class="ai-box">
                    <div class="row"><button class="btn soft sm" :disabled="aiBusy || !state.shell.output" @click="aiExplain"><Icon name="zap" size="13" /> {{ aiBusy ? tr('AI 正在分析…') : tr('AI 帮我看看') }}</button><span class="hint grow">{{ tr('把最近的输出交给 uTools AI 解释、给出下一步建议；不会自动执行任何命令') }}</span><button v-if="aiAnswer || aiError" class="btn ghost sm" @click="(aiAnswer = ''), (aiError = '')">×</button></div>
                    <p v-if="aiError" class="hint err">{{ aiError }}</p>
                    <div v-if="aiAnswer" class="ai-answer">
                        <template v-for="(part, i) in aiParts" :key="i">
                            <div v-if="part.code" class="ai-code"><pre>{{ part.text }}</pre><button class="btn soft sm" :disabled="!state.shell.id" :title="tr('填到命令输入框，看过再按回车执行')" @click="shellDraft = part.text.split('\n')[0]">{{ tr('填入') }}</button></div>
                            <p v-else class="ai-text">{{ part.text }}</p>
                        </template>
                    </div>
                </div>
                <div class="hint pad" :title="tr('简易命令行，不支持 vim、top 等全屏程序；Ctrl+C 或“中断”停止正在运行的程序，个别命令中断不了时点“结束并重开”')">{{ tr('在对方电脑上执行，对方会收到提示 · 不支持 vim、top 等全屏程序 · Ctrl+C 中断') }}</div>
            </template>
            <template v-else-if="panel === 'tasks'">
                <div class="row"><span class="panel-title grow">{{ tr('任务管理器') }}<small v-if="state.procs.total"> {{ tr('· 共') }} {{ state.procs.total }} {{ tr('个进程') }}</small></span>
                    <input v-model="procFilter" class="input sm-input" :placeholder="tr('搜索')" />
                    <button class="btn ghost sm" :disabled="state.procs.loading" @click="remote.procList()">{{ state.procs.loading ? tr('读取中') : tr('刷新') }}</button>
                </div>
                <div v-if="state.procs.error" class="hint pad err">{{ tr(state.procs.error) }}</div>
                <div class="proc-list">
                    <div class="proc head"><span class="grow">{{ tr('名称') }}</span><span class="num">{{ tr('内存') }}</span><span class="num">{{ tr('CPU 时间') }}</span><span class="act"></span></div>
                    <div v-for="p in procRows" :key="p.pid" class="proc">
                        <span class="grow ellipsis" :title="p.title ? `${p.name} — ${p.title}` : p.name">{{ tr(p.name) }}<small v-if="p.title"> {{ tr(p.title) }}</small><small class="pid"> {{ p.pid }}</small></span>
                        <span class="num">{{ formatBytes(p.mem) }}</span>
                        <span class="num">{{ p.cpu == null ? '—' : cpuText(p.cpu) }}</span>
                        <button class="btn ghost sm act" :class="{ armed: killArmed === p.pid }" @click="pressKill(p)">{{ killArmed === p.pid ? tr('确认') : tr('结束') }}</button>
                    </div>
                    <div v-if="!state.procs.loading && !procRows.length" class="hint pad">{{ state.procs.list.length ? tr('没有匹配的进程') : tr('点“刷新”读取') }}</div>
                </div>
                <div class="hint pad">{{ tr('结束进程会丢失该程序未保存的内容；系统关键进程无法结束。') }}</div>
            </template>
            <template v-else-if="panel === 'resolution'">
                <div class="panel-title">{{ tr('对方分辨率') }}<small v-if="state.resolution?.current">{{ tr('（当前') }} {{ state.resolution.current.w }} × {{ state.resolution.current.h }}）</small></div>
                <div v-if="!state.resolution || (state.resolution.busy && !state.resolution.modes.length)" class="hint pad">{{ tr('正在读取…') }}</div>
                <div v-if="state.resolution?.error" class="hint pad err">{{ tr(state.resolution.error) }}</div>
                <div v-if="resScreens.length > 1" class="presets res-screens">
                    <button v-for="s in resScreens" :key="s.id" :class="{ on: (state.resolution?.screen || state.screen) === s.id }" :disabled="state.resolution?.busy" @click="remote.resolution('list', 0, 0, s.id)">{{ s.name }}</button>
                </div>
                <button v-if="fitMode" class="btn primary sm block" :disabled="state.resolution.busy" :title="tr('选一个和当前远程窗口大小最接近的分辨率：画面 1:1 显示，文字最清楚，也更省流量')" @click="remote.resolution('set', fitMode.w, fitMode.h, state.resolution?.screen)">{{ tr('适配本窗口（') }}{{ fitMode.w }} × {{ fitMode.h }}）</button>
                <div class="res-list">
                    <button v-for="m in state.resolution?.modes || []" :key="m.w + 'x' + m.h" class="mi" :class="{ on: state.resolution.current && m.w === state.resolution.current.w && m.h === state.resolution.current.h }" :disabled="state.resolution.busy" @click="remote.resolution('set', m.w, m.h, state.resolution?.screen)">{{ m.w }} × {{ m.h }}</button>
                </div>
                <button v-if="state.resolution?.changed" class="btn sm block" :disabled="state.resolution.busy" @click="remote.resolution('reset', 0, 0, state.resolution?.screen)">{{ tr('恢复对方原来的分辨率') }}</button>
                <label class="check" :title="tr('拖动、最大化远程窗口后，对方自动切到最接近窗口大小的分辨率')"><input :checked="viewPrefs.autoFitRes" type="checkbox" @change="toggleAutoFit($event.target.checked)" />{{ tr('窗口大小变化时自动适配') }}</label>
                <div class="hint pad">{{ tr('临时调整，远程结束后自动恢复。调低分辨率可以让画面更流畅、文字更大。') }}</div>
            </template>
            <template v-else-if="panel === 'tunnel'">
                <div class="panel-title">{{ tr('端口映射') }}</div>
                <div class="hint pad">{{ tr('让你在本机直接访问对方电脑（或对方内网）里的服务，比如远程桌面、数据库、内网网页。点下面的常用服务即可开启。') }}</div>
                <div v-for="t in state.tunnels" :key="t.localPort" class="row tun">
                    <span class="mono grow">127.0.0.1:{{ t.localPort }} → {{ t.host }}:{{ t.port }}</span>
                    <small class="hint">{{ t.conns ? `${t.conns} 个连接` : tr('等待连接') }}<template v-if="t.up || t.down"> · ↑{{ formatBytes(t.up) }} ↓{{ formatBytes(t.down) }}</template></small>
                    <button class="btn ghost sm" :title="tr('复制本机访问地址')" @click="copyTunnel(t)">{{ tunCopied === t.localPort ? tr('已复制') : tr('复制地址') }}</button>
                    <button class="btn ghost sm" @click="remote.removeTunnel(t.localPort)">{{ tr('删除') }}</button>
                </div>
                <div v-if="tunSaved.length" class="sub-title">{{ tr('这台电脑上次用过') }}</div>
                <div v-for="r in tunSaved" :key="`${r.localPort}-${r.host}-${r.port}`" class="row tun saved">
                    <span class="mono grow">127.0.0.1:{{ r.localPort }} → {{ r.host }}:{{ r.port }}</span>
                    <button class="btn soft sm" @click="addTunnel(r)">{{ tr('开启') }}</button>
                    <button class="btn ghost sm" :title="tr('不再列出')" @click="remote.forgetTunnel(r)">{{ tr('移除') }}</button>
                </div>
                <div class="sub-title">{{ tr('常用服务（对方电脑本身）') }}</div>
                <div class="snips">
                    <button v-for="p in TUN_PRESETS" :key="p[1]" class="snip" :title="`映射对方的 ${p[1]} 端口到本机 ${p[2]}`" @click="presetTunnel(p)">{{ tr(p[0]) }} {{ tr(p[1]) }}</button>
                </div>
                <div class="sub-title">{{ tr('自定义') }}</div>
                <div class="tun-form">
                    <input v-model.number="tunDraft.localPort" class="input mono" type="number" min="1" max="65535" :placeholder="tr('本机端口')" />
                    <Icon name="arrow-right" size="16" />
                    <input v-model="tunDraft.host" class="input mono" :placeholder="tr('对方可访问的地址')" />
                    <input v-model.number="tunDraft.port" class="input mono" type="number" min="1" max="65535" :placeholder="tr('端口')" />
                    <button class="btn primary sm" @click="addTunnel">{{ tr('添加') }}</button>
                </div>
                <div v-if="tunError" class="hint pad err">{{ tr(tunError) }}</div>
                <div class="hint pad">{{ tr('地址填 127.0.0.1 表示对方电脑本身；对方会收到提示。远程结束后映射自动关闭。映射期间本机上的其他程序也能访问这个端口，请只在需要时开启。') }}</div>
            </template>
            <template v-else-if="panel === 'quality'">
                <div class="panel-title">{{ tr('连接质量') }}</div>
                <div v-if="!qualityRows.length" class="hint pad">{{ tr('正在统计…') }}</div>
                <div v-for="[k, v] in qualityRows" :key="k" class="info-row"><span>{{ tr(k) }}</span><b>{{ tr(v) }}</b></div>
                <button v-if="remote.connDiag" class="btn soft sm diag-btn" :title="tr('复制本次连接双方的地址类型和每条线路的尝试结果（地址已脱敏），发给技术支持分析为什么没能直连')" @click="copyConnDiag">{{ diagCopied ? tr('已复制') : tr('复制连接诊断') }}</button>
                <div class="panel-title">{{ tr('画面编码（下次连接生效）') }}</div>
                <div class="presets codecs">
                    <button v-for="c in CODEC_OPTIONS" :key="c[0]" :class="{ on: viewPrefs.codec === c[0] }" @click="setCodec(c[0])">{{ tr(c[1]) }}</button>
                </div>
                <div class="hint pad">{{ viewPrefs.codec === 'auto' ? tr('自动：对方有硬件编码时优先使用，画质与流畅度最好。') : tr('对方不支持所选编码时，会自动改回“自动”重新连接。') }}</div>
                <label v-if="fastRenderOk" class="check" :title="tr('画面到了立即显示，不经浏览器的视频缓冲；实测局域网鼠标跟手延迟从约 230ms 降到约 80ms')"><input v-model="viewPrefs.fastRender" type="checkbox" @change="codecChanged = true" />{{ tr('低延迟显示（推荐，下次连接生效）') }}</label>
                <label class="check"><input type="checkbox" :checked="viewPrefs.relayTcp || state.relayTcpForced" :disabled="state.relayTcpForced" @change="(viewPrefs.relayTcp = $event.target.checked), (codecChanged = true)" />{{ state.relayTcpForced ? tr('中继走 TCP（已在插件设置里开启，要关闭请到“设置 → 网络”）') : tr('中继走 TCP（走中继时卡顿、丢包严重可试试，下次连接生效）') }}</label>
                <button v-if="codecChanged" class="btn primary sm block" @click="codecChanged = false; panel = ''; remote.reconnect()">{{ tr('立即重新连接') }}</button>
            </template>
            <template v-else-if="panel === 'info'">
                <div class="panel-title">{{ tr('对方电脑信息') }}</div>
                <div v-if="!infoRows.length" class="hint pad">{{ tr('正在获取…') }}</div>
                <div v-for="[k, v] in infoRows" :key="k" class="info-row"><span>{{ tr(k) }}</span><b>{{ tr(v) }}</b></div>
                <button v-if="infoRows.length" class="btn ghost sm" @click="remote.requestSysinfo()">{{ tr('刷新') }}</button>
            </template>
            <template v-else-if="panel === 'chat'">
                <div class="panel-title">{{ tr('和对方聊天') }}</div>
                <div ref="chatList" class="chat-list">
                    <div v-if="!state.chat.length" class="hint pad">{{ tr('消息只保存在这个远程窗口里，关闭窗口后清空。') }}</div>
                    <div v-for="(m, i) in state.chat" :key="i" class="msg" :class="m.from">
                        <span class="bubble">{{ m.text }}</span><small>{{ chatTime(m.at) }}</small>
                    </div>
                </div>
                <div class="row chat-input">
                    <input id="ur-chat" v-model="chatDraft" class="input grow" :maxlength="CHAT_MAX" :placeholder="tr('输入消息，回车发送')" @keydown.enter.prevent="sendChat" />
                    <button class="btn primary sm" :disabled="!chatDraft.trim()" @click="sendChat">{{ tr('发送') }}</button>
                </div>
                <div class="row chat-tools"><button class="btn ghost sm" :disabled="viewOnly" @click="pickFiles">{{ tr('发文件给对方') }}</button><span class="hint grow">{{ tr('也可以把文件拖到画面上；图片可在“剪贴板”里粘贴发送') }}</span></div>
            </template>
            <template v-else-if="panel === 'clipboard'">
                <template v-if="state.remoteImage">
                    <div class="hint pad">{{ tr('对方最近复制的图片') }}</div>
                    <img class="clip-img" :src="state.remoteImage.url" alt="对方复制的图片" />
                    <div class="row">
                        <button class="btn sm grow" @click="copyImage">{{ tr('复制图片') }}</button>
                        <a class="btn sm grow" :href="state.remoteImage.url" download="uRemote图片.png">{{ tr('保存') }}</a>
                    </div>
                </template>
                <template v-if="state.remoteClipboard">
                    <div class="hint pad">{{ tr('对方最近复制的文字') }}</div>
                    <textarea class="input text" rows="3" readonly :value="state.remoteClipboard"></textarea>
                    <button class="btn sm block" @click="copyLocal(state.remoteClipboard)">{{ tr('复制到本机') }}</button>
                </template>
                <div class="hint pad">{{ autoClipboard ? tr('剪贴板自动同步已开启：在一边复制，另一边直接粘贴（同步方向可在设置里改）。') : tr('把文字放到对方的剪贴板，然后在对方电脑上粘贴：') }}</div>
                <button v-if="!autoClipboard" class="btn sm block" @click="sendLocalClipboard">{{ tr('发送本机剪贴板的内容') }}</button>
                <div v-if="clipHint" class="hint pad err">{{ tr(clipHint) }}</div>
                <textarea v-model="clipDraft" class="input text" rows="3" :maxlength="CLIPBOARD_MAX" :placeholder="tr('或在这里输入 / 粘贴文字（也可以粘贴图片）')" @paste="onClipPaste"></textarea>
                <button class="btn primary sm block" :disabled="!clipDraft" @click="sendClipDraft">{{ tr('放到对方剪贴板') }}</button>
            </template>

        </div>

        <!-- 手机功能键栏 -->
        <div v-if="touch && keysBar && connected && !viewOnly" class="keys-bar" :style="kbOffset ? { bottom: kbOffset + 'px' } : null">
            <button v-for="m in MOD_KEYS" :key="m[0]" class="kb mod" :class="{ on: sticky.has(m[0]) }" @pointerdown.prevent @click="toggleSticky(m[0])">{{ m[0] === 'MetaLeft' && state.platform === 'darwin' ? '⌘' : m[0] === 'AltLeft' && state.platform === 'darwin' ? '⌥' : m[1] }}</button>
            <span class="kb-sep"></span>
            <button v-for="k in FN_KEYS" :key="k[0]" class="kb" @pointerdown.prevent @click="sendKey(k[0])">{{ tr(k[1]) }}</button>
            <button class="kb close" @pointerdown.prevent @click="(keysBar = false), keyboardInput?.blur()">{{ tr('收起') }}</button>
        </div>
        <!-- 手机虚拟键盘（隐藏输入框） -->
        <input v-if="touch" ref="keyboardInput" class="kb-input" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" @input="onKeyboardInput" @compositionend="onKeyboardInput" @keydown="onKeyboardKey" @beforeinput="onKeyboardBeforeInput" />
    </div>
</template>

<style scoped>
.snippets { display: flex; flex-wrap: wrap; gap: 6px; }
.snip { display: inline-flex; align-items: stretch; max-width: 100%; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; background: var(--surface); }
.snip-send { min-width: 0; max-width: 220px; padding: 5px 9px; border: 0; background: transparent; color: var(--text); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.snip-send:hover { background: var(--surface-2); }
.snip-del { display: inline-flex; align-items: center; padding: 0 6px; border: 0; border-left: 1px solid var(--border); background: transparent; color: var(--text-3); cursor: pointer; }
.snip-del:hover { color: var(--danger); }
.tb.end { margin-left: 6px; } /* 断开与其他按钮拉开距离，防误点 */
.rtt-ok { color: var(--ok); }
.rtt-warn { color: #d97706; }
.rtt-bad { color: var(--danger); }
.remote { position: relative; width: 100%; height: 100%; background: #000; overflow: hidden; user-select: none; }
.screen { width: 100%; height: 100%; object-fit: contain; display: block; outline: none; }
.screen.sharp { filter: url(#ur-sharpen); }
.filter-defs { position: absolute; width: 0; height: 0; }
.screen.fill { object-fit: fill; }
/* 本机光标样式：对方画面里已经有对方的光标，本机光标可改成小圆点或隐藏，避免两个光标重叠 */
.screen.cursor-dot { cursor: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><circle cx='5' cy='5' r='3' fill='%23ffffff' stroke='%23000000' stroke-width='1'/></svg>") 5 5, crosshair; }
.screen.cursor-none { cursor: none; }
.screen.cursor-remote { cursor: var(--remote-cursor, default); }
.chat-tools { margin-top: 4px; gap: 6px; }
.stage { position: absolute; inset: 0; }
.stage.scroll { overflow: auto; }
/* 文件传输停靠在右侧：工具条、面板居中到左侧画面区 */
.remote.fm-docked .topbar { left: calc((100% - var(--fmw)) / 2); max-width: calc(100% - var(--fmw) - 20px); }
.remote.fm-docked .panel { left: calc((100% - var(--fmw)) / 2); }
@media (max-width: 1600px) {
    .remote.fm-docked .topbar .lbl, .remote.fm-docked .topbar .dd { display: none; } /* 画面区变窄：工具条只留图标 */
    .remote.fm-docked .topbar .tb { padding: 0 9px; }
}
.fm-split { position: absolute; top: 0; bottom: 0; z-index: 6; width: 6px; cursor: col-resize; }
.fm-split:hover, .fm-split:active { background: color-mix(in srgb, var(--accent) 40%, transparent); }
.screen.original { max-width: none; flex: none; }
.check { display: flex; align-items: center; gap: 10px; padding: 7px 10px; font-size: 13px; cursor: pointer; }
/* 与设置页一致的开关样式（不用原生复选框） */
.check input[type='checkbox'] { appearance: none; -webkit-appearance: none; flex: none; position: relative; width: 32px; height: 18px; margin: 0; border-radius: 9px; background: #a3acbd; cursor: pointer; transition: background var(--t-fast); }
.check input[type='checkbox']::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2); transition: transform var(--t-fast); }
.check input[type='checkbox']:checked { background: var(--accent); }
.check input[type='checkbox']:checked::after { transform: translateX(14px); }
.check input[type='checkbox']:focus-visible { outline: 2px solid var(--accent-ring, var(--accent)); outline-offset: 2px; }
.codecs button { padding: 0 4px; }
button.route { display: inline-flex; align-items: center; border: 0; background: transparent; cursor: pointer; padding: 0 8px; height: 32px; border-radius: var(--radius-sm); }
button.route:hover { background: var(--surface-2); }
.overlay { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: var(--bg); }
.status-card { width: min(360px, 90vw); background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 28px 24px; text-align: center; box-shadow: var(--shadow); display: flex; flex-direction: column; align-items: center; gap: 10px; }
.status-title { font-size: 16px; font-weight: 600; }
.status-text { color: var(--text-2); font-size: 13px; line-height: 1.7; min-height: 20px; }
.summary { font-size: 12px; color: var(--text-3); }
.totp-form { display: flex; gap: 8px; width: 100%; }
.totp-input { flex: 1; height: 42px; font-size: 20px; letter-spacing: 6px; text-align: center; }
.status-icon { width: 44px; height: 44px; border-radius: 50%; background: var(--accent-soft); color: var(--accent); display: flex; align-items: center; justify-content: center; font-size: 22px; font-weight: 700; }
.spinner { width: 36px; height: 36px; border-radius: 50%; border: 3px solid var(--surface-3); border-top-color: var(--accent); animation: spin 0.8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.tap-play { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); padding: 14px 22px; border: 0; border-radius: var(--radius-lg); background: var(--accent); color: var(--on-accent); font-size: 15px; box-shadow: var(--shadow-lg); z-index: 5; }
.retry-pwd { display: flex; gap: 8px; width: 100%; margin-top: 4px; }
.retry-pwd .input { flex: 1; min-width: 0; }
.notice, .view-only { position: absolute; left: 50%; bottom: 20px; transform: translateX(-50%); background: rgba(20, 20, 30, 0.88); color: #fff; padding: 8px 14px; border-radius: var(--radius); font-size: 12px; max-width: 90%; text-align: center; }
.view-only { bottom: auto; top: 60px; z-index: 5; }
.vo-btn { margin-left: 10px; height: 24px; padding: 0 10px; border: 0; border-radius: var(--radius-sm); background: var(--accent); color: var(--on-accent); font-size: 12px; cursor: pointer; }
.route { font-size: 12px; font-weight: 600; color: var(--accent); white-space: nowrap; }
.route.lan, .hud .lan, .menu-q.lan { color: var(--lan); }
.route.relay, .hud .relay, .menu-q.relay { color: var(--relay); }
.route small { font-size: 11px; font-weight: 500; color: var(--text-2); margin-left: 6px; }
/* A */
.topbar { position: absolute; top: 10px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 2px; padding: 5px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow); transition: opacity 0.2s, transform 0.2s; max-width: calc(100% - 20px); overflow-x: auto; }
.topbar.hidden { opacity: 0; transform: translate(-50%, -60px); pointer-events: none; }
.tb { display: inline-flex; align-items: center; gap: 5px; height: 32px; padding: 0 10px; border: 0; background: transparent; border-radius: var(--radius-sm); font-size: 12px; cursor: pointer; white-space: nowrap; color: var(--text); }
.tb .ic { color: var(--text-2); }
.tb.on .ic, .tb.rec .ic { color: currentColor; }
.tb .dd { margin-left: -2px; color: var(--text-3); }
.tb.end { margin-left: 2px; border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent); }
.tb.end .ic { color: currentColor; }
.tb.end:hover, .tb.end.armed { background: var(--danger) !important; color: #fff; }
.route-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; margin-right: 6px; display: inline-block; }
/* 窗口较窄时只显示图标（悬停有文字提示），不挤成两行、不出现滚动条 */
@media (max-width: 860px) {
    .topbar .lbl, .topbar .dd { display: none; }
    .topbar .tb { padding: 0 9px; }
}
/* 英文按钮文字长得多：窗口不够宽时更早只显示图标（否则工具条出现横向滚动，“断开”被挤到看不见） */
@media (max-width: 1150px) {
    :root[lang='en'] .topbar .lbl, :root[lang='en'] .topbar .dd { display: none; }
    :root[lang='en'] .topbar .tb { padding: 0 9px; }
}
.tb:hover:not(:disabled) { background: var(--surface-2); }
.tb:disabled, .dk:disabled, .mi:disabled { opacity: 0.4; cursor: default; }
.dk.armed { background: var(--danger); color: #fff; }
.tb.end, .dk.end, .mi.end { color: var(--danger); }
.sep { width: 1px; height: 18px; background: var(--border); margin: 0 4px; flex: none; }
/* B */
.hud { position: absolute; left: 10px; top: 10px; display: flex; align-items: center; gap: 10px; font-size: 12px; line-height: 1; background: rgba(15, 23, 42, 0.72); color: #cfd3e3; padding: 7px 12px; border-radius: var(--radius-pill); backdrop-filter: blur(6px); }
.hud .route { display: inline-flex; align-items: center; font-weight: 600; }
.hud .route.lan, .hud .route.direct { color: #4ade80; }
.hud .route.relay { color: #fbbf24; }
.dock { position: absolute; right: 10px; top: 50%; transform: translateY(-50%); max-height: calc(100% - 20px); overflow: auto; scrollbar-width: none; display: flex; flex-direction: column; gap: 4px; padding: 6px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow); }
.dk { position: relative; width: 40px; height: 36px; border: 0; background: transparent; border-radius: var(--radius-sm); font-size: 15px; cursor: pointer; color: var(--text-2); }
.dk:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
/* C */
.ball { position: absolute; width: 48px; height: 48px; border-radius: 16px; background: var(--accent); color: var(--on-accent); display: flex; flex-direction: column; gap: 1px; align-items: center; justify-content: center; font-size: 20px; box-shadow: var(--shadow-lg); cursor: grab; touch-action: none; z-index: 3; }
.menu, .panel { position: absolute; right: 16px; width: 240px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 8px; box-shadow: var(--shadow-lg); z-index: 4; display: flex; flex-direction: column; gap: 2px; max-height: calc(100% - 80px); overflow: auto; }
.panel { top: 56px; left: 50%; right: auto; transform: translateX(-50%); width: min(320px, 92vw); }
.remote[data-style='focus'] .panel { top: 76px; max-height: calc(100% - 96px); } /* 让开悬浮球 */
/* 手机：功能面板也从底部弹出（与菜单抽屉一致，单手好点） */
.remote.sheet-mode .panel { top: auto; bottom: 0; left: 0; right: 0; transform: none; width: auto; max-height: 78%; padding: 12px 14px calc(14px + env(safe-area-inset-bottom)); border-radius: 18px 18px 0 0; box-shadow: 0 -8px 30px rgba(0, 0, 0, 0.25); animation: sheet-up 0.18s ease-out; }
.remote.sheet-mode .panel::before { content: ''; display: block; width: 40px; height: 4px; margin: -4px auto 10px; border-radius: 2px; background: var(--border); }
.sheet-mask { position: absolute; inset: 0; z-index: 7; background: rgba(0, 0, 0, 0.35); }
.sheet { position: absolute; left: 0; right: 0; bottom: 0; z-index: 8; max-height: 80%; overflow: auto; padding: 8px 14px calc(14px + env(safe-area-inset-bottom)); background: var(--surface); border-radius: 18px 18px 0 0; box-shadow: 0 -8px 30px rgba(0, 0, 0, 0.25); animation: sheet-up 0.18s ease-out; }
@keyframes sheet-up { from { transform: translateY(30%); opacity: 0.6; } to { transform: none; opacity: 1; } }
.sheet-grip { width: 40px; height: 4px; margin: 2px auto 10px; border-radius: 2px; background: var(--border); }
.sheet-q { display: flex; align-items: center; justify-content: center; margin-bottom: 10px; font-size: 12px; font-weight: 600; color: var(--accent); }
.sheet-q small { margin-left: 6px; font-weight: 400; color: var(--text-3); }
.sheet-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
.sheet-it { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; min-height: 68px; padding: 8px 2px; border: 0; border-radius: var(--radius); background: var(--surface-2); color: var(--text); font-size: 12px; cursor: pointer; }
.sheet-it .ic { color: var(--text-2); }
.sheet-it.on, .sheet-it.on .ic { color: var(--accent); }
.sheet-it:disabled { opacity: 0.4; }
.sheet-it .badge { position: absolute; top: 6px; right: 10px; }
.sheet-end { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; height: 46px; margin-top: 12px; border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent); border-radius: var(--radius); background: transparent; color: var(--danger); font-size: 15px; font-weight: 600; cursor: pointer; }
.sheet-end.armed { background: var(--danger); color: #fff; }
/* 手机横屏：屏幕矮，菜单改为一行 8 格的紧凑宫格，一屏放下全部按钮（不用再往下滑找“更多”“结束远程”）；
   面板改从右侧滑出、占一半宽度，左边还能看到画面 */
.remote.sheet-mode:not(.portrait) .sheet { max-height: 92%; padding-top: 6px; }
.remote.sheet-mode:not(.portrait) .sheet-q { margin-bottom: 6px; }
.remote.sheet-mode:not(.portrait) .sheet-grid { grid-template-columns: repeat(8, 1fr); gap: 6px; }
.remote.sheet-mode:not(.portrait) .sheet-it { min-height: 54px; gap: 4px; padding: 6px 2px; font-size: 11px; }
.remote.sheet-mode:not(.portrait) .sheet-end { height: 38px; margin-top: 8px; font-size: 14px; }
.remote.sheet-mode:not(.portrait) .panel { top: 0; bottom: 0; left: auto; right: 0; width: min(400px, 52%); max-height: none; padding: 12px 14px calc(12px + env(safe-area-inset-bottom)) 14px; border-radius: 18px 0 0 18px; box-shadow: -8px 0 30px rgba(0, 0, 0, 0.25); animation: sheet-left 0.18s ease-out; }
.remote.sheet-mode:not(.portrait) .panel::before { display: none; }
@keyframes sheet-left { from { transform: translateX(40px); opacity: 0; } to { transform: none; opacity: 1; } }
.ball { opacity: 0.9; transition: opacity 0.3s; }
.twheel { position: absolute; right: calc(6px + env(safe-area-inset-right)); top: 50%; transform: translateY(-50%); z-index: 3; display: flex; flex-direction: column; align-items: center; justify-content: space-between; width: 30px; height: 150px; padding: 6px 0; border-radius: 15px; background: rgba(20, 20, 30, 0.38); color: rgba(255, 255, 255, 0.85); touch-action: none; opacity: 0.55; transition: opacity 0.2s, background 0.2s; }
.remote.portrait video.screen:not(.fill) { object-position: 50% 0%; } /* 竖屏画面靠上（指针换算按 object-position 计算，见 pointer.js contentRect） */
.remote[data-style='console'] .twheel { right: 64px; } /* 右侧有竖排工具条：滚轮条让到它左边 */
.remote.portrait .twheel { top: auto; bottom: calc(96px + env(safe-area-inset-bottom)); transform: none; right: 18px; } /* 放到画面下方黑边，不再盖住对方窗口右侧的滚动条 */
.remote.portrait .privacy-chip, .remote.portrait .privacy-hint { top: auto; bottom: calc(96px + env(safe-area-inset-bottom)); } /* 底部居中留给提示消息 */
.remote.portrait .privacy-chip, .remote.portrait .privacy-hint { left: 12px; right: auto; transform: none; max-width: calc(100% - 90px); } /* 右下角留给悬浮球 */
.remote.portrait .xfer-chip { bottom: calc(136px + env(safe-area-inset-bottom)); } /* 底部是鼠标键（24~76px）和隐私屏提示（96px 起）：放到它们上方 */
.remote.portrait .chat-chip { top: calc(56px + env(safe-area-inset-top)); bottom: auto; }
.remote.portrait .notice, .remote.portrait .view-only { top: auto; bottom: calc(180px + env(safe-area-inset-bottom)); } /* 竖屏底部有鼠标键和隐私屏提示：提示消息放到它们上面 */
.mouse-keys { position: absolute; left: calc(12px + env(safe-area-inset-left)); bottom: calc(24px + env(safe-area-inset-bottom)); z-index: 3; display: flex; gap: 8px; }
.mk { width: 76px; height: 52px; border: 1px solid rgba(255, 255, 255, 0.18); border-radius: 14px; background: rgba(30, 30, 40, 0.55); color: rgba(255, 255, 255, 0.85); font-size: 13px; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.mk.on { background: var(--accent); border-color: var(--accent); color: #fff; }
.twheel i { flex: 1; width: 3px; margin: 6px 0; border-radius: 2px; background: rgba(255, 255, 255, 0.45); }
.twheel.active { opacity: 1; background: rgba(20, 20, 30, 0.65); }
.ball.idle { opacity: 0.45; }
.ball-lbl { font-size: 10px; line-height: 1; pointer-events: none; }
.ball .ic { pointer-events: none; } /* 触摸要落在悬浮球本身（子元素没有 touch-action: none，会被当成滑动而取消点击） */
.ball:active { opacity: 1; }
.field-inline > .hint:first-child { flex: none; width: 92px; }
.mic-sel { flex: 1; min-width: 0; height: 30px; padding: 0 8px; }
.menu-q { font-size: 11px; color: var(--accent); padding: 4px 8px 8px; cursor: pointer; }
.hud.clickable { cursor: pointer; }
.hud.clickable:hover { background: rgba(15, 23, 42, 0.86); }
.mi { text-align: left; padding: 9px 10px; border: 0; background: transparent; border-radius: var(--radius-sm); font-size: 13px; cursor: pointer; color: var(--text); }
.mi:hover:not(:disabled), .mi.on { background: var(--surface-2); }
.mi small { color: var(--text-3); }
.panel-title { font-size: 12px; color: var(--text-3); padding: 4px 8px 6px; }
.presets + .panel-title { padding-top: 10px; }
.dev-prefs { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.snips { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 2px 2px; }
.snip { height: 26px; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--radius-pill); background: var(--surface); color: var(--text-2); font-size: 12px; cursor: pointer; }
.snip:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.snip:disabled { opacity: 0.5; cursor: default; }
.snip.mine { display: inline-flex; align-items: center; max-width: 220px; padding: 0 4px 0 0; }
.snip-text { flex: 1; min-width: 0; height: 24px; padding: 0 4px 0 10px; border: 0; background: transparent; color: inherit; font: inherit; font-family: var(--mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.snip-x { flex: none; width: 18px; height: 18px; border: 0; border-radius: 50%; background: transparent; color: var(--text-3); cursor: pointer; line-height: 1; }
.snip-x:hover { background: var(--surface-2); color: var(--danger); }
.snip.star { border-style: dashed; color: var(--accent); }
.win-list { display: flex; flex-direction: column; gap: 2px; max-height: 180px; overflow: auto; margin-bottom: 6px; }
.win-item { text-align: left; padding: 7px 10px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text); font-size: 13px; cursor: pointer; }
.rw-item { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 36px; }
.rw-item .rw-go { color: var(--text-3); font-size: 11px; opacity: 0; }
.rw-item:hover .rw-go { opacity: 1; color: var(--accent); }
.win-item:hover:not(:disabled) { background: var(--surface-2); }
.link-btn { border: 0; background: transparent; padding: 0; color: var(--accent); font-size: 12px; cursor: pointer; }
.link-btn:hover { text-decoration: underline; }
.check small.muted { color: var(--text-3); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.text { height: auto; padding: 8px 10px; resize: none; margin-bottom: 6px; }
.close-panel { margin-top: 6px; }
.keys-bar { position: absolute; left: 0; right: 0; bottom: 0; z-index: 6; display: flex; gap: 4px; padding: 6px 6px calc(6px + env(safe-area-inset-bottom)); overflow-x: auto; background: var(--surface); border-top: 1px solid var(--border); -webkit-overflow-scrolling: touch; }
.keys-bar .kb { flex: none; min-width: 42px; height: 36px; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text); font-size: 13px; }
.keys-bar .kb.mod.on { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.keys-bar .kb.close { color: var(--text-3); }
.kb-sep { flex: none; width: 1px; background: var(--border); margin: 4px 2px; }
.kb-input { position: absolute; left: -9999px; top: 0; width: 1px; height: 1px; opacity: 0; font-size: 16px; /* iOS 小于 16px 聚焦会放大页面 */ }
.row { display: flex; align-items: center; gap: 8px; }
.grow { flex: 1; min-width: 0; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.badge { display: inline-block; min-width: 16px; height: 16px; line-height: 16px; margin-left: 4px; padding: 0 4px; border-radius: 8px; background: var(--accent); color: var(--on-accent); font-size: 10px; font-weight: 600; text-align: center; }
.dk .badge { position: absolute; margin: -6px 0 0 -4px; }
.drop { position: absolute; inset: 12px; border: 2px dashed var(--accent); border-radius: var(--radius-lg); background: rgba(0, 0, 0, 0.55); color: #fff; display: flex; align-items: center; justify-content: center; font-size: 16px; z-index: 6; pointer-events: none; }
.chat-list { max-height: 260px; min-height: 80px; overflow: auto; display: flex; flex-direction: column; gap: 6px; padding: 4px 6px; }
.msg { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; }
.msg.me { align-items: flex-end; }
.msg .bubble { max-width: 85%; padding: 7px 10px; border-radius: var(--radius); background: var(--surface-2); font-size: 13px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; user-select: text; }
.msg.me .bubble { background: var(--accent); color: var(--on-accent); }
.msg small { font-size: 10px; color: var(--text-3); }
.chat-input { margin-top: 6px; }
.chat-chip { position: absolute; left: 50%; bottom: 60px; transform: translateX(-50%); z-index: 4; max-width: min(420px, 90%); padding: 8px 14px; border: 0; border-radius: var(--radius); background: rgba(20, 20, 30, 0.9); color: #fff; font-size: 13px; text-align: left; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.remote[data-style='console'] .rec-chip { left: 180px; } /* 避开左上角的性能信息 */
.rec-chip { position: absolute; left: calc(12px + env(safe-area-inset-left)); top: calc(12px + env(safe-area-inset-top)); z-index: 3; padding: 6px 12px; border: 0; border-radius: var(--radius-pill); background: rgba(220, 38, 38, 0.92); color: #fff; font-size: 12px; cursor: pointer; }
.perm-off { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 28px 18px; text-align: center; }
.perm-off-icon { width: 44px; height: 44px; border-radius: 50%; display: flex; align-items: center; justify-content: center; background: var(--surface-2, rgba(127, 127, 127, 0.12)); color: var(--text-2); }
.perm-off b { font-size: 14px; }
.perm-off p { margin: 0; max-width: 360px; font-size: 12.5px; line-height: 1.6; color: var(--text-3); }
.privacy-chip { top: 84px; background: rgba(15, 23, 42, 0.92); }
.privacy-hint { position: absolute; left: 50%; top: 56px; transform: translateX(-50%); z-index: 3; display: flex; align-items: center; gap: 8px; max-width: calc(100% - 24px); padding: 6px 8px 6px 14px; border-radius: var(--radius-pill); background: rgba(15, 23, 42, 0.9); color: #fff; font-size: 12px; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25); }
.privacy-hint span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.privacy-hint button { flex: none; border: 0; border-radius: var(--radius-pill); padding: 4px 10px; font-size: 12px; cursor: pointer; }
.privacy-hint .ph-go { background: var(--accent); color: #fff; }
.privacy-hint .ph-x { background: transparent; color: rgba(255, 255, 255, 0.75); padding: 4px 6px; }
.privacy-auto.flash { animation: ph-flash 0.4s ease-in-out 3; border-radius: 6px; }
@keyframes ph-flash { 50% { background: var(--accent-soft); } }
.cast-chip { top: 48px; background: rgba(79, 70, 229, 0.92); }
.cam-chip { top: 156px; background: rgba(217, 119, 6, 0.92); }
.adv-row { display: flex; align-items: center; gap: 6px; width: 100%; margin-top: 6px; padding: 8px 10px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-2); font-size: 13px; cursor: pointer; text-align: left; }
.adv-row:hover { background: var(--surface-2); color: var(--text); }
.adv-row small { margin-left: auto; color: var(--text-3); font-size: 11px; }
.peers-chip { position: absolute; right: 12px; bottom: 12px; z-index: 3; display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: var(--radius-pill); background: rgba(20, 20, 30, 0.8); color: #fff; font-size: 12px; pointer-events: none; }
.secure-tip { position: absolute; left: 50%; top: 64px; transform: translateX(-50%); z-index: 4; display: flex; align-items: center; gap: 8px; max-width: calc(100% - 24px); padding: 8px 14px; border-radius: var(--radius); background: rgba(180, 83, 9, 0.95); color: #fff; font-size: 13px; box-shadow: var(--shadow-lg); }
.voice-chip { top: 120px; display: flex; align-items: center; gap: 8px; background: rgba(5, 150, 105, 0.92); cursor: default; }
.vc-btn { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border: 0; border-radius: 999px; background: rgba(255, 255, 255, 0.2); color: #fff; font: inherit; font-size: 12px; cursor: pointer; }
.vc-btn:hover { background: rgba(255, 255, 255, 0.32); }
.tb.rec, .dk.rec { color: var(--danger); font-weight: 600; }
.tb.on, .dk.on { color: var(--accent); font-weight: 600; }
.presets { display: flex; flex-wrap: wrap; gap: 4px; padding: 0 8px; }
.presets button { flex: 1 0 auto; min-width: 0; padding: 0 8px; white-space: nowrap; height: 30px; border: 1px solid var(--border); background: var(--surface); border-radius: var(--radius-sm); cursor: pointer; font-size: 12px; color: var(--text-2); }
.presets button.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.clip-img { display: block; max-width: 100%; max-height: 180px; margin: 4px auto 6px; border-radius: var(--radius-sm); border: 1px solid var(--border); object-fit: contain; background: repeating-conic-gradient(#eee 0 25%, #fff 0 50%) 0 0 / 12px 12px; }
.panel:has(.tabs) { width: min(400px, 94vw); }
.tabs { display: flex; gap: 2px; padding: 2px; margin: 0 2px 8px; background: var(--surface-2); border-radius: var(--radius); }
.tabs button { flex: 1; height: 28px; border: 0; background: transparent; border-radius: var(--radius-sm); font-size: 12px; color: var(--text-2); cursor: pointer; }
.tabs button.on { background: var(--surface); color: var(--text); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
.tiles { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding: 2px; }
.tile { position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 10px 10px 9px; border: 1px solid var(--border); background: var(--surface); border-radius: var(--radius); font-size: 13px; font-weight: 600; color: var(--text); cursor: pointer; text-align: left; }
.tile:hover:not(:disabled) { border-color: var(--accent); }
.tile:disabled { cursor: default; background: var(--surface-2); color: var(--text-3); opacity: 0.75; } /* 禁用：灰底虚线框，文字仍可读（看得出是“对方未允许”而不是坏了） */
.tile:disabled small { color: var(--text-3); }
.tile small { font-size: 11px; font-weight: 400; color: var(--text-3); }
.tile.rec { border-color: var(--danger); color: var(--danger); }
.tile .tier { position: absolute; top: 8px; right: 8px; margin: 0; }
.tiles.one { grid-template-columns: 1fr; padding: 4px 2px; }
.row.two { padding: 8px 6px 2px; }
.keys-help { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 10px; padding: 2px 8px 6px; font-size: 12px; color: var(--text-2); }
.key-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding: 2px; }
.key-btn { display: flex; flex-direction: column; align-items: flex-start; justify-content: center; gap: 3px; padding: 7px 10px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text); font-size: 13px; cursor: pointer; text-align: left; min-width: 0; }
.key-btn:hover { border-color: var(--accent); background: var(--accent-soft); }
@media (hover: none) { .key-btn:hover { border-color: var(--border); background: var(--surface); } .key-btn:active { border-color: var(--accent); background: var(--accent-soft); } } /* 触屏没有悬停：点过的按钮不会一直亮着像被选中 */
.key-btn span { max-width: 100%; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.key-btn kbd { font-family: var(--mono); font-size: 11px; color: var(--text-3); }
.keys-help span { display: flex; align-items: center; gap: 8px; }
.keys-help kbd { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 22px; padding: 0 5px; border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 5px; background: var(--surface-2); font-family: var(--mono); font-size: 11px; font-weight: 600; color: var(--text); }
.kmods { font-family: var(--mono); font-weight: 600; color: var(--text-2); }
.panel:has(.tun-form) { width: min(600px, 96vw); }
.res-screens { padding: 0 2px 6px; flex-wrap: wrap; }
.res-list { max-height: 300px; overflow: auto; display: grid; grid-template-columns: 1fr 1fr; }
.watermark { position: absolute; inset: 0; z-index: 2; pointer-events: none; overflow: hidden; display: flex; flex-wrap: wrap; align-content: space-around; justify-content: space-around; gap: 60px 40px; padding: 40px; transform: rotate(-18deg) scale(1.3); }
.watermark span { color: rgba(255, 255, 255, 0.13); font-size: 15px; white-space: nowrap; text-shadow: 0 0 2px rgba(0, 0, 0, 0.25); }
.share-chip { top: 192px; background: rgba(79, 70, 229, 0.92); }
.field-inline { gap: 10px; padding: 4px 10px 8px; flex-wrap: nowrap; }
.field-inline > .hint { flex: none; white-space: nowrap; }
.field-inline .presets { flex: 1; min-width: 0; padding: 0; }
.game-chip { position: absolute; left: 50%; top: 12px; transform: translateX(-50%); z-index: 4; padding: 6px 12px; border-radius: var(--radius-pill); background: rgba(20, 20, 30, 0.85); color: #fff; font-size: 12px; pointer-events: none; }
.tun { padding: 6px 8px; border-top: 1px solid var(--border); font-size: 12px; }
.tun.saved { color: var(--text-2); }
.panel .sub-title { margin: 10px 4px 4px; font-size: 12px; font-weight: 600; color: var(--text-3); }
.tun-form { display: grid; grid-template-columns: 104px auto 1fr 84px auto; gap: 6px; align-items: center; padding: 6px 4px; }
.ink { position: absolute; z-index: 3; cursor: crosshair; touch-action: none; }
.ink.text { cursor: text; }
.bar-handle { position: absolute; top: 0; left: 50%; transform: translateX(-50%); z-index: 3; width: 72px; height: 10px; padding-top: 3px; cursor: pointer; }
.bar-handle::after { content: ''; display: block; width: 44px; height: 4px; margin: 0 auto; border-radius: 2px; background: rgba(255, 255, 255, 0.55); box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.25); }
.bar-handle:hover::after { background: var(--accent); }
.tb.pin { display: inline-flex; align-items: center; padding: 0 8px; color: var(--text-2); }
.tb.pin.on { color: var(--accent); }
.mini-ctl { position: absolute; right: 8px; top: 8px; z-index: 9; display: flex; align-items: center; gap: 6px; opacity: 0; transition: opacity 0.15s; }
.remote.mini:hover .mini-ctl { opacity: 1; }
.mini-ctl .mini-restore { position: static; }
.mini-op { display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 8px; border-radius: var(--radius-pill); background: rgba(15, 23, 42, 0.72); color: #fff; }
.mini-op input { width: 80px; accent-color: var(--accent); }
.remote.mini .topbar, .remote.mini .dock, .remote.mini .ball, .remote.mini .menu, .remote.mini .hud, .remote.mini .panel, .remote.mini .xfer-chip, .remote.mini .chat-chip { display: none; }
.mini-restore { position: absolute; top: 6px; right: 6px; z-index: 6; padding: 4px 10px; font-size: 12px; color: #fff; background: rgba(17, 24, 39, 0.75); border: 1px solid rgba(255, 255, 255, 0.25); border-radius: var(--radius-sm); cursor: pointer; opacity: 0; transition: opacity 0.15s; }
.remote.mini:hover .mini-restore { opacity: 1; }
.ink-text { position: absolute; z-index: 4; transform: translateY(-50%); min-width: 180px; height: 30px; padding: 0 8px; font-size: 15px; font-weight: 600; background: rgba(17, 24, 39, 0.78); border: 1px solid var(--accent); border-radius: var(--radius-sm); outline: none; }
.ink-text::placeholder { color: rgba(255, 255, 255, 0.55); font-weight: 400; }
.ink-bar { position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 4; display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow-lg); }
.ink-color { width: 22px; height: 22px; border-radius: 50%; border: 2px solid var(--border); cursor: pointer; }
.ink-color.on { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-ring); }
.panel:has(.shell-out), .panel:has(.proc-list) { width: min(760px, 96vw); }
.sh-tabs { display: flex; align-items: flex-end; gap: 2px; margin: 4px 4px 0; overflow-x: auto; }
.sh-tab { display: inline-flex; align-items: center; flex: none; border-radius: var(--radius-sm) var(--radius-sm) 0 0; background: var(--surface-2); color: var(--text-2); }
.sh-tab.on { background: #0b0f17; color: #e5e7eb; }
.sh-tab-name { display: inline-flex; align-items: center; gap: 6px; padding: 6px 4px 6px 10px; border: 0; background: none; color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
.sh-tab-name:only-child { padding-right: 10px; }
.sh-dot { width: 6px; height: 6px; border-radius: 50%; background: #9ca3af; }
.sh-dot.live { background: #22c55e; }
.sh-tab-x { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; min-height: 22px; padding: 4px 6px 4px 2px; border: 0; background: none; color: inherit; opacity: 0.6; cursor: pointer; }
.sh-tab-x:hover { opacity: 1; }
.sh-tab-add { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; margin-left: 2px; border: 0; border-radius: var(--radius-sm); background: none; color: var(--text-2); cursor: pointer; }
.sh-tab-add:hover { background: var(--surface-2); color: var(--text); }
.ai-box { margin: 0 4px 6px; display: flex; flex-direction: column; gap: 6px; }
.ai-answer { max-height: 32vh; overflow: auto; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); font-size: 12.5px; line-height: 1.6; user-select: text; }
.ai-text { margin: 4px 0; white-space: pre-wrap; }
.ai-code { display: flex; align-items: flex-start; gap: 6px; margin: 6px 0; }
.ai-code pre { flex: 1; min-width: 0; margin: 0; padding: 6px 8px; border-radius: var(--radius-sm); background: #0b0f17; color: #d1d5db; font-family: var(--mono); font-size: 12px; white-space: pre-wrap; word-break: break-all; }
.shell-out { margin: 0 4px 6px; border-top-left-radius: 0; height: min(52vh, 420px); overflow: auto; padding: 8px 10px; background: #0b0f17; color: #d1d5db; border-radius: var(--radius-sm); font-family: var(--mono); font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-all; user-select: text; }
.shell-in { padding: 0 4px; }
.sm-input { width: 140px; height: 28px; font-size: 12px; }
.proc-list { max-height: min(56vh, 460px); overflow: auto; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); margin: 4px 0 6px; }
.proc { display: flex; align-items: center; gap: 8px; padding: 4px 8px; font-size: 12px; border-bottom: 1px solid var(--border); }
.proc.head { position: sticky; top: 0; background: var(--surface); color: var(--text-3); font-weight: 600; }
.proc small { color: var(--text-3); }
.proc .pid { font-family: var(--mono); margin-left: 6px; }
.proc small:not(.pid) { margin-left: 6px; }
.proc .num { width: 76px; text-align: right; flex: none; font-variant-numeric: tabular-nums; }
.proc .act { width: 52px; flex: none; }
.proc .armed { color: var(--danger); font-weight: 600; }
.win-toggle { display: flex; align-items: center; gap: 6px; width: 100%; margin-top: 6px; padding: 8px 10px; border: 0; border-top: 1px solid var(--border); background: transparent; font-size: 12px; color: var(--text-3); cursor: pointer; text-align: left; }
.win-toggle small { color: var(--text-3); margin-left: 4px; }
.win-toggle .chev { transition: transform 0.15s; font-size: 14px; }
.win-toggle.open .chev { transform: rotate(90deg); }
.win-list { max-height: 260px; overflow: auto; display: flex; flex-direction: column; gap: 1px; padding: 2px 0; }
.win-item { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border: 0; background: transparent; border-radius: var(--radius-sm); font-size: 12px; color: var(--text); cursor: pointer; text-align: left; min-width: 0; }
.win-item:hover, .win-item.on { background: var(--surface-2); }
.win-item.on { color: var(--accent); font-weight: 600; }
.win-ico { flex: none; width: 20px; height: 20px; border-radius: 5px; background: var(--accent-soft); color: var(--accent); display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; }
.launch { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; padding: 0 6px 6px; }
.launch button { height: 30px; padding: 0 4px; border: 1px solid var(--border); background: var(--surface); border-radius: var(--radius-sm); cursor: pointer; font-size: 12px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.launch button:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.launch button:disabled { opacity: 0.45; cursor: default; }
.power { display: grid; grid-template-columns: 1fr 10px repeat(3, 1fr); gap: 4px; padding: 0 6px 6px; } /* 锁屏单独一格，注销 / 重启 / 关机成组 */
.power button.risky { font-weight: 500; }
.power button { height: 30px; border: 1px solid var(--border); background: var(--surface); border-radius: var(--radius-sm); cursor: pointer; font-size: 12px; color: var(--text); }
.power button.risky { color: var(--danger); } /* 重启、关机：会中断对方正在做的事 */
.power button:hover:not(:disabled) { background: var(--surface-2); }
.power button.armed { border-color: var(--danger); background: var(--danger); color: #fff; font-weight: 600; }
.info-row { display: flex; gap: 10px; padding: 6px 8px; font-size: 12px; border-top: 1px solid var(--border); }
.info-row span { width: 64px; flex: none; color: var(--text-3); }
:root[lang='en'] .info-row span { width: 108px; } /* 英文标签更长：不加宽会被挤成两三行 */
.info-row b { font-weight: 500; overflow-wrap: anywhere; user-select: text; } /* 只在放不下时断开，不把 UDP 这类词拆成两行 */
.mi.rec { color: var(--danger); }
.tier { font-style: normal; margin-left: 6px; padding: 1px 6px; border-radius: var(--radius-pill); background: linear-gradient(135deg, #f59e0b, #f97316); color: #fff; font-size: 10px; font-weight: 600; vertical-align: 1px; }
.recovering { position: absolute; left: 50%; top: 12px; transform: translateX(-50%); z-index: 4; display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: var(--radius); background: rgba(20, 20, 30, 0.9); color: #fff; font-size: 12px; }
.spinner.small { width: 14px; height: 14px; border-width: 2px; }
.zoom-chip { position: absolute; right: calc(12px + env(safe-area-inset-right)); bottom: calc(12px + env(safe-area-inset-bottom)); z-index: 3; padding: 8px 12px; border: 0; border-radius: var(--radius-pill); background: rgba(20, 20, 30, 0.88); color: #fff; font-size: 12px; }
.xfer-chip { position: absolute; left: calc(12px + env(safe-area-inset-left)); bottom: calc(12px + env(safe-area-inset-bottom)); z-index: 3; padding: 8px 12px; border: 0; border-radius: var(--radius-pill); background: rgba(20, 20, 30, 0.88); color: #fff; font-size: 12px; cursor: pointer; touch-action: none; }
.pad { padding: 4px 8px; line-height: 1.6; }
.xfer { padding: 8px; border-top: 1px solid var(--border); }
.xfer .dir { color: var(--accent); font-weight: 700; }
.xfer .name { font-size: 13px; }
.xfer .err, .hint.err { color: var(--danger); }
.bar-track { height: 4px; border-radius: 2px; background: var(--surface-3); overflow: hidden; margin: 6px 0 4px; }
.bar-track i { display: block; height: 100%; background: var(--accent); transition: width 0.3s; }
.bar-track i.done { background: var(--ok); }
.bar-track i.failed, .bar-track i.canceled { background: var(--text-3); }
</style>
