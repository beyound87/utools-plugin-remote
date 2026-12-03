import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const { fileIo } = require('../../plugin/public/file-io.cjs');
const CHUNK = 64 * 1024;

function bytes(n, seed = 1) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = (i * 31 + seed) & 255;
    return out;
}
const sha = (data) => createHash('sha256').update(data).digest('hex');

test('folder transfer creates sub folders and stays inside the receive dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'ur-fio-'));
    try {
        const { token } = fileIo.openSink(root, 'a.txt', 3, '项目/src/../../..//深层');
        fileIo.write(token, bytes(3));
        const saved = fileIo.finish(token);
        assert.ok(saved.startsWith(root), 'saved inside root');
        assert.ok(saved.includes(join('项目', 'src', '深层')), `path kept (minus ..): ${saved}`);
        const { token: t2 } = fileIo.openSink(root, '..\\..\\evil.txt', 1, 'C:\\Windows');
        fileIo.write(t2, bytes(1));
        const saved2 = fileIo.finish(t2);
        assert.ok(saved2.startsWith(root), `absolute rel path cannot escape: ${saved2}`);
        // 文件夹下载：隐藏文件夹名保留开头的点，“..x”这种不会变成上级目录
        const { token: t3 } = fileIo.openSink(root, 'config', 1, '仓库/.git/..x');
        fileIo.write(t3, bytes(1));
        const saved3 = fileIo.finish(t3);
        assert.ok(saved3.startsWith(root) && saved3.includes(join('仓库', '.git')), `dot folder kept inside root: ${saved3}`);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('interrupted transfer resumes from the last full chunk and produces identical content', () => {
    const root = mkdtempSync(join(tmpdir(), 'ur-fio-'));
    try {
        const data = bytes(5 * 1024 * 1024 + 123, 7);
        const key = 'k-123';
        const first = fileIo.openSink(root, '视频.mp4', data.length, '', key);
        assert.equal(first.offset, 0);
        const cut = 2 * 1024 * 1024 + 5000; // 中断在块中间
        for (let off = 0; off < cut; off += CHUNK) fileIo.write(first.token, data.subarray(off, Math.min(cut, off + CHUNK)));
        fileIo.abort(first.token, true); // 网络中断：保留部分文件
        assert.ok(readdirSync(root).some((n) => n.endsWith('.uremote-part')), 'partial kept');

        const again = fileIo.openSink(root, '视频.mp4', data.length, '', key);
        assert.equal(again.offset, Math.floor(cut / CHUNK) * CHUNK, 'resume at chunk boundary');
        for (let off = again.offset; off < data.length; off += CHUNK) fileIo.write(again.token, data.subarray(off, Math.min(data.length, off + CHUNK)));
        const saved = fileIo.finish(again.token);
        assert.equal(sha(readFileSync(saved)), sha(data), 'content identical after resume');
        assert.ok(!readdirSync(root).some((n) => n.includes('.uremote-part')), 'partial and meta removed');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('different file with same name does not resume; user cancel deletes partial', () => {
    const root = mkdtempSync(join(tmpdir(), 'ur-fio-'));
    try {
        const size = 3 * 1024 * 1024;
        const a = fileIo.openSink(root, 'x.bin', size, '', 'key-a');
        fileIo.write(a.token, bytes(2 * 1024 * 1024));
        fileIo.abort(a.token, true);
        const b = fileIo.openSink(root, 'x.bin', size, '', 'key-b');
        assert.equal(b.offset, 0, 'other key starts from zero');
        fileIo.abort(b.token, false); // 用户取消：不保留
        const c = fileIo.openSink(root, 'y.bin', size, '', 'key-c');
        fileIo.write(c.token, bytes(100 * 1024));
        fileIo.abort(c.token, true); // 不足 1 MB：不保留
        assert.ok(!existsSync(join(root, 'y.bin.uremote-part')), 'tiny partial not kept');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('folder sync walk lists nested files with size and time, paged', () => {
    const { walk, walkAll } = require('../../plugin/public/fs-browse.cjs');
    const root = mkdtempSync(join(tmpdir(), 'ur-walk-'));
    try {
        const { mkdirSync, writeFileSync } = require('node:fs');
        mkdirSync(join(root, '子目录', '更深'), { recursive: true });
        writeFileSync(join(root, 'a.txt'), 'aa');
        writeFileSync(join(root, '子目录', 'b.txt'), 'bbb');
        writeFileSync(join(root, '子目录', '更深', 'c.txt'), 'c');
        const all = walkAll(root).entries.map((e) => `${e.rel}|${e.name}|${e.size}`).sort();
        assert.deepEqual(all, ['子目录/更深|c.txt|1', '子目录|b.txt|3', '|a.txt|2'].sort());
        const page1 = walk(root, 0, 2);
        assert.equal(page1.entries.length, 2);
        assert.equal(page1.more, true);
        const page2 = walk(root, 2, 2);
        assert.equal(page2.entries.length, 1);
        assert.equal(page2.more, false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('folder sync replaces the same-named file only when asked', () => {
    const root = mkdtempSync(join(tmpdir(), 'ur-rep-'));
    try {
        const { writeFileSync } = require('node:fs');
        writeFileSync(join(root, 'x.txt'), 'old');
        const normal = fileIo.openSink(root, 'x.txt', 3, '', '');
        fileIo.write(normal.token, new TextEncoder().encode('new'));
        assert.notEqual(fileIo.finish(normal.token), join(root, 'x.txt'), 'normal transfer keeps the old file');
        const sync = fileIo.openSink(root, 'x.txt', 4, '', '', true);
        fileIo.write(sync.token, new TextEncoder().encode('sync'));
        assert.equal(fileIo.finish(sync.token), join(root, 'x.txt'));
        assert.equal(readFileSync(join(root, 'x.txt'), 'utf8'), 'sync');
        const broken = fileIo.openSink(root, 'x.txt', 10, '', '', true);
        fileIo.abort(broken.token, false);
        assert.equal(readFileSync(join(root, 'x.txt'), 'utf8'), 'sync', 'aborted sync leaves the file intact');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('remote writes cannot reach autostart, login scripts, keys or network paths', () => {
    const { isProtectedPath, isNetworkPath } = require('../../plugin/public/file-io.cjs');
    const win = String.raw`C:\Users\a\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup\run.bat`;
    if (process.platform === 'win32') {
        assert.equal(isProtectedPath(win), true, 'windows startup folder');
        assert.equal(isProtectedPath(String.raw`C:\Users\a\.ssh\authorized_keys`), true);
        assert.equal(isProtectedPath(String.raw`C:\Windows\System32\x.dll`), true);
        assert.equal(isProtectedPath(String.raw`C:\Users\a\Desktop\tool.bat`), false, 'ordinary folders stay writable');
        assert.equal(isProtectedPath(win.replace('Startup'+String.fromCharCode(92), 'Startup. '+String.fromCharCode(92))), true, 'trailing dots and spaces are stripped like Windows does');
        assert.equal(isProtectedPath(String.raw`C:\Users\a\Documents\WindowsPowerShell\Microsoft.PowerShell_profile.ps1`), true, 'powershell profile');
    } else {
        assert.equal(isProtectedPath('/home/a/.ssh/authorized_keys'), true);
        assert.equal(isProtectedPath('/home/a/.config/autostart/x.desktop'), true);
        assert.equal(isProtectedPath('/Users/a/Library/LaunchAgents/x.plist'), true);
        assert.equal(isProtectedPath('/home/a/docs/a.txt'), false);
    }
    assert.equal(isProtectedPath(join(tmpdir(), '.bashrc')), true, 'shell login scripts');
    assert.equal(isNetworkPath(String.raw`\\10.0.0.9\share`), true);
    assert.equal(isNetworkPath(String.raw`C:\Users`), false);
    const dir = mkdtempSync(join(tmpdir(), 'ur-prot-'));
    assert.throws(() => fileIo.openSink(join(dir, '.ssh'), 'authorized_keys', 10), /不能写入/);
    assert.throws(() => fileIo.openSink(String.raw`\\10.0.0.9\share`, 'a.txt', 10), /接收目录无效/);
    rmSync(dir, { recursive: true, force: true });
});

test('remote read blacklist, exec overwrite and lockout reset bypass', async () => {
    const io = require('../../plugin/public/file-io.cjs');
    const dir = mkdtempSync(join(tmpdir(), 'uremote-sec-'));
    try {
        const data = join(dir, 'uTools');
        io.setSensitiveRoots([data]);
        assert.equal(io.isSecretPath(join(data, 'plugin-local-data', 'device.json')), true, 'uTools data unreadable remotely');
        assert.equal(io.isProtectedPath(join(data, 'plugins', 'x.asar')), true, 'uTools data unwritable remotely');
        assert.equal(io.isSecretPath(join(dir, '.ssh', 'id_rsa')), true);
        assert.equal(io.isSecretPath(join(dir, 'Google', 'Chrome', 'User Data', 'Default', 'Login Data')), true);
        assert.equal(io.isSecretPath(join(dir, 'Desktop', 'a.txt')), false, 'ordinary files stay readable');
        assert.equal(io.isSecretPath('\\\\?\\UNC\\host\\share\\x'), true);
        assert.equal(io.isProtectedPath(join(dir, 'proj', '.git', 'hooks', 'pre-commit')), true);
        assert.throws(() => io.fileIo.openReader('\\\\host\\share\\x.txt'), /路径无效/);
        // 已有程序文件：明确替换被拒；“覆盖”策略改为自动改名
        const { writeFileSync } = require('node:fs');
        writeFileSync(join(dir, 'tool.exe'), 'old');
        assert.throws(() => io.fileIo.openSink(dir, 'tool.exe', 3, '', '', true), /不能覆盖/);
        const sink = io.fileIo.openSink(dir, 'tool.exe', 3, '', '', false, 0, 'overwrite');
        io.fileIo.write(sink.token, new Uint8Array([1, 2, 3]));
        await io.fileIo.finish(sink.token);
        assert.equal(readFileSync(join(dir, 'tool.exe'), 'utf8'), 'old', 'existing program untouched');
        // 改名、删除绕过：Windows 尾点 / 数据流写法、敏感文件改名、程序目录、改回受保护目录名
        const { mkdirSync } = require('node:fs');
        assert.equal(io.isExecutableName('a.exe. '), process.platform === 'win32');
        writeFileSync(join(dir, '.git-credentials'), 'x');
        assert.throws(() => io.assertRemoteMovable(join(dir, '.git-credentials'), join(dir, 'gc.txt')));
        mkdirSync(join(dir, 'App'));
        writeFileSync(join(dir, 'App', 'app.exe'), 'x');
        assert.throws(() => io.assertRemoteMovable(join(dir, 'App')), /程序/);
        mkdirSync(join(dir, 'gx', 'hooks'), { recursive: true });
        writeFileSync(join(dir, 'gx', 'hooks', 'pre-commit'), 'x');
        assert.throws(() => io.assertRemoteMovable(join(dir, 'gx'), join(dir, '.git')));
        mkdirSync(join(dir, 'photos'));
        writeFileSync(join(dir, 'photos', 'a.jpg'), 'x');
        assert.doesNotThrow(() => io.assertRemoteMovable(join(dir, 'photos'), join(dir, 'photos2')), 'ordinary folders movable');
        assert.equal(io.isProtectedPath(join(dir, 'backup~1.zip')), false, 'short-name heuristic spares file names');
        assert.equal(io.isSecretPath(join(dir, 'Vivaldi', 'User Data', 'Default', 'Login Data')), true);
        if (process.platform === 'win32') assert.equal(io.isSecretPath(join(dir, '.git-credentials::$DATA')), true, 'NTFS stream syntax refused');
    } finally {
        io.setSensitiveRoots([]);
        rmSync(dir, { recursive: true, force: true });
    }
    const { createLockout } = await import('../src/lockout.js');
    const global = createLockout({ freeAttempts: 20, maxLockMs: 600000 });
    for (let i = 0; i < 20; i++) assert.equal(global.failure('all').retryAfterMs, 0);
    assert.ok(global.failure('all').retryAfterMs > 0, 'global counter locks after 20');
});

test('resume survives window close, renamed targets, and concurrent receivers', () => {
    const io = require('../../plugin/public/file-io.cjs');
    const dir = mkdtempSync(join(tmpdir(), 'uremote-resume-'));
    try {
        const { writeFileSync } = require('node:fs');
        const MB = 1024 * 1024;
        const size = 3 * MB;
        writeFileSync(join(dir, 'a.zip'), 'existing'); // 已有同名文件：第一次接收会存成 a (1).zip
        const first = io.fileIo.openSink(dir, 'a.zip', size, '', 'key-1');
        io.fileIo.write(first.token, new Uint8Array(2 * MB));
        io.fileIo.closeAll(); // 关窗口：保留部分文件
        assert.ok(existsSync(join(dir, 'a (1).zip.uremote-part')), 'partial kept on close');
        const again = io.fileIo.openSink(dir, 'a.zip', size, '', 'key-1');
        assert.equal(again.offset, 2 * MB, 'resumes into the renamed candidate');
        const twin = io.fileIo.openSink(dir, 'a.zip', size, '', 'key-1');
        assert.equal(twin.offset, 0, 'second concurrent receiver does not share the busy partial');
        io.fileIo.abort(twin.token);
        io.fileIo.abort(again.token);
        const dot = io.fileIo.openSink(dir, '.env', 1, '', '');
        io.fileIo.write(dot.token, new Uint8Array(1));
        assert.ok(io.fileIo.finish(dot.token).endsWith('.env'), 'dot file name kept');
    } finally {
        io.fileIo.closeAll();
        rmSync(dir, { recursive: true, force: true });
    }
});

test('async folder walk matches the sync walk', async () => {
    const { walkAll, walkAllAsync } = require('../../plugin/public/fs-browse.cjs');
    const dir = mkdtempSync(join(tmpdir(), 'uremote-walk-'));
    try {
        const { mkdirSync, writeFileSync } = require('node:fs');
        mkdirSync(join(dir, 'a', 'b'), { recursive: true });
        writeFileSync(join(dir, 'x.txt'), '1');
        writeFileSync(join(dir, 'a', 'b', 'y.txt'), '22');
        const sort = (r) => r.entries.map((e) => `${e.rel}/${e.name}:${e.size}`).sort();
        assert.deepEqual(sort(await walkAllAsync(dir)), sort(walkAll(dir)));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('login-time dotfiles and session autostart dirs stay unwritable', () => {
    const { isProtectedPath } = require('../../plugin/public/file-io.cjs');
    for (const p of ['/home/a/.bash_aliases', '/home/a/.zlogin', '/home/a/.config/environment.d/x.conf', '/home/a/.local/share/applications/x.desktop', '/home/a/.kde/share/autostart/x']) assert.equal(isProtectedPath(p), true, p);
    assert.equal(isProtectedPath('/home/a/proj/.env'), false, 'ordinary dotfiles stay writable');
});

test('remote cannot plant loadable modules next to programs or into auto-load folders', () => {
    const io = require('../../plugin/public/file-io.cjs');
    const dir = mkdtempSync(join(tmpdir(), 'uremote-dll-'));
    try {
        const { writeFileSync } = require('node:fs');
        writeFileSync(join(dir, 'app.exe'), 'x');
        assert.throws(() => io.assertRemoteNewFile(dir, '', 'version.dll'), /有程序的文件夹/);
        assert.doesNotThrow(() => io.assertRemoteNewFile(dir, '', 'notes.txt'));
        assert.doesNotThrow(() => io.assertRemoteNewFile(join(dir, 'empty'), '', 'lib.dll'), 'folder without programs is fine');
        assert.equal(io.isProtectedPath('/home/a/AppData/Roaming/Microsoft/Word/STARTUP/x.dotm'), true);
        assert.equal(io.isProtectedPath('/home/a/AppData/Local/Microsoft/WindowsApps/python.exe'), true);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('remote rich-text clipboard is sanitized and never exceeds one message', async () => {
    const { safeClipboardHtml } = require('../../plugin/public/file-io.cjs');
    assert.equal(safeClipboardHtml('<table><tr><td><b>A</b></td></tr></table>'), '<table><tr><td><b>A</b></td></tr></table>');
    assert.equal(safeClipboardHtml('<p onclick="x()">hi</p><script>alert(1)</script>'), '<p>hi</p>');
    assert.equal(safeClipboardHtml('<a href="file:///C:/x">x</a>'), '', 'local links drop the formatting');
    const { clipboardHtmlFits } = await import('../src/protocol.js');
    assert.ok(clipboardHtmlFits('a', '<b>a</b>'));
    assert.equal(clipboardHtmlFits('字'.repeat(15000), '<p>' + '字'.repeat(15000) + '</p>'), '', 'too big: text only');
});

test('folder names starting with ".." are kept (not treated as escaping the receive dir)', () => {
    const root = mkdtempSync(join(tmpdir(), 'ur-fio-'));
    try {
        const { token } = fileIo.openSink(root, 'a.txt', 2, '..foo/bar');
        fileIo.write(token, bytes(2));
        const saved = fileIo.finish(token);
        assert.ok(saved.startsWith(root), 'saved inside root');
        assert.ok(saved.includes(join('..foo', 'bar')), `kept ..foo: ${saved}`);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
