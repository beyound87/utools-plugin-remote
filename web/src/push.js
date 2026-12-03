// 手机提醒（Web Push）：在这台手机上订阅推送，凭电脑给的一次性口令绑定到那台电脑。
// 推送本身不带内容；收到后 Service Worker 凭订阅编号向信令服务取事件文字（见 public/sw.js）。
import { signalUrl } from './store.js';

const PUSH_CACHE = 'uremote-push'; // 与 sw.js 共用：记录信令服务地址与已绑定的设备码
const httpBase = () => signalUrl().replace(/^wss:/i, 'https:').replace(/\/+$/, '');

export const pushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function keyBytes(b64) {
    const s = b64.replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(s + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
}

/** 已绑定的电脑：[{ code, name, id, secret }] */
export async function boundDevices() {
    try {
        const res = await (await caches.open(PUSH_CACHE)).match('/__push');
        return res ? (await res.json()).items || [] : [];
    } catch {
        return [];
    }
}
async function saveDevices(items) {
    await (await caches.open(PUSH_CACHE)).put('/__push', new Response(JSON.stringify({ base: httpBase(), items }), { headers: { 'Content-Type': 'application/json' } }));
}
/** 绑定前查看是哪台电脑（防止扫了别人的二维码） */
export async function pushInfo(code, token) {
    try {
        return await (await fetch(`${httpBase()}/push/info?code=${code}&token=${encodeURIComponent(token)}`)).json();
    } catch {
        return { ok: false, error: '网络错误' };
    }
}
/** 手机端解绑某台电脑 */
export async function unbindPush(code) {
    const items = await boundDevices();
    const item = items.find((x) => x.code === code);
    if (item) await fetch(`${httpBase()}/push/unbind`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ code, id: item.id, secret: item.secret }) }).catch(() => {});
    await saveDevices(items.filter((x) => x.code !== code));
}

/** 绑定：请求通知权限 → 订阅推送 → 把订阅交给信令服务（口令一次有效）。返回 { ok, name, error } */
export async function bindPush(code, token) {
    if (!pushSupported()) return { ok: false, error: '这个浏览器不支持推送通知（苹果手机请先把本页“添加到主屏幕”，再从主屏幕打开）' };
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return { ok: false, error: '没有允许通知：请在浏览器设置里允许本网站发送通知后再试' };
    const reg = await navigator.serviceWorker.ready;
    const { key } = await (await fetch(`${httpBase()}/push/key`)).json();
    if (!key) return { ok: false, error: '服务器还没有开启手机提醒' };
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
    // text/plain：避免跨域预检
    const res = await fetch(`${httpBase()}/push/bind`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ code, token, endpoint: sub.endpoint }) });
    const data = await res.json().catch(() => ({ ok: false, error: '绑定失败' }));
    if (data.ok) {
        const items = [{ code, name: data.name || '', id: data.id, secret: data.secret }, ...(await boundDevices()).filter((x) => x.code !== code)].slice(0, 20);
        await saveDevices(items);
    }
    return data;
}
