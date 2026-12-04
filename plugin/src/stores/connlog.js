// 连接记录、信任设备、黑名单（只保存在本机，不随账号同步）
import { reactive } from 'vue';
import { local } from '@/platform';
import { isDeviceCode } from '@uremote/shared/identity';
import { isPrivateIp } from '@uremote/shared/ipallow';

const FILE = 'connlog.json';
const MAX_LOG = 200;
const MAX_LIST = 100;

let loadFailed = false; // 读取失败（文件被占用等）时不写回，避免清空信任与黑名单
function load() {
    let data = {};
    try {
        data = local.read(FILE) || {};
    } catch (error) {
        // 已损坏（读得到但不是有效数据）：只能从空白开始，但要能继续保存；被占用（杀毒软件等）：先不写回，稍后重读
        if (/已损坏/.test(error?.message || '')) data = {};
        else {
            loadFailed = true;
            setTimeout(retryLoad, 3000);
        }
    }
    const clean = (list) => (Array.isArray(list) ? list.filter((item) => item && isDeviceCode(item.code)).slice(0, MAX_LIST) : []);
    return {
        log: Array.isArray(data.log) ? data.log.slice(0, MAX_LOG) : [],
        trusted: clean(data.trusted),
        blocked: clean(data.blocked),
        // 只按 IP 拉黑（没带设备身份的陌生来电）：[{ ip, at }]，7 天后自动失效
        blockedIps: Array.isArray(data.blockedIps) ? data.blockedIps.filter((x) => x && typeof x.ip === 'string' && x.ip.length <= 45 && Number.isFinite(x.at)).slice(0, MAX_LIST) : []
    };
}

export const connlog = reactive(load());
/** 启动时文件被占用：重读一次，把这段时间里新增的记录、信任、拉黑合并进去 */
function retryLoad() {
    loadFailed = false;
    const disk = load();
    if (loadFailed) return; // 仍被占用：load 里会再排一次
    const merge = (a, b, key) => [...a, ...b.filter((x) => !a.some((y) => y[key] === x[key]))].slice(0, MAX_LIST);
    connlog.log = [...connlog.log, ...disk.log].slice(0, MAX_LOG);
    connlog.trusted = merge(connlog.trusted, disk.trusted, 'code');
    connlog.blocked = merge(connlog.blocked, disk.blocked, 'code');
    connlog.blockedIps = merge(connlog.blockedIps, disk.blockedIps, 'ip');
    save();
}

function save() {
    if (loadFailed) return;
    try {
        local.write(FILE, { log: connlog.log, trusted: connlog.trusted, blocked: connlog.blocked, blockedIps: connlog.blockedIps });
    } catch {
        /* 本机存储不可用时只保留在内存 */
    }
}

const ROUTE_NAMES = { lan: '局域网', direct: '直连', relay: '中继' };

/** 结束原因 → 记录中的结果 */
/** 远程结束原因（已建立的远程） */
const END_TEXT = {
    peer: '对方结束',
    local: '本机结束',
    exit: '插件退出，已断开',
    closed: '连接通道关闭',
    network: '网络中断',
    idle: '空闲自动断开',
    'time-limit': '到达设置的最长时长，自动结束',
    'relay-idle': '中继下长时间无操作自动断开',
    restart: '对方重启电脑',
    'broadcast-end': '演示结束',
    revoked: '共享已吊销或到期',
    replaced: '对方掉线后已重新连上'
};
const RESULT = {
    'bad-password': '密码错误',
    locked: '错误次数过多被锁定',
    denied: '已拒绝',
    'auth-timeout': '未完成验证',
    blocked: '黑名单拦截',
    'capture-failed': '屏幕采集失败',
    'no-password': '未设置密码',
    idle: '空闲自动断开',
    'not-trusted': '非信任设备，已拒绝',
    'others-off': '已关闭“允许他人远程协助”，已拒绝',
    'ip-not-allowed': 'IP 不在允许列表，已拒绝',
    'relay-idle': '中继空闲自动断开',
    'connect-timeout': '连接超时'
};

/**
 * @param {{from?: string, name?: string, ip?: string, loc?: string, mode?: string, kind?: string, startedAt?: number, reason?: string}} entry
 */
export function addLog(entry) {
    const accepted = Boolean(entry.mode);
    const last = connlog.log[0];
    const result = accepted ? (entry.mode === 'view' ? '仅查看' : '完全控制') : RESULT[entry.reason] || '未建立连接';
    if (!accepted && last && !last.accepted && last.result === result && last.ip === String(entry.ip || '') && last.from === (isDeviceCode(entry.from) ? entry.from : '') && Date.now() - last.at < 60000) {
        last.count = (last.count || 1) + 1;
        last.at = Date.now();
        save();
        return;
    }
    connlog.log.unshift({
        at: Date.now(),
        from: isDeviceCode(entry.from) ? entry.from : '',
        name: String(entry.name || '').slice(0, 40),
        ip: String(entry.ip || '').slice(0, 45),
        loc: String(entry.loc || '').slice(0, 80),
        fp: typeof entry.fp === 'string' ? entry.fp.slice(0, 32) : '',
        route: Array.isArray(entry.routes) ? entry.routes.map((r) => ROUTE_NAMES[r] || r).join(' → ').slice(0, 40) : '',
        result: accepted ? (entry.mode === 'view' ? '仅查看' : '完全控制') : RESULT[entry.reason] || '未建立连接',
        accepted,
        kind: entry.kind || '',
        broadcast: Boolean(entry.broadcast),
        end: accepted ? END_TEXT[entry.reason] || '' : '',
        share: String(entry.share || '').slice(0, 30), // 通过哪个共享密码连接
        seconds: accepted && entry.startedAt ? Math.round((Date.now() - entry.startedAt) / 1000) : 0,
        acts: String(entry.acts || '').slice(0, 120) // 这次做了什么（传文件、命令行、结束进程等）
    });
    connlog.log.splice(MAX_LOG);
    save();
}

export function clearLog() {
    connlog.log = [];
    save();
}

/** 信任需设备码与公钥指纹都一致（旧记录没有指纹时只比设备码） */
export const isTrusted = (code, fp) => connlog.trusted.some((item) => item.code === code && (!item.fp || item.fp === fp));
// 拉黑同时记下对方当时的公网 IP（7 天内有效，IP 会变、也可能是公司共用出口）：换个设备码也连不进来
const IP_BLOCK_MS = 7 * 86400000;
export const isBlocked = (code, ip = '') =>
    connlog.blocked.some((item) => item.code === code || (ip && item.ip === ip && Date.now() - item.at < IP_BLOCK_MS)) || Boolean(ip && connlog.blockedIps.some((x) => x.ip === ip && Date.now() - x.at < IP_BLOCK_MS));
/** 只按 IP 拉黑（7 天）：用于没带设备身份的陌生来电 */
export function blockIp(ip) {
    if (typeof ip !== 'string' || !ip || ip.length > 45 || isPrivateIp(ip)) return;
    connlog.blockedIps = [{ ip, at: Date.now() }, ...connlog.blockedIps.filter((x) => x.ip !== ip && Date.now() - x.at < IP_BLOCK_MS)].slice(0, MAX_LIST);
    save();
}
export function unblockIp(ip) {
    connlog.blockedIps = connlog.blockedIps.filter((x) => x.ip !== ip);
    save();
}

function upsert(list, code, name, fp) {
    const rest = list.filter((item) => item.code !== code);
    return [{ code, name: String(name || '').slice(0, 40), fp: typeof fp === 'string' ? fp.slice(0, 32) : '', at: Date.now() }, ...rest].slice(0, MAX_LIST);
}

/** 信任：以后这台设备用临时密码连接时不再弹窗确认（仍需密码正确） */
export function trustDevice(code, name, fp) {
    if (!isDeviceCode(code)) return;
    connlog.trusted = upsert(connlog.trusted, code, name, fp);
    connlog.blocked = connlog.blocked.filter((item) => item.code !== code);
    save();
}

export function untrustDevice(code) {
    connlog.trusted = connlog.trusted.filter((item) => item.code !== code);
    save();
}

/** 拉黑：这台设备的连接请求直接拒绝 */
export function blockDevice(code, name, fp, ip = '') {
    if (!isDeviceCode(code)) return;
    connlog.blocked = upsert(connlog.blocked, code, name, fp);
    const cleanIp = typeof ip === 'string' && ip.length <= 45 && !isPrivateIp(ip) ? ip : '';
    if (cleanIp) connlog.blocked[0].ip = cleanIp;
    connlog.trusted = connlog.trusted.filter((item) => item.code !== code);
    save();
}

export function unblockDevice(code) {
    connlog.blocked = connlog.blocked.filter((item) => item.code !== code);
    save();
}
