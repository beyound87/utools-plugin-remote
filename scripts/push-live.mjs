// 手机提醒线上验证（真实浏览器 + 正式信令服务）：临时测试设备申请口令 → 浏览器打开绑定链接并开启提醒 →
// 设备发一条提醒 → 检查浏览器是否收到推送并弹出通知。用法：node scripts/push-live.mjs <playwright-core 所在目录>
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateIdentity, deriveDeviceCode, signText, registrationPayload } from '../shared/src/identity.js';

const SIGNAL = 'wss://signal.richlyva.com';
const WEB = 'https://remote.richlyva.com';
const { chromium } = await import(pathToFileURL(join(process.argv[2], 'node_modules', 'playwright-core', 'index.mjs')).href);

function open(path) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${SIGNAL}${path}`);
        const inbox = [];
        ws.addEventListener('message', (e) => inbox.push(JSON.parse(e.data)));
        ws.next = async (type, timeout = 8000) => {
            const end = Date.now() + timeout;
            while (Date.now() < end) {
                const i = inbox.findIndex((m) => m.type === type);
                if (i >= 0) return inbox.splice(i, 1)[0];
                await new Promise((r) => setTimeout(r, 100));
            }
            throw new Error('timeout ' + type);
        };
        ws.json = (m) => ws.send(JSON.stringify(m));
        ws.addEventListener('open', () => resolve(ws));
        ws.addEventListener('error', reject);
    });
}

const id = await generateIdentity();
const code = await deriveDeviceCode(id.publicKey, 0);
const ws = await open(`/device/${code}`);
const hello = await ws.next('hello');
ws.json({ type: 'register', publicKey: id.publicKey, codeSalt: 0, signature: await signText(id.privateJwk, registrationPayload({ deviceCode: code, publicKey: id.publicKey, codeSalt: 0, challenge: hello.challenge })), name: '推送测试电脑' });
console.log('registered', (await ws.next('registered')).ok);
ws.json({ type: 'push-token' });
const tok = await ws.next('push-token');

// 普通（非无痕）配置目录：无痕 / 临时配置不允许订阅推送
const profile = join(process.env.TEMP || '/tmp', 'uremote-push-profile');
const ctx = await chromium.launchPersistentContext(profile, { channel: 'msedge', headless: false, args: ['--window-position=-2400,0'] });
const browser = { close: () => ctx.close() };
const out = {};
try {
    await ctx.grantPermissions(['notifications'], { origin: WEB }).catch(() => {});
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('pageerror', e.message));
    await page.goto(`${WEB}/#push=${code}.${tok.token}`);
    await page.waitForSelector('.push-card', { timeout: 15000 });
    await page.waitForFunction(() => navigator.serviceWorker?.controller || navigator.serviceWorker?.ready, null, { timeout: 15000 });
    await page.getByRole('button', { name: '开启提醒' }).click();
    await page.waitForFunction(() => /已开启|失败|不支持|没有允许|失效/.test(document.querySelector('.push-card')?.innerText || ''), null, { timeout: 20000 });
    out.bindText = (await page.locator('.push-card').innerText()).replace(/\s+/g, ' ').slice(0, 120);
    out.deviceNotified = (await ws.next('push-token').catch(() => null))?.count;
    // 让 Service Worker 记录弹出的通知
    const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker', { timeout: 10000 }).catch(() => null));
    ws.json({ type: 'push-event', text: '推送线上测试：有人请求连接' });
    await page.waitForTimeout(8000);
    out.notifications = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.ready;
        return (await reg.getNotifications()).map((n) => n.body);
    });
    out.sw = Boolean(sw);
} finally {
    await browser.close();
    ws.json({ type: 'push-clear' });
    await new Promise((r) => setTimeout(r, 500));
    ws.close();
}
console.log(JSON.stringify(out, null, 1));
process.exit(0);
