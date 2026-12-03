// 最近连接（随 uTools 账号同步，只保存设备码、备注与时间，不保存密码）
import { reactive } from 'vue';
import { db, onDbPull } from '@/platform';
import { normalizeDeviceCode } from '@uremote/shared/identity';

const KEY = 'ur.recent';
const MAX = 30;

// 每台电脑的累计连接统计：次数、时长（秒）、接收流量、其中走中继的流量（字节）
function cleanStats(s) {
    const n = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
    return s && typeof s === 'object' ? { count: n(s.count), seconds: n(s.seconds), bytes: n(s.bytes), relayBytes: n(s.relayBytes), month: typeof s.month === 'string' ? s.month.slice(0, 7) : '', monthRelay: n(s.monthRelay) } : null;
}
const monthNow = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; // 本地月份（与用户看到的月初一致）
};

function load() {
    const list = db.get(KEY);
    return Array.isArray(list)
        ? list.filter((item) => item && normalizeDeviceCode(item.code)).slice(0, MAX).map((item) => ({
              code: normalizeDeviceCode(item.code),
              name: typeof item.name === 'string' ? item.name.slice(0, 40) : '',
              lastAt: Number(item.lastAt) || 0,
              note: typeof item.note === 'string' ? item.note.slice(0, 200) : '',
              stats: cleanStats(item.stats),
              perms: item.perms && typeof item.perms === 'object' ? item.perms : undefined
          }))
        : [];
}

export const recent = reactive({ list: load(), online: {} }); // online：最近连接的电脑是否在线（不保存）
onDbPull(() => (recent.list = load())); // 其他电脑同步过来：重新读取，免得用旧列表覆盖

function save() {
    db.set(KEY, recent.list.slice(0, MAX));
}

export function touchRecent(code, name) {
    const index = recent.list.findIndex((item) => item.code === code);
    const existing = index >= 0 ? recent.list.splice(index, 1)[0] : { code, name: '' };
    recent.list.unshift({ ...existing, name: name || existing.name, lastAt: Date.now() });
    if (recent.list.length > MAX) recent.list.length = MAX;
    save();
}

/** 记下这台电脑上次远程时对方给的权限（首页据此把对方没开的功能置灰，不用点进去才知道） */
export function setRecentPerms(code, perms) {
    const item = recent.list.find((entry) => entry.code === code);
    if (!item || !perms || typeof perms !== 'object') return;
    const keep = {};
    for (const k of ['input', 'files', 'browse', 'shell', 'tunnel']) if (typeof perms[k] === 'boolean') keep[k] = perms[k];
    if (JSON.stringify(item.perms || {}) === JSON.stringify(keep)) return;
    item.perms = keep;
    save();
}

/** 一次远程结束：累计到这台电脑的统计（本月中继流量单独记，跨月清零） */
export function addRecentStats(code, sum) {
    const item = recent.list.find((entry) => entry.code === code);
    if (!item) return;
    const ms = Number(sum.ms) || 0;
    const bytes = Number(sum.bytes) || 0;
    const relay = Math.min(bytes, Number(sum.relayBytes) || 0);
    if (ms <= 0 || ms > 7 * 86400000 || bytes < 0) return;
    const s = cleanStats(item.stats) || { count: 0, seconds: 0, bytes: 0, relayBytes: 0, month: '', monthRelay: 0 };
    const month = monthNow();
    item.stats = { count: s.count + 1, seconds: s.seconds + Math.round(ms / 1000), bytes: s.bytes + bytes, relayBytes: s.relayBytes + relay, month, monthRelay: (s.month === month ? s.monthRelay : 0) + relay };
    save();
}

export function renameRecent(code, name) {
    const item = recent.list.find((entry) => entry.code === code);
    if (item) {
        item.name = String(name || '').slice(0, 40);
        save();
    }
}

/** 会话备注：远程结束后填写，显示在最近连接中 */
export function setRecentNote(code, note) {
    const item = recent.list.find((entry) => entry.code === code);
    if (!item) return;
    item.note = String(note || '').trim().slice(0, 200);
    save();
}

export function removeRecent(code) {
    recent.list = recent.list.filter((item) => item.code !== code);
    save();
}
