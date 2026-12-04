// 我的设备：同一 uTools 账号下的电脑互相列出（经 uTools 同步数据库），显示在线状态，可一键连接与请求协助。
//   设备登记：每台电脑只写自己的文档 ur.dev.<设备码>，内容变化时才写（同步库不存高频运行数据）
//   在线状态：信令服务 /presence，插件窗口可见时每 60 秒刷新
//   账号密钥：uTools 加密存储 ur.account.key，用于“我的设备”之间免密连接（被控端需显式开启）与协助请求
import { reactive, watch } from 'vue';
import { t } from '@uremote/shared/i18n';
import { ut, local, onDbPull } from '@/platform';
import { isGroupKey, newGroupKey, groupIds, accountHash } from '@uremote/shared/group';
import { recent } from '@/stores/recent';
import { book } from '@/stores/addressbook';
import { settings, signalUrl, displayName } from '@/stores/settings';
import { device } from '@/stores/device';
import { isDeviceCode } from '@uremote/shared/identity';
import { magicPacket, normalizeMac, subnetOf } from '@uremote/shared/wol';

const PREFIX = 'ur.dev.';
const KEY_NAME = 'ur.account.key';
const POLL_MS = 180000; // 兜底轮询（我的设备上下线有服务器推送；最近连接 / 地址簿的在线状态 3 分钟一刷），窗口切回可见时立即刷新
const HELP_TTL_MS = 10 * 60 * 1000;

export const myDevices = reactive({
    list: [], // { code, name, os, trust, online, lan, paired }
    acct: '', // 本机 uTools 账号摘要（连接时判断是否同一账号）
    helpRequests: [], // { code, name, at } 别的设备发来的协助请求
    helpOpenUntil: 0, // 本机发出协助请求后，允许“我的设备”用账号密钥连接（需确认）的截止时间
    keyReady: false
});

function osName() {
    try {
        return ut?.isMacOS?.() ? 'macOS' : ut?.isLinux?.() ? 'Linux' : 'Windows';
    } catch {
        return '';
    }
}

// ---------- 同步数据库 ----------
function allDocs() {
    try {
        return ut?.db?.allDocs ? ut.db.allDocs(PREFIX) || [] : [];
    } catch {
        return [];
    }
}

function sanitize(doc) {
    const data = doc && doc.data;
    if (!data || !isDeviceCode(data.code)) return null;
    const nets = Array.isArray(data.nets) ? data.nets.filter((n) => n && normalizeMac(n.mac) && typeof n.subnet === 'string' && typeof n.broadcast === 'string').slice(0, 4) : [];
    return { code: data.code, name: typeof data.name === 'string' ? data.name.slice(0, 40) : '', os: typeof data.os === 'string' ? data.os.slice(0, 20) : '', trust: Boolean(data.trust), nets };
}

/** 本机所在网段与网卡 MAC（用于远程开机） */
function localNets() {
    try {
        return (ut && window.services?.lan?.interfaces ? window.services.lan.interfaces() : [])
            .map((n) => ({ mac: normalizeMac(n.mac), ...(subnetOf(n.address, n.netmask) || {}) }))
            .filter((n) => n.mac && n.subnet);
    } catch {
        return [];
    }
}

function sendMagic(target) {
    const packet = magicPacket(target.nets[0].mac);
    let sent = 0;
    for (const net of target.nets) sent += window.services.lan.wake(magicPacket(net.mac), [net.broadcast]);
    return sent > 0 && packet.length === 102;
}

/**
 * 远程开机：本机与目标在同一网段时直接发魔术包；否则请同网段在线的“我的设备”代发。
 * @returns {'sent'|'relayed'|'no-mac'|'no-helper'}
 */
export function wakeDevice(code) {
    const target = allDocs().map(sanitize).find((d) => d && d.code === code);
    if (!target || !target.nets.length) return 'no-mac';
    const targetSubnets = new Set(target.nets.map((n) => n.subnet));
    if (localNets().some((n) => targetSubnets.has(n.subnet))) {
        sendMagic(target);
        return 'sent';
    }
    const helper = myDevices.list.find((d) => d.online && d.code !== code && d.nets?.some((n) => targetSubnets.has(n.subnet)));
    if (!helper || !sendSignal) return 'no-helper';
    sendSignal({ type: 'wake', to: helper.code, target: code });
    return 'relayed';
}

/** 代发：只接受我的设备的请求，只唤醒我的设备里登记过、且与本机同网段的电脑 */
export function onWakeSignal(message) {
    if (message.type !== 'wake-request' || !isMyDevice(message.from) || !isDeviceCode(message.target)) return;
    const target = allDocs().map(sanitize).find((d) => d && d.code === message.target);
    if (!target || !target.nets.length) return;
    const mine = new Set(localNets().map((n) => n.subnet));
    if (!target.nets.some((n) => mine.has(n.subnet))) return;
    try {
        sendMagic(target);
    } catch {
        /* 忽略 */
    }
}

/** 登记本机（内容变化才写入） */
let registeredCode = '';
function registerSelf() {
    if (!ut?.db || !device.code) return;
    const id = PREFIX + device.code;
    // 更换了设备码：删除旧设备码的登记
    if (registeredCode && registeredCode !== device.code) {
        try {
            const old = ut.db.get(PREFIX + registeredCode);
            if (old) ut.db.remove(old);
        } catch {
            /* 忽略 */
        }
    }
    registeredCode = device.code;
    const data = { code: device.code, name: displayName(), os: osName(), trust: Boolean(device.trust), nets: localNets() };
    try {
        const existing = ut.db.get(id);
        if (existing && JSON.stringify(existing.data) === JSON.stringify(data)) return;
        ut.db.put(existing ? { _id: id, _rev: existing._rev, data } : { _id: id, data });
    } catch {
        /* 同步库不可用时忽略 */
    }
}

/** 删除一台不再使用的设备的登记 */
export function forgetDevice(code) {
    try {
        const doc = ut?.db?.get(PREFIX + code);
        if (doc) ut.db.remove(doc);
    } catch {
        /* 忽略 */
    }
    refreshList();
}

export function isMyDevice(code) {
    return allDocs().some((doc) => sanitize(doc)?.code === code);
}

// ---------- 我的设备分组（不需要 uTools 会员）----------
// uTools 的数据同步需要会员；分组经信令服务登记，连接过并“加入我的设备”的电脑互相列出
const GROUP_FILE = 'groups.json';
const MAX_GROUPS = 5;
const groupMembers = new Map(); // 分组编号 → [{ code, name, os, online }]
let groups = []; // [{ key, group, token }]
function loadGroups() {
    let saved = [];
    let unreadable = false;
    try {
        saved = (local.read(GROUP_FILE) || {}).keys || [];
    } catch {
        unreadable = true; // 被占用 / 损坏：这次只用临时分组，不写回（否则覆盖掉已加入的分组，再也找不回）
    }
    const keys = saved.filter(isGroupKey).slice(0, MAX_GROUPS);
    if (!keys.length && unreadable) return [newGroupKey()];
    if (!keys.length) {
        keys.push(newGroupKey()); // 本机自己的分组
        try {
            local.write(GROUP_FILE, { keys });
        } catch {
            /* 忽略 */
        }
    }
    return keys;
}
async function ensureGroups() {
    if (groups.length) return groups;
    groups = await Promise.all(loadGroups().map(async (key) => ({ key, ...(await groupIds(key)) })));
    return groups;
}
/** 同步取主分组密钥（启动时已加载） */
export function groupKeyNow() {
    return groups[0]?.key || '';
}
/** 本机的主分组密钥（发给要加入“我的设备”的电脑） */
export async function primaryGroupKey() {
    return (await ensureGroups())[0]?.key || '';
}
/** 加入别的电脑发来的分组（连接成功后对方发来） */
export async function joinGroup(key) {
    if (!isGroupKey(key)) return false;
    await ensureGroups();
    if (groups.some((g) => g.key === key)) return true;
    const entry = { key, ...(await groupIds(key)) };
    groups = [groups[0], entry, ...groups.slice(1)].filter(Boolean).slice(0, MAX_GROUPS);
    try {
        local.write(GROUP_FILE, { keys: groups.map((g) => g.key) });
    } catch {
        /* 忽略 */
    }
    sendJoin(entry);
    setTimeout(refreshPresence, 1500);
    return true;
}
function sendJoin(g) {
    sendSignal?.({ type: 'group-join', group: g.group, token: g.token, name: displayName(), os: osName() });
}
/** 退出所有分组并换一个新的分组密钥（本机从别人的设备列表里消失，自己的列表也清空） */
export async function resetGroups() {
    for (const g of await ensureGroups()) sendSignal?.({ type: 'group-leave', group: g.group, token: g.token });
    groupMembers.clear();
    const key = newGroupKey();
    groups = [{ key, ...(await groupIds(key)) }];
    try {
        local.write(GROUP_FILE, { keys: [key] });
    } catch {
        /* 忽略 */
    }
    sendJoin(groups[0]);
    refreshList();
}
export function pairedCount() {
    return groupDevices().size;
}
/** 本机连上信令服务后登记到所有分组 */
export async function onDeviceOnline() {
    for (const g of await ensureGroups()) sendJoin(g);
    setTimeout(refreshPresence, 1500);
}
export function onGroupSignal(message) {
    if (message.type !== 'group-list' || !message.ok || !Array.isArray(message.members)) return;
    if (!groups.some((g) => g.group === message.group)) return;
    groupMembers.set(message.group, message.members.filter((m) => m && isDeviceCode(m.code)).slice(0, 60).map((m) => ({ code: m.code, name: typeof m.name === 'string' ? m.name.slice(0, 40) : '', os: typeof m.os === 'string' ? m.os.slice(0, 20) : '', online: m.online === true })));
    refreshList();
}
// 组内设备上下线（信令服务推送）：立即更新在线状态；开了提醒时弹系统通知。
// 掉线等一分钟再提醒，期间又上线视为网络抖动，两条都不发
const OFFLINE_GRACE_MS = 60000;
const offlineTimers = new Map();
let presenceReady = false; // 首次查到在线状态前不提醒（启动时状态未知，避免误报“已上线”）
function presenceNotify(text) {
    if (!settings.notifyDevices || !presenceReady) return;
    try {
        ut?.showNotification?.(t(text));
    } catch {
        /* 忽略 */
    }
}
export function onGroupPresence(message) {
    if (message.type !== 'group-presence' || !isDeviceCode(message.code) || message.code === device.code || typeof message.online !== 'boolean') return;
    if (!groupDevices().has(message.code)) return; // 只认本机分组里的设备
    const item = myDevices.list.find((d) => d.code === message.code);
    const wasOnline = item?.online;
    for (const list of groupMembers.values()) for (const m of list) if (m.code === message.code) m.online = message.online;
    if (item) item.online = message.online;
    refreshList();
    const name = item?.name || message.name || message.code;
    if (message.online) {
        if (offlineTimers.has(message.code)) {
            clearTimeout(offlineTimers.get(message.code));
            offlineTimers.delete(message.code);
        } else if (wasOnline === false) presenceNotify(`我的设备「${name}」已上线，可以连接了`);
    } else if (wasOnline && !offlineTimers.has(message.code)) {
        offlineTimers.set(message.code, setTimeout(() => {
            offlineTimers.delete(message.code);
            if (myDevices.list.find((d) => d.code === message.code)?.online === false) presenceNotify(`我的设备「${name}」已离线`);
        }, OFFLINE_GRACE_MS));
    }
}

function groupDevices() {
    const out = new Map();
    for (const list of groupMembers.values()) for (const m of list) if (m.code !== device.code && !out.has(m.code)) out.set(m.code, m);
    return out;
}

function refreshList(onlineMap = null) {
    const known = new Map(myDevices.list.map((item) => [item.code, item]));
    const paired = groupDevices();
    const synced = allDocs()
        .map(sanitize)
        .filter((item) => item && item.code !== device.code)
        .map((item) => ({ ...item, online: onlineMap ? Boolean(onlineMap[item.code]) : Boolean(known.get(item.code)?.online || paired.get(item.code)?.online) }));
    // 分组里的电脑（没开 uTools 会员同步也能看到）
    const extra = [...paired.values()].filter((m) => !synced.some((d) => d.code === m.code)).map((m) => ({ code: m.code, name: m.name, os: m.os, trust: false, nets: [], online: m.online, paired: true }));
    myDevices.list = [...synced, ...extra]
        .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, 'zh-CN'));
}

async function presence(codes) {
    if (!codes.length) return null;
    try {
        const base = signalUrl().replace(/^ws/i, 'http').replace(/\/+$/, '');
        const res = await fetch(`${base}/presence?codes=${codes.join(',')}`, { cache: 'no-store' });
        return res.ok ? (await res.json()).online || {} : null;
    } catch {
        return null; // 网络不可用时保留上次状态
    }
}

async function refreshPresence() {
    refreshList();
    for (const g of groups) sendSignal?.({ type: 'group-list', group: g.group });
    const codes = myDevices.list.map((item) => item.code).slice(0, 20);
    const online = await presence(codes);
    if (online) refreshList(online);
    if (online || !codes.length) presenceReady = true;
    // 最近连接里的其他电脑也显示在线状态
    // 最近连接与地址簿里的其他电脑也显示在线状态
    const others = [...new Set([...recent.list.map((r) => r.code), ...book.items.map((b) => b.code)])].filter((c) => isDeviceCode(c) && !codes.includes(c)).slice(0, 40);
    let more = null;
    for (let i = 0; i < others.length; i += 20) {
        const part = await presence(others.slice(i, i + 20)); // 信令服务每次最多查 20 个
        if (part) more = { ...(more || {}), ...part };
    }
    if (online || more) recent.online = { ...recent.online, ...(online || {}), ...(more || {}) };
}

// ---------- 账号密钥 ----------
function readKey() {
    try {
        const value = ut?.dbCryptoStorage?.getItem(KEY_NAME);
        return typeof value === 'string' && value.length >= 32 ? value : '';
    } catch {
        return '';
    }
}

/** 取得账号密钥；没有则生成（经 uTools 加密存储同步到同账号的其他电脑） */
export function accountKey(create = false) {
    let key = readKey();
    if (!key && create && ut?.dbCryptoStorage) {
        const bytes = new Uint8Array(32);
        crypto.getRandomValues(bytes);
        key = btoa(String.fromCharCode(...bytes)).replace(/\+/g, 'A').replace(/\//g, 'B').replace(/=+$/, '');
        try {
            ut.dbCryptoStorage.setItem(KEY_NAME, key);
        } catch {
            return '';
        }
    }
    myDevices.keyReady = Boolean(key);
    return key;
}

// ---------- 协助 ----------
let sendSignal = null;

/** 向我的另一台设备请求协助：对方会收到通知，可直接连过来（本机仍会弹窗确认） */
export function requestHelp(code) {
    if (!sendSignal || !accountKey(true)) return false;
    myDevices.helpOpenUntil = Date.now() + HELP_TTL_MS;
    sendSignal({ type: 'help', to: code });
    return true;
}

/** 信令消息：协助请求只接受同账号设备（同步库里登记过）发来的 */
export function onHelpSignal(message) {
    if (message.type !== 'help-request' || !isDeviceCode(message.from) || !isMyDevice(message.from)) return;
    const record = myDevices.list.find((item) => item.code === message.from);
    const name = record?.name || message.name || message.from;
    myDevices.helpRequests = [{ code: message.from, name, at: Date.now() }, ...myDevices.helpRequests.filter((r) => r.code !== message.from)].slice(0, 5);
    try {
        ut?.showNotification?.(t('{name} 请求你远程协助，打开 uRemote 即可连接', { name }));
    } catch {
        /* 忽略 */
    }
}

export function dismissHelp(code) {
    myDevices.helpRequests = myDevices.helpRequests.filter((r) => r.code !== code);
}

// ---------- 启动 ----------
let timer = null;

let started = false;
export function startMyDevices(send) {
    sendSignal = send;
    if (started) return; // 重新连接信令时只更新发送函数，监听只注册一次
    started = true;
    try {
        accountHash(ut?.getUser?.()).then((h) => (myDevices.acct = h)).catch(() => {});
    } catch {
        /* 未登录 uTools */
    }
    ensureGroups().catch(() => {});
    accountKey(Boolean(device.trust));
    watch(() => [device.code, displayName(), device.trust], () => {
        if (device.trust) accountKey(true);
        registerSelf();
        refreshList();
    }, { immediate: true });
    const tick = () => {
        if (document.visibilityState === 'visible') refreshPresence();
    };
    tick();
    clearInterval(timer);
    timer = setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    onDbPull(() => refreshList()); // 其他电脑的登记同步过来时刷新
}

export function refreshMyDevices() {
    return refreshPresence();
}
