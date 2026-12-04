import { createApp } from 'vue';
import '@uremote/shared/styles/tokens.css';
import App from './App.vue';

createApp(App).mount('#app');

// PWA：生产环境注册 Service Worker（缓存应用外壳，秒开、弱网可打开）
if ('serviceWorker' in navigator && import.meta.env.PROD) {
    const register = () =>
        navigator.serviceWorker.register('/sw.js').catch(() => {
            /* 不支持或被浏览器禁用时照常使用网页 */
        });
    // 入口模块可能在 load 事件之后才执行（此前因此从未注册成功）：已加载完就立即注册
    navigator.serviceWorker.addEventListener?.('controllerchange', () => {
        if (document.querySelector('.remote')) window.__uremoteReload = true;
        else location.reload();
    });
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
}
