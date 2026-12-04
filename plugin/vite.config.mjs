import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 插件页面从本地文件加载（origin 为 null），ES module 脚本和 crossorigin 资源会被 CORS 拦截。
 * 生产构建输出经典 IIFE 脚本，并去掉 type="module" / crossorigin（与 uPass 相同）。
 */
function classicScript() {
    return {
        name: 'classic-script',
        apply: 'build',
        transformIndexHtml: {
            order: 'post',
            handler: (html) =>
                html
                    .replace(/<script type="module" crossorigin/g, '<script defer')
                    .replace(/ crossorigin(?=[\s>])/g, '')
        }
    };
}

/**
 * IIFE 构建只支持单入口：所有窗口共用同一份脚本，构建后复制出各窗口页面，
 * 用 <body data-page="..."> 区分要挂载的界面。
 */
const EXTRA_PAGES = ['session', 'consent', 'bar', 'annotate', 'wall', 'sharebar', 'appwin'];
function windowPages() {
    let outDir = 'dist';
    return {
        name: 'window-pages',
        apply: 'build',
        enforce: 'post',
        configResolved(config) {
            outDir = config.build.outDir;
        },
        // index.html 在打包结束后才写入磁盘，此时再复制出各窗口页面
        closeBundle() {
            const dir = resolve(fileURLToPath(new URL('.', import.meta.url)), outDir);
            const html = readFileSync(resolve(dir, 'index.html'), 'utf8');
            if (!html.includes('<body data-page="main">')) throw new Error('index.html 缺少页面标记');
            for (const page of EXTRA_PAGES) {
                writeFileSync(resolve(dir, `${page}.html`), html.replace('<body data-page="main">', `<body data-page="${page}">`));
            }
        }
    };
}

// dist/ 即插件根目录（含 plugin.json / preload.js / logo.png）
export default defineConfig({
    base: './',
    plugins: [vue(), classicScript(), windowPages()],
    resolve: {
        alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) }
    },
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        // uTools 7 内置 Chromium 108，uTools 8 为 132
        target: 'chrome108',
        modulePreload: false,
        rollupOptions: {
            output: { format: 'iife', inlineDynamicImports: true }
        }
    },
    server: { port: 5183, strictPort: true }
});
