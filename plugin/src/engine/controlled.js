// 被控引擎：保持在线、接收连接请求、验证、弹窗确认、采集屏幕、执行远程输入、被控提示条。
// 运行在插件主窗口的渲染进程中（插件隐藏到后台后继续运行，实现无人值守）。
import { reactive, watch } from 'vue';
import { t } from '@uremote/shared/i18n';
import { ut, svc, systemDark } from '@/platform';
import { settings, displayName, signalUrl, receiveDir, clipboardCanSend, clipboardCanReceive, customIceServers } from '@/stores/settings';
import { local } from '@/platform';
import { localizeLocation } from '@uremote/shared/geo';
import { composeScreens, unionRect, supported as superScreenSupported } from '@/engine/superscreen';

const SUPER_SCREEN = 'all'; // 多屏同时看：所有显示器按实际摆放合成
const ONE_SCREEN = 'super';
const EXIT_SUPER = 'super-exit'; // 退出超级屏：恢复多块屏后显示主屏 // 超级屏：多块显示器临时切成“复制”模式，只剩一块屏，所有程序都在这块屏上（Windows）
const MAX_WINDOWS = 30;
const WINDOW_RECT_TTL_MS = 500; // 单窗口共享：窗口位置缓存时间（窗口可能被移动）

/** 窗口采集源 id 形如 window:<句柄>:0 */
function windowHandle(id) {
    const match = /^window:(\d+):/.exec(String(id || ''));
    return match ? Number(match[1]) : 0;
}

function windowSupported() {
    return svc?.platform === 'win32' && svc?.native?.supported && typeof svc.native.windowRect === 'function';
}

let windowCache = { at: 0, list: [] }; // 枚举窗口有开销：1.5 秒内复用（对方频繁刷新列表时）
async function windowSources() {
    if (!windowSupported()) return [];
    if (Date.now() - windowCache.at < 1500) return windowCache.list;
    try {
        const list = await ut.desktopCaptureSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
        // 不列出 uRemote 自己的窗口（提示条、确认窗口等）
        windowCache = { at: Date.now(), list: list.filter((s) => s.name && !/^uRemote/.test(s.name) && windowHandle(s.id)).slice(0, MAX_WINDOWS) };
        return windowCache.list;
    } catch {
        return [];
    }
}
import { createFileHub, CLIPBOARD_IMAGE_MAX, resumeKey } from '@uremote/shared/files';
import { pipeTunnel } from '@uremote/shared/tunnel';
import { device, getIdentity, codeSalt, setCodeSalt, rotateTempPassword, tempPasswordAge, sessionVerifiers, shareById, startBroadcast as newBroadcastPassword, stopBroadcast as dropBroadcastPassword, hasSwitchToken, claimSwitchToken, releaseSwitchToken, consumeScanToken, hasInvites } from '@/stores/device';
import { myDevices, accountKey, onHelpSignal, onWakeSignal, startMyDevices, isMyDevice, onDeviceOnline, onGroupSignal, onGroupPresence, joinGroup } from '@/stores/mydevices';
import { addLog, isTrusted, isBlocked, trustDevice, blockDevice } from '@/stores/connlog';
import { entitlement, PAYMENT_ENABLED } from '@/stores/entitlement';
import { createDeviceLink, verifyLanHello } from '@uremote/shared/signal';
import { cleanInkText } from '@uremote/shared/ink';
import { formatDeviceCode } from '@uremote/shared/identity';
import { makeDeviceProof } from '@uremote/shared/deviceproof';
import { withinHours } from '@uremote/shared/hours';
import { ipAllowed, isPrivateIp } from '@uremote/shared/ipallow';
import { totp, checkTotp } from '@/stores/totp';
import { parseMessage, SIGNAL_TYPES, clipboardHtmlFits } from '@uremote/shared/protocol';
import { createControlledSession, QUALITY, relayOverTcp } from '@uremote/shared/rtc';
import { createLockout } from '@uremote/shared/lockout';
import { createPressedTracker } from '@uremote/shared/input';
import { nativeKey } from '@uremote/shared/keymap';
import { limitsFor, sessionTier, tierHas } from '@uremote/shared/entitlement';
import { sanitizePerms } from '@uremote/shared/permissions';

const MAX_INCOMING = 4; // 同时被控的会话上限（防止滥用）
const MAX_VIEWERS = 12; // 一对多演示时的上限（每位观众单独编码，太多会占满 CPU）
const maxIncoming = () => (controlled.broadcast ? MAX_VIEWERS : MAX_INCOMING);
const WHEEL_UNIT = 120; // Windows 一格滚轮
const PIXELS_PER_NOTCH = 100; // 浏览器滚轮像素与一格的换算
const CLIPBOARD_POLL_MS = 500;
const CLIPBOARD_MAX = 16000;
// 远程全部结束后稍等再更换临时密码：手机切到后台导致断开时，回到前台可以用原密码重连（仍需本机确认）
const ROTATE_GRACE_MS = 60000;
const BAR_WIDTH = 440;
const BAR_COMPACT_WIDTH = 52; // 收起成边上小标签时的宽度

/** 界面可见的被控状态 */
export const controlled = reactive({
    push: { count: null, token: '', until: 0 }, // 手机提醒：已绑定的手机数、当前绑定口令
    voice: null, // 语音通话中 { sid, mic, name }
    lanDirectError: '', // 局域网直连未能启动的原因
    lanDirectPort: 0, // 局域网直连实际使用的端口（默认 47878，被占用时顺延）
    broadcast: null, // 一对多演示中 { password, startedAt }
    camera: null, // 摄像头请求或开启中 { sid, asking, name }
    switchAsk: null, // 对方请本机交换控制方向 { sid, name }
    pairAsk: null, // 对方请求把本机加入他的设备列表 { sid, name }
    switchTo: null, // 本机同意交换后要连接的电脑 { code, token, name, at }（主窗口处理）
    switched: null, // 对方已按本机的交换请求连上来 { code, at }（主窗口据此关掉本机控制它的窗口）
    sessions: [], // { sid, mode, kind, startedAt }
    transfers: [], // 本机与控制端之间的文件传输（合并所有会话）
    chat: [], // { from: 'peer' | 'me', text, at }
    paused: false, // 本机暂停了对方的键鼠操作
    privacy: false, // 隐私屏开启中
    relay: null, // 本机本月中继用量 { used, quota, whitelisted }
    powerPending: null, // { action, at, delay } 已安排的重启 / 关机（可取消）
    cast: null, // { sid, name } 对方正在投屏（画面轨道见 castTrack()）
    lastError: ''
});

let castMediaTrack = null;
export function castTrack() {
    return castMediaTrack;
}
function onCast(entry, track) {
    if (track) {
        castMediaTrack = track;
        controlled.cast = { sid: entry.sid, name: entry.caller?.name || '对方' };
        try {
            ut?.showMainWindow?.(); // 插件可能在后台：把主窗口叫出来显示投屏
        } catch {
            /* 忽略 */
        }
    } else if (controlled.cast?.sid === entry.sid) {
        castMediaTrack = null;
        controlled.cast = null;
    }
}

function notify(text) {
    if (!settings.notifyControlled) return;
    try {
        ut?.showNotification?.(t(text));
    } catch {
        /* 忽略 */
    }
}

/** 暂停 / 恢复对方的键鼠操作（对方仍可查看），并告知对方 */
export function setPaused(value) {
    controlled.paused = Boolean(value);
    syncLocalCursor(); // 暂停时本机要用鼠标：恢复光标
    for (const entry of sessions.values()) {
        if (entry.session.mode !== 'full') continue;
        if (controlled.paused) {
            releaseInput(entry);
            // 暂停是本机的紧急刹车：命令行（连同其中的程序）与端口映射一并关闭
            for (const id of entry.shells || []) svc?.ops?.closeShell(id);
            entry.shells?.clear();
            for (const handle of [...(entry.tunnels || [])]) handle.close();
            entry.files?.cancelAll({ keep: true, reason: '对方暂停了操作' }); // 进行中的文件收发也一并中止（保留断点，恢复后重新发送可接着传）
        }
        entry.session.sendControl({ type: 'error', code: controlled.paused ? 'paused' : 'resumed', message: controlled.paused ? '对方暂停了你的操作，目前只能查看' : '对方已恢复你的操作' });
    }
    if (controlled.paused && controlled.camera) stopCameraLocal(); // 摄像头也一并关闭
    if (!controlled.paused) startClipboardWatch(); // 暂停期间剪贴板监听已停止
    updateBar();
}

// ---------- 路由器端口映射 ----------
async function mapCandidate(entry, candidate, sendExtra) {
    if (!svc?.upnp || candidate.type !== 'host' || candidate.protocol !== 'udp' || !candidate.port) return;
    entry.mappedPorts = entry.mappedPorts || [];
    // 每块网卡各有一个端口：最多映射 4 个（只映射与路由器同网段的那块，虚拟机 / VPN 网卡的跳过，不占名额）
    if (entry.mappedPorts.includes(candidate.port) || entry.mappedPorts.length >= 4) return;
    entry.mappedPorts.push(candidate.port);
    try {
        const externalIp = await svc.upnp.map(candidate.port, candidate.address || '');
        if (!externalIp) return void (entry.mappedPorts = entry.mappedPorts.filter((p) => p !== candidate.port));
        // 外网候选：路由器的公网地址 + 映射端口，优先级与普通公网候选相当
        sendExtra({
            candidate: `candidate:${9000 + (entry.mappedSeq = (entry.mappedSeq || 0) + 1)} 1 udp 1686052607 ${externalIp} ${candidate.port} typ srflx raddr 0.0.0.0 rport 0`,
            sdpMid: candidate.sdpMid,
            sdpMLineIndex: candidate.sdpMLineIndex
        });
    } catch {
        entry.mappedPorts = entry.mappedPorts.filter((p) => p !== candidate.port); // 路由器拒绝或不支持：腾出名额，不影响普通连接
    }
}

// ---------- 隐私屏：每块显示器一个全屏遮罩（排除于屏幕采集、鼠标穿透、不抢焦点） ----------
// 遮罩由 Windows 系统助手创建：插件自己的窗口（Electron setContentProtection）实测只会被“采集时涂黑”，
// 对方看到的就是整屏黑。助手确认系统支持排除于采集（Windows 10 2004+）才开启，否则如实报告不支持。
function privacySupported() {
    return svc?.platform === 'win32' && Boolean(ut?.getAllDisplays && svc.native?.privacyShow);
}
function setPrivacy(on) {
    if (on === controlled.privacy) return controlled.privacy;
    if (!on) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
                svc.native.privacyHide();
                break;
            } catch {
                /* 偶发管道错误重试一次；助手已退出时遮罩随之消失 */
            }
        }
        controlled.privacy = false;
        updateBar();
        return false;
    }
    if (!privacySupported() || !settings.allowPrivacy) return false;
    let shown = false;
    try {
        // 隐私屏开着时默认锁定本机实体键鼠（对方注入的照常生效）；本机随时可按 Ctrl+Alt+End 解除
        const lock = settings.privacyLockInput !== false;
        const text = (settings.privacyText || '这台电脑正在被远程维护，请勿操作') + (lock ? '\n\n本机键盘鼠标已暂时锁定，按 Ctrl+Alt+End 可解除' : '');
        shown = svc.native.privacyShow(ut.getAllDisplays().map((d) => displayRect(d)).map((r) => [r.x, r.y, r.width, r.height].map(Math.round)), text, lock);
    } catch {
        shown = false; // 助手不可用：不开启（宁可没有隐私屏，也不能让对方看到黑屏）
    }
    controlled.privacy = shown;
    clearInterval(privacyKeepTimer);
    if (shown && settings.privacyLockInput !== false) {
        try {
            if (svc.native.privacyLockFailed?.()) notify('隐私屏已开启，但系统没有允许锁定本机键鼠');
        } catch {
            /* 旧版助手 */
        }
    }
    // 开着期间每 10 秒续约：插件崩溃或被结束后，助手 30 秒内自动撤掉黑屏
    if (shown) privacyKeepTimer = setInterval(() => {
        if (!controlled.privacy) return clearInterval(privacyKeepTimer);
        let still = true;
        try {
            still = svc.native.privacyKeep?.() !== false;
        } catch {
            /* 助手重启中：下次再续 */
        }
        if (!still) {
            // 本机按 Ctrl+Alt+End 撤掉了隐私屏（或助手已撤掉）：同步状态并告诉对方
            clearInterval(privacyKeepTimer);
            controlled.privacy = false;
            updateBar();
            for (const entry of sessions.values()) entry.session.sendControl({ type: 'privacy', on: false, message: '对方电脑旁的人解除了隐私屏' });
        }
    }, 10000);
    updateBar();
    return shown;
}
let privacyKeepTimer = null;

// ---------- 空闲自动断开 ----------
let idleTimer = null;
// 中继流量有限：画面在播放、但对方长时间没有任何操作（多半人已离开）才断开；
// 对方窗口隐藏时画面已暂停（几乎不占流量）不计；本机在中继白名单内不限。断开前 1 分钟提醒对方。
const RELAY_IDLE_MINUTES = 30;
function checkIdle() {
    const now = Date.now();
    endShareSessions(); // 共享到期
    for (const entry of sessions.values()) {
        // 单次远程最长时长（屏幕墙、演示观众也受限）：到点结束，提前 1 分钟提醒
        if (settings.maxSessionMinutes && entry.mode && entry.startedAt) {
            const left = entry.startedAt + settings.maxSessionMinutes * 60000 - now;
            if (left <= 0) {
                entry.session.end('time-limit');
                continue;
            }
            if (left <= 60000 && !entry.limitWarned) {
                entry.limitWarned = true;
                entry.session.sendControl({ type: 'error', code: 'time-limit', message: `对方设置了每次远程最长 ${settings.maxSessionMinutes} 分钟，1 分钟后将自动结束` });
                notify('本次远程 1 分钟后将按设置自动结束');
            }
        }
        if (entry.monitor || entry.broadcast) continue; // 屏幕墙、一对多演示的观众只看不操作，不按空闲断开
        const relayLimit = entry.session.route === 'relay' && !controlled.relay?.whitelisted && !entry.session.videoPaused ? RELAY_IDLE_MINUTES : 0;
        const limits = [settings.idleMinutes, relayLimit].filter(Boolean);
        if (!limits.length) continue;
        const minutes = Math.min(...limits);
        // 仅查看的会话没有操作：从开始观看（或最近一次切回画面）算起
        const last = entry.session.mode === 'full' ? Math.max(entry.lastInputAt || now, entry.lastActiveAt || 0, entry.files?.busy?.() || entry.tunnels?.size ? now : 0, entry.session.resumedAt || 0) : Math.max(entry.startedAt || now, entry.session.resumedAt || 0);
        const reason = relayLimit && minutes === relayLimit && minutes !== settings.idleMinutes ? 'relay-idle' : 'idle';
        if (now - last > minutes * 60000) entry.session.end(reason);
        else if (now - last > (minutes - 1) * 60000 && !entry.idleWarned) {
            entry.idleWarned = true;
            entry.session.sendControl({ type: 'error', code: 'idle', message: entry.session.mode === 'full' ? `${minutes} 分钟没有操作，1 分钟后将自动断开；动一下鼠标即可保持连接` : '观看时间较长，1 分钟后将自动断开；可重新连接' });
        } else if (now - last < (minutes - 1) * 60000) entry.idleWarned = false;
    }
}

// ---------- 被控期间隐藏壁纸（临时修改，结束或下次启动时恢复） ----------
const WALLPAPER_FILE = 'device.json';
let wallpaperHidden = false;
function wallpaperBackup(value) {
    // 记在本机 device.json 的 wallpaperBackup 字段：意外退出时下次启动可恢复
    const data = local.read(WALLPAPER_FILE) || {};
    if (value === undefined) return typeof data.wallpaperBackup === 'string' ? data.wallpaperBackup : null;
    if (value === null) delete data.wallpaperBackup;
    else data.wallpaperBackup = value;
    local.write(WALLPAPER_FILE, data);
}
function hideWallpaper() {
    if (wallpaperHidden || !settings.hideWallpaper || svc?.platform !== 'win32' || !svc?.native?.supported) return;
    try {
        const current = svc.native.wallpaper();
        if (!current) return; // 本来就是纯色
        wallpaperBackup(current);
        if (svc.native.setWallpaper('')) wallpaperHidden = true;
    } catch {
        /* 忽略 */
    }
}
export function restoreWallpaper() {
    let backup = null;
    try {
        backup = wallpaperBackup();
    } catch {
        return;
    }
    if (!backup || svc?.platform !== 'win32' || !svc?.native?.supported) return;
    try {
        svc.native.setWallpaper(backup);
    } catch {
        return;
    }
    wallpaperBackup(null);
    wallpaperHidden = false;
}

/** 被远程期间不让电脑休眠、关屏（否则对方看到黑屏或断开） */
let awakeOn = false;
function keepAwake(on) {
    if (on === awakeOn || !svc?.native?.keepAwake) return;
    awakeOn = on;
    svc.native
        .prepare()
        .then(() => svc.native.keepAwake(on))
        .catch(() => (awakeOn = false));
}

// 远程期间本机换了网络（如从外面回到局域网）：通知控制端立即重新找线路（线路只能由控制端重启）；没有远程时不检查
let netTimer = null;
let netSig = '';
function watchNetwork(active) {
    if (!active || !svc?.netSignature) {
        clearInterval(netTimer);
        netTimer = null;
        return;
    }
    if (netTimer) return;
    const read = () => {
        try {
            return svc.netSignature();
        } catch {
            return netSig; // 读不到网卡信息（受限系统）：当作没变
        }
    };
    netSig = read();
    netTimer = setInterval(() => {
        // 所有远程都已是局域网直连：没有更好的线路可换，不读网卡（Windows 上读一次约 9ms）
        if ([...sessions.values()].every((e) => !e.mode || e.routes?.[e.routes.length - 1] === 'lan')) return void (netSig = null);
        const sig = read();
        if (netSig === null) return void (netSig = sig); // 刚恢复检查：先记下当前值
        if (sig === netSig) return;
        netSig = sig;
        if (!sig) return; // 网卡全断：没网，等恢复时再通知
        for (const entry of sessions.values()) if (entry.mode) entry.session.sendControl({ type: 'net-changed' });
    }, 5000);
}
function onSessionsChanged(replaced = false) {
    const active = controlled.sessions.length > 0;
    watchNetwork(active);
    // 同一设备断网重连顶替旧会话：新会话马上接上，保持隐私屏、暂停、隐藏壁纸等本机状态不变
    if (!active && replaced) return;
    keepAwake(active);
    if (active) {
        hideWallpaper();
        if (!idleTimer) idleTimer = setInterval(checkIdle, 30000); // 也用于中继空闲断开，始终启动
    } else {
        if (wallpaperHidden) restoreWallpaper();
        if (controlled.privacy) setPrivacy(false); // 远程全部结束：关闭隐私屏
        clearInterval(idleTimer);
        idleTimer = null;
        if (controlled.paused) controlled.paused = false;
    }
}

const lockout = createLockout();
// 整机计数：攻击者不断换 IP 和设备码时单来源计数拦不住；累计 20 次错误后整机逐步放慢（最长 10 分钟）。
// 门槛放高，免得别人随手就能把本机主人也锁在外面
const globalLockout = createLockout({ freeAttempts: 20, maxLockMs: 10 * 60 * 1000 });
/**
 * 错误密码锁定同时按“来源设备”和“来源 IP”计数：换一个新身份（设备码免费生成）也绕不过同一 IP 的锁定。
 * 局域网直连没有公网 IP 时只按设备计。
 */
function lockoutFor(caller) {
    const ipKey = caller.ip ? `ip:${caller.ip}` : '';
    // 我的设备、信任设备（设备码经信令验签）不受整机计数影响：别人刷满整机计数也锁不住本机主人
    const exempt = Boolean(caller.from && (isMyDevice(caller.from) || isTrusted(caller.from, caller.fp)));
    const keys = (k) => (exempt ? [k] : [k, ipKey]).filter((x, i, a) => x && a.indexOf(x) === i);
    return {
        check(key) {
            const results = [...keys(key).map((k) => lockout.check(k)), ...(exempt ? [] : [globalLockout.check('all')])];
            const blocked = results.find((r) => !r.allowed);
            return blocked || { allowed: true, retryAfterMs: 0 };
        },
        failure(key) {
            const results = [...keys(key).map((k) => lockout.failure(k)), ...(exempt ? [] : [globalLockout.failure('all')])];
            return results.reduce((a, b) => (b.retryAfterMs > a.retryAfterMs ? b : a), results[0]);
        },
        // 公开口令（无密码请求、协助口令、演示口令）谁都能通过：不能用它清零错误计数，否则猜几次密码后用它一刷就能无限猜
        success(key, id) {
            if (id !== 'fixed' && id !== 'account') return;
            for (const k of keys(key)) lockout.success(k);
            globalLockout.success('all');
        }
    };
}
const sessions = new Map(); // sid → { session, screenId, pressed, wheel }
const iceBySid = new Map();
const callerBySid = new Map(); // sid → 控制端信息（信令服务校验过的设备码、名称、IP、大致位置）
let link = null;
let barId = null;
// 被控提示条一直置顶：远程鼠标移到它上面时点击会落在提示条上，挡住对方操作下面的程序。
// 远程鼠标进入提示条区域时让它鼠标穿透并淡化，离开或停下 2 秒后恢复（本机用户随时能点到“断开”）
let barRect = null; // 物理像素
let barRectAt = 0;
let barYield = false;
let barYieldTimer = null;
function barPhysicalRect() {
    if (!barId || !svc?.windows?.bounds) return null;
    if (barRect && Date.now() - barRectAt < 1500) return barRect;
    const b = svc.windows.bounds(barId);
    if (!b) return (barRect = null);
    const s = svc.platform === 'linux' ? ut.getDisplayMatching?.(b)?.scaleFactor || 1 : 1;
    barRect = svc.platform === 'win32' && ut.dipToScreenRect ? ut.dipToScreenRect(b) : svc.platform === 'linux' ? { x: b.x * s, y: b.y * s, width: b.width * s, height: b.height * s } : b;
    barRectAt = Date.now();
    return barRect;
}
let barYieldSince = 0;
let barYieldCooldown = 0;
const BAR_YIELD_MAX_MS = 4000;
function setBarYield(on) {
    const now = Date.now();
    if (on && (now < barYieldCooldown || (barYield && now - barYieldSince > BAR_YIELD_MAX_MS))) {
        if (now >= barYieldCooldown) barYieldCooldown = now + 3000; // 让够了：恢复并冷却，本机用户此时一定能点到
        on = false;
    }
    clearTimeout(barYieldTimer);
    if (on) barYieldTimer = setTimeout(() => setBarYield(false), 2000);
    if (barYield === on || !barId) return;
    barYield = on;
    if (on) barYieldSince = now;
    svc.windows.passThrough?.(barId, on);
}
function yieldBarFor(nativeEvents) {
    let last = null;
    for (const e of nativeEvents) if (e[0] === 'm') last = e;
    if (!last) return;
    const r = barPhysicalRect();
    if (!r) return;
    const m = 12; // 留一点边，指针贴近时就让开
    setBarYield(last[1] >= r.x - m && last[1] <= r.x + r.width + m && last[2] >= r.y - m && last[2] <= r.y + r.height + m);
}
let rotateTimer = null;
let skipRotateOnce = false; // 对方发起重启：这次结束不更换临时密码

// ---------- 屏幕 ----------
let screenSourceCache = null; // { at, list: Promise }
async function screenSources() {
    if (screenSourceCache && Date.now() - screenSourceCache.at < 1000) return screenSourceCache.list;
    const list = ut.desktopCaptureSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    screenSourceCache = { at: Date.now(), list };
    try {
        return await list;
    } catch (error) {
        screenSourceCache = null; // 失败不缓存
        throw error;
    }
}

function displayFor(source) {
    const displays = ut.getAllDisplays ? ut.getAllDisplays() : [];
    return displays.find((d) => String(d.id) === String(source.display_id)) || null;
}

// 鼠标所在屏幕（跟随鼠标切换屏幕用）：屏幕与采集源的对应关系每 15 秒刷新一次，避免频繁枚举
const cursorMap = { at: 0, list: [] };
function cursorScreen() {
    if (!ut?.getCursorScreenPoint || !ut?.getDisplayNearestPoint) return null;
    if (Date.now() - cursorMap.at > 15000) {
        cursorMap.at = Date.now();
        screenSources().then((sources) => (cursorMap.list = sources.map((s) => ({ id: s.id, display: String(s.display_id || '') })))).catch(() => {});
    }
    const display = ut.getDisplayNearestPoint(ut.getCursorScreenPoint());
    return cursorMap.list.find((s) => s.display && s.display === String(display?.id))?.id || null;
}

/** 前台窗口所在屏幕（跟随焦点窗口用，Windows）：取窗口中心点落在哪块屏 */
function focusScreen() {
    if (!svc?.native?.foregroundRect || !ut?.getAllDisplays) return null;
    const r = svc.native.foregroundRect();
    if (!r || !r.handle) return null;
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    const display = ut.getAllDisplays().find((d) => {
        const p = displayRect(d);
        return cx >= p.x && cx < p.x + p.width && cy >= p.y && cy < p.y + p.height;
    });
    const id = display ? cursorMap.list.find((s) => s.display && s.display === String(display.id))?.id || null : null;
    return { handle: r.handle, id };
}

/** 没指定屏幕时用哪块：主屏（第一块不一定是主屏） */
function defaultSource(sources) {
    const primaryId = ut.getPrimaryDisplay?.()?.id;
    return sources.find((s) => primaryId != null && displayFor(s)?.id === primaryId) || sources[0];
}

async function listScreens() {
    const sources = await screenSources();
    const list = sources.map((source, index) => {
        const display = displayFor(source);
        return {
            id: source.id,
            name: sources.length > 1 ? `屏幕 ${index + 1}` : '屏幕',
            primary: Boolean(display && ut.getPrimaryDisplay && ut.getPrimaryDisplay().id === display.id),
            bounds: display ? display.bounds : null
        };
    });
    if (sources.length > 1 && superScreenSupported()) {
        // 每块屏在合成画面里的位置（0~1）：控制端“每块屏单独窗口”据此裁切
        const rects = sources.map((source) => ({ id: source.id, display: displayFor(source) })).filter((x) => x.display).map((x) => ({ id: x.id, r: displayRect(x.display) }));
        let layout = null;
        if (rects.length > 1) {
            const minX = Math.min(...rects.map((x) => x.r.x));
            const minY = Math.min(...rects.map((x) => x.r.y));
            const W = Math.max(...rects.map((x) => x.r.x + x.r.width)) - minX;
            const H = Math.max(...rects.map((x) => x.r.y + x.r.height)) - minY;
            if (W > 0 && H > 0) layout = rects.map((x) => ({ id: x.id, x: (x.r.x - minX) / W, y: (x.r.y - minY) / H, w: x.r.width / W, h: x.r.height / H }));
        }
        list.unshift({ id: SUPER_SCREEN, name: `多屏同时看（${sources.length} 块屏）`, primary: false, bounds: null, layout });
    }
    // 超级屏：有多块屏时可用；已经切成一块屏时也要列出（当前选中）
    if (superActive) {
        // 超级屏开着：只剩这一屏，另给一个恢复多块屏的入口
        list.length = 0;
        list.push({ id: ONE_SCREEN, name: '超级屏', primary: false, bounds: null }, { id: EXIT_SUPER, name: '退出超级屏（恢复多块屏）', primary: false, bounds: null });
    } else if (svc?.platform === 'win32' && svc.native?.displayTopology && sources.length > 1) list.unshift({ id: ONE_SCREEN, name: '超级屏', primary: false, bounds: null });
    for (const win of await windowSources()) list.push({ id: win.id, name: win.name.slice(0, 80), kind: 'window', primary: false, bounds: null });
    return list;
}

/**
 * 显示器在“注入输入用的坐标系”中的矩形：
 *   Windows：物理像素（dipToScreenRect，混合缩放也准确）；macOS：全局点坐标（即 bounds）；Linux X11：物理像素（bounds × 缩放）
 */
function displayRect(display) {
    if (svc?.platform === 'darwin') return display.bounds;
    if (svc?.platform === 'linux') {
        const s = display.scaleFactor || 1;
        return { x: Math.round(display.bounds.x * s), y: Math.round(display.bounds.y * s), width: Math.round(display.bounds.width * s), height: Math.round(display.bounds.height * s) };
    }
    return ut.dipToScreenRect ? ut.dipToScreenRect(display.bounds) : display.bounds;
}

/** 超级屏：分别采集每块屏，按物理坐标合成 */
async function captureAll(sources) {
    const items = sources.map((source) => ({ source, display: displayFor(source) })).filter((item) => item.display);
    if (items.length < 2) throw new Error('只有一块屏幕');
    const tracks = [];
    try {
        for (const item of items) {
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: item.source.id, maxFrameRate: 30 } }
            });
            tracks.push(stream.getVideoTracks()[0]);
        }
    } catch (error) {
        tracks.forEach((t) => t.stop());
        throw error;
    }
    const track = composeScreens(tracks, items.map((item) => displayRect(item.display)));
    return { track, screenId: SUPER_SCREEN };
}

// ---------- 超级屏（显示器复制模式） ----------
let superActive = false; // 本插件把显示器切成了复制模式
const SUPER_FLAG_FILE = 'device.json';
function superFlag(value) {
    try {
        const data = local.read(SUPER_FLAG_FILE) || {};
        if (value === undefined) return Boolean(data.superScreen);
        if (value) data.superScreen = true;
        else delete data.superScreen;
        local.write(SUPER_FLAG_FILE, data);
    } catch {
        /* 本机数据暂时不可写 */
    }
    return value;
}
async function waitScreens(test, timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const sources = await screenSources().catch(() => []);
        if (test(sources)) return sources;
        await new Promise((r) => setTimeout(r, 300));
    }
    return null;
}
/** 切换显示模式（复制 / 扩展）的操作串行执行，避免并发切换 */
let topologyChain = Promise.resolve();
function serialTopology(fn) {
    const run = topologyChain.then(fn, fn);
    topologyChain = run.catch(() => {});
    return run;
}
/** 显示模式变了：各会话的屏幕坐标范围稍后重新计算（系统的显示器信息更新有延迟） */
function refreshRectsLater() {
    for (const delay of [800, 2500]) {
        setTimeout(async () => {
            for (const entry of sessions.values()) if (entry.screenId) entry.rect = await physicalRect(entry.screenId).catch(() => entry.rect);
        }, delay);
    }
}
/** 其他会话（不含 self）是否正在用超级屏 / 正在看别的屏 */
const othersOn = (self, test) => [...sessions.values()].some((e) => e !== self && e.screenId && test(e.screenId));

function captureOneScreen(self) {
    return serialTopology(async () => {
        if (!superActive) {
            const before = await screenSources();
            if (before.length < 2) throw new Error('只有一块屏幕');
            if (othersOn(self, (id) => id !== ONE_SCREEN)) throw new Error('还有其他人在远程这台电脑，暂时不能开启超级屏');
            await svc.native.prepare();
            superFlag(true); // 先记下：万一插件中途退出，下次启动时恢复
            if (!svc.native.displayTopology('clone')) {
                superFlag(false);
                throw new Error('无法切换显示模式（显示器可能不支持复制模式）');
            }
            superActive = true;
            if (!(await waitScreens((list) => list.length === 1))) {
                await restoreExtend(); // 没切成一块屏：恢复并报错
                throw new Error('切换显示模式超时，已恢复');
            }
            refreshRectsLater();
        }
        try {
            const sources = await screenSources();
            const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sources[0].id, maxFrameRate: 60 } } });
            return { track: stream.getVideoTracks()[0], screenId: ONE_SCREEN };
        } catch (error) {
            if (!othersOn(self, (id) => id === ONE_SCREEN)) await restoreExtend(); // 采集失败：没人在用就恢复多屏
            throw error;
        }
    });
}
/** 恢复为扩展模式：成功才清除标记；失败保留状态，下次结束或启动时再试 */
async function restoreExtend() {
    try {
        await svc.native.prepare();
        if (!svc.native.displayTopology('extend')) return false;
    } catch {
        return false;
    }
    superActive = false;
    superFlag(false);
    await waitScreens((list) => list.length > 1, 4000);
    refreshRectsLater();
    return true;
}
function endOneScreen() {
    return serialTopology(async () => {
        if (!superActive && !superFlag()) return true;
        const ok = await restoreExtend();
        if (!ok) notify('未能恢复显示器的扩展模式，可在系统“显示设置”里改回“扩展这些显示器”');
        return ok;
    });
}

async function capture(screenId, self = null) {
    if (screenId === EXIT_SUPER) {
        if (superActive && othersOn(self, (id) => id === ONE_SCREEN)) throw new Error('其他人正在使用超级屏，暂时不能退出');
        await endOneScreen();
        screenId = undefined; // 恢复后显示第一块屏
    }
    if (screenId === ONE_SCREEN && svc?.platform === 'win32' && svc.native?.displayTopology) return captureOneScreen(self);
    // 超级屏开着：新连入的人也看这一块屏；本人切去别的屏且没有其他人在用超级屏时，先恢复多屏
    if (superActive) {
        if (!screenId || othersOn(self, (id) => id === ONE_SCREEN)) {
            if (screenId) throw new Error('其他人正在使用超级屏，暂时不能切换屏幕');
            return captureOneScreen(self);
        }
        await endOneScreen();
    }
    const sources = await screenSources(); // 显示模式可能刚变过：重新读取
    if (screenId === SUPER_SCREEN && sources.length > 1 && superScreenSupported()) return captureAll(sources);
    if (windowHandle(screenId) && windowSupported()) {
        if (!svc.native.windowRect(windowHandle(screenId))) throw new Error('该窗口已关闭');
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: screenId, maxFrameRate: 60 } }
        });
        return { track: stream.getVideoTracks()[0], screenId };
    }
    const source = sources.find((s) => s.id === screenId) || defaultSource(sources);
    if (!source) throw new Error('没有可采集的屏幕');
    const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: source.id, maxFrameRate: 60 } }
    });
    return { track: stream.getVideoTracks()[0], screenId: source.id };
}

/** 系统声音（Windows：桌面采集附带系统回放声音；需同时请求画面，取到后立即停掉画面） */
async function captureAudio() {
    const stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'desktop' } },
        video: { mandatory: { chromeMediaSource: 'desktop', maxWidth: 16, maxHeight: 16, maxFrameRate: 1 } }
    });
    stream.getVideoTracks().forEach((t) => t.stop());
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('没有可采集的系统声音');
    return track;
}

/** 当前屏幕在虚拟桌面中的物理像素矩形（混合缩放、多屏时也准确） */
async function physicalRect(screenId) {
    const sources = await screenSources();
    if (screenId === SUPER_SCREEN) {
        const rects = sources.map(displayFor).filter(Boolean).map(displayRect);
        return rects.length ? unionRect(rects) : null;
    }
    if (windowHandle(screenId)) return windowSupported() ? svc.native.windowRect(windowHandle(screenId)) : null;
    const source = sources.find((s) => s.id === screenId) || defaultSource(sources);
    const display = source && displayFor(source);
    if (!display) return null;
    return displayRect(display);
}

// ---------- 本机绘制光标（控制端按对方光标形状在它那边画） ----------
let cursorTimer = null;
let cursorShapeLast = '';
let cursorHideAt = 0;
let lastRemoteMoveAt = 0;
let cursorShapeErrors = 0;
/** 所有完全控制的会话都要求本机绘制时才隐藏（还有旧版控制端在看时不隐藏，否则它那边就看不到光标了） */
function wantsHiddenCursor() {
    const active = [...sessions.values()].filter((e) => e.session.mode); // 已开始的会话（含仅查看、演示观众：它们看画面里的光标）
    return !controlled.paused && active.some((e) => e.session.mode === 'full') && active.every((e) => e.localCursor);
}
function syncLocalCursor() {
    const any = [...sessions.values()].some((e) => e.localCursor);
    if (any && !cursorTimer) cursorTimer = setInterval(() => (Date.now() - lastRemoteMoveAt < 3000 || ++cursorIdleTick % 5 === 0) && pollCursorShape(), 60); // 对方停手 3 秒后每 300ms 查一次，省 CPU
    if (!any && cursorTimer) {
        clearInterval(cursorTimer);
        cursorTimer = null;
    }
    if (!wantsHiddenCursor() && cursorMarked()) {
        try {
            if (svc?.native?.hideCursor?.(false) !== false) markCursorHidden(false); // 恢复失败（如此刻在安全桌面）：保留标记，下次再试
        } catch {
            /* 助手不可用 */
        }
    }
}
/** 记下“隐藏过本机光标”：原生助手被强制结束来不及恢复时，下次启动据此恢复 */
const CURSOR_MARK = 'uremote.cursorHidden';
let cursorMarkFallback = false;
let cursorIdleTick = 0;
let cursorMarkCache = null; // 本机存储里的标记读一次存内存（以前每 60ms 读一次）
function markCursorHidden(on) {
    cursorMarkCache = Boolean(on);
    try {
        if (on) localStorage.setItem(CURSOR_MARK, '1');
        else localStorage.removeItem(CURSOR_MARK);
    } catch {
        cursorMarkFallback = on; // 存不了：记在内存里
    }
}
function cursorMarked() {
    if (cursorMarkCache !== null) return cursorMarkCache || cursorMarkFallback;
    try {
        cursorMarkCache = localStorage.getItem(CURSOR_MARK) === '1';
        return cursorMarkCache || cursorMarkFallback;
    } catch {
        return true;
    }
}
function pollCursorShape() {
    if (cursorMarked() && (!wantsHiddenCursor() || Date.now() - lastRemoteMoveAt > 4000)) {
        try {
            if (svc?.native?.hideCursor?.(false) !== false) markCursorHidden(false); // 远程停手 4 秒或条件变了（旧版控制端、观众加入）：恢复本机光标，再动再藏；恢复失败保留标记下次再试
        } catch {
            /* 助手不可用 */
        }
    }
    let shape;
    try {
        shape = svc.native.cursorShape();
        cursorShapeErrors = 0;
    } catch {
        if (++cursorShapeErrors >= 3 && cursorTimer) {
            clearInterval(cursorTimer); // 助手不可用：别每 60ms 同步卡一次界面
            cursorTimer = null;
        }
        return;
    }
    if (shape === cursorShapeLast) return;
    cursorShapeLast = shape;
    for (const e of sessions.values()) if (e.localCursor) e.session.sendControl({ type: 'cursor-shape', shape });
}

// ---------- 输入 ----------
function toNative(entry, events, rect) {
    const out = [];
    for (const event of events) {
        const [type, a, b] = event;
        if (type === 'm' && rect) {
            out.push(['m', rect.x + a * Math.max(0, rect.width - 1), rect.y + b * Math.max(0, rect.height - 1)]);
        } else if (type === 'd' || type === 'u') {
            out.push([type, a]);
        } else if (type === 'w') {
            // 累积像素，满一格（或触控板的细粒度）再发送，保持平滑
            entry.wheel[0] += (a / PIXELS_PER_NOTCH) * WHEEL_UNIT;
            entry.wheel[1] += (b / PIXELS_PER_NOTCH) * WHEEL_UNIT;
            const dx = Math.trunc(entry.wheel[0]);
            const dy = Math.trunc(entry.wheel[1]);
            entry.wheel[0] -= dx;
            entry.wheel[1] -= dy;
            if (dx || dy) out.push(['w', dx, dy]);
        } else if (type === 't' && rect) {
            // 触屏注入（Windows 触摸屏，会员）：换算为物理像素
            if (svc?.platform === 'win32' && tierHas(effectiveTier(entry), 'touchInjection')) out.push(['t', a, b, Math.round(rect.x + event[3] * Math.max(0, rect.width - 1)), Math.round(rect.y + event[4] * Math.max(0, rect.height - 1))]);
        } else if (type === 'p' && rect) {
            const px = Math.round(rect.x + b * Math.max(0, rect.width - 1));
            const py = Math.round(rect.y + event[3] * Math.max(0, rect.height - 1));
            if (svc?.platform === 'win32') out.push(['p', a, px, py, Math.round(event[4] * 1024), event[5], event[6]]); // 系统笔输入（压感 0~1024）
            else {
                out.push(['m', px, py]); // 其他系统：笔当鼠标
                if (a === 0) out.push(['d', 0]);
                else if (a === 2) out.push(['u', 0]);
            }
        } else if (type === 'r') {
            // 相对移动（游戏模式）：Windows 且有会员权益时才执行
            if (svc?.platform === 'win32' && tierHas(effectiveTier(entry), 'relativeMouse')) out.push(['r', a, b]);
        } else if (type === 'kd' || type === 'ku') {
            const key = nativeKey(a, svc?.platform);
            if (key) out.push([type, key[0], key[1]]);
        }
    }
    return out;
}

async function applyInput(sid, events) { // 调用处已按到达顺序串行（inputChain）
    const entry = sessions.get(sid);
    if (!entry || !svc?.native?.supported) return;
    entry.lastInputAt = Date.now();
    if (controlled.paused || !entryPerms(entry).input || entry.session.camera) return void releaseInput(entry); // 本机暂停了对方的操作、没有授予键鼠权限，或正在看摄像头（按住的先抬起）
    if (localDecisionPending()) {
        releaseInput(entry); // 按住的先抬起（否则确认期间丢掉的抬起事件让被控端一直按着）
        return void tellBlocked(entry); // 本机正在确认某件事：不注入任何远程输入
    }
    entry.lastRemoteInputAt = Date.now();
    // 单窗口共享：窗口可能被移动或改变大小，位置定期刷新
    if (windowHandle(entry.screenId) && Date.now() - (entry.rectAt || 0) > WINDOW_RECT_TTL_MS) {
        entry.rect = await physicalRect(entry.screenId);
        entry.rectAt = Date.now();
        if (!entry.rect) return;
    } else if (entry.screenId && entry.screenId !== SUPER_SCREEN && !windowHandle(entry.screenId) && Date.now() - (entry.rectAt || 0) > 2000) {
        entry.rectAt = Date.now();
        if (Date.now() - cursorMap.at > 15000) cursorScreen(); // 顺带刷新采集源与显示器的对应关系
        const displayId = cursorMap.list.find((s) => s.id === entry.screenId)?.display;
        const display = displayId && (ut.getAllDisplays?.() || []).find((d) => String(d.id) === displayId);
        const r = display && displayRect(display);
        if (r && (!entry.rect || r.x !== entry.rect.x || r.y !== entry.rect.y || r.width !== entry.rect.width || r.height !== entry.rect.height)) entry.rect = r;
    }
    if (!entry.rect) entry.rect = await physicalRect(entry.screenId);
    if (!sessions.has(entry.sid) || controlled.paused || localDecisionPending()) return void (sessions.has(entry.sid) && releaseInput(entry)); // 等窗口位置期间会话结束、本机暂停或弹出确认：不再注入（按住的先抬起）
    try {
        const native = toNative(entry, events, entry.rect);
        yieldBarFor(native); // 先让开再注入：移入后立刻点击也不落在提示条上
        for (let i = 0; i < native.length; i += 200) svc.native.input(native.slice(i, i + 200)); // 助手每批最多 200 条：分批，免得尾部的抬起被截掉而卡键
        for (const event of events) entry.pressed.track(event); // 注入成功后再记录按下 / 抬起
        entry.elevatedWarned = false;
        if (events.some((e) => e[0] === 'm')) lastRemoteMoveAt = Date.now();
        if (events.some((e) => e[0] === 'm') && wantsHiddenCursor() && Date.now() - cursorHideAt > 1000) {
            cursorHideAt = Date.now();
            try {
                if (svc.native.hideCursor?.(true)) markCursorHidden(true); // 远程在操作：隐藏本机光标（控制端在它那边画，跟手）；本机一动真鼠标立即恢复
            } catch {
                /* 助手不可用 */
            }
        }
    } catch (error) {
        // 注入失败：只记下按下（之后结束或拦截时会补发抬起）；抬起没送达，不能当成已抬起
        for (const event of events) if (event[0] === 'kd' || event[0] === 'd' || (event[0] === 't' && event[2] !== 2)) entry.pressed.track(event);
        // 系统拒绝输入：多半是对方前台窗口以管理员身份运行
        if (!entry.elevatedWarned) {
            entry.elevatedWarned = true;
            entry.session.sendControl({ type: 'error', code: 'elevated', message: '对方当前窗口需要管理员权限，暂时无法操作。请让对方处理该窗口，或在对方电脑上以管理员身份运行 uTools。' });
        }
        controlled.lastError = error.message;
    }
}

function releaseInput(entry) {
    const events = entry.pressed.releaseAll();
    if (events.length && svc?.native?.supported) {
        try {
            svc.native.input(toNative({ ...entry, pressed: createPressedTracker() }, events, entry.rect));
        } catch {
            /* 会话已结束 */
        }
    }
}

// ---------- 画质 ----------
/** 免确认连接的权限：单独设置了就用单独的，否则用“默认允许对方” */
function autoPerms() {
    return sanitizePerms(settings.trustedPermsOn ? settings.trustedPerms : settings.defaultPerms);
}
/** 本次远程授予的权限（没弹窗的连接用默认权限） */
function entryPerms(entry) {
    // 没弹确认窗口的连接：固定密码、我的设备免密用“免确认连接”的权限；共享、演示、交换等按默认权限（不扩大给别人的权限）
    if (!entry.perms) entry.perms = entry.authId === 'fixed' || entry.authId === 'account' ? autoPerms() : sanitizePerms(settings.defaultPerms);
    return entry.perms;
}

/** 本次远程的有效档位：本机与控制端取较高者 */
function effectiveTier(entry) {
    // 控制端自报的档位无法验证：开通收费后只认本机档位（控制端的会员要等服务端签名档位上线后才计入），
    // 防止改过的客户端冒充会员；收费关闭期间所有人都是最高档，不受影响
    if (PAYMENT_ENABLED && !entry?.peerTierVerified) return entitlement.value.tier;
    return sessionTier(entitlement.value.tier, entry?.peerTier);
}

function qualityFor(route, entry) {
    const limits = limitsFor({ tier: effectiveTier(entry) });
    if (route === 'lan') return { ...QUALITY.lan, maxFramerate: limits.lanFps, maxHeight: limits.maxHeight };
    if (route === 'relay') return limits.relayQuality === 'lite' ? QUALITY.relayFree : { ...QUALITY.relay, maxHeight: limits.maxHeight };
    return { ...(limits.publicFps >= 60 ? QUALITY.directPlus : QUALITY.direct), maxHeight: limits.maxHeight };
}

// ---------- 确认窗口与提示条 ----------
/** 确认：信任设备直接允许；否则弹窗（显示来自哪台设备、大致位置，可勾选“以后信任”） */
/** 网络中断后 60 秒内同一台设备（签名身份一致）重连：沿用上次的授权，不再弹窗打扰 */
const recentGrants = new Map(); // 设备码|指纹 → { mode, perms, until }
const LOCAL_END_REASONS = new Set(['local', 'exit', 'idle', 'relay-idle', 'time-limit']);
// 设备码（匿名的按 IP）→ 本机结束的时间：2 分钟内再连须本机确认。写入本地存储，插件退出重开后仍有效
const LOCAL_END_GUARD_MS = 120000;
const LOCAL_ENDS_FILE = 'local-ends.json';
let localEnds = null;
function localEndMap() {
    if (!localEnds) {
        let saved = {};
        try {
            saved = local.read(LOCAL_ENDS_FILE) || {};
        } catch {
            saved = {};
        }
        localEnds = new Map(Object.entries(saved).filter(([, at]) => Number.isFinite(at) && Date.now() - at < LOCAL_END_GUARD_MS));
    }
    return localEnds;
}
const localEndKeys = (caller) => [caller?.from, caller?.ip && `ip:${caller.ip}`].filter(Boolean);
function endedByLocal(caller) {
    const map = localEndMap();
    return localEndKeys(caller).some((k) => Date.now() - (map.get(k) || 0) < LOCAL_END_GUARD_MS);
}
function markLocalEnd(caller) {
    const map = localEndMap();
    const now = Date.now();
    for (const k of localEndKeys(caller)) map.set(k, now);
    for (const [k, at] of map) if (now - at >= LOCAL_END_GUARD_MS) map.delete(k);
    while (map.size > 50) map.delete(map.keys().next().value);
    try {
        local.write(LOCAL_ENDS_FILE, Object.fromEntries(map));
    } catch {
        /* 写不了时仅在本次运行内生效 */
    }
}
/** 有人请求连接的提示音：两声短促的“叮咚”（10 秒内只响一次，关掉“请求提示音”设置则不响） */
let chimeAt = 0;
function playChime() {
    if (settings.consentChime === false || Date.now() - chimeAt < 10000) return;
    chimeAt = Date.now();
    try {
        const ctx = new AudioContext();
        ctx.resume?.().catch(() => {}); // 窗口隐藏时音频可能处于挂起状态：先唤醒
        if (ctx.state !== 'running') setTimeout(() => ctx.state !== 'running' && globalThis.utools?.shellBeep?.(), 300); // 仍然发不出声：用系统提示音
        const tone = (freq, at) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.frequency.value = freq;
            gain.gain.setValueAtTime(0.0001, ctx.currentTime + at);
            gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + at + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.35);
            osc.connect(gain).connect(ctx.destination);
            osc.start(ctx.currentTime + at);
            osc.stop(ctx.currentTime + at + 0.4);
        };
        tone(880, 0);
        tone(660, 0.22);
        setTimeout(() => ctx.close().catch(() => {}), 1200);
    } catch {
        /* 没有音频设备：只有弹窗 */
    }
}

const requestAskAt = new Map(); // 无密码请求：来源 → 上次弹确认窗的时间
const REQUEST_ASK_GAP_MS = 20000;
function consentFor(entry, info = {}) {
    const caller = entry.caller || {};
    const grantKey = caller.from && caller.fp ? `${caller.from}|${caller.fp}` : '';
    if (grantKey && info.id !== 'request' && info.id !== 'scan' && !shareById(info.id) && !endedByLocal(caller)) { // 扫码口令一律本机确认，掉线重连也不沿用
        // 同一台设备刚才的远程掉线了（会话还没彻底结束，或 60 秒内结束）：沿用当时的授权
        const stale = [...sessions.values()].find((e) => e !== entry && e.mode && e.perms && e.caller?.from === caller.from && e.caller?.fp === caller.fp && e.session.pc?.connectionState !== 'connected');
        const grant = stale ? { mode: stale.mode, perms: stale.perms } : !settings.approveAll && recentGrants.get(grantKey)?.until > Date.now() ? recentGrants.get(grantKey) : null; // 要求每次确认时不沿用刚结束的授权
        if (grant) {
            recentGrants.delete(grantKey);
            if (stale) stale.session.end('replaced');
            entry.perms = grant.perms;
            return Promise.resolve(grant.mode);
        }
    }
    const request = info.id === 'request'; // 无密码请求：信任的设备也必须确认，且不能借此设为信任
    if (request) {
        const key = caller.from ? `dev:${caller.from}` : `ip:${caller.ip || ''}`;
        const last = requestAskAt.get(key) || 0;
        if (Date.now() - last < REQUEST_ASK_GAP_MS) return Promise.resolve(null); // 太频繁：直接拒绝，不弹窗
        requestAskAt.set(key, Date.now());
        if (requestAskAt.size > 200) requestAskAt.delete(requestAskAt.keys().next().value);
    }
    const share = shareById(info.id); // 需要确认的共享密码：同样必须确认，权限不超过共享设定
    entry.request = request;
    if (share) {
        entry.share = share.label;
        entry.shareId = share.id;
    }
    if (!request && !share && info.id !== 'scan' && caller.from && isTrusted(caller.from, caller.fp) && !settings.approveAll && withinHours(settings.unattendedHours) && !endedByLocal(caller)) { // 扫码口令：一律本机确认（与二维码上的说明一致） // 无人值守时段外，信任设备也要本机确认
        entry.perms = autoPerms();
        return Promise.resolve(settings.trustedMode);
    }
    entry.consented = true; // 弹了确认窗口（手机已收到“请求连接”的提醒）
    playChime(); // 提示音：人不在电脑前看着时也能注意到有人请求连接
    return requestConsent(caller, request, (cancel) => (entry.cancelConsent = cancel)).then((result) => {
        if (!request && !share && result.trust && caller.from && result.mode === 'full') trustDevice(caller.from, caller.name, caller.fp);
        entry.perms = sanitizePerms(result.perms || settings.defaultPerms);
        return share?.mode === 'view' && result.mode === 'full' ? 'view' : result.mode;
    });
}

/** 本机有待确认的事项（连接确认窗口、摄像头请求）：此时屏蔽所有远程输入，防止已连上的人替本机点“允许” */
let consentOpen = 0;
const localDecisionPending = () => consentOpen > 0 || Boolean(cameraAsk);
/** 输入被拦时告诉控制端原因（每 10 秒最多一次），免得以为卡死了 */
function tellBlocked(entry) {
    if (Date.now() - (entry.blockedToldAt || 0) < 10000) return;
    entry.blockedToldAt = Date.now();
    entry.session.sendControl({ type: 'error', code: 'local-pending', message: '对方电脑上正弹着确认窗口，等对方处理完后才能继续操作' });
}
/** 本机提示条上的“允许 / 开麦”按钮：远程刚有输入时不认（可能是对方盲点的） */
function recentRemoteInput() {
    const now = Date.now();
    return [...sessions.values()].some((e) => now - (e.lastRemoteInputAt || 0) < 1500);
}

function requestConsent(caller = {}, request = false, onCancel = null) {
    pushToPhone(`有人请求${request ? '控制' : '连接'}「${displayName()}」，请到电脑上确认`); // 不带对方自报的名字（可伪造）
    return new Promise((resolve) => {
        let settled = false;
        let id = null;
        consentOpen += 1;
        const finish = (mode, trust = false, perms = null) => {
            if (settled) return;
            settled = true;
            consentOpen -= 1;
            clearTimeout(timer);
            if (id) svc.windows.close(id);
            resolve({ mode, trust, perms });
        };
        const timeoutSec = settings.consentTimeout;
        const timer = setTimeout(() => finish('timeout'), timeoutSec * 1000);
        onCancel?.(() => finish('deny'));
        const who = caller.from ? { from: caller.from, name: caller.name || '', mine: isMyDevice(caller.from) } : null;
        const perms = sanitizePerms(settings.defaultPerms);
        try {
            id = svc.windows.open(
                'consent',
                { width: 460, height: who ? 560 : 520, resizable: false, minimizable: false, maximizable: false, alwaysOnTop: true, skipTaskbar: false }, // 不设“排除于采集”：Electron 只能设成采集时涂黑，本机截图、其他远程软件里看到的是一块黑（像没弹窗）
                { timeoutSec, who, perms, request, loc: localizeLocation(caller.loc), ip: caller.ip || '', style: settings.appearance.style, appearance: { ...settings.appearance }, systemDark: systemDark() },
                (message) => {
                    if (message.type === 'result') {
                        const data = message.data && typeof message.data === 'object' ? message.data : { mode: message.data };
                        finish(['full', 'view', 'deny'].includes(data.mode) ? data.mode : 'deny', data.trust === true, data.perms);
                    }
                    else if (message.type === 'closed') finish('deny');
                }
            );
        } catch {
            // 无法弹出确认窗口时拒绝（安全优先）
            finish('deny');
        }
    });
}

const CHAT_MAX = 2000;

/** 远程文件管理器：仅完全控制模式；结果按大小分批，避免超过单条消息上限 */
function safeLaunchApps() {
    try {
        return svc?.ops?.launchApps ? svc.ops.launchApps() : [];
    } catch {
        return [];
    }
}

function handleBrowse(entry, message) {
    entry.lastActiveAt = Date.now();
    const req = typeof message.req === 'string' ? message.req.slice(0, 32) : '';
    const reply = (data) => entry.session.sendControl({ type: 'fs-result', req, ...data });
    if (entry.session.mode !== 'full' || !svc?.browse) return reply({ ok: false, error: '仅完全控制模式可以浏览文件' });
    if (controlled.paused) return reply({ ok: false, error: '对方暂停了你的操作' });
    if (!entryPerms(entry).browse) return reply({ ok: false, error: '对方没有允许浏览文件' });
    if (message.type === 'fs-get' && !entryPerms(entry).files) return reply({ ok: false, error: '对方没有允许传输文件' });
    try {
        if (message.type === 'fs-roots') return reply({ ok: true, roots: svc.browse.roots() });
        if (message.type === 'fs-mkdir') {
            if (!entryPerms(entry).files) return reply({ ok: false, error: '对方没有允许修改文件' });
            return reply({ ok: true, created: svc.browse.mkdir(message.path, message.name) });
        }
        // 重命名、删除会改动对方的文件：需要“传输文件”权限；删除一律进回收站，可恢复
        if ((message.type === 'fs-rename' || message.type === 'fs-trash') && !entryPerms(entry).files) return reply({ ok: false, error: '对方没有允许修改文件' });
        if (message.type === 'fs-rename') return reply({ ok: true, renamed: svc.browse.rename(message.path, message.name, message.next) });
        if (message.type === 'fs-trash') {
            const names = Array.isArray(message.names) ? message.names.filter((n) => typeof n === 'string').slice(0, 200) : [];
            if (!names.length || !svc.browse.trash) return reply({ ok: false, error: '没有要删除的文件' });
            act(entry, 'trash', names.length);
            (async () => {
                let done = 0;
                let error = '';
                for (const name of names) {
                    try {
                        await svc.browse.trash(message.path, name);
                        done += 1;
                    } catch (e) {
                        error = e?.message || '删除失败';
                    }
                }
                if (sessions.has(entry.sid)) reply({ ok: done > 0, trashed: done, failed: names.length - done, error });
            })();
            return;
        }
        if (message.type === 'fs-walk') {
            // 下载整个文件夹（文件管理）与文件夹同步共用遍历：前者按文件管理权益，后者需 SVIP
            const need = message.purpose === 'download' ? 'fileManager' : 'folderSync';
            if (!tierHas(effectiveTier(entry), need)) return reply({ ok: false, error: need === 'folderSync' ? '文件夹同步需要 SVIP' : '远程文件管理需要 VIP' });
            const offset = Number.isInteger(message.offset) ? message.offset : 0;
            let result = svc.browse.walk(message.path, offset);
            while (result.entries.length) {
                try {
                    return reply({ ok: true, ...result });
                } catch {
                    const half = Math.max(1, Math.floor(result.entries.length / 2));
                    if (half === result.entries.length) break;
                    result = { ...result, entries: result.entries.slice(0, half), more: true };
                }
            }
            return reply({ ok: true, ...result });
        }
        if (message.type === 'fs-get') {
            const tag = typeof message.tag === 'string' && /^[\w-]{1,32}$/.test(message.tag) ? message.tag : '';
            const rel = typeof message.rel === 'string' ? message.rel.slice(0, 1000) : ''; // 与接收端相对路径上限一致
            if (typeof message.path !== 'string' || !svc.browse.canRead?.(message.path)) return reply({ ok: false, error: '出于安全考虑，这个位置不能远程访问（密钥、浏览器配置、uTools 数据等）' });
            const count = sendFilesToSession(entry, [{ path: message.path, rel, tag }]);
            if (count) act(entry, 'filesOut', count);
            return reply({ ok: count > 0, error: count ? '' : entry.files?.active() >= 200 ? '同时排队的文件太多（最多 200 个），请等前面的传完再下载' : '无法读取该文件' });
        }
        if (message.type === 'fs-list') {
            const result = svc.browse.list(message.path, Number.isInteger(message.offset) ? message.offset : 0);
            let entries = result.entries;
            // 文件名很长时一页可能超过消息上限：逐步减半（空文件夹直接回复：以前空文件夹会被误报“文件夹内容过多”）
            for (;;) {
                const data = { ok: true, ...result, entries, more: result.offset + entries.length < result.total };
                try {
                    return reply(data);
                } catch {
                    if (!entries.length) return reply({ ok: false, error: '文件夹内容过多' });
                    entries = entries.slice(0, Math.floor(entries.length / 2));
                }
            }
        }
    } catch (error) {
        const text = /EACCES|EPERM/.test(error.code || error.message) ? '没有权限访问' : /ENOENT/.test(error.code || error.message) ? '路径不存在' : /EEXIST/.test(error.code || error.message) ? '已存在同名文件夹' : error.message || '操作失败';
        reply({ ok: false, error: text });
    }
}

function sendSysinfo(entry) {
    let info = {};
    try {
        info = svc?.system?.info() || {};
    } catch {
        info = {};
    }
    const displays = ut.getAllDisplays ? ut.getAllDisplays().map((d) => ({ width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor), scale: d.scaleFactor })) : [];
    let version = '';
    try {
        version = ut.getAppVersion ? ut.getAppVersion() : '';
    } catch {
        version = '';
    }
    entry.session.sendControl({ type: 'sysinfo', info: { ...info, displays, utools: version, uremote: svc?.version || '' } });
}

function onRemoteChat(entry, text) {
    if (typeof text !== 'string' || !text.trim() || entry.broadcast) return; // 演示观众只看，不进聊天
    const now = Date.now();
    entry.chatTimes = (entry.chatTimes || []).filter((t) => now - t < 2000);
    if (entry.chatTimes.length >= 5) return; // 刷屏：2 秒内最多 5 条（每条都要发给提示条窗口）
    entry.chatTimes.push(now);
    // 同时有多人远程时标明是谁说的
    const many = [...sessions.values()].filter((e) => e.mode && !e.broadcast).length > 1;
    const name = many ? String(entry.caller?.name || (entry.caller?.from ? entry.caller.from.slice(-4) : '对方')).slice(0, 16) : '';
    controlled.chat = [...controlled.chat, { from: 'peer', text: text.slice(0, CHAT_MAX), at: Date.now(), ...(name ? { name } : {}) }].slice(-200);
    if (barId) svc.windows.send(barId, { type: 'chat', messages: controlled.chat });
}

/** 本机发给所有远程的人（演示观众除外） */
export function sendChat(text) {
    const value = String(text || '').trim().slice(0, CHAT_MAX);
    if (!value) return false;
    let sent = false;
    for (const entry of sessions.values()) {
        if (!entry.session.mode || entry.broadcast) continue;
        entry.session.sendControl({ type: 'chat', text: value });
        sent = true;
    }
    if (sent) {
        controlled.chat = [...controlled.chat, { from: 'me', text: value, at: Date.now() }].slice(-200);
        if (barId) svc.windows.send(barId, { type: 'chat', messages: controlled.chat });
    }
    return sent;
}

function updateBar() {
    const active = controlled.sessions.length;
    if (!active) {
        controlled.chat = [];
        if (barId) svc.windows.close(barId);
        barId = null;
        barRect = null;
        barYield = false;
        clearTimeout(barYieldTimer);
        return;
    }
    const info = { count: active, viewOnly: controlled.sessions.every((s) => s.mode === 'view'), broadcast: controlled.sessions.every((s) => s.broadcast), startedAt: Math.min(...controlled.sessions.map((s) => s.startedAt)), blockable: blockTargets().length > 0 };
    if (barId && svc.windows.isOpen(barId)) {
        svc.windows.send(barId, { type: 'update', ...info, paused: controlled.paused, privacy: controlled.privacy, power: controlled.powerPending, voice: controlled.voice, camera: controlled.camera, switchAsk: controlled.switchAsk, pairAsk: controlled.pairAsk });
        return;
    }
    const display = ut.getPrimaryDisplay ? ut.getPrimaryDisplay() : null;
    const width = BAR_WIDTH + (info.blockable ? 84 : 0); // 与提示条内容宽度一致（含“断开并拉黑”）
    // 提示条位置：顶部居中 / 右上角 / 右下角（挡住内容时可在设置里换位置）
    const wa = display?.workArea;
    const pos = settings.barPlace;
    const x = wa ? (pos === 'top' ? Math.round(wa.x + (wa.width - width) / 2) : wa.x + wa.width - width - (pos === 'right' ? 0 : 12)) : undefined; // 右侧中间：贴边
    const y = wa ? (pos === 'bottom-right' ? wa.y + wa.height - 44 - 12 : pos === 'right' ? Math.max(wa.y + 8, Math.min(Math.round(wa.y + wa.height * 0.38), wa.y + wa.height - 352)) : wa.y + 8) : undefined;
    barId = svc.windows.open(
        'bar',
        { width, height: 44, x, y, frame: false, transparent: true, resizable: false, minWidth: 1, minHeight: 1, alwaysOnTop: true, skipTaskbar: true, focusable: true, topLevel: 'top' }, // minWidth/minHeight：否则 uTools 默认最小尺寸会让它缩不小
        { ...info, place: settings.barPlace, paused: controlled.paused, privacy: controlled.privacy, power: controlled.powerPending, voice: controlled.voice, camera: controlled.camera, switchAsk: controlled.switchAsk, pairAsk: controlled.pairAsk, messages: controlled.chat, style: settings.appearance.style, appearance: { ...settings.appearance }, systemDark: systemDark() },
        (message) => {
            if (message.type === 'disconnect') endAll('local');
            else if (message.type === 'disconnect-block') endAndBlock();
            else if (message.type === 'pause') setPaused(message.data === true);
            else if (message.type === 'power-cancel') {
                try {
                    svc.power('cancel');
                } catch {
                    /* 忽略 */
                }
                const pending = controlled.powerPending;
                controlled.powerPending = null;
                skipRotateOnce = false;
                updateBar();
                for (const entry of sessions.values()) entry.session.sendControl({ type: 'power', action: pending?.action || '', ok: false, message: '对方取消了重启 / 关机' });
            } else if (message.type === 'privacy-off') {
                setPrivacy(false);
                for (const entry of sessions.values()) entry.session.sendControl({ type: 'privacy', on: false, message: '对方关闭了隐私屏' });
            }
            else if (message.type === 'chat-send') sendChat(message.data);
            else if (message.type === 'voice-mic') setVoiceMic(message.data === true && !recentRemoteInput());
            else if (message.type === 'voice-hangup') stopVoice(true);
            else if (message.type === 'camera-answer') answerCamera(message.data === true && !recentRemoteInput());
            else if (message.type === 'camera-stop') stopCameraLocal();
            else if (message.type === 'switch-answer') answerSwitch(message.data === true && !recentRemoteInput());
            else if (message.type === 'pair-answer') answerPair(message.data === true && !recentRemoteInput());
            else if (message.type === 'resize' && message.data) {
                svc.windows.resize(barId, Math.min(1200, Math.max(BAR_COMPACT_WIDTH, Number(message.data.width) || BAR_WIDTH)), message.data.height, settings.barPlace);
                barRect = null; // 大小变了：下次重新取位置
            }
        }
    );
}

// ---------- 文件 ----------
const transferHistory = []; // 已结束会话的传输记录（保留到用户清除，便于事后打开收到的文件）
function syncTransfers() {
    controlled.transfers = [...transferHistory, ...[...sessions.values()].flatMap((entry) => entry.transfers || [])];
}

export function clearTransfers() {
    transferHistory.length = 0;
    for (const entry of sessions.values()) entry.files?.clearFinished();
    syncTransfers();
}

function createSessionFiles(entry) {
    entry.transfers = [];
    return createFileHub({
        highWater: () => ({ relay: 512 * 1024, lan: 4 * 1024 * 1024 }[entry.routes?.[entry.routes.length - 1]] ?? 2 * 1024 * 1024), // 发送缓冲：够跑满带宽即可，过大会让键鼠、控制消息排队变慢
        sendControl: (message) => entry.session.sendControl(message),
        channel: () => entry.session.fileChannel(),
        // 控制端发来的文件：仅完全控制模式接收，写入接收目录；剪贴板图片直接写入剪贴板
        openSink: ({ name, size, purpose, dir, rel, key, tag, mtime, conflict, canDelta }) => {
            if (entry.session.mode !== 'full') return null;
            if (controlled.paused) throw new Error('对方暂停了你的操作，暂时不能发送文件');
            if (purpose === 'clipboard') return entryPerms(entry).clipboard ? clipboardImageSink(size) : null;
            if (purpose === 'clipboard-files') return entryPerms(entry).clipboard ? clipboardFilesSink(entry, { name, size, rel }) : null;
            if (purpose === 'print') return printSink(entry, { name, size });
            if (!entryPerms(entry).files) throw new Error('对方没有允许传输文件');
            act(entry, 'filesIn');
            if (!svc?.files) return null;
            // 文件管理器上传到指定文件夹（必须是已存在的文件夹）；否则放进接收目录
            if (dir && !entryPerms(entry).browse) throw new Error('对方没有允许浏览文件，只能发到接收目录');
            const target = dir && svc.browse?.isDir(dir) ? dir : receiveDir();
            if (dir && target !== dir) throw new Error('目标文件夹不存在');
            // 文件夹同步（标签 sync-…）：替换同名文件，需对方有同步权益
            // 只在对方允许浏览、明确指定了文件夹时才替换；发到接收目录的一律按本机的“同名文件”设置（跳过 / 改名不覆盖）
            const replace = Boolean(dir) && typeof tag === 'string' && tag.startsWith('sync-') && tierHas(effectiveTier(entry), 'folderSync');
            // 对方在文件管理里逐个选好的同名处理：改名、跳过都采纳；“覆盖”不可恢复，只在本机设置为“每次询问”或“覆盖”时采纳
            const policy = dir && (conflict === 'rename' || conflict === 'skip' || (conflict === 'overwrite' && ['ask', 'overwrite'].includes(settings.fileConflict))) ? conflict : settings.fileConflict;
            const { token, offset, delta } = svc.files.openSink(target, name, size, rel, key, replace, mtime || 0, policy, Boolean(dir) && canDelta === true); // 增量：只在对方能浏览、指定了文件夹（覆盖已有文件）时
            return {
                write: (data) => svc.files.write(token, data),
                ...(delta ? { delta, writeAt: (offset, data) => svc.files.writeAt(token, offset, data) } : {}),
                finish: (verify) => ({ path: svc.files.finish(token, verify) }),
                abort: (keepPartial) => svc.files.abort(token, keepPartial),
                offset
            };
        },
        onUpdate: (list) => {
            entry.transfers = list.map((t) => ({ ...t, sid: entry.sid }));
            syncTransfers();
            // 收到的普通文件（不含剪贴板、打印）：保存好后提示本机用户
            entry.notified = entry.notified || new Set();
            const fresh = list.filter((t) => t.dir === 'in' && t.state === 'done' && !t.purpose && !t.print && !entry.notified.has(t.id));
            if (fresh.length) {
                for (const t of fresh) entry.notified.add(t.id);
                entry.receivedCount = (entry.receivedCount || 0) + fresh.length;
                clearTimeout(entry.receivedTimer);
                entry.receivedTimer = setTimeout(() => {
                    const n = entry.receivedCount;
                    entry.receivedCount = 0;
                    notify(`${entry.caller?.name || '对方'}发来 ${n} 个文件，已保存到接收文件夹`);
                }, 5000);
            }
        }
    });
}

/** 本机把整个文件夹发给控制端（保持目录结构） */
export function sendFolderToController(dir) {
    const items = svc.files.walk(dir);
    let count = 0;
    let least = Infinity; // 发得最少的那个会话（排队上限 200 个，超出部分没发）
    for (const entry of sessions.values()) {
        const n = sendFilesToSession(entry, items);
        count += n;
        least = Math.min(least, n);
    }
    return { files: items.length, sent: count, capped: Number.isFinite(least) && least < items.length ? least : 0 };
}

/** 本机把文件发给控制端（所有正在进行的会话） */
export function sendFilesToController(paths) {
    let count = 0;
    for (const entry of sessions.values()) count += sendFilesToSession(entry, paths);
    return count;
}

function sendFilesToSession(entry, paths) {
    if (!svc?.files) return 0;
    let count = 0;
    if (!entry.session.mode || !entry.files) return 0;
    for (const item of paths || []) {
        if (entry.files.active() >= 200) break; // 排队上限：防止一次请求成千上万个文件占满文件句柄
        const file = typeof item === 'string' ? item : item.path;
        const rel = typeof item === 'string' ? '' : item.rel || '';
        const tag = typeof item === 'string' ? '' : item.tag || '';
        const purpose = typeof item === 'string' ? undefined : item.purpose;
        let reader;
        try {
            reader = svc.files.openReader(file);
        } catch (error) {
            controlled.lastError = error.message;
            continue;
        }
        let closed = false;
        const close = () => {
            if (!closed) svc.files.closeReader(reader.token);
            closed = true;
        };
        entry.files.send({
            name: reader.name,
            size: reader.size,
            rel,
            tag: tag || undefined,
            mtime: tag?.startsWith('sync-') ? reader.mtime : undefined,
            purpose,
            key: resumeKey(reader.name, reader.size, reader.mtime),
            read: async (offset, length) => svc.files.read(reader.token, offset, length),
            close // 传输结束（完成、拒绝、取消、失败）时立即释放文件句柄
        });
        entry.readers.push(close);
        count += 1;
    }
    return count;
}

export function cancelTransfer(sid, id) {
    sessions.get(sid)?.files?.cancel(id);
}
/** 被控端暂停 / 继续一个传输（收发两个方向都行） */
export function holdTransfer(sid, id, on) {
    sessions.get(sid)?.files?.hold(id, on);
}

// ---------- 剪贴板（双向文字同步） ----------
let clipboardTimer = null;
let lastClipboard = '';

function clipboardImageSink(size) {
    if (!clipboardCanReceive() || !svc?.clipboard?.writeImage || size > CLIPBOARD_IMAGE_MAX) return null;
    const parts = [];
    let length = 0;
    return {
        write(data) {
            parts.push(data.slice());
            length += data.length;
        },
        finish() {
            const bytes = new Uint8Array(length);
            let offset = 0;
            for (const part of parts) {
                bytes.set(part, offset);
                offset += part.length;
            }
            if (!svc.clipboard.writeImage(bytes)) throw new Error('图片格式无效');
            markClipboardSeen(); // 自己写入的内容不再回传
            return { clipboard: true };
        },
        abort() {
            parts.length = 0;
        }
    };
}

let lastSeq = -1;
function clipboardSeq() {
    try {
        return svc?.native?.supported ? svc.native.clipboardSeq() : -1;
    } catch {
        return -1;
    }
}
function markClipboardSeen() {
    lastSeq = clipboardSeq();
    lastClipboard = svc.clipboard.read() || lastClipboard;
}

/** 本机复制了文件：发给有“剪贴板文件”权益、且授予了剪贴板与文件权限的控制端；返回是否有文件 */
function pushClipboardFiles() {
    let paths = [];
    try {
        paths = svc.native.clipboardFiles?.() || [];
    } catch {
        paths = [];
    }
    const files = paths.filter((p) => !String(p).startsWith(svc.files.clipTempDir())); // 自己刚写入的不回传
    if (!files.length) return paths.length > 0;
    const batch = `clip-${Date.now().toString(36)}`;
    // 自动同步的总大小上限（直连 50MB、中继 20MB）：复制大文件不自动整份传过去，对方需要时用“传文件”
    let total = 0;
    for (const p of files.slice(0, 100)) {
        try {
            const r = svc.files.openReader(p);
            total += r.size || 0;
            svc.files.closeReader(r.token);
        } catch {
            /* 文件夹或无法读取：跳过 */
        }
    }
    for (const entry of clipboardSessions()) {
        if (!tierHas(effectiveTier(entry), 'fileClipboard') || !entryPerms(entry).files) continue;
        const relay = entry.routes?.[entry.routes.length - 1] === 'relay';
        const limit = (relay ? 20 : 50) * 1024 * 1024;
        if (total > limit) {
            entry.session.sendControl({ type: 'error', code: 'clip-big', message: `对方复制的文件共 ${Math.round(total / 1048576)} MB，超过 ${limit / 1048576} MB 不自动同步，需要时可在“传文件”里浏览对方的文件下载` });
            continue;
        }
        sendFilesToSession(entry, files.slice(0, 100).map((p) => ({ path: p, rel: batch, purpose: 'clipboard-files' })));
    }
    return true;
}

/** 收到对方复制的文件：存到临时目录，收齐一个就更新一次系统剪贴板（最终包含整批文件） */
const clipBatches = new Map(); // 批次 → 已收到的文件路径
/** 远程打印：收到后交给本机默认打印机（需要对方有“传输文件”权限；文件放临时目录，不留在接收目录） */
function printSink(entry, { name, size }) {
    if (!entryPerms(entry).files) throw new Error('对方没有允许传输文件，不能远程打印');
    if (!svc?.ops?.print) throw new Error('对方的 uRemote 不支持远程打印');
    const { token } = svc.files.openSink(svc.files.clipTempDir(), name, size, `print-${Date.now().toString(36)}`, '');
    return {
        write: (data) => svc.files.write(token, data),
        async finish() {
            const saved = svc.files.finish(token);
            try {
                await svc.ops.print(saved);
            } finally {
                setTimeout(() => svc.ops.removeTemp?.(saved), 10 * 60 * 1000); // 打印程序读完后删掉（立即删会让还在读文件的打印程序出错）
            }
            notify(`${entry.caller?.name || '对方'}发来的「${name}」已交给默认打印机`);
            return { printed: true };
        },
        abort: () => svc.files.abort(token)
    };
}

function clipboardFilesSink(entry, { name, size, rel }) {
    if (!tierHas(effectiveTier(entry), 'fileClipboard') || !entryPerms(entry).files || !clipboardCanReceive()) return null;
    const batch = /^clip-[a-z0-9]+$/.test(rel || '') ? rel : 'clip-x';
    const { token } = svc.files.openSink(svc.files.clipTempDir(), name, size, batch, '');
    return {
        write: (data) => svc.files.write(token, data),
        finish() {
            const saved = svc.files.finish(token);
            const list = [...(clipBatches.get(batch) || []), saved];
            clipBatches.set(batch, list);
            if (clipBatches.size > 10) clipBatches.delete(clipBatches.keys().next().value);
            svc.native.setClipboardFiles(list);
            markClipboardSeen();
            return { clipboard: true };
        },
        abort: () => svc.files.abort(token)
    };
}

/** 把本机剪贴板里的图片发给所有完全控制的控制端 */
function pushClipboardImage() {
    const png = svc.clipboard.readImage?.();
    if (!png) return;
    for (const entry of clipboardSessions()) {
        entry.files?.send({ name: 'clipboard.png', size: png.length, purpose: 'clipboard', read: async (offset, length) => png.subarray(offset, offset + length) });
    }
}

function clipboardSessions() {
    if (controlled.paused) return []; // 暂停时本机复制的内容也不发给对方
    return [...sessions.values()].filter((entry) => entry.session.mode === 'full' && entryPerms(entry).clipboard);
}

function startClipboardWatch() {
    if (clipboardTimer || !clipboardCanSend() || !svc?.clipboard) return;
    lastClipboard = svc.clipboard.read() || ''; // 远程开始前已有的内容不主动发送
    lastSeq = clipboardSeq();
    clipboardTimer = setInterval(() => {
        if (!clipboardCanSend() || !clipboardSessions().length) return stopClipboardWatch();
        // Windows：序列号没变就不读剪贴板（读图片很耗资源）；其他系统只同步文字
        const seq = clipboardSeq();
        if (seq !== -1) {
            if (seq === lastSeq) return;
            lastSeq = seq;
            if (pushClipboardFiles()) return;
            if (svc.clipboard.hasImageOnly?.()) return pushClipboardImage();
        }
        const text = svc.clipboard.read() || '';
        if (!text || text === lastClipboard || text.length > CLIPBOARD_MAX) return;
        lastClipboard = text;
        const html = clipboardHtmlFits(text, svc.clipboard.readHtml?.() || ''); // 带格式的内容一并发（对方旧版本会忽略）；太大就只发文字
        for (const entry of clipboardSessions()) {
            try {
                entry.session.sendControl({ type: 'clipboard', text, ...(html ? { html } : {}) });
            } catch {
                /* 超长或通道关闭 */
            }
        }
    }, lastSeq === -1 ? 1200 : CLIPBOARD_POLL_MS); // 没有剪贴板序号的系统（Linux）每次都要读内容：放慢到 1.2 秒
}

function stopClipboardWatch() {
    clearInterval(clipboardTimer);
    clipboardTimer = null;
}

function onRemoteClipboard(entry, text, html = '') {
    if (entry.session.mode !== 'full' || controlled.paused || !entryPerms(entry).clipboard || !clipboardCanReceive() || !svc?.clipboard) return;
    if (typeof text !== 'string' || !text || text.length > CLIPBOARD_MAX) return;
    lastClipboard = text; // 防止轮询把它再发回去
    try {
        svc.clipboard.write(text, typeof html === 'string' && html.length <= 48000 ? html : '');
        lastSeq = clipboardSeq();
    } catch (error) {
        controlled.lastError = error.message;
    }
}

// ---------- 一对多演示（SVIP）：观众用演示密码只读观看本机屏幕 ----------
export async function startBroadcast() {
    if (!tierHas(entitlement.value.tier, 'broadcast')) return null;
    const password = await newBroadcastPassword();
    controlled.broadcast = { password, startedAt: Date.now() };
    reportBroadcast();
    updateBar();
    return password;
}
/** 告诉信令服务是否在演示（演示期间服务端不限制同一 IP 的连接数） */
function reportBroadcast() {
    link?.send({ type: 'broadcast', on: Boolean(controlled.broadcast) });
}
export function stopBroadcast() {
    dropBroadcastPassword();
    controlled.broadcast = null;
    reportBroadcast();
    for (const entry of [...sessions.values()]) if (entry.broadcast) entry.session.end('broadcast-end');
    updateBar();
}
/** 吊销 / 到期的共享：断开用它连进来的会话 */
export function endShareSessions(shareId) {
    for (const entry of [...sessions.values()]) if (entry.shareId && (!shareId || entry.shareId === shareId) && !shareById(`share:${entry.shareId}`)) entry.session.end('revoked');
}
export const broadcastViewers = () => [...sessions.values()].filter((e) => e.broadcast && e.mode).length;

// ---------- 局域网直连 ----------
const lanConns = new Map(); // sid → 局域网连接
/** 发往某个控制端的信令：局域网直连的走局域网，其余走信令服务 */
function signalTo(message) {
    const conn = lanConns.get(message.sid);
    if (!conn) return String(message.sid || '').startsWith('lan') ? undefined : link?.send(message);
    const { sid, ...rest } = message;
    conn.send(JSON.stringify(rest));
    if (rest.type === 'reject') setTimeout(() => conn.close(), 200);
}
function onLanConnection(conn) {
    let sid = null;
    let checking = false;
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    conn.send(JSON.stringify({ type: 'challenge', nonce }));
    const helloTimer = setTimeout(() => !sid && conn.close(), 5000);
    let offerTimer = null;
    conn.onLine(async (line) => {
        if (checking) return; // 身份核对与来电检查完成前，丢弃后续数据（防止抢跑绕过信任名单 / 黑名单）
        if (!sid) {
            checking = true;
            let hello = null;
            try {
                hello = line.length < 4096 ? JSON.parse(line) : null;
            } catch {
                hello = null;
            }
            if (!hello || hello.type !== 'hello' || (hello.target && hello.target !== device.code)) return conn.close();
            clearTimeout(helloTimer);
            sid = `lan${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
            lanConns.set(sid, conn);
            const caller = await verifyLanHello(hello, device.code, nonce);
            onSignal({ type: 'incoming', sid, from: caller.from, name: caller.name, fp: caller.fp, ip: conn.ip, loc: '局域网' });
            checking = false;
            if (!lanConns.has(sid) || !callerBySid.has(sid)) return; // 已被拒绝
            iceBySid.set(sid, []); // 局域网内只用本机地址
            conn.send(JSON.stringify({ type: 'ice-servers', iceServers: [] }));
            offerTimer = setTimeout(() => !sessions.has(sid) && conn.close(), 30000); // 30 秒内不发起连接（只发心跳）：断开，不长期占名额
            return;
        }
        const message = parseMessage(line, SIGNAL_TYPES);
        if (message && ['offer', 'ice', 'bye'].includes(message.type)) onSignal({ ...message, sid });
    });
    conn.onClose(() => {
        clearTimeout(helloTimer);
        clearTimeout(offerTimer);
        if (sid) lanConns.delete(sid); // 信令断开不影响已建立的远程
        if (sid && !sessions.has(sid)) {
            iceBySid.delete(sid); // 还没建立远程就断了：待连接记录一并清掉
            callerBySid.delete(sid);
        }
    });
}
let lanDirectOn = false;
async function syncLanDirect() {
    const want = settings.lanDirect && Boolean(svc?.lanSignal);
    if (want === lanDirectOn) return;
    lanDirectOn = want;
    if (want) {
        const result = await svc.lanSignal.start(onLanConnection);
        if (!settings.lanDirect) {
            svc.lanSignal.stop();
            lanDirectOn = false;
            return;
        }
        controlled.lanDirectError = result.ok ? '' : result.error;
        controlled.lanDirectPort = result.ok ? result.port : 0;
        if (!result.ok) lanDirectOn = false;
    } else {
        svc.lanSignal.stop();
        controlled.lanDirectError = '';
        controlled.lanDirectPort = 0;
    }
}

// ---------- 会话 ----------
function onSignal(message) {
    if (message.type === 'ice-servers') {
        iceBySid.set(message.sid, message.iceServers);
    } else if (message.type === 'incoming') {
        const caller = { from: message.from || '', name: typeof message.name === 'string' ? message.name : '', fp: typeof message.fp === 'string' ? message.fp : '', ip: typeof message.ip === 'string' ? message.ip : '', loc: typeof message.loc === 'string' ? message.loc : '' };
        callerBySid.set(message.sid, caller);
        if (callerBySid.size > 50) callerBySid.delete(callerBySid.keys().next().value);
        // 局域网直连不受 IP 白名单限制（与设置页说明一致），但只认私网来源：端口被映射到公网时仍按白名单检查
        const lanCall = String(message.sid || '').startsWith('lan') && isPrivateIp(caller.ip) && !/^(127\.|::1$)/.test(caller.ip); // 回环来源多为端口转发进来的外部连接，不按局域网豁免
        // 本机刚请这台电脑“交换控制方向”：本机主动发起，不受信任名单与 IP 白名单限制（黑名单照常）
        const switching = hasSwitchToken(caller.from);
        // 关闭了“允许他人远程协助”：只有我的设备（与本机发起的交换）能连
        const othersOff = !settings.allowOthers && !switching && !(caller.from && isMyDevice(caller.from));
        caller.invitesOnly = othersOff && hasInvites(); // 有本机主动发出的邀请：放行，但认证时只认邀请凭据
        const othersBlocked = othersOff && !caller.invitesOnly;
        const allowedByWhitelist = !othersBlocked && (switching || (!settings.trustedOnly || (caller.from && (isTrusted(caller.from, caller.fp) || isMyDevice(caller.from)))) && (lanCall || ipAllowed(caller.ip, settings.ipAllow)));
        if (!allowedByWhitelist) {
            signalTo({ type: 'reject', sid: message.sid, reason: 'denied' });
            addLog({ ...caller, reason: othersBlocked ? 'others-off' : lanCall || ipAllowed(caller.ip, settings.ipAllow) ? 'not-trusted' : 'ip-not-allowed' });
            iceBySid.delete(message.sid);
            callerBySid.delete(message.sid);
        } else if (blockedCaller(caller)) {
            signalTo({ type: 'reject', sid: message.sid, reason: 'denied' });
            addLog({ ...caller, reason: 'blocked' });
            iceBySid.delete(message.sid);
            callerBySid.delete(message.sid);
        } else if (sessions.size >= maxIncoming() + (ownCaller(caller) ? 2 : 0) || preAuthBusy(caller)) { // 我的设备、信任设备另留 2 个名额：陌生人占满也挤不掉本机主人
            signalTo({ type: 'reject', sid: message.sid, reason: 'busy' });
            iceBySid.delete(message.sid);
            callerBySid.delete(message.sid);
        }
        if (iceBySid.size > 50) iceBySid.delete(iceBySid.keys().next().value);
    } else if (message.type === 'offer' && sessions.has(message.sid)) {
        // 同一会话的第二个 offer：控制端在恢复线路
        sessions.get(message.sid).session.handleRestart(message.sdp).catch(() => {});
    } else if (message.type === 'offer') {
        startSession(message).catch((error) => {
            controlled.lastError = error.message;
            signalTo({ type: 'reject', sid: message.sid, reason: 'error' });
            finishSession(message.sid, 'error').catch(() => {}); // 释放名额（否则一直占到连接超时）
        });
    } else if (message.type === 'ice') {
        sessions.get(message.sid)?.session.addIce(message.candidate);
    } else if (message.type === 'bye') {
        // 只在协商阶段生效：远程建立后控制端的信令连接断开（网络切换、运营商掐断空闲连接）不影响远程，
        // 真正结束由对方经数据通道发来的“bye”或连接断开决定
        const entry = sessions.get(message.sid);
        if (entry && (!entry.session.mode || message.final === true)) entry.session.end('peer'); // final：控制端主动结束（数据通道的 bye 可能来不及送出）
        if (!entry) {
            iceBySid.delete(message.sid); // 还没建立会话就结束了：待连接记录清掉
            callerBySid.delete(message.sid);
        }
    } else if (message.type === 'help-request') {
        onHelpSignal(message);
    } else if (message.type === 'wake-request') {
        onWakeSignal(message);
    } else if (message.type === 'group-list' || message.type === 'group-joined') {
        onGroupSignal(message);
    } else if (message.type === 'group-presence') {
        onGroupPresence(message);
    } else if (message.type === 'push-token' || message.type === 'push-clear') {
        controlled.push = {
            count: Number.isInteger(message.count) ? message.count : controlled.push.count,
            token: message.bound || message.type === 'push-clear' ? '' : typeof message.token === 'string' ? message.token : controlled.push.token,
            until: typeof message.token === 'string' ? Date.now() + (Number(message.ttl) || 600000) : message.bound ? 0 : controlled.push.until
        };
        if (message.bound) notify('手机已绑定，有人连接本机时会收到提醒');
    } else if (message.type === 'relay-status' || message.type === 'relay-quota') {
        controlled.relay = { used: Number(message.used) || 0, usedAll: Number(message.usedAll ?? message.used) || 0, quota: Number(message.quota) || 0, whitelisted: Boolean(message.whitelisted), exceeded: Boolean(message.exceeded), at: Date.now() };
        if (message.type === 'relay-quota' && message.exceeded) notify(message.message || '本月中继额度已用完');
        saveRelayIfLow();
    }
}

/** 本月中继额度用了八成以上：走中继的远程自动切到省流画质，并告诉控制端（白名单设备不受影响） */
function saveRelayIfLow(only = null, route = null) {
    const r = controlled.relay;
    if (!r || r.whitelisted || !r.quota || r.used < r.quota * 0.8) return;
    for (const entry of only ? [only] : sessions.values()) {
        const current = only && route ? route : entry.session.route; // 线路变化回调时，会话里的线路还没更新
        if (current !== 'relay' || entry.relaySaver || !entry.session.mode) continue;
        entry.relaySaver = true;
        entry.presetBeforeSaver = entry.session.preset || 'balanced';
        entry.session.setPreset?.('saver')?.catch?.(() => {});
        entry.session.sendControl({ type: 'error', code: 'relay-low', message: `对方电脑本月中继额度已用 ${Math.min(100, Math.round((r.used / r.quota) * 100))}%，已自动切换省流画质；能直连时会自动恢复` });
    }
}

/** 黑名单：按设备码；也按拉黑时记下的 IP（我的设备、信任设备不受 IP 影响，免得同一出口的自己人被误拦） */
function blockedCaller(caller) {
    const own = caller.from && (isMyDevice(caller.from) || isTrusted(caller.from, caller.fp));
    return isBlocked(caller.from || '', own ? '' : caller.ip || '');
}

/** 还没通过验证的连接限额：同一设备、同一 IP 各最多 2 个，总共最多 4 个（防止陌生人换设备码用空连接占满名额） */
function ownCaller(c) {
    return Boolean(c?.from && (isMyDevice(c.from) || isTrusted(c.from, c.fp)));
}
function preAuthBusy(caller) {
    const own = ownCaller;
    if (own(caller)) return false; // 我的设备、信任设备不受陌生人占用的名额影响（别人刷满也挤不掉本机主人）
    const pending = [...sessions.values()].filter((e) => !e.session.mode && !own(e.caller));
    const same = (field) => caller[field] && pending.filter((e) => e.caller[field] === caller[field]).length >= 2;
    return pending.length >= 4 || same('from') || same('ip');
}

async function startSession(message) {
    const { sid } = message;
    if (sessions.has(sid)) return;
    if (sessions.size >= maxIncoming() + (ownCaller(callerBySid.get(sid)) ? 2 : 0)) return signalTo({ type: 'reject', sid, reason: 'busy' }); // 满了要明确告诉对方（否则对方一直等）
    if (!callerBySid.has(sid)) return signalTo({ type: 'reject', sid, reason: 'error' }); // 未经来电检查（信任名单、黑名单、忙线）
    const caller = callerBySid.get(sid);
    if (blockedCaller(caller)) return signalTo({ type: 'reject', sid, reason: 'denied' });
    // 来电检查时还没登记会话：并发涌入的呼叫都会通过，这里（同步登记前）再按未验证名额查一次
    if (preAuthBusy(caller)) return signalTo({ type: 'reject', sid, reason: 'busy' });
    const entry = { caller, routes: [], sid, screenId: null, rect: null, pressed: createPressedTracker(), wheel: [0, 0], elevatedWarned: false, files: null, readers: [] };
    entry.session = createControlledSession({
        sid,
        iceServers: settings.relayTcp ? relayOverTcp([...customIceServers(), ...(iceBySid.get(sid) || [])]) : [...customIceServers(), ...(iceBySid.get(sid) || [])], // 自备中继排前面优先用；内置中继保留兜底（被控端没有失败后换中继重试，自备服务器出问题时不能让所有来访都连不上）
        signalSend: (m) => signalTo({ ...m, sid }),
        deviceProof: (fps, nonce) => makeDeviceProof(getIdentity(), codeSalt(), fps, nonce), // 设备身份证明（防冒充被控端骗取密码证明）
        getVerifiers: () => sessionVerifiers({ accountKey: accountKey(), trust: device.trust, helpOpen: Date.now() < myDevices.helpOpenUntil, allowRequest: settings.allowRequest, sharing: tierHas(entitlement.value.tier, 'deviceSharing'), switchFrom: caller.from, unattendedNow: withinHours(settings.unattendedHours), invitesOnly: Boolean(caller.invitesOnly) }),
        lockout: lockoutFor(caller),
        requestConsent: (info) => consentFor(entry, info),
        // 共享密码按创建时选的权限；其他免确认连接按设置
        grantFor: (kind, id) => {
            entry.authId = id;
            if (id === 'scan') consumeScanToken(); // 扫码口令只能用一次（之后仍要本机确认）
            if (id === 'switch') {
                entry.switchClaimed = claimSwitchToken(caller.from); // 交换控制方向：本机发起的
                return 'full';
            }
            if (id === 'broadcast') {
                entry.broadcast = true;
                return 'view';
            }
            const share = shareById(id);
            if (share) {
                entry.share = share.label;
                entry.shareId = share.id;
                return share.mode;
            }
            // 只有本机固定密码、我的设备免密按默认权限给；其余“免确认”凭据查不到（共享刚吊销 / 到期等）一律拒绝
            if (kind === 'fixed' && id !== 'fixed' && id !== 'account') return 'deny';
            return settings.trustedMode;
        },
        needConsent: (kind, id) => id === 'switch' ? !entry.switchClaimed : id !== 'broadcast' && (settings.approveAll || endedByLocal(entry.caller)), // 本机刚结束过这台设备的远程：再连须本机确认 // 交换控制方向是本机点的，不再确认（口令已作废的竞态下改为弹窗） // 演示观众不逐个确认
        // 二次验证：固定密码与我的设备免密连接需要动态码（临时密码、请求控制本来就要本机点允许；共享与演示密码给的是别人，不要求）
        needTotp: (kind, id) => totp.enabled && kind === 'fixed' && (id === 'fixed' || id === 'account'),
        verifyTotp: (code) => checkTotp(code),
        readyInfo: () => ({ privacy: Boolean(controlled.privacy), secure: Boolean(onSecure) /* 新会话 / 重连会话也知道当前隐私屏与系统安全界面状态 */, perms: entryPerms(entry), authKind: entry.kind === 'fixed' && entry.authId === 'fixed' ? 'fixed' : 'other' /* 只有本机固定密码可被对方记住；共享码、演示密码、账号免密不算 */, apps: safeLaunchApps(), ...(myDevices.acct ? { acct: myDevices.acct } : {}), ...(settings.watermark ? { watermark: `${entry.caller?.name || '远程访问'}${entry.caller?.from ? ` ${entry.caller.from}` : ''}` } : {}) }),
        // 路由器端口映射：本机 UDP 候选端口开映射后，补发一个外网候选给对方（宽带有公网地址时有效）
        onLocalCandidate: (candidate, sendExtra) => mapCandidate(entry, candidate, sendExtra),
        // 记录实际线路及变化（例如先走中继、随后打通直连自动切回）
        onRouteChange: (route) => {
            if (entry.routes[entry.routes.length - 1] !== route) entry.routes.push(route);
            // 走中继：查一下本机本月用量（是否在白名单、是否快用完），快用完时自动省流
            if (route === 'relay' && (!controlled.relay || Date.now() - controlled.relay.at > 10 * 60000)) queryRelayStatus();
            else if (route === 'relay') saveRelayIfLow(entry, route);
            // 离开中继（切回直连 / 局域网）：恢复自动省流前的画质
            if (route !== 'relay' && entry.relaySaver) {
                entry.relaySaver = false;
                entry.session.setPreset?.(entry.presetBeforeSaver || 'balanced')?.catch?.(() => {});
            }
        },
        // 错误密码按来源计数（已验签的设备码优先，其次 IP），陌生人无法把所有人锁在外面
        lockKey: caller.from ? `dev:${caller.from}` : caller.ip ? `ip:${caller.ip}` : 'remote',
        platform: svc?.platform || '',
        capture: async (screenId, opts = {}) => {
            const result = await capture(screenId, entry);
            // 换屏时另起一段录像；本机确认期间预先准备的采集要等确认通过、远程真正开始后才录（拒绝的不留录像）
            if (settings.recordIncoming) opts.early ? (entry.pendingRecord = result.track || result) : recordIncoming(entry, result.track || result);
            const rect = await physicalRect(result.screenId); // 先算好再一起写入，避免屏幕编号与坐标范围短暂不一致
            // 确认前预先准备的采集：先不登记屏幕（否则未确认的会话会被当成“有人在用这块屏”，影响别人切屏、退出超级屏），远程开始时再登记
            if (opts.early) entry.pendingScreen = { screenId: result.screenId, rect };
            else {
                entry.screenId = result.screenId;
                entry.rect = rect;
            }
            return result;
        },
        listScreens,
        cursorScreen,
        focusScreen,
        captureAudio: svc?.platform === 'win32' ? captureAudio : undefined, // macOS / Linux 系统不提供桌面声音采集
        onCast: (track) => onCast(entry, track),
        onVoice: (info) => onVoice(entry, info),
        onTunnel: (channel) => onTunnel(entry, channel),
        onCameraEnd: () => {
            if (controlled.camera?.sid === entry.sid) controlled.camera = null;
            updateBar();
            entry.session.sendControl({ type: 'camera', on: false });
        },
        onInput: (events) => {
            const e = sessions.get(sid);
            if (!e) return;
            e.inputChain = (e.inputChain || Promise.resolve()).then(() => applyInput(sid, events)).catch(() => {}); // 按顺序注入
        },
        onControl: (m) => onSessionControl(entry, m),
        onFileData: (data) => {
            entry.lastActiveAt = Date.now(); // 正在传文件也算有操作，不按空闲断开
            entry.files?.onChunk(data);
        },
        qualityFor: (route) => qualityFor(route, entry),
        tier: () => entitlement.value.tier,
        allow: (feature) => tierHas(effectiveTier(entry), feature) && (feature !== 'remoteAudio' || entryPerms(entry).audio),
        onStart: ({ mode, kind }) => {
            if (entry.pendingRecord?.readyState === 'live' && settings.recordIncoming) recordIncoming(entry, entry.pendingRecord);
            entry.pendingRecord = null;
            if (entry.pendingScreen && entry.screenId == null) Object.assign(entry, { screenId: entry.pendingScreen.screenId, rect: entry.pendingScreen.rect });
            entry.pendingScreen = null;
            watchSecureDesktop();
            setTimeout(broadcastPeers, 0); // 等这个会话登记完
            // 免确认的连接（固定密码、信任设备、我的设备）才推：弹过确认窗口的已经提醒过了
            if (!entry.broadcast && !entry.consented) pushToPhone(`有人开始${mode === 'view' ? '查看' : '远程控制'}「${displayName()}」（未经确认的连接，如固定密码或信任设备）`);
            clearTimeout(rotateTimer);
            if (entry.authId === 'switch' && caller.from) controlled.switched = { code: caller.from, at: Date.now() };
            entry.mode = mode;
            entry.kind = kind;
            entry.startedAt = Date.now();
            controlled.sessions.push({ sid, mode, kind, broadcast: Boolean(entry.broadcast), startedAt: entry.startedAt, from: caller.from || '', name: caller.name || '', loc: caller.loc || '' });
            updateBar();
            entry.lastInputAt = Date.now();
            // 显示器已关闭（省电）时对方只能看到黑屏：轻推一下鼠标唤醒屏幕（移动 1 像素再移回）
            if (svc?.platform === 'win32' && svc.native?.supported) svc.native.prepare().then(() => svc.native.input([['r', 1, 0], ['r', -1, 0]])).catch(() => {});
            if (mode === 'full') startClipboardWatch();
            // 自动隐私屏：完全控制开始时本机屏幕变黑（对方照常看）
            if (mode === 'full' && settings.autoPrivacy && setPrivacy(true)) for (const other of sessions.values()) other.session.sendControl({ type: 'privacy', on: true, message: '对方电脑已自动开启隐私屏' });
            if (controlled.paused) entry.session.sendControl({ type: 'error', code: 'paused', message: '对方暂停了你的操作，目前只能查看' });
            onSessionsChanged();
            notify(`${caller.name || '对方'}${caller.loc ? `（${localizeLocation(caller.loc)}）` : ''}正在${mode === 'view' ? '查看' : '远程控制'}你的电脑`);
        },
        onEnd: (reason) => finishSession(sid, reason)
    });
    entry.files = createSessionFiles(entry);
    sessions.set(sid, entry);
    if (svc?.native?.supported) svc.native.prepare().catch(() => {});
    await entry.session.handleOffer(message.sdp, { client: message.client === 'desktop' ? 'desktop' : 'mobile' });
}

// ---------- 语音通话 ----------
// 对方发起后立即能听到对方的声音；本机麦克风需要本机用户在提示条上点“开麦”才会打开
let voice = null; // { sid, audio, mic }
async function onVoice(entry, { on, track }) {
    if (!on) {
        if (voice?.sid === entry.sid) stopVoice(false);
        return;
    }
    if (voice && voice.sid !== entry.sid) stopVoice(true); // 同一时间只和一个人通话
    if (!voice) {
        const audio = new Audio();
        audio.autoplay = true;
        voice = { sid: entry.sid, audio, mic: null };
    }
    voice.audio.srcObject = new MediaStream([track]);
    voice.audio.play().catch(() => {});
    controlled.voice = { sid: entry.sid, mic: false, name: entry.caller?.name || '' };
    updateBar();
    notify(`${entry.caller?.name || '对方'}发起了语音通话，可在屏幕顶部提示条上开麦说话`);
}
async function setVoiceMic(on) {
    if (!voice) return;
    const entry = sessions.get(voice.sid);
    if (!entry) return stopVoice(false);
    if (on && !voice.mic) {
        const current = voice;
        let mic = null;
        try {
            mic = (await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })).getAudioTracks()[0];
        } catch {
            notify('无法打开麦克风：请检查系统的麦克风权限');
            return;
        }
        // 打开麦克风期间通话已挂断或会话已结束：立即关掉
        if (voice !== current || !sessions.has(current.sid)) return mic.stop();
        voice.mic = mic;
        await entry.session.setMic(mic).catch(() => {});
    } else if (!on && voice.mic) {
        await entry.session.setMic(null);
        voice.mic.stop();
        voice.mic = null;
    }
    controlled.voice = { ...controlled.voice, mic: Boolean(voice.mic) };
    entry.session.sendControl({ type: 'voice', on: true, peerMic: Boolean(voice.mic) });
    updateBar();
}
/** 挂断：notify 为 true 时告诉对方 */
function stopVoice(notifyPeer = true) {
    if (!voice) return;
    const entry = sessions.get(voice.sid);
    if (voice.mic) {
        entry?.session.setMic(null).catch(() => {});
        voice.mic.stop();
    }
    voice.audio.srcObject = null;
    if (notifyPeer) entry?.session.sendControl({ type: 'voice', on: false, message: '对方挂断了语音通话' });
    voice = null;
    controlled.voice = null;
    updateBar();
}

// ---------- 自动录制传入会话（本机保存，被远程时录下画面；换屏另起一段） ----------
const REC_SEGMENT_MS = 10 * 60 * 1000; // 每 10 分钟存一段：内存占用有上限，长时间无人值守也不会因数据过大丢失
async function saveIncomingRecord(entry, rec) {
        let sinkToken = null;
        try {
            if (Date.now() - rec.startedAt < 3000) return; // 切屏产生的几秒碎片不存
            const blob = new Blob(rec.parts, { type: rec.recorder.mimeType || 'video/webm' });
            rec.parts.length = 0;
            if (!blob.size || !svc?.files?.openSink) return;
            const stamp = new Date(rec.startedAt).toLocaleString('zh-CN', { hour12: false }).replace(/[/:]/g, '-').replace(/\s+/g, '_');
            const who = String(entry.caller?.name || entry.caller?.from || '对方').replace(/[\\/:*?"<>|]/g, '').slice(0, 20);
            const { token } = svc.files.openSink(receiveDir(), `被远程录像-${who}-${stamp}.webm`, blob.size, '被远程录像', '', false, 0, 'rename');
            sinkToken = token;
            // 分块读写（不把整段录像复制成一大块内存）
            for (let i = 0; i < blob.size; i += 1 << 20) svc.files.write(token, new Uint8Array(await blob.slice(i, i + (1 << 20)).arrayBuffer()));
            sinkToken = null;
            svc.files.finish(token);
            svc.files.pruneRecordings?.(receiveDir()); // 长期挂机不能把磁盘录满：超过 20GB 或 30 天的旧录像删掉
        } catch (error) {
            if (sinkToken) {
                try {
                    svc.files.abort(sinkToken); // 写到一半失败（磁盘满等）：释放句柄、删掉临时文件
                } catch {
                    /* 已结束 */
                }
            }
            controlled.lastError = '被远程录像保存失败：' + error.message;
        }
}
function stopIncomingRecord(entry) {
    const rec = entry.incomingRec;
    entry.incomingRec = null;
    if (!rec) return;
    clearTimeout(rec.segmentTimer);
    try {
        if (rec.recorder.state !== 'inactive') rec.recorder.stop(); // onstop 在创建时已挂好
    } catch {
        /* 已停止 */
    }
}
function recordIncoming(entry, track) {
    stopIncomingRecord(entry);
    if (!track || typeof MediaRecorder === 'undefined' || entry.broadcast || entry.monitor || !sessions.has(entry.sid)) return; // 演示观众、屏幕墙不录；会话已结束不录
    const mimeType = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
    if (!mimeType) return;
    try {
        const recorder = new MediaRecorder(new MediaStream([track]), { mimeType, videoBitsPerSecond: 1_000_000 });
        const rec = { recorder, parts: [], startedAt: Date.now(), segmentTimer: null };
        recorder.ondataavailable = (e) => e.data?.size && rec.parts.push(e.data);
        recorder.onstop = () => saveIncomingRecord(entry, rec);
        recorder.start(10000);
        entry.incomingRec = rec;
        // 到时长另起一段（同一画面继续录）
        rec.segmentTimer = setTimeout(() => entry.incomingRec === rec && track.readyState === 'live' && recordIncoming(entry, track), REC_SEGMENT_MS);
    } catch {
        /* 浏览器不支持：跳过 */
    }
}

// ---------- 远程调整分辨率（Windows，临时生效，远程结束自动恢复） ----------
const changedDisplays = new Set(); // 已被修改分辨率的显示器设备名
async function handleResolution(entry, message) {
    const reply = (data) => entry.session.sendControl({ type: 'resolution', ...data });
    if (svc?.platform !== 'win32' || !svc.native?.displayModes) return reply({ ok: false, error: '对方系统不支持调整分辨率' });
    if (entry.session.mode !== 'full' || controlled.paused || !entryPerms(entry).input) return reply({ ok: false, error: '仅完全控制时可用' });
    if (!tierHas(effectiveTier(entry), 'remoteResolution')) return reply({ ok: false, error: '调整对方分辨率需要 VIP' });
    // 可指定任一块显示器（参考 UU：每块屏单独设置）；不指定时用当前看的那块
    const pick = typeof message.screen === 'string' && message.screen.length < 200 ? message.screen : entry.screenId;
    const usable = (id) => id && id !== SUPER_SCREEN && id !== ONE_SCREEN && id !== 'all' && !windowHandle(id);
    const rect = usable(pick) ? await physicalRect(pick).catch(() => null) : null;
    if (!rect) return reply({ ok: false, error: '请先选择一块显示器' });
    let info = null;
    try {
        await svc.native.prepare();
        info = svc.native.displayModes(rect.x, rect.y);
    } catch {
        info = null;
    }
    if (!info) return reply({ ok: false, error: '读取显示器信息失败' });
    if (message.op === 'set' || message.op === 'reset') {
        let ok = false;
        try {
            if (message.op === 'reset') ok = svc.native.resetResolution(info.device);
            else if (info.modes.some((m) => m.w === message.w && m.h === message.h)) ok = svc.native.setResolution(info.device, message.w, message.h);
        } catch {
            ok = false;
        }
        if (ok && message.op === 'set') changedDisplays.add(info.device);
        if (ok && message.op === 'set' && !controlled.sessions.length) restoreResolutions(); // 切换期间远程已全部结束
        if (ok && message.op === 'reset') changedDisplays.delete(info.device);
        // 分辨率变化后重新计算该屏幕的坐标范围（输入定位依赖它）
        setTimeout(async () => {
            // 分辨率变化后 Windows 可能重排各屏位置：所有会话的坐标范围都要刷新（多屏同看、其他会话也受影响）
            for (const e of sessions.values()) if (e.screenId) e.rect = await physicalRect(e.screenId).catch(() => e.rect);
            let next = null;
            try {
                next = svc.native.displayModes(rect.x, rect.y);
            } catch {
                next = null;
            }
            reply({ ok, screen: pick, ...(ok ? {} : { error: '切换失败，显示器可能不支持该分辨率' }), current: next ? { w: next.w, h: next.h } : null, modes: next?.modes || [], changed: changedDisplays.has(info.device) });
        }, 1500);
        return;
    }
    reply({ ok: true, screen: pick, current: { w: info.w, h: info.h }, modes: info.modes, changed: changedDisplays.has(info.device) });
}
function restoreResolutions() {
    for (const device of changedDisplays) {
        try {
            svc.native.resetResolution(device);
        } catch {
            /* 注销后系统也会恢复 */
        }
    }
    changedDisplays.clear();
}

// ---------- 交换控制方向（对方请本机反过来控制他，本机用户在提示条上确认） ----------
let switchAsk = null; // { sid, code, token, timer }
function askSwitch(entry, message) {
    const reply = (data) => entry.session.sendControl({ type: 'switch-sides', ...data });
    // 只接受对方自己的设备码（信令服务验过签），防止被引去连第三台电脑
    if (!entry.caller?.from || message.code !== entry.caller.from || !/^[0-9a-f]{32}$/.test(String(message.token || ''))) return reply({ ok: false, message: '对方的版本不支持交换控制方向' });
    if (entry.session.mode !== 'full' || entry.broadcast || entry.share) return reply({ ok: false, message: '仅完全控制时可以交换' });
    if (Date.now() - (entry.switchAskedAt || 0) < 30000) return reply({ ok: false, message: '请稍后再试' });
    if (switchAsk) return reply({ ok: false, message: '对方正在处理另一个请求' });
    entry.switchAskedAt = Date.now();
    switchAsk = { sid: entry.sid, code: message.code, token: message.token, timer: setTimeout(() => answerSwitch(false, true), 30000) };
    controlled.switchAsk = { sid: entry.sid, name: `${entry.caller?.name ? entry.caller.name.slice(0, 16) + ' ' : ''}(${message.code.slice(-4)})` };
    updateBar();
    notify(`${entry.caller?.name || '对方'}请你反过来控制他的电脑，请在屏幕顶部提示条上选择`);
    reply({ ok: false, pending: true });
}
function answerSwitch(ok, timeout = false) {
    if (!switchAsk) return;
    clearTimeout(switchAsk.timer);
    const { sid, code, token } = switchAsk;
    switchAsk = null;
    controlled.switchAsk = null;
    updateBar();
    const entry = sessions.get(sid);
    if (!entry) return;
    if (!ok) return entry.session.sendControl({ type: 'switch-sides', ok: false, message: timeout ? '对方没有回应' : '对方拒绝了交换' });
    entry.swappedAt = Date.now(); // 对方随后会断开这条远程：短时间内结束不按“远程结束”锁屏
    controlled.switchTo = { code, token, name: entry.caller?.name || '', at: Date.now() }; // 主窗口据此发起连接
    entry.session.sendControl({ type: 'switch-sides', ok: true });
}

// ---------- 加入我的设备（本机用户在提示条上同意） ----------
let pairAsk = null; // { sid, key, timer }
function askPair(entry, key) {
    if (pairAsk || Date.now() - (entry.pairAskedAt || 0) < 30000) return entry.session.sendControl({ type: 'pair', ok: false, message: '请稍后再试' });
    entry.pairAskedAt = Date.now();
    pairAsk = { sid: entry.sid, key, timer: setTimeout(() => answerPair(false), 30000) };
    const who = entry.caller?.name || (entry.caller?.from ? formatDeviceCode(entry.caller.from) : '对方');
    controlled.pairAsk = { sid: entry.sid, name: String(who).slice(0, 16) };
    updateBar();
    notify(`「${String(who).slice(0, 40)}」想把本机加入他的设备列表，请在提示条上选择`);
}
function answerPair(ok) {
    if (!pairAsk) return;
    clearTimeout(pairAsk.timer);
    const { sid, key } = pairAsk;
    pairAsk = null;
    controlled.pairAsk = null;
    updateBar();
    const entry = sessions.get(sid);
    if (!entry) return;
    if (!ok) return entry.session.sendControl({ type: 'pair', ok: false, message: '对方没有同意' });
    doPair(entry, key, false);
}
function doPair(entry, key, silent) {
    joinGroup(key).then((ok) => {
        if (!sessions.has(entry.sid)) return;
        entry.session.sendControl({ type: 'pair', ok: Boolean(ok), ...(ok ? {} : { message: '添加失败，请稍后再试' }) });
        if (ok && !silent) notify('已加入对方的设备列表（可在设置中移除）');
    }).catch(() => {});
}

// ---------- 远程摄像头（每次都要本机用户在提示条上点允许） ----------
let cameraAsk = null; // { sid, resolve, timer }
async function handleCamera(entry, message) {
    const reply = (data) => entry.session.sendControl({ type: 'camera', ...data });
    if (!message.on) {
        if (cameraAsk?.sid === entry.sid) answerCamera(false);
        if (entry.session.camera) await entry.session.setCamera(null);
        if (controlled.camera?.sid === entry.sid) controlled.camera = null; // 只清自己的：别的观众发“关”不能藏掉正在使用摄像头的提示
        updateBar();
        return reply({ on: false });
    }
    if (entry.session.mode !== 'full' || controlled.paused) return reply({ on: false, message: '仅完全控制时可用' });
    if (!tierHas(effectiveTier(entry), 'remoteCamera')) return reply({ on: false, message: '远程摄像头需要 SVIP' });
    if (cameraAsk) return reply({ on: false, message: '对方正在处理另一个摄像头请求' });
    if (controlled.camera && controlled.camera.sid !== entry.sid) return reply({ on: false, message: '另一位正在查看对方的摄像头' });
    reply({ on: false, pending: true });
    const allowed = await new Promise((resolve) => {
        cameraAsk = { sid: entry.sid, resolve, timer: setTimeout(() => answerCamera(false), 30000) };
        controlled.camera = { sid: entry.sid, asking: true, name: entry.caller?.name || '' };
        updateBar();
        notify(`${entry.caller?.name || '对方'}请求查看本机摄像头，请在屏幕顶部提示条上选择`);
    });
    let stream = null;
    if (!allowed || !sessions.has(entry.sid)) {
        controlled.camera = null;
        updateBar();
        return reply({ on: false, message: '对方没有允许查看摄像头' });
    }
    try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }, audio: false });
        if (!sessions.has(entry.sid) || controlled.paused) throw new Error('会话已结束或已暂停'); // 等系统摄像头权限期间本机按了暂停：不再开启
        await entry.session.setCamera(stream.getVideoTracks()[0]);
        controlled.camera = { sid: entry.sid, asking: false, name: entry.caller?.name || '' };
        updateBar();
        reply({ on: true });
    } catch {
        stream?.getTracks().forEach((t) => t.stop());
        controlled.camera = null;
        updateBar();
        if (sessions.has(entry.sid)) reply({ on: false, message: '对方电脑没有可用的摄像头，或摄像头被其他程序占用' });
    }
}
function answerCamera(ok) {
    if (!cameraAsk) return;
    clearTimeout(cameraAsk.timer);
    const { resolve } = cameraAsk;
    cameraAsk = null;
    resolve(ok);
}
/** 本机在提示条上关闭摄像头 */
async function stopCameraLocal() {
    for (const entry of sessions.values()) {
        if (entry.session.camera) {
            await entry.session.setCamera(null);
            entry.session.sendControl({ type: 'camera', on: false, message: '对方关闭了摄像头' });
        }
    }
    controlled.camera = null;
    updateBar();
}

// ---------- 白板标注 ----------
const INK_COLORS = new Set(['#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#ffffff', '#111827']);
let annotateWin = null; // { id, sid, screenId, readyAt }
let annotateOpening = false;
/** 发给标注窗口：刚创建时页面还没加载好，稍后再发 */
function sendAnnotate(message) {
    const win = annotateWin;
    if (!win) return;
    // 标注窗口刚打开、还没就绪：先排队，就绪后按顺序一次发出（分别定时会打乱笔画顺序）
    if (win.readyAt > Date.now() || win.queue?.length) {
        win.queue = win.queue || [];
        win.queue.push(message);
        if (!win.flushTimer) {
            win.flushTimer = setTimeout(() => {
                const pending = win.queue.splice(0);
                win.flushTimer = null;
                if (annotateWin === win) for (const m of pending) svc.windows.send(win.id, m);
            }, Math.max(0, win.readyAt - Date.now()));
        }
        return;
    }
    svc.windows.send(win.id, message);
}
function closeAnnotate() {
    if (annotateWin) svc.windows.close(annotateWin.id);
    annotateWin = null;
}
let drawChain = Promise.resolve();
function handleDraw(entry, message) {
    drawChain = drawChain.then(() => drawOne(entry, message)).catch(() => {});
    return drawChain;
}
async function drawOne(entry, message) {
    const reply = (text) => entry.session.sendControl({ type: 'error', code: 'draw', message: text });
    if (message.op === 'end') {
        if (annotateWin?.sid === entry.sid) closeAnnotate();
        return;
    }
    if (entry.session.mode !== 'full' || controlled.paused || !entryPerms(entry).input) return;
    if (!tierHas(effectiveTier(entry), 'annotation')) return reply('白板标注需要 VIP');
    // 只在单块屏幕上标注（超级屏、单窗口共享不支持）
    const screenId = entry.screenId;
    if (!screenId || screenId === SUPER_SCREEN || windowHandle(screenId)) return reply('标注只能在单个屏幕上使用，请先切换到某一块屏幕');
    if (!annotateWin || annotateWin.sid !== entry.sid || annotateWin.screenId !== screenId) {
        annotateOpening = true;
        closeAnnotate();
        let display = null;
        try {
            const source = (await screenSources()).find((s) => s.id === screenId);
            display = source && displayFor(source);
        } finally {
            annotateOpening = false;
        }
        if (!sessions.has(entry.sid) || entry.screenId !== screenId) return;
        if (!display) return reply('找不到要标注的屏幕');
        const b = display.bounds;
        try {
            const id = svc.windows.open('annotate', { x: b.x, y: b.y, width: b.width, height: b.height, frame: false, transparent: true, resizable: false, movable: false, minimizable: false, maximizable: false, skipTaskbar: true, focusable: false, hasShadow: false, alwaysOnTop: true, backgroundColor: '#00000000', clickThrough: true, topLevel: 'privacy' }, {});
            annotateWin = { id, sid: entry.sid, screenId, readyAt: Date.now() + 700 };
        } catch {
            return reply('无法显示标注');
        }
    }
    if (message.op === 'start') return; // 只是预先建好标注窗口
    if (message.op === 'stroke') {
        const pts = Array.isArray(message.pts) ? message.pts.slice(0, 300).filter((p) => Array.isArray(p) && p.length === 2 && p.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)).map(([x, y]) => [x, y]) : [];
        if (!pts.length || !Number.isInteger(message.id)) return;
        const shape = ['arrow', 'rect', 'laser', 'text'].includes(message.shape) ? message.shape : 'pen';
        const text = shape === 'text' ? cleanInkText(message.text) : '';
        if (shape === 'text' && !text) return;
        sendAnnotate({ op: 'stroke', shape, id: message.id, color: INK_COLORS.has(message.color) ? message.color : '#ef4444', w: Math.min(12, Math.max(1, Number(message.w) || 3)), pts: shape === 'text' ? pts.slice(0, 1) : pts, ...(text ? { text } : {}) });
    } else if (message.op === 'undo' || message.op === 'clear') {
        sendAnnotate({ op: message.op });
    }
}

// ---------- 端口映射 ----------
const MAX_TUNNELS = 64;
function onTunnel(entry, channel) {
    let meta = null;
    try {
        meta = JSON.parse(channel.protocol || '{}');
    } catch {
        meta = null;
    }
    entry.tunnels = entry.tunnels || new Set();
    const ok = svc?.tcp && meta && typeof meta.host === 'string' && Number.isInteger(meta.port) && !controlled.paused && entryPerms(entry).tunnel && tierHas(effectiveTier(entry), 'portForward') && entry.tunnels.size < MAX_TUNNELS;
    if (!ok) return channel.close();
    let id;
    try {
        id = svc.tcp.connect(meta.host, meta.port);
    } catch {
        return channel.close();
    }
    const handle = pipeTunnel(channel, svc.tcp, id, { onClose: () => entry.tunnels.delete(handle) });
    entry.tunnels.add(handle);
    const target = `${meta.host}:${meta.port}`;
    entry.tunnelTargets = entry.tunnelTargets || new Set();
    if (!entry.tunnelTargets.has(target)) {
        entry.tunnelTargets.add(target);
        notify(`${entry.caller?.name || '对方'}正在通过端口映射访问 ${target}`);
    }
}

// ---------- 运维：命令行与任务管理器 ----------
const SHELL_CHUNK = 12000;
const SHELL_RATE = 256 * 1024; // 命令行输出每秒上限（字符）
function handleOps(entry, message) {
    const shell = message.type.startsWith('shell-');
    const feature = shell ? 'remoteShell' : 'taskManager';
    const reply = (data) => entry.session.sendControl(data);
    const req = String(message.req || '').slice(0, 32);
    const deny = (error) => reply(shell ? { type: 'shell-exit', id: String(message.id || ''), req, error } : { type: 'proc-result', req, ok: false, error });
    if (!svc?.ops) return deny('对方电脑不支持');
    if (entry.session.mode !== 'full' || controlled.paused) return deny('仅完全控制时可用');
    if (!entryPerms(entry).shell) return deny('对方没有允许你使用命令行与任务管理器');
    if (!tierHas(effectiveTier(entry), feature)) return deny(`${shell ? '远程终端' : '任务管理器'}需要 SVIP`);
    entry.lastActiveAt = Date.now(); // 命令行、任务管理器的操作也算在用（空闲断开）
    if (message.type === 'shell-open') {
        entry.shells = entry.shells || new Set();
        act(entry, 'shell');
        try {
            // 输出限速：每秒最多约 256KB（cat 大文件、ping -t 之类刷屏时不挤占键鼠和控制消息），超出部分省略并提示
            const budget = { at: Date.now(), used: 0, dropped: 0, timer: null };
            const id = svc.ops.openShell(String(message.kind || ''), (data) => {
                const now = Date.now();
                if (!budget.timer && now - budget.at >= 1000) {
                    budget.at = now;
                    budget.used = 0;
                }
                const part = data.slice(0, Math.max(0, SHELL_RATE - budget.used));
                budget.used += part.length;
                if (data.length > part.length) {
                    budget.dropped += data.length - part.length;
                    // 这一秒结束时（即使输出已经停了）补一行“已省略”提示，并开始下一秒的额度
                    if (!budget.timer) {
                        budget.timer = setTimeout(() => {
                            budget.timer = null;
                            if (budget.dropped && entry.shells?.has(id)) reply({ type: 'shell-output', id, data: `\n[输出过快，已省略约 ${Math.ceil(budget.dropped / 1024)} KB]\n` });
                            budget.at = Date.now();
                            budget.used = 0;
                            budget.dropped = 0;
                        }, Math.max(50, 1000 - (now - budget.at)));
                    }
                }
                if (!part) return;
                entry.lastActiveAt = Date.now(); // 长命令持续输出：不算空闲
                for (let i = 0; i < part.length; i += SHELL_CHUNK) reply({ type: 'shell-output', id, data: part.slice(i, i + SHELL_CHUNK) });
            }, (code) => {
                entry.shells.delete(id);
                reply({ type: 'shell-exit', id, code });
            });
            entry.shells.add(id);
            reply({ type: 'shell-open', ok: true, id, req, kinds: svc.ops.kinds() });
            if (!entry.shellNotified) {
                entry.shellNotified = true;
                notify(`${entry.caller?.name || '对方'}打开了命令行`);
            }
        } catch (error) {
            reply({ type: 'shell-open', ok: false, req, error: error.message || '无法打开命令行' });
        }
    } else if (message.type === 'shell-input' && entry.shells?.has(message.id)) {
        svc.ops.writeShell(message.id, String(message.text || ''));
    } else if (message.type === 'shell-interrupt' && entry.shells?.has(message.id)) {
        svc.ops.interruptShell?.(message.id);
    } else if (message.type === 'shell-close' && entry.shells?.has(message.id)) {
        entry.shells.delete(message.id);
        svc.ops.closeShell(message.id);
    } else if (message.type === 'proc-list') {
        if (entry.procBusy) return reply({ type: 'proc-result', req, ok: false, error: '上一次读取还没完成，请稍候' });
        entry.procBusy = true;
        svc.ops.list().finally(() => (entry.procBusy = false)).then((list) => {
            // 单条控制消息有大小上限：按内存从大到小取前面的进程
            let rows = list.slice(0, 300);
            while (rows.length > 20 && JSON.stringify(rows).length * 1.5 > 56000) rows = rows.slice(0, Math.floor(rows.length * 0.8));
            reply({ type: 'proc-result', req, ok: true, list: rows, total: list.length, memTotal: svc.system?.info?.().memTotal || 0 });
        }).catch((error) => reply({ type: 'proc-result', req, ok: false, error: error.message || '读取进程失败' }));
    } else if (message.type === 'proc-kill') {
        svc.ops.kill(Number(message.pid), String(message.name || '')).then(() => {
            reply({ type: 'proc-result', req, ok: true, killed: Number(message.pid) });
            addOpsLog(entry, `结束进程 ${String(message.name || '').slice(0, 60)}（${Number(message.pid)}）`);
            act(entry, 'kill');
        }).catch((error) => reply({ type: 'proc-result', req, ok: false, error: error.message || '结束进程失败' }));
    }
}
/** 运维操作记录：被控提示条通知（结束进程属于敏感操作） */
/** 记一笔对方做过的事（写进连接记录的摘要） */
function act(entry, key, n = 1) {
    entry.acts = entry.acts || {};
    entry.acts[key] = (entry.acts[key] || 0) + n;
}
function actsText(entry) {
    const a = entry.acts || {};
    return [a.filesIn && `传入 ${a.filesIn} 个文件`, a.filesOut && `取走 ${a.filesOut} 个文件`, a.trash && `删除 ${a.trash} 项（回收站）`, a.shell && '打开过命令行', a.kill && `结束 ${a.kill} 个进程`, a.launch && `打开 ${a.launch} 次系统工具`].filter(Boolean).join('、');
}
function addOpsLog(entry, text) {
    notify(`${entry.caller?.name || '对方'}：${text}`);
}

let lastPunchAt = 0;
/** 打洞测试（只测量，不承载画面）：所有远程合计每分钟最多一次 */
async function punchTest(entry, message) {
    const send = (data) => entry.session.sendControl({ type: 'punch', ...data });
    if (!svc?.punch || entry.session.mode !== 'full' || Date.now() - lastPunchAt < 60000) return send({ step: 'result', ok: false, reason: '暂不可用' });
    lastPunchAt = Date.now(); // 全局：所有远程合计每分钟最多一次
    let id = null;
    try {
        const prepared = await svc.punch.prepare({ sockets: 48 }); // 被控端（常在公司严格网络里）多开端口：撞上的机会更大
        id = prepared.id;
        send({ step: 'info', info: prepared.info });
        const result = await svc.punch.start(id, message.info, 20000);
        id = null;
        send({ step: 'result', ok: Boolean(result), ms: result?.ms || 0, how: result?.how || '' });
    } catch (error) {
        if (id) svc.punch.close(id);
        send({ step: 'result', ok: false, reason: String(error?.message || '').slice(0, 80) });
    }
}

function onSessionControl(entry, message) {
    if (entry.files?.handleControl(message)) return;
    if (message.type === 'switch-sides') return askSwitch(entry, message);
    if (message.type === 'punch' && message.step === 'prepare') return punchTest(entry, message);
    if (message.type === 'win-rects') {
        const reply = (list) => entry.session.sendControl({ type: 'win-rects', list });
        const r = entry.rect;
        if (entry.session.mode !== 'full' || !r || !r.width || !r.height || typeof svc?.native?.windowRectQuiet !== 'function' || String(entry.screenId || '').startsWith('window:')) return reply([]);
        return windowSources().then((sources) => {
            const out = [];
            for (const s of sources) {
                let w = null;
                try {
                    w = svc.native.windowRectQuiet(windowHandle(s.id));
                } catch {
                    /* 助手不可用 */
                }
                if (!w || w.width < 80 || w.height < 60) continue;
                // 与当前画面的交集：大半在画面外的不列（在别的屏上）
                const ix = Math.max(w.x, r.x), iy = Math.max(w.y, r.y);
                const iw = Math.min(w.x + w.width, r.x + r.width) - ix, ih = Math.min(w.y + w.height, r.y + r.height) - iy;
                if (iw <= 0 || ih <= 0 || iw * ih < w.width * w.height * 0.5) continue;
                out.push({ id: s.id, name: String(s.name || '').slice(0, 80), x: (ix - r.x) / r.width, y: (iy - r.y) / r.height, w: iw / r.width, h: ih / r.height });
            }
            reply(out.slice(0, 30));
        }).catch(() => reply([]));
    }
    if (message.type === 'focus-window') {
        const reply = (data) => entry.session.sendControl({ type: 'focus-window', ...data });
        if (entry.session.mode !== 'full' || !entryPerms(entry).input || controlled.paused) return reply({ ok: false, message: '对方没有允许你操作这台电脑' });
        const handle = windowHandle(message.id);
        if (!handle || typeof svc?.native?.focusWindow !== 'function') return reply({ ok: false, message: '对方电脑不支持切换窗口' });
        // 只能切列表里的窗口（不含 uRemote 自己的提示条、隐私屏、确认窗口）
        return windowSources().then((list) => {
            if (!list.some((s) => windowHandle(s.id) === handle)) return reply({ ok: false, message: '该窗口已关闭，请刷新列表' });
            let ok = false;
            try {
                ok = svc.native.focusWindow(handle);
            } catch {
                ok = false;
            }
            reply(ok ? { ok: true } : { ok: false, message: '没能切到该窗口（可能被管理员权限的程序挡住）' });
        });
    }
    if (message.type === 'clipboard') return onRemoteClipboard(entry, message.text, message.html);
    if (message.type === 'chat') return onRemoteChat(entry, message.text);
    if (message.type === 'power') {
        const action = ['lock', 'logoff', 'restart', 'shutdown'].includes(message.action) ? message.action : '';
        const reply = (data) => entry.session.sendControl({ type: 'power', action, ...data });
        if (!action) return;
        if (entry.session.mode !== 'full' || !entryPerms(entry).input || controlled.paused) return reply({ ok: false, message: '对方没有允许你操作这台电脑' });
        if (action !== 'lock' && entryPerms(entry).power === false) return reply({ ok: false, message: '对方没有允许重启、关机或注销' });
        try {
            if (action === 'lock') {
                svc.native.lock();
                return reply({ ok: true });
            }
            // 重启：本次结束不更换临时密码，开机后对方可用原密码自动重连
            if (action === 'restart') skipRotateOnce = true;
            const delay = svc.power(action);
            controlled.powerPending = delay ? { action, at: Date.now(), delay } : null;
            updateBar();
            notify(action === 'restart' ? `对方将在 ${delay} 秒后重启这台电脑` : action === 'shutdown' ? `对方将在 ${delay} 秒后关闭这台电脑` : '对方正在注销当前用户');
            return reply({ ok: true, delay });
        } catch (error) {
            skipRotateOnce = false;
            return reply({ ok: false, message: error.message || '操作失败' });
        }
    }
    if (message.type === 'privacy') {
        if (entry.session.mode !== 'full' || !entryPerms(entry).input) return; // 仅查看、没有键鼠权限的人不能开关隐私屏
        // 只有完全控制、且本机允许时才能开启
        const want = message.on === true && entry.session.mode === 'full' && !controlled.paused;
        const on = setPrivacy(want);
        for (const other of sessions.values()) other.session.sendControl({ type: 'privacy', on, ...(want && !on ? { message: privacySupported() && !settings.allowPrivacy ? '对方没有允许开启隐私屏' : '对方电脑不支持隐私屏（需要 Windows 10 2004 或更新版本）' } : {}) });
        return;
    }
    if (message.type === 'tier') {
        // 控制端告知自己的档位：重新计算有效档位并套用对应画质上限
        entry.peerTier = typeof message.tier === 'string' ? message.tier : 'free';
        entry.session.applyQuality().catch(() => {});
        return;
    }
    if (message.type === 'launch') {
        // 快速打开系统工具（白名单）：需完全控制且允许键鼠操作
        const reply = (ok, error = '') => entry.session.sendControl({ type: 'launch', ok, app: String(message.app || '').slice(0, 20), error });
        if (entry.session.mode !== 'full' || controlled.paused || !entryPerms(entry).input) return reply(false, '对方没有允许操作');
        act(entry, 'launch');
        try {
            svc?.ops?.launch(String(message.app || ''));
            entry.lastActiveAt = Date.now();
            return reply(true);
        } catch (error) {
            return reply(false, error.message || '打开失败');
        }
    }
    if (message.type === 'pair') {
        // 对方把本机加入他的“我的设备”：之后可互相看到在线状态，且不受“只允许信任设备”“不允许他人连接”限制，
        // 所以除同一账号（账号凭据已证明）外都要本机用户同意
        if (entry.session.mode !== 'full' || typeof message.key !== 'string' || !/^[0-9a-f]{64}$/.test(message.key)) return;
        if (entry.authId === 'account') return void doPair(entry, message.key, true);
        if (message.auto) return; // 对方自称同账号不可信；也不在无人值守的电脑上弹请求
        return askPair(entry, message.key);
    }
    if (message.type === 'cursor-mode') {
        // 控制端要在本机画光标：被控端报告光标形状，并在远程操作期间隐藏自己的光标（避免画面里再出现一个慢半拍的光标）
        const ok = Boolean(svc?.native?.hideCursor && svc?.native?.cursorShape);
        entry.localCursor = ok && message.local === true && entry.session.mode === 'full';
        entry.session.sendControl({ type: 'cursor-mode', ok, local: entry.localCursor });
        cursorShapeLast = ''; // 让新开启的会话马上收到当前形状
        return syncLocalCursor();
    }
    if (message.type === 'sysinfo-request') {
        if (entry.session.mode !== 'full') return;
        if (!tierHas(effectiveTier(entry), 'systemInfo')) return entry.session.sendControl({ type: 'error', code: 'tier', feature: 'systemInfo', message: '查看对方电脑信息需要 VIP' });
        return sendSysinfo(entry);
    }
    if (message.type.startsWith('shell-') || message.type.startsWith('proc-')) return handleOps(entry, message);
    if (message.type === 'draw') return handleDraw(entry, message);
    if (message.type === 'monitor') {
        // 屏幕墙：只看的监控会话不计空闲（只认我的设备，防止借此绕开中继空闲断开）
        if (entry.caller?.from && isMyDevice(entry.caller.from)) {
            entry.monitor = true;
            // 屏幕墙只是看一眼：撤销它刚触发的自动隐私屏（除非还有别人在完全控制）
            const others = [...sessions.values()].some((e) => e !== entry && e.mode === 'full' && !e.monitor);
            if (settings.autoPrivacy && controlled.privacy && !others) {
                setPrivacy(false);
                for (const other of sessions.values()) other.session.sendControl({ type: 'privacy', on: false });
            }
        }
        return;
    }
    if (message.type === 'resolution') return handleResolution(entry, message);
    if (message.type === 'camera') return handleCamera(entry, message);
    if (message.type.startsWith('fs-')) {
        if (!tierHas(effectiveTier(entry), 'fileManager')) return entry.session.sendControl({ type: 'fs-result', req: String(message.req || '').slice(0, 32), ok: false, error: '远程文件管理需要 VIP' });
        return handleBrowse(entry, message);
    }
    if (message.type === 'text' && typeof message.text === 'string' && entry.session.mode === 'full' && !controlled.paused && entryPerms(entry).input && !entry.session.camera) {
        if (localDecisionPending()) return void tellBlocked(entry); // 本机正在确认某件事：发送文字同样不注入（含回车）
        entry.lastInputAt = Date.now();
        entry.lastRemoteInputAt = Date.now();
        try {
            // 分段输入：每段一次调用，避免长文本单次调用超时（Linux 逐字输入较慢）
            const chars = Array.from(message.text); // 按字符切段：代理对（emoji 等）不被劈开
            for (let i = 0; i < chars.length; i += 200) svc.native.text(chars.slice(i, i + 200).join(''));
        } catch (error) {
            controlled.lastError = error.message;
        }
    }
}

async function finishSession(sid, reason) {
    const entry = sessions.get(sid);
    if (!entry) return;
    const lanConn = lanConns.get(sid);
    if (lanConn) setTimeout(() => lanConn.close(), 500); // 远程已结束：局域网信令连接不再需要（稍等，让结束消息先发出去）
    // 网络中断的远程：记下授权，对方 60 秒内自动重连时不再弹窗
    if (reason === 'network' && entry.mode && entry.caller?.from && entry.caller?.fp && entry.perms) recentGrants.set(`${entry.caller.from}|${entry.caller.fp}`, { mode: entry.mode, perms: entry.perms, until: Date.now() + 60000 });
    if (recentGrants.size > 20) recentGrants.delete(recentGrants.keys().next().value);
    if (LOCAL_END_REASONS.has(reason) && entry.mode) {
        markLocalEnd(entry.caller);
        if (entry.caller?.from) recentGrants.delete(`${entry.caller.from}|${entry.caller.fp}`);
    }
    entry.cancelConsent?.(); // 确认阶段就结束了：关掉确认窗口（否则会一直屏蔽其他会话的输入）
    // 请信令服务作废这次连接拿到的中继凭证：没通过验证的防止被白拿去中转流量、耗本机额度；
    // 正常结束的也作废（凭证本身有效 12 小时，远程结束后不该还能用；重连会领新的）
    if (!String(sid).startsWith('lan')) signalTo({ type: 'relay-revoke', sid });
    sessions.delete(sid);
    syncLocalCursor(); // 远程结束：不再需要时恢复本机光标
    watchSecureDesktop(); // 没有远程了：停止检测
    broadcastPeers();
    iceBySid.delete(sid);
    callerBySid.delete(sid);
    addLog({ ...entry.caller, mode: entry.mode, kind: entry.share ? 'share' : entry.authId === 'switch' ? 'switch' : entry.kind, share: entry.share || '', broadcast: Boolean(entry.broadcast), startedAt: entry.startedAt, reason, routes: entry.routes, acts: actsText(entry) });
    releaseInput(entry);
    entry.files?.close();
    for (const close of entry.readers) close();
    for (const id of entry.shells || []) svc?.ops?.closeShell(id);
    if (annotateWin?.sid === sid) closeAnnotate();
    if (voice?.sid === sid) stopVoice(false);
    if (cameraAsk?.sid === sid) answerCamera(false);
    if (switchAsk?.sid === sid) answerSwitch(false);
    if (pairAsk?.sid === sid) answerPair(false);
    stopIncomingRecord(entry);
    if (entry.switchClaimed) releaseSwitchToken(entry.caller?.from, reason === 'network');
    if (controlled.camera?.sid === sid) controlled.camera = null;
    for (const handle of entry.tunnels || []) handle.close(); // 远程结束：关闭对方打开的命令行（连同其中运行的程序）
    for (const port of entry.mappedPorts || []) svc?.upnp?.unmap(port).catch(() => {});
    transferHistory.push(...(entry.transfers || []));
    transferHistory.splice(0, Math.max(0, transferHistory.length - 50));
    syncTransfers();
    const index = controlled.sessions.findIndex((s) => s.sid === sid);
    const wasActive = index >= 0;
    if (wasActive) controlled.sessions.splice(index, 1);
    // 自动隐私屏：完全控制的人都走了（只剩观看的）就关掉，本机用户能看到自己的屏幕
    if (settings.autoPrivacy && controlled.privacy && reason !== 'replaced' && ![...sessions.values()].some((e) => e !== entry && e.mode === 'full' && !e.monitor)) setPrivacy(false);
    updateBar();
    if (!clipboardSessions().length) stopClipboardWatch();
    onSessionsChanged(reason === 'replaced');
    if (entry.mode && reason !== 'replaced') notify('远程已结束');
    // 同一台设备断网重连顶替了旧会话（replaced）：新会话马上接上，不算“远程结束”——不恢复分辨率、不退出超级屏、不锁屏、不换密码
    const replaced = reason === 'replaced';
    if (!replaced && !controlled.sessions.length && changedDisplays.size) restoreResolutions();
    if (!replaced && superActive && ![...sessions.values()].some((e) => e.screenId === ONE_SCREEN)) endOneScreen();
    // 断开后锁屏：最后一个真正远程的人走了才锁（屏幕墙的监控会话不算，开着也不妨碍锁屏，关掉也不触发）
    if (wasActive && !replaced && !entry.monitor && ![...sessions.values()].some((e) => e !== entry && e.mode && !e.monitor)) {
        if (settings.lockOnDisconnect && svc?.native?.supported && !(entry.swappedAt && Date.now() - entry.swappedAt < 120000)) {
            try {
                svc.native.lock();
            } catch {
                /* 忽略 */
            }
        }
    }
    if (wasActive && !controlled.sessions.length && !replaced) {
        if (settings.tempPasswordPolicy !== 'session') skipRotateOnce = false;
        else if (skipRotateOnce) skipRotateOnce = false;
        else if (settings.tempPasswordPolicy === 'session') {
            clearTimeout(rotateTimer);
            const rotate = () => !controlled.sessions.length && rotateTempPassword().catch((error) => (controlled.lastError = error.message));
            // 网络中断（如手机切到后台）：稍等再换，便于对方重连；任何一方主动断开：立即更换
            if (reason === 'network' || reason === 'closed') rotateTimer = setTimeout(rotate, ROTATE_GRACE_MS);
            else await rotate();
        }
    }
}

/** 可拉黑的对方：有设备码、不是我的设备、不是演示观众 */
function blockTargets() {
    return [...sessions.values()].filter((e) => e.caller?.from && !e.broadcast && !isMyDevice(e.caller.from));
}
/** 断开并拉黑：结束所有远程，把对方（非我的设备）加入黑名单，以后的连接直接拒绝 */
function endAndBlock() {
    for (const e of blockTargets()) blockDevice(e.caller.from, e.caller.name || '', e.caller.fp || '', e.caller.ip || '');
    endAll('local');
}
export function endAll(reason = 'local') {
    for (const entry of [...sessions.values()]) entry.session.end(reason);
}

// ---------- 启停 ----------
// 插件结束运行（含被控中直接退出）：立即恢复壁纸
window.addEventListener('pagehide', () => {
    if (sessions.size) endAll('exit');
    if (wallpaperHidden) restoreWallpaper();
    if (controlled.privacy) setPrivacy(false);
    if (changedDisplays.size) restoreResolutions();
    if (superActive) {
        try {
            if (svc?.native?.displayTopology?.('extend')) superFlag(false); // 插件退出：立即恢复多屏；恢复成功就不用下次启动再恢复
        } catch {
            /* 下次启动时据标记恢复 */
        }
    }
    if (cursorMarked()) {
        try {
            svc?.native?.hideCursor?.(false); // 插件退出 / 重载：立即恢复本机光标
            markCursorHidden(false);
        } catch {
            /* 助手不可用：它退出时自己会恢复 */
        }
    }
});

export function startControlled() {
    if (link) return;
    if (cursorMarked()) setTimeout(() => !sessions.size && syncLocalCursor(), 3000); // 上次隐藏过本机光标（可能没来得及恢复）：恢复
    try {
        if (!startedOnce && wallpaperBackup()) svc?.native?.prepare().then(restoreWallpaper).catch(() => {});
    } catch {
        /* 本机数据暂时读不到：下次启动再恢复 */
    }
    link = createDeviceLink({
        baseUrl: signalUrl(),
        identity: getIdentity(),
        codeSalt: codeSalt(),
        name: displayName(),
        stealth: device.stealth,
        onState: (state) => {
            if (state.online && !device.online) {
                onDeviceOnline().catch(() => {}); // 上线后登记到“我的设备”分组
                if (controlled.broadcast) reportBroadcast(); // 重新注册后服务端的演示标记已清空：补报
            }
            device.online = state.online;
            device.error = state.error || '';
            if (state.code) setCodeSalt(state.codeSalt, state.code);
        },
        onMessage: onSignal
    });
    // 网络恢复、休眠唤醒后立即重连
    if (!startedOnce) {
        startedOnce = true;
        if (superFlag() && svc?.native?.displayTopology) endOneScreen();
        try {
            svc?.native?.privacyHide?.(); // 上次异常退出可能留下隐私屏黑窗：启动时清掉
        } catch {
            /* 助手不可用 */
        }
        // 每天自动更换临时密码：每 10 分钟检查一次（远程进行中不换，免得影响重连）
        const dailyRotate = () => settings.tempPasswordPolicy === 'daily' && !controlled.sessions.length && tempPasswordAge() > 86400000 && rotateTempPassword().catch(() => {});
        dailyRotate();
        setInterval(dailyRotate, 600000);
        window.addEventListener('online', () => link?.reconnectNow());
        // 睡眠唤醒、网络类型变了（换 Wi-Fi、开关 VPN）：2 秒后立即重连信令，不等心跳超时
        let wakeTimer = null;
        const nudgeLink = () => {
            clearTimeout(wakeTimer);
            wakeTimer = setTimeout(() => link?.reconnectNow(), 2000);
        };
        navigator.connection?.addEventListener?.('change', nudgeLink);
        let lastTick = Date.now();
        setInterval(() => {
            if (Date.now() - lastTick > 30000) nudgeLink(); // 定时器停了很久（电脑睡眠过）：唤醒后马上重连
            lastTick = Date.now();
        }, 5000);
        watch(() => settings.lanDirect, syncLanDirect, { immediate: true });
    }
    startMyDevices((message) => link?.send(message));
}
let startedOnce = false;

/** 向信令服务查询本机本月中继用量（结果写入 controlled.relay） */
/** 手机提醒：申请一次性绑定口令（显示成二维码，手机扫码绑定） */
export function requestPushToken() {
    link?.send({ type: 'push-token' });
}
/** 手机提醒：解绑所有手机 */
export function clearPush() {
    link?.send({ type: 'push-clear' });
}
/** 发一条手机提醒（没绑定手机时服务端直接忽略；服务端 5 秒限一条） */
function pushToPhone(text) {
    link?.send({ type: 'push-event', text: String(text).slice(0, 120) });
}
/** 同时远程这台电脑的人数（演示观众不算）：变化时告诉每个控制端 */
function broadcastPeers() {
    const active = [...sessions.values()].filter((e) => e.mode && !e.broadcast);
    for (const entry of active) {
        const others = active.filter((e) => e !== entry);
        entry.session.sendControl({ type: 'peers', count: others.length, control: others.filter((e) => e.mode === 'full').length });
    }
}
// 系统安全桌面：有远程进行时每 2 秒看一次，进入 / 离开时告诉所有控制端
let secureTimer = null;
let onSecure = false;
function watchSecureDesktop() {
    const active = sessions.size > 0 && svc?.platform === 'win32' && typeof svc?.native?.inputDesktop === 'function';
    if (!active) {
        clearInterval(secureTimer);
        secureTimer = null;
        onSecure = false;
        return;
    }
    if (secureTimer) return;
    secureTimer = setInterval(() => {
        if (!sessions.size) return watchSecureDesktop();
        let name = 'Default';
        try {
            name = svc.native.inputDesktop() || 'Default';
        } catch {
            return;
        }
        const secure = name.toLowerCase() !== 'default';
        if (secure === onSecure) return;
        onSecure = secure;
        const message = secure
            ? '对方电脑正显示系统安全界面（UAC 管理员确认框、锁屏或 Ctrl+Alt+Del 界面），远程软件看不到也操作不了：请让对方本人处理，处理完画面会自动恢复'
            : '对方电脑已回到桌面，可以继续操作';
        for (const entry of sessions.values()) if (entry.mode) entry.session.sendControl({ type: 'error', code: secure ? 'secure-desktop' : 'secure-desktop-end', message });
    }, 2000);
}
export function queryRelayStatus() {
    link?.send({ type: 'relay-status' });
}

export function restartControlled() {
    // 只重连信令（更换设备码、在线隐身、信令地址）：已建立的远程是点对点的，不受影响
    link?.close();
    device.online = false; // close() 不触发离线回调：先置离线，新连接上线时才会重新登记我的设备、首页状态也对
    link = null;
    startControlled();
}
