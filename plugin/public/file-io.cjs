'use strict';

// 文件读写（主窗口与远程会话窗口的 preload 共用）。
// 接收：只写入调用方给定的目录，文件名去除路径与非法字符；先写 .uremote-part 临时文件，收齐后改名，失败删除。
// 发送：按偏移分块读取，不把整个文件读进内存。
const fs = require('fs');
const { friendlyFsError, wrapFriendly } = require('./fs-errors.cjs');
const path = require('path');

const PART_SUFFIX = '.uremote-part';
const META_SUFFIX = '.uremote-part.json'; // 续传信息：{ key, size }
const RESUME_MIN_BYTES = 1024 * 1024; // 至少收到 1 MB 才保留部分文件用于续传
const CHUNK = 64 * 1024; // 与传输分块一致：续传位置取块边界
const STALE_MS = 7 * 24 * 60 * 60 * 1000; // 7 天前中断的部分文件自动清理
const cleaned = new Set();
const MAX_NAME = 200;
const sinks = new Map();
const readers = new Map();
let seq = 0;

function cleanName(name) {
    let value = String(name == null ? '' : name).split(/[\\/]/).pop() || '';
    value = value.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/[. ]+$/, '').trim();
    if (/^\.+$/.test(value)) value = '_'; // 只拦 . 和 ..；.env、.gitignore 这类正常文件名保留（危险的点文件由写入保护拦截）
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(value)) value = `_${value}`;
    // 长度上限：200 个字符且 UTF-8 不超过 200 字节（还要留出接收时临时文件后缀的位置）（Linux / macOS 文件名上限 255 字节，中文一个字占 3 字节）；按完整字符截断，不劈开 emoji
    if (value.length > MAX_NAME || new TextEncoder().encode(value).length > 200) {
        const dot = value.lastIndexOf('.');
        const ext = dot > 0 && value.length - dot <= 16 ? value.slice(dot) : '';
        let base = '';
        let bytes = new TextEncoder().encode(ext).length;
        for (const ch of value.slice(0, value.length - ext.length)) {
            const b = new TextEncoder().encode(ch).length;
            if (bytes + b > 200 || base.length + ch.length + ext.length > MAX_NAME) break;
            base += ch;
            bytes += b;
        }
        value = base + ext;
    }
    return value || '未命名文件';
}

/** 同名文件存在时追加 (1)、(2)… */
function uniquePath(dir, name) {
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let i = 0; i < 10000; i++) {
        const candidate = path.join(dir, i ? `${base} (${i})${ext}` : name);
        if (!fs.existsSync(candidate) && !fs.existsSync(candidate + PART_SUFFIX)) return candidate;
    }
    throw new Error('同名文件过多');
}

/**
 * 远程写入不得触达的位置：开机自启动、登录脚本、SSH 密钥等（写进去等于能在本机执行程序，
 * 而“传文件”权限默认开启、“命令行”默认关闭，不能让前者变相绕过后者）
 */
const PROTECTED_DIRS = [
    /[\\/]microsoft[\\/]windows[\\/]start menu[\\/]programs[\\/]startup([\\/]|$)/i,
    /[\\/]\.ssh([\\/]|$)/i,
    /[\\/]\.config[\\/]autostart([\\/]|$)/i,
    /[\\/]\.config[\\/]systemd([\\/]|$)/i,
    /[\\/]library[\\/]launch(agents|daemons)([\\/]|$)/i,
    /^(\/private)?\/etc([\\/]|$)/i,
    /^\/var\/spool\/cron([\\/]|$)/i,
    /[\\/]\.config[\\/]fish([\\/]|$)/i,
    /[\\/](windows)?powershell[\\/][^\\/]*profile[^\\/]*\.ps1$/i,
    /^[a-z]:[\\/]windows([\\/]|$)/i
];
const PROTECTED_FILES = /^\.(bashrc|bash_profile|bash_login|bash_logout|bash_aliases|profile|zshrc|zprofile|zshenv|zlogin|zlogout|xprofile|xinitrc|xsessionrc|xsession|xclients|gitconfig|npmrc|vimrc|inputrc|pam_environment)$/i;
// 登录 / 桌面会话启动时会读取执行的其他位置
PROTECTED_DIRS.push(
    /[\\/]\.config[\\/](environment\.d|plasma-workspace|openbox|i3|sway|hypr|labwc)([\\/]|$)/i,
    /[\\/]\.kde4?[\\/](share[\\/])?autostart([\\/]|$)/i,
    /[\\/]\.local[\\/](share[\\/]applications|bin)([\\/]|$)/i,
    // Office 启动时自动加载的位置、Windows 应用别名目录（放进去的程序会被自动运行或优先执行）
    /[\\/]microsoft[\\/](word[\\/]startup|excel[\\/]xlstart|addins|templates|windowsapps)([\\/]|$)/i,
    // 解释器 / 工具启动时自动加载执行的位置（写进去等于能执行代码）
    /[\\/](python[^\\/]*[\\/])?(lib[\\/])?site-packages([\\/]|$)/i,
    /[\\/](windows)?powershell[\\/]modules([\\/]|$)/i,
    /[\\/]\.config[\\/](git|nvim|gh|gcloud)([\\/]|$)/i,
    /[\\/]\.(aws|kube|cargo|docker|gnupg|oh-my-zsh|vim)([\\/]|$)/i,
    /([\\/]appdata[\\/]roaming|[\\/]library[\\/]application support|[\\/]\.config)[\\/](code|cursor|code - insiders)[\\/]user([\\/]|$)/i, // VS Code / Cursor 的设置（可配置启动时执行的任务）
    /[\\/]mozilla[\\/]firefox[\\/]profiles([\\/]|$)/i
);
/** 远程新建文件：插件 / 扩展类文件不能放进有程序的文件夹（同目录的程序启动时会加载它，等于替换了程序） */
const LOADABLE_EXT = /\.(dll|ocx|sys|cpl|xll|wll|xlam|dotm|node|asar)$/i;
function assertRemoteNewFile(dir, rel, name) {
    const clean = cleanName(name);
    if (!LOADABLE_EXT.test(effectiveName(clean))) return;
    let folder;
    try {
        folder = path.resolve(dir, ...String(rel || '').split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..'));
        if (!fs.readdirSync(folder).some((n) => /\.(exe|com|scr)$/i.test(n))) return;
    } catch {
        return; // 文件夹还不存在：里面没有程序
    }
    throw new Error('出于安全考虑，不能把这类文件放进有程序的文件夹（已跳过）');
}
/**
 * 远程读取（浏览、下载）不得触达的位置：本插件与 uTools 的数据（含固定密码校验材料、动态码密钥、设备私钥）、
 * SSH / 云服务密钥、浏览器配置（保存的密码与登录状态）、系统凭据 —— 否则“传文件”权限能把一次协助变成永久控制
 */
const SECRET_DIRS = [
    /[\\/]\.(ssh|gnupg|aws|azure|kube|docker|mozilla)([\\/]|$)/i,
    /[\\/]user data([\\/]|$)/i, // Chromium 系浏览器（Chrome、Edge、Brave、Vivaldi、Yandex、QQ、360 等）的配置目录都叫 User Data
    /[\\/](opera software|yandex[\\/]yandexbrowser)([\\/]|$)/i,
    /[\\/]mozilla[\\/]firefox([\\/]|$)/i,
    /[\\/]\.config[\\/](google-chrome|chromium|microsoft-edge|brave)([\\/]|$)/i,
    /[\\/]library[\\/](keychains|cookies)([\\/]|$)/i,
    /[\\/]library[\\/]application support[\\/](google[\\/]chrome|microsoft edge|firefox|brave)/i,
    /[\\/]microsoft[\\/](credentials|protect|crypto|vault)([\\/]|$)/i,
    /[\\/]\.config[\\/](gh|gcloud|rclone)([\\/]|$)/i, // 命令行工具登录凭据
    /[\\/]telegram desktop[\\/]tdata([\\/]|$)/i, // 登录会话
    /[\\/]library[\\/](safari|containers[\\/]com\.apple\.safari)([\\/]|$)/i,
    // 聊天 / 办公软件的登录状态（Electron 应用都存在 Local Storage、leveldb、Cookies 里）
    /[\\/](discord|slack|microsoft[\\/]teams|lark|feishu|dingtalk|tencent[\\/](wechat|qq)|wechat files|xwechat_files|tencent files)([\\/]|$)/i,
    /[\\/](local storage|session storage|indexeddb)([\\/]|$)/i,
    // 保存了服务器密码的工具
    /[\\/](filezilla|winscp|netsarang|navicat|mobaxterm|termius|securecrt)([\\/]|$)/i,
    /[\\/]\.(m2|cargo|gradle)[\\/]/i,
    /[\\/]psreadline([\\/]|$)/i // PowerShell 命令历史（常含输过的密码）
];
const SECRET_FILES = /^(\.(git-credentials|netrc|pgpass|pypirc|npmrc|yarnrc|pip\.conf|env(\..*)?)|cookies(-journal)?|login data|id_(rsa|ed25519|ecdsa|dsa)(\.pub)?|.*\.(kdbx|kdb|ovpn|pfx|p12|keystore|jks))$/i; // 含密码库、证书、VPN 配置
/** 可执行文件与脚本：远程不得覆盖、改名、删除已有的（否则可把正常程序换成恶意程序） */
const EXEC_EXT = /\.(exe|dll|com|scr|msi|msc|pif|bat|cmd|ps1|psm1|vbs|vbe|js|mjs|cjs|jse|wsf|wsh|hta|lnk|url|reg|cpl|sys|jar|sh|command|app|appimage|desktop|asar|node|py|pyw)$/i;
/** Windows 实际使用的文件名：去掉末尾的点和空格、冒号后的数据流部分（“a.exe.”“a.exe::$DATA” 都指向 a.exe） */
function effectiveName(name) {
    const s = String(name || '');
    return process.platform === 'win32' ? s.replace(/:.*$/, '').replace(/[. ]+$/, '') : s;
}
/** 盘符之后仍有冒号：NTFS 数据流写法，可绕过按名称的检查，远程一律拒绝 */
function hasStreamSyntax(target) {
    return process.platform === 'win32' && String(target || '').replace(/^[a-z]:/i, '').includes(':');
}
let sensitiveRoots = []; // 运行时登记：uTools 数据目录、本插件数据目录（远程不可读写）
function setSensitiveRoots(list) {
    sensitiveRoots = (list || []).filter((p) => typeof p === 'string' && p).map((p) => canonicalPath(p));
}
function underRoot(p) {
    const norm = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
    const target = norm(p);
    return sensitiveRoots.some((root) => target === norm(root) || target.startsWith(norm(root).replace(/[\\/]+$/, '') + path.sep));
}
/** 远程读取（浏览、下载）是否落在敏感位置 */
function isSecretPath(target) {
    if (isNetworkPath(target) || hasStreamSyntax(target)) return true;
    const p = canonicalPath(target);
    return underRoot(p) || SECRET_DIRS.some((re) => re.test(p)) || SECRET_FILES.test(path.basename(p));
}
function isExecutableName(name) {
    return EXEC_EXT.test(effectiveName(name));
}
/**
 * 远程改名、删除前的检查：本身不能是敏感 / 受保护位置；是文件夹时浅查两层，里面有程序、脚本或敏感位置也拒绝
 * （否则可把整个程序目录改名或删掉，再建同名目录上传替换品；或把 .config 改走、往里放自启动项再改回来）
 */
function assertRemoteMovable(target, next = '') {
    const deny = (msg) => {
        throw new Error(msg || '出于安全考虑，远程不能改名或删除程序、脚本、密钥或系统关键位置');
    };
    const bad = (p) => hasStreamSyntax(p) || isExecutableName(path.basename(p)) || isProtectedPath(p) || isSecretPath(p);
    if (bad(target) || (next && bad(next))) deny();
    let stat;
    try {
        stat = fs.lstatSync(target);
    } catch {
        return;
    }
    if (!stat.isDirectory()) return;
    // 文件夹：里面的每一项在原位置和改名后的位置都不能是程序、受保护或敏感位置（查三层，最多 3000 项）
    let seen = 0;
    const visit = (dir, rel, depth) => {
        let items = [];
        try {
            items = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const item of items) {
            if (++seen > 3000) deny('文件夹内容太多，出于安全考虑请在对方电脑上直接操作');
            const sub = path.join(rel, item.name);
            if (isExecutableName(item.name) || bad(path.join(target, sub)) || (next && bad(path.join(next, sub)))) deny('出于安全考虑，远程不能改名或删除含有程序、脚本或系统配置的文件夹');
            if (item.isDirectory() && depth < 3) visit(path.join(dir, item.name), sub, depth + 1);
        }
    };
    visit(target, '', 1);
}
/**
 * 判断前先还原成系统实际使用的路径：Windows 会去掉每段末尾的点和空格、展开 8.3 短名（如 START~1），
 * 不还原的话 “Startup.” 之类的写法能绕过检查
 */
function canonicalPath(target) {
    let p = path.resolve(String(target || ''));
    if (process.platform === 'win32') p = p.split(/[\\/]/).map((seg, i) => (i === 0 ? seg : seg.replace(/[. ]+$/, ''))).join('\\');
    // 已存在的最近一级目录用系统真实路径（展开短名、符号链接），再接上不存在的部分
    const rest = [];
    let cur = p;
    for (let i = 0; i < 64; i++) {
        try {
            const real = fs.realpathSync.native(cur);
            return rest.length ? path.join(real, ...rest.reverse()) : real;
        } catch {
            const parent = path.dirname(cur);
            if (parent === cur) break;
            rest.push(path.basename(cur));
            cur = parent;
        }
    }
    return p;
}
function isProtectedPath(target) {
    if (hasStreamSyntax(target)) return true;
    const p = canonicalPath(target);
    // 仍无法展开的 8.3 短名目录：保守拒绝（只看目录段，backup~1.zip 这类文件名不误伤）
    if (process.platform === 'win32' && p.split(/[\\/]/).slice(0, -1).some((seg) => /^[^.~]{1,6}~\d{1,6}(\.[^.]{0,3})?$/.test(seg))) return true;
    return PROTECTED_DIRS.some((re) => re.test(p)) || PROTECTED_FILES.test(path.basename(p)) || underRoot(p) || /[\\/]\.git[\\/](hooks([\\/]|$)|config$)/i.test(p);
}
function assertWritable(target) {
    if (isProtectedPath(target)) throw new Error('出于安全考虑，不能写入开机自启动、登录脚本或密钥所在的位置');
}
/** Windows 网络路径（\\主机\共享）：访问会把本机登录凭据发给对方主机，一律拒绝 */
function isNetworkPath(p) {
    return /^[\\/]{2}/.test(String(p || ''));
}

/** 建目录（已存在就跳过）：Windows 上对盘符根目录（D:\）调用 mkdir 会报 EPERM，接收目录选在根目录时必须先判断 */
function ensureDir(p) {
    try {
        if (fs.statSync(p).isDirectory()) return;
    } catch {
        /* 不存在：下面创建 */
    }
    fs.mkdirSync(p, { recursive: true });
}

function checkDir(dir) {
    if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir) || isNetworkPath(dir)) throw new Error('接收目录无效');
    const resolved = path.resolve(dir);
    assertWritable(resolved);
    ensureDir(resolved);
    return resolved;
}

function freeBytes(dir) {
    try {
        const info = fs.statfsSync(dir);
        return info.bavail * info.bsize;
    } catch {
        return Infinity; // 无法查询时不拦截
    }
}

function closeQuietly(fd) {
    try {
        fs.closeSync(fd);
    } catch {
        /* 已关闭 */
    }
}

/** 文件夹传输：在接收目录下逐级创建子目录（每段清理，结果必须仍在接收目录内） */
function subDir(root, rel) {
    const segments = String(rel || '')
        .split(/[\\/]+/)
        .filter((s) => s && s !== '.' && s !== '..')
        .map((s) => (s.startsWith('.') && s.length > 1 ? '.' + cleanName(s.slice(1)) : cleanName(s))) // 保留 .git 这类隐藏文件夹名
        .slice(0, 12);
    const target = path.resolve(root, ...segments);
    // 用相对路径判断是否仍在接收目录内（接收目录是 C:\ 或 / 这类根目录时也正确）
    const relPath = path.relative(path.resolve(root), target);
    if (relPath && (relPath === '..' || relPath.startsWith('..' + path.sep) || path.isAbsolute(relPath))) throw new Error('文件夹路径无效');
    assertWritable(target); // 先确认能写再建：被拒的文件不在磁盘上留下空文件夹
    ensureDir(target);
    return target;
}

/**
 * 清理接收目录（含文件夹传输建的子目录：逐层查到 12 层、最多 20000 项）里 7 天前中断留下的部分文件；
 * 后台异步进行，不卡住接收；每个目录每次运行只清一次
 */
function cleanStale(dir) {
    if (cleaned.has(dir)) return;
    cleaned.add(dir);
    const fsp = fs.promises;
    (async () => {
        let seen = 0;
        let level = [dir];
        const maxDepth = path.parse(dir).root === path.resolve(dir) ? 0 : 12; // 盘符根目录：只看第一层
        for (let depth = 0; depth <= maxDepth && level.length && seen < 20000; depth++) {
            const next = [];
            for (const folder of level) {
                let items = [];
                try {
                    items = await fsp.readdir(folder, { withFileTypes: true });
                } catch {
                    continue;
                }
                for (const item of items) {
                    if (++seen > 20000) break;
                    const file = path.join(folder, item.name);
                    if (item.isDirectory()) next.push(file);
                    else if (item.name.endsWith(PART_SUFFIX)) {
                        try {
                            const inUse = [...sinks.values()].some((x) => x.temp === file); // 刚被续传接手的不删
                            if (!inUse && Date.now() - (await fsp.stat(file)).mtimeMs > STALE_MS) {
                                await fsp.rm(file, { force: true });
                                await fsp.rm(file.slice(0, -PART_SUFFIX.length) + META_SUFFIX, { force: true });
                            }
                        } catch {
                            /* 忽略 */
                        }
                    }
                }
            }
            level = next;
        }
    })().catch(() => {});
}

/**
 * 查找可续传的部分文件：同大小、同续传标识；返回 { temp, target, offset }。
 * 第一次接收时若已有同名文件会改名为“名称 (1)”等，这些候选名也要查；正被别的接收占用的不算（两个接收同写一个临时文件会损坏）
 */
function findResumable(folder, name, size, key) {
    if (!key) return null;
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    const busy = new Set([...sinks.values()].map((x) => x.temp));
    for (let i = 0; i < 50; i++) {
        const target = path.join(folder, i ? `${base} (${i})${ext}` : name);
        const temp = target + PART_SUFFIX;
        try {
            const meta = JSON.parse(fs.readFileSync(target + META_SUFFIX, 'utf8'));
            if (meta.key !== key || meta.size !== size || busy.has(temp)) continue;
            const have = fs.statSync(temp).size;
            const offset = Math.floor(Math.min(have, size) / CHUNK) * CHUNK;
            if (offset > 0) return { temp, target, offset };
        } catch {
            if (i > 0 && !fs.existsSync(target)) break; // 候选名到头了
        }
    }
    return null;
}

// ---------- 增量传输（覆盖已有的大文件时只传改过的部分；参考 RustDesk 1.4 / rsync） ----------
// 接收方把旧文件按 1MB 分块算摘要发给发送方，发送方只发摘要不同的块；收完后逐块核对发送方给的摘要，全部一致才替换旧文件
const DELTA_BLOCK = 1024 * 1024;
const DELTA_MIN = 1024 * 1024; // 太小的文件整传更快
const DELTA_MAX = 512 * 1024 * 1024; // 算摘要要读一遍旧文件：限制大小，避免卡住界面
const crypto = require('crypto');
/** 每块 SHA-256 的前 12 字节（base64），与网页端 crypto.subtle 算法一致 */
function blockHashes(file, size) {
    const out = [];
    const fd = fs.openSync(file, 'r');
    try {
        const buf = Buffer.allocUnsafe(DELTA_BLOCK);
        for (let off = 0; off < size; off += DELTA_BLOCK) {
            const want = Math.min(DELTA_BLOCK, size - off);
            let got = 0;
            while (got < want) {
                const n = fs.readSync(fd, buf, got, want - got, off + got);
                if (!(n > 0)) break;
                got += n;
            }
            out.push(crypto.createHash('sha256').update(buf.subarray(0, got)).digest().subarray(0, 12).toString('base64'));
        }
    } finally {
        closeQuietly(fd);
    }
    return out;
}

const fileIo = wrapFriendly({
    /**
     * 开始接收一个文件，返回 { token, offset }（offset > 0 表示从断点续传）。
     * @param {string} rel 文件夹传输时的相对子目录
     * @param {string} key 续传标识
     */
    openSink(dir, name, size, rel = '', key = '', replace = false, mtime = 0, policy = 'rename', canDelta = false) {
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('文件大小无效');
        const root = checkDir(dir);
        cleanStale(root);
        const folder = subDir(root, rel);
        assertWritable(folder);
        const clean = cleanName(name);
        const resume = !replace && typeof key === 'string' && key.length <= 80 ? findResumable(folder, clean, size, key) : null;
        // 同名文件处理（设置项）：跳过 / 覆盖 / 自动改名（续传中的文件不受影响）
        if (!resume && !replace && fs.existsSync(path.join(folder, clean))) {
            if (policy === 'skip') throw new Error('同名文件已存在，已跳过');
            if (policy === 'overwrite' && !isExecutableName(clean)) replace = true; // 程序与脚本不覆盖，自动改名保存
        }
        if (size - (resume ? resume.offset : 0) > freeBytes(root) - 64 * 1024 * 1024) throw new Error('接收方磁盘空间不足');
        const token = `sink-${++seq}`;
        if (resume) {
            // 截掉最后不完整的块，从块边界继续写
            fs.truncateSync(resume.temp, resume.offset);
            const fd = fs.openSync(resume.temp, 'r+');
            sinks.set(token, { fd, temp: resume.temp, target: resume.target, root: folder, written: resume.offset, position: resume.offset, size, meta: resume.target + META_SUFFIX, mtime: Number.isSafeInteger(mtime) && mtime > 0 ? mtime : 0 });
            return { token, offset: resume.offset };
        }
        const target = replace ? path.join(folder, clean) : uniquePath(folder, clean);
        if (path.dirname(target) !== folder) throw new Error('文件名无效');
        assertWritable(target);
        if (replace && fs.existsSync(target) && !fs.statSync(target).isFile()) throw new Error('同名的是文件夹，无法替换');
        if (replace && fs.existsSync(target) && isExecutableName(clean)) throw new Error('出于安全考虑，不能覆盖已有的程序或脚本文件（已跳过）');
        // 增量：要覆盖的旧文件够大，发送方也支持：先复制一份旧文件当底稿，只接收改过的块
        if (replace && canDelta === true && size >= DELTA_MIN && size <= DELTA_MAX) {
            const old = fs.statSync(target, { throwIfNoEntry: false });
            if (old && old.isFile() && old.size >= DELTA_MIN && old.size <= DELTA_MAX) {
                const hashes = blockHashes(target, old.size);
                const temp = `${target}.${Date.now().toString(36)}${seq}${PART_SUFFIX}`;
                let fd;
                try {
                    fs.copyFileSync(target, temp);
                    fd = fs.openSync(temp, 'r+');
                } catch (error) {
                    fs.rmSync(temp, { force: true }); // 复制到一半失败（磁盘满等）：不留半截底稿
                    throw error;
                }
                const token = `sink-${++seq}`;
                sinks.set(token, { fd, temp, target, root: folder, written: 0, position: 0, size, meta: null, replace: true, mtime: Number.isSafeInteger(mtime) && mtime > 0 ? mtime : 0, delta: true });
                return { token, offset: 0, delta: { block: DELTA_BLOCK, hashes } };
            }
        }
        const temp = replace ? `${target}.${Date.now().toString(36)}${seq}${PART_SUFFIX}` : target + PART_SUFFIX; // 带时间：上次崩溃留下的临时文件不会撞名
        const fd = fs.openSync(temp, 'wx');
        const meta = target + META_SUFFIX;
        if (key && !replace) fs.writeFileSync(meta, JSON.stringify({ key, size }));
        sinks.set(token, { fd, temp, target, root: folder, written: 0, position: 0, size, meta: key && !replace ? meta : null, replace: Boolean(replace), mtime: Number.isSafeInteger(mtime) && mtime > 0 ? mtime : 0 }); // 保留源文件的修改时间（下载、上传、同步都一样）
        return { token, offset: 0 };
    },
    write(token, data) {
        const sink = sinks.get(token);
        if (!sink) throw new Error('接收已结束');
        if (!(data instanceof Uint8Array)) throw new Error('数据无效');
        if (sink.written + data.length > sink.size) throw new Error('数据超出文件大小');
        try {
            let off = 0;
            while (off < data.length) {
                const n = fs.writeSync(sink.fd, data, off, data.length - off, sink.position + off);
                if (!(n > 0)) throw new Error('写入失败');
                off += n;
            }
        } catch (error) {
            if (error?.code === 'ENOSPC') throw new Error('接收方磁盘空间不足');
            throw friendlyFsError(error);
        }
        sink.position += data.length;
        sink.written += data.length;
        return sink.written;
    },
    /** 增量接收：把改过的块写到指定位置（其余位置保留旧文件的内容） */
    writeAt(token, offset, data) {
        const sink = sinks.get(token);
        if (!sink || !sink.delta) throw new Error('接收已结束');
        if (!(data instanceof Uint8Array) || !Number.isSafeInteger(offset) || offset < 0 || offset + data.length > sink.size) throw new Error('数据超出文件大小');
        try {
            let off = 0;
            while (off < data.length) {
                const n = fs.writeSync(sink.fd, data, off, data.length - off, offset + off);
                if (!(n > 0)) throw new Error('写入失败');
                off += n;
            }
        } catch (error) {
            if (error?.code === 'ENOSPC') throw new Error('接收方磁盘空间不足');
            throw friendlyFsError(error);
        }
        sink.written += data.length;
        return sink.written;
    },
    /** 收齐后改名为正式文件，返回保存路径；增量接收时 verify.hashes 为发送方每块的摘要，逐块核对一致才替换 */
    finish(token, verify = null) {
        const sink = sinks.get(token);
        if (!sink) throw new Error('接收已结束');
        sinks.delete(token);
        if (sink.delta) {
            try {
                fs.ftruncateSync(sink.fd, sink.size); // 新文件比旧的小：截掉多出来的
            } catch (error) {
                closeQuietly(sink.fd);
                fs.rmSync(sink.temp, { force: true });
                throw friendlyFsError(error);
            }
            closeQuietly(sink.fd);
            const want = verify && Array.isArray(verify.hashes) ? verify.hashes : null;
            const got = want && want.length === Math.ceil(sink.size / DELTA_BLOCK) ? blockHashes(sink.temp, sink.size) : null;
            if (!got || got.some((h, i) => h !== want[i])) {
                fs.rmSync(sink.temp, { force: true }); // 旧文件没动
                throw new Error('增量传输校验失败，旧文件未改动，请重试');
            }
            sink.written = sink.size;
        } else closeQuietly(sink.fd);
        if (sink.written !== sink.size) {
            fs.rmSync(sink.temp, { force: true });
            if (sink.meta) fs.rmSync(sink.meta, { force: true });
            throw new Error('文件不完整');
        }
        // 接收期间可能出现了同名文件
        try {
            let target = !sink.replace && fs.existsSync(sink.target) ? uniquePath(sink.root, path.basename(sink.target)) : sink.target;
            const busy = (e) => ['EPERM', 'EBUSY', 'EACCES'].includes(e?.code);
            for (let attempt = 0; ; attempt++) {
                try {
                    fs.renameSync(sink.temp, target);
                    break;
                } catch (e) {
                    // 杀毒软件、索引服务刚好在扫描刚写完的文件：稍等再试
                    if (busy(e) && attempt < 5) {
                        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 + attempt * 100);
                        continue;
                    }
                    // 覆盖时目标文件被占用 / 只读：另存为新名字，不丢已收到的文件
                    if (busy(e) && sink.replace && target === sink.target) {
                        target = uniquePath(sink.root, path.basename(sink.target));
                        attempt = 0;
                        continue;
                    }
                    throw e;
                }
            }
            if (sink.mtime) {
                try {
                    fs.utimesSync(target, new Date(), new Date(sink.mtime)); // 保持源文件的修改时间
                } catch {
                    /* 不影响接收结果 */
                }
            }
            if (sink.meta) fs.rmSync(sink.meta, { force: true });
            return target;
        } catch (error) {
            // 改名仍失败：保留已收完的临时文件和续传信息（重新发送时直接完成，不用再传一遍）
            throw friendlyFsError(error);
        }
    },
    /** 中止接收；keepPartial 且已收到足够数据时保留部分文件，下次发送同一文件可续传 */
    abort(token, keepPartial = false) {
        const sink = sinks.get(token);
        if (!sink) return;
        sinks.delete(token);
        closeQuietly(sink.fd);
        if (keepPartial && sink.meta && sink.written >= RESUME_MIN_BYTES) return;
        fs.rmSync(sink.temp, { force: true });
        if (sink.meta) fs.rmSync(sink.meta, { force: true });
    },
    /** 列出文件夹内所有文件（发送文件夹用）：[{ path, rel }]，最多 10000 个 */
    walk(dir) {
        const root = path.resolve(dir);
        if (!path.isAbsolute(dir) || !fs.statSync(root).isDirectory()) throw new Error('请选择文件夹');
        const base = path.basename(root);
        const out = [];
        const visit = (folder, rel, depth) => {
            if (out.length >= 10000 || depth > 8) return;
            let items;
            try {
                items = fs.readdirSync(folder, { withFileTypes: true });
            } catch {
                return; // 没有权限的子目录：跳过
            }
            for (const item of items) {
                if (out.length >= 10000) return;
                const full = path.join(folder, item.name);
                if (item.isDirectory()) visit(full, rel ? `${rel}/${item.name}` : item.name, depth + 1);
                else if (item.isFile()) out.push({ path: full, rel: rel ? `${base}/${rel}` : base });
            }
        };
        visit(root, '', 0);
        return out;
    },
    /** 打开要发送的文件，返回 { token, name, size } */
    openReader(file) {
        if (typeof file !== 'string' || !path.isAbsolute(file) || isNetworkPath(file)) throw new Error('文件路径无效'); // 网络路径会泄露本机登录凭据
        const stat = fs.statSync(file);
        if (!stat.isFile()) throw new Error('只能发送文件');
        const fd = fs.openSync(file, 'r');
        const token = `reader-${++seq}`;
        readers.set(token, { fd, size: stat.size });
        return { token, name: path.basename(file), size: stat.size, mtime: Math.round(stat.mtimeMs) };
    },
    read(token, offset, length) {
        const reader = readers.get(token);
        if (!reader) throw new Error('文件已关闭');
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || length > 1024 * 1024 || offset + length > reader.size) throw new Error('读取范围无效');
        const buffer = Buffer.alloc(length);
        let done = 0;
        while (done < length) {
            const n = fs.readSync(reader.fd, buffer, done, length - done, offset + done);
            if (!n) break;
            done += n;
        }
        return new Uint8Array(buffer.buffer, buffer.byteOffset, done);
    },
    closeReader(token) {
        const reader = readers.get(token);
        if (!reader) return;
        readers.delete(token);
        closeQuietly(reader.fd);
    },
    /** 窗口关闭时清理未完成的临时文件 */
    closeAll() {
        for (const token of [...sinks.keys()]) fileIo.abort(token, true); // 与网络中断一样保留已收到的部分，下次可续传
        for (const token of [...readers.keys()]) fileIo.closeReader(token);
    }
});

/** 对方发来的富文本只保留排版：去掉可执行 / 可外联的部分；有本地或网络路径链接时整段放弃格式（只写纯文字） */
function safeClipboardHtml(html) {
    let s = String(html || '');
    if (!s) return '';
    s = s.replace(/<(script|iframe|object|embed|style|form|svg|math)\b[\s\S]*?<\/\1\s*>/gi, ''); // 成对的整段去掉（含内容）
    s = s.replace(/<\/?(script|iframe|object|embed|link|meta|style|base|form|svg|math)\b[^>]*>/gi, ''); // 落单的标签
    s = s.replace(/[\s/]on\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, ''); // 属性前可以是空白或“/”
    let unsafe = false;
    s.replace(/[\s/](src|href|background|action|formaction|xlink:href|poster)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi, (m, attr, all, a, b, c) => {
        const url = (a ?? b ?? c ?? '').trim();
        if (url && !/^(https:|data:image\/|#)/i.test(url)) unsafe = true;
        return m;
    });
    if (/url\(\s*['"]?(?!https:|data:image\/)/i.test(s) || /\\\\|file:/i.test(s)) unsafe = true;
    return unsafe ? '' : s;
}

/** 系统剪贴板（文字） */
function createClipboard() {
    let electronClipboard = null;
    try {
        electronClipboard = require('electron').clipboard || null;
    } catch {
        electronClipboard = null;
    }
    // 密码管理器复制密码时会附带这些 Windows 剪贴板标记，表示“不要被监控 / 不进剪贴板历史”：这类内容不同步给对方
    const SENSITIVE_FORMATS = ['ExcludeClipboardContentFromMonitorProcessing', 'Clipboard Viewer Ignore'];
    function sensitive() {
        try {
            if (SENSITIVE_FORMATS.some((format) => electronClipboard.has(format))) return true;
            const history = electronClipboard.readBuffer('CanIncludeInClipboardHistory');
            return Boolean(history && history.length >= 4 && history.readUInt32LE(0) === 0);
        } catch {
            return false;
        }
    }
    let nativeImage = null;
    try {
        nativeImage = require('electron').nativeImage || null;
    } catch {
        nativeImage = null;
    }
    const IMAGE_MAX = 20 * 1024 * 1024;
    const HTML_MAX = 48000; // 一条控制消息放得下的富文本大小；更大时只同步纯文字
    return {
        /** 剪贴板里的图片（PNG），没有图片、内容敏感或过大时返回 null */
        readImage() {
            try {
                if (!electronClipboard || sensitive()) return null;
                const image = electronClipboard.readImage();
                if (!image || image.isEmpty()) return null;
                const png = image.toPNG();
                if (!png.length || png.length > IMAGE_MAX) return null;
                return new Uint8Array(png.buffer, png.byteOffset, png.length);
            } catch {
                return null;
            }
        },
        writeImage(bytes) {
            if (!electronClipboard || !nativeImage || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > IMAGE_MAX) return false;
            const image = nativeImage.createFromBuffer(Buffer.from(bytes));
            if (image.isEmpty()) return false;
            electronClipboard.writeImage(image);
            return true;
        },
        /** 剪贴板里是否只有图片（没有文字） */
        hasImageOnly() {
            try {
                const formats = electronClipboard ? electronClipboard.availableFormats() : [];
                return formats.some((f) => f.startsWith('image/')) && !formats.some((f) => f.startsWith('text/'));
            } catch {
                return false;
            }
        },
        read() {
            try {
                if (electronClipboard && sensitive()) return '';
                return electronClipboard ? electronClipboard.readText() : '';
            } catch {
                return '';
            }
        },
        /** 富文本（HTML，例如从网页、Word、表格复制的带格式内容）；没有或太大时返回空 */
        readHtml() {
            try {
                if (!electronClipboard || sensitive() || !electronClipboard.availableFormats().includes('text/html')) return '';
                const html = electronClipboard.readHTML();
                return html && html.length <= HTML_MAX ? html : '';
            } catch {
                return '';
            }
        },
        write(text, html = '') {
            const value = String(text == null ? '' : text);
            if (!value || value.length > 16000) return false;
            if (electronClipboard) {
                // 带格式的一起写：粘到 Word、表格、邮件里保留格式，粘到记事本里是纯文字
                const clean = typeof html === 'string' && html.length <= HTML_MAX ? safeClipboardHtml(html) : '';
                if (clean) electronClipboard.write({ text: value, html: clean });
                else electronClipboard.writeText(value);
                return true;
            }
            const ut = window.utools;
            return Boolean(ut && typeof ut.copyText === 'function' && ut.copyText(value));
        }
    };
}

/** 剪贴板文件临时目录：删除一天前的批次（每 6 小时最多清理一次，插件长期运行也不会无限累积） */
const cleanedClipDirs = new Map(); // 目录 → 上次清理时间
function cleanClipTemp(dir) {
    if (Date.now() - (cleanedClipDirs.get(dir) || 0) < 6 * 3600000) return dir;
    cleanedClipDirs.set(dir, Date.now());
    try {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            // 打印用的副本 3 小时后就删（插件退出时 10 分钟的定时删除会丢失；不用更短：目录时间不随写入更新，慢速线路上的大文件可能还在接收）
            const maxAge = name.startsWith('print-') ? 3 * 3600000 : 86400000;
            if (/^(clip|print)-[a-z0-9]+$/.test(name) && Date.now() - fs.statSync(full).mtimeMs > maxAge) fs.rmSync(full, { recursive: true, force: true });
        }
    } catch {
        /* 目录不存在 */
    }
    return dir;
}

module.exports = {
    isProtectedPath,
    isNetworkPath,
    isSecretPath,
    isExecutableName,
    safeClipboardHtml,
    assertRemoteMovable,
    assertRemoteNewFile,
    setSensitiveRoots,
    cleanClipTemp, fileIo, createClipboard, cleanName };
