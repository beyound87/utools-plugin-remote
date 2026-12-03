// 本机设备身份与密码（仅本机保存，不同步）：设备密钥、设备码、临时密码、无人值守固定密码
import { reactive } from 'vue';
import { local } from '@/platform';
import { settings } from '@/stores/settings';
import { generateIdentity, deriveDeviceCode } from '@uremote/shared/identity';
import { generateTempPassword, createVerifier, checkFixedPassword, REQUEST_PASSWORD } from '@uremote/shared/auth';

export const device = reactive({
    ready: false,
    code: '',
    online: false,
    tempPassword: '',
    unattended: false,
    /** 允许同一 uTools 账号的其他电脑免密连接本机：只存本机，不随账号同步（默认关闭） */
    trust: false,
    /** 已设置设置锁（打开设置需输入密码） */
    settingsLocked: false,
    /** 在线隐身：别人（含我的设备）查询时显示离线，仍可正常连接 */
    stealth: false,
    /** 设备共享：发给别人的限时访问密码 [{ id, label, mode, consent, expiresAt, createdAt }]（不含密码） */
    shares: [],
    error: ''
});

let identity = null;
let state = null; // device.json：{ codeSalt, temp: {password, verifier}, fixed: verifier|null }

export async function loadDevice() {
    identity = local.read('identity.json');
    if (!identity || typeof identity.publicKey !== 'string' || !identity.privateJwk) {
        identity = await generateIdentity();
        local.write('identity.json', identity);
    }
    state = local.read('device.json') || {};
    delete state.wallpaperBackup; // 壁纸备份由被控引擎单独读写，不放进内存状态（否则会被旧值写回）
    delete state.superScreen; // 超级屏标记同理（被控引擎单独读写）
    if (!Number.isInteger(state.codeSalt)) state.codeSalt = 0;
    if (!state.temp || !state.temp.verifier) await rotateTempPassword();
    device.tempPassword = state.temp.password;
    device.unattended = Boolean(state.fixed);
    device.trust = Boolean(state.trust);
    device.settingsLocked = Boolean(state.settingsLock?.hash);
    device.stealth = Boolean(state.stealth);
    state.shares = Array.isArray(state.shares) ? state.shares.filter((s) => s && s.verifier && s.expiresAt > Date.now()) : [];
    syncShares();
    device.code = await deriveDeviceCode(identity.publicKey, state.codeSalt);
    device.ready = true;
    return identity;
}

function persist() {
    // 壁纸备份、超级屏标记由被控引擎单独写入，这里原样保留
    const file = local.read('device.json') || {};
    local.write('device.json', { ...state, ...(file.wallpaperBackup ? { wallpaperBackup: file.wallpaperBackup } : {}), ...(file.superScreen ? { superScreen: file.superScreen } : {}) });
}

/** 临时密码已使用多久（毫秒；旧数据没有时间记为很久以前） */
export function tempPasswordAge() {
    return Date.now() - (state?.temp?.at || 0);
}

export function getIdentity() {
    return identity;
}

export function codeSalt() {
    return state?.codeSalt || 0;
}

/** 信令服务报告设备码冲突、客户端换码成功后记录 */
export function setCodeSalt(salt, code) {
    if (!state || state.codeSalt === salt) return;
    state.codeSalt = salt;
    device.code = code;
    persist();
}

export async function rotateTempPassword() {
    const password = generateTempPassword(settings.tempPasswordStyle);
    state.temp = { password, verifier: await createVerifier(password, 'temp'), at: Date.now() };
    device.tempPassword = password;
    persist();
}

/** 设置或清除无人值守固定密码（只保存派生密钥，不保存明文） */
export async function setFixedPassword(password) {
    const before = state.fixed;
    const next = password == null ? null : await (async () => {
        const problem = checkFixedPassword(password);
        if (problem) throw Object.assign(new Error(problem), { problem: true });
        return createVerifier(password, 'fixed');
    })().catch((e) => (e.problem ? e : Promise.reject(e)));
    if (next instanceof Error) return next.message;
    state.fixed = next;
    try {
        persist();
    } catch {
        state.fixed = before; // 存不进去：还原，不让界面显示一个重启后就没了的密码
        return '保存失败：本机数据文件被占用，请稍后再试';
    }
    device.unattended = Boolean(next);
    return null;
}

/** 更换设备码：换一个设备码序号（同一设备密钥最多 33 个），旧设备码立即失效 */
export async function changeDeviceCode() {
    const used = state.codeSalt;
    let salt = used;
    while (salt === used) salt = crypto.getRandomValues(new Uint8Array(1))[0] % 33;
    const code = await deriveDeviceCode(identity.publicKey, salt);
    state.codeSalt = salt;
    device.code = code;
    persist();
    return code;
}

// ---------- 设置锁（仅本机，不同步）----------
async function hashLock(password, salt) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 200000 }, key, 256);
    return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));

/** 设置或清除设置锁密码（只保存派生值） */
export async function setSettingsLock(password) {
    if (!password) {
        delete state.settingsLock;
    } else {
        const salt = crypto.getRandomValues(new Uint8Array(16));
        state.settingsLock = { salt: toHex(salt), hash: await hashLock(password, salt) };
    }
    device.settingsLocked = Boolean(state.settingsLock);
    persist();
}

/** 校验设置锁密码（错误 5 次后 1 分钟内拒绝） */
let lockFails = 0;
let lockUntil = 0;
export async function checkSettingsLock(password) {
    if (!state.settingsLock?.hash) return true;
    if (Date.now() < lockUntil) return false;
    const ok = (await hashLock(String(password || ''), fromHex(state.settingsLock.salt))) === state.settingsLock.hash;
    if (ok) lockFails = 0;
    else if (++lockFails >= 5) {
        lockFails = 0;
        lockUntil = Date.now() + 60000;
    }
    return ok;
}

// ---------- 设备共享 ----------
function syncShares() {
    device.shares = (state.shares || []).map(({ id, label, mode, consent, expiresAt, createdAt }) => ({ id, label, mode, consent, expiresAt, createdAt }));
}
const SHARE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
/**
 * 新建共享：返回访问密码（只显示这一次，本机只保存校验材料）。
 * @param {{label: string, days: number, mode: 'full'|'view', consent: boolean}} options
 */
export const MAX_SHARES = 5; // 同时有效的共享（每次连接都要逐个校验，太多会变慢、超出上限）
export async function createShare({ label, days, mode, consent }) {
    if ((state.shares || []).filter((s) => s.expiresAt > Date.now()).length >= MAX_SHARES) throw new Error(`最多同时保留 ${MAX_SHARES} 个共享，请先吊销不用的`);
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    const password = [...bytes].map((b) => SHARE_ALPHABET[b % SHARE_ALPHABET.length]).join('');
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    // 需要确认的共享按临时密码处理（总是弹窗）；免确认的按固定密码处理
    const verifier = await createVerifier(password, consent ? 'temp' : 'fixed', `share:${id}`);
    const share = { id, label: String(label || '').trim().slice(0, 30) || '未命名', mode: mode === 'view' ? 'view' : 'full', consent: Boolean(consent), expiresAt: Date.now() + Math.min(90, Math.max(1, days)) * 86400000, createdAt: Date.now(), verifier };
    state.shares = [...(state.shares || []).filter((s) => s.expiresAt > Date.now()), share].slice(-20);
    persist();
    syncShares();
    return password;
}
export function revokeShare(id) {
    state.shares = (state.shares || []).filter((s) => s.id !== id);
    persist();
    syncShares();
}
/** 当前有效的共享（过期的自动忽略） */
export function shareById(id) {
    return (state.shares || []).find((s) => `share:${s.id}` === id && s.expiresAt > Date.now()) || null;
}

// ---------- 一对多演示：临时的只读观看密码（只在内存中，停止演示即失效） ----------
let broadcastVerifier = null;
export async function startBroadcast() {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const password = [...bytes].map((b) => SHARE_ALPHABET[b % SHARE_ALPHABET.length]).join('');
    broadcastVerifier = await createVerifier(password, 'fixed', 'broadcast');
    return password;
}
export function stopBroadcast() {
    broadcastVerifier = null;
}

export function setStealth(value) {
    state.stealth = Boolean(value);
    device.stealth = state.stealth;
    persist();
}

export function setTrust(value) {
    state.trust = Boolean(value);
    device.trust = state.trust;
    persist();
}

// ---------- 扫码连接口令：二维码里不放临时密码，放一个一次性口令 ----------
// 10 分钟有效、用一次即作废、同一时间只有一个（重新打开二维码会换新的）；按临时密码对待：连接时本机仍需点“允许”
const SCAN_TTL_MS = 10 * 60 * 1000;
const SCAN_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
let scanToken = null; // { verifier, until }
let scanSeq = 0;
export async function createScanToken() {
    const seq = ++scanSeq;
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    const token = [...bytes].map((b) => SCAN_ALPHABET[b % SCAN_ALPHABET.length]).join('');
    const verifier = await createVerifier(token, 'temp', 'scan');
    if (seq === scanSeq) scanToken = { verifier, until: Date.now() + SCAN_TTL_MS }; // 并发生成时只认最后一次（与二维码上显示的一致）
    return token;
}
/** 口令被用掉的次数：首页二维码据此立即换一个新口令（否则还显示着已作废的那个，再扫只会“密码错误”） */
export const scanUsed = reactive({ count: 0 });
export function consumeScanToken() {
    scanToken = null;
    scanUsed.count += 1;
}
/** 关闭二维码：口令立即作废（被拍照、截图转发也用不了） */
export function revokeScanToken() {
    scanSeq += 1; // 正在生成中的口令也作废
    scanToken = null;
}
function scanVerifier() {
    if (scanToken && scanToken.until < Date.now()) scanToken = null;
    return scanToken?.verifier || null;
}

// ---------- 交换控制方向：本机正在控制某台电脑时，请它反过来控制本机 ----------
// 口令只发给那台电脑（经加密通道），只认它的设备码（信令服务验签）；60 秒内连上有效，
// 只用于这一次交换：远程进行中保留（对方断网重连还能接上），结束后作废（网络中断留 60 秒重连）
const SWITCH_TTL_MS = 60000;
const switchTokens = new Map(); // 设备码 → { token, verifier, until, active }
export async function createSwitchToken(code) {
    const old = switchTokens.get(code);
    if (old && !old.active && old.until > Date.now() + 15000) return old.token; // 连点：沿用，避免把已发给对方的口令作废
    const token = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    switchTokens.set(code, { token, verifier: await createVerifier(token, 'fixed', 'switch'), until: Date.now() + SWITCH_TTL_MS, active: 0 });
    return token;
}
export function hasSwitchToken(code) {
    const entry = code ? switchTokens.get(code) : null;
    if (entry && !entry.active && entry.until < Date.now()) switchTokens.delete(code);
    return Boolean(entry && (entry.active || entry.until >= Date.now()));
}
/** 对方用口令连上：远程进行中保持有效 */
export function claimSwitchToken(code) {
    const entry = switchTokens.get(code);
    if (!entry) return false;
    entry.active += 1;
    return true;
}
/** 交换来的远程结束：网络中断留 60 秒给对方重连，其余立即作废 */
export function releaseSwitchToken(code, network = false) {
    const entry = switchTokens.get(code);
    if (!entry) return;
    entry.active = Math.max(0, entry.active - 1);
    if (entry.active) return;
    if (network) entry.until = Date.now() + SWITCH_TTL_MS;
    else switchTokens.delete(code);
}
/** 对方拒绝或没回应：作废（没在用时） */
export function revokeSwitchToken(code) {
    if (!switchTokens.get(code)?.active) switchTokens.delete(code);
}

/** 当前可用于验证的密码（临时密码总是可用；开启无人值守时加上固定密码） */
export function currentVerifiers() {
    const list = tempVerifiers();
    if (state.fixed) list.push(state.fixed);
    return list;
}

/** 临时密码（设置里关闭后不可用） */
function tempVerifiers() {
    return settings.tempPasswordOn === false ? [] : [state.temp.verifier];
}

// 账号密钥派生的校验材料（PBKDF2 较慢，按密钥缓存）
const accountVerifierCache = new Map();
async function verifierFor(key, kind, id) {
    const cacheKey = `${id}|${key}`;
    if (!accountVerifierCache.has(cacheKey)) accountVerifierCache.set(cacheKey, await createVerifier(key, kind, id));
    return accountVerifierCache.get(cacheKey);
}

/**
 * 一次连接请求可用的全部校验材料：
 *   account：开启“允许我的设备免密连接”后，同账号设备用账号密钥直接连接（与固定密码同级，不弹窗）
 *   help：本机刚向我的设备求助（10 分钟内），对方可用账号密钥连接，但仍需本机确认（与临时密码同级）
 */
/** 本机当前是否有主动发出的邀请（扫码口令、一对多演示、有效的设备共享）：关闭“允许他人远程协助”时仍可凭邀请连接 */
export function hasInvites() {
    return Boolean(scanVerifier() || broadcastVerifier || (state.shares || []).some((s) => s.expiresAt > Date.now()));
}

export async function sessionVerifiers({ accountKey, trust, helpOpen, allowRequest = false, sharing = false, switchFrom = '', unattendedNow = true, invitesOnly = false }) {
    // 只认邀请（总开关已关、对方不是我的设备）：固定密码、临时密码、免密都不给
    if (invitesOnly) {
        const only = [];
        if (scanVerifier()) only.push(scanVerifier());
        if (sharing && broadcastVerifier) only.push(broadcastVerifier);
        if (sharing) for (const s of [...(state.shares || [])].reverse()) if (s.expiresAt > Date.now() && only.length < 8) only.push(s.verifier);
        return only;
    }
    // 无人值守时段外：固定密码与我的设备免密不可用（临时密码、本机确认的连接不受影响）
    const list = unattendedNow ? currentVerifiers() : tempVerifiers();
    if (!unattendedNow) trust = false;
    if (hasSwitchToken(switchFrom)) list.push(switchTokens.get(switchFrom).verifier);
    if (scanVerifier()) list.push(scanVerifier()); // 扫码口令：与临时密码同级（总要本机确认）
    if (accountKey && trust) list.push(await verifierFor(accountKey, 'fixed', 'account'));
    else if (accountKey && helpOpen) list.push(await verifierFor(accountKey, 'temp', 'help'));
    // 无密码请求控制：与临时密码同级，总是弹窗确认
    if (allowRequest) list.push(await verifierFor(REQUEST_PASSWORD, 'temp', 'request'));
    if (sharing && broadcastVerifier) list.push(broadcastVerifier);
    // 设备共享（SVIP）：最近创建的在前，填满挑战上限（8 项）为止
    if (sharing) for (const s of [...(state.shares || [])].reverse()) if (s.expiresAt > Date.now() && list.length < 8) list.push(s.verifier);
    return list;
}
