'use strict';

// uRemote preload：只通过 window.services 暴露最小的 Node 能力，且对入参做校验。
//   native   系统助手（远程键鼠输入、发送文字、前台窗口权限、锁屏）
//   local    仅本机的数据（设备私钥、无人值守密码校验材料），不随 uTools 账号同步
//   windows  子窗口（远程会话窗口、被控确认窗口、被控提示条）
//   files    文件收发（只写入接收目录）
//   clipboard 文字剪贴板
//   lan      局域网发现

const fs = require('fs');
const path = require('path');
const { fileIo, createClipboard } = require('./file-io.cjs');

let lanModule = null;
let lanHandle = null;

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const isLinux = process.platform === 'linux';
let caffeinate = null; // macOS 防休眠进程
const U = () => window.utools || {};

/**
 * 发给子窗口的数据转成纯数据：Electron 跨窗口消息只能传可结构化克隆的值，
 * 界面里的 Vue 响应式对象（Proxy，如设置里的数组）会让 send 直接抛错 → 远程窗口收不到连接参数（黑屏、不连接）
 */
function plain(value) {
    try {
        return structuredClone(value);
    } catch {
        return JSON.parse(JSON.stringify(value ?? null));
    }
}

// ---------- 系统助手 ----------
// Windows：明文 C# 助手（运行时编译）；macOS：osascript 运行的 JXA 脚本；Linux：python3 运行的 XTest 脚本
let winHost = null;
let hostReady = null;
let connection = null;
let posixHost = null;

function windowsHost() {
    if (!winHost) winHost = require('./native/win-host.cjs');
    return winHost;
}

function posix() {
    if (!posixHost) {
        const { createPosixHost } = require('./native/posix-host.cjs');
        posixHost = isMac
            ? createPosixHost({ name: 'macos', command: '/usr/bin/osascript', args: ['-l', 'JavaScript'], script: require('path').join(__dirname, 'native', 'macos-input.js'), label: 'uRemote macOS 助手', slowOps: ['text', 'trusted'] })
            : createPosixHost({ name: 'linux', command: 'python3', args: ['-I'], script: require('path').join(__dirname, 'native', 'linux-input.py'), label: 'uRemote Linux 助手', slowOps: ['text'] });
    }
    return posixHost;
}

let keepAwakeWanted = false; // 助手重启后据此恢复
/**
 * 允许远程窗口弹出自己的子窗口（超级桌面的程序窗口、每块屏单独窗口、文件管理器弹出）。
 * uTools 创建的窗口默认拦截 window.open（返回 null，界面提示“当前环境不允许弹出新窗口”）；
 * 这里只放行空白页（由远程窗口自己写入内容、共用同一路画面），其他网址交给系统浏览器打开。
 */
function allowPopups(win) {
    const contents = win && win.webContents;
    if (!contents || typeof contents.setWindowOpenHandler !== 'function') return;
    try {
        contents.setWindowOpenHandler(({ url }) => {
            if (!url || url === 'about:blank') return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, backgroundColor: '#000000' } };
            if (/^https?:\/\//i.test(url)) {
                try {
                    U().shellOpenExternal?.(url);
                } catch {
                    /* 打不开就算了 */
                }
            }
            return { action: 'deny' };
        });
    } catch {
        /* 旧版 uTools：保持原样 */
    }
}
function call(op, ...args) {
    if (isWindows) {
        if (!connection) {
            connection = windowsHost().createNativeHost();
            // 助手重新拉起后：之前设置的“远程期间保持唤醒”要重新告诉它（否则远程中途屏幕会睡眠）
            connection.onReconnect?.(() => {
                if (keepAwakeWanted) connection.send('keepAwake', true);
            });
        }
        return connection.call(op, ...args);
    }
    if (isMac || isLinux) return posix().call(op, ...args);
    throw new Error('当前系统暂不支持被远程控制');
}

function finite(value, min, max) {
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

const BUTTONS = new Set([0, 1, 2, 3, 4]);

/**
 * 校验已换算好的系统输入事件（物理像素坐标、扫描码、滚轮单位）。
 *   ['m', x, y] / ['d'|'u', button] / ['w', dx, dy] / ['kd'|'ku', scan, extended]
 *   ['r', dx, dy] 相对移动 / ['t', 手指 0~9, 0 按下|1 移动|2 抬起, x, y] 触屏（物理像素）
 */
function sanitizeNativeEvents(events) {
    if (!Array.isArray(events)) return [];
    const out = [];
    for (const event of events.slice(0, 200)) {
        if (!Array.isArray(event)) continue;
        const [type, a, b] = event;
        if (type === 'm' && finite(a, -100000, 100000) && finite(b, -100000, 100000)) out.push(['m', Math.round(a), Math.round(b)]);
        else if ((type === 'd' || type === 'u') && BUTTONS.has(a)) out.push([type, a]);
        else if (type === 'w' && Number.isInteger(a) && Number.isInteger(b) && Math.abs(a) <= 12000 && Math.abs(b) <= 12000) out.push(['w', a, b]);
        else if ((type === 'kd' || type === 'ku') && Number.isInteger(a) && a > 0 && a < 0x100 && (b === 0 || b === 1)) out.push([type, a, b]);
        else if (type === 'r' && Number.isInteger(a) && Number.isInteger(b) && Math.abs(a) <= 2000 && Math.abs(b) <= 2000) out.push(['r', a, b]);
        else if (type === 't' && Number.isInteger(a) && a >= 0 && a <= 9 && [0, 1, 2].includes(b) && finite(event[3], -100000, 100000) && finite(event[4], -100000, 100000)) out.push(['t', a, b, Math.round(event[3]), Math.round(event[4])]);
    }
    return out;
}

// ---------- 仅本机的数据 ----------
const LOCAL_FILES = new Set(['identity.json', 'device.json', 'connlog.json', 'totp.json', 'groups.json', 'thumbs.json', 'mcp.json', 'ailog.json', 'local-ends.json', 'local-settings.json']);

function localDataRoot() {
    const ut = U();
    if (typeof ut.getPluginLocalDataPath === 'function') return ut.getPluginLocalDataPath();
    return path.join(ut.getPath('userData'), 'plugin-local-data', 'uremote');
}

let sensitiveReady = false;
/** 远程文件操作前登记敏感位置：uTools 数据目录（含所有插件的数据与安装包）、本插件数据目录 */
function remoteGuard() {
    if (sensitiveReady) return;
    const ut = U();
    const roots = [];
    try {
        roots.push(ut.getPath('userData'));
    } catch {
        /* 取不到时仍按本插件目录保护 */
    }
    try {
        roots.push(localDataRoot());
    } catch {
        /* 同上 */
    }
    require('./file-io.cjs').setSensitiveRoots(roots);
    sensitiveReady = roots.length === 2; // 有一个没取到：下次再试
}
function assertRemoteReadable(target) {
    if (require('./file-io.cjs').isSecretPath(target)) throw new Error('出于安全考虑，这个位置不能远程访问（密钥、浏览器配置、uTools 数据等）');
}

function localFile(name) {
    if (!LOCAL_FILES.has(name)) throw new Error('不允许的本地数据文件');
    const dir = localDataRoot();
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, name);
}

function writeAtomic(file, text, mode) {
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, text, mode ? { encoding: 'utf8', mode } : 'utf8');
    try {
        fs.renameSync(temp, file);
    } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
    }
}

// ---------- 子窗口 ----------
const WINDOW_PAGES = {
    session: { file: 'session.html', title: 'uRemote 远程控制' },
    consent: { file: 'consent.html', title: 'uRemote 远程控制请求' },
    bar: { file: 'bar.html', title: 'uRemote' },
    annotate: { file: 'annotate.html', title: 'uRemote 标注' },
    wall: { file: 'wall.html', title: 'uRemote 屏幕墙' },
    sharebar: { file: 'sharebar.html', title: 'uRemote 键鼠共享' },
    appwin: { file: 'appwin.html', title: 'uRemote' } // 超级桌面的程序窗口
};
const windows = new Map();
// 预热的远程窗口（隐藏、已加载好页面）：点连接时直接拿来用，省去建窗口、加载页面的时间；2 分钟没用上就关掉，不常驻内存
let warm = null; // { win, page, ready, timer }
function dropWarm() {
    if (!warm) return;
    clearTimeout(warm.timer);
    try {
        if (alive(warm.win)) warm.win.destroy();
    } catch {
        /* 已关闭 */
    }
    warm = null;
}
function takeWarm(page, options) {
    const plain = options && !options.contentProtection && !options.clickThrough && !options.topLevel;
    if (!warm || warm.page !== page || !warm.ready || !plain || !alive(warm.win)) return null;
    const win = warm.win;
    clearTimeout(warm.timer);
    warm = null;
    try {
        const { width, height, minWidth, minHeight, maximize } = options;
        if (minWidth && minHeight && typeof win.setMinimumSize === 'function') win.setMinimumSize(minWidth, minHeight);
        if (width && height) win.setSize(width, height);
        if (typeof win.center === 'function') win.center();
        if (maximize && typeof win.maximize === 'function') win.maximize();
        return win; // 先发初始化数据（主题、外观）再显示，避免闪一下默认配色
    } catch {
        try {
            win.destroy();
        } catch {
            /* 已关闭 */
        }
        return null;
    }
}
const miniBounds = new Map(); // 置顶小窗前的位置大小（还原用）
const protectedWindows = new Set(); // 设置了“排除于屏幕采集”的窗口
const messageHandlers = new Map();
const lastSeq = new Map();
let listenerReady = false;

function dispatchChildMessage(message) {
    const value = Array.isArray(message) ? message[0] : message;
    if (!value || typeof value.id !== 'string' || typeof value.type !== 'string' || !Number.isInteger(value.seq)) return;
    if (!windows.has(value.id)) return; // 只接受本插件打开的窗口
    // 子窗口经两条通道发送同一消息：按序号去重
    if (value.seq <= (lastSeq.get(value.id) || 0)) return;
    lastSeq.set(value.id, value.seq);
    if (value.type === 'closed') closedNotified.add(value.id);
    messageHandlers.get(value.id)?.(value);
}

// 用标题栏 X 或系统方式关掉窗口时子窗口来不及发 closed：由窗口的 closed 事件补发，保证主窗口的会话卡片等状态能清掉
const closedNotified = new Set();
function watchClosed(id, win) {
    try {
        win?.on?.('closed', () => {
            if (closedNotified.has(id)) return closedNotified.delete(id);
            messageHandlers.get(id)?.({ id, type: 'closed', seq: Number.MAX_SAFE_INTEGER });
        });
    } catch {
        /* 不支持事件：仍依赖子窗口自己发 closed */
    }
}

function ensureListener() {
    if (listenerReady) return;
    listenerReady = true;
    try {
        require('electron').ipcRenderer.on('uremote-child', (_event, message) => dispatchChildMessage(message));
    } catch {
        /* 另一条通道（窗口 ipc-message 事件）仍可用 */
    }
}

function alive(win) {
    try {
        return Boolean(win) && !(typeof win.isDestroyed === 'function' && win.isDestroyed());
    } catch {
        return false;
    }
}

const services = {
    version: '0.5.85',
    /** 本机网卡地址指纹：换了网络时会变（远程期间据此通知控制端重新找线路） */
    netSignature() {
        const list = [];
        for (const [name, addrs] of Object.entries(require('os').networkInterfaces())) {
            for (const a of addrs || []) if (!a.internal && !/^(fe80|fc|fd)/i.test(a.address) && !/^169\.254\./.test(a.address) && !/^(vEthernet|Docker|WSL|Hyper-V|VMware|VirtualBox|vboxnet|Npcap|Loopback|tun|tap|utun|wg|ZeroTier|Tailscale|veth|br-|virbr)/i.test(name)) list.push(`${name}=${a.address}`);
        }
        return list.sort().join(',');
    },
    platform: process.platform,

    native: {
        supported: isWindows || isMac || isLinux,
        /** 后台异步启动系统助手（首次约 1~2 秒），不阻塞界面 */
        prepare() {
            if (!hostReady) {
                const start = isWindows ? windowsHost().prepareNativeHost() : Promise.resolve(posix().prepare ? posix().prepare() : null);
                hostReady = start.catch((error) => {
                    hostReady = null;
                    throw error;
                });
            }
            return hostReady;
        },
        input(events) {
            const clean = sanitizeNativeEvents(events);
            return clean.length ? call('input', clean) : 0;
        },
        text(value) {
            const text = String(value ?? '');
            if (!text || text.length > 4000) return 0;
            return call('text', text);
        },
        /** 本机绘制光标（仅 Windows）：当前光标形状（CSS 光标名），以及远程操作期间隐藏 / 恢复系统光标 */
        ...(isWindows
            ? {
                  cursorShape: () => String(call('cursorShape') || 'default'),
                  hideCursor: (on) => Boolean(call('hideCursor', Boolean(on)))
              }
            : {}),
        /** 当前输入桌面名：Default 为正常桌面；secure / Winlogon 等为系统安全桌面（UAC、锁屏） */
        inputDesktop() {
            return isWindows ? String(call('inputDesktop') || '') : 'Default';
        },
        foregroundElevated() {
            return isWindows ? Boolean(call('foregroundElevated')) : false;
        },
        lock() {
            if (isLinux) {
                // 桌面环境各不相同：依次尝试常见的锁屏命令
                // 用同步执行看退出码：异步 spawn 不会同步报“命令不存在”，第一个失败了也会误报成功
                const { spawnSync } = require('child_process');
                for (const [cmd, args] of [['loginctl', ['lock-session']], ['xdg-screensaver', ['lock']]]) {
                    const result = spawnSync(cmd, args, { stdio: 'ignore', timeout: 3000 });
                    if (!result.error && result.status === 0) return true;
                }
                return false;
            }
            return Boolean(call('lock'));
        },
        /** macOS：是否已在“辅助功能”中允许 uTools（未允许时远程键鼠无效）；其他系统返回 null */
        accessibilityTrusted() {
            if (!isMac) return null;
            try {
                return Boolean(call('trusted'));
            } catch {
                return false;
            }
        },
        /** Linux：当前是否为 Wayland 会话（XTest 只能控制 XWayland 程序） */
        linuxInfo() {
            if (!isLinux) return null;
            return { wayland: Boolean(process.env.WAYLAND_DISPLAY) || process.env.XDG_SESSION_TYPE === 'wayland' };
        },
        /** Windows 剪贴板序列号：内容每变化一次加一，用来低成本判断剪贴板是否变化 */
        /** 剪贴板里复制的文件路径（Windows） */
        clipboardFiles() {
            if (!isWindows) return [];
            const list = call('clipFiles');
            return Array.isArray(list) ? list.filter((p) => typeof p === 'string').slice(0, 100) : [];
        },
        /** 把文件放进系统剪贴板（之后可在资源管理器粘贴） */
        setClipboardFiles(paths) {
            if (!isWindows || !Array.isArray(paths) || !paths.length) return false;
            return Boolean(call('setClipFiles', paths.filter((p) => typeof p === 'string' && require('path').isAbsolute(p)).slice(0, 100)));
        },
        clipboardSeq() {
            if (isLinux) return -1; // Linux 没有低成本的变化计数：只同步文字
            return Number(call('clipSeq')) || 0;
        },
        /** 远程调整分辨率（Windows）：显示器左上角（物理像素）→ 当前与可选分辨率 */
        displayModes(x, y) {
            if (!isWindows || !Number.isInteger(x) || !Number.isInteger(y)) return null;
            return call('displayModes', x, y) || null;
        },
        setResolution(device, w, h) {
            if (!isWindows || typeof device !== 'string' || !/^\\\\\.\\DISPLAY\d{1,2}$/.test(device) || !Number.isInteger(w) || !Number.isInteger(h)) return false;
            return Boolean(call('setResolution', device, w, h));
        },
        resetResolution(device) {
            if (!isWindows || typeof device !== 'string' || !/^\\\\\.\\DISPLAY\d{1,2}$/.test(device)) return false;
            return Boolean(call('resetResolution', device));
        },
        /** 远程期间防止电脑休眠、关屏（Windows 系统助手；macOS 用系统自带的 caffeinate） */
        keepAwake(on) {
            keepAwakeWanted = Boolean(on);
            if (isWindows) return Boolean(call('keepAwake', Boolean(on)));
            if (isMac) {
                if (on && !caffeinate) {
                    const child = require('child_process').spawn('/usr/bin/caffeinate', ['-dis', '-w', String(process.pid)], { stdio: 'ignore' });
                    child.on('error', () => {});
                    child.on('exit', () => caffeinate === child && (caffeinate = null));
                    caffeinate = child;
                } else if (!on && caffeinate) {
                    caffeinate.kill();
                    caffeinate = null;
                }
                return true;
            }
            return false;
        },
        /** 隐私屏（Windows）：rects 为各显示器的物理像素矩形 [x, y, w, h]；系统确认排除于屏幕采集才返回 true */
        privacyShow(rects, text, lockInput = false) {
            if (!isWindows || !Array.isArray(rects)) return false;
            const clean = rects.slice(0, 16).filter((r) => Array.isArray(r) && r.length === 4 && r.every(Number.isInteger)).map((r) => r.slice());
            if (!clean.length) return false;
            return Boolean(call('privacyShow', clean, String(text || '').slice(0, 200), Boolean(lockInput)));
        },
        /** 隐私屏续约：开着期间定期调用（插件失联 30 秒后助手自动撤掉黑屏） */
        /** 隐私屏的本机键鼠锁定是否没装上（系统拒绝钩子时如实告知对方） */
        privacyLockFailed() {
            return isWindows ? Boolean(call('privacyLockFailed')) : false;
        },
        privacyKeep() {
            return isWindows ? Boolean(call('privacyKeep')) : true;
        },
        privacyHide() {
            return isWindows ? Boolean(call('privacyHide')) : true;
        },
        /** 超级屏：显示器切成复制模式（clone）/ 恢复扩展模式（extend） */
        displayTopology(mode) {
            if (!isWindows || !['clone', 'extend'].includes(mode)) return false;
            return Boolean(call('displayTopology', mode));
        },
        /** 单窗口共享：窗口当前位置（物理像素）；窗口已关闭返回 null */
        /** 前台窗口的位置（物理像素）与句柄 */
        foregroundRect() {
            if (!isWindows) return null;
            return call('foregroundRect') || null;
        },
        windowRect(handle) {
            if (!isWindows || !Number.isSafeInteger(handle) || handle <= 0) return null;
            return call('windowRect', handle) || null;
        },
        /** 只读窗口位置（最小化、隐藏的返回 null，不会把窗口弹出来） */
        windowRectQuiet(handle) {
            if (!isWindows || !Number.isSafeInteger(handle) || handle <= 0) return null;
            return call('windowRectQuiet', handle) || null;
        },
        /** 把某个窗口切到前台 */
        focusWindow(handle) {
            if (!isWindows || !Number.isSafeInteger(handle) || handle <= 0) return false;
            return Boolean(call('focusWindow', handle));
        },
        wallpaper() {
            return isWindows ? String(call('wallpaperGet') || '') : '';
        },
        setWallpaper(file) {
            return isWindows ? Boolean(call('wallpaperSet', typeof file === 'string' ? file.slice(0, 1000) : '')) : false;
        }
    },

    files: {
        /** 默认接收目录：下载目录/uRemote */
        /** 清理被远程录像：接收目录/被远程录像 下超过 30 天、或总量超过 20GB 时最旧的录像 */
        pruneRecordings(receive) {
            try {
                const fsx = require('fs');
                const dir = path.join(String(receive || ''), '被远程录像');
                const files = fsx.readdirSync(dir).filter((n) => /^被远程录像-.*\.webm$/.test(n)).map((n) => { const full = path.join(dir, n); const st = fsx.statSync(full); return { full, size: st.size, at: st.mtimeMs }; }).sort((a, b) => a.at - b.at);
                let total = files.reduce((s, f) => s + f.size, 0);
                const now = Date.now();
                for (const f of files) {
                    if (now - f.at <= 30 * 86400000 && total <= 20 * 1024 ** 3) break;
                    fsx.rmSync(f.full, { force: true });
                    total -= f.size;
                }
            } catch {
                /* 目录不存在等：忽略 */
            }
        },
        /** 剪贴板文件的临时存放目录 */
        clipTempDir() {
            // macOS / Linux 的 /tmp 为多用户共享：放到本用户目录下，避免被其他本机用户读取或抢先建链接
            const os = require('os');
            const dir = process.platform === 'win32' ? path.join(os.tmpdir(), 'uremote-clipboard') : path.join(os.homedir(), '.cache', 'uremote-clipboard');
            try {
                require('fs').mkdirSync(dir, { recursive: true, mode: 0o700 });
            } catch {
                /* 由写入时报错 */
            }
            return require('./file-io.cjs').cleanClipTemp(dir);
        },
        defaultDir() {
            const ut = U();
            let base = '';
            try {
                base = ut.getPath('downloads');
            } catch {
                base = '';
            }
            return path.join(base || require('os').homedir(), 'uRemote');
        },
        openSink: (dir, name, size, rel, key, replace, mtime, policy, canDelta) => (remoteGuard(), require('./file-io.cjs').assertRemoteNewFile(dir, rel, name), fileIo.openSink(dir, name, size, rel, key, replace === true, mtime, policy, canDelta === true)),
        write: (token, data) => fileIo.write(token, data),
        writeAt: (token, offset, data) => fileIo.writeAt(token, offset, data),
        finish: (token, verify) => fileIo.finish(token, verify),
        abort: (token, keepPartial) => fileIo.abort(token, keepPartial),
        walk: (dir) => fileIo.walk(dir),
        openReader: (file) => fileIo.openReader(file),
        read: (token, offset, length) => fileIo.read(token, offset, length),
        closeReader: (token) => fileIo.closeReader(token)
    },

    clipboard: createClipboard(),

    /**
     * 电源操作：restart 重启 / shutdown 关机 / logoff 注销 / cancel 取消已安排的重启或关机（仅 Windows）。
     * Windows 的重启与关机有 15 秒倒计时（系统会提示），期间可取消。
     * @returns {number} 倒计时秒数（0 表示立即执行）
     */
    power(action) {
        const { spawn } = require('child_process');
        const run = (cmd, args) => spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        const DELAY = 15;
        if (isWindows) {
            const note = 'uRemote：对方发起了远程操作，15 秒后执行。可点屏幕顶部提示条的“取消”。';
            if (action === 'restart') return run('shutdown', ['/r', '/t', String(DELAY), '/c', note]), DELAY;
            if (action === 'shutdown') return run('shutdown', ['/s', '/t', String(DELAY), '/c', note]), DELAY;
            if (action === 'logoff') return run('shutdown', ['/l']), 0;
            if (action === 'cancel') return run('shutdown', ['/a']), 0;
        } else if (isMac) {
            const verb = { restart: 'restart', shutdown: 'shut down', logoff: 'log out' }[action];
            if (verb) return run('/usr/bin/osascript', ['-e', `tell application "System Events" to ${verb}`]), 0;
        } else if (isLinux) {
            if (action === 'restart') return run('systemctl', ['reboot']), 0;
            if (action === 'shutdown') return run('systemctl', ['poweroff']), 0;
            if (action === 'logoff' && process.env.XDG_SESSION_ID) return run('loginctl', ['terminate-session', process.env.XDG_SESSION_ID]), 0;
        }
        throw new Error('当前系统不支持该操作');
    },

    // 运维工具：远程命令行与任务管理器（只在完全控制、对方授予命令行权限时由被控引擎调用）
    ops: {
        kinds: () => require('./ops.cjs').shellKinds(),
        openShell: (kind, onData, onExit) => require('./ops.cjs').openShell(kind, onData, onExit),
        writeShell: (id, text) => require('./ops.cjs').writeShell(id, text),
        interruptShell: (id) => require('./ops.cjs').interruptShell(id),
        closeShell: (id) => require('./ops.cjs').closeShell(id),
        closeAllShells: () => require('./ops.cjs').closeAllShells(),
        list: () => require('./ops.cjs').listProcesses(),
        kill: (pid, name) => require('./ops.cjs').killProcess(pid, name),
        launchApps: () => require('./ops.cjs').launchApps(),
        launch: (app) => require('./ops.cjs').launch(app),
        /** 删除远程打印留下的临时文件（只限剪贴板临时目录） */
        removeTemp: (file) => {
            try {
                const dir = path.resolve(services.files.clipTempDir()) + path.sep;
                const full = path.resolve(String(file || ''));
                if (!full.startsWith(dir)) return;
                const parent = path.dirname(full);
                // 打印文件放在临时目录下的 print-xxx 子目录里：整个子目录删掉；否则只删文件
                const target = path.dirname(parent) + path.sep === dir && /^print-[a-z0-9]+$/.test(path.basename(parent)) ? parent : full;
                require('fs').rmSync(target, { recursive: true, force: true });
            } catch {
                /* 已删除 */
            }
        },
        /** 远程打印：只打印剪贴板临时目录里刚收到的文件 */
        print: (file) => {
            const dir = services.files.clipTempDir();
            const full = path.resolve(String(file || ''));
            if (!full.startsWith(path.resolve(dir) + path.sep)) return Promise.reject(new Error('文件位置无效'));
            return require('./ops.cjs').printFile(full);
        }
    },

    // 局域网直连（被控端）：在局域网上接收对方插件的连接信息
    /** AI 操作我的设备：本机 MCP 服务（只监听 127.0.0.1，令牌鉴权） */
    mcp: {
        start: (options) => require('./mcp-server.cjs').start(options),
        stop: () => require('./mcp-server.cjs').stop(),
        running: () => require('./mcp-server.cjs').running()
    },
    lanSignal: {
        start: (onConnection) => require('./lan-signal.cjs').startServer(onConnection),
        stop: () => require('./lan-signal.cjs').stopServer(),
        port: () => require('./lan-signal.cjs').currentPort()
    },

    /** 让用户选择一个文本文件并读取（导入地址簿；最大 2 MB） */
    openText(title, extensions) {
        const ut = U();
        const files = ut.showOpenDialog?.({ title: title || '选择文件', properties: ['openFile'], filters: [{ name: '文件', extensions: Array.isArray(extensions) ? extensions : ['json', 'csv'] }] });
        if (!files || !files[0]) return null;
        const stat = fs.statSync(files[0]);
        if (stat.size > 2 * 1024 * 1024) throw new Error('文件太大');
        const buf = fs.readFileSync(files[0]);
        let text;
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
        } catch {
            text = new TextDecoder('gbk').decode(buf); // 中文 Excel 另存的 CSV 是 GBK
        }
        return text.replace(/^\ufeff/, '');
    },
    /** 让用户选择位置并保存一段文字（导出连接记录等） */
    saveText(defaultName, text) {
        const ut = U();
        const file = ut.showSaveDialog?.({ title: '保存', defaultPath: path.join(ut.getPath?.('downloads') || require('os').homedir(), String(defaultName || '导出.txt').replace(/[\\/:*?"<>|]/g, '_')), buttonLabel: '保存' });
        if (!file) return '';
        fs.writeFileSync(file, '\ufeff' + String(text), 'utf8'); // 带 BOM，Excel 打开 CSV 中文不乱码
        return file;
    },

    // 端口映射（被控端）：按对方请求连接目标地址
    tcp: {
        connect: (host, port) => require('./tcp.cjs').connect(host, port),
        watch: (id, hooks) => require('./tcp.cjs').watch(id, hooks),
        write: (id, data) => require('./tcp.cjs').write(id, data),
        pause: (id) => require('./tcp.cjs').pause(id),
        resume: (id) => require('./tcp.cjs').resume(id),
        close: (id) => require('./tcp.cjs').close(id)
    },

    // 路由器端口映射（UPnP）：为 WebRTC 的本地 UDP 端口开映射，让严格网络的对方也能直连
    upnp: {
        map: (port, address) => require('./upnp.cjs').map(port, typeof address === 'string' ? address : ''),
        unmap: (port) => require('./upnp.cjs').unmap(port),
        unmapAll: () => require('./upnp.cjs').unmapAll(),
        status: () => require('./upnp.cjs').status()
    },

    // 远程文件管理器（只在完全控制模式下由被控引擎调用）
    // 录像库：本插件录下的远程录像（接收目录里的“uRemote录屏-*”与“被远程录像”子目录）
    recordings: {
        list(dir) {
            if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) return [];
            const out = [];
            for (const [folder, kind] of [[dir, 'mine'], [path.join(dir, '被远程录像'), 'incoming']]) {
                let names = [];
                try {
                    names = fs.readdirSync(folder);
                } catch {
                    continue;
                }
                for (const name of names) {
                    if (!/\.(webm|mp4)$/i.test(name) || (kind === 'mine' && !name.startsWith('uRemote录屏-'))) continue;
                    try {
                        const st = fs.statSync(path.join(folder, name));
                        if (st.isFile()) out.push({ path: path.join(folder, name), name, size: st.size, mtime: Math.round(st.mtimeMs), kind });
                    } catch {
                        /* 读不到的跳过 */
                    }
                }
            }
            return out.sort((a, b) => b.mtime - a.mtime).slice(0, 200);
        },
        /** 移到回收站（只接受上面列出的录像文件） */
        async trash(file, dir) {
            const norm = (p) => path.resolve(String(p)).toLowerCase();
            const inDir = typeof file === 'string' && typeof dir === 'string' && [norm(dir), norm(path.join(dir, '被远程录像'))].includes(norm(path.dirname(file))) && /\.(webm|mp4)$/i.test(file);
            if (!inDir) throw new Error('只能删除录像文件');
            return require('./fs-browse.cjs').trash(path.dirname(file), path.basename(file));
        },
        url: (file) => require('url').pathToFileURL(file).href
    },

    // 这里的每个入口都只服务远程请求：密钥、浏览器配置、uTools 与本插件数据一律不可读；程序与脚本不可改名、删除
    /** 打洞测试（只测量）：远程走中继时，用系统 UDP 试试两边能否直接打通 */
    punch: {
        prepare: (opts) => require('./punch.cjs').api.prepare(opts),
        start: (id, peer, ms) => require('./punch.cjs').api.start(id, peer, ms),
        close: (id) => require('./punch.cjs').api.close(id)
    },
    browse: {
        roots: () => require('./fs-browse.cjs').roots((name) => U().getPath(name)),
        list: (dir, offset) => (remoteGuard(), assertRemoteReadable(dir), require('./fs-browse.cjs').list(dir, offset)),
        walk: (dir, offset) => (remoteGuard(), assertRemoteReadable(dir), require('./fs-browse.cjs').walk(dir, offset, 300, true)),
        canRead: (file) => (remoteGuard(), !require('./file-io.cjs').isSecretPath(file)),
        isDir: (dir) => require('./fs-browse.cjs').isDir(dir),
        mkdir: (parent, name) => (remoteGuard(), require('./fs-browse.cjs').mkdir(parent, name)),
        // 按去掉非法字符后的最终路径检查；文件夹连同里面的内容一起查（见 assertRemoteMovable）
        rename: (parent, name, next) => (remoteGuard(), require('./fs-browse.cjs').rename(parent, name, next, require('./file-io.cjs').assertRemoteMovable)),
        trash: (parent, name) => {
            remoteGuard();
            return require('./fs-browse.cjs').trash(parent, name, require('./file-io.cjs').assertRemoteMovable);
        }
    },

    system: {
        info() {
            const os = require('os');
            const cpus = os.cpus() || [];
            // CPU 占用：与上次查询之间的忙碌时间占比（首次查询没有对比数据，不显示）
            let busy = 0;
            let total = 0;
            for (const c of cpus) {
                const t = c.times;
                const sum = t.user + t.nice + t.sys + t.irq + t.idle;
                total += sum;
                busy += sum - t.idle;
            }
            const prev = this.lastCpu;
            this.lastCpu = { busy, total };
            const cpuLoad = prev && total > prev.total ? Math.round(((busy - prev.busy) / (total - prev.total)) * 100) : null;
            return {
                cpuLoad,
                os: `${os.type()} ${os.release()}`,
                arch: os.arch(),
                hostname: os.hostname(),
                cpu: cpus[0] ? cpus[0].model.trim() : '',
                cores: cpus.length,
                memTotal: os.totalmem(),
                memFree: os.freemem(),
                uptime: Math.round(os.uptime())
            };
        }
    },

    lan: {
        /** 开始局域网发现；onPeer 收到附近设备的公告 */
        start(self, onPeer, onError) {
            if (lanHandle) {
                lanHandle.update(self);
                return true;
            }
            if (!lanModule) lanModule = require('./lan.cjs');
            lanHandle = lanModule.startLan(self, onPeer, onError);
            return true;
        },
        update(self) {
            if (lanHandle) lanHandle.update(self);
        },
        /** 本机物理网卡（IPv4）：MAC、地址、掩码（登记到我的设备，用于远程开机） */
        interfaces() {
            const out = [];
            for (const [name, list] of Object.entries(require('os').networkInterfaces())) {
                if (/vmware|virtualbox|vethernet|hyper-v|docker|loopback|tailscale|zerotier|wsl/i.test(name)) continue;
                for (const item of list || []) {
                    if (item.family === 'IPv4' && !item.internal && item.mac && item.mac !== '00:00:00:00:00:00') out.push({ mac: item.mac, address: item.address, netmask: item.netmask });
                }
            }
            return out.slice(0, 4);
        },
        /** 向广播地址发送魔术包（端口 9 与 7 各一次） */
        wake(packet, broadcasts) {
            if (!(packet instanceof Uint8Array) || packet.length !== 102) throw new Error('魔术包无效');
            const targets = (Array.isArray(broadcasts) ? broadcasts : []).filter((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)).slice(0, 4);
            targets.push('255.255.255.255');
            const socket = require('dgram').createSocket('udp4');
            socket.on('error', () => socket.close());
            socket.bind(() => {
                socket.setBroadcast(true);
                let left = targets.length * 2;
                for (const ip of targets) {
                    for (const port of [9, 7]) socket.send(Buffer.from(packet), port, ip, () => --left <= 0 && socket.close());
                }
            });
            return targets.length;
        },
        stop() {
            if (lanHandle) lanHandle.stop();
            lanHandle = null;
        }
    },

    local: {
        read(name) {
            let text;
            try {
                text = fs.readFileSync(localFile(name), 'utf8');
            } catch (error) {
                if (error && error.code === 'ENOENT') return null;
                throw new Error(`无法读取本机数据（${name}）：${error.code || error.message}`);
            }
            try {
                return JSON.parse(text);
            } catch {
                throw new Error(`本机数据已损坏（${name}）`);
            }
        },
        write(name, value) {
            const text = JSON.stringify(value);
            if (text.length > (name === 'thumbs.json' ? 2 * 1024 * 1024 : 256 * 1024)) throw new Error('数据过大'); // 缩略图每张 15~30KB：单独放宽
            writeAtomic(localFile(name), text, name === 'mcp.json' ? 0o600 : undefined); // 含访问令牌：只有本人可读
        }
    },

    windows: {
        /**
         * 打开子窗口并发送初始化数据。
         * @param {'session'|'consent'|'bar'} page
         * @param {object} options BrowserWindow 选项（尺寸、置顶等）
         * @param {object} init 初始化数据
         * @param {(message: object) => void} onMessage 子窗口发来的消息
         * @returns {string} 窗口 id
         */
        open(page, options, init, onMessage) {
            const spec = WINDOW_PAGES[page];
            if (!spec) throw new Error('未知窗口');
            const ut = U();
            if (typeof ut.createBrowserWindow !== 'function') throw new Error('当前 uTools 版本不支持独立窗口');
            ensureListener();
            const id = `${page}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            messageHandlers.set(id, onMessage || (() => {}));
            const { contentProtection, maximize, clickThrough, topLevel, ...rest } = options || {};
            let win = takeWarm(page, options);
            const reused = Boolean(win);
            const payload = plain({ id, ...(init || {}) });
            const sendInit = () => {
                if (!alive(win)) return;
                try {
                    win.webContents.send('uremote-init', payload);
                } catch {
                    /* 窗口可能已关闭 */
                }
            };
            if (reused) {
                sendInit();
                setTimeout(() => {
                    try {
                        if (alive(win)) {
                            win.show();
                            win.focus?.();
                        }
                    } catch {
                        /* 已关闭 */
                    }
                }, 80);
                setTimeout(sendInit, 300);
                setTimeout(sendInit, 1000);
                windows.set(id, win);
                watchClosed(id, win);
                return id;
            }
            win = ut.createBrowserWindow(spec.file, { title: spec.title, show: true, ...rest, webPreferences: { preload: 'window-preload.js' } }, () => {
                // 被控提示条不出现在远程画面里（Windows 10 2004+ 排除于屏幕采集）
                if (contentProtection && typeof win.setContentProtection === 'function') {
                    // Windows 上窗口显示 / 改变大小后，“排除于采集”可能失效，退化成远程画面里的黑块：定期重新设置
                    const protect = () => alive(win) && win.setContentProtection(true);
                    protect();
                    for (const event of ['show', 'restore', 'resize']) win.on?.(event, protect);
                    const timer = setInterval(() => (alive(win) ? protect() : clearInterval(timer)), 2000);
                }
                if (maximize && typeof win.maximize === 'function') win.maximize();
                // 鼠标穿透：隐私屏盖在最上层，但点击要落到下面的程序上（远程操作才能生效）
                if (clickThrough && typeof win.setIgnoreMouseEvents === 'function') win.setIgnoreMouseEvents(true);
                // 置顶层级：隐私屏用“屏保”层，被控提示条更高，保证本地用户始终能结束远程
                if (topLevel && typeof win.setAlwaysOnTop === 'function') win.setAlwaysOnTop(true, topLevel === 'top' ? 'screen-saver' : 'pop-up-menu', topLevel === 'top' ? 1 : 0);
                sendInit();
                // 稍后补发，防止渲染进程尚未就绪时丢失；子窗口只接受第一条
                setTimeout(sendInit, 400);
                setTimeout(sendInit, 1200);
            });
            const contents = win && win.webContents;
            if (contents && typeof contents.on === 'function') {
                contents.on('ipc-message', (_event, channel, ...args) => {
                    if (channel === 'uremote-child') dispatchChildMessage(args.length === 1 ? args[0] : args);
                });
            }
            if (page === 'session') allowPopups(win); // 超级桌面、每屏单独窗口、文件管理器弹出要用 window.open
            windows.set(id, win);
            watchClosed(id, win);
            if (contentProtection) protectedWindows.add(id);
            return id;
        },
        send(id, message) {
            const win = windows.get(id);
            if (!alive(win)) return false;
            try {
                win.webContents.send('uremote-message', plain(message));
                return true;
            } catch {
                return false;
            }
        },
        isOpen(id) {
            return alive(windows.get(id));
        },
        /** 预热一个隐藏的远程窗口（选中设备、输入设备码时调用）；已有可用的则只延长有效期 */
        prewarm(page, options) {
            const spec = WINDOW_PAGES[page];
            const ut = U();
            if (page !== 'session' || !spec || typeof ut.createBrowserWindow !== 'function') return false;
            if (warm && alive(warm.win)) {
                clearTimeout(warm.timer);
                warm.timer = setTimeout(dropWarm, 120000);
                return true;
            }
            if (warm) dropWarm(); // 旧的已失效：先清掉（连同它的定时器，免得误关新窗口）
            ensureListener();
            const { contentProtection, maximize, clickThrough, topLevel, ...rest } = options || {};
            let win = null;
            try {
                win = ut.createBrowserWindow(spec.file, { title: spec.title, ...rest, show: false, webPreferences: { preload: 'window-preload.js' } }, () => {
                    if (warm && warm.win === win) warm.ready = true;
                });
            } catch {
                return false;
            }
            const contents = win && win.webContents;
            if (contents && typeof contents.on === 'function') {
                contents.on('ipc-message', (_event, channel, ...args) => {
                    if (channel === 'uremote-child') dispatchChildMessage(args.length === 1 ? args[0] : args);
                });
            }
            if (page === 'session') allowPopups(win); // 超级桌面、每屏单独窗口、文件管理器弹出要用 window.open
            warm = { win, page, ready: false, timer: setTimeout(dropWarm, 120000) };
            return true;
        },
        /** 改变窗口高度（保持顶部位置与宽度），用于被控提示条展开聊天 */
        resize(id, width, height, anchor = 'top') {
            const win = windows.get(id);
            if (!alive(win) || !Number.isInteger(width) || !Number.isInteger(height) || width < 40 || width > 1200 || height < 30 || height > 900) return false;
            try {
                const old = win.getBounds();
                let x = old.x;
                let y = old.y;
                if (anchor === 'top') x = Math.round(old.x + (old.width - width) / 2); // 顶部居中：保持居中
                else x = old.x + old.width - width; // 右侧：保持右边缘
                if (anchor === 'bottom-right') y = old.y + old.height - height; // 底部：保持下边缘
                // 不可调整大小的窗口（提示条）在 Windows 上 setBounds 可能被忽略：临时允许调整，并去掉最小尺寸限制
                const fixed = typeof win.isResizable === 'function' && !win.isResizable();
                if (fixed) win.setResizable(true);
                win.setMinimumSize?.(1, 1);
                win.setBounds({ x, y, width, height });
                if (fixed) win.setResizable(false);
                if (typeof win.setContentProtection === 'function' && protectedWindows.has(id)) win.setContentProtection(true);
                return true;
            } catch {
                return false;
            }
        },
        /** 置顶小窗：缩到屏幕右下角并保持在最上层（边看远程边干别的）；再次调用还原 */
        mini(id, on, release = false) {
            const win = windows.get(id);
            if (!alive(win)) return false;
            try {
                // 用户手动放大了小窗：只取消小窗状态（置顶、透明度），保持当前尺寸
                if (!on && release) {
                    win.setAlwaysOnTop(false);
                    win.setOpacity?.(1);
                    miniBounds.delete(id);
                    return true;
                }
                if (on) {
                    if (!miniBounds.has(id)) {
                        const maximized = typeof win.isMaximized === 'function' && win.isMaximized();
                        if (maximized) win.unmaximize();
                        miniBounds.set(id, { bounds: win.getBounds(), maximized });
                    }
                    const ut = U();
                    const area = (typeof ut.getDisplayMatching === 'function' ? ut.getDisplayMatching(win.getBounds()) : ut.getPrimaryDisplay())?.workArea;
                    const width = 480;
                    const height = 300;
                    if (area) win.setBounds({ x: area.x + area.width - width - 16, y: area.y + area.height - height - 16, width, height });
                    win.setAlwaysOnTop(true, 'floating');
                } else {
                    win.setAlwaysOnTop(false);
                    win.setOpacity?.(1);
                    const old = miniBounds.get(id);
                    miniBounds.delete(id);
                    if (old) win.setBounds(old.bounds);
                    if (old?.maximized) win.maximize();
                }
                return true;
            } catch {
                return false;
            }
        },
        /** 小窗不透明度（0.3 ~ 1） */
/** 窗口位置（DIP） */
        /** 窗口内容区贴合画面比例（只看对方某个窗口时，本机窗口像那个程序的窗口一样大小）：不超过所在屏幕工作区的 90% */
        fit(id, width, height) {
            const win = windows.get(id);
            if (!alive(win) || !(width > 0) || !(height > 0) || width > 20000 || height > 20000) return false;
            try {
                if (win.isMaximized?.()) win.unmaximize();
                if (win.isFullScreen?.()) return false;
                const old = win.getBounds();
                const ut = window.utools;
                const area = (typeof ut?.getDisplayMatching === 'function' ? ut.getDisplayMatching(old) : ut?.getPrimaryDisplay?.())?.workArea;
                if (!area) return false;
                const [cw, ch] = win.getContentSize();
                const frameW = old.width - cw;
                const frameH = old.height - ch;
                const scale = Math.min(1, (area.width * 0.9 - frameW) / width, (area.height * 0.9 - frameH) / height);
                const w = Math.max(360, Math.round(width * scale));
                const h = Math.max(240, Math.round(height * scale));
                const x = Math.round(Math.min(Math.max(area.x, old.x + old.width / 2 - (w + frameW) / 2), area.x + area.width - w - frameW));
                const y = Math.round(Math.min(Math.max(area.y, old.y + old.height / 2 - (h + frameH) / 2), area.y + area.height - h - frameH));
                win.setBounds({ x, y, width: w + frameW, height: h + frameH });
                return true;
            } catch {
                return false;
            }
        },
        /** 置顶小窗：缩到屏幕右下角并保持在最上层（边看远程边干别的）；再次调用还原 */
        bounds(id) {
            const win = windows.get(id);
            if (!alive(win)) return null;
            try {
                return win.getBounds();
            } catch {
                return null;
            }
        },
        /** 鼠标穿透：开启时点击落到下面的程序上，并淡化显示（被控提示条让开远程鼠标） */
        passThrough(id, on) {
            const win = windows.get(id);
            if (!alive(win)) return false;
            try {
                win.setIgnoreMouseEvents?.(Boolean(on));
                win.setOpacity?.(on ? 0.25 : 1);
                return true;
            } catch {
                return false;
            }
        },
        opacity(id, value) {
            const win = windows.get(id);
            if (!alive(win) || !Number.isFinite(value)) return false;
            try {
                win.setOpacity?.(Math.min(1, Math.max(0.3, value)));
                return true;
            } catch {
                return false;
            }
        },
        focus(id) {
            const win = windows.get(id);
            if (alive(win)) {
                if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore();
                win.focus();
            }
        },
        close(id) {
            const win = windows.get(id);
            windows.delete(id);
            miniBounds.delete(id);
            messageHandlers.delete(id);
            protectedWindows.delete(id);
            lastSeq.delete(id);
            if (alive(win)) {
                try {
                    win.destroy();
                } catch {
                    /* 已关闭 */
                }
            }
        }
    }
};

// 插件结束运行时关闭所有子窗口，避免遗留无人接收消息的窗口
window.addEventListener('pagehide', () => {
    dropWarm(); // 预热的隐藏窗口不在 windows 里，要单独关掉
    for (const id of [...windows.keys()]) services.windows.close(id);
    try {
        require('./ops.cjs').closeAllShells();
        require('./tcp.cjs').closeAll();
        require('./lan-signal.cjs').stopServer();
        require('./mcp-server.cjs').stop(); // 不停的话重载后端口仍被旧页面占着，AI 控制无法再开启
    } catch {
        /* 忽略 */
    }
    fileIo.closeAll();
    services.lan.stop();
    try {
        require('./upnp.cjs').unmapAll();
    } catch {
        /* 忽略 */
    }
});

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

expose('services', services);
