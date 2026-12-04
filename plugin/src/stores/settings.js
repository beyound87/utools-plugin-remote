// 偏好设置（随 uTools 账号同步）：外观、临时密码策略、断开后锁屏等
import { reactive, watch } from 'vue';
import { normalizeHours } from '@uremote/shared/hours';
import { db, svc, ut, local, onDbPull, DEFAULT_SIGNAL_URL, deviceName } from '@/platform';
import { sanitizeAppearance } from '@uremote/shared/theme';
import { sanitizePerms } from '@uremote/shared/permissions';

const KEY = 'ur.settings';
export const TURN_URL = /^turns?:[^\s]{3,300}$/;
const TURN_SECRET = 'ur.turn.credential';

/** 自备中继的密码（uTools 加密存储，不随设置明文同步） */
export function turnCredential() {
    try {
        return String(ut?.dbCryptoStorage?.getItem(TURN_SECRET) || '');
    } catch {
        return '';
    }
}
export function setTurnCredential(value) {
    if (!ut?.dbCryptoStorage) return;
    if (value) ut.dbCryptoStorage.setItem(TURN_SECRET, String(value).slice(0, 300));
    else ut.dbCryptoStorage.removeItem(TURN_SECRET);
}

/** 自备中继服务器（附加在内置服务器之后；直连仍然优先，只有直连不通时才会用到） */
export function customIceServers() {
    if (!settings.customTurnUrl) return [];
    return [{ urls: settings.customTurnUrl, username: settings.customTurnUser, credential: turnCredential() }];
}

// 只属于这台电脑的设置（设备名、接收目录）：存在本机，不随账号同步（否则换电脑后接收目录无效、两台电脑同名）
const LOCAL_FILE = 'local-settings.json';
const LOCAL_FIELDS = ['deviceName', 'receiveDir'];
// 本机的被控安全策略：以本机为准（家里电脑设的 IP 白名单、只允许信任设备等，不能同步过去把公司电脑锁住或放开）。
// 仍同时写进同步存储：旧版本插件只认同步存储，删掉会让旧版本回到默认值（反而放开限制）
const LOCAL_POLICY = ['ipAllow', 'trustedOnly', 'allowOthers', 'unattendedHours', 'lanDirect', 'approveAll', 'recordIncoming'];
let lastLocal = null; // 上次成功读到的本机设置
function readLocal() {
    try {
        const value = local.read(LOCAL_FILE) || null;
        if (value) lastLocal = value;
        return value;
    } catch {
        return lastLocal; // 读失败（被占用 / 杀软锁定）：沿用上次读到的，不当成“没有”
    }
}

/** 只读取认识的字段（旧版本保存的其他字段一律忽略，例如曾保存的 signalUrl） */
function load() {
    const synced = db.get(KEY) || {};
    const own = readLocal();
    // 首次升级：沿用原来同步存储里的值（接收目录只在本机确实存在时沿用）
    const stored = { ...synced, ...(own || { deviceName: synced.deviceName, receiveDir: synced.receiveDir && svc?.browse?.isDir?.(synced.receiveDir) ? synced.receiveDir : '' }) };
    // 本机策略：本机文件里有就用本机的；升级后第一次（本机文件里还没有）沿用同步存储里的值
    for (const k of LOCAL_POLICY) stored[k] = own && k in own ? own[k] : synced[k];
    return {
        appearance: sanitizeAppearance(stored.appearance),
        deviceName: typeof stored.deviceName === 'string' ? stored.deviceName.slice(0, 40) : '',
        /** 临时密码更换：每次远程结束后（session）/ 不自动更换（manual） */
        tempPasswordPolicy: ['manual', 'daily'].includes(stored.tempPasswordPolicy) ? stored.tempPasswordPolicy : 'session',
        /** 允许用临时密码连接（关闭后只能用固定密码、我的设备免密、扫码 / 邀请等方式，参考 RustDesk 验证方式） */
        tempPasswordOn: stored.tempPasswordOn !== false,
        /** 被控结束后自动锁屏 */
        lockOnDisconnect: Boolean(stored.lockOnDisconnect),
        /** 无人值守允许时段：固定密码与我的设备免密只在这些时段有效 */
        unattendedHours: normalizeHours(stored.unattendedHours),
        /** 文件接收目录；留空使用“下载/uRemote”（目录随电脑不同，只保存用户手动选的） */
        receiveDir: typeof stored.receiveDir === 'string' ? stored.receiveDir.slice(0, 1000) : '',
        /** 远程期间同步文字剪贴板（双向） */
        clipboardSync: stored.clipboardSync !== false,
        /** 让同一局域网内的其他 uRemote 设备发现本机 */
        lanDiscovery: stored.lanDiscovery !== false,
        /** 局域网直连：断网时同一局域网内的插件也能互相连接（本机监听局域网端口） */
        lanDirect: Boolean(stored.lanDirect),
        /** 被控端的中继也走 TCP（出境 UDP 被限速的网络更稳） */
        relayTcp: Boolean(stored.relayTcp),
        // —— 被控 ——
        /** 确认窗口多久无人处理自动拒绝（秒） */
        consentTimeout: [15, 30, 60].includes(stored.consentTimeout) ? stored.consentTimeout : 30,
        /** 有人请求连接（弹确认窗口）时响提示音 */
        consentChime: stored.consentChime !== false,
        /** 固定密码、我的设备、信任设备连接时的权限 */
        trustedMode: stored.trustedMode === 'view' ? 'view' : 'full',
        /** 默认授予的权限（确认窗口预先勾选；免确认的连接直接使用） */
        defaultPerms: sanitizePerms(stored.defaultPerms),
        /** 免确认连接（固定密码、我的设备免密、信任设备）单独设置权限；关闭时沿用“默认允许对方” */
        trustedPermsOn: Boolean(stored.trustedPermsOn),
        trustedPerms: sanitizePerms(stored.trustedPerms || stored.defaultPerms),
        /** 批准模式：固定密码、我的设备免密、信任设备连接时也弹窗确认 */
        approveAll: Boolean(stored.approveAll),
        /** 只允许信任的设备与我的设备连接（其他人直接拒绝） */
        trustedOnly: Boolean(stored.trustedOnly),
        /** 只允许这些 IP / 网段经互联网连接本机（每行一个，如 203.0.113.8 或 192.168.1.0/24；留空不限制） */
        ipAllow: typeof stored.ipAllow === 'string' ? stored.ipAllow.slice(0, 2000) : '',
        /** 被远程控制开始时自动开启隐私屏（Windows） */
        autoPrivacy: Boolean(stored.autoPrivacy),
        /** 收到同名文件时：rename 自动改名 / overwrite 覆盖 / skip 跳过 */
        fileConflict: ['ask', 'rename', 'overwrite', 'skip'].includes(stored.fileConflict) ? stored.fileConflict : 'ask',
        /** 允许对方不输密码直接“请求控制”（每次都要本机点允许） */
        allowRequest: Boolean(stored.allowRequest),
        /** 对方多久没有操作自动断开（分钟，0 = 不断开；仅完全控制） */
        idleMinutes: [0, 10, 30, 60].includes(stored.idleMinutes) ? stored.idleMinutes : 0,
        /** 单次远程最长时长（分钟，0 = 不限）：临时协助到点自动结束，提前 1 分钟提醒双方 */
        maxSessionMinutes: [0, 30, 60, 120].includes(stored.maxSessionMinutes) ? stored.maxSessionMinutes : 0,
        /** 被控期间临时隐藏桌面壁纸（画面更简单，省流量、更流畅；Windows） */
        hideWallpaper: Boolean(stored.hideWallpaper),
        /** 允许对方开启隐私屏（本机屏幕变黑，对方照常看） */
        allowPrivacy: stored.allowPrivacy !== false,
        /** 隐私屏上显示的文字 */
        privacyText: typeof stored.privacyText === 'string' ? stored.privacyText.slice(0, 60) : '',
        privacyLockInput: stored.privacyLockInput !== false, // 隐私屏期间锁定本机键鼠（默认开）
        /** 被控开始与结束时弹出系统通知 */
        notifyControlled: stored.notifyControlled !== false,
        notifyDevices: stored.notifyDevices !== false, // 我的设备上线 / 离线提醒
        /** 允许他人远程协助（关闭后只有“我的设备”能连接本机，参考 UU） */
        allowOthers: stored.allowOthers !== false,
        /** 自动录制传入会话（被远程时本机录下画面，便于事后查看，参考 RustDesk / ToDesk） */
        recordIncoming: Boolean(stored.recordIncoming),
        /** 控制别人：远程结束后锁定对方电脑（参考 RustDesk） */
        ctlLockOnEnd: Boolean(stored.ctlLockOnEnd),
        /** 控制别人：远程期间保持本机屏幕常亮 */
        ctlKeepAwake: stored.ctlKeepAwake !== false,
        /** 远程结束后请求写备注 */
        ctlAskNote: stored.ctlAskNote !== false,
        /** 在对方的远程画面上加水印（对方名称、设备码与时间） */
        watermark: Boolean(stored.watermark),
        /** 被控提示条位置 */
        /** 被控提示条位置：右侧中间（默认，避开窗口标题栏和对方的工具条）/ 顶部居中 / 右上角 / 右下角 */
        barPlace: ['right', 'top', 'top-right', 'bottom-right'].includes(stored.barPlace) ? stored.barPlace : 'right',
        /** 临时密码样式：字母数字 / 纯数字 */
        tempPasswordStyle: ['digits', 'strong'].includes(stored.tempPasswordStyle) ? stored.tempPasswordStyle : 'mixed',
        /** 剪贴板同步方向：双向 / 只接收对方的 / 只发给对方 */
        clipboardMode: ['both', 'receive', 'send'].includes(stored.clipboardMode) ? stored.clipboardMode : 'both',
        // —— 控制 ——
        ctlPreset: ['saver', 'smooth', 'balanced', 'quality', 'ultra'].includes(stored.ctlPreset) ? stored.ctlPreset : 'balanced',
        ctlAudio: Boolean(stored.ctlAudio),
        ctlFit: stored.ctlFit === 'fill' ? 'fill' : 'contain',
        ctlStats: stored.ctlStats !== false,
        ctlMaximize: Boolean(stored.ctlMaximize),
        /** 用固定密码连上别人后记住密码（加密保存，下次一键连接；临时密码不记） */
        savePasswords: Boolean(stored.savePasswords),
        /** 每次远程自动录制画面（会员） */
        ctlAutoRecord: Boolean(stored.ctlAutoRecord),
        /** 自备中继服务器（TURN）：地址与用户名；密码单独存在加密存储 */
        customTurnUrl: typeof stored.customTurnUrl === 'string' && TURN_URL.test(stored.customTurnUrl) ? stored.customTurnUrl : '',
        customTurnUser: typeof stored.customTurnUser === 'string' ? stored.customTurnUser.slice(0, 200) : '',
        /** 用户手动填写的信令地址；留空使用内置正式地址（不保存默认值，避免版本更新后仍连旧地址） */
        customSignalUrl: typeof stored.customSignalUrl === 'string' && /^wss:\/\/\S+$/.test(stored.customSignalUrl) ? stored.customSignalUrl : ''
    };
}

export const settings = reactive(load());

/** 当前使用的信令地址 */
export function signalUrl() {
    return settings.customSignalUrl || DEFAULT_SIGNAL_URL;
}

/** 剪贴板：本机是否把复制的内容发给对方 / 是否接收对方复制的内容 */
export const clipboardCanSend = () => settings.clipboardSync && settings.clipboardMode !== 'receive';
export const clipboardCanReceive = () => settings.clipboardSync && settings.clipboardMode !== 'send';

/** 当前文件接收目录 */
export function receiveDir() {
    if (settings.receiveDir) return settings.receiveDir;
    try {
        return svc ? svc.files.defaultDir() : '';
    } catch {
        return '';
    }
}

export function displayName() {
    return settings.deviceName.trim() || deviceName();
}

let timer = null;
let applyingPull = false;
let localWriteWarned = false;
let pendingSave = null;
/** 设置保存失败时的提示（主界面注册） */
let settingsWarn = null;
export function onSettingsWarn(fn) {
    settingsWarn = fn;
}
watch(
    settings,
    () => {
        if (applyingPull) return void (applyingPull = false); // 刚从其他电脑同步过来：不写回（否则两台电脑来回同步）
        clearTimeout(timer);
        timer = setTimeout((pendingSave = () => {
            const all = JSON.parse(JSON.stringify(settings));
            const own = {};
            for (const k of LOCAL_FIELDS) (own[k] = all[k]), delete all[k];
            for (const k of LOCAL_POLICY) own[k] = all[k]; // 同步存储里也保留一份（给旧版本用），本机以本地文件为准
            db.set(KEY, all);
            lastSyncedRaw = JSON.stringify(db.get(KEY) || {});
            timer = null;
            try {
                local.write(LOCAL_FILE, own);
                localWriteWarned = false;
            } catch {
                // 写不进去（被杀毒软件占用等）：本次运行内仍有效，提示一次
                if (!localWriteWarned) settingsWarn?.('这台电脑的部分设置没能保存（文件被占用），重启后可能恢复原样');
                localWriteWarned = true;
            }
        }), 200);
    },
    { deep: true }
);
// 插件窗口马上关闭：200 毫秒的合并保存来不及执行，立即存
globalThis.addEventListener?.('pagehide', () => {
    if (!timer) return;
    clearTimeout(timer);
    pendingSave?.();
});
// 其他电脑改了设置并同步过来：重新读取（本机专属的设备名、接收目录不受影响）
let lastSyncedRaw = JSON.stringify(db.get(KEY) || {});
onDbPull(() => {
    const raw = JSON.stringify(db.get(KEY) || {});
    if (raw === lastSyncedRaw) return; // 设置本身没被别的电脑改过（是地址簿等其他数据在同步）：不碰，免得冲掉正在输入的内容
    lastSyncedRaw = raw;
    if (timer) return; // 本机还有没存盘的修改：以本机为准（稍后存盘覆盖）
    const next = load();
    if (JSON.stringify(next) === JSON.stringify(settings)) return; // 没变化：不触发监听（否则标记残留，吞掉下一次真正的修改）
    applyingPull = true;
    Object.assign(settings, next);
});
