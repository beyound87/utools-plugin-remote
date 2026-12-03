// AI 操作我的设备（MCP，参考向日葵 MCP Server）：
//   本机开一个只监听 127.0.0.1 的 MCP 服务，Claude Code、Cursor 等 AI 工具用访问令牌连接；
//   只能操作“我的设备”里已开启免密连接的电脑（不接受任意设备码 + 密码，防止被提示词诱导去连陌生电脑）；
//   连接时打开正常的远程窗口，AI 的每一步本机都看得见，随时可以关窗口结束；执行命令需单独开启；每次调用写日志。
import { reactive } from 'vue';
import { svc, local } from '@/platform';
import { myDevices, accountKey, wakeDevice } from '@/stores/mydevices';
import { formatDeviceCode } from '@uremote/shared/identity';

const FILE = 'mcp.json'; // 本机保存（不随账号同步）：开关、令牌、是否允许执行命令
const LOG_FILE = 'ailog.json';
export const MCP_PORT = 47879;
export const MCP_URL = 'http://127.0.0.1:47879/mcp'; // 与 MCP_PORT 一致（写成完整字符串，发布检查据此识别）

export const mcp = reactive({ enabled: false, token: '', commands: false, running: false, error: '', log: [] });

function load() {
    try {
        const saved = local.read(FILE) || {};
        mcp.enabled = saved.enabled === true;
        mcp.token = typeof saved.token === 'string' && /^[0-9a-f]{64}$/.test(saved.token) ? saved.token : '';
        mcp.commands = saved.commands === true;
        const log = local.read(LOG_FILE);
        mcp.log = Array.isArray(log?.items) ? log.items.slice(0, 200) : [];
    } catch {
        /* 首次使用 */
    }
}
function save() {
    try {
        local.write(FILE, { enabled: mcp.enabled, token: mcp.token, commands: mcp.commands });
    } catch {
        /* 忽略 */
    }
}
let logTimer = null;
function addLog(tool, code, ok, detail = '') {
    mcp.log = [{ at: Date.now(), tool, code: code || '', ok, detail: String(detail).slice(0, 120) }, ...mcp.log].slice(0, 200);
    clearTimeout(logTimer);
    logTimer = setTimeout(() => {
        try {
            local.write(LOG_FILE, { items: mcp.log });
        } catch {
            /* 忽略 */
        }
    }, 1000);
}

const newToken = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');

// ---------- 与主窗口、远程窗口的连接 ----------
let host = null; // { connectMine(item), sessions(), send(id, message) }
export function setMcpHost(value) {
    host = value;
}
const pending = new Map(); // 请求编号 → { resolve, reject, timer }
let seq = 0;
/** 远程窗口返回的结果 */
export function onMcpResult(data) {
    const p = data && pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    clearTimeout(p.timer);
    if (data.ok) p.resolve(data.result);
    else p.reject(new Error(typeof data.error === 'string' ? data.error : '操作失败'));
}
function callWindow(winId, op, args = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
        const id = `m${++seq}`;
        const timer = setTimeout(() => pending.delete(id) && reject(new Error('远程窗口没有响应')), timeoutMs);
        pending.set(id, { resolve, reject, timer, winId });
        if (!host.send(winId, { type: 'mcp', id, op, args })) {
            pending.delete(id);
            clearTimeout(timer);
            reject(new Error('远程窗口已关闭'));
        }
    });
}

// ---------- 设备 ----------
function eligible() {
    if (!accountKey()) return [];
    return myDevices.list.filter((d) => d.trust); // 对方开启了“我的设备免密连接”
}
function deviceFor(code) {
    const c = String(code || '').replace(/\D/g, '');
    const item = eligible().find((d) => d.code === c);
    if (!item) throw new Error('只能操作“我的设备”里已开启免密连接的电脑，请先用 list_devices 查看');
    return item;
}
function sessionFor(code) {
    return host.sessions().find((s) => s.code === code && s.stage === 'connected');
}
function needSession(code) {
    const s = sessionFor(deviceFor(code).code);
    if (!s) throw new Error('还没连接这台电脑，请先调用 connect');
    return s;
}
const shots = new Map(); // 设备码 → 最近一次截图尺寸（坐标换算）
const aiWindows = new Set(); // AI 打开的远程窗口
const aiClosing = new Set(); // AI 自己断开的窗口（不算用户手动关闭）
let pausedUntil = 0;
/** 远程窗口关闭：等待中的调用立即返回；用户手动关掉 AI 打开的窗口时，暂停 AI 连接 5 分钟 */
export function onMcpWindowClosed(winId) {
    for (const [id, p] of pending) {
        if (p.winId !== winId) continue;
        pending.delete(id);
        clearTimeout(p.timer);
        p.reject(new Error('远程窗口已关闭'));
    }
    if (aiWindows.delete(winId) && !aiClosing.delete(winId)) {
        pausedUntil = Date.now() + 5 * 60000;
        addLog('paused', '', true, '用户关闭了 AI 打开的远程窗口，暂停 AI 连接 5 分钟');
    }
}
function point(code, x, y) {
    const shot = shots.get(code);
    if (!shot) throw new Error('请先调用 screenshot，坐标以截图像素为准');
    if (![x, y].every((v) => Number.isFinite(v))) throw new Error('坐标无效');
    return [Math.min(1, Math.max(0, x / shot.width)), Math.min(1, Math.max(0, y / shot.height))];
}

// 组合键名 → KeyboardEvent.code
const KEY_NAMES = { ctrl: 'ControlLeft', control: 'ControlLeft', alt: 'AltLeft', option: 'AltLeft', shift: 'ShiftLeft', win: 'MetaLeft', meta: 'MetaLeft', cmd: 'MetaLeft', command: 'MetaLeft', super: 'MetaLeft', enter: 'Enter', return: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'Space', backspace: 'Backspace', delete: 'Delete', del: 'Delete', insert: 'Insert', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', printscreen: 'PrintScreen' };
function keyCode(name) {
    const k = String(name || '').trim().toLowerCase();
    if (KEY_NAMES[k]) return KEY_NAMES[k];
    if (/^[a-z]$/.test(k)) return `Key${k.toUpperCase()}`;
    if (/^[0-9]$/.test(k)) return `Digit${k}`;
    if (/^f([1-9]|1[0-2])$/.test(k)) return k.toUpperCase();
    throw new Error(`不认识的按键：${name}`);
}

/** 能打开“运行”框 / 开始菜单 / 搜索 / 任务管理器 / 终端的快捷键：未允许 AI 执行命令时拒绝，否则开关形同虚设 */
function launcherCombo(keys) {
    const has = (c) => keys.includes(c);
    const meta = has('MetaLeft') || has('MetaRight');
    // 单按 Win / ⌘（开始菜单）、Win+R（运行）、Win+X（高级菜单）、Win+S / ⌘+空格（搜索）；⌘+C / ⌘+V 等编辑快捷键不受影响
    if (meta && (keys.length === 1 || ['KeyR', 'KeyX', 'KeyS', 'Space'].some(has))) return true;
    const ctrl = has('ControlLeft') || has('ControlRight');
    const alt = has('AltLeft') || has('AltRight');
    return (ctrl && has('Escape')) /* 含 Ctrl+Shift+Esc 任务管理器（可“运行新任务”） */ || (alt && has('F2')) || (ctrl && alt && has('KeyT'));
}

const BUTTONS = { left: 0, middle: 1, right: 2 };
const buttonOf = (name) => (Object.hasOwn(BUTTONS, String(name)) ? BUTTONS[name] : 0);
const codeArg = { code: { type: 'string', description: '设备码（9 位数字），来自 list_devices' } };
const TOOLS = [
    { name: 'list_devices', description: '列出可操作的电脑（我的设备里已开启免密连接的），含是否在线、是否已连接', inputSchema: { type: 'object', properties: {} } },
    { name: 'wake_device', description: '远程开机：请同一局域网内的另一台我的设备发送网络唤醒包（需对方电脑支持网络唤醒）', inputSchema: { type: 'object', properties: codeArg, required: ['code'] } },
    { name: 'connect', description: '连接一台电脑（打开远程窗口），连上后才能截图和操作', inputSchema: { type: 'object', properties: codeArg, required: ['code'] } },
    { name: 'screenshot', description: '获取远程电脑当前画面（JPEG）。之后的坐标都以这张图的像素为准', inputSchema: { type: 'object', properties: { ...codeArg, max_width: { type: 'integer', description: '最大宽度（像素，默认 1280，最大 1920）' } }, required: ['code'] } },
    { name: 'click', description: '在截图坐标处点击', inputSchema: { type: 'object', properties: { ...codeArg, x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, double: { type: 'boolean' } }, required: ['code', 'x', 'y'] } },
    { name: 'move', description: '把鼠标移到截图坐标处', inputSchema: { type: 'object', properties: { ...codeArg, x: { type: 'number' }, y: { type: 'number' } }, required: ['code', 'x', 'y'] } },
    { name: 'scroll', description: '滚动鼠标滚轮（dy 为正向下，像素）', inputSchema: { type: 'object', properties: { ...codeArg, dy: { type: 'number' }, dx: { type: 'number' } }, required: ['code', 'dy'] } },
    { name: 'type_text', description: '在当前焦点处输入文字（支持中文）', inputSchema: { type: 'object', properties: { ...codeArg, text: { type: 'string' } }, required: ['code', 'text'] } },
    { name: 'key_combo', description: '按组合键，如 ["ctrl","c"]、["alt","tab"]、["enter"]', inputSchema: { type: 'object', properties: { ...codeArg, keys: { type: 'array', items: { type: 'string' } } }, required: ['code', 'keys'] } },
    { name: 'run_command', description: '在远程电脑的命令行执行一条命令并返回输出（需本机在 uRemote 设置里允许 AI 执行命令，且对方允许命令行）', inputSchema: { type: 'object', properties: { ...codeArg, command: { type: 'string' }, timeout_s: { type: 'integer', description: '最长等待秒数，默认 15，最大 120' } }, required: ['code', 'command'] } },
    { name: 'disconnect', description: '断开这台电脑（关闭远程窗口）', inputSchema: { type: 'object', properties: codeArg, required: ['code'] } }
];

async function waitConnected(code, timeoutMs = 45000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
        const s = host.sessions().find((x) => x.code === code);
        if (s?.stage === 'connected') return s;
        if (s && ['failed', 'ended'].includes(s.stage)) throw new Error('连接失败，请看远程窗口里的提示');
        if (!s && Date.now() > until - timeoutMs + 3000) throw new Error('远程窗口没有打开');
        await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error('连接超时');
}

async function callTool(name, args) {
    const code = String(args?.code || '').replace(/\D/g, '');
    switch (name) {
        case 'list_devices': {
            const list = eligible().map((d) => ({ code: d.code, name: d.name || formatDeviceCode(d.code), os: d.os || '', online: Boolean(d.online), connected: Boolean(sessionFor(d.code)) }));
            return list.length ? JSON.stringify(list) : '没有可操作的电脑：需要在“我的设备”里的电脑上开启“允许同一 uTools 账号的其他电脑免密连接本机”';
        }
        case 'wake_device': {
            const item = deviceFor(code);
            if (item.online) return '这台电脑已经在线';
            const sent = wakeDevice(item.code);
            if (sent === 'no-mac') throw new Error('这台电脑没有登记网卡地址，无法远程开机（需要它在线时运行过一次新版 uRemote）');
            if (sent === 'no-helper') throw new Error('没能发送唤醒：需要同一局域网内另有一台在线的我的设备');
            return '已发送唤醒，通常 30~90 秒后上线，可稍后用 list_devices 查看';
        }
        case 'connect': {
            const item = deviceFor(code);
            if (sessionFor(item.code)) return '已连接';
            if (Date.now() < pausedUntil) throw new Error('你刚手动关掉了 AI 打开的远程窗口，5 分钟内暂停 AI 连接');
            if (!item.online) throw new Error('这台电脑不在线，可先用 wake_device 远程开机');
            shots.delete(item.code); // 新会话：旧截图尺寸作废，必须重新截图
            const opening = host.sessions().find((x) => x.code === item.code);
            if (!opening) {
                host.connectMine(item);
                let opened = null;
                for (let i = 0; i < 20 && !opened; i++) {
                    await new Promise((r) => setTimeout(r, 150)); // 窗口冷启动可能超过 300ms：最多等 3 秒
                    opened = host.sessions().find((x) => x.code === item.code);
                }
                if (!opened) throw new Error('远程窗口没有打开（可能超出同时远程的数量，或这台电脑还没同步账号密钥）');
                aiWindows.add(opened.id);
            }
            await waitConnected(item.code);
            return `已连接 ${item.name || formatDeviceCode(item.code)}。下一步可调用 screenshot 查看画面`;
        }
        case 'screenshot': {
            const s = needSession(code);
            const maxWidth = Math.min(1920, Math.max(320, Number.parseInt(args.max_width, 10) || 1280));
            const shot = await callWindow(s.id, 'screenshot', { maxWidth });
            shots.set(code, { width: shot.width, height: shot.height });
            return [{ type: 'image', data: shot.data, mimeType: 'image/jpeg' }, { type: 'text', text: `画面 ${shot.width}×${shot.height}，坐标以此为准` }];
        }
        case 'click': {
            const s = needSession(code);
            const [x, y] = point(code, Number(args.x), Number(args.y));
            const b = buttonOf(args.button);
            const once = [['d', b], ['u', b]];
            await callWindow(s.id, 'input', { events: [['m', x, y], ...once, ...(args.double ? once : [])] });
            return '已点击';
        }
        case 'move': {
            const s = needSession(code);
            const [x, y] = point(code, Number(args.x), Number(args.y));
            await callWindow(s.id, 'input', { events: [['m', x, y]] });
            return '已移动';
        }
        case 'scroll': {
            const s = needSession(code);
            const clamp = (v) => Math.max(-5000, Math.min(5000, Number(v) || 0));
            await callWindow(s.id, 'input', { events: [['w', clamp(args.dx), clamp(args.dy)]] });
            return '已滚动';
        }
        case 'type_text': {
            const s = needSession(code);
            const text = String(args.text ?? '');
            if (!text || text.length > 4000) throw new Error('文字为空或超过 4000 字');
            await callWindow(s.id, 'text', { text });
            return '已输入';
        }
        case 'key_combo': {
            const s = needSession(code);
            const keys = Array.isArray(args.keys) ? args.keys.slice(0, 5).map(keyCode) : [];
            if (!keys.length) throw new Error('请给出按键');
            if (!mcp.commands && launcherCombo(keys)) throw new Error('本机没有允许 AI 执行命令，不能按可打开“运行”框、开始菜单或搜索的系统快捷键（Win、Win+R、⌘+空格等）：请在 uRemote 设置 → 控制别人 → “AI 操作我的设备（MCP）”里打开“开放命令行通道”');
            await callWindow(s.id, 'input', { events: [...keys.map((k) => ['kd', k]), ...[...keys].reverse().map((k) => ['ku', k])] });
            return '已按下';
        }
        case 'run_command': {
            if (!mcp.commands) throw new Error('本机没有允许 AI 执行命令：请在 uRemote 设置 → 控制别人 → “AI 操作我的设备（MCP）”里打开“开放命令行通道”');
            const s = needSession(code);
            const command = String(args.command || '').trim();
            if (!command || command.length > 2000) throw new Error('命令为空或太长');
            const timeout = Math.min(120, Math.max(2, Number.parseInt(args.timeout_s, 10) || 15));
            const out = await callWindow(s.id, 'shell', { command, timeout }, (timeout + 15) * 1000);
            return out || '（没有输出）';
        }
        case 'disconnect': {
            const s = host.sessions().find((x) => x.code === deviceFor(code).code);
            if (!s) return '没有连接';
            aiClosing.add(s.id);
            host.send(s.id, { type: 'disconnect' });
            shots.delete(code);
            return '已断开';
        }
        default:
            throw new Error(`没有这个工具：${name}`);
    }
}

const queues = new Map(); // 设备码 → 正在执行的操作（同一台电脑的操作按顺序执行，命令输出不会混在一起）
async function handler(method, params) {
    if (method === 'tools/list') return { tools: TOOLS };
    const name = String(params?.name || '');
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (!host) throw new Error('uRemote 还没准备好，请稍后再试');
    try {
        const key = String(args.code || '').replace(/\D/g, '') || '_';
        const prev = queues.get(key) || Promise.resolve();
        const run = prev.catch(() => {}).then(() => callTool(name, args));
        queues.set(key, run.catch(() => {}));
        const result = await run;
        const content = Array.isArray(result) ? result : [{ type: 'text', text: String(result) }];
        addLog(name, args.code, true, name === 'run_command' ? args.command : name === 'type_text' ? `${String(args.text).length} 字：${String(args.text).slice(0, 60)}` : name === 'key_combo' ? (args.keys || []).join('+') : '');
        return { content };
    } catch (error) {
        addLog(name, args.code, false, error.message);
        throw error;
    }
}

/** 按开关启动 / 停止本机服务（串行执行，避免并发启动） */
let applying = Promise.resolve();
export function applyMcp() {
    applying = applying.catch(() => {}).then(applyNow);
    return applying;
}
async function applyNow() {
    if (!svc?.mcp) return;
    if (!mcp.enabled) {
        svc.mcp.stop();
        mcp.running = false;
        return;
    }
    if (!mcp.token) {
        mcp.token = newToken();
        save();
    }
    const result = await svc.mcp.start({ port: MCP_PORT, token: mcp.token, handler });
    mcp.running = Boolean(result?.ok);
    mcp.error = result?.ok ? '' : result?.error || '启动失败';
}
export function setMcpEnabled(on) {
    mcp.enabled = Boolean(on);
    save();
    return applyMcp();
}
export function setMcpCommands(on) {
    mcp.commands = Boolean(on);
    save();
}
export function resetMcpToken() {
    mcp.token = newToken();
    save();
    return applyMcp();
}
export function clearMcpLog() {
    mcp.log = [];
    try {
        local.write(LOG_FILE, { items: [] });
    } catch {
        /* 忽略 */
    }
}

load();
