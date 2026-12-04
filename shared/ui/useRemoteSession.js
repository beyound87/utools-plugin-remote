// 控制端会话状态（插件会话窗口与网页端共用）
import { reactive, shallowRef, watch } from 'vue';
import { connectAsController, connectViaLan } from '../src/signal.js';
import { startControllerSession } from '../src/rtc.js';
import { normalizeDeviceCode } from '../src/identity.js';
import { createFileHub, blobSource, downloadSink, downloadLimit, CLIPBOARD_IMAGE_MAX, formatBytes, printable, printTooBig } from '../src/files.js';
import { safeFileName, safeRelPath } from '../src/transfer.js';
import { clipboardHtmlFits } from '../src/protocol.js';
// 对方主动推送时拒收的文件类型（可执行程序、脚本、快捷方式）
const UNSOLICITED_BLOCK = /\.(exe|dll|com|scr|msi|msp|msc|pif|bat|cmd|ps1|psm1|ps1xml|vbs|vbe|js|mjs|cjs|jse|wsf|wsh|hta|lnk|url|reg|cpl|inf|scf|jar|sh|command|app|appimage|desktop|py|pyw|asar|node|chm|iso|img|vhdx?|application|appx|msix|gadget|docm|xlsm|pptm)$/i;
import { sessionTier, tierHas, requiredTierName, FEATURE_NAMES } from '../src/entitlement.js';
import { viewPrefs } from './viewPrefs.js';
import { REQUEST_PASSWORD } from '../src/auth.js';
import { pipeTunnel, validTunnel } from '../src/tunnel.js';

const STAGE_TEXT = {
    finding: '正在寻找对方…',
    connecting: '正在建立线路…',
    verifying: '正在验证密码…',
    verified: '验证通过',
    consent: '等待对方确认…',
    reconnecting: '网络不稳定，正在恢复…',
    connected: '',
    failed: '',
    ended: '远程已结束'
};

export const ROUTE_TEXT = { lan: '局域网直连', direct: '直连', relay: '中继' };
/** 剪贴板同步的文字长度上限（单条控制消息不超过 64 KB） */
export const CLIPBOARD_MAX = 16000;
const RECONNECT_GRACE_MS = 5000;
export const CHAT_MAX = 2000;

/**
 * @param {object} [options]
 * @param {(offer: {id: number, name: string, size: number}) => object|null} [options.createSink] 接收文件的保存方式（默认浏览器下载）
 * @param {{read?: Function, write?: Function, readImage?: () => Promise<Blob|null>, writeImage?: (blob: Blob) => Promise<void>|void, auto?: boolean}} [options.clipboard] 本机剪贴板读写
 * @param {{preset?: string, audio?: boolean}} [options.prefs] 连上后自动应用的偏好（可在 connect 时覆盖）
 * @param {{roots: Function, list: Function, reader: Function}} [options.localFiles] 本机文件（插件提供，用于双栏文件管理）
 * @param {string} [options.tier] 本机会员档位（网页端没有账号，按免费；本次远程的有效档位取双方较高者）
 * @param {(feature: string) => void} [options.onUpgrade] 用户点了需要会员的功能（插件打开会员页；网页端提示）
 * @param {() => object[]} [options.extraIceServers] 用户自备的中继服务器（插件设置）
 * @param {number} [options.fpsCap] 固定帧率上限（屏幕墙用，不读写本机偏好）
 * @param {boolean} [options.monitor] 屏幕墙的监控会话（只看不操作，被控端免空闲断开）
 * @param {{map: (port: number) => Promise<string|null>, unmapAll: Function}} [options.upnp] 路由器端口映射（插件）
 * @param {(host: string, port: number, handlers: object) => {send: Function, close: Function}} [options.lanConnect] 局域网直连（插件）
 */
export function useRemoteSession(options = {}) {
    const state = reactive({
        paired: false, // 本次远程已把对方加入我的设备
        summary: null, // 结束后的本次摘要 { ms, bytes, routes }
        relayTcpForced: false, // 插件设置里已开启“中继走 TCP”（远程窗口里的开关不能关掉它）
        watching: false, // 观看模式：不向对方发送任何操作、剪贴板与文件
        apps: [], // 对方支持快速打开的系统工具
        authKind: '', // 本次用的是固定密码（fixed）还是其他（临时密码、请求控制等）
        stage: 'idle', // idle | finding | connecting | verifying | consent | connected | reconnecting | failed | ended
        message: '',
        mode: 'full',
        screens: [],
        screen: null,
        stats: null,
        notice: '', // 运行中的提示（如对方窗口需要管理员权限）
        secureDesktop: false, // 对方电脑正显示系统安全界面（UAC 确认框、锁屏），远程看不到也操作不了
        peers: 0, // 另有几人同时在远程这台电脑
        transfers: [], // 文件传输列表
        remoteClipboard: '', // 对方最近复制的文字
        remoteImage: null, // 对方最近复制的图片 { url, size }
        chat: [], // { from: 'me' | 'peer', text, at }
        unread: 0,
        recording: null, // { startedAt, bytes } 正在本地录制
        sysinfo: null, // 对方电脑的系统概况
        peerPerf: null, // 对方发送端实况：采集 / 编码帧率、编码器、受限原因、发送排队时间
        localCursor: false, // 本机绘制对方光标中（对方已隐藏它自己的光标）
        cursorShape: 'default', // 对方当前的光标形状（CSS 光标名）
        preset: 'balanced', // 画质偏好（对方确认后更新）
        fps: 0, // 帧率上限（0 自动，对方确认后更新）
        prefsVersion: 0, // 本设备单独记住的设置有变化时加一（界面据此刷新“恢复默认”）
        bwcap: 0, // 带宽上限（kbps，对方确认后更新；旧版对方不认识时保持 0，界面不会误显示已限速）
        codec: '', // 实际使用的画面编码
        casting: false, // 正在把本机画面投给对方
        voice: null, // 语音通话 { peerMic }
        tunnels: [], // 端口映射 { localPort, host, port, conns, error }
        sync: null, // 文件夹同步状态 { direction, busy, text }
        watermark: '', // 对方要求显示的水印文字
        sharing: '', // 键鼠共享：远程窗口缩成的屏幕边缘（right / left / top / bottom），'' 为未开启
        resolution: null, // 对方当前屏幕分辨率 { current, modes, changed, error, busy }
        camera: '', // 远程摄像头：'' / 'pending' 等对方允许 / 'on'
        privacy: false, // 对方隐私屏开启中
        waitingRestart: null, // { since } 等待对方重启后上线
        relayQuota: null, // 对方告知的中继额度状态
        fs: { path: '', parent: '', sep: '\\', roots: [], entries: [], total: 0, loading: false, error: '' }, // 远程文件管理器
        audio: false, // 远程声音是否开启（对方确认后更新）
        platform: '', // 对方系统（win32 / darwin / linux），用于显示对应的组合键
        tier: options.tier || 'free', // 本次远程的有效档位
        perms: { input: true, clipboard: true, files: true, browse: true, audio: true, shell: false }, // 对方授予的权限
        punch: null, // 打洞测试结果（只测量）
        winRects: [], // 超级桌面：对方各程序窗口在画面中的位置（0~1）
        shell: null, // 当前显示的命令行标签（见下方 shells）
        shells: [], // 远程命令行标签（最多 4 个，对方同时最多开 4 个）
        procs: { list: [], total: 0, memTotal: 0, loading: false, error: '', at: 0 }, // 任务管理器
        canRetry: false
    });
    const stream = shallowRef(null);
    let session = null;
    let hub = null;
    let statsTimer = null;
    let noticeTimer = null;
    let lastParams = null;
    const CURSOR_SHAPES = new Set(['default', 'text', 'wait', 'crosshair', 'nwse-resize', 'nesw-resize', 'ew-resize', 'ns-resize', 'move', 'not-allowed', 'pointer', 'progress', 'help', 'none']);
    let chatSeq = 0; // 聊天消息序号（只增不减）
    /** 有鼠标的设备（电脑）：才请求本机绘制光标。手机 / 平板触控时屏幕上没有本机光标，对方的光标不能藏 */
    const finePointer = () => (typeof matchMedia === 'function' ? matchMedia('(any-pointer: fine)').matches : true) && !options.touch;
    let autoPrivacyDone = false; // 本窗口已自动开过隐私屏
    let disposed = false; // 用户已关闭：之后迟到的 connect 一律不执行
    let everConnected = false;
    let userClosed = false;
    let lastClipboard = ''; // 最近一次同步过的剪贴板内容（两个方向共用，防止来回回传）
    let lastTooLong = -1;
    let lastBytes = null; // 上次统计的累计接收字节（算码率）
    let wasLive = false; // 本窗口曾经连上过
    let resumeQueue = []; // 重连后要自动续传的文件 { id, dir }
    let lastLiveKey = ''; // 上次连上的是哪台（设备码或局域网地址）
    let resumeCancelled = false; // 续传期间点了“全部取消”
    /** 分批续传：每 20 个看一下，正在传的超过 40 个就等一等（不一次打开几百个文件，对方排队也不超限） */
    async function runResume(queue, gen) {
        resumeCancelled = false;
        let n = 0;
        for (let i = 0; i < queue.length; i++) {
            if (state.stage !== 'connected' || connectGen !== gen || resumeCancelled) return;
            if (retryFile(queue[i].id, queue[i].dir)) n += 1;
            if ((i + 1) % 20 === 0) {
                while (activeCount() > 40 && state.stage === 'connected' && connectGen === gen && !resumeCancelled) await new Promise((r) => setTimeout(r, 500));
            }
        }
        if (n) notice(`已重新连上，自动续传 ${n} 个没传完的文件`, 4000);
    }
    let autoRetry = 0;
    let autoRetryTimer = null;
    let stableTimer = null;

    let liveSince = 0; // 本次远程开始时间（重连不重新计时）
    let restarting = false; // 正在主动重连：旧会话的“结束”不生成摘要
    let bytesBefore = 0; // 重连前已接收的字节（每条新线路统计从 0 开始）
    let summarized = false;
    let relayBytes = 0; // 本次远程中经中继接收的字节（连接统计：看中继额度花在哪台电脑上）
    const routesSeen = new Set();
    function setStage(stage, message) {
        state.stage = stage;
        state.message = message || STAGE_TEXT[stage] || '';
        if (stage === 'connected') {
            lastLiveKey = lastParams?.code || lastParams?.lan?.host || '';
            if (resumeQueue.length) {
                const queue = resumeQueue;
                resumeQueue = [];
                const gen = connectGen;
                setTimeout(() => runResume(queue, gen), 1500); // 等对方的文件通道就绪
            }
            if (lastParams?.noOwnRelay) lastParams.noOwnRelay = false; // 自备中继只是这一次没连上：之后重连照常优先用它
            if (!liveSince) liveSince = Date.now();
            summarized = false;
            state.summary = null;
            everConnected = true;
            wasLive = true;
            clearTimeout(stableTimer);
            stableTimer = setTimeout(() => state.stage === 'connected' && (autoRetry = 0), 30000); // 稳定 30 秒后重置自动重连次数
            if (state.waitingRestart) {
                clearInterval(restartTimer);
                state.waitingRestart = null;
            }
        }
        // 连上过的远程因网络断开：自动重新连接（2 / 5 / 10 秒后，最多 3 次）；密码错误、被拒绝等不重连；无密码请求不重连（避免反复弹窗打扰对方）
        if (stage === 'failed' && wasLive && !userClosed && !lastParams?.request && !lastParams?.scan && autoRetry < 5 && !/密码|拒绝|不接受|已结束|结束了远程|动态码|权限|版本|禁止|黑名单/.test(message || '')) {
            autoRetry += 1;
            const delay = [2000, 5000, 10000, 15000, 20000][autoRetry - 1];
            state.message = `${message}，${delay / 1000} 秒后自动重新连接（第 ${autoRetry} 次）`;
            clearTimeout(autoRetryTimer);
            autoRetryTimer = setTimeout(() => !userClosed && state.stage === 'failed' && reconnect(), delay);
        } else if (stage === 'failed' && everConnected && !userClosed && !lastParams?.scan && hiddenAt && Date.now() - shownAt < 60000 && shownAt > hiddenAt) setTimeout(() => !userClosed && state.stage === 'failed' && reconnect(), 500);
        if ((stage === 'failed' || stage === 'ended') && liveSince && !restarting) {
            // 本次远程摘要：时长、接收的数据量、走过的线路（结束卡片上显示）
            state.summary = { ms: Date.now() - liveSince, bytes: (state.stats?.bytesReceived || 0) + bytesBefore, relayBytes, routes: [...routesSeen] };
            liveSince = 0;
            relayBytes = 0;
            bytesBefore = 0;
            summarized = true; // 这一段已计入摘要：随后的自动重连不再累计它
        }
        if (stage === 'failed' || stage === 'ended') {
            if (state.sharing) stopShare();
            if (recorder) stopRecording();
            state.casting = false;
            stopVoiceLocal();
            clearInterval(statsTimer);
            hub?.close();
            state.canRetry = Boolean(lastParams) && !userClosed;
        }
    }

    function notice(text, ms = 6000) {
        state.notice = String(text).slice(0, 200);
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => (state.notice = ''), ms);
    }

    async function onRemoteClipboard(text, html = '') {
        if (typeof text !== 'string' || !text || text.length > CLIPBOARD_MAX) return;
        lastClipboard = text;
        state.remoteClipboard = text;
        if (options.clipboard?.write) {
            try {
                await options.clipboard.write(text, typeof html === 'string' && html.length <= 48000 ? html : '');
                notice(html ? '已同步对方复制的内容（保留格式），可直接粘贴' : '已同步对方复制的文字，可直接粘贴', 3000);
            } catch {
                notice('对方复制了一段文字，可在“剪贴板”里查看并复制', 4000);
            }
        } else notice('对方复制了一段文字，可在“剪贴板”里查看并复制', 4000);
    }

    /** 对方复制的图片：放进剪贴板面板预览；插件直接写入本机剪贴板 */
    function remoteImageSink({ size }) {
        if (size > CLIPBOARD_IMAGE_MAX) return null;
        const parts = [];
        return {
            write: (data) => parts.push(data.slice()),
            async finish() {
                const blob = new Blob(parts, { type: 'image/png' });
                if (state.remoteImage?.url) URL.revokeObjectURL(state.remoteImage.url);
                state.remoteImage = { url: URL.createObjectURL(blob), size: blob.size, blob };
                lastImageHash = await hashBlob(blob);
                if (options.clipboard?.writeImage) {
                    try {
                        await options.clipboard.writeImage(blob);
                        notice('已同步对方复制的图片，可直接粘贴', 3000);
                    } catch {
                        notice('对方复制了一张图片，可在“剪贴板”中查看', 4000);
                    }
                } else notice('对方复制了一张图片，可在“剪贴板”中查看', 4000);
                return { clipboard: true };
            },
            abort: () => (parts.length = 0)
        };
    }

    /** 对方复制的文件：存到临时目录并放进本机剪贴板（插件） */
    const clipBatches = new Map();
    function remoteFilesSink(offer) {
        if (!options.clipboard?.setFiles || !options.createSink || !options.clipboard.canReceiveFiles?.()) return null;
        const batch = /^clip-[a-z0-9]+$/.test(offer.rel || '') ? offer.rel : 'clip-x';
        const sink = options.createSink({ ...offer, localDir: options.clipboard.tempDir(), rel: batch, key: '' });
        if (!sink) return null;
        return {
            write: (data) => sink.write(data),
            async finish() {
                const result = await sink.finish();
                const list = [...(clipBatches.get(batch) || []), result.path];
                clipBatches.set(batch, list);
                if (clipBatches.size > 10) clipBatches.delete(clipBatches.keys().next().value);
                lastFilesSig = list.join('|');
                if (options.clipboard.setFiles(list)) notice(`对方复制了 ${list.length} 个文件，已放进本机剪贴板，可直接粘贴`, 4000);
                else notice('对方复制的文件已收到，但无法放进本机剪贴板', 4000);
                return { clipboard: true };
            },
            abort: () => sink.abort()
        };
    }

    let lastImageHash = '';
    async function hashBlob(blob) {
        try {
            const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
            return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
        } catch {
            return '';
        }
    }

    /** 把一张图片放到对方剪贴板（内容没变则跳过） */
    async function sendClipboardImage(blob, force = true) {
        if (!hub || !blob || state.mode !== 'full' || state.stage !== 'connected') return false;
        if (blob.size > CLIPBOARD_IMAGE_MAX) {
            notice('图片太大（超过 20 MB），未同步');
            return false;
        }
        const hash = await hashBlob(blob);
        if (!force && hash && hash === lastImageHash) return false;
        lastImageHash = hash;
        hub.send({ ...blobSource(blob), name: 'clipboard.png', purpose: 'clipboard' });
        return true;
    }

    // 上次看的屏幕（参考 RustDesk）：每台电脑记住最后选的那块屏，重连或下次连接时自动切回
    const LAST_SCREEN_KEY = 'uremote.lastScreen';
    function lastScreens() {
        try {
            const map = JSON.parse(globalThis.localStorage?.getItem(LAST_SCREEN_KEY) || '{}');
            return map && typeof map === 'object' ? map : {};
        } catch {
            return {};
        }
    }
    function rememberScreen(code, screen) {
        if (!code || !String(screen || '').startsWith('screen:')) return;
        const map = lastScreens();
        if (map[code] === screen) return;
        delete map[code];
        map[code] = screen;
        const keys = Object.keys(map);
        for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete map[k];
        try {
            globalThis.localStorage?.setItem(LAST_SCREEN_KEY, JSON.stringify(map));
        } catch {
            /* 不可写时不记 */
        }
    }

    // 每台设备单独记住的连接设置（参考 RustDesk / ToDesk）：只在用户手动改时记下，下次连这台时优先套用
    const DEVICE_PREFS_KEY = 'uremote.devicePrefs';
    const DEVICE_PREF_KEYS = ['preset', 'fps', 'bwcap', 'audio', 'view'];
    function devicePrefsAll() {
        try {
            const map = JSON.parse(globalThis.localStorage?.getItem(DEVICE_PREFS_KEY) || '{}');
            return map && typeof map === 'object' ? map : {};
        } catch {
            return {};
        }
    }
    function devicePref(code = lastParams?.code) {
        const saved = code ? devicePrefsAll()[code] : null;
        return saved && typeof saved === 'object' ? saved : {};
    }
    function rememberDevicePref(patch) {
        const code = lastParams?.code;
        if (!code || options.monitor) return;
        const map = devicePrefsAll();
        const next = { ...(map[code] || {}) };
        for (const [k, v] of Object.entries(patch)) if (DEVICE_PREF_KEYS.includes(k)) next[k] = v;
        next.at = Date.now();
        map[code] = next;
        state.prefsVersion += 1;
        const codes = Object.keys(map).sort((a, b) => (map[a].at || 0) - (map[b].at || 0));
        for (const k of codes.slice(0, Math.max(0, codes.length - 100))) delete map[k];
        try {
            globalThis.localStorage?.setItem(DEVICE_PREFS_KEY, JSON.stringify(map));
        } catch {
            /* 不可写时不记 */
        }
    }
// 每台设备用过的端口映射（下次连这台时一键添加；只存规则，不自动开启）
    const TUNNELS_KEY = 'uremote.tunnelRules';
    function tunnelRulesAll() {
        try {
            const map = JSON.parse(globalThis.localStorage?.getItem(TUNNELS_KEY) || '{}');
            return map && typeof map === 'object' ? map : {};
        } catch {
            return {};
        }
    }
    function writeTunnelRules(map) {
        state.prefsVersion += 1;
        try {
            globalThis.localStorage?.setItem(TUNNELS_KEY, JSON.stringify(map));
        } catch {
            /* 不可写时不记 */
        }
    }
    function savedTunnels() {
        const list = lastParams?.code ? tunnelRulesAll()[lastParams.code] : null;
        return state.prefsVersion >= 0 && Array.isArray(list) ? list : [];
    }
    function rememberTunnel(rule) {
        const code = lastParams?.code;
        if (!code || options.monitor) return;
        const map = tunnelRulesAll();
        const same = (r) => r.localPort === rule.localPort && r.host === rule.host && r.port === rule.port;
        map[code] = [{ localPort: rule.localPort, host: rule.host, port: rule.port }, ...(map[code] || []).filter((r) => !same(r))].slice(0, 8);
        const codes = Object.keys(map);
        for (const k of codes.slice(0, Math.max(0, codes.length - 100))) delete map[k];
        writeTunnelRules(map);
    }
    function forgetTunnel(rule) {
        const code = lastParams?.code;
        if (!code) return;
        const map = tunnelRulesAll();
        map[code] = (map[code] || []).filter((r) => !(r.localPort === rule.localPort && r.host === rule.host && r.port === rule.port));
        if (!map[code].length) delete map[code];
        writeTunnelRules(map);
    }
    function forgetDevicePrefs() {
        const code = lastParams?.code;
        if (!code) return;
        const map = devicePrefsAll();
        delete map[code];
        state.prefsVersion += 1;
        try {
            globalThis.localStorage?.setItem(DEVICE_PREFS_KEY, JSON.stringify(map));
        } catch {
            /* 忽略 */
        }
    }

    function applyPrefs() {
        const prefs = { ...(options.prefs || {}), ...(lastParams?.prefs || {}) };
        const own = options.monitor ? {} : devicePref(); // 这台设备单独记住的设置优先
        const preset = typeof own.preset === 'string' ? own.preset : prefs.preset;
        if (preset && preset !== 'balanced') session?.sendControl({ type: 'quality', preset });
        const audio = typeof own.audio === 'boolean' ? own.audio : prefs.audio;
        if (audio && allowed('audio', false) && can('remoteAudio', false)) session?.sendControl({ type: 'audio', on: true });
        if (options.monitor) session?.sendControl({ type: 'monitor' });
        const fps = options.fpsCap ?? (Number.isInteger(own.fps) ? own.fps : viewPrefs.fps);
        if (fps) session?.sendControl({ type: 'fps', fps });
        const bwcap = Number.isInteger(own.bwcap) ? own.bwcap : viewPrefs.bwcap;
        if (bwcap && !options.monitor) session?.sendControl({ type: 'bwcap', kbps: bwcap });
        if ((viewPrefs.followScreen || viewPrefs.followFocus) && !options.monitor) session?.sendControl({ type: 'follow', on: true, focus: viewPrefs.followFocus, mouse: viewPrefs.followScreen });
        // 自动录制：画面到达后开始；重连后继续录成新文件
        if (prefs.autoRecord && !recorder) {
            if (!can('autoRecord', false)) notice('自动录制需要 VIP，本次未录制', 4000);
            else setTimeout(() => state.stage === 'connected' && !recorder && startRecording(true), 1500);
        }
    }

    // ---------- 远程文件管理器 ----------
    let fsReq = 0;
    const downloadTargets = new Map(); // 下载标签 → 本机保存目录
    let fsPending = {};
    function browse(type, data = {}) {
        if (!session || state.mode !== 'full' || state.watching) return;
        if (!allowed('browse') || !can('fileManager')) return;
        const req = `r${++fsReq}`;
        fsPending[req] = type;
        state.fs.loading = true;
        state.fs.error = '';
        session.sendControl({ type, req, ...data });
    }
    // 文件夹同步用的请求（等待对方回复的 Promise）
    const fsWaiters = new Map();
    function browseAsk(type, data) {
        const req = `w${++fsReq}`;
        return new Promise((resolve, reject) => {
            if (!session) return reject(new Error('连接已断开'));
            const timer = setTimeout(() => (fsWaiters.delete(req), reject(new Error('对方没有响应'))), 20000);
            fsWaiters.set(req, (message) => (clearTimeout(timer), message.ok ? resolve(message) : reject(new Error(message.error || '操作失败'))));
            session.sendControl({ type, req, ...data });
        });
    }
    async function walkRemote(dir, purpose = '') {
        const out = [];
        let offset = 0;
        let truncated = false;
        let sep = '\\';
        for (;;) {
            const page = await browseAsk('fs-walk', { path: dir, offset, ...(purpose ? { purpose } : {}) });
            out.push(...(Array.isArray(page.entries) ? page.entries : []));
            truncated = truncated || page.truncated;
            sep = page.sep === '/' ? '/' : '\\';
            if (!page.more || out.length >= 5000) break;
            offset = out.length;
        }
        return { entries: out, truncated, sep };
    }
    const joinRemote = (dir, rel, name, sep) => [dir.replace(/[\\/]+$/, ''), ...(rel ? rel.split('/') : []), name].join(sep);
    /** 文件夹同步：push 把本机文件夹同步到对方文件夹，pull 反过来；只传对方没有、或这边更新过的文件（不删除任何文件） */
    const SYNC_BATCH = 20;
    const activeCount = () => state.transfers.filter((t) => ['queued', 'waiting', 'sending', 'receiving'].includes(t.state)).length;
    const waitQuiet = async (limit) => {
        while (activeCount() > limit && session) await new Promise((r) => setTimeout(r, 400));
    };
    /**
     * 从对方拉一批文件：对方是逐个串行发的，这边同时只能看到 1 个在收，光看“进行中”会把几千个请求一下全发出去，
     * 超出对方队列上限的被拒绝后就静默漏掉。这里按“已请求、对方还没开始发”的数量限流，并统计被拒绝的
     */
    function pullTracker(tag) {
        const jobGen = connectGen; // 只属于这一次连接：重连后旧任务自行退出
        const job = syncTargets.get(tag);
        const total = job.allow.size;
        const asked = new Set();
        let requested = 0;
        let failed = 0;
        // 对方拒绝时把这个文件从清单里划掉：之后迟到的也不收，计数始终一致
        const pending = () => Math.max(0, requested - (total - job.allow.size));
        return {
            /** k：接收端规整后的名字（大小写、特殊字符不同的两个文件规整后可能相同，只请求一次） */
            get(path, rel, k) {
                if (asked.has(k)) return void (failed += 1);
                asked.add(k);
                requested += 1;
                browseAsk('fs-get', { path, rel, tag }).catch(() => job.allow.delete(k) && (failed += 1));
            },
            async wait(limit) {
                let last = -1;
                let still = Date.now();
                while (session && pending() + activeCount() > limit) {
                    if (state.stage !== 'connected' || connectGen !== jobGen) throw new Error('连接已断开，已停止');
                    if (folderJobCancelled) throw new Error('已全部取消');
                    // 进度也算“有动静”：单个大文件传好几分钟时数量不变但字节在涨，不能当成卡住
                    const bytes = state.transfers.reduce((sum, t) => sum + (['receiving', 'sending'].includes(t.state) ? t.done || 0 : 0), 0);
                    const now = `${pending()}|${activeCount()}|${job.allow.size}|${bytes}`;
                    if (now !== last) (last = now), (still = Date.now());
                    else if (Date.now() - still > 120000) throw new Error('对方长时间没有发送文件，已停止');
                    await new Promise((r) => setTimeout(r, 400));
                }
            },
            failed: () => failed
        };
    }
    let folderJobCancelled = false; // “全部取消”：正在进行的文件夹上传 / 下载 / 同步在下一批前停下
    async function syncFolder(direction, localDir, remoteDir) {
        if (state.sync?.busy) return;
        folderJobCancelled = false; // 新任务：之前的取消不再算数
        if (!session || state.stage !== 'connected' || state.mode !== 'full' || !options.localFiles?.walk) return;
        if (!allowed('files')) return;
        if (!allowed('browse') || !allowed('files') || !can('folderSync')) return;
        state.sync = { direction, busy: true, text: '正在比较两边的文件…' };
        try {
            const local = await options.localFiles.walk(localDir);
            const remote = await walkRemote(remoteDir);
            if (local.truncated || remote.truncated) throw new Error('文件夹里的文件太多（超过 5000 个）或层级太深，请选一个更小的子文件夹再同步');
            // 接收方会把文件名里的特殊字符换掉：比较时两边都按同样规则规整
            const key = (e) => `${safeRelPath(e.rel)}/${safeFileName(e.name)}`.toLowerCase();
            const [from, to] = direction === 'push' ? [local.entries, remote.entries] : [remote.entries, local.entries];
            const target = new Map(to.map((e) => [key(e), e]));
            let conflicts = 0;
            // 对方没有，或这边更新（容差 2 秒）的才传；对方更新的不覆盖，只计数提示
            const changed = from.filter((e) => {
                const t = target.get(key(e));
                if (!t) return true;
                if (e.mtime > t.mtime + 2000) return true;
                if (t.size !== e.size || t.mtime > e.mtime + 2000) conflicts += t.size !== e.size ? 1 : 0;
                return false;
            });
            const skipNote = conflicts ? `；${conflicts} 个文件对方的更新，未覆盖` : '';
            if (!changed.length) {
                state.sync = { direction, busy: false, text: `两边已经一致，无需同步${skipNote}` };
                return;
            }
            const sep = remote.sep || state.fs.sep || '\\';
            const tag = `sync-${[...crypto.getRandomValues(new Uint8Array(8))].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
            if (direction === 'pull') syncTargets.set(tag, { dir: localDir, allow: new Set(changed.map(key)), remoteDir, sep, relStrip: 0 }); // 记下来源：失败的文件可单个重试
            const pull = direction === 'pull' ? pullTracker(tag) : null;
            for (let i = 0; i < changed.length; i += SYNC_BATCH) {
                if (!session || state.stage !== 'connected') throw new Error('连接已断开');
                if (folderJobCancelled) throw new Error('已全部取消');
                state.sync = { direction, busy: true, text: `正在${direction === 'push' ? '上传' : '下载'}：${Math.min(i + SYNC_BATCH, changed.length)} / ${changed.length} 个文件${skipNote}` };
                for (const e of changed.slice(i, i + SYNC_BATCH)) {
                    if (direction === 'push') sendRetryable(() => ({ ...options.localFiles.reader(joinRemote(localDir, e.rel, e.name, local.sep)), dir: remoteDir, rel: e.rel || undefined, tag }));
                    else pull.get(joinRemote(remoteDir, e.rel, e.name, sep), e.rel, key(e));
                }
                if (pull) await pull.wait(SYNC_BATCH / 2);
                else await waitQuiet(SYNC_BATCH / 2); // 一批传得差不多了再发下一批（避免同时打开几千个文件）
            }
            if (pull) await pull.wait(0);
            else await waitQuiet(0);
            if (!session || state.stage !== 'connected') throw new Error('连接已断开，部分文件可能没有同步');
            const bad = (pull ? pull.failed() : 0) + state.transfers.filter((t) => t.tag === tag && t.state === 'failed').length;
            state.sync = { direction, busy: false, text: `同步完成：${direction === 'push' ? '上传' : '下载'}了 ${changed.length - bad} 个文件${bad ? `，${bad} 个失败（可在传输列表里重试）` : ''}${skipNote}` };
        } catch (error) {
            state.sync = { direction, busy: false, text: `同步失败：${error.message}` };
        } finally {
            for (const [t, job] of syncTargets) if (!job.allow.size) syncTargets.delete(t);
        }
    }
    const syncTargets = new Map(); // 同步下载标签 → { dir, allow: 允许接收的文件, replace: 是否覆盖同名 }
    const lastSegment = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '文件夹';
    /** 整个文件夹下载到本机（保留子目录结构；同名文件自动改名，不覆盖） */
    async function downloadFolder(remoteDir, localDir) {
        if (state.sync?.busy) return notice('上一个文件夹任务还没完成');
        folderJobCancelled = false; // 新任务：之前的取消不再算数
        if (!session || state.stage !== 'connected' || state.mode !== 'full' || !options.createSink || typeof localDir !== 'string') return; // 空字符串：存到文件接收目录
        if (!allowed('browse') || !allowed('files') || !can('fileManager')) return;
        const folder = safeFileName(lastSegment(remoteDir));
        state.sync = { direction: 'pull', busy: true, text: `正在读取「${folder}」里的文件…` };
        try {
            const remote = await walkRemote(remoteDir, 'download');
            if (remote.truncated) throw new Error('文件夹里的文件太多（超过 5000 个）或层级太深，请选一个更小的子文件夹');
            if (!remote.entries.length) return (state.sync = { direction: 'pull', busy: false, text: `「${folder}」是空文件夹` });
            // 再次下载同一个文件夹（上次中断、或只更新了几个文件）：本机已有、大小和修改时间都相同的文件不再下载
            let same = 0;
            let entries = remote.entries;
            if (localDir && options.localFiles?.walk) {
                const localSep = /\\/.test(localDir) ? '\\' : '/';
                const have = await options.localFiles.walk(joinRemote(localDir, '', folder, localSep)).catch(() => null); // 本机还没有这个文件夹：全部下载
                if (have?.entries?.length) {
                    const key = (e) => `${safeRelPath(e.rel)}/${safeFileName(e.name)}`.toLowerCase();
                    const mine = new Map(have.entries.map((e) => [key(e), e]));
                    entries = remote.entries.filter((e) => {
                        const m = mine.get(key(e));
                        return !(m && m.size === e.size && Math.abs((m.mtime || 0) - (e.mtime || 0)) <= 2000);
                    });
                    same = remote.entries.length - entries.length;
                }
            }
            if (!entries.length) return (state.sync = { direction: 'pull', busy: false, text: `「${folder}」本机已是最新，${same} 个文件都相同，无需下载` });
            const rel = (e) => (e.rel ? `${folder}/${e.rel}` : folder);
            const tag = `sync-${[...crypto.getRandomValues(new Uint8Array(8))].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
            syncTargets.set(tag, { dir: localDir, replace: false, remoteDir, sep: remote.sep || state.fs.sep || '\\', allow: new Set(entries.map((e) => `${safeRelPath(rel(e))}/${safeFileName(e.name)}`.toLowerCase())) });
            const sep = remote.sep || state.fs.sep || '\\';
            const pull = pullTracker(tag);
            for (let i = 0; i < entries.length; i += SYNC_BATCH) {
                if (!session || state.stage !== 'connected') throw new Error('连接已断开');
                if (folderJobCancelled) throw new Error('已全部取消');
                state.sync = { direction: 'pull', busy: true, text: `正在下载「${folder}」：${Math.min(i + SYNC_BATCH, entries.length)} / ${entries.length} 个文件` };
                for (const e of entries.slice(i, i + SYNC_BATCH)) pull.get(joinRemote(remoteDir, e.rel, e.name, sep), rel(e), `${safeRelPath(rel(e))}/${safeFileName(e.name)}`.toLowerCase());
                await pull.wait(SYNC_BATCH / 2);
            }
            await pull.wait(0);
            if (!session || state.stage !== 'connected') throw new Error('连接已断开，部分文件没有下载');
            const skipped = state.transfers.filter((t) => t.tag === tag && t.state === 'failed' && /已跳过/.test(t.error || '')).length; // 同名文件按设置跳过：不算失败
            const bad = pull.failed() + state.transfers.filter((t) => t.tag === tag && t.state === 'failed').length - skipped;
            state.sync = { direction: 'pull', busy: false, text: `已下载「${folder}」${entries.length - bad - skipped} 个文件${same ? `，${same} 个本机已有且相同` : ''}${skipped ? `，跳过同名 ${skipped} 个` : ''}${bad ? `，${bad} 个失败（可在传输列表里重试）` : ''}` };
        } catch (error) {
            state.sync = { direction: 'pull', busy: false, text: `下载文件夹失败：${error.message}` };
        }
    }
    /** 本机整个文件夹上传到对方指定文件夹（保留子目录结构） */
    async function uploadFolder(localPath, remoteDir) {
        if (state.sync?.busy) return notice('上一个文件夹任务还没完成');
        folderJobCancelled = false; // 新任务：之前的取消不再算数
        if (!hub || !session || state.mode !== 'full' || !options.localFiles?.walk || !remoteDir) return;
        if (!allowed('files')) return;
        if (!allowed('files')) return;
        const folder = safeFileName(lastSegment(localPath));
        state.sync = { direction: 'push', busy: true, text: `正在读取「${folder}」里的文件…` };
        try {
            const local = await options.localFiles.walk(localPath);
            if (local.truncated) throw new Error('文件夹里的文件太多（超过 5000 个）或层级太深，请选一个更小的子文件夹');
            if (!local.entries.length) return (state.sync = { direction: 'push', busy: false, text: `「${folder}」是空文件夹` });
            const ids = new Set();
            for (let i = 0; i < local.entries.length; i += SYNC_BATCH) {
                if (!session || state.stage !== 'connected') throw new Error('连接已断开');
                if (folderJobCancelled) throw new Error('已全部取消');
                state.sync = { direction: 'push', busy: true, text: `正在上传「${folder}」：${Math.min(i + SYNC_BATCH, local.entries.length)} / ${local.entries.length} 个文件` };
                for (const e of local.entries.slice(i, i + SYNC_BATCH)) ids.add(sendRetryable(() => ({ ...options.localFiles.reader(joinRemote(localPath, e.rel, e.name, local.sep)), dir: remoteDir, rel: e.rel ? `${folder}/${e.rel}` : folder }))); // 失败可在传输列表重试
                await waitQuiet(SYNC_BATCH / 2);
            }
            await waitQuiet(0);
            if (!session || state.stage !== 'connected') throw new Error('连接已断开，部分文件可能没有上传');
            // 对方可能因同名跳过、权限、磁盘满、安全拦截拒收：如实统计
            const skipped = state.transfers.filter((t) => ids.has(t.id) && t.state === 'failed' && /已跳过/.test(t.error || '')).length; // 对方按设置跳过同名文件：不算失败
            const bad = state.transfers.filter((t) => ids.has(t.id) && t.state === 'failed').length - skipped;
            state.sync = { direction: 'push', busy: false, text: bad || skipped ? `已上传「${folder}」${local.entries.length - bad - skipped} 个文件${skipped ? `，跳过同名 ${skipped} 个` : ''}${bad ? `，${bad} 个失败（可在传输列表里重试）` : ''}` : `已上传「${folder}」，共 ${local.entries.length} 个文件` };
            if (state.fs.path === remoteDir) browse('fs-list', { path: remoteDir });
        } catch (error) {
            state.sync = { direction: 'push', busy: false, text: `上传文件夹失败：${error.message}` };
        }
    }
    /** 同步下载：只接受清单里的文件（每个只接受一次），其余一律拒绝 */
    function syncSinkTarget(offer) {
        const job = syncTargets.get(offer.tag);
        if (!job) return null;
        const k = `${safeRelPath(offer.rel)}/${safeFileName(offer.name)}`.toLowerCase();
        if (!job.allow.delete(k)) return null;
        return job.dir;
    }

    // 文件传输对方栏：按设备记住上次打开的文件夹（只存在本机浏览器 / 插件的本地存储里）
    const dirKey = () => (lastParams?.code ? `uremote.fmdir.${lastParams.code}` : '');
    function savedRemoteDir() {
        try {
            return (dirKey() && globalThis.localStorage?.getItem(dirKey())) || '';
        } catch {
            return ''; // 浏览器禁用了本地存储
        }
    }
    function rememberRemoteDir(path) {
        try {
            if (dirKey() && path) globalThis.localStorage?.setItem(dirKey(), path);
        } catch {
            /* 浏览器禁用了本地存储 */
        }
    }
    let triedSavedDir = '';
    function onBrowse(message) {
        const waiter = fsWaiters.get(message.req);
        if (waiter) {
            fsWaiters.delete(message.req);
            return waiter(message);
        }
        const kind = fsPending[message.req];
        delete fsPending[message.req];
        state.fs.loading = Object.keys(fsPending).length > 0;
        if (!message.ok) {
            // 上次的文件夹打不开了（被删、改名、换了盘）：回到第一个常用位置，不报错
            if (kind === 'fs-list' && triedSavedDir && !state.fs.path && state.fs.roots[0]) {
                triedSavedDir = '';
                return browse('fs-list', { path: state.fs.roots[0].path });
            }
            state.fs.error = typeof message.error === 'string' ? message.error.slice(0, 100) : '操作失败';
            return;
        }
        if (kind === 'fs-roots' && Array.isArray(message.roots)) {
            state.fs.roots = message.roots.slice(0, 40);
            // 首次打开：进入上次打开的文件夹，没有就进第一个常用位置（通常是桌面）
            if (!state.fs.path && state.fs.roots[0]) {
                triedSavedDir = savedRemoteDir();
                browse('fs-list', { path: triedSavedDir || state.fs.roots[0].path });
            }
        }
        else if (kind === 'fs-list' && Array.isArray(message.entries)) {
            const append = message.offset > 0 && message.path === state.fs.path;
            state.fs.path = String(message.path || '');
            state.fs.parent = String(message.parent || '');
            state.fs.sep = message.sep === '/' ? '/' : '\\';
            state.fs.total = Number(message.total) || 0;
            state.fs.more = Boolean(message.more);
            state.fs.entries = append ? [...state.fs.entries, ...message.entries] : message.entries;
            triedSavedDir = '';
            rememberRemoteDir(state.fs.path);
        } else if (kind === 'fs-mkdir' || kind === 'fs-rename') browse('fs-list', { path: state.fs.path });
        else if (kind === 'fs-trash') {
            const failed = Number(message.failed) || 0;
            notice(`已移到对方的回收站：${Number(message.trashed) || 0} 项${failed ? `，${failed} 项失败（${String(message.error || '').slice(0, 40)}）` : ''}`, failed ? 6000 : 3000);
            browse('fs-list', { path: state.fs.path });
        }
        else if (kind === 'fs-get') notice('对方正在发送该文件，进度见“传文件”', 3000);
    }

    // ---------- 电源操作 ----------
    const POWER_TEXT = { lock: '锁屏', logoff: '注销', restart: '重启', shutdown: '关机' };
    function power(action) {
        if (!session || state.mode !== 'full') return notice('仅完全控制时可以操作');
        if (!allowed('input')) return;
        session.sendControl({ type: 'power', action });
    }
    function onPowerResult(message) {
        const name = POWER_TEXT[message.action] || '操作';
        if (!message.ok) {
            if (message.action === 'restart' || !message.action) cancelRestartWait(); // 对方取消了重启：不再等待、不重连
            return notice(message.message || `${name}失败`, 5000);
        }
        if (message.action === 'restart') {
            notice(`对方电脑将在 ${message.delay || 0} 秒后重启，开机后会自动重新连接`, 6000);
            waitForRestart(Number(message.delay) || 0);
        } else notice(message.delay ? `对方电脑将在 ${message.delay} 秒后${name}` : `已${name}`, 5000);
    }

    /** 对方重启：等它下线再上线后自动重连（最多等 10 分钟） */
    let restartTimer = null;
    function cancelRestartWait() {
        clearInterval(restartTimer);
        state.waitingRestart = null;
    }
    function waitForRestart(delaySec = 0) {
        clearInterval(restartTimer);
        const since = Date.now();
        state.waitingRestart = { since };
        let wentOffline = false;
        let attempting = false;
        // 至少等倒计时结束再加 20 秒（关机需要时间）；之后只要对方在线就尝试重连，失败则继续等
        const earliest = since + delaySec * 1000 + 20000;
        const base = String(lastParams?.signalUrl || '').replace(/^ws/i, 'http').replace(/\/+$/, '');
        restartTimer = setInterval(async () => {
            if (userClosed || !state.waitingRestart) return clearInterval(restartTimer);
            // 远程一直没断（对方没有真的重启）：倒计时过后仍连着就不再等，绝不拆掉好好的连接
            if (state.stage === 'connected' && !wentOffline) {
                if (Date.now() > earliest + 30000) cancelRestartWait();
                return;
            }
            if (Date.now() - since > 10 * 60 * 1000) {
                clearInterval(restartTimer);
                state.waitingRestart = null;
                teardown();
                return setStage('failed', '等了 10 分钟对方仍未上线，请确认对方电脑已开机并启动 uTools');
            }
            try {
                const res = await fetch(`${base}/presence?codes=${lastParams.code}`, { cache: 'no-store' });
                const online = Boolean((await res.json()).online?.[lastParams.code]);
                if (!online && !attempting && Date.now() > earliest + 60000) {
                    // 对方可能开启了在线隐身（始终显示离线）：超过预计开机时间后直接尝试
                    attempting = true;
                    reconnect();
                    setTimeout(() => (attempting = false), 30000);
                }
                if (!online) wentOffline = true;
                else if (!attempting && Date.now() > earliest && (wentOffline || Date.now() > earliest + 40000)) {
                    attempting = true;
                    reconnect(); // 连上后清除等待状态；失败则下一轮继续尝试
                    setTimeout(() => (attempting = false), 25000);
                }
            } catch {
                /* 网络波动，下次再查 */
            }
        }, 5000);
    }

    // ---------- 端口映射（插件：本机监听端口，经对方电脑访问其网络中的服务） ----------
    const tunnelConns = new Map(); // localPort → Set(handle)
    // 映射流量：数据面累加，每秒刷新一次界面（避免每个数据包都触发界面更新）
    const tunnelBytes = new Map(); // localPort → { up, down }
    let tunnelBytesTimer = null;
    function flushTunnelBytes() {
        if (!state.tunnels.length) {
            clearInterval(tunnelBytesTimer);
            tunnelBytesTimer = null;
            return;
        }
        if (state.tunnels.some((t) => { const b = tunnelBytes.get(t.localPort); return b && (b.up !== t.up || b.down !== t.down); }))
            state.tunnels = state.tunnels.map((t) => ({ ...t, ...(tunnelBytes.get(t.localPort) || {}) }));
    }
    async function addTunnel(rule) {
        const tcp = options.tcp;
        if (!tcp || !session || state.stage !== 'connected') return '';
        if (state.mode !== 'full') return '仅完全控制时可用';
        if (!allowed('tunnel') || !can('portForward')) return state.perms.tunnel === false ? '对方没有允许端口映射' : '端口映射需要 SVIP';
        const problem = validTunnel(rule);
        if (problem) return problem;
        if (state.tunnels.some((t) => t.localPort === rule.localPort)) return '该本机端口已在映射中';
        const entry = { localPort: rule.localPort, host: rule.host, port: rule.port, conns: 0, up: 0, down: 0 };
        const bytes = { up: 0, down: 0 };
        const result = await tcp.listen(rule.localPort, (id) => {
            const channel = session?.openTunnel({ host: entry.host, port: entry.port });
            if (!channel) return tcp.close(id);
            const set = tunnelConns.get(entry.localPort) || new Set();
            tunnelConns.set(entry.localPort, set);
            const handle = pipeTunnel(channel, tcp, id, {
                onBytes: (up, down) => {
                    bytes.up += up;
                    bytes.down += down;
                },
                onClose: () => {
                    set.delete(handle);
                    updateTunnel(entry.localPort, { conns: set.size });
                }
            });
            set.add(handle);
            updateTunnel(entry.localPort, { conns: set.size });
        });
        if (!result.ok) return result.error || '无法监听该端口';
        if (!session || state.stage !== 'connected') {
            tcp.unlisten(rule.localPort); // 监听期间远程已断开：不留下没人用的本机端口
            return '远程已断开';
        }
        state.tunnels = [...state.tunnels, entry];
        tunnelBytes.set(entry.localPort, bytes);
        if (!tunnelBytesTimer) tunnelBytesTimer = setInterval(flushTunnelBytes, 1000);
        rememberTunnel(entry);
        return '';
    }
    function updateTunnel(localPort, patch) {
        state.tunnels = state.tunnels.map((t) => (t.localPort === localPort ? { ...t, ...patch } : t));
    }
    function removeTunnel(localPort) {
        options.tcp?.unlisten(localPort);
        for (const handle of tunnelConns.get(localPort) || []) handle.close();
        tunnelConns.delete(localPort);
        tunnelBytes.delete(localPort);
        state.tunnels = state.tunnels.filter((t) => t.localPort !== localPort);
    }
    let tunnelsToRestore = [];
    async function restoreTunnels(tries = 0) {
        if (state.stage !== 'connected') return void (tries < 20 && session && setTimeout(() => restoreTunnels(tries + 1), 300)); // 等连接完全就绪
        const list = tunnelsToRestore;
        tunnelsToRestore = [];
        let failed = 0;
        for (const rule of list) if (await addTunnel(rule).catch(() => 'x')) failed += 1;
        if (failed) notice(`重连后有 ${failed} 条端口映射没能恢复，请在“端口映射”里重新添加`, 6000);
    }
    function closeTunnels() {
        for (const t of state.tunnels) removeTunnel(t.localPort);
    }

    // ---------- 传输失败可重试（对方已收到的部分会续传，不用从头来） ----------
    const retryable = new Map(); // 传输 id → 重新生成发送源
    function sendRetryable(factory) {
        const id = hub.send(factory());
        retryable.set(id, factory);
        if (retryable.size > 6000) retryable.delete(retryable.keys().next().value); // 文件夹最多 5000 个文件：每个失败的都要能重试
        return id;
    }
    let pairManual = false;
    /** 把对方加入我的设备（手动） */
    function pairDevice() {
        if (!session || state.mode !== 'full' || !options.pair?.key) return notice('仅完全控制时可以添加');
        pairManual = true;
        session.sendControl({ type: 'pair', key: options.pair.key });
        notice('已发送请求，等对方在他的电脑上同意', 4000);
    }
    /** 交换控制方向（参考 RustDesk / TeamViewer）：请对方反过来控制本机；对方确认后本窗口自动关闭 */
    let switchBusy = false;
    async function switchSides() {
        if (!session || state.stage !== 'connected' || !options.switchSides || switchBusy) return;
        switchBusy = true;
        try {
            const { code, token } = await options.switchSides();
            session?.sendControl({ type: 'switch-sides', code, token });
            notice('已发给对方，等对方在他电脑上确认…', 6000);
        } catch (error) {
            notice(error?.message || '暂时无法交换控制方向');
        } finally {
            switchBusy = false;
        }
    }
    const incomingRetry = new Map(); // 接收 id → { path, localDir, rel }：向对方重新请求该文件
    function retryIncoming(id) {
        const info = incomingRetry.get(id);
        if (!info || !session || state.stage !== 'connected') return false;
        incomingRetry.delete(id);
        hub.forget(id);
        const tag = `dl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        downloadTargets.set(tag, { dir: info.localDir, path: info.path, replace: info.replace === true }); // 同步下载的重试仍覆盖旧文件
        session.sendControl({ type: 'fs-get', req: `g${++fsReq}`, path: info.path, ...(info.rel ? { rel: info.rel } : {}), tag });
        return true;
    }
    function retryFile(id, dir = 'out') {
        if (dir === 'in') return retryIncoming(id);
        const factory = retryable.get(id);
        if (!factory || !hub || state.stage !== 'connected') return false;
        retryable.delete(id);
        hub.forget(id);
        try {
            sendRetryable(factory);
            return true;
        } catch (error) {
            notice(error.message);
            return false;
        }
    }

    // ---------- 暂停画面（省流量）：窗口看不见、键鼠共享、文件传输窗口盖住画面时，请对方暂停发送画面 ----------
    const videoHolds = new Set();
    function holdVideo(reason, on) {
        const before = videoHolds.size > 0;
        if (on) videoHolds.add(reason);
        else videoHolds.delete(reason);
        const after = videoHolds.size > 0;
        if (before === after || !session || state.stage !== 'connected') return;
        if (after && state.recording) return; // 录制中不暂停
        session.sendControl({ type: 'video-pause', paused: after });
    }

    // 录制开始 / 结束后重新同步：录制时不暂停（否则录到静止画面），录完恢复应有的暂停
    watch(
        () => Boolean(state.recording), // 录制信息每秒更新一次，只在开始 / 结束时同步
        () => session && state.stage === 'connected' && session.sendControl({ type: 'video-pause', paused: videoHolds.size > 0 && !state.recording })
    );

    // ---------- 键鼠共享 ----------
    /** 开启：远程窗口缩成本机屏幕边缘的细条；对方画面暂停（人看的是对方的实体屏幕，省流量） */
    function startShare(edge = 'right', dims = {}) {
        if (state.watching) return false;
        if (!options.shareBar || !session || state.stage !== 'connected') return false;
        if (state.mode !== 'full' || !allowed('input') || !can('sharedInput')) return false;
        state.sharing = ['right', 'left', 'top', 'bottom'].includes(edge) ? edge : 'right';
        holdVideo('share', true);
        options.shareBar({ edge: state.sharing, width: dims.width || state.stats?.width || 1920, height: dims.height || state.stats?.height || 1080 });
        return true;
    }
    function stopShare() {
        if (!state.sharing) return;
        state.sharing = '';
        options.shareBar?.(null);
        holdVideo('share', false);
    }

    // ---------- 语音通话 ----------
    let voiceAudio = null; // 播放对方麦克风
    let peerVoiceTrack = null;
    let voiceStarting = false;
    async function startVoice() {
        if (!session || state.stage !== 'connected' || state.voice || voiceStarting) return false;
        voiceStarting = true;
        try {
            return await startVoiceInner();
        } finally {
            voiceStarting = false;
        }
    }
    async function startVoiceInner() {
        if (state.mode !== 'full') {
            notice('仅完全控制时可以语音通话');
            return false;
        }
        if (!can('voiceCall')) return false;
        let track;
        try {
            track = (await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...(viewPrefs.micId ? { deviceId: { ideal: viewPrefs.micId } } : {}) } })).getAudioTracks()[0]; // 选的麦克风拔掉了：自动用默认的
        } catch {
            notice('无法打开麦克风：请允许使用麦克风后再试');
            return false;
        }
        // 等授权期间远程可能已结束：关掉刚打开的麦克风（否则麦克风指示灯一直亮）
        if (!session || state.stage !== 'connected' || !(await session.setVoice(track))) {
            track?.stop();
            return false;
        }
        if (peerVoiceTrack) {
            voiceAudio = new Audio();
            voiceAudio.autoplay = true;
            voiceAudio.srcObject = new MediaStream([peerVoiceTrack]);
            voiceAudio.play().catch(() => {}); // 用户点击时开始播放，满足浏览器自动播放限制
        }
        micTrack = track;
        state.voice = { peerMic: false, muted: false };
        notice('已发起语音通话：对方开麦后即可互相说话', 4000);
        return true;
    }
    let micTrack = null;
    /** 通话中静音 / 取消静音本机麦克风（不挂断） */
    function toggleMute() {
        if (!state.voice || !micTrack) return;
        micTrack.enabled = !micTrack.enabled;
        state.voice.muted = !micTrack.enabled;
    }
    function stopVoiceLocal() {
        micTrack = null;
        state.voice = null;
        if (voiceAudio) voiceAudio.srcObject = null;
        voiceAudio = null;
    }
    async function stopVoice(tell = true) {
        if (tell) await session?.setVoice(null);
        else await session?.setVoice?.(null).catch(() => {});
        stopVoiceLocal();
    }

    // ---------- 投屏 ----------
    async function startCast() {
        if (!session || state.stage !== 'connected') return false;
        if (!can('castScreen')) return false;
        if (!navigator.mediaDevices?.getDisplayMedia) {
            notice('当前浏览器不支持投屏（手机浏览器无法采集屏幕），请在电脑浏览器中使用');
            return false;
        }
        let stream;
        try {
            stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
        } catch {
            notice('没有开始投屏（已取消或当前环境不支持）');
            return false;
        }
        const track = stream.getVideoTracks()[0];
        if (!track) return false;
        track.contentHint = 'detail';
        if (!session || state.stage !== 'connected') {
            track.stop(); // 选择窗口期间远程已断开：不留下“正在共享屏幕”
            return false;
        }
        track.addEventListener('ended', () => stopCast()); // 用户在浏览器里点“停止共享”
        await session.setCast(track);
        state.casting = true;
        notice('正在投屏：对方电脑上会显示你的画面', 3000);
        return true;
    }

    async function stopCast() {
        if (!state.casting) return;
        state.casting = false;
        await session?.setCast(null);
    }

    const PERM_TEXT = { input: '控制鼠标和键盘', clipboard: '同步剪贴板', files: '传输文件', browse: '浏览文件', audio: '听到声音', shell: '使用命令行与任务管理器' };

    // ---------- 运维：命令行与任务管理器 ----------
    const SHELL_MAX = 200000; // 本地保留的输出（字符）
    const stripAnsi = (text) => text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
    let shellSeq = 0;
    function newShellTab() {
        shellSeq += 1;
        return { key: `t${shellSeq}`, title: `命令行 ${shellSeq}`, id: '', output: '', total: 0, opening: false, error: '' };
    }
    function resetShells() {
        shellSeq = 0;
        state.shells = [newShellTab()];
        state.shell = state.shells[0];
    }
    resetShells();
    function appendShell(text, tab = state.shell) {
        const clean = stripAnsi(text);
        tab.total = (tab.total || 0) + clean.length; // 累计字数（输出超过上限从头截断后，仍能按它取新增部分）
        const next = tab.output + clean;
        tab.output = next.length > SHELL_MAX ? next.slice(next.length - SHELL_MAX) : next;
    }
    /** 新开一个命令行标签 */
    function shellNewTab() {
        if (state.shells.length >= 4) return notice('最多同时开 4 个命令行');
        if (!opsReady('remoteShell')) return;
        state.shells.push(newShellTab());
        state.shell = state.shells[state.shells.length - 1];
        shellOpen();
    }
    function shellSwitch(key) {
        const tab = state.shells.find((t) => t.key === key);
        if (tab) state.shell = tab;
    }
    /** 关闭标签（结束其中的命令行）；关掉最后一个时留一个空标签 */
    function shellCloseTab(key) {
        const i = state.shells.findIndex((t) => t.key === key);
        if (i < 0) return;
        const tab = state.shells[i];
        if (tab.id) session?.sendControl({ type: 'shell-close', id: tab.id });
        state.shells.splice(i, 1);
        if (!state.shells.length) state.shells.push(newShellTab());
        if (state.shell?.key === key) state.shell = state.shells[Math.min(i, state.shells.length - 1)];
    }
    function opsReady(feature) {
        if (!session || state.stage !== 'connected') return false;
        if (state.mode !== 'full') {
            notice('仅完全控制时可用');
            return false;
        }
        return allowed('shell') && can(feature);
    }
    function shellOpen() {
        if (state.shell.id || state.shell.opening || !opsReady('remoteShell')) return;
        state.shell.opening = true;
        state.shell.error = '';
        session.sendControl({ type: 'shell-open', req: state.shell.key });
    }
    function shellSend(text) {
        if (!state.shell.id || typeof text !== 'string') return false;
        if (!allowed('shell')) return false;
        session?.sendControl({ type: 'shell-input', id: state.shell.id, text: `${text.slice(0, 7000)}\n` });
        return true;
    }
    /** 中断正在运行的命令（Ctrl+C） */
    function shellInterrupt() {
        if (!state.shell.id) return;
        session?.sendControl({ type: 'shell-interrupt', id: state.shell.id });
        appendShell('^C\n');
    }
    function shellClose() {
        if (state.shell.id) session?.sendControl({ type: 'shell-close', id: state.shell.id });
        state.shell.id = '';
    }
    let procReq = 0;
    const procPending = new Map();
    function procList() {
        if (!opsReady('taskManager')) return;
        const req = `p${++procReq}`;
        procPending.set(req, 'list');
        state.procs.loading = true;
        state.procs.error = '';
        session.sendControl({ type: 'proc-list', req });
    }
    function procKill(pid, name) {
        if (!opsReady('taskManager')) return;
        const req = `p${++procReq}`;
        procPending.set(req, 'kill');
        session.sendControl({ type: 'proc-kill', req, pid, name });
    }
    function onOps(message) {
        // 按标签分发：打开结果按 req（旧版对方不回 req 时取第一个正在打开的），输出与结束按 id
        const byReq = () => (message.req ? state.shells.find((t) => t.key === message.req) : state.shells.find((t) => t.opening));
        const byId = () => (message.id ? state.shells.find((t) => t.id === message.id) : null);
        if (message.type === 'shell-open') {
            const tab = byReq();
            if (!tab) {
                if (message.ok && typeof message.id === 'string') session?.sendControl({ type: 'shell-close', id: message.id }); // 标签已关：收掉对方的命令行
                return;
            }
            tab.opening = false;
            if (message.ok && typeof message.id === 'string') {
                tab.id = message.id;
                appendShell(`\n—— 已连接对方的命令行 ——\n`, tab);
            } else tab.error = String(message.error || '无法打开命令行').slice(0, 100);
        } else if (message.type === 'shell-output' && typeof message.data === 'string') {
            const tab = byId();
            if (tab) appendShell(message.data, tab);
        } else if (message.type === 'shell-exit') {
            const tab = byId() || (!message.id ? byReq() : null);
            if (!tab) return;
            tab.opening = false;
            if (message.error) tab.error = String(message.error).slice(0, 100);
            if (tab.id) appendShell(`\n—— 命令行已结束 ——\n`, tab);
            tab.id = '';
        } else if (message.type === 'proc-result') {
            const kind = procPending.get(message.req);
            procPending.delete(message.req);
            if (kind === 'list') {
                state.procs.loading = false;
                if (message.ok && Array.isArray(message.list)) state.procs = { ...state.procs, list: message.list, total: Number(message.total) || message.list.length, memTotal: Number(message.memTotal) || 0, at: Date.now(), error: '' };
                else state.procs.error = String(message.error || '读取失败').slice(0, 100);
            } else if (kind === 'kill') {
                if (message.ok) {
                    notice('已结束该进程', 3000);
                    state.procs.list = state.procs.list.filter((p) => p.pid !== message.killed);
                } else notice(String(message.error || '结束进程失败').slice(0, 100), 5000);
            }
        }
    }
    /** 对方是否授予了某项权限；没有时提示 */
    function allowed(perm, prompt = true) {
        // 自己切到“仅观看”：所有会改动对方电脑的操作统一在这里拦住（不只靠界面按钮禁用）
        if (state.watching && ['input', 'files', 'shell', 'clipboard'].includes(perm)) {
            if (prompt) notice('当前是仅观看模式，切回“控制”后才能操作', 3000);
            return false;
        }
        if (state.perms[perm] !== false) return true;
        if (prompt) notice(`对方没有允许你${PERM_TEXT[perm] || perm}`, 4000);
        return false;
    }

    /** 本次远程能否使用某会员功能；不能时提示升级并返回 false */
    function can(feature, prompt = true) {
        if (tierHas(state.tier, feature)) return true;
        if (prompt) {
            notice(`「${FEATURE_NAMES[feature] || feature}」需要 ${requiredTierName(feature)}。任一方开通即可使用${options.onUpgrade ? '' : '（可在 uTools 插件中开通）'}`, 5000);
            options.onUpgrade?.(feature);
        }
        return false;
    }

    // ---------- 打洞测试（插件之间；网页端没有系统 UDP） ----------
    let relaySeenAt = 0;
    // 排查用：本地存储 uremote.punchTest=always 时不论线路都测（局域网里自测打洞流程）
    const forcePunch = () => {
        try {
            return globalThis.localStorage?.getItem('uremote.punchTest') === 'always';
        } catch {
            return false;
        }
    };
    let punchTried = false;
    let punchWaiter = null;
    async function punchTest() {
        if (punchTried || !options.punch || !session || state.mode !== 'full') return;
        punchTried = true;
        state.punch = { state: 'running' };
        let id = null;
        try {
            const mine = await options.punch.prepare({ sockets: 24 });
            id = mine.id;
            const peerInfo = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('对方没有响应（对方可能是旧版本）')), 30000);
                punchWaiter = { resolve: (v) => (clearTimeout(timer), resolve(v)), reject: (e) => (clearTimeout(timer), reject(e)) };
                session.sendControl({ type: 'punch', step: 'prepare', info: mine.info });
            });
            const seen = (await session?.remoteSrflx?.().catch(() => [])) || [];
            const merged = { ...peerInfo, mapped: [...(peerInfo?.mapped || []), ...seen.filter((e) => !(peerInfo?.mapped || []).some((m) => m.ip === e.ip && m.port === e.port))].slice(0, 64) };
            const result = await options.punch.start(id, merged, 20000);
            id = null;
            state.punch = { ...state.punch, state: 'done', ok: Boolean(result), ms: result?.ms || 0, how: result?.how || '', mine: (mine.info?.mapped || []).length, theirs: (peerInfo?.mapped || []).length, mineRange: portRanges(mine.info?.mapped), theirRange: portRanges(merged.mapped) };
        } catch (error) {
            if (id) options.punch.close(id);
            state.punch = { ...state.punch, state: 'failed', reason: error.message };
        } finally {
            punchWaiter = null;
        }
    }
    /** 端口映射概况（排查用，IP 只留前两段）：如 "113.98.x.x 52605~52630 / 114.112.x.x 4806~4823" */
    function portRanges(list) {
        const by = new Map();
        for (const e of Array.isArray(list) ? list : []) {
            if (!e || typeof e.ip !== 'string' || !Number.isInteger(e.port)) continue;
            const ip = e.ip.replace(/^(\d+\.\d+)\..*/, '$1.x.x');
            by.set(ip, [...(by.get(ip) || []), e.port]);
        }
        return [...by].map(([ip, ports]) => `${ip} ${Math.min(...ports)}~${Math.max(...ports)}（${ports.length}）`).join(' / ');
    }
    function onPunchMessage(message) {
        if (message.step === 'info') punchWaiter?.resolve(message.info);
        else if (message.step === 'result') {
            state.punch = { ...(state.punch || {}), peer: { ok: message.ok === true, ms: Number(message.ms) || 0, reason: String(message.reason || '').slice(0, 80) } };
            if (!message.ok && message.reason) punchWaiter?.reject(new Error(`对方：${String(message.reason).slice(0, 80)}`));
        }
    }
    function punchLine() {
        const p = state.punch;
        if (!p) return options.punch ? '打洞测试：还没开始（走中继 8 秒后自动测一次）' : '';
        if (p.state === 'running') return '打洞测试：进行中…';
        if (p.state === 'failed') return `打洞测试：没测成（${p.reason}）`;
        const peer = p.peer ? `；对方：${p.peer.ok ? `打通（${(p.peer.ms / 1000).toFixed(1)} 秒）` : '没打通'}` : '';
        return `打洞测试：${p.ok ? `打通（${(p.ms / 1000).toFixed(1)} 秒，${p.how === 'in' ? '收到对方探测' : '收到对方应答'}）` : '20 秒内没打通'}；本机端口映射 ${p.mine} 个、对方 ${p.theirs} 个${peer}；本机 ${p.mineRange || '-'}；对方 ${p.theirRange || '-'}`;
    }

    function resetSessionState() {
        state.mode = 'full';
        state.screens = [];
        state.screen = null;
        state.stats = null;
        state.punch = null;
        punchTried = false;
        relaySeenAt = 0;
        state.audio = false;
        state.preset = 'balanced';
        state.fps = 0;
        state.bwcap = 0;
        state.codec = '';
        lastBytes = null;
        state.casting = false;
        stopVoiceLocal();
        closeTunnels();
        state.resolution = null;
        state.sync = null;
        state.watermark = '';
        if (state.sharing) stopShare();
        state.camera = '';
        state.privacy = false;
        state.platform = '';
        state.tier = options.tier || 'free';
        state.perms = { input: true, clipboard: true, files: true, browse: true, audio: true, shell: false };
        state.winRects = [];
        state.secureDesktop = false;
        state.peers = 0;
        resetShells();
        state.procs = { list: [], total: 0, memTotal: 0, loading: false, error: '', at: 0 };
        state.sysinfo = null;
        state.peerPerf = null;
        state.localCursor = false;
        state.cursorShape = 'default';
        state.paired = false;
        state.fs = { path: '', parent: '', sep: '\\', roots: [], entries: [], total: 0, loading: false, error: '' };
        fsPending = {};
        if (state.remoteImage?.url) URL.revokeObjectURL(state.remoteImage.url);
        state.remoteImage = null;
    }

    let connectGen = 0; // 每次连接的代号：重连来源重叠时，只保留最后一次（避免孤儿会话一直占名额、耗流量）
    async function connect(params) {
        if (disposed) return;
        const gen = ++connectGen;
        const { signalUrl, code, password, identity = null, name = '', prefs = null, lan = null } = params;
        // 局域网直连（按 IP 或断网时）：可以不知道对方设备码
        const deviceCode = normalizeDeviceCode(code) || '';
        if (!deviceCode && !lan) return setStage('failed', '设备码应为 9 位数字');
        if (lan && !options.lanConnect) return setStage('failed', '当前环境不支持局域网直连');
        // 不填密码：向对方发出“请求控制”，由对方点允许（对方需开启该功能）
        const request = !String(password || '').trim() || password === REQUEST_PASSWORD; // 重连时 lastParams 里存的是请求口令：仍按无密码请求处理（不自动重连、文案正确）
        lastParams = { signalUrl, code: deviceCode, password: request ? REQUEST_PASSWORD : password, identity, name, prefs, request, lan, codecAuto: Boolean(params.codecAuto), scan: Boolean(params.scan), noFast: Boolean(params.noFast), typed: Boolean(params.typed), noOwnRelay: Boolean(params.noOwnRelay) }; // noFast / typed 重连时必须保留（否则“关掉低延迟显示再试”会无限循环）
        userClosed = false;
        if (!wasLive) {
            routesSeen.clear();
            bytesBefore = 0;
        }
        everConnected = false;
        resetSessionState();
        state.canRetry = false;
        state.notice = '';
        setStage('finding');
        let signal;
        try {
            if (lan) {
                // 手动填 IP 时不知道对方实际端口：47878 起依次试
                const ports = lan.port ? [lan.port] : Array.from({ length: 10 }, (_, i) => 47878 + i).filter((p) => p !== 47879); // 47879 是 AI 控制（MCP）的端口，局域网直连不用
                let firstError = null;
                for (const port of ports) {
                    try {
                        signal = await connectViaLan((handlers) => options.lanConnect(lan.host, port, handlers), deviceCode, { identity, name });
                        break;
                    } catch (error) {
                        firstError = firstError || error;
                        if (error.reason) throw error; // 对方明确拒绝（忙、拒绝等）：不再试别的端口
                        if (/超时/.test(error.message)) break; // 这台电脑连不上：不再逐个端口等待
                    }
                }
                if (!signal) throw firstError;
            } else signal = await connectAsController(signalUrl, deviceCode, { identity, name });
        } catch (error) {
            return gen === connectGen && !userClosed ? setStage('failed', error.message) : undefined;
        }
        if (userClosed || gen !== connectGen) return signal.close();
        // 重连：记下上次没传完的（正在传、排队中，或因断线失败的；用户暂停、取消、对方拒收的不算），连上后自动续传
        // 只在重连同一台电脑时续传（同一窗口换了设备不能把上一台的文件发给新的这台）
        const deviceKey = lastParams?.code || lastParams?.lan?.host || '';
        resumeQueue = wasLive && deviceKey && deviceKey === lastLiveKey ? (state.transfers || []).filter((t) => ['sending', 'receiving', 'queued', 'waiting'].includes(t.state) || (t.state === 'failed' && /连接已断开|中断|超时/.test(t.error || ''))).map((t) => ({ id: t.id, dir: t.dir })) : [];
        hub = createFileHub({
            highWater: () => ({ relay: 512 * 1024, lan: 4 * 1024 * 1024 }[state.stats?.route] ?? 2 * 1024 * 1024), // 发送缓冲：够跑满带宽即可，过大会让同一连接里的键鼠、控制消息排队变慢
            sendControl: (message) => session?.sendControl(message),
            channel: () => session?.fileChannel || null,
            openSink: (incoming) => {
                const { conflict: _peerConflict, ...offer } = incoming; // 对方给的同名处理方式不采纳（只用本机在文件管理里选的）
                if (offer.purpose === 'clipboard') return remoteImageSink(offer);
                if (offer.purpose === 'clipboard-files') return remoteFilesSink(offer);
                if (offer.tag?.startsWith('sync-')) {
                    const job = syncTargets.get(offer.tag);
                    const dir = syncSinkTarget(offer);
                    if (dir == null || !options.createSink) return null; // '' = 文件接收目录
                    // 整个文件夹下载：记下来源，失败后可单个重试（已收到的部分续传）
                    if (job?.remoteDir) incomingRetry.set(offer.id, { path: joinRemote(job.remoteDir, String(offer.rel || '').split('/').slice(job.relStrip ?? 1).join('/'), offer.name, job.sep), localDir: dir, rel: offer.rel || '', replace: job?.replace !== false });
                    return options.createSink({ ...offer, localDir: dir, replace: job?.replace !== false });
                }
                let target = offer.tag ? downloadTargets.get(offer.tag) : null;
                // 标签对上了，文件名也得是自己点的那个文件（恶意被控端可能借标签塞别的文件）
                if (target?.path && String(offer.name || '') !== safeFileName(String(target.path).split(/[\\/]/).pop())) target = null; // 对方发来的名字是清洗过的（去掉非法字符、截断长名），按同样规则比
                // 不是自己请求的、对方主动推过来的程序 / 脚本：一律拒收（防止被诱导运行；要这类文件请在文件管理里自己下载）
                if (!target && !offer.purpose && UNSOLICITED_BLOCK.test(String(offer.name || '').replace(/[. ]+$/, ''))) throw new Error('对方主动发来的程序或脚本文件已拒收；如确实需要，请在文件管理里自己下载');
                if (!target && /^dl/.test(String(offer.tag || ''))) throw new Error('已取消'); // 自己点的下载已取消（或标签对不上）：拒收，不落到默认接收目录
                const localDir = target?.dir || null;
                if (target) {
                    downloadTargets.delete(offer.tag);
                    if (target.path) incomingRetry.set(offer.id, { path: target.path, localDir, rel: offer.rel || '', replace: target.replace === true });
                    if (incomingRetry.size > 500) incomingRetry.delete(incomingRetry.keys().next().value);
                }
                return (options.createSink || downloadSink)({ ...offer, ...(localDir ? { localDir } : {}), ...(target?.replace ? { replace: true } : {}), ...(target?.conflict ? { conflict: target.conflict } : {}) });
            },
            onUpdate: (list) => (state.transfers = list)
        });
        try {
            session = startControllerSession({
            signal,
            password: lastParams.password,
            netSignature: options.netSignature || null, // 插件：本机网卡地址（变了就立即重新找线路）
            deviceCode: lastParams.code || '', // 核验对方设备身份证明用（按局域网 IP 直连时为空）
            lanHost: lastParams.lan?.host || '', // 按 IP 直连：按地址记住对方设备，下次身份不同即拒绝
            fastRender: viewPrefs.fastRender !== false && !lastParams.noFast && finePointer(), // 低延迟显示：只在电脑上用（手机浏览器支持不一，手机保持原来验证过的连接方式）；建连失败过则本次不用
            onStatus: ({ stage, message, reason }) => {
                // 低延迟显示在这个浏览器上建不起连接（部分手机浏览器 / 内置浏览器支持不全）：关掉它自动重试一次
                if (stage === 'failed' && reason === 'ice-own' && !lastParams.noOwnRelay && !userClosed) {
                    // 直连不通、自备中继也没连上（服务器没开、端口没放行）：改用内置中继再试一次，真的过不去才失败
                    lastParams.noOwnRelay = true;
                    notice('自备中继连不上，已改用内置中继重试', 4000);
                    return setTimeout(() => !userClosed && reconnect({ force: true, unsent: true }), 200);
                }
                if (stage === 'failed' && reason === 'create-fast' && !lastParams.noFast) {
                    lastParams.noFast = true;
                    return setTimeout(() => !userClosed && reconnect({ force: true, unsent: true }), 200); // unsent：连接请求还没发出去（扫码口令也没用掉），可以重试
                }
                // 对方建立连接出错（reason=error）且指定了编码：多半是对方不支持该编码
                if (stage === 'failed' && !everConnected && viewPrefs.codec !== 'auto' && !lastParams.codecAuto && reason === 'error') {
                    lastParams.codecAuto = true; // 多半是对方不支持所选编码
                    notice('对方不支持所选画面编码，已改用自动选择', 5000);
                    return setTimeout(() => !userClosed && reconnect({ force: true }), 300); // 此时阶段还停在“连接中”（rtc 已结束）：必须绕过“正在连”的守卫
                }
                if (lastParams.request && stage === 'failed' && message === '密码错误') message = '对方没有开启“无密码请求控制”，请向对方要设备码和密码';
                // 账号密钥（我的设备免密）被拒：用户根本没输过密码，不能说“密码错误”
                if (options.accountAuth && !lastParams.typed && stage === 'failed' && message === '密码错误') message = '对方没有允许免密连接（可能关闭了“我的设备免密连接”、不在允许的时段或需要动态码），请输入对方的密码';
                if (lastParams.request && stage === 'consent') message = '已发送控制请求，等待对方点“允许”…';
                setStage(stage, message);
            },
            onStream: (value) => (stream.value = value),
            onFileData: (data) => hub?.onChunk(data),
            onVoice: (track) => {
                peerVoiceTrack = track; // 只在协商时给一次：保存下来，每次通话都用它
                if (voiceAudio) voiceAudio.srcObject = new MediaStream([track]);
            },
            codec: lastParams.codecAuto ? 'auto' : viewPrefs.codec,
            relayTcp: (state.relayTcpForced = prefs?.relayTcp === true) || viewPrefs.relayTcp, // 远程窗口里的选项或插件设置
            onLocalCandidate: options.upnp ? mapCandidate : undefined,
            extraIceServers: lastParams.noOwnRelay ? [] : options.extraIceServers?.() || [], // 自备中继连不上过：本次改用内置中继
            onControl: (message) => {
                if (hub?.handleControl(message)) return;
                if (message.type === 'peers') {
                    const before = state.peers;
                    state.peers = Math.max(0, Math.min(10, Number(message.count) || 0));
                    if (state.peers > before) notice(`另有 ${state.peers} 人也在${message.control ? '操作' : '查看'}这台电脑`, 5000);
                    return;
                }
                if (message.type === 'session-ready' || message.type === 'screens') {
                    if (message.mode) state.mode = message.mode;
                    if (typeof message.platform === 'string') state.platform = message.platform.slice(0, 16);
                    if (message.type === 'session-ready') {
                        if (message.perms && typeof message.perms === 'object') state.perms = { ...state.perms, ...Object.fromEntries(Object.entries(message.perms).filter(([, v]) => typeof v === 'boolean')) };
                        state.tier = sessionTier(options.tier, message.tier);
                        state.watermark = typeof message.watermark === 'string' ? message.watermark.slice(0, 60) : '';
                        session.sendControl({ type: 'tier', tier: options.tier || 'free' }); // 告诉对方本机档位
                    }
                    state.screens = Array.isArray(message.screens) ? message.screens : [];
                    state.screen = message.screen || null;
                    if (message.type === 'screens') rememberScreen(lastParams?.code, state.screen);
                    else if (!options.monitor) {
                        const saved = lastScreens()[lastParams?.code];
                        if (saved && saved !== state.screen && state.screens.some((x) => x.id === saved)) session.sendControl({ type: 'select-screen', screen: saved });
                    }
                    // 只有插件（可静默读剪贴板、且用户已开启同步）才在连上时自动同步；网页端只在用户点击时读取
                    if (message.type === 'session-ready' && options.clipboard?.auto) pushClipboard();
                    if (message.type === 'session-ready') applyPrefs();
                    if (message.type === 'session-ready' && tunnelsToRestore.length) restoreTunnels();
                    if (message.type === 'session-ready') {
                        state.privacy = message.privacy === true;
                        // 自动隐私屏：连上 Windows 电脑（完全控制）后自动开启
                        if (viewPrefs.autoPrivacy && !autoPrivacyDone && !options.monitor && !state.privacy && state.mode === 'full' && state.platform === 'win32' && state.perms?.input !== false) { // 对方没给键鼠权限时被控端不允许开隐私屏
                            autoPrivacyDone = true; // 只在首次连上时自动开（断线重连不覆盖用户手动关掉的选择）；屏幕墙不触发
                            session.sendControl({ type: 'privacy', on: true });
                        }
                        if (message.secure === true && !state.secureDesktop) notice('对方电脑正显示系统安全界面（UAC 确认框、锁屏等），远程看不到也操作不了，请让对方本人处理', 6000);
                        state.secureDesktop = message.secure === true;
                    }
                    if (message.type === 'session-ready') state.authKind = message.authKind === 'fixed' ? 'fixed' : 'other';
                    if (message.type === 'session-ready' && state.mode === 'full' && viewPrefs.cursor === 'remote' && finePointer()) session.sendControl({ type: 'cursor-mode', local: true }); // 本机绘制对方光标（对方不支持时没有回应，保持原样）
                    if (message.type === 'session-ready') state.apps = Array.isArray(message.apps) ? message.apps.filter((a) => typeof a === 'string').slice(0, 30) : [];
                    if (message.type === 'session-ready' && videoHolds.size && !state.recording) session.sendControl({ type: 'video-pause', paused: true }); // 重连后保持暂停状态
                    // 同一 uTools 账号的电脑：自动互加“我的设备”（只用于互相列出，不授予免密）
                    if (message.type === 'session-ready' && state.mode === 'full' && options.pair?.key && options.pair.auto === true && message.acct && message.acct === options.pair.acct) session.sendControl({ type: 'pair', key: options.pair.key, auto: true });
                } else if (message.type === 'clipboard') {
                    onRemoteClipboard(message.text, message.html);
                } else if (message.type === 'punch') {
                    onPunchMessage(message);
                } else if (message.type === 'fs-result') {
                    onBrowse(message);
                } else if (message.type.startsWith('shell-') || message.type === 'proc-result') {
                    onOps(message);
                } else if (message.type === 'win-rects') {
                    const num = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
                    state.winRects = Array.isArray(message.list) ? message.list.filter((w) => w && typeof w.id === 'string' && num(w.x) && num(w.y) && num(w.w) && num(w.h)).slice(0, 30).map((w) => ({ id: w.id, name: String(w.name || '').slice(0, 80), x: w.x, y: w.y, w: w.w, h: w.h })) : [];
                } else if (message.type === 'focus-window') {
                    if (!message.ok) notice(typeof message.message === 'string' ? message.message.slice(0, 60) : '切换窗口失败');
                } else if (message.type === 'switch-sides') {
                    if (message.ok) notice('对方已同意，正在反过来连接本机…', 8000);
                    else if (!message.pending) {
                        notice(typeof message.message === 'string' ? message.message.slice(0, 60) : '对方没有同意交换');
                        options.onSwitchRefused?.(); // 口令立即作废
                    }
                } else if (message.type === 'launch') {
                    if (!message.ok) notice(message.error || '打开失败');
                } else if (message.type === 'pair') {
                    if (message.ok) {
                        if (pairManual) notice('已加入我的设备：以后在首页“我的设备”里直接看到它', 4000);
                        pairManual = false;
                        state.paired = true;
                    } else if (pairManual && typeof message.message === 'string') {
                        notice(message.message.slice(0, 60), 4000);
                        pairManual = false;
                    }
                } else if (message.type === 'relay-tcp' && message.auto) {
                    notice('中继线路丢包严重，已自动改用更稳的 TCP 中继', 5000);
                } else if (message.type === 'relay-quota') {
                    state.relayQuota = message;
                    if (message.exceeded) notice(message.message || '本月中继额度已用完，只能直连', 8000);
                } else if (message.type === 'power') {
                    onPowerResult(message);
                } else if (message.type === 'privacy') {
                    state.privacy = message.on === true;
                    if (message.message) notice(message.message, 5000);
                } else if (message.type === 'audio') {
                    state.audio = message.on === true;
                    if (message.message) notice(message.message);
                } else if (message.type === 'voice') {
                    if (message.on === false) {
                        if (state.voice) stopVoice(false);
                        if (message.message) notice(message.message, 5000);
                    } else if (state.voice) state.voice = { peerMic: message.peerMic === true };
                } else if (message.type === 'camera') {
                    state.camera = message.on ? 'on' : message.pending ? 'pending' : '';
                    if (message.message) notice(message.message, 5000);
                    if (message.pending) notice('已请求查看对方摄像头，等待对方允许…', 30000);
                } else if (message.type === 'resolution') {
                    const modes = Array.isArray(message.modes) ? message.modes.filter((m) => Number.isInteger(m?.w) && Number.isInteger(m?.h)).sort((a, b) => b.w * b.h - a.w * a.h).slice(0, 60) : [];
                    state.resolution = { screen: typeof message.screen === 'string' ? message.screen : state.resolution?.screen || '', current: message.current || state.resolution?.current || null, modes: modes.length ? modes : state.resolution?.modes || [], changed: message.changed === true, error: message.ok ? '' : String(message.error || '操作失败').slice(0, 80), busy: false };
                } else if (message.type === 'bwcap' && [0, 500, 1000, 2000, 4000, 8000].includes(message.kbps)) {
                    state.bwcap = message.kbps;
                } else if (message.type === 'fps' && [0, 5, 15, 30, 60].includes(message.fps)) {
                    state.fps = message.fps;
                } else if (message.type === 'quality' && ['saver', 'smooth', 'balanced', 'quality', 'ultra'].includes(message.preset)) {
                    state.preset = message.preset;
                } else if (message.type === 'cursor-mode') {
                    state.localCursor = message.ok === true && message.local === true;
                } else if (message.type === 'cursor-shape' && typeof message.shape === 'string') {
                    state.cursorShape = CURSOR_SHAPES.has(message.shape) ? message.shape : 'default';
                } else if (message.type === 'perf') {
                    const num = (v, max) => (Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : 0);
                    state.peerPerf = { encodeFps: num(message.encodeFps, 240), captureFps: num(message.captureFps, 240), encodeMs: num(message.encodeMs, 10000), queueMs: num(message.queueMs, 100000), targetKbps: num(message.targetKbps, 1000000), encoder: typeof message.encoder === 'string' ? message.encoder.slice(0, 60) : '', limit: ['cpu', 'bandwidth', 'other', 'none'].includes(message.limit) ? message.limit : 'none' };
                } else if (message.type === 'sysinfo' && message.info && typeof message.info === 'object') {
                    state.sysinfo = { ...message.info, at: Date.now() };
                } else if (message.type === 'chat' && typeof message.text === 'string' && message.text.trim()) {
                    state.chat = [...state.chat, { from: 'peer', text: message.text.slice(0, CHAT_MAX), at: Date.now(), seq: ++chatSeq }].slice(-200);
                    state.unread += 1;
                } else if (message.type === 'error' && message.message) {
                    if (message.code === 'secure-desktop' || message.code === 'secure-desktop-end') state.secureDesktop = message.code === 'secure-desktop'; // 对方在 UAC / 锁屏等系统界面：常驻提示
                    notice(message.message, message.code === 'secure-desktop' ? 4000 : 8000);
                }
            }
        });
        } catch (error) {
            signal.close();
            return setStage('failed', `当前浏览器无法建立远程连接：${error.message || '不支持 WebRTC'}`);
        }
        clearInterval(statsTimer);
        let statsTick = 0;
        // 黑屏保护：持续收到完整的画面帧却一帧也解码不出（对方显卡编码异常、本机解码器不认），
        // 通知对方退回兼容编码并重发关键帧；10 秒内只通知一次
        let decodeBase = null;
        let stallToldAt = 0;
        const watchDecode = (s) => {
            if (decodeBase && (s.framesDecoded < decodeBase.decoded || s.framesReceived < decodeBase.received)) decodeBase = null; // 换了线路 / 画面通道，计数重来
            if (!decodeBase || s.framesDecoded > decodeBase.decoded) decodeBase = { decoded: s.framesDecoded, received: s.framesReceived, at: s.at };
            else if (s.framesReceived - decodeBase.received >= 10 && s.at - decodeBase.at >= 6000 && s.at - stallToldAt > 10000) { // 6 秒：避开刚连上时关键帧晚到（真黑屏会一直黑，晚几秒判定无妨）
                stallToldAt = s.at;
                session?.sendControl({ type: 'video-stall' });
            }
        };
        statsTimer = setInterval(async () => {
            if (state.stage !== 'connected' || !session) return;
            if (globalThis.document?.visibilityState === 'hidden' && ++statsTick % 5) return; // 窗口不可见：5 秒统计一次（流量按累计差值算，不丢）
            const stats = await session.stats().catch(() => null);
            // 接收码率：与上一秒的累计字节数相减
            if (stats && lastBytes && stats.route === 'relay' && stats.bytesReceived >= lastBytes.bytes) relayBytes += stats.bytesReceived - lastBytes.bytes;
            if (stats && lastBytes && stats.at > lastBytes.at && stats.bytesReceived >= lastBytes.bytes) stats.kbps = Math.round(((stats.bytesReceived - lastBytes.bytes) * 8) / (stats.at - lastBytes.at));
            if (stats) lastBytes = { bytes: stats.bytesReceived, at: stats.at };
            if (stats) watchDecode(stats);
            if (stats?.codec) state.codec = stats.codec;
            if (stats?.route) routesSeen.add(stats.route);
            if (stats?.route) session.tuneLatency?.(stats.route); // 局域网时低延迟播放
            state.stats = stats;
            // 走中继：8 秒后在后台测一次能否自己打通（只测量，结果写进连接诊断）
            if (stats?.route === 'relay' || forcePunch()) {
                if (!relaySeenAt) relaySeenAt = Date.now();
                else if (Date.now() - relaySeenAt > 8000) punchTest();
            } else relaySeenAt = 0;
        }, 1000);
    }

    // 路由器端口映射：为本机 UDP 候选端口开映射，补发外网候选（宽带有公网地址时有效，每次连接最多 2 个端口）
    let mappedPorts = [];
    async function mapCandidate(candidate, sendExtra) {
        if (candidate.type !== 'host' || candidate.protocol !== 'udp' || !candidate.port || candidate.address?.includes(':')) return;
        if (mappedPorts.includes(candidate.port) || mappedPorts.length >= 2) return;
        mappedPorts.push(candidate.port);
        try {
            const externalIp = await options.upnp.map(candidate.port);
            if (!externalIp) return;
            sendExtra({ candidate: `candidate:${9100 + mappedPorts.length} 1 udp 1686052607 ${externalIp} ${candidate.port} typ srflx raddr 0.0.0.0 rport 0`, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex });
        } catch {
            /* 路由器不支持：不影响普通连接 */
        }
    }

    function teardown() {
        if (mappedPorts.length) options.upnp?.unmapAll?.();
        mappedPorts = [];
        stopRecording(); // 断开时自动保存已录制的部分
        closeTunnels();
        clearInterval(statsTimer);
        hub?.close();
        session?.close();
        session = null;
        hub = null;
    }

    /** 失败或中断后用同样的设备码与密码重新连接 */
    /** override.password：失败卡片上新输入的密码（快捷入口没带密码、密码已改等），用它重连 */
    function reconnect(override = null) {
        if (!lastParams) return;
        if (!override?.force && ['finding', 'connecting', 'verifying', 'consent', 'totp'].includes(state.stage)) return; // 正在连（含等对方确认）：不要再叠一个，也不要让对方重复弹窗
        const typed = typeof override?.password === 'string' ? override.password.trim() : '';
        if (typed) lastParams = { ...lastParams, password: typed.slice(0, 128), request: false, scan: false, typed: true }; // typed：失败卡片上手动输入的密码
        // 扫码口令验证通过即作废（对方确认超时、拒绝、出画面前断线也一样）：再用它重连只会“密码错误”并计入锁定
        if (lastParams.scan && !override?.unsent) {
            teardown();
            stream.value = null;
            return setStage('failed', '扫码口令只能用一次，请在对方电脑上重新扫码');
        }
        if (state.tunnels.length) tunnelsToRestore = state.tunnels.map(({ localPort, host, port }) => ({ localPort, host, port })); // 重连后自动恢复端口映射
        if (!summarized) bytesBefore += state.stats?.bytesReceived || 0; // 新线路的统计从 0 开始：先累计上一段（已出摘要的不再累计）
        restarting = true;
        teardown();
        restarting = false;
        stream.value = null;
        connect(lastParams);
    }

    /** 把本机剪贴板的文字同步给对方（内容没变则跳过） */
    let lastFilesSig = '';
    const clipFilesLimit = (route) => (route === 'relay' ? 20 : 50) * 1024 * 1024; // 自动同步复制文件的总大小上限
    /** 本机复制了文件（插件）：发给对方，放进对方的剪贴板 */
    function pushClipboardFiles() {
        const files = options.clipboard?.files?.() || [];
        const temp = options.clipboard?.tempDir?.() || '';
        const mine = files.filter((p) => !temp || !p.startsWith(temp));
        const sig = mine.join('|');
        if (!mine.length || sig === lastFilesSig) return files.length > 0;
        if (!can('fileClipboard', false) || !allowed('files', false) || !options.localFiles) return true;
        lastFilesSig = sig;
        const readers = [];
        for (const path of mine.slice(0, 100)) {
            try {
                readers.push(options.localFiles.reader(path));
            } catch {
                /* 文件夹或无法读取的项跳过 */
            }
        }
        const total = readers.reduce((n, r) => n + (r.size || 0), 0);
        const limit = clipFilesLimit(state.stats?.route);
        if (total > limit) {
            readers.forEach((r) => r.close?.());
            notice(`复制的文件共 ${formatBytes(total)}，超过 ${formatBytes(limit)} 不自动同步（避免占满带宽${state.stats?.route === 'relay' ? '、消耗中继额度' : ''}），需要时请用“传文件”发送`, 6000);
            return true;
        }
        const batch = `clip-${Date.now().toString(36)}`;
        for (const r of readers) hub.send({ ...r, rel: batch, purpose: 'clipboard-files' });
        if (readers.length) notice(`已把复制的 ${readers.length} 个文件发到对方剪贴板，可在对方电脑上直接粘贴`, 4000);
        return true;
    }

    async function pushClipboard(force = false) {
        if (state.watching) return false;
        if (!session || state.stage !== 'connected' || state.mode !== 'full' || !options.clipboard?.read) return false;
        if (options.clipboard.files && pushClipboardFiles()) return true;
        let text = '';
        try {
            text = String((await options.clipboard.read()) || '');
        } catch {
            text = '';
        }
        if (text) {
            let html = '';
            try {
                html = options.clipboard.readHtml ? String((await options.clipboard.readHtml()) || '') : '';
            } catch {
                html = '';
            }
            return sendClipboard(text, force, html);
        }
        // 没有文字时看看有没有图片
        let image = null;
        try {
            image = options.clipboard.readImage ? await options.clipboard.readImage() : null;
        } catch {
            image = null;
        }
        return image ? sendClipboardImage(image, force) : false;
    }

    function sendClipboard(text, force = true, html = '') {
        if (!session || !text || state.mode !== 'full' || state.perms.clipboard === false) return false;
        if (text.length > CLIPBOARD_MAX) {
            if (lastTooLong !== text.length) notice('复制的文字太长，未同步到对方');
            lastTooLong = text.length;
            return false;
        }
        if (!force && text === lastClipboard) return false;
        lastClipboard = text;
        try {
            const fitted = clipboardHtmlFits(text, html); // 整条超过消息上限时只发纯文字
            session.sendControl({ type: 'clipboard', text, ...(fitted ? { html: fitted } : {}) });
            return true;
        } catch {
            return false;
        }
    }

    /** 把本地生成的文件（截图、录像）保存到本机：插件写入接收目录，网页端触发下载 */
    async function saveLocal(name, blob) {
        if (!options.createSink) {
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            return { downloaded: true };
        }
        const sink = options.createSink({ id: 0, name, size: blob.size });
        if (!sink) throw new Error('无法保存文件');
        try {
            for (let offset = 0; offset < blob.size; offset += 1024 * 1024) {
                await sink.write(new Uint8Array(await blob.slice(offset, offset + 1024 * 1024).arrayBuffer()));
            }
            return (await sink.finish()) || {};
        } catch (error) {
            sink.abort();
            throw error;
        }
    }

    // ---------- 截图与录制（控制端本地，不经过对方） ----------
    function stamp() {
        const d = new Date();
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    }

    async function screenshot(video) {
        if (!can('screenshot')) return null;
        if (!video || !video.videoWidth) throw new Error('还没有画面');
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const g = canvas.getContext('2d');
        g.drawImage(video, 0, 0);
        if (state.watermark) {
            // 对方开启了水印：截图里同样铺上水印
            g.save();
            g.fillStyle = 'rgba(255,255,255,0.18)';
            g.font = `${Math.max(14, Math.round(canvas.width / 90))}px sans-serif`;
            g.rotate(-0.3);
            const text = `${state.watermark} · ${new Date().toLocaleString()}`;
            for (let y = -canvas.height; y < canvas.height * 2; y += canvas.height / 6) for (let x = -canvas.width; x < canvas.width * 2; x += canvas.width / 3) g.fillText(text, x, y);
            g.restore();
        }
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('截图失败');
        // 同时放进剪贴板，直接粘贴到聊天或文档（窗口未聚焦等情况下复制失败不影响保存）
        let copied = false;
        try {
            if (globalThis.ClipboardItem && navigator.clipboard?.write) {
                await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
                copied = true;
                // 记为“已同步”：窗口重新获得焦点时不把对方的截图又推回对方剪贴板（按自动同步读到的内容计算）
                const back = options.clipboard?.readImage ? await Promise.resolve().then(() => options.clipboard.readImage()).catch(() => null) : null;
                lastImageHash = await hashBlob(back || blob);
            }
        } catch {
            copied = false;
        }
        const result = await saveLocal(`uRemote截图-${stamp()}.png`, blob);
        const where = result.path ? `截图已保存：${result.path}` : '截图已保存';
        notice(copied ? `${where}，并已复制到剪贴板` : where, 4000);
        return result;
    }

    let recorder = null;
    let recordParts = [];
    function recordFormat() {
        const candidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
        return candidates.find((type) => globalThis.MediaRecorder?.isTypeSupported?.(type)) || '';
    }

    const REC_SEGMENT_MS = 10 * 60 * 1000;
    let recSegmentTimer = null;
    let recSegment = null; // 分段录制中：{ startedAt, index, auto }（界面上的时长连续计算）
    function startRecording(auto = false, segment = null) {
        if (recorder || !stream.value) return false;
        if (!can(auto ? 'autoRecord' : 'screenshotRecord')) return false;
        if (state.perms?.record === false) {
            notice('对方没有允许录制画面');
            return false;
        }
        if (state.watermark) {
            notice('对方开启了画面水印，不能录制');
            return false;
        }
        const mimeType = recordFormat();
        if (!globalThis.MediaRecorder || !mimeType) {
            notice('当前浏览器不支持录制');
            return false;
        }
        const limit = options.createSink ? downloadLimit() : Math.min(downloadLimit(), 256 * 1024 * 1024); // 网页端录像整段放在内存：最多 256MB（手机 / 长时间录制不至于内存不够）
        recordParts = [];
        // 自动录制时间往往较长：用较低码率，减少内存占用
        recorder = new MediaRecorder(stream.value, { mimeType, videoBitsPerSecond: auto ? 2_000_000 : 4_000_000 });
        state.recording = { startedAt: segment?.startedAt || Date.now(), bytes: 0 };
        // 插件：到时长存一段并接着录（网页端每段都会触发一次下载，仍按内存上限）
        clearTimeout(recSegmentTimer);
        if (options.createSink) {
            const seg = segment || { startedAt: state.recording.startedAt, index: 1, auto };
            const cut = () => {
                if (!recorder) return;
                if (state.stage !== 'connected') return void (recSegmentTimer = setTimeout(cut, 30000)); // 正在重连：稍后再分段，不能就此不再分段
                recSegment = { ...seg, index: seg.index + 1 };
                recorder.stop(); // 存下这一段，onstop 里接着录下一段
            };
            recSegmentTimer = setTimeout(cut, REC_SEGMENT_MS);
        }
        recorder.ondataavailable = (event) => {
            if (!event.data?.size || !state.recording) return;
            recordParts.push(event.data);
            state.recording.bytes += event.data.size; // 改字段即可（不必每秒换一个新对象触发整块界面刷新）
            // 录像先放在内存里：接近上限时自动停止并保存
            if (state.recording.bytes > limit * 0.95) stopRecording();
        };
        const current = recorder;
        let finished;
        recordSaved = new Promise((resolve) => (finished = resolve));
        recorder.onstop = async () => {
            const type = current.mimeType || mimeType;
            const blob = new Blob(recordParts, { type });
            recordParts = [];
            recorder = null;
            state.recording = null;
            try {
                if (blob.size) {
                    const part = recSegment || (segment && segment.index > 1) ? `-第${(recSegment?.index || segment.index + 1) - 1}段` : '';
                    const result = await saveLocal(`uRemote录屏-${stamp()}${part}.${type.includes('mp4') ? 'mp4' : 'webm'}`, blob);
                    if (!recSegment) notice(result.path ? `录像已保存：${result.path}` : '录像已保存', 5000);
                }
            } catch (error) {
                notice(`录像保存失败：${error.message}`);
            } finally {
                finished();
                // 分段：接着录下一段（远程仍在进行时）
                const next = recSegment;
                recSegment = null;
                if (next && state.stage === 'connected' && stream.value) startRecording(next.auto, next);
            }
        };
        recorder.start(1000);
        return true;
    }

    let recordSaved = null;
    /** 停止录制；返回的 Promise 在录像保存完成后结束 */
    function stopRecording() {
        // 手动停止（含关窗、超出内存上限）：不再接着录；正在存上一段时也取消“接着录”
        clearTimeout(recSegmentTimer);
        recSegment = null;
        if (recorder && recorder.state !== 'inactive') {
            recorder.stop();
            return recordSaved || Promise.resolve();
        }
        return recordSaved || Promise.resolve();
    }

    /** 远程打印：把文件发给对方的默认打印机 */
    function printFiles(files) {
        if (state.watching || !hub || state.stage !== 'connected') return 0;
        if (state.mode !== 'full') return void notice('仅查看模式下不能远程打印'), 0;
        if (!allowed('files')) return 0;
        let count = 0;
        for (const file of files || []) {
            if (!printable(file.name)) {
                notice(`「${file.name}」不能远程打印（支持 PDF、文本和图片；Office 文档请先另存为 PDF）`, 5000);
                continue;
            }
            if (printTooBig(file.name, file.size)) {
                notice(/\.txt$/i.test(file.name) ? `「${file.name}」太大，远程打印文本最大 2 MB（请先另存为 PDF）` : `「${file.name}」太大，远程打印最大 200 MB`, 5000);
                continue;
            }
            hub.send({ ...blobSource(file), key: undefined, purpose: 'print' });
            count += 1;
        }
        if (count) notice(count > 1 ? `正在发送 ${count} 个文件到对方的打印机…` : '正在发送到对方的打印机…', 4000);
        return count;
    }

    /** 同一批里重名的文件改名：image.jpg、image (2).jpg … */
    function batchName(used, name, rel = '') {
        const clean = safeFileName(name);
        const dot = clean.lastIndexOf('.');
        const stem = dot > 0 ? clean.slice(0, dot) : clean;
        const ext = dot > 0 ? clean.slice(dot) : '';
        let out = clean;
        for (let n = 2; used.has(`${rel}/${out}`.toLowerCase()); n++) out = `${stem} (${n})${ext}`;
        used.add(`${rel}/${out}`.toLowerCase());
        return out;
    }
    function sendFiles(files) {
        if (state.watching) return 0;
        if (!hub || state.stage !== 'connected') return 0;
        if (state.mode !== 'full') {
            notice('仅查看模式下不能发送文件');
            return 0;
        }
        if (!allowed('files')) return 0;
        let count = 0;
        const used = new Set();
        for (const file of files || []) {
            // 拖入的文件夹条目：{ file, rel }；选择文件夹：File.webkitRelativePath
            if (file && typeof file.file?.slice === 'function') {
                const name = batchName(used, file.file.name, file.rel || '');
                sendRetryable(() => ({ ...blobSource(file.file, file.rel), name }));
            } else if (file) {
                const name = batchName(used, file.name, file.webkitRelativePath || '');
                sendRetryable(() => ({ ...blobSource(file), name }));
            }
            count += 1;
        }
        return count;
    }

    // 手机切到后台再回来（尤其 iPhone 会挂起连接）：连接已断开则自动重连
    let hiddenAt = 0;
    let shownAt = 0;
    // 每块屏单独窗口 / 独立文件窗口开着时：主窗口最小化或被挡住也不能暂停画面（弹窗还在用同一路画面）
    let popupsOpen = false;
    function setPopupsOpen(on) {
        popupsOpen = Boolean(on);
        if (typeof document !== 'undefined') holdVideo('hidden', document.visibilityState === 'hidden' && !popupsOpen);
    }
    function onVisibility() {
        {
            // 看不见画面时请对方暂停发送画面（声音不受影响），回来立即恢复
            holdVideo('hidden', document.visibilityState === 'hidden' && !popupsOpen);
            if (document.visibilityState === 'hidden') {
                hiddenAt = Date.now();
                return;
            }
            shownAt = Date.now();
            if (!lastParams || userClosed || !everConnected) return;
            if (state.stage === 'failed') reconnect();
            else if (state.stage === 'reconnecting' && hiddenAt) {
                setTimeout(() => state.stage === 'reconnecting' && !userClosed && reconnect(), RECONNECT_GRACE_MS);
            }
        }
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    // 网络恢复：连上过的远程因断网失败（自动重试已用完）时立即重连，不用等人去点
    function onOnline() {
        if (!lastParams || userClosed || !everConnected || state.stage !== 'failed' || lastParams.request || lastParams.scan) return;
        autoRetry = 0;
        setTimeout(() => !userClosed && state.stage === 'failed' && reconnect(), 1500);
    }
    globalThis.addEventListener?.('online', onOnline);

    const api = {
        state,
        setPopupsOpen,
        stream,
        connect,
        reconnect,
        /** 本次实际使用的密码（固定密码连上后供插件记住；请求控制、扫码口令不算） */
        lastPassword: () => (lastParams && !lastParams.request && !lastParams.scan && lastParams.password !== REQUEST_PASSWORD ? lastParams.password : ''),
        sendInput: (batch) => (!state.watching || batch.every((e) => e[0] === 'ku' || e[0] === 'u' || (e[0] === 't' && e[2] === 2))) && session?.sendInput(batch),
        sendText: (text) => {
            if (state.watching || !session) return;
            const chars = Array.from(String(text)); // 按字符计数：emoji 等不被切断
            if (chars.length > 4000) notice('文字太长，只发送了前 4000 个字', 5000);
            session.sendControl({ type: 'text', text: chars.slice(0, 4000).join('') });
        },
        selectScreen: (screen) => {
            if (screen === 'all' && !can('multiScreenView')) return;
            if (screen === 'super' && !can('superScreen')) return;
            if (String(screen).startsWith('window:') && !can('windowShare')) return;
            session?.sendControl({ type: 'select-screen', screen });
        },
        can,
        allowed,
        sendFiles,
        screenshot,
        notify: notice,
        startCast,
        startVoice,
        toggleMute,
        hasTcp: Boolean(options.tcp),
        hasShare: Boolean(options.shareBar),
        retryFile,
        pauseFile: (id) => hub?.pause(id),
        holdFile: (id, on) => {
            const t = (state.transfers || []).find((x) => x.id === id);
            const others = (state.transfers || []).some((x) => x.dir === 'out' && x.state === 'queued');
            if (on && t?.dir === 'out' && others && t.done - (session?.fileChannel?.bufferedAmount || 0) >= 1024 * 1024) return hub?.pause(id); // 原地暂停会挡住后面排队的文件
            return hub?.hold(id, on); // 原地暂停 / 继续（收发两个方向都行）
        },
        /** 开 / 关本机绘制对方光标（切换光标偏好、进出游戏模式时） */
        setLocalCursor(on) {
            if (!session || state.stage !== 'connected' || state.mode !== 'full') return;
            if (on && !finePointer()) return; // 手机 / 平板没有本机光标：必须保留画面里对方的光标
            if (!on) state.localCursor = false;
            session.sendControl({ type: 'cursor-mode', local: Boolean(on) });
        },
        printFiles,
        canRetryFile: (id, dir = 'out') => (dir === 'in' ? incomingRetry.has(id) : retryable.has(id)),
        startShare,
        stopShare,
        /** 远程摄像头（对方每次都要点允许） */
        camera(on) {
            if (!session || state.stage !== 'connected') return;
            if (on && (state.mode !== 'full' || !can('remoteCamera'))) return;
            session.sendControl({ type: 'camera', on: Boolean(on) });
        },
        /** 对方分辨率：op = list | set | reset */
        resolution(op, w, h, screen) {
            if (!session || state.stage !== 'connected') return;
            if (op !== 'list' && !can('remoteResolution')) return;
            state.resolution = { ...(state.resolution || { modes: [] }), busy: true, error: '', ...(op === 'list' ? { modes: [], current: null } : {}) };
            session.sendControl({ type: 'resolution', op, ...(op === 'set' ? { w, h } : {}), ...(screen ? { screen } : {}) });
        },
        addTunnel,
        removeTunnel,
        stopVoice: () => stopVoice(true),
        stopCast,
        fsRoots: () => browse('fs-roots'),
        fsList: (path, offset = 0) => browse('fs-list', { path, offset }),
        fsGet(path, tag) {
            // 单文件下载也带标签：失败后能在传输列表里重试（对方已收到的部分会续传）
            if (!tag) {
                tag = `dl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
                downloadTargets.set(tag, { dir: null, path });
            }
            browse('fs-get', { path, tag });
        },
        hasLocalFiles: Boolean(options.localFiles),
        /** 已请求下载、对方还没发完的文件数（一次选几百个文件下载时据此分批请求，对方队列最多 200 个） */
        downloadBacklog: () => downloadTargets.size + activeCount(),
        /** 同名文件处理设置（插件主窗口设置；ask = 每次询问） */
        conflictMode: () => options.conflictMode?.() || 'rename',
        canSaveFolders: Boolean(options.createSink), // 插件：整个文件夹可直接存到接收目录
        localFiles: options.localFiles || null,
        /** 双栏：把本机文件上传到对方当前打开的文件夹 */
        fsUploadLocal(paths, toDir, conflicts = null) {
            const target = toDir || state.fs.path;
            if (!hub || state.mode !== 'full' || !target || !options.localFiles) return 0;
            if (!allowed('files')) return 0;
            let count = 0;
            for (const path of paths) {
                try {
                    const dir = target;
                    const conflict = conflicts?.[path];
                    sendRetryable(() => ({ ...options.localFiles.reader(path), dir, ...(conflict ? { conflict } : {}) }));
                    count += 1;
                } catch (error) {
                    notice(error.message);
                }
            }
            if (count) notice(`正在上传 ${count} 个文件`, 3000);
            return count;
        },
        /** 双栏：把对方的文件下载到本机指定文件夹 */
        fsDownloadTo(remotePath, localDir, conflict = '') {
            const tag = `dl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            downloadTargets.set(tag, { dir: localDir, path: remotePath, ...(conflict ? { conflict } : {}) });
            if (downloadTargets.size > 5000) downloadTargets.delete(downloadTargets.keys().next().value); // 对方逐个串行发：批量下载几百个文件时，排在后面的标签不能提前被删（否则存错目录）
            browse('fs-get', { path: remotePath, tag });
        },
        fsMkdir: (path, name) => allowed('files') && browse('fs-mkdir', { path, name }),
        /** 同步浏览：对方的文件夹是否存在（能打开） */
        async fsExists(path) {
            try {
                await browseAsk('fs-list', { path, offset: 0 });
                return true;
            } catch {
                return false;
            }
        },
        /** 同步浏览：在对方新建文件夹并等结果 */
        fsMkdirAsk: (path, name) => (allowed('files') ? browseAsk('fs-mkdir', { path, name }) : Promise.reject(new Error('对方没有允许修改文件'))),
        fsRename: (path, name, next) => allowed('files') && browse('fs-rename', { path, name, next }),
        fsTrash: (path, names) => allowed('files') && browse('fs-trash', { path, names: names.slice(0, 200) }),
        downloadFolder,
        uploadFolder,
        pairDevice,
        holdVideo,
        setWatching: (on) => (state.watching = Boolean(on)),
        sendTotp: (code) => session?.sendTotp?.(code),
        launch: (app) => session && state.mode === 'full' && allowed('input') && session.sendControl({ type: 'launch', app }),
        canPair: () => Boolean(options.pair?.key),
        canSwitch: () => Boolean(options.switchSides),
        /** 对方的窗口列表（Windows）：刷新、切到前台 */
        refreshWindows: () => session?.sendControl({ type: 'screens-request' }),
        focusWindow: (id) => !state.watching && session?.sendControl({ type: 'focus-window', id }),
        /** 超级桌面：请对方报告各程序窗口在当前画面中的位置（结果在 state.winRects） */
        requestWinRects: () => session?.sendControl({ type: 'win-rects' }),
        switchSides,
        syncFolder,
        /** 上传到对方当前打开的文件夹 */
        fsUpload(files) {
            if (!hub || state.mode !== 'full' || !state.fs.path) return 0;
            if (!allowed('files')) return 0;
            let count = 0;
            const used = new Set();
            for (const file of files || []) {
                const dir = state.fs.path;
                const name = batchName(used, file.name);
                sendRetryable(() => ({ ...blobSource(file), dir, name }));
                count += 1;
            }
            if (count) notice(`正在上传 ${count} 个文件到对方的“${state.fs.path}”`, 3000);
            return count;
        },
        requestSysinfo: () => can('systemInfo') && session?.sendControl({ type: 'sysinfo-request' }),
        setPreset: (preset) => {
            rememberDevicePref({ preset });
            session?.sendControl({ type: 'quality', preset });
        },
        devicePref,
        savedTunnels,
        forgetTunnel,
        notice,
        rememberDevicePref,
        forgetDevicePrefs,
        hasDevicePrefs: () => state.prefsVersion >= 0 && Object.keys(devicePref()).some((k) => DEVICE_PREF_KEYS.includes(k)),
        /** 帧率上限：0 自动；对方按会员与线路允许的上限再取较小值 */
        setFps(fps) {
            viewPrefs.fps = fps;
            rememberDevicePref({ fps });
            session?.sendControl({ type: 'fps', fps });
        },
        /** 带宽上限（kbps，0 = 不限）：手机流量、按量计费网络时控制用量 */
        /** 跟随对方鼠标切换屏幕（多块屏时） */
        setFollow(on) {
            viewPrefs.followScreen = on;
            session?.sendControl({ type: 'follow', on: on || viewPrefs.followFocus, focus: viewPrefs.followFocus, mouse: on });
        },
        /** 跟随对方前台窗口切换屏幕（Windows 被控端） */
        setFollowFocus(on) {
            viewPrefs.followFocus = on;
            session?.sendControl({ type: 'follow', on: on || viewPrefs.followScreen, focus: on, mouse: viewPrefs.followScreen });
        },
        setBwcap(kbps) {
            viewPrefs.bwcap = kbps;
            rememberDevicePref({ bwcap: kbps });
            session?.sendControl({ type: 'bwcap', kbps });
        },
        /** 窗口在后台（没在看）时临时降到 5 帧，回到窗口恢复（不改用户设置的帧率） */
        background(on) {
            if (!session || state.stage !== 'connected') return;
            const own = options.monitor ? {} : devicePref();
            session.sendControl({ type: 'fps', fps: on ? 5 : (Number.isInteger(own.fps) ? own.fps : viewPrefs.fps) || 0 });
        },
        /** 刷新画面（花屏、残影时让对方重发完整画面） */
        refresh: () => session?.sendControl({ type: 'refresh' }),
        shellOpen,
        shellSend,
        shellClose,
        shellInterrupt,
        shellNewTab,
        shellSwitch,
        shellCloseTab,
        clearShell: () => (state.shell.output = ''),
        /** 白板标注：笔迹显示在对方屏幕最上层（只在完全控制时可用） */
        draw(message) {
            if (!session || state.stage !== 'connected' || state.mode !== 'full') return false;
            session.sendControl({ type: 'draw', ...message });
            return true;
        },
        procList,
        procKill,
        setPrivacy: (on) => {
            if (state.mode !== 'full') return notice('仅查看模式不能开启隐私屏');
            session?.sendControl({ type: 'privacy', on: Boolean(on) });
        },
        setAudio: (on) => {
            if (on && (!allowed('audio') || !can('remoteAudio'))) return false;
            rememberDevicePref({ audio: Boolean(on) });
            session?.sendControl({ type: 'audio', on: Boolean(on) });
            return true;
        },
        startRecording,
        stopRecording,
        sendChat(text) {
            const value = String(text || '').trim().slice(0, CHAT_MAX);
            if (!value || !session || state.stage !== 'connected') return false;
            session.sendControl({ type: 'chat', text: value });
            state.chat = [...state.chat, { from: 'me', text: value, at: Date.now(), seq: ++chatSeq }].slice(-200);
            return true;
        },
        markChatRead: () => (state.unread = 0),
        cancelFile: (id) => hub?.cancel(id),
        /** 连接诊断（复制给技术支持分析为什么走了中继） */
        connDiag: async () => [punchLine(), (await session?.diag?.()) ?? ''].filter(Boolean).join('\n'),
        /** 全部取消：排队和正在传的文件都取消，正在进行的文件夹任务也停下 */
        cancelAllFiles() {
            if (state.sync?.busy) folderJobCancelled = true;
            resumeQueue = []; // 重连后待自动续传的也不再续
            resumeCancelled = true;
            downloadTargets.clear(); // 对方那边还排着队的下载：之后发来一律拒收（否则取消后照样接收）
            syncTargets.clear();
            for (const t of state.transfers || []) if (['queued', 'waiting', 'sending', 'receiving', 'paused'].includes(t.state)) hub?.cancel(t.id);
        },
        clearFiles: () => {
            resumeQueue = [];
            hub?.clearFinished();
        },
        pushClipboard,
        sendClipboard,
        sendClipboardImage,
        /** 结束会话前等待录像保存完成（关闭窗口时用） */
        finishRecording: () => stopRecording(),
        power,
        cancelWaitRestart: () => {
            clearInterval(restartTimer);
            state.waitingRestart = null;
        },
        disconnect: () => {
            // 远程结束后锁定对方电脑（设置项）：先发锁屏再断开，给消息留一点发送时间
            if (options.lockOnEnd?.() && session && state.stage === 'connected' && state.mode === 'full' && state.perms?.input !== false && !state.watching) {
                session.sendControl({ type: 'power', action: 'lock' });
                options.lockOnEnd = null;
                return new Promise((resolve) => setTimeout(() => resolve(api.disconnect()), 600)); // 调用方（关窗）等它发出再关
            }
            disposed = true;
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility); // 网页端反复连接时不累积监听
            globalThis.removeEventListener?.('online', onOnline);
            clearInterval(restartTimer);
            clearTimeout(autoRetryTimer);
            state.waitingRestart = null;
            userClosed = true;
            tunnelsToRestore = [];
            teardown();
            setStage('ended');
        }
    };
    return api;
}
