'use strict';

// 子窗口 preload（远程会话窗口、被控确认窗口、被控提示条）：只提供与主窗口通信的能力。
const { ipcRenderer } = require('electron');
const { fileIo, createClipboard } = require('./file-io.cjs');
const isWindows = process.platform === 'win32';
let nativeConn = null;
/** 会话窗口自己的系统助手连接（剪贴板文件读写；主窗口已准备好助手时直接连上） */
function native(op, ...args) {
    if (!isWindows) throw new Error('当前系统不支持');
    if (!nativeConn) nativeConn = require('./native/win-host.cjs').createNativeHost();
    return nativeConn.call(op, ...args);
}

function netSignature() {
    const list = [];
    for (const [name, addrs] of Object.entries(require('os').networkInterfaces())) {
        for (const a of addrs || []) if (!a.internal && !/^(fe80|fc|fd)/i.test(a.address) && !/^169\.254\./.test(a.address) && !/^(vEthernet|Docker|WSL|Hyper-V|VMware|VirtualBox|vboxnet|Npcap|Loopback|tun|tap|utun|wg|ZeroTier|Tailscale|veth|br-|virbr)/i.test(name)) list.push(`${name}=${a.address}`);
    }
    return list.sort().join(',');
}

let windowId = null;
let initHandler = null;
let initPayload = null;
const messageHandlers = [];

ipcRenderer.on('uremote-init', (_event, payload) => {
    // 只接受第一条初始化数据（主窗口会补发）
    if (windowId || !payload || typeof payload.id !== 'string') return;
    windowId = payload.id;
    initPayload = payload;
    if (initHandler) initHandler(payload);
});

ipcRenderer.on('uremote-message', (_event, message) => {
    for (const handler of messageHandlers) handler(message);
});

let seq = 0;
function sendToParent(type, data) {
    if (!windowId) return;
    // 同一消息经两条通道发送以防丢失，主窗口按 seq 去重
    seq += 1;
    // 转成纯数据：界面里的响应式对象（Proxy）跨进程发送会抛错，消息就丢了
    let clean = data === undefined ? null : data;
    try {
        clean = structuredClone(clean);
    } catch {
        clean = JSON.parse(JSON.stringify(clean));
    }
    const message = { id: windowId, seq, type, data: clean };
    try {
        ipcRenderer.send('uremote-child', message);
    } catch {
        /* 忽略 */
    }
    try {
        const ut = window.utools;
        if (ut && typeof ut.sendToParent === 'function') ut.sendToParent('uremote-child', message);
    } catch {
        /* 忽略 */
    }
}

/** uTools 8 开启了上下文隔离：必须经 contextBridge 暴露给页面，直接挂到 window 上页面看不到 */
function expose(name, value) {
    try {
        const { contextBridge } = require('electron');
        if (contextBridge && process.contextIsolated) {
            contextBridge.exposeInMainWorld(name, value);
            return;
        }
    } catch (e) {
        console.warn('contextBridge unavailable', e);
    }
    window[name] = value;
}

expose('child', {
    onInit(handler) {
        initHandler = handler;
        if (initPayload) handler(initPayload);
    },
    onMessage(handler) {
        messageHandlers.push(handler);
    },
    send: sendToParent,
    close() {
        fileIo.closeAll();
        sendToParent('closed');
        window.close();
    },
    // 远程会话窗口：接收对方发来的文件（写入主窗口传来的接收目录）、同步剪贴板
    /** 把本机已有的文件以原生方式拖出去（桌面、资源管理器、微信等）；只接受存在的绝对路径 */
    startDrag(paths) {
        const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string' && require('path').isAbsolute(p) && require('fs').existsSync(p)).slice(0, 100);
        const ut = window.utools;
        if (!list.length || !ut || typeof ut.startDrag !== 'function') return false;
        try {
            ut.startDrag(list.length === 1 ? list[0] : list);
            return true;
        } catch {
            return false; // 旧版 uTools 不支持：退回窗口内拖拽
        }
    },
    canDragOut: () => Boolean(window.utools && typeof window.utools.startDrag === 'function'),
    /** 本机网卡地址指纹（换了网络、回到局域网时会变）：远程线路据此立即重新找更好的线路 */
    netSignature: () => netSignature(),
    files: {
        openSink: (dir, name, size, rel, key, replace, mtime, policy, canDelta) => fileIo.openSink(dir, name, size, rel, key, replace === true, mtime, policy, canDelta === true),
        write: (token, data) => fileIo.write(token, data),
        writeAt: (token, offset, data) => fileIo.writeAt(token, offset, data),
        finish: (token, verify) => fileIo.finish(token, verify),
        abort: (token, keepPartial) => fileIo.abort(token, keepPartial),
        openReader: (file) => fileIo.openReader(file),
        read: (token, offset, length) => fileIo.read(token, offset, length),
        closeReader: (token) => fileIo.closeReader(token),
        reveal(file) {
            const ut = window.utools;
            if (ut && typeof ut.shellShowItemInFolder === 'function') ut.shellShowItemInFolder(file);
            else sendToParent('reveal', file);
        }
    },
    clipboard: Object.assign(createClipboard(), {
        files: () => {
            try {
                const list = native('clipFiles');
                return Array.isArray(list) ? list.slice(0, 100) : [];
            } catch {
                return [];
            }
        },
        setFiles: (paths) => {
            try {
                return Boolean(native('setClipFiles', paths.slice(0, 100)));
            } catch {
                return false;
            }
        },
        tempDir: () => require('./file-io.cjs').cleanClipTemp(require('path').join(require('os').tmpdir(), 'uremote-clipboard'))
    }), // 含 read / write / readImage / writeImage / files / setFiles
    // 局域网直连（控制端）：直接连接对方插件交换连接信息
    lanConnect: (host, port, handlers) => {
        const conn = require('./lan-signal.cjs').connect(host, port, handlers);
        return { send: (line) => conn.send(line), close: () => conn.close() };
    },
    // 路由器 UPnP 端口映射（控制端为 WebRTC 本地端口开映射）
    upnp: {
        map: (port) => require('./upnp.cjs').map(port),
        unmapAll: () => require('./upnp.cjs').unmapAll()
    },
    // 端口映射（控制端）：在本机 127.0.0.1 监听端口
    tcp: {
        listen: (port, onAccept) => require('./tcp.cjs').listen(port, onAccept),
        unlisten: (port) => require('./tcp.cjs').unlisten(port),
        watch: (id, hooks) => require('./tcp.cjs').watch(id, hooks),
        write: (id, data) => require('./tcp.cjs').write(id, data),
        pause: (id) => require('./tcp.cjs').pause(id),
        resume: (id) => require('./tcp.cjs').resume(id),
        close: (id) => require('./tcp.cjs').close(id),
        closeAll: () => require('./tcp.cjs').closeAll()
    },
    // 本机文件浏览（双栏文件管理的左栏）
    punch: {
        prepare: (opts) => require('./punch.cjs').api.prepare(opts),
        start: (id, peer, ms) => require('./punch.cjs').api.start(id, peer, ms),
        close: (id) => require('./punch.cjs').api.close(id)
    },
    browse: {
        roots: () => require('./fs-browse.cjs').roots((name) => (window.utools && window.utools.getPath ? window.utools.getPath(name) : '')),
        list: (dir, offset) => require('./fs-browse.cjs').list(dir, offset),
        walk: (dir) => require('./fs-browse.cjs').walkAllAsync(dir), // 异步：大文件夹不卡远程窗口
        mkdir: (parent, name) => require('./fs-browse.cjs').mkdir(parent, name),
        rename: (parent, name, next) => require('./fs-browse.cjs').rename(parent, name, next),
        trash: (parent, name) => require('./fs-browse.cjs').trash(parent, name)
    }
});

window.addEventListener('pagehide', () => {
    fileIo.closeAll();
    try {
        require('./upnp.cjs').unmapAll();
    } catch {
        /* 忽略 */
    }
    try {
        require('./tcp.cjs').closeAll();
    } catch {
        /* 忽略 */
    }
});
