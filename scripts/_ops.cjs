const fs = require('fs');
const f = 'plugin/public/ops.cjs';
let s = fs.readFileSync(f, 'utf8');
const pairs = [
[`    if (isWindows) return [{ id: 'powershell', name: 'PowerShell' }, { id: 'cmd', name: '命令提示符' }];`, `    // Windows 只提供 PowerShell：cmd 在管道模式下无法正确读取中文输入（cmd 命令可在 PowerShell 中用 cmd /c 运行）
    if (isWindows) return [{ id: 'powershell', name: 'PowerShell' }];`],
[`        if (kind === 'cmd') return spawn(\`\${root}\\System32\\cmd.exe\`, ['/Q', '/K', 'chcp 65001>nul'], { cwd: home, windowsHide: true });
`, ``],
[`'[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding`, `'[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding`]];
for (const [a, b] of pairs) { if (!s.includes(a)) throw new Error('missing ' + a.slice(0, 60)); s = s.replace(a, b); }
fs.writeFileSync(f, s);
