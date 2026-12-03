// uRemote PWA Service Worker：只缓存应用外壳（同源静态资源），实时连接与信令不经过缓存。
//   页面：优先网络，成功时顺便更新离线兜底页；失败时用缓存
//   带哈希的构建产物（/assets/）：内容永不变，优先缓存；只缓存真正的脚本 / 样式 / 图片，
//   不缓存 HTML（文件已随新版本删除时服务器会回首页 HTML，缓存它会让旧页面一直加载失败）
//   其他资源：优先网络，失败用缓存
const CACHE = 'uremote-shell-v2';
const MAX_ASSETS = 80;

self.addEventListener('install', (event) => {
    event.waitUntil(
        (async () => {
            const cache = await caches.open(CACHE);
            await cache.addAll([new Request('/', { cache: 'reload' }), new Request('/manifest.webmanifest', { cache: 'reload' })]); // 绕过 HTTP 缓存，免得预缓存旧页面
            // 首页引用的脚本与样式也先缓存：首次打开后马上断网也能用
            const html = await (await cache.match('/'))?.text();
            const assets = [...new Set([...(html || '').matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]))];
            await cache.addAll(assets).catch(() => {});
        })()
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE && key !== 'uremote-push').map((key) => caches.delete(key))))); // uremote-push：手机提醒的绑定记录
    self.clients.claim();
});

const isHtml = (response) => (response.headers.get('Content-Type') || '').includes('text/html');

async function putAsset(request, response) {
    const cache = await caches.open(CACHE);
    await cache.put(request, response);
    // 只保留最近的若干个构建产物，旧版本文件不会越积越多
    const keys = (await cache.keys()).filter((r) => new URL(r.url).pathname.startsWith('/assets/'));
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(old);
}

// ---------- 手机提醒 ----------
// 推送不带内容：用本机订阅地址算出编号，向信令服务取每台已绑定电脑的最近一条提醒，弹出最新的
async function pushId(endpoint) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))).slice(0, 16);
    return btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
self.addEventListener('push', (event) => {
    event.waitUntil(
        (async () => {
            let text = '';
            try {
                const saved = await (await (await caches.open('uremote-push')).match('/__push'))?.json();
                const sub = await self.registration.pushManager.getSubscription();
                if (saved?.base && sub) {
                    const id = await pushId(sub.endpoint);
                    const items = await Promise.all((saved.items || []).map((x) => fetch(`${saved.base}/push/last?code=${x.code}&id=${encodeURIComponent(id)}&s=${encodeURIComponent(x.secret || '')}`).then((r) => r.json()).then((r) => ({ ...r, from: x.name || x.code })).catch(() => null)));
                    const latest = items.filter((x) => x?.ok && x.text).sort((a, b) => b.at - a.at)[0];
                    if (latest && Date.now() - latest.at < 10 * 60 * 1000) text = latest.text; // 文字里已包含电脑名（由那台电脑生成）
                }
            } catch {
                /* 取不到文字：显示通用提醒 */
            }
            await self.registration.showNotification('uRemote 远程提醒', { body: text || '你的电脑有新的远程连接，请留意', tag: 'uremote', renotify: true, icon: '/icon-192.png', badge: '/icon-192.png' });
        })()
    );
});
self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(
        self.clients.matchAll({ type: 'window' }).then((list) => (list.length ? list[0].focus() : self.clients.openWindow('/')))
    );
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== self.location.origin) return;
    if (request.mode === 'navigate') {
        const network = fetch(request).then((response) => {
            if (response.ok && url.pathname === '/') {
                const copy = response.clone();
                caches.open(CACHE).then((cache) => cache.put('/', copy));
            }
            // 服务端临时出错（如部署瞬间 5xx）：有缓存就先显示缓存的页面，不把错误页给用户
            if (response.status >= 500) return caches.match('/').then((cached) => cached || response);
            return response;
        });
        // 弱网时 4 秒还没回应：先显示缓存的页面（网络回来后下次打开就是新的），不让人对着白屏等
        const fallback = new Promise((resolve) => setTimeout(() => caches.match('/').then((cached) => cached && resolve(cached)), 4000));
        event.respondWith(Promise.race([network.catch(() => caches.match('/').then((cached) => cached || Response.error())), fallback]));
        return;
    }
    if (url.pathname.startsWith('/assets/')) {
        event.respondWith(
            caches.match(request).then(
                (hit) =>
                    hit ||
                    fetch(request).then((response) => {
                        if (response.ok && !isHtml(response)) event.waitUntil(putAsset(request, response.clone()).catch(() => {}));
                        return response;
                    })
            )
        );
        return;
    }
    event.respondWith(fetch(request).catch(() => caches.match(request)));
});
