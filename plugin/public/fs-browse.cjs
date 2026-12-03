'use strict';

// 远程文件管理器（被控端）：列目录、常用位置、新建文件夹、校验上传目录。
// 只在完全控制模式下由被控引擎调用。删除一律移到回收站（可恢复），不做永久删除。
const fs = require('fs');
const path = require('path');
const os = require('os');
const { isProtectedPath, isNetworkPath, isSecretPath } = require('./file-io.cjs');

const PAGE = 400;

function abs(value) {
    if (typeof value !== 'string' || !value || value.length > 1000 || !path.isAbsolute(value) || isNetworkPath(value)) throw new Error('路径无效'); // 网络路径会泄露本机登录凭据
    return path.resolve(value);
}

/** 常用位置与磁盘 */
function roots(getPath) {
    const places = [];
    const add = (name, dir) => {
        try {
            if (dir && fs.statSync(dir).isDirectory()) places.push({ name, path: dir, kind: 'place' });
        } catch {
            /* 不存在 */
        }
    };
    const home = os.homedir();
    add('桌面', safe(() => getPath('desktop')) || path.join(home, 'Desktop'));
    add('下载', safe(() => getPath('downloads')) || path.join(home, 'Downloads'));
    add('文档', safe(() => getPath('documents')) || path.join(home, 'Documents'));
    add('用户目录', home);
    if (process.platform === 'win32') {
        for (let code = 67; code <= 90; code++) {
            const drive = `${String.fromCharCode(code)}:\\`;
            try {
                fs.accessSync(drive);
                places.push({ name: `${String.fromCharCode(code)} 盘`, path: drive, kind: 'drive' });
            } catch {
                /* 无此盘 */
            }
        }
    } else {
        places.push({ name: '根目录', path: '/', kind: 'drive' });
        // 外接磁盘、U 盘挂载的位置（存在才列出）
        for (const p of process.platform === 'darwin' ? ['/Volumes'] : [path.join('/media', require('os').userInfo().username), '/media', '/mnt']) {
            try {
                if (fs.statSync(p).isDirectory() && !places.some((x) => x.path === p)) places.push({ name: p === '/Volumes' ? '外接磁盘' : p, path: p, kind: 'drive' });
            } catch {
                /* 没有 */
            }
        }
    }
    return places;
}

function safe(fn) {
    try {
        return fn();
    } catch {
        return '';
    }
}

const WALK_MAX = 5000;
const walkCache = new Map(); // 目录 → { at, entries }（分页取同一次遍历的结果）
/** 递归列出文件夹里的所有文件：[{ rel（所在子目录，'' 为顶层）, name, size, mtime }] */
function walkAll(dir, skipSecret = false) {
    const root = abs(dir);
    if (!fs.statSync(root).isDirectory()) throw new Error('不是文件夹');
    const out = [];
    let dirs = 0;
    let truncated = false;
    const visit = (folder, rel, depth) => {
        if (out.length > WALK_MAX || depth > 8 || ++dirs > 20000) return void (truncated = true);
        let items = [];
        try {
            items = fs.readdirSync(folder, { withFileTypes: true });
        } catch {
            return; // 无权限的子目录跳过
        }
        for (const item of items) {
            if (out.length > WALK_MAX) return void (truncated = true);
            const full = path.join(folder, item.name);
            if (skipSecret && isSecretPath(full)) continue; // 远程下载、同步：跳过密钥与浏览器配置等敏感位置
            if (item.isDirectory()) visit(full, rel ? `${rel}/${item.name}` : item.name, depth + 1);
            else if (item.isFile()) {
                try {
                    const stat = fs.statSync(full);
                    out.push({ rel, name: item.name, size: stat.size, mtime: Math.round(stat.mtimeMs) });
                } catch {
                    /* 读不到的文件跳过 */
                }
            }
        }
    };
    visit(root, '', 0);
    if (out.length > WALK_MAX) out.length = WALK_MAX;
    return { path: root, sep: path.sep, entries: out, truncated };
}
/** 异步版（本机文件夹上传 / 同步用）：几千个文件时不卡住远程窗口；结果与 walkAll 相同 */
async function walkAllAsync(dir) {
    const fsp = fs.promises;
    const root = abs(dir);
    if (!(await fsp.stat(root)).isDirectory()) throw new Error('不是文件夹');
    const out = [];
    let dirs = 0;
    let truncated = false;
    const visit = async (folder, rel, depth) => {
        if (out.length > WALK_MAX || depth > 8 || ++dirs > 20000) return void (truncated = true);
        let items = [];
        try {
            items = await fsp.readdir(folder, { withFileTypes: true });
        } catch {
            return; // 无权限的子目录跳过
        }
        for (const item of items) {
            if (out.length > WALK_MAX) return void (truncated = true);
            const full = path.join(folder, item.name);
            if (item.isDirectory()) await visit(full, rel ? `${rel}/${item.name}` : item.name, depth + 1);
            else if (item.isFile()) {
                try {
                    const stat = await fsp.stat(full);
                    out.push({ rel, name: item.name, size: stat.size, mtime: Math.round(stat.mtimeMs) });
                } catch {
                    /* 读不到的文件跳过 */
                }
            }
        }
    };
    await visit(root, '', 0);
    if (out.length > WALK_MAX) out.length = WALK_MAX;
    return { path: root, sep: path.sep, entries: out, truncated };
}
/** 分页版（被控端回复控制端，单条消息有大小上限） */
function walk(dir, offset = 0, pageSize = 300, skipSecret = false) {
    const key = (skipSecret ? 's:' : '') + abs(dir);
    let cached = walkCache.get(key);
    if (!cached || offset === 0 || Date.now() - cached.at > 60000) {
        cached = { at: Date.now(), ...walkAll(dir, skipSecret) };
        walkCache.set(key, cached);
        if (walkCache.size > 10) walkCache.delete(walkCache.keys().next().value);
    }
    const start = Math.max(0, offset);
    return { path: cached.path, sep: cached.sep, total: cached.entries.length, offset: start, entries: cached.entries.slice(start, start + pageSize), more: start + pageSize < cached.entries.length, truncated: cached.truncated };
}

/** 列目录：文件夹在前，按名称排序；分页返回 */
const listCache = new Map(); // 目录 → { at, entries }：翻页时不重复读取整个目录
function list(dir, offset = 0) {
    const target = abs(dir);
    const cached = listCache.get(target);
    if (offset > 0 && cached && Date.now() - cached.at < 30000) return page(target, cached.entries, offset);
    const entries = readEntries(target);
    listCache.set(target, { at: Date.now(), entries });
    if (listCache.size > 20) listCache.delete(listCache.keys().next().value);
    return page(target, entries, offset);
}

function readEntries(target) {
    const names = fs.readdirSync(target, { withFileTypes: true });
    const entries = [];
    for (const item of names) {
        let size = 0;
        let mtime = 0;
        let isDir = item.isDirectory();
        try {
            const stat = fs.statSync(path.join(target, item.name)); // statSync 跟随链接
            if (!isDir && item.isSymbolicLink() && stat.isDirectory()) isDir = true;
            size = isDir ? 0 : stat.size;
            mtime = Math.round(stat.mtimeMs);
        } catch {
            if (!isDir && !item.isFile()) continue; // 无法访问的特殊文件
        }
        entries.push({ name: item.name, dir: isDir, size, mtime });
    }
    entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) : a.dir ? -1 : 1));
    return entries;
}

function page(target, entries, offset) {
    const start = Math.max(0, Number.isInteger(offset) ? offset : 0);
    const parent = path.dirname(target);
    return {
        path: target,
        parent: parent !== target ? parent : '',
        sep: path.sep,
        total: entries.length,
        offset: start,
        entries: entries.slice(start, start + PAGE)
    };
}

function isDir(dir) {
    try {
        return fs.statSync(abs(dir)).isDirectory();
    } catch {
        return false;
    }
}

/** 名称校验：去掉非法字符，不允许跳出所在文件夹 */
function childOf(parent, name, label = '名称', existing = false) {
    const base = abs(parent);
    // 已有文件按原名定位（只拒绝路径分隔符）；新名称去掉非法字符
    const clean = existing ? (/[\\/\u0000]/.test(String(name || '')) ? '' : String(name || '')) : String(name || '').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '').trim();
    if (!clean || clean === '.' || clean === '..' || clean.length > 200) throw new Error(`${label}无效`);
    const target = path.join(base, clean);
    if (path.dirname(target) !== base) throw new Error(`${label}无效`);
    return target;
}

const PROTECTED_MESSAGE = '出于安全考虑，不能修改开机自启动、登录脚本或密钥所在的位置';
function mkdir(parent, name) {
    const target = childOf(parent, name, '文件夹名称');
    if (isProtectedPath(target)) throw new Error(PROTECTED_MESSAGE);
    fs.mkdirSync(target);
    return target;
}

/** 重命名（同一文件夹内）；目标已存在时拒绝，不覆盖 */
function rename(parent, name, next, guard = null) {
    const from = childOf(parent, name, '名称', true);
    const to = childOf(parent, next, '新名称');
    if (isProtectedPath(from) || isProtectedPath(to)) throw new Error(PROTECTED_MESSAGE);
    guard?.(from, to); // 远程请求：按最终路径（去掉非法字符之后）连同文件夹内容再查一遍
    if (from === to) return to;
    if (!fs.existsSync(from)) throw new Error('文件不存在');
    if (fs.existsSync(to)) {
        // 只改大小写（Windows / macOS 不区分大小写）时目标就是源文件本身；否则是另一个文件，拒绝覆盖
        if (process.platform === 'linux' || from.toLowerCase() !== to.toLowerCase()) throw new Error('已有同名文件'); // 不用 ino 判断：Windows、FAT 与网络盘上的 ino 不可靠，会误把两个文件当成同一个而覆盖
    }
    fs.renameSync(from, to);
    return to;
}

/** 移到回收站（可在回收站恢复），不做永久删除 */
async function trash(parent, name, guard = null) {
    const target = childOf(parent, name, '名称', true);
    if (!fs.existsSync(target)) throw new Error('文件不存在');
    guard?.(target);
    let shell = null;
    try {
        shell = require('electron').shell;
    } catch {
        shell = null;
    }
    if (shell && typeof shell.trashItem === 'function') return shell.trashItem(target);
    const ut = typeof window !== 'undefined' ? window.utools : null;
    if (ut && typeof ut.shellTrashItem === 'function') return ut.shellTrashItem(target);
    throw new Error('当前环境不支持移到回收站');
}

module.exports = require('./fs-errors.cjs').wrapFriendly({ roots, list, isDir, mkdir, rename, trash, PAGE, walk, walkAll, walkAllAsync }); // 系统报错统一转成中文
