import { createApp } from 'vue';
import '@uremote/shared/styles/tokens.css';

// 所有窗口共用一份脚本：按页面标记挂载对应界面（开发预览时可用 ?page=session 等查看）
const page = document.body.dataset.page === 'main' ? new URLSearchParams(location.search).get('page') || 'main' : document.body.dataset.page;

const loaders = {
    main: () => import('./MainApp.vue'),
    session: () => import('./windows/SessionApp.vue'),
    consent: () => import('./windows/ConsentApp.vue'),
    bar: () => import('./windows/BarApp.vue'),
    annotate: () => import('./windows/AnnotateApp.vue'),
    wall: () => import('./windows/WallApp.vue'),
    sharebar: () => import('./windows/ShareBarApp.vue'),
    appwin: () => import('./windows/AppWinApp.vue')
};

(loaders[page] || loaders.main)().then((module) => createApp(module.default).mount('#app'));
