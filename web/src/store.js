// 网页端本地数据：外观、最近连接（设备码、名称、收藏）、信令地址；用户勾选后才加密保存固定密码（见下方密码保管）
import { reactive, watch } from 'vue';
import { sanitizeAppearance } from '@uremote/shared/theme';
import { normalizeDeviceCode } from '@uremote/shared/identity';

const KEY = 'uremote.web';
export const DEFAULT_SIGNAL_URL = import.meta.env.VITE_SIGNAL_URL || 'ws://127.0.0.1:8787';

function load() {
    let stored = {};
    try {
        stored = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
    } catch {
        stored = {};
    }
    return {
        appearance: sanitizeAppearance(stored.appearance),
        recent: Array.isArray(stored.recent)
            ? stored.recent.filter((item) => item && normalizeDeviceCode(item.code)).slice(0, 20)
            : [],
        // 用户手动填写的信令地址；留空使用内置正式地址（不保存默认值，版本更新后自动用新地址）
        customSignalUrl: typeof stored.customSignalUrl === 'string' && /^wss:\/\/\S+$/.test(stored.customSignalUrl) ? stored.customSignalUrl : '',
        installHintDismissed: Boolean(stored.installHintDismissed),
        // 控制偏好
        ctlPreset: ['saver', 'smooth', 'balanced', 'quality', 'ultra'].includes(stored.ctlPreset) ? stored.ctlPreset : 'balanced',
        ctlAudio: stored.ctlAudio === true, // 连接后自动开启对方声音
        ctlClipboard: stored.ctlClipboard === true, // 切回本页时自动把复制的文字发给对方（浏览器会询问剪贴板权限）
        ctlFit: stored.ctlFit === 'fill' ? 'fill' : 'contain',
        ctlStats: stored.ctlStats !== false,
        // 用固定密码连上后记住密码（加密保存在本浏览器，默认关闭）
        rememberPasswords: stored.rememberPasswords === true,
        // 点过“不用记住”的设备（不再询问）
        rememberDeclined: Array.isArray(stored.rememberDeclined) ? stored.rememberDeclined.filter((c) => typeof c === 'string' && /^\d{9}$/.test(c)).slice(-100) : []
    };
}

export const store = reactive(load());

export function signalUrl() {
    // 只接受 wss:// 开头的自定义地址（与保存时的规则一致），否则用默认服务
    const custom = String(store.customSignalUrl || '').trim();
    return /^wss:\/\/\S+$/i.test(custom) ? custom : DEFAULT_SIGNAL_URL;
}

watch(
    store,
    () => {
        try {
            localStorage.setItem(KEY, JSON.stringify(store));
        } catch {
            /* 无痕模式等无法保存时忽略 */
        }
    },
    { deep: true }
);

/**
 * 网页端身份：首次连接时在浏览器本地生成，用于让对方识别“同一个浏览器”（信任 / 黑名单 / 连接记录）。
 * 只保存在本浏览器；清除网站数据后会变成新身份。
 */
const IDENTITY_KEY = 'uremote.identity';
export async function webIdentity() {
    try {
        const saved = JSON.parse(localStorage.getItem(IDENTITY_KEY) || 'null');
        if (saved && typeof saved.publicKey === 'string' && saved.privateJwk) return saved;
    } catch {
        /* 重新生成 */
    }
    try {
        const { generateIdentity } = await import('@uremote/shared/identity');
        const identity = await generateIdentity();
        localStorage.setItem(IDENTITY_KEY, JSON.stringify(identity));
        return identity;
    } catch {
        return null;
    }
}

export function webDeviceName() {
    const ua = navigator.userAgent;
    const os = /iphone/i.test(ua) ? 'iPhone' : /ipad/i.test(ua) ? 'iPad' : /android/i.test(ua) ? '安卓手机' : /mac/i.test(ua) ? 'Mac' : /windows/i.test(ua) ? 'Windows' : '';
    return `${os ? os + ' ' : ''}网页版`;
}

export function touchRecent(code, name = '') {
    const index = store.recent.findIndex((item) => item.code === code);
    const existing = index >= 0 ? store.recent.splice(index, 1)[0] : { code, name: '' };
    store.recent.unshift({ ...existing, name: name || existing.name, lastAt: Date.now() });
    store.recent = store.recent.slice(0, 20);
}

/** 收藏 / 取消收藏（收藏的排在最近连接最前面） */
export function toggleFav(code) {
    const item = store.recent.find((i) => i.code === code);
    if (item) item.fav = !item.fav;
}

// ---------- 密码保管：AES-GCM，密钥由浏览器生成且不可导出（存在 IndexedDB），本地只存密文 ----------
// 网页里的脚本也拿不到原始密钥，复制 localStorage 到别的浏览器无法解密
const VAULT_KEY = 'uremote.vault';
function readVault() {
    try {
        const v = JSON.parse(localStorage.getItem(VAULT_KEY) || '{}');
        return v && typeof v === 'object' ? v : {};
    } catch {
        return {};
    }
}
function writeVault(v) {
    try {
        localStorage.setItem(VAULT_KEY, JSON.stringify(v));
    } catch {
        /* 无法保存时忽略 */
    }
}
let keyPromise = null;
function vaultKey() {
    if (keyPromise) return keyPromise;
    keyPromise = new Promise((resolve, reject) => {
        const open = indexedDB.open('uremote', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('keys');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            const get = db.transaction('keys').objectStore('keys').get('vault');
            get.onerror = () => reject(get.error);
            get.onsuccess = async () => {
                if (get.result) return resolve(get.result);
                try {
                    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
                    const put = db.transaction('keys', 'readwrite').objectStore('keys').put(key, 'vault');
                    put.onsuccess = () => resolve(key);
                    put.onerror = () => reject(put.error);
                } catch (error) {
                    reject(error);
                }
            };
        };
    });
    keyPromise.catch(() => (keyPromise = null));
    return keyPromise;
}
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const vaultCodes = reactive(new Set(Object.keys(readVault()))); // 已记住密码的设备（界面据此显示）
export function hasSavedPassword(code) {
    return vaultCodes.has(code);
}
export async function savePassword(code, password) {
    if (!normalizeDeviceCode(code) || !password || password.length > 128) return;
    const key = await vaultKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(password)));
    const vault = readVault();
    vault[code] = { iv: b64(iv), data: b64(data) };
    writeVault(vault);
    vaultCodes.add(code);
}
export async function loadPassword(code) {
    const item = readVault()[code];
    if (!item) return '';
    let key;
    try {
        key = await vaultKey();
    } catch {
        return ''; // 数据库暂时打不开（iOS 从后台切回时常见）：这次手动输入，保存的密码保留
    }
    try {
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(item.iv) }, key, unb64(item.data));
        return new TextDecoder().decode(plain);
    } catch (error) {
        if (error?.name === 'OperationError') forgetPassword(code); // 解密失败：密钥已换（清过浏览器数据），密文已无用
        return '';
    }
}
export function forgetPassword(code) {
    const vault = readVault();
    delete vault[code];
    writeVault(vault);
    vaultCodes.delete(code);
}
export function forgetAllPasswords() {
    writeVault({});
    vaultCodes.clear();
}

export function renameRecent(code, name) {
    const item = store.recent.find((i) => i.code === code);
    if (item) item.name = String(name || '').trim().slice(0, 40);
}

// 设备桌面缩略图（只存在本浏览器）：远程时每分钟保存一张，首页卡片显示“上次画面”
const THUMB_KEY = 'uremote.thumbs';
function loadThumbs() {
    try {
        const data = JSON.parse(localStorage.getItem(THUMB_KEY) || '{}') || {};
        return Object.fromEntries(Object.entries(data).filter(([c, v]) => normalizeDeviceCode(c) && typeof v === 'string' && v.startsWith('data:image/jpeg;base64,')));
    } catch {
        return {};
    }
}
export const thumbs = reactive(loadThumbs());
export function saveThumb(code, img) {
    if (!normalizeDeviceCode(code) || typeof img !== 'string' || !img.startsWith('data:image/jpeg;base64,') || img.length > 80000) return;
    thumbs[code] = img;
    for (const c of Object.keys(thumbs)) if (!store.recent.some((r) => r.code === c)) delete thumbs[c]; // 只保留最近连接里的
    try {
        localStorage.setItem(THUMB_KEY, JSON.stringify(thumbs));
    } catch {
        /* 空间不足时不保存 */
    }
}

export function removeRecent(code) {
    store.recent = store.recent.filter((item) => item.code !== code);
    if (thumbs[code]) {
        delete thumbs[code]; // 移除设备时一并删掉它的桌面截图
        try {
            localStorage.setItem(THUMB_KEY, JSON.stringify(thumbs));
        } catch {
            /* 忽略 */
        }
    }
}
