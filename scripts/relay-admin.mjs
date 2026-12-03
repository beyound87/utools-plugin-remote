// uRemote 中继管理工具（老板自用）：白名单增删、查看设备中继用量。
// 管理口令读取顺序：环境变量 UREMOTE_ADMIN_TOKEN → 文件 ../uremote-admin-token.txt（仓库外，不要提交）
//
// 用法：
//   node scripts/relay-admin.mjs whitelist list
//   node scripts/relay-admin.mjs whitelist add 123456789 [备注]
//   node scripts/relay-admin.mjs whitelist remove 123456789
//   node scripts/relay-admin.mjs usage               本月账户中继总量
//   node scripts/relay-admin.mjs usage 123456789     某台设备本月中继用量
// 指定信令地址：环境变量 UREMOTE_SIGNAL（默认 https://signal.richlyva.com）
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const BASE = (process.env.UREMOTE_SIGNAL || 'https://signal.richlyva.com').replace(/\/+$/, '').replace(/^ws/i, 'http');
const tokenFile = join(fileURLToPath(new URL('../..', import.meta.url)), 'uremote-admin-token.txt');
const TOKEN = process.env.UREMOTE_ADMIN_TOKEN || (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '');
if (!TOKEN) {
    console.error(`缺少管理口令：设置环境变量 UREMOTE_ADMIN_TOKEN，或放在 ${tokenFile}`);
    process.exit(1);
}

const gb = (bytes) => (bytes == null ? '未知' : `${(bytes / 1e9).toFixed(2)} GB`);
const code = (value) => String(value || '').replace(/\D/g, '');

async function call(path, init = {}) {
    const res = await fetch(`${BASE}${path}`, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error === 'unauthorized' ? '管理口令不正确' : data.error || `请求失败（${res.status}）`);
    return data;
}

const [cmd, sub, arg, ...rest] = process.argv.slice(2);
try {
    if (cmd === 'whitelist' && sub === 'list') {
        const { codes } = await call('/admin/whitelist');
        if (!codes.length) console.log('白名单为空');
        for (const item of codes) console.log(`${item.code}  ${item.note || ''}  （${new Date(item.at).toLocaleString()} 加入）`);
    } else if (cmd === 'whitelist' && (sub === 'add' || sub === 'remove')) {
        if (code(arg).length !== 9) throw new Error('设备码应为 9 位数字');
        const { codes } = await call('/admin/whitelist', { method: 'POST', body: JSON.stringify({ action: sub, code: code(arg), note: rest.join(' ') }) });
        console.log(`${sub === 'add' ? '已加入' : '已移出'}白名单：${code(arg)}；当前共 ${codes.length} 台`);
    } else if (cmd === 'usage' && !sub) {
        const r = await call('/admin/relay?fresh=1');
        console.log(`本月账户中继总量：${gb(r.total)} / 总闸 ${gb(r.cap)}`);
        console.log(`当前按“${r.tier}”档执行设备额度：免费 ${gb(r.quota.free)}、VIP ${gb(r.quota.vip)}、SVIP ${gb(r.quota.svip)}`);
    } else if (cmd === 'usage' && sub) {
        if (code(sub).length !== 9) throw new Error('设备码应为 9 位数字');
        const r = await call(`/admin/relay?code=${code(sub)}`);
        console.log(`设备 ${code(sub)}（${r.month}）：计入额度 ${gb(r.used)} / 额度 ${gb(r.quota)}（${r.tier}）；实际走中继 ${gb(r.usedAll ?? r.used)}`);
        console.log(`白名单：${r.whitelisted ? '是（不受额度限制）' : '否'}；本月发放中继凭证 ${r.credentials} 次${r.revoked ? '；已因超额吊销' : ''}${r.queryOk === false ? '；用量统计查询失败（检查统计令牌）' : ''}`);
    } else {
        console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 12).join('\n'));
    }
} catch (error) {
    console.error(`失败：${error.message}`);
    process.exit(1);
}
