// 控制端本机的显示与操作偏好（每台电脑 / 每个浏览器各自保存，不同步）
import { reactive, watch } from 'vue';

const KEY = 'uremote.viewPrefs';
const DEFAULTS = {
    view: '', // '' 跟随设置 / contain 适应窗口 / fill 铺满 / original 原始尺寸（1:1，可滚动）
    fps: 0, // 0 自动；15 / 30 / 60 为上限（不超过会员与线路允许的帧率）
    codec: 'auto', // auto / h264 / vp9 / vp8 / av1，下次连接生效
    invertWheel: false, // 反转滚轮方向
    macCtrlCmd: true, // 控制 Mac 时 Ctrl 当 Command 用（本机是 Mac 时不生效）
    fastRender: true, // 低延迟显示：画面到了立即显示，不经浏览器视频缓冲（下次连接生效）
    swapButtons: false, // 交换鼠标左右键
    trackpadSpeed: 1.6, // 手机触控板模式的光标速度
    relayTcp: false, // 中继走 TCP（出境 UDP 被限速的网络更稳），下次连接生效
    hotkeys: true, // 本地快捷键（Ctrl+Alt+Shift+字母）
    confirmDisconnect: false, // 点“断开”需要再点一次确认
    confirmClose: true, // 远程中点窗口的关闭按钮时弹窗确认（可勾选“以后不再询问”）
    shareEdge: 'right', // 键鼠共享：对方电脑在本机屏幕的哪一边
    cursor: 'remote', // 本机光标（始终显示，是主光标）：跟随对方的光标样子（对方不支持时为箭头）/ 箭头 / 小圆点
    v: 4, // 偏好版本（迁移用）
    pinBar: false, // 固定顶部工具条（不自动收起）
    bwcap: 0, // 带宽上限（kbps，0 = 不限）
    sharpen: false, // 画面锐化（缩小显示时文字更清楚，只在本机处理）
    privacyHint: true, // 连上 Windows 电脑、还没设置防窥时提示“去设置”（参考 UU 远程）
    autoPrivacy: false, // 连上 Windows 电脑后自动开启隐私屏（对方本机屏幕变黑，旁人看不到你的操作；参考 UU 防窥模式）
    followScreen: true, // 对方鼠标移到另一块屏时画面自动跟过去
    followFocus: false, // 对方切换前台窗口到另一块屏时画面跟过去
    splitScreens: false, // 对方有多块屏时每块屏单独一个窗口：默认关（先只看主屏），用户在“画面”里打开后才记住
    splitChosen: false, // 用户自己设置过“每块屏单独窗口”（旧版默认开着存下的 true 不算数）
    autoFitRes: false, // 对方分辨率跟随远程窗口大小（Windows，会员）
    micId: '', // 语音通话用的麦克风（空 = 系统默认）
    wheelSpeed: 1, // 滚轮速度倍数
    relSpeed: 1, // 游戏模式鼠标灵敏度倍数
    touchWheel: true, // 手机上画面右侧显示滚轮条（上下拖动就是滚动）
    snippets: [] // 常用文字（发送文字面板里一点就发；最多 20 条，每条 500 字以内）
};
export const FPS_OPTIONS = [0, 15, 30, 60];
/** 滚轮速度 / 游戏模式灵敏度可选倍数 */
export const SPEEDS = [
    [0.5, '慢'],
    [1, '标准'],
    [1.5, '快'],
    [2.5, '很快']
];
export const TRACKPAD_SPEEDS = [
    [1, '慢'],
    [1.6, '中'],
    [2.4, '快'],
    [3.2, '很快']
];
export const CODEC_OPTIONS = [
    ['auto', '自动'],
    ['h264', 'H.264'],
    ['vp9', 'VP9'],
    ['vp8', 'VP8'],
    ['av1', 'AV1']
];

function load() {
    try {
        const saved = JSON.parse(globalThis.localStorage?.getItem(KEY) || '{}');
        const out = { ...DEFAULTS };
        if (['', 'contain', 'fill', 'original'].includes(saved.view)) out.view = saved.view;
        if (FPS_OPTIONS.includes(saved.fps)) out.fps = saved.fps;
        if (CODEC_OPTIONS.some(([k]) => k === saved.codec)) out.codec = saved.codec;
        out.invertWheel = saved.invertWheel === true;
        out.autoPrivacy = saved.autoPrivacy === true;
        out.privacyHint = saved.privacyHint !== false;
        out.macCtrlCmd = saved.macCtrlCmd !== false;
        out.fastRender = saved.fastRender !== false;
        out.swapButtons = saved.swapButtons === true;
        if (TRACKPAD_SPEEDS.some(([v]) => v === saved.trackpadSpeed)) out.trackpadSpeed = saved.trackpadSpeed;
        out.relayTcp = saved.relayTcp === true;
        out.hotkeys = saved.hotkeys !== false;
        out.confirmDisconnect = saved.confirmDisconnect === true;
        out.confirmClose = saved.confirmClose !== false;
        if (['right', 'left', 'top', 'bottom'].includes(saved.shareEdge)) out.shareEdge = saved.shareEdge;
        if (['remote', 'default', 'dot', 'none'].includes(saved.cursor)) out.cursor = saved.cursor;
        if (out.cursor === 'none') out.cursor = 'remote'; // 不再提供“隐藏”：本机光标始终是主光标（跟手）
        if (typeof saved.micId === 'string' && saved.micId.length <= 200) out.micId = saved.micId;
        if (SPEEDS.some(([v]) => v === saved.wheelSpeed)) out.wheelSpeed = saved.wheelSpeed;
        if (SPEEDS.some(([v]) => v === saved.relSpeed)) out.relSpeed = saved.relSpeed;
        out.pinBar = saved.pinBar === true;
        if ([0, 500, 1000, 2000, 4000, 8000].includes(saved.bwcap)) out.bwcap = saved.bwcap;
        out.sharpen = saved.sharpen === true;
        out.followScreen = saved.followScreen !== false;
        out.followFocus = saved.followFocus === true;
        out.splitChosen = saved.splitChosen === true;
        out.splitScreens = out.splitChosen && saved.splitScreens === true; // 旧版默认开、并非用户选择：改为默认只看主屏
        out.autoFitRes = saved.autoFitRes === true;
        out.touchWheel = saved.touchWheel !== false;
        out.snippets = Array.isArray(saved.snippets) ? saved.snippets.filter((t) => typeof t === 'string' && t && t.length <= 500).slice(0, 20) : [];
        return out;
    } catch {
        return { ...DEFAULTS };
    }
}

export const viewPrefs = reactive(load());
// 其他窗口改了偏好（如在远程窗口勾选“以后不再询问”）：本窗口同步，否则本窗口下次保存会把它覆盖回旧值
globalThis.addEventListener?.('storage', (event) => {
    if (event.key === KEY) Object.assign(viewPrefs, load());
});
watch(viewPrefs, (value) => {
    try {
        globalThis.localStorage?.setItem(KEY, JSON.stringify(value));
    } catch {
        /* 隐私模式等不可写 */
    }
});
