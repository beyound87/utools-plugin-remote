import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';

// 网页端部署为 Cloudflare Workers 静态资源（wrangler.jsonc 指向 dist），目标为近年的移动浏览器（iOS Safari 15+ / Android Chrome）
export default defineConfig({
    base: '/',
    plugins: [vue()],
    resolve: {
        alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) }
    },
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        target: ['safari15', 'chrome100']
    },
    server: { port: 5184, strictPort: true, host: true }
});
