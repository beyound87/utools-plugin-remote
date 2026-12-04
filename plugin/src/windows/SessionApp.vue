<script setup>
// 远程会话窗口（控制端）：主窗口传入设备码、密码与外观，窗口内完成连接与控制
import { ref, watch, onMounted, nextTick } from 'vue';
import { t as tr } from '@uremote/shared/i18n';
import { viewPrefs, FPS_OPTIONS, CODEC_OPTIONS } from '@uremote/shared/ui/viewPrefs.js';
import RemoteView from '@uremote/shared/ui/RemoteView.vue';
import { useRemoteSession } from '@uremote/shared/ui/useRemoteSession.js';
import { applyAppearance } from '@uremote/shared/theme';

const child = window.child || null;
// 命令行 AI 助手：经主窗口调用 uTools 自带 AI
const aiWaiters = new Map();
let aiSeq = 0;
const askAi = child
    ? (messages) =>
          new Promise((resolve, reject) => {
              const req = `ai${++aiSeq}`;
              const timer = setTimeout(() => aiWaiters.delete(req) && reject(new Error('AI 没有响应，请稍后再试')), 90000);
              aiWaiters.set(req, { resolve, reject, timer });
              child.send('ai', { req, messages });
          })
    : null;
let receiveDir = '';
let fileConflict = 'rename'; // 同名文件处理（主窗口设置）
const clipboardSync = ref(true);

/** 对方发来的文件写入接收目录（主窗口设置） */
function createSink({ name, size, rel, key, localDir, tag, mtime, replace, conflict, canDelta }) {
    if (!child?.files || !receiveDir) return null;
    // 双栏下载：存到左栏打开的本机文件夹；其他情况存到接收目录。文件夹同步替换同名文件
    const { token, offset, delta } = child.files.openSink(localDir || receiveDir, name, size, rel, key, Boolean(localDir && replace), mtime || 0, ['overwrite', 'rename', 'skip'].includes(conflict) ? conflict : fileConflict === 'ask' ? 'rename' : fileConflict, Boolean(localDir) && canDelta === true); // ask：文件管理里已逐个问过，其余（对方主动发来的）按改名；增量只用于存到本机指定文件夹（覆盖时）
    return {
        write: (data) => child.files.write(token, data),
        ...(delta ? { delta, writeAt: (offset, data) => child.files.writeAt(token, offset, data) } : {}),
        finish: (verify) => ({ path: child.files.finish(token, verify) }),
        abort: (keepPartial) => child.files.abort(token, keepPartial),
        offset
    };
}

// 会员档位在主窗口传来初始化数据后填入（连接时读取）
const sessionOptions = {
    tier: 'free',
    netSignature: child?.netSignature ? () => child.netSignature() : null, // 本机换了网络（如回到局域网）：立即重新找线路
    conflictMode: () => fileConflict,
    punch: child?.punch || null, // 打洞测试（只测量）
    // 本机文件（双栏文件管理）
    localFiles: child?.browse
        ? {
              roots: () => child.browse.roots(),
              startDrag: child.startDrag ? (paths) => child.startDrag(paths) : null,
              canDragOut: () => Boolean(child.canDragOut?.()),
              list: (dir, offset) => child.browse.list(dir, offset),
              walk: (dir) => child.browse.walk(dir),
              mkdir: (parent, name) => child.browse.mkdir(parent, name),
              rename: (parent, name, next) => child.browse.rename(parent, name, next),
              trash: (parent, name) => child.browse.trash(parent, name),
              reader(path) {
                  const r = child.files.openReader(path);
                  let closed = false;
                  return {
                      name: r.name,
                      size: r.size,
                      mtime: r.mtime,
                      key: `${r.size}-${r.mtime}-${r.name.length}`,
                      read: async (offset, length) => child.files.read(r.token, offset, length),
                      close: () => !closed && (closed = true, child.files.closeReader(r.token))
                  };
              }
          }
        : null,
    onUpgrade: (feature) => child?.send('upgrade', feature),
    lockOnEnd: () => lockOnEnd,
    // 交换控制方向：向主窗口要一个一次性口令（主窗口里的被控引擎据此放行对方连回来）
    switchSides: child
        ? () =>
              new Promise((resolve, reject) => {
                  switchWaiter = { resolve, reject, timer: setTimeout(() => reject(new Error('本机没有响应，请稍后再试')), 8000) };
                  child.send('switch-token');
              })
        : null,
    extraIceServers: () => extraIceServers,
    tcp: child?.tcp || null,
    shareBar: child ? (data) => child.send('share-bar', data) : null,
    upnp: child?.upnp || null,
    lanConnect: child?.lanConnect || null,
    createSink,
    clipboard: {
        get auto() {
            return clipboardSync.value && clipboardMode !== 'receive';
        },
        read: () => (clipboardSync.value && clipboardMode !== 'receive' && child?.clipboard ? child.clipboard.read() : ''),
        readHtml: () => (clipboardSync.value && clipboardMode !== 'receive' && child?.clipboard?.readHtml ? child.clipboard.readHtml() : ''),
        write: (text, html) => {
            if (!clipboardSync.value || clipboardMode === 'send' || !child?.clipboard) throw new Error('未开启剪贴板同步');
            child.clipboard.write(text, html);
        },
        readImage: () => {
            const png = clipboardSync.value && clipboardMode !== 'receive' && child?.clipboard?.readImage ? child.clipboard.readImage() : null;
            return png ? new Blob([png], { type: 'image/png' }) : null;
        },
        files: () => (clipboardSync.value && clipboardMode !== 'receive' && child?.clipboard?.files ? child.clipboard.files() : []),
        canReceiveFiles: () => clipboardSync.value && clipboardMode !== 'send' && Boolean(child?.clipboard?.setFiles) && navigator.userAgent.includes('Windows'),
        setFiles: (paths) => (clipboardSync.value && clipboardMode !== 'send' && child?.clipboard?.setFiles ? child.clipboard.setFiles(paths) : false),
        tempDir: () => child?.clipboard?.tempDir?.() || '',
        writeImage: async (blob) => {
            if (!clipboardSync.value || clipboardMode === 'send' || !child?.clipboard?.writeImage) throw new Error('未开启剪贴板同步');
            if (!child.clipboard.writeImage(new Uint8Array(await blob.arrayBuffer()))) throw new Error('写入失败');
        }
    }
};
let switchWaiter = null;
let lockOnEnd = false;
// 远程期间保持本机屏幕常亮（设置项）：窗口可见时申请，切回来后重新申请
let keepAwake = false;
let wakeLock = null;
let wakePending = false;
async function holdAwake() {
    if (!keepAwake || wakeLock || wakePending || document.visibilityState !== 'visible' || remote.state.stage !== 'connected') return;
    wakePending = true;
    try {
        const lock = await navigator.wakeLock?.request('screen');
        if (remote.state.stage !== 'connected') return void lock?.release().catch(() => {}); // 申请期间远程已结束
        wakeLock = lock || null;
        wakeLock?.addEventListener('release', () => (wakeLock = null));
    } catch {
        wakeLock = null;
    } finally {
        wakePending = false;
    }
}
document.addEventListener('visibilitychange', holdAwake);
// AI 操作（MCP）：主窗口转来的单步操作，在本远程窗口里执行后回报结果
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function mcpOp(op, args) {
    const st = remote.state;
    if (st.stage !== 'connected') throw new Error('远程已断开');
    if (op === 'screenshot') {
        const video = document.querySelector('video.screen');
        if (!video || !video.videoWidth) throw new Error('画面还没出来，请稍后再试');
        const scale = Math.min(1, (Number(args.maxWidth) || 1280) / video.videoWidth);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        return { data: canvas.toDataURL('image/jpeg', 0.72).split(',')[1], width: canvas.width, height: canvas.height };
    }
    if (st.mode !== 'full' || st.perms?.input === false) throw new Error('对方只允许查看，不能操作');
    if (st.watching) throw new Error('远程窗口处于观看模式，请先切换为控制');
    if (op === 'input') {
        if (!Array.isArray(args.events)) throw new Error('操作无效');
        remote.sendInput(args.events);
        return true;
    }
    if (op === 'text') {
        remote.sendText(String(args.text || ''));
        return true;
    }
    if (op === 'shell') {
        if (st.perms?.shell === false) throw new Error('对方没有允许命令行');
        if (typeof args.command !== 'string' || !args.command.trim()) throw new Error('缺少要执行的命令');
        if (!st.shell.id) {
            remote.shellOpen();
            for (let i = 0; i < 25 && !st.shell.id; i++) await sleep(200);
            if (!st.shell.id) throw new Error(st.shell.error || '打开对方命令行失败');
            await sleep(600);
        }
        const tab = st.shell; // 执行期间用户切换标签也读这一个
        const start = tab.total || 0;
        remote.shellSwitch(tab.key);
        remote.shellSend(String(args.command ?? ''));
        // 输出停止变化 1.5 秒视为执行完；最长等 timeout 秒（按累计字数判断，不受显示上限截断影响）
        const until = Date.now() + (Number(args.timeout) || 15) * 1000;
        let last = start;
        let quietSince = Date.now();
        while (Date.now() < until) {
            await sleep(300);
            const total = tab.total || 0;
            if (total !== last) {
                last = total;
                quietSince = Date.now();
            } else if (total > start && Date.now() - quietSince > 1500) break;
        }
        const added = Math.min((tab.total || 0) - start, tab.output.length);
        return added > 0 ? tab.output.slice(-added).slice(-20000) : '';
    }
    throw new Error('未知操作');
}
function runMcp(message) {
    mcpOp(message.op, message.args || {}).then(
        (result) => child?.send('mcp-result', { id: message.id, ok: true, result }),
        (error) => child?.send('mcp-result', { id: message.id, ok: false, error: error.message })
    );
}
sessionOptions.onSwitchRefused = () => child?.send('switch-refused');
const remote = useRemoteSession(sessionOptions);
const style = ref('clean');
const title = ref('');
const fit = ref('contain');
const showStats = ref(true);
const startPanel = ref('');
const watchOnly = ref(false); // 从首页“观看模式”进入
const otherSessions = ref([]); // 其他打开的远程（可一键切换） // 从首页“文件传输 / 终端 / 端口映射”进入：连上后直接打开对应面板
let clipboardMode = 'both';
let extraIceServers = []; // 自备中继服务器
/** 主窗口设置里的显示与操作偏好（只接受已知字段与合法值） */
function applyViewPrefs(p) {
    for (const k of ['invertWheel', 'swapButtons', 'relayTcp', 'hotkeys', 'confirmDisconnect', 'confirmClose']) if (typeof p[k] === 'boolean') viewPrefs[k] = p[k];
    if (['', 'contain', 'fill', 'original'].includes(p.view)) viewPrefs.view = p.view;
    if (FPS_OPTIONS.includes(p.fps)) viewPrefs.fps = p.fps;
    if (CODEC_OPTIONS.some(([c]) => c === p.codec)) viewPrefs.codec = p.codec;
    if (['right', 'left', 'top', 'bottom'].includes(p.shareEdge)) viewPrefs.shareEdge = p.shareEdge;
    if (['remote', 'default', 'dot', 'none'].includes(p.cursor)) viewPrefs.cursor = p.cursor === 'none' ? 'remote' : p.cursor; // 不再有“隐藏”：本机光标始终是主光标
}

onMounted(() => {
    child?.onInit((init) => {
        const applied = applyAppearance(init.appearance, Boolean(init.systemDark));
        style.value = applied.style;
        title.value = init.title || '';
        receiveDir = typeof init.receiveDir === 'string' ? init.receiveDir : '';
        fileConflict = ['ask', 'rename', 'overwrite', 'skip'].includes(init.fileConflict) ? init.fileConflict : 'ask';
        initPassword = typeof init.password === 'string' ? init.password : '';
        savePasswords = init.savePasswords === true;
        lockOnEnd = init.lockOnEnd === true;
        keepAwake = init.keepAwake !== false;
        sessionOptions.tier = ['free', 'vip', 'svip'].includes(init.tier) ? init.tier : 'free';
        sessionOptions.pair = init.pair && typeof init.pair.key === 'string' ? { key: init.pair.key, acct: String(init.pair.acct || ''), auto: init.pair.auto === true } : null; // auto 不能丢：同账号自动互加靠它
        sessionOptions.accountAuth = init.accountAuth === true;
        usedSaved = init.usedSaved === true;
        if (init.viewPrefs && typeof init.viewPrefs === 'object') applyViewPrefs(init.viewPrefs);
        extraIceServers = Array.isArray(init.extraIceServers) ? init.extraIceServers.filter((s) => s && /^turns?:/.test(s.urls)).slice(0, 2) : [];
        clipboardSync.value = init.clipboardSync !== false;
        clipboardMode = ['both', 'receive', 'send'].includes(init.clipboardMode) ? init.clipboardMode : 'both';
        fit.value = init.prefs?.fit === 'fill' ? 'fill' : 'contain';
        showStats.value = init.prefs?.stats !== false;
        startPanel.value = ['fm', 'shell', 'tunnel'].includes(init.startPanel) ? init.startPanel : '';
        watchOnly.value = init.watch === true;
        document.title = init.title ? `${init.title} - uRemote` : 'uRemote 远程控制';
        remote.connect({ lan: init.lan && typeof init.lan.host === 'string' ? { host: init.lan.host, port: Number(init.lan.port) || 0 } : null, signalUrl: init.signalUrl, code: init.code, password: init.password, identity: init.identity || null, name: init.name || '', prefs: { preset: init.prefs?.preset, audio: init.prefs?.audio === true, autoRecord: init.prefs?.autoRecord === true, relayTcp: init.prefs?.relayTcp === true } });
    });
    child?.onMessage((message) => {
        if (message.type === 'disconnect') close(); // 录像保存完再关闭
        else if (message.type === 'share-input' && Array.isArray(message.events)) remote.sendInput(message.events);
        else if (message.type === 'share-stop') remote.stopShare();
        else if (message.type === 'mcp' && typeof message.id === 'string') runMcp(message);
        else if (message.type === 'switch-token' && switchWaiter) {
            clearTimeout(switchWaiter.timer);
            const w = switchWaiter;
            switchWaiter = null;
            if (message.error || !message.token) w.reject(new Error(message.error || '暂时无法交换控制方向'));
            else w.resolve({ code: message.code, token: message.token });
        } else if (message.type === 'ai-result' && aiWaiters.has(message.req)) {
            const w = aiWaiters.get(message.req);
            aiWaiters.delete(message.req);
            clearTimeout(w.timer);
            message.ok ? w.resolve(message.text || '') : w.reject(new Error(message.error || 'AI 调用失败'));
        } else if ((message.type === 'appwin-msg' || message.type === 'appwin-closed') && typeof message.key === 'string') {
            const handler = appWinHandlers.get(message.key);
            if (message.type === 'appwin-closed') appWinHandlers.delete(message.key);
            handler?.(message.type === 'appwin-closed' ? { t: 'closed', error: message.error } : message.m);
        } else if (message.type === 'sessions' && Array.isArray(message.list)) otherSessions.value = message.list.filter((s) => s && s.id !== message.self).slice(0, 20);
    });
});

/** 超级桌面：请主窗口开一个程序窗口（uTools 窗口不能 window.open），返回与它收发消息的句柄 */
const appWinHandlers = new Map();
function openWindow(spec, onMessage) {
    if (!child) return null;
    const key = 'aw-' + Math.random().toString(36).slice(2, 10);
    appWinHandlers.set(key, onMessage);
    child.send('appwin-open', { key, title: spec.title, width: spec.width, height: spec.height, rect: spec.rect, cfg: spec.cfg });
    return {
        send: (m) => child.send('appwin-msg', { key, m }),
        close: () => {
            appWinHandlers.delete(key);
            child.send('appwin-close', { key });
        }
    };
}

// 用固定密码连上：主窗口按设置记住密码（临时密码每次会变，不记）
let initPassword = '';
let savePasswords = false;
let usedSaved = false; // 本次用的是记住的密码
// 记住的密码被拒（对方改了密码）：让主窗口忘掉它，下次显示密码框
watch(
    () => [remote.state.stage, remote.state.message],
    ([stage, message]) => {
        if (stage === 'failed' && message === '密码错误' && usedSaved && !remote.lastPassword?.()) {
            usedSaved = false;
            child?.send('forget-password');
        }
    }
);
// 记下对方这次给的权限：首页据此把没开的功能置灰
watch(
    () => remote.state.perms,
    (perms) => perms && remote.state.mode === 'full' && child?.send('perms', { ...perms })
);
watch(
    () => remote.state.authKind,
    (kind) => {
        const pwd = remote.lastPassword?.() || initPassword; // 失败卡片上新输入的密码优先
        if (kind === 'fixed' && savePasswords && pwd) child?.send('remember-password', pwd);
    }
);
// 本次远程结束：把时长与流量交给主窗口累计（每台电脑的连接统计）
watch(
    () => remote.state.summary,
    (sum) => sum && sum.ms > 0 && child?.send('summary', { ms: sum.ms, bytes: sum.bytes || 0, relayBytes: sum.relayBytes || 0 }),
    { flush: 'sync' } // 关窗时窗口马上卸载：必须同步发出，否则会漏记
);
// 对方加入了我的设备：让主窗口刷新列表
watch(
    () => remote.state.paired,
    (on) => on && child?.send('paired')
);
// 状态变化同步给主窗口（用于最近连接、会话列表）
watch(
    () => remote.state.stage,
    (stage) => {
        child?.send('stage', { stage, message: remote.state.message });
        if (stage === 'connected') holdAwake();
        else if (wakeLock) wakeLock.release().catch(() => {});
    }
);

async function close() {
    closing = true; // 本窗口自己发起的关闭：不再弹确认
    await remote.finishRecording(); // 录像保存完再关窗口
    await remote.disconnect(); // “断开时锁定对方电脑”需要先把锁屏指令发出去
    child?.close();
}

function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.();
}

// 置顶小窗：由主窗口改变本窗口的位置、大小与置顶
const canMini = Boolean(child);
function setMini(on) {
    if (on && document.fullscreenElement) document.exitFullscreen?.();
    child?.send('mini', on === 'release' ? 'release' : Boolean(on));
}

function reveal(file) {
    child?.files?.reveal(file);
}

// 直接点窗口的关闭按钮：远程中先弹确认（参考 UU 远程，可勾选“以后不再询问”）；正在录制时先保存录像再关闭
let closing = false;
const askClose = ref(false);
const closeOk = ref(null);
watch(askClose, (open) => open && nextTick(() => closeOk.value?.focus())); // 弹出时聚焦“结束远程”：回车确认，键盘不会发给对方
const dontAskClose = ref(false);
function confirmCloseWindow() {
    if (dontAskClose.value) viewPrefs.confirmClose = false;
    askClose.value = false;
    close();
}
window.addEventListener('beforeunload', (event) => {
    if (!closing && remote.state.stage === 'connected' && viewPrefs.confirmClose) {
        event.preventDefault();
        event.returnValue = false;
        askClose.value = true;
        return;
    }
    if (remote.state.recording && !closing) {
        event.preventDefault();
        event.returnValue = false;
        closing = true;
        close();
        return;
    }
    remote.disconnect();
});
</script>

<template>
    <RemoteView :remote="remote" :ask-ai="askAi" :open-window="child ? openWindow : null" @fit="(size) => child?.send('fit', size)" :style="style" :title="title" :fit="fit" :show-stats="showStats" :auto-clipboard="clipboardSync" :start-panel="startPanel" :watch-only="watchOnly" :other-sessions="otherSessions" @switch="(id) => child?.send('switch-session', id)" @thumb="(img) => child?.send('thumb', img)" can-reveal :can-mini="canMini" @mini="setMini" @opacity="(v) => child?.send('opacity', v)" @close="close" @fullscreen="fullscreen" @reveal="reveal" />
    <div v-if="askClose" class="close-ask" data-local-keys @click.self="askClose = false" @keydown.esc.stop.prevent="askClose = false">
        <div class="close-card">
            <b>{{ tr('结束远程并关闭窗口？') }}</b>
            <p>{{ tr('对方电脑不受影响，之后可随时重新连接。') }}</p>
            <label><input v-model="dontAskClose" type="checkbox" /> {{ tr('以后不再询问') }}</label>
            <div class="close-acts"><button class="btn" @click="askClose = false">{{ tr('取消') }}</button><button ref="closeOk" class="btn primary" autofocus @click="confirmCloseWindow">{{ tr('结束远程') }}</button></div>
        </div>
    </div>
</template>

<style>
/* 只作用于本窗口（所有窗口共用一份样式表，不能写成全局 html, body） */
html:has(body[data-page='session']), body[data-page='session'], body[data-page='session'] #app { height: 100%; background: #000; }
body[data-page='session'] .close-ask { position: fixed; inset: 0; z-index: 9999; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.45); }
body[data-page='session'] .close-card { width: min(360px, 90vw); display: flex; flex-direction: column; gap: 10px; padding: 18px 20px; border-radius: var(--radius-lg); background: var(--surface); color: var(--text); box-shadow: var(--shadow-lg); font-size: 13px; }
body[data-page='session'] .close-card b { font-size: 15px; }
body[data-page='session'] .close-card p { margin: 0; color: var(--text-2); line-height: 1.6; }
body[data-page='session'] .close-card label { display: flex; align-items: center; gap: 6px; color: var(--text-2); cursor: pointer; }
body[data-page='session'] .close-acts { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
</style>
