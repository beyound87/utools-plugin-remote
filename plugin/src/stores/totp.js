// 二次验证（动态验证码）：固定密码、我的设备免密连接本机时，还要输入手机身份验证器上的 6 位码。
// 密钥只保存在本机（不同步），每台电脑各自一份。
import { reactive } from 'vue';
import { local } from '@/platform';
import { verifyTotp, newTotpSecret, otpauthUrl } from '@uremote/shared/totp';

const FILE = 'totp.json';

function load() {
    try {
        const data = local.read(FILE) || {};
        const valid = typeof data.secret === 'string' && /^[A-Z2-7]{16,64}$/.test(data.secret);
        // 有 secret 字段却格式不对（文件被截断 / 改坏）：不能当成“没开”
        return { secret: valid ? data.secret : '', lastStep: Number(data.lastStep) || 0, broken: !valid && data.secret != null && data.secret !== '' };
    } catch {
        return { secret: '', lastStep: 0, broken: true }; // 文件被占用 / 损坏：不能当成“没开”，否则固定密码会悄悄不再要动态码
    }
}
const saved = load();
// broken：读不出密钥时仍要求动态码（必然校验失败，可在设置里关闭后重新设置），宁可连不上也不能悄悄失效
export const totp = reactive({ enabled: Boolean(saved.secret) || Boolean(saved.broken), broken: Boolean(saved.broken), pending: '' });
let secret = saved.secret;
let lastStep = saved.lastStep;

function persist() {
    // 写不进去时必须让用户知道（否则重启后二次验证会悄悄失效）
    local.write(FILE, { secret, lastStep });
}

/** 开始设置：生成新密钥，返回扫码地址（确认动态码正确后才生效） */
export function beginTotpSetup(account) {
    totp.pending = newTotpSecret();
    return { secret: totp.pending, url: otpauthUrl(totp.pending, account || 'uRemote') };
}
export async function confirmTotpSetup(code) {
    if (!totp.pending) return false;
    const step = await verifyTotp(totp.pending, code);
    if (step === false) return false;
    const prev = { secret, lastStep };
    secret = totp.pending;
    lastStep = step;
    totp.broken = false;
    try {
        persist();
    } catch {
        ({ secret, lastStep } = prev);
        throw new Error('保存失败，二次验证没有开启，请重试');
    }
    totp.pending = '';
    totp.enabled = true;
    return true;
}
export function disableTotp() {
    secret = '';
    lastStep = 0;
    totp.enabled = false;
    totp.broken = false;
    totp.pending = '';
    persist();
}
/** 连接时校验：同一个动态码（同一时间片或更早）只能用一次，防止被偷看后重放 */
export async function checkTotp(code) {
    if (!secret) return false;
    const step = await verifyTotp(secret, code);
    if (step === false || step <= lastStep) return false;
    lastStep = step;
    try {
        persist();
    } catch {
        /* 写盘失败只影响重启后的防重放，不阻止本次验证 */
    }
    return true;
}
