'use strict';

// 运维工具（被控端）：远程命令行与任务管理器。
// - 命令行用管道方式运行系统 shell（不是完整终端：不支持全屏类程序，如 vim、top）
// - 只由被控引擎在“完全控制 + 对方授予命令行权限 + SVIP”时调用
const { spawn, execFile } = require('child_process');
const os = require('os');

const isWindows = process.platform === 'win32';
const MAX_SHELLS = 4;
const shells = new Map(); // id → { child, onData, onExit, buffer, timer }
let seq = 0;

/** 可用的 shell */
function shellKinds() {
    // Windows 只提供 PowerShell：cmd 在管道模式下无法正确读取中文输入（cmd 命令可在 PowerShell 中用 cmd /c 运行）
    if (isWindows) return [{ id: 'powershell', name: 'PowerShell' }];
    return [{ id: 'sh', name: process.env.SHELL ? require('path').basename(process.env.SHELL) : 'sh' }];
}

function spawnShell() {
    const home = os.homedir();
    if (isWindows) {
        const root = process.env.SystemRoot || 'C:\\Windows';
        // PowerShell 从标准输入逐行执行；输入输出统一用 UTF-8
        return spawn(`${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, ['-NoLogo', '-NoProfile', '-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; function prompt { "PS $($PWD.Path)> " }'], { cwd: home, windowsHide: true });
    }
    const shell = process.env.SHELL && require('fs').existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/sh';
    // 独立进程组：结束时连同其中运行的程序一起结束
    return spawn(shell, ['-i'], { cwd: home, detached: true, env: { ...process.env, TERM: 'dumb', PS1: '\\u@\\h:\\w$ ' } });
}

/**
 * 打开一个命令行。
 * @param {string} kind
 * @param {(text: string) => void} onData 输出（已合并标准输出与错误，约 60ms 合并一次）
 * @param {(code: number|null) => void} onExit
 */
function openShell(kind, onData, onExit) {
    if (shells.size >= MAX_SHELLS) throw new Error('同时打开的命令行过多');
    if (!shellKinds().some((k) => k.id === kind)) kind = shellKinds()[0].id;
    const child = spawnShell(kind);
    const id = `sh${++seq}`;
    const entry = { child, buffer: '', timer: null, decoder: new TextDecoder('utf-8'), errDecoder: new TextDecoder('utf-8') }; // 两路输出各用一个解码器（共用会把多字节字符拼错）
    const flush = () => {
        entry.timer = null;
        if (!entry.buffer) return;
        const text = entry.buffer;
        entry.buffer = '';
        onData(text);
    };
    const push = (chunk, decoder = entry.decoder) => {
        entry.buffer += decoder.decode(chunk, { stream: true });
        if (entry.buffer.length > 12000) flush();
        else if (!entry.timer) entry.timer = setTimeout(flush, 60);
    };
    child.stdin.on('error', () => {}); // shell 已退出时写入
    child.stdout.on('data', push);
    child.stderr.on('data', (chunk) => push(chunk, entry.errDecoder));
    child.on('error', (error) => onData(`\n[无法启动命令行：${error.message}]\n`));
    child.on('exit', (code) => {
        clearTimeout(entry.timer);
        flush();
        shells.delete(id);
        onExit(code);
    });
    shells.set(id, entry);
    return id;
}

function writeShell(id, text) {
    const entry = shells.get(id);
    if (!entry || typeof text !== 'string' || text.length > 8000) return false;
    entry.child.stdin.write(text.replace(/\r?\n/g, isWindows ? '\r\n' : '\n'));
    return true;
}

/** 结束命令行（连同其中运行的程序） */
function closeShell(id) {
    const entry = shells.get(id);
    if (!entry) return;
    shells.delete(id);
    killTree(entry.child.pid);
}

/**
 * 中断当前运行的命令（Ctrl+C）：管道方式没有终端信号，改为结束命令行下的子进程，命令行本身保留
 * PowerShell 内部命令（如 Get-ChildItem）不是子进程，无法中断，只能“结束并重开”
 */
function interruptShell(id) {
    const entry = shells.get(id);
    const pid = entry?.child.pid;
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (isWindows) {
        const script = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | Where-Object { $_.Name -ne 'conhost.exe' } | ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }`;
        execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', script], { windowsHide: true, timeout: 8000 }, () => {});
    } else {
        try {
            process.kill(-pid, 'SIGINT'); // 交互式 shell 自身忽略 SIGINT，只中断前台命令
        } catch {
            return false;
        }
    }
    return true;
}

function closeAllShells() {
    for (const id of [...shells.keys()]) closeShell(id);
}

function killTree(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    try {
        if (isWindows) execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
        else {
            try {
                process.kill(-pid, 'SIGKILL'); // 整个进程组
            } catch {
                process.kill(pid, 'SIGKILL');
            }
        }
    } catch {
        /* 已退出 */
    }
}

// ---------- 任务管理器 ----------
function run(cmd, args, timeout = 8000) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' }, (error, stdout) => {
            if (error) return reject(error);
            resolve(stdout.toString('utf8'));
        });
    });
}

/** 进程列表：[{ pid, name, mem（字节）, cpu（累计秒，Windows 可能为空）, user }]，按内存从大到小，最多 400 个 */
async function listProcesses() {
    let list = [];
    if (isWindows) {
        // PowerShell 输出 JSON（Get-Process 含 CPU 秒数）；失败时退回 tasklist
        try {
            const json = await run('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process | Select-Object Id,ProcessName,WorkingSet64,CPU,MainWindowTitle | ConvertTo-Json -Compress'], 12000);
            const rows = JSON.parse(json || '[]');
            list = (Array.isArray(rows) ? rows : [rows]).map((r) => ({ pid: r.Id, name: String(r.ProcessName || ''), mem: Number(r.WorkingSet64) || 0, cpu: Number.isFinite(r.CPU) ? Math.round(r.CPU) : null, title: String(r.MainWindowTitle || '').slice(0, 80) }));
        } catch {
            const csv = await run('tasklist', ['/fo', 'csv', '/nh']);
            list = csv.split(/\r?\n/).filter(Boolean).map((line) => {
                const cols = line.match(/"([^"]*)"/g)?.map((c) => c.slice(1, -1)) || [];
                return { pid: Number(cols[1]), name: (cols[0] || '').replace(/\.exe$/i, ''), mem: (Number((cols[4] || '').replace(/[^\d]/g, '')) || 0) * 1024, cpu: null, title: '' };
            });
        }
    } else {
        const out = await run('ps', ['-axo', 'pid=,rss=,time=,comm=']);
        list = out.split('\n').filter(Boolean).map((line) => {
            const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
            if (!m) return null;
            // 累计 CPU 时间格式：[[天-]时:]分:秒
            const [days, rest] = m[3].includes('-') ? m[3].split('-') : ['0', m[3]];
            const cpu = rest.split(':').map(Number).reduce((sum, v) => sum * 60 + (v || 0), 0) + Number(days) * 86400;
            return { pid: Number(m[1]), name: require('path').basename(m[4]), mem: Number(m[2]) * 1024, cpu: Math.round(cpu), title: '' };
        }).filter(Boolean);
    }
    return list.filter((p) => Number.isInteger(p.pid) && p.pid > 0).sort((a, b) => b.mem - a.mem).slice(0, 400);
}

// 不允许结束的进程：系统关键进程与本插件自身（结束它们会蓝屏、注销或让远程中断）
const PROTECTED = /^(system|idle|smss|csrss|wininit|winlogon|services|lsass|lsaiso|svchost|dwm|fontdrvhost|registry|memory compression|secure system|launchd|kernel_task|windowserver|loginwindow|systemd|init|kthreadd|xorg|gnome-shell|kwin_x11|kwin_wayland|utools)$/i;

async function killProcess(pid, name) {
    if (!Number.isInteger(pid) || pid <= 4) throw new Error('不能结束该进程');
    if (pid === process.pid || pid === process.ppid) throw new Error('不能结束 uTools 自身');
    if (PROTECTED.test(String(name || '').replace(/\.exe$/i, ''))) throw new Error('这是系统关键进程，不能结束');
    // 再次核对：名称必须与当前该 PID 的进程一致（防止 PID 已被复用）
    const current = (await listProcesses()).find((p) => p.pid === pid);
    if (!current) throw new Error('进程已不存在');
    if (PROTECTED.test(current.name)) throw new Error('这是系统关键进程，不能结束');
    if (name && current.name.toLowerCase() !== String(name).replace(/\.exe$/i, '').toLowerCase()) throw new Error('进程已变化，请刷新列表');
    if (isWindows) await run('taskkill', ['/PID', String(pid), '/T', '/F']);
    else process.kill(pid, 'SIGTERM');
    return true;
}

/**
 * 快速打开（参考 UU 远程“快速启动”）：只允许下面这些系统工具，名称固定、不接受任意命令或参数。
 * 相当于对方在本机按 Win+R 输入这些名称，需要“控制鼠标和键盘”权限。
 */
const LAUNCH = {
    win32: {
        taskmgr: ['taskmgr.exe', []],
        explorer: ['explorer.exe', []],
        thispc: ['explorer.exe', ['shell:MyComputerFolder']],
        control: ['control.exe', []],
        settings: ['explorer.exe', ['ms-settings:']],
        cmd: ['cmd.exe', ['/c', 'start', 'cmd.exe']],
        powershell: ['cmd.exe', ['/c', 'start', 'powershell.exe']],
        devmgmt: ['mmc.exe', ['devmgmt.msc']],
        services: ['mmc.exe', ['services.msc']],
        notepad: ['notepad.exe', []],
        regedit: ['regedit.exe', []],
        network: ['control.exe', ['ncpa.cpl']]
    },
    darwin: {
        activity: ['open', ['-a', 'Activity Monitor']],
        finder: ['open', ['-a', 'Finder']],
        settings: ['open', ['-a', 'System Settings']],
        terminal: ['open', ['-a', 'Terminal']],
        textedit: ['open', ['-a', 'TextEdit']]
    },
    linux: {
        files: ['xdg-open', [os.homedir()]],
        terminal: ['x-terminal-emulator', []]
    }
};
function launchApps() {
    return Object.keys(LAUNCH[process.platform] || {});
}
function launch(app) {
    const spec = (LAUNCH[process.platform] || {})[app];
    if (!spec) throw new Error('不支持打开这个程序');
    const child = spawn(spec[0], spec[1], { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {});
    child.unref();
    return true;
}

// 图片 / 文本打印脚本（Windows PowerShell 5.1 自带 System.Drawing）：图片按页面等比缩放居中；文本自动换行分页
const PRINT_NET = [
    "$ErrorActionPreference='Stop'",
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Drawing',
    '$f=$env:UREMOTE_PRINT_FILE',
    '$doc=New-Object System.Drawing.Printing.PrintDocument',
    "if(-not $doc.PrinterSettings.IsValid){throw 'no default printer'}",
    "$doc.DocumentName='uRemote'",
    "if($env:UREMOTE_PRINT_KIND -eq 'image'){",
    '  $img=[System.Drawing.Image]::FromFile($f)',
    '  $doc.add_PrintPage({param($s,$e) $b=$e.MarginBounds; $r=[Math]::Min($b.Width/$img.Width,$b.Height/$img.Height); $w=$img.Width*$r; $h=$img.Height*$r; $e.Graphics.DrawImage($img,[single]($b.X+($b.Width-$w)/2),[single]($b.Y+($b.Height-$h)/2),[single]$w,[single]$h); $e.HasMorePages=$false})',
    '}else{',
    '  $script:rest=[IO.File]::ReadAllText($f)',
    "  $font=New-Object System.Drawing.Font('Microsoft YaHei',10)",
    '  $doc.add_PrintPage({param($s,$e) $c=0;$l=0; $e.Graphics.MeasureString($script:rest,$font,$e.MarginBounds.Size,[System.Drawing.StringFormat]::GenericTypographic,[ref]$c,[ref]$l)|Out-Null; $e.Graphics.DrawString($script:rest.Substring(0,$c),$font,[System.Drawing.Brushes]::Black,[System.Drawing.RectangleF]$e.MarginBounds,[System.Drawing.StringFormat]::GenericTypographic); $script:rest=$script:rest.Substring($c); $e.HasMorePages=$script:rest.Length -gt 0})',
    '}',
    '$doc.Print()'
].join(';');

/**
 * 远程打印：交给系统默认打印机。Windows 用文件关联的“打印”动作（PDF 需装有能打印的阅读器），macOS / Linux 用 lp。
 * 路径经环境变量传入，不拼进命令行（防注入）。
 */
function printFile(file) {
    const { spawn } = require('child_process');
    return new Promise((resolve, reject) => {
        const win = process.platform === 'win32';
        const ext = String(file).split('.').pop().toLowerCase();
        // Windows：图片、文本用 .NET 自带的打印组件直接打到默认打印机（不依赖画图 / 记事本，也不弹向导）；PDF 交给已装的阅读器
        const kind = /^(jpe?g|png|bmp|gif|tiff?)$/.test(ext) ? 'image' : ext === 'txt' ? 'text' : 'shell';
        const child = !win
            ? spawn('lp', [file])
            : spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', kind === 'shell' ? '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Start-Process -FilePath $env:UREMOTE_PRINT_FILE -Verb Print -ErrorAction Stop' : PRINT_NET], { windowsHide: true, env: { ...process.env, UREMOTE_PRINT_FILE: file, UREMOTE_PRINT_KIND: kind } });
        let err = '';
        const timer = setTimeout(() => (child.kill(), reject(new Error('打印超时'))), 30000);
        child.stderr?.on('data', (d) => (err += String(d)).length > 2000 && (err = err.slice(-2000)));
        child.on('error', (e) => (clearTimeout(timer), reject(new Error(e.code === 'ENOENT' ? '这台电脑没有可用的打印命令' : e.message))));
        child.on('exit', (code) => {
            clearTimeout(timer);
            if (code === 0) return resolve(true);
            reject(new Error(/No application|没有.*关联|association/i.test(err) ? (ext === 'pdf' ? '对方电脑没有能打印 PDF 的程序（如 Adobe Reader、WPS）' : '对方电脑没有能打印这种文件的程序') : /printer|打印机|destination|no default printer/i.test(err) ? '对方电脑没有可用的默认打印机' : '打印失败'));
        });
    });
}

module.exports = { shellKinds, openShell, writeShell, interruptShell, closeShell, closeAllShells, listProcesses, killProcess, launchApps, launch, printFile };
