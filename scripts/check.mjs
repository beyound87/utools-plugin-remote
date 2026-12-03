// 语法检查：preload 与各包源码（不需要构建的纯 JS 文件）
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const roots = ['plugin/public', 'plugin/src', 'shared/src', 'shared/ui', 'shared/test', 'worker/src', 'web/public', 'scripts'];
const files = [];
function walk(dir) {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(js|mjs)$/.test(name)) files.push(path);
    }
}
for (const root of roots) walk(root);
for (const file of files) execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
console.log(`syntax ok: ${files.length} files`);

// 插件所有窗口共用一份样式表：组件里的非 scoped 样式不得直接改 html / body（曾导致隐私屏的黑底和隐藏光标泄漏到主窗口）
const vueFiles = [];
(function walkVue(dir) {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walkVue(path);
        else if (name.endsWith('.vue')) vueFiles.push(path);
    }
})('plugin/src');
const leaks = [];
for (const file of vueFiles) {
    const text = readFileSync(file, 'utf8');
    for (const block of text.matchAll(/<style>([\s\S]*?)<\/style>/g)) {
        for (const rule of block[1].matchAll(/([^{}]+)\{([^}]*)\}/g)) {
            const selector = rule[1].trim();
            const touchesRoot = /(^|,)\s*(html|body)\b/.test(selector) && !/data-page=/.test(selector);
            if (touchesRoot && /background|cursor|overflow|color/.test(rule[2])) leaks.push(`${file}: ${selector}`);
        }
    }
}
// Vue 模板里访问不到 window（点击无反应且不报错，曾两次出现）：只能在 <script> 中调用
for (const file of vueFiles) {
    const text = readFileSync(file, 'utf8');
    const template = /<template>([\s\S]*)<\/template>/.exec(text)?.[1] || '';
    if (/[^\w.]window\./.test(template)) leaks.push(`${file}: 模板中使用了 window.，请改为在 script 中定义函数`);
    // 模板用了翻译函数 tr() 却没导入：构建不报错，运行到那里才出错（曾漏在主窗口的提示消息上）
    if (/[^\w.$]tr\(/.test(template) && !/import \{[^}]*\bt as tr\b[^}]*\}/.test(text)) leaks.push(`${file}: 模板使用了 tr() 但没有 import { t as tr }`);
}
if (leaks.length) {
    console.error('以下全局样式会影响所有窗口，请限定为 body[data-page="…"]：\n' + leaks.join('\n'));
    process.exit(1);
}
console.log(`style scope ok: ${vueFiles.length} vue files`);

// 本机数据文件必须在 preload 的白名单里（否则读写被拒绝，且错误常被吞掉，例如二次验证重启后失效）
{
    const preload = readFileSync('plugin/public/preload.js', 'utf8');
    const allowed = new Set([...(/const LOCAL_FILES = new Set\(\[([^\]]*)\]\)/.exec(preload)?.[1] || '').matchAll(/'([^']+)'/g)].map((m) => m[1]));
    const used = new Set();
    (function scan(dir) {
        for (const name of readdirSync(dir)) {
            const p = join(dir, name);
            if (statSync(p).isDirectory()) scan(p);
            else if (/\.(js|vue)$/.test(name)) for (const m of readFileSync(p, 'utf8').matchAll(/(?:const (?:FILE|GROUP_FILE|WALLPAPER_FILE)\s*=\s*|local\.(?:read|write)\()'([\w.-]+\.json)'/g)) used.add(m[1]);
        }
    })('plugin/src');
    const missing = [...used].filter((n) => !allowed.has(n));
    if (missing.length) {
        console.error('以下本机数据文件不在 preload.js 的 LOCAL_FILES 白名单里：' + missing.join(', '));
        process.exit(1);
    }
    console.log(`local files ok: ${[...used].join(', ')}`);
}
