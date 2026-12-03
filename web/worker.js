// 网页版入口：强制 HTTPS（浏览器只在安全上下文提供 WebCrypto，http 访问会无法连接），其余交给静态资源
export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.protocol === 'http:') {
            url.protocol = 'https:';
            return Response.redirect(url.toString(), 301);
        }
        // 禁止被别的网页嵌入（防止诱导点击：把远程画面藏在别人页面里骗用户点“允许”“发送”）
        const res = await env.ASSETS.fetch(request);
        const headers = new Headers(res.headers);
        // 只运行本站自己的脚本：即使哪里出现注入，也执行不了外来脚本、偷不走本机身份密钥
        headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' https: wss:; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
        headers.set('X-Frame-Options', 'DENY');
        headers.set('X-Content-Type-Options', 'nosniff');
        headers.set('Referrer-Policy', 'no-referrer');
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
};
