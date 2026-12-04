// 消息协议：信令消息（经 Cloudflare 或局域网）与会话控制消息（经加密数据通道）。
// 所有入站消息先过这里：限制大小、白名单类型、基本字段校验，避免畸形数据进入业务逻辑。
import { isDeviceCode } from './identity.js';

export const PROTOCOL_VERSION = 1;
export const MAX_MESSAGE_BYTES = 64 * 1024; // SDP 一般 < 10 KB

/** 信令消息类型 */
export const SIGNAL_TYPES = new Set([
    'hello', // 服务端 → 设备：一次性挑战
    'register', // 设备 → 服务端：签名注册
    'registered', // 服务端 → 设备：注册结果
    'connect', // 控制端 → 服务端：请求连接某设备
    'incoming', // 服务端 → 被控端：有连接请求
    'offer', 'answer', 'ice', // WebRTC 协商，经服务端转发
    'reject', // 被控端拒绝 / 对方离线等
    'bye', // 结束协商
    'ice-servers', // 服务端 → 设备：STUN/TURN 配置
    'help', // 设备 → 服务端：向我的另一台设备请求协助（to）
    'help-request', // 服务端 → 设备：收到协助请求（from、name）
    'wake', // 设备 → 服务端：请同一局域网内的我的设备代为唤醒某台电脑（to = 代发设备，target = 要唤醒的设备）
    'wake-request', // 服务端 → 代发设备：from 请求唤醒 target
    'relay-revoke', // 被控端 → 服务端：该会话没通过验证，作废它拿到的中继凭证
    'relay-status', // 设备 → 服务端：查询本机本月中继用量；服务端 → 设备：回复
    'relay-quota', // 服务端 → 设备 / 控制端：中继额度已用完
    'group-join', 'group-leave', 'group-list', 'group-joined', 'group-presence', // 我的设备分组：登记、退出、查询成员、组内设备上下线
    'broadcast', // 被控端 → 服务端：开始 / 结束一对多演示（演示期间不限制同一 IP 的连接数，教室里观众常共用一个出口）
    'push-token', 'push-event', 'push-clear', // 手机提醒：申请绑定口令 / 发一条提醒 / 解绑全部（服务端回复 push-token / push-clear 附带已绑定数量）
    'ping', 'pong',
    'error'
]);

/** 会话控制消息类型（数据通道 control） */
export const CONTROL_TYPES = new Set([
    'auth-challenge', 'auth-answer', 'auth-result',
    'consent-wait', 'consent-result', 'totp-required', 'totp', 'totp-result',
    'session-ready', 'screens', 'select-screen', 'quality', 'stats', 'win-rects',
    'clipboard', 'key', 'text',
    'file-offer', 'file-accept', 'file-reject', 'file-done', 'file-cancel', 'file-hold',
    'chat', 'sysinfo-request', 'sysinfo', 'perf', 'cursor-mode', 'cursor-shape', 'audio',
    'fs-roots', 'fs-list', 'fs-get', 'fs-mkdir', 'fs-walk', 'fs-rename', 'fs-trash', 'fs-result',
    'cast', 'tier', 'privacy', 'power', 'video-pause', 'video-stall', 'net-changed', 'relay-quota', 'refresh', 'fps', 'draw', 'voice', 'resolution', 'camera', 'monitor', 'relay-tcp', 'pair', 'launch', 'bwcap', 'follow', 'switch-sides', 'screens-request', 'focus-window', 'peers', 'punch',
    'shell-open', 'shell-input', 'shell-interrupt', 'shell-close', 'shell-output', 'shell-exit', 'proc-list', 'proc-kill', 'proc-result',
    'bye', 'error'
]);

function sizeOf(text) {
    // UTF-8 字节数上界估计（中文 3 字节）
    return text.length * 3;
}

/**
 * 解析入站 JSON 消息。
 * @param {string} text
 * @param {Set<string>} allowedTypes
 * @returns {object|null} 校验失败返回 null
 */
export function parseMessage(text, allowedTypes) {
    if (typeof text !== 'string' || !text || sizeOf(text) > MAX_MESSAGE_BYTES * 3) return null;
    if (new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES) return null;
    let value;
    try {
        value = JSON.parse(text);
    } catch {
        return null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (typeof value.type !== 'string' || !allowedTypes.has(value.type)) return null;
    if ('to' in value && !isDeviceCode(value.to)) return null;
    if ('from' in value && !isDeviceCode(value.from)) return null;
    if ('sid' in value && (typeof value.sid !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value.sid))) return null;
    return value;
}

/**
 * 剪贴板带格式内容的取舍：整条消息（含 JSON 转义）超过约 60KB 时去掉 HTML 只发纯文字，
 * 否则超过单条消息上限会被整条丢弃（连纯文字都同步不过去）
 */
export function clipboardHtmlFits(text, html) {
    if (!html) return '';
    const bytes = new TextEncoder().encode(JSON.stringify({ type: 'clipboard', text, html })).length;
    return bytes <= 60000 ? html : '';
}

export function encodeMessage(message) {
    const text = JSON.stringify(message);
    if (new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES) throw new Error('消息过大');
    return text;
}
