// 生成干净的插件发布目录：release/uremote-<版本>/，用 uTools 开发者工具选择该目录打包上架。
// 用法：npm run package:release（会先构建插件）
// 检查：必需文件齐全、无 source map、版本号一致、未残留本机开发地址、未包含密钥形态的字符串。
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'plugin', 'dist');
const pkg = JSON.parse(readFileSync(join(root, 'plugin', 'package.json'), 'utf8'));

execSync('npm run build -w plugin', { cwd: root, stdio: 'inherit' });

const manifest = JSON.parse(readFileSync(join(dist, 'plugin.json'), 'utf8'));
const problems = [];
if (manifest.version !== pkg.version) problems.push(`plugin.json 版本 ${manifest.version} 与 package.json ${pkg.version} 不一致`);

const REQUIRED = ['plugin.json', 'index.html', 'session.html', 'consent.html', 'bar.html', 'annotate.html', 'wall.html', 'sharebar.html', 'appwin.html', 'logo.png', 'preload.js', 'window-preload.js', 'file-io.cjs', 'lan.cjs', 'native/win-host.cjs', 'native/uremote-native.cs', 'native/posix-host.cjs', 'native/linux-input.py', 'native/macos-input.js', 'fs-browse.cjs', 'upnp.cjs', 'ops.cjs', 'tcp.cjs', 'lan-signal.cjs', 'mcp-server.cjs', 'punch.cjs'];
for (const file of REQUIRED) if (!existsSync(join(dist, file))) problems.push(`缺少文件：${file}`);

function walk(dir) {
    return readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        return statSync(full).isDirectory() ? walk(full) : [full];
    });
}

const files = walk(dist);
for (const file of files) {
    const rel = relative(dist, file).replace(/\\/g, '/');
    if (rel.endsWith('.map')) problems.push(`不应包含 source map：${rel}`);
    if (!/\.(js|cjs|html|json|cs|py)$/.test(rel)) continue;
    const text = readFileSync(file, 'utf8');
    // AI 操作（MCP）服务本来就监听本机 47879 端口，不算开发地址
    if (/(ws|http):\/\/(127\.0\.0\.1|localhost)(?!:47879\b)/.test(text)) problems.push(`残留本机开发地址：${rel}（检查 .env.production）`);
    if (/TURN_KEY|CF_ANALYTICS_TOKEN|rtc\.live\.cloudflare\.com/.test(text)) problems.push(`包含服务端密钥相关内容：${rel}`);
    if (/\b[0-9a-f]{64}\b/i.test(text) && !rel.startsWith('assets/')) problems.push(`疑似密钥（64 位十六进制）：${rel}`);
}

if (problems.length) {
    console.error('\n发布检查未通过：\n- ' + problems.join('\n- '));
    process.exit(1);
}

const out = join(root, 'release', `uremote-${pkg.version}`);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(dist, out, { recursive: true });
const size = walk(out).reduce((sum, file) => sum + statSync(file).size, 0);
console.log(`\n发布目录已生成：${out}`);
console.log(`共 ${walk(out).length} 个文件，${(size / 1024).toFixed(0)} KB。用 uTools 开发者工具选择此目录打包上架。`);
