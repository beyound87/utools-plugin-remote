<script setup>
import { t as tr, locale, setLocale } from '@uremote/shared/i18n';
import Icon from '@uremote/shared/ui/Icon.vue';
import PasswordInput from '@uremote/shared/ui/PasswordInput.vue';
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue';
import { normalizeHours } from '@uremote/shared/hours';
import { settings, signalUrl, receiveDir, TURN_URL, turnCredential, setTurnCredential, displayName } from '@/stores/settings';
import NetCheck from '@uremote/shared/ui/NetCheck.vue';
import MembershipPane from '@/views/MembershipPane.vue';
import { PERMISSIONS } from '@uremote/shared/permissions';
import { device, setFixedPassword, setTrust, rotateTempPassword, changeDeviceCode, setSettingsLock, checkSettingsLock, setStealth, createShare, revokeShare } from '@/stores/device';
import { restartControlled } from '@/engine/controlled';
import { entitlement } from '@/stores/entitlement';
import { tierHas, requiredTierName } from '@uremote/shared/entitlement';
import { svc as services, WEB_URL } from '@/platform';
import { accountKey } from '@/stores/mydevices';
import { STYLES, ACCENTS, RADIUS_MAX } from '@uremote/shared/theme';
import { showToast, MEMBERSHIP_HIDDEN } from '@/useHome';
import { ut, DEFAULT_SIGNAL_URL } from '@/platform';
import { lan } from '@/stores/lan';
import { controlled, queryRelayStatus, startBroadcast, stopBroadcast, endShareSessions, requestPushToken, clearPush } from '@/engine/controlled';
import { connlog, clearLog, trustDevice, untrustDevice, blockDevice, unblockDevice, blockIp, unblockIp, isBlocked } from '@/stores/connlog';
import { formatDeviceCode } from '@uremote/shared/identity';
import { mcp, MCP_URL, setMcpEnabled, setMcpCommands, resetMcpToken, clearMcpLog } from '@/engine/mcp';
import { copyText } from '@/platform';
import { myDevices, resetGroups } from '@/stores/mydevices';
import { totp, beginTotpSetup, confirmTotpSetup, disableTotp } from '@/stores/totp';
import { renderSVG } from 'uqr';
import { invalidIpRules, isPrivateIp } from '@uremote/shared/ipallow';
const ipInvalid = computed(() => invalidIpRules(settings.ipAllow));
// 只按 IP 拉黑的条目（7 天有效）：过期的不再显示
const activeIpBlocks = computed(() => connlog.blockedIps.filter((x) => Date.now() - x.at < 7 * 86400000));
// 连接记录的搜索与筛选（名称、设备码、IP、地点；已连接 / 被拒绝）
const logKeyword = ref('');
const logFilter = ref('all');
const shownLog = computed(() => {
    const k = logKeyword.value.trim().toLowerCase().replace(/\s/g, '');
    return connlog.log
        .filter((r) => logFilter.value === 'all' || (logFilter.value === 'ok' ? r.accepted : !r.accepted))
        .filter((r) => !k || [r.name, r.from, r.ip, r.loc, localizeLocation(r.loc)].some((v) => String(v || '').toLowerCase().replace(/\s/g, '').includes(k)))
        .slice(0, 100);
});
const ipBlockLeft = (x) => `还剩 ${Math.max(1, Math.ceil((x.at + 7 * 86400000 - Date.now()) / 86400000))} 天`;
import { localizeLocation } from '@uremote/shared/geo';
import { viewPrefs, FPS_OPTIONS, CODEC_OPTIONS } from '@uremote/shared/ui/viewPrefs.js';

const props = defineProps({ initialTab: { type: String, default: '' }, highlight: { type: String, default: '' } });
const emit = defineEmits(['back']);
const tab = ref(props.initialTab && !(MEMBERSHIP_HIDDEN && props.initialTab === 'member') ? props.initialTab : 'appearance');
watch(tab, (value) => value === 'network' && queryRelayStatus(), { immediate: true }); // 直接打开网络页也读取一次
watch(() => props.initialTab, (value) => value && (tab.value = value));
const fixed = ref({ open: false, password: '', confirm: '', error: '', saving: false });
const signalDraft = ref(settings.customSignalUrl);

const radiusLabel = computed(() => {
    const r = settings.appearance.radius;
    if (r === 0) return '直角';
    if (r < 0.75) return '小';
    if (r <= 1.25) return '默认';
    return '大';
});

function pickAccent(color) {
    settings.appearance.accent = color;
}

async function saveFixed() {
    if (fixed.value.password !== fixed.value.confirm) {
        fixed.value.error = '两次输入的密码不一致';
        return;
    }
    fixed.value.saving = true;
    const problem = await setFixedPassword(fixed.value.password);
    fixed.value.saving = false;
    if (problem) {
        fixed.value.error = problem;
        return;
    }
    fixed.value = { open: false, password: '', confirm: '', error: '', saving: false };
    showToast('已开启无人值守：可用固定密码直接连接，不再弹窗确认');
}

async function disableFixed() {
    await setFixedPassword(null);
    showToast('已关闭无人值守');
}

const receiveDirText = computed(() => (settings.receiveDir, receiveDir()));

function pickReceiveDir() {
    const picked = ut?.showOpenDialog?.({ title: '选择文件接收目录', defaultPath: receiveDir(), properties: ['openDirectory', 'createDirectory'] });
    if (picked && picked[0]) {
        settings.receiveDir = picked[0];
        showToast('已更改文件接收目录');
    }
}

// ---------- 录像库（接收目录里录下的远程录像：自己录的、被远程时自动录的） ----------
const recs = ref([]);
const playing = ref(null); // { name, url }
const recArmed = ref('');
function loadRecs() {
    try {
        recs.value = services?.recordings?.list(receiveDir()) || [];
    } catch {
        recs.value = [];
    }
}
const onRecEsc = (e) => e.key === 'Escape' && playing.value && (playing.value = null);
window.addEventListener('keydown', onRecEsc);
onBeforeUnmount(() => window.removeEventListener('keydown', onRecEsc));
function playRec(r) {
    playing.value = { name: r.name, url: services.recordings.url(r.path) };
}
async function trashRec(r) {
    if (recArmed.value !== r.path) {
        recArmed.value = r.path;
        setTimeout(() => recArmed.value === r.path && (recArmed.value = ''), 3000);
        return;
    }
    recArmed.value = '';
    try {
        await services.recordings.trash(r.path, receiveDir());
        showToast('已移到回收站');
    } catch (error) {
        showToast(error.message || '删除失败', 'error');
    }
    loadRecs();
}
const recSize = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
watch(() => [tab.value, settings.receiveDir], ([t]) => t === 'files' && loadRecs(), { immediate: true }); // 打开“文件与剪贴板”时刷新

function openReceiveDir() {
    const dir = receiveDir();
    if (dir && ut?.shellOpenPath) ut.shellOpenPath(dir);
}

function toggleTrust(value, box) {
    if (value && !accountKey(true)) {
        if (box) box.checked = false;
        showToast('当前 uTools 版本不支持加密存储，无法开启', 'error');
        return;
    }
    setTrust(value);
    showToast(value ? '已开启：同账号的其他电脑可一键连接本机' : '已关闭我的设备免密连接');
}

const isWindows = services?.platform === 'win32';

async function setPasswordStyle(style) {
    if (settings.tempPasswordStyle === style) return;
    settings.tempPasswordStyle = style;
    await rotateTempPassword();
    showToast(style === 'digits' ? '已改为纯数字临时密码' : style === 'strong' ? '已改为 12 位强临时密码' : '已改为字母数字临时密码');
}

const turnDraft = ref({ url: settings.customTurnUrl, user: settings.customTurnUser, credential: turnCredential() });
// 在自己的云服务器上一键部署中继（Docker 版 coturn）：生成随机密码、填好本页，复制命令到服务器上执行
const turnGuide = ref(false);
const turnHost = ref('');
const turnCmd = computed(() => {
    const host = turnHost.value.trim();
    if (!/^[a-z0-9.-]{3,253}$/i.test(host)) return '';
    const pass = String(turnDraft.value.credential || '');
    const user = String(turnDraft.value.user || '');
    if (!/^[A-Za-z0-9]{8,64}$/.test(pass) || !/^[A-Za-z0-9_-]{1,32}$/.test(user)) return ''; // 只放行安全字符：命令要以 root 执行，不能让特殊字符改变命令含义
    // 不依赖 Docker：用系统包管理器装 coturn（Ubuntu / Debian 用 apt，Alibaba Cloud Linux / CentOS 用 yum），写配置、开机自启
    // 云服务器的公网 IP 是 NAT 映射的：external-ip 写成“公网/内网”，内网地址在服务器上自动取
    const conf = ['listening-port=3478', 'fingerprint', 'lt-cred-mech', `user=${user}:${pass}`, 'realm=uremote', `external-ip=${host}/$(hostname -I | awk '{print $1}')`, 'min-port=49160', 'max-port=49260', 'no-cli', 'no-tls', 'no-dtls', 'no-multicast-peers', 'denied-peer-ip=0.0.0.0-0.255.255.255', 'denied-peer-ip=127.0.0.0-127.255.255.255', 'denied-peer-ip=10.0.0.0-10.255.255.255', 'denied-peer-ip=172.16.0.0-172.31.255.255', 'denied-peer-ip=192.168.0.0-192.168.255.255', 'denied-peer-ip=169.254.0.0-169.254.255.255', 'denied-peer-ip=100.64.0.0-100.127.255.255'].join('\\n');
    return `(command -v apt-get >/dev/null && apt-get update -y && apt-get install -y coturn) || (yum install -y epel-release; yum install -y coturn) || dnf install -y coturn; mkdir -p /etc/coturn && printf "${conf}\\n" | tee /etc/turnserver.conf /etc/coturn/turnserver.conf >/dev/null && (sed -i 's/^#*TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn 2>/dev/null; true) && systemctl enable coturn && systemctl restart coturn && systemctl is-active coturn`;
});
function startTurnGuide() {
    turnGuide.value = !turnGuide.value;
    if (!turnGuide.value) return;
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    if (!/^[A-Za-z0-9]{8,64}$/.test(String(turnDraft.value.credential || '')) || !settings.customTurnUrl) turnDraft.value = { ...turnDraft.value, user: 'uremote', credential: [...bytes].map((b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('') };
}
watch(turnHost, (host) => {
    const h = host.trim();
    if (/^[a-z0-9.-]{3,253}$/i.test(h)) turnDraft.value = { ...turnDraft.value, url: `turn:${h}:3478`, user: 'uremote' };
});
async function copyTurnCmd() {
    try {
        await navigator.clipboard.writeText(turnCmd.value);
        showToast('已复制部署命令');
    } catch {
        showToast('复制失败，请手动选中复制', 'error');
    }
}
function saveTurn() {
    const { url, user, credential } = turnDraft.value;
    const value = url.trim();
    if (value && !TURN_URL.test(value)) return showToast('地址应以 turn: 或 turns: 开头，例如 turn:turn.example.com:3478', 'error');
    settings.customTurnUrl = value;
    settings.customTurnUser = value ? user.trim().slice(0, 200) : '';
    setTurnCredential(value ? credential : '');
    showToast(value ? '已保存，下次连接生效' : '已清除自备中继');
}

// 设置锁：每次打开设置都要输入密码
const unlocked = ref(!device.settingsLocked);
const unlockDraft = ref({ password: '', error: '', busy: false });
async function unlock() {
    unlockDraft.value.busy = true;
    const ok = await checkSettingsLock(unlockDraft.value.password);
    unlockDraft.value = { password: '', error: ok ? '' : '密码错误（连续错误 5 次需等待 1 分钟）', busy: false };
    unlocked.value = ok;
}
const lockForm = ref({ open: false, password: '', confirm: '', error: '' });
async function saveLock() {
    const { password, confirm } = lockForm.value;
    if (password.length < 4) return (lockForm.value.error = '密码至少 4 位');
    if (password !== confirm) return (lockForm.value.error = '两次输入的密码不一致');
    await setSettingsLock(password);
    lockForm.value = { open: false, password: '', confirm: '', error: '' };
    showToast('已开启设置锁：下次打开设置需要输入密码');
}
async function clearLock() {
    await setSettingsLock(null);
    showToast('已关闭设置锁');
}

// 更换设备码：点两次确认
const codeArmed = ref(false);
let codeArmTimer = null;
async function pressChangeCode() {
    if (!codeArmed.value) {
        codeArmed.value = true;
        clearTimeout(codeArmTimer);
        codeArmTimer = setTimeout(() => (codeArmed.value = false), 4000);
        return;
    }
    codeArmed.value = false;
    const code = await changeDeviceCode();
    restartControlled();
    showToast(`设备码已更换为 ${formatDeviceCode(code)}，旧设备码已失效`);
}
// 设备共享（SVIP）
const shareLocked = computed(() => !tierHas(entitlement.value.tier, 'deviceSharing'));
const shareForm = ref({ open: false, label: '', days: 7, mode: 'full', consent: false, created: '' });
async function addShare() {
    if (shareLocked.value) return showToast('设备共享需要 SVIP', 'error');
    const { label, days, mode, consent } = shareForm.value;
    let password = '';
    try {
        password = await createShare({ label, days, mode, consent });
    } catch (error) {
        return showToast(error.message, 'error');
    }
    shareForm.value = { ...shareForm.value, open: false, label: '', created: password };
}
function copyShare() {
    ut?.copyText?.(`设备码：${formatDeviceCode(device.code)}\n访问密码：${shareForm.value.created}`);
    showToast('已复制设备码和访问密码');
}
function shareLeft(s) {
    const days = Math.ceil((s.expiresAt - Date.now()) / 86400000);
    return days > 1 ? `${days} 天后到期` : '1 天内到期';
}

async function beginBroadcast() {
    if (!tierHas(entitlement.value.tier, 'broadcast')) return showToast('一对多演示需要 SVIP', 'error');
    if (await startBroadcast()) showToast('已开始演示');
}
function stopBroadcastNow() {
    stopBroadcast();
    showToast('已结束演示');
}

function toggleStealth(value) {
    setStealth(value);
    restartControlled(); // 重新登记到信令服务
    showToast(value ? '已开启在线隐身：别人看到本机离线，仍可用设备码和密码连接' : '已关闭在线隐身');
}
const autoRecordLocked = computed(() => !tierHas(entitlement.value.tier, 'autoRecord'));

/** 网络诊断附加项：路由器端口映射（决定对方是对称型网络时能否直连） */
async function upnpCheck() {
    if (!services?.upnp) return [];
    const s = await services.upnp.status();
    return [s.usable
        ? { level: 'ok', title: '路由器端口映射：可用', text: `路由器公网地址 ${s.externalIp}。对方网络再严格（如公司多线出口）也能直连。` }
        : { level: 'warn', title: '路由器端口映射：不可用', text: `${s.reason}。对方也是严格网络时只能走中继（较慢）；可在路由器开启 UPnP，或开启 IPv6。` }];
}

/** 中继流量：小于 1 GB 时用 MB 显示，避免一直是 0.00 GB */
function relayText(bytes) {
    const b = Number(bytes) || 0;
    return b < 1e9 ? `${(b / 1e6).toFixed(1)} MB` : `${(b / 1e9).toFixed(2)} GB`;
}

// 二次验证设置
const totpSetup = ref(null); // { secret, qr, code, error }
function startTotp() {
    const { secret, url } = beginTotpSetup(displayName() || '我的电脑');
    totpSetup.value = { secret, qr: renderSVG(url, { border: 1, ecc: 'M' }), code: '', error: '' };
}
async function confirmTotp() {
    const s = totpSetup.value;
    if (!s) return;
    let ok = false;
    try {
        ok = await confirmTotpSetup(s.code);
    } catch (error) {
        s.error = error.message;
        return;
    }
    if (!ok) {
        s.error = '动态码不正确，请确认手机时间准确后重试';
        return;
    }
    totpSetup.value = null;
    showToast('已开启二次验证');
}
const totpOffArmed = ref(false);
function turnOffTotp() {
    if (!totpOffArmed.value) {
        totpOffArmed.value = true;
        setTimeout(() => (totpOffArmed.value = false), 4000);
        return;
    }
    totpOffArmed.value = false;
    try {
        disableTotp();
        showToast('已关闭二次验证');
    } catch {
        showToast('保存失败，请重试', 'error');
    }
}
// 退出所有“我的设备”分组：需要点两次确认
const resetArmed = ref(false);
let resetTimer = null;
function resetMine() {
    if (!resetArmed.value) {
        resetArmed.value = true;
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => (resetArmed.value = false), 4000);
        return;
    }
    resetArmed.value = false;
    resetGroups().then(() => showToast('已把本机从所有设备列表移除')).catch((e) => showToast(e.message, 'error'));
}
/** 导出连接记录为 CSV（Excel 可直接打开） */
function exportLog() {
    // 以 = + - @ 开头的内容在 Excel 里会被当成公式：前面加单引号
    const esc = (v) => {
        const text = String(v ?? '');
        return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
    };
    const rows = [['时间', '设备名称', '设备码', '结果', '时长（分钟）', '位置', 'IP', '线路', '共享', '结束原因', '做了什么']];
    for (const r of connlog.log) rows.push([new Date(r.at).toLocaleString(), r.name, r.from, r.result, r.seconds ? Math.ceil(r.seconds / 60) : '', localizeLocation(r.loc), r.ip, r.route, r.share, r.end, r.acts || '']);
    try {
        const file = services?.saveText?.(`uRemote连接记录-${new Date().toISOString().slice(0, 10)}.csv`, rows.map((r) => r.map(esc).join(',')).join('\r\n'));
        if (file) showToast('已导出连接记录');
    } catch (error) {
        showToast(`导出失败：${error.message}`, 'error');
    }
}

/** 默认显示方式：原始尺寸只记在本机显示偏好里；适应 / 铺满同时写入设置（兼容旧版本） */
function setDefaultView(mode) {
    viewPrefs.view = mode;
    if (mode !== 'original') settings.ctlFit = mode;
}

function saveSignal() {
    const value = signalDraft.value.trim();
    if (value && !/^wss:\/\/\S+$/.test(value)) return showToast('地址应以 wss:// 开头（留空则使用默认地址）', 'error');
    settings.customSignalUrl = value;
    showToast(value ? '已保存，正在重新连接' : '已恢复默认地址，正在重新连接');
}
const nameBefore = ref(''); // 本机名称：改完离开输入框时提示已保存
// 权限预设（参考 RustDesk）：完全访问 / 仅共享屏幕 / 自定义
const permPreset = computed(() => {
    const p = settings.defaultPerms || {};
    const vals = PERMISSIONS.map((x) => p[x.key] === true);
    if (vals.every(Boolean)) return 'full';
    if (vals.every((v) => !v)) return 'view';
    return 'custom';
});
/** 打开“单独设置”时，从当前的默认权限开始（而不是插件启动时的旧快照） */
function toggleTrustedPerms(on) {
    if (on) settings.trustedPerms = { ...settings.defaultPerms };
    settings.trustedPermsOn = on;
}
// 手机提醒的绑定二维码（口令有效期内显示）
const pushQr = computed(() => (controlled.push.token && controlled.push.until > Date.now() && device.code ? renderSVG(`${WEB_URL}/#push=${device.code}.${controlled.push.token}`, { border: 2, ecc: 'M' }) : ''));
let fullArmed = false;
function applyPermPreset(kind) {
    if (kind === 'custom') return showToast('在下方逐项勾选即可');
    if (kind === 'full' && !fullArmed) {
        fullArmed = true;
        setTimeout(() => (fullArmed = false), 4000);
        return showToast('完全访问会同时打开命令行和端口映射，再点一次确认', 'error');
    }
    fullArmed = false;
    settings.defaultPerms = Object.fromEntries(PERMISSIONS.map((x) => [x.key, kind === 'full']));
    showToast(kind === 'full' ? '已设为完全访问：包括命令行和端口映射，请只用于自己的电脑' : '已设为仅共享屏幕：对方只能看，不能操作和传文件');
}
// 本页目录：根据当前页的卡片标题生成；滚动时高亮
const toc = ref([]);
const tocActive = ref(-1);
let tocPane = null;
function paneEl() {
    return document.querySelector('.settings .pane');
}
const ADV_KEY = 'uremote.settingsAdv';
const showAdv = ref(globalThis.localStorage?.getItem(ADV_KEY) === '1');
const advCount = ref(0);
function toggleAdv() {
    showAdv.value = !showAdv.value;
    try {
        globalThis.localStorage?.setItem(ADV_KEY, showAdv.value ? '1' : '0');
    } catch {
        /* 忽略 */
    }
    nextTick(buildToc);
}
function buildToc() {
    const pane = paneEl();
    if (tocPane && tocPane !== pane) tocPane.removeEventListener('scroll', spyToc);
    tocPane = pane;
    if (!pane) return (toc.value = []);
    pane.addEventListener('scroll', spyToc, { passive: true });
    const items = [];
    for (const el of pane.querySelectorAll(':scope > [data-toc]')) delete el.dataset.toc;
    [...pane.children].forEach((el, i) => {
        if (el.classList.contains('sec-h')) items.push({ i: -1 - i, text: el.textContent.trim(), sec: true });
        const hiddenAdv = el.classList.contains('adv') && !showAdv.value; // 收起的高级项不进目录
        const title = el.classList.contains('group') && !hiddenAdv ? el.querySelector(':scope > .title') : null;
        if (title) {
            el.dataset.toc = String(i);
            items.push({ i, text: (title.childNodes[0]?.textContent || title.textContent).trim().slice(0, 18) });
        }
    });
    toc.value = items.filter((t, i) => !t.sec || items.slice(i + 1).find((x) => true)?.sec === false || (items[i + 1] && !items[i + 1].sec)); // 去掉下面没有卡片的分组标题
    advCount.value = pane.querySelectorAll(':scope > .group.adv').length;
    spyToc();
}
function spyToc() {
    const pane = tocPane;
    if (!pane) return;
    const top = pane.getBoundingClientRect().top + 90;
    let active = toc.value.find((t) => !t.sec)?.i ?? -1;
    for (const el of pane.querySelectorAll(':scope > .group[data-toc]')) if (el.getBoundingClientRect().top <= top) active = Number(el.dataset.toc);
    if (pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 4) active = toc.value.filter((t) => !t.sec).at(-1)?.i ?? active; // 到底：高亮最后一项
    tocActive.value = active;
}
function jumpToc(i) {
    tocPane?.querySelector(`:scope > .group[data-toc="${i}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
watch(tab, () => nextTick(buildToc));
onMounted(() => nextTick(buildToc));
onBeforeUnmount(() => tocPane?.removeEventListener('scroll', spyToc));
// AI 操作（MCP）
const mcpTokenShown = ref(false);
const mcpUrl = MCP_URL;
const cliFor = (token) => `claude mcp add --transport http uremote ${mcpUrl} --header "Authorization: Bearer ${token}"`;
const mcpCli = computed(() => cliFor(mcpTokenShown.value ? mcp.token : '••••••••'));
function copy(text, tip) {
    copyText(text);
    showToast(tip);
}
let mcpResetArmed = false;
function resetToken() {
    if (!mcpResetArmed) {
        mcpResetArmed = true;
        setTimeout(() => (mcpResetArmed = false), 3000);
        return showToast('再点一次“重置”确认：已配置的 AI 工具需要换成新令牌');
    }
    mcpResetArmed = false;
    resetMcpToken();
    showToast('已重置令牌');
}
// 被控与安全页较长：小节导航（滚动时固定在顶部）
const SEC_NAV = [['login', '连接与验证'], ['access', '权限与访问控制'], ['privacy', '隐私与提示']];
function jumpTo(id) {
    document.getElementById('sec-' + id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
// 无人值守时段
const WEEKDAYS = [[1, '一'], [2, '二'], [3, '三'], [4, '四'], [5, '五'], [6, '六'], [0, '日']];
// 时间框被清空时回到有效值（界面与实际生效的时段保持一致）
function fixHours() {
    const h = normalizeHours(settings.unattendedHours);
    settings.unattendedHours.start = h.start;
    settings.unattendedHours.end = h.end;
}
function toggleDay(d) {
    const days = settings.unattendedHours.days;
    settings.unattendedHours.days = days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort();
}
const hoursText = computed(() => {
    const h = settings.unattendedHours;
    if (!h.days.length) return '未选择星期，时段内也不可用';
    if (h.start === h.end) return '全天';
    return h.end < h.start ? '跨夜' : '';
});
</script>

<template>
    <div class="settings" :class="{ 'show-adv': showAdv }">
        <header class="head">
            <button class="btn ghost sm back-btn" @click="emit('back')"><Icon name="chevron-left" size="16" />{{ tr('返回') }}</button>
            <b>{{ tr('设置') }}</b>
        </header>
        <div v-if="!unlocked" class="locked">
            <div class="lock-card">
                <b>{{ tr('设置已上锁') }}</b>
                <p class="hint">{{ tr('请输入设置锁密码') }}</p>
                <PasswordInput v-model="unlockDraft.password" class="input" autofocus :placeholder="tr('设置锁密码')" @keydown.enter="unlock" />
                <div v-if="unlockDraft.error" class="err">{{ tr(unlockDraft.error) }}</div>
                <button class="btn primary" :disabled="unlockDraft.busy || !unlockDraft.password" @click="unlock">{{ tr('解锁') }}</button>
            </div>
        </div>
        <div v-else class="body">
            <nav class="tabs">
                <button v-if="!MEMBERSHIP_HIDDEN" :class="{ on: tab === 'member' }" @click="tab = 'member'">{{ tr('会员') }}</button>
                <button :class="{ on: tab === 'appearance' }" @click="tab = 'appearance'">{{ tr('外观') }}</button>
                <button :class="{ on: tab === 'security' }" @click="tab = 'security'">{{ tr('被控与安全') }}</button>
                <button :class="{ on: tab === 'control' }" @click="tab = 'control'">{{ tr('控制别人') }}</button>
                <button :class="{ on: tab === 'files' }" @click="tab = 'files'">{{ tr('文件与剪贴板') }}</button>
                <button :class="{ on: tab === 'log' }" @click="tab = 'log'">{{ tr('连接记录') }}</button>
                <button :class="{ on: tab === 'network' }" @click="tab = 'network'">{{ tr('网络') }}</button>
                <button :class="{ on: tab === 'device' }" @click="tab = 'device'">{{ tr('本机与通用') }}</button>
            </nav>
            <section v-if="tab === 'member' && !MEMBERSHIP_HIDDEN" class="pane">
                <MembershipPane :highlight="highlight" />
            </section>

            <section v-else-if="tab === 'appearance'" class="pane">
                <div class="group">
                    <div class="title">{{ tr('界面风格') }}</div>
                    <div class="styles">
                        <button v-for="s in STYLES" :key="s.id" class="style-card" :class="{ on: settings.appearance.style === s.id }" @click="settings.appearance.style = s.id">
                            <img class="preview-img" :src="`style-previews/${s.id}.jpg`" :alt="tr(s.name)" loading="lazy" />
                            <b>{{ tr(s.name) }}</b>
                            <span class="hint">{{ tr(s.desc) }}</span>
                        </button>
                    </div>
                </div>
                <div class="group">
                    <div class="title">语言 / Language</div>
                    <div class="seg">
                        <button :class="{ on: locale === 'zh' }" @click="setLocale('zh')">中文</button>
                        <button :class="{ on: locale === 'en' }" @click="setLocale('en')">English</button>
                    </div>
                    <div class="hint">{{ tr('切换后，新打开的远程窗口、确认窗口也会使用这个语言') }}</div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('亮暗模式') }}</div>
                    <div class="seg">
                        <button v-for="m in [['auto', tr('跟随系统')], ['light', tr('亮色')], ['dark', tr('暗色')]]" :key="m[0]" :class="{ on: settings.appearance.mode === m[0] }" @click="settings.appearance.mode = m[0]">{{ tr(m[1]) }}</button>
                    </div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('主题色') }}</div>
                    <div class="swatches">
                        <button v-for="a in ACCENTS" :key="a.id" class="swatch" :class="{ on: settings.appearance.accent === a.color }" :style="{ background: a.color }" :title="tr(a.name)" @click="pickAccent(a.color)"></button>
                        <label class="swatch custom" :title="tr('自定义颜色')">
                            <input type="color" :value="settings.appearance.accent" @input="pickAccent($event.target.value)" />
                            <Icon name="plus" size="16" />
                        </label>
                    </div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('圆角') }} <span class="hint">{{ tr(radiusLabel) }}</span></div>
                    <div class="row">
                        <span class="hint">{{ tr('直角') }}</span>
                        <input v-model.number="settings.appearance.radius" class="range grow" type="range" min="0" :max="RADIUS_MAX" step="0.05" />
                        <span class="hint">{{ tr('圆润') }}</span>
                    </div>
                    <div class="demo">
                        <button class="btn primary">{{ tr('按钮') }}</button>
                        <input class="input" :placeholder="tr('输入框')" style="width: 140px" />
                        <span class="chip accent">{{ tr('● 局域网直连') }}</span>
                    </div>
                </div>
            </section>

            <section v-else-if="tab === 'security'" class="pane">
                <nav class="sec-nav"><a v-for="s in SEC_NAV" :key="s[0]" @click.prevent="jumpTo(s[0])">{{ tr(s[1]) }}</a></nav>
                <h3 id="sec-login" class="sec-h">{{ tr('连接与验证') }}</h3>
                <div class="group">
                    <div class="title">{{ tr('无人值守') }}</div>
                    <p class="hint">{{ tr('开启后，用你设置的固定密码连接本机时不再弹窗确认，适合连接自己的公司或家里电脑。需要保持 uTools 运行，并在 uTools 中把本插件设为“隐藏后不退出”。') }}</p>
                    <div v-if="device.unattended" class="row">
                        <span class="chip accent">{{ tr('● 已开启') }}</span>
                        <span class="grow"></span>
                        <button class="btn sm" @click="fixed.open = true">{{ tr('修改密码') }}</button>
                        <button class="btn sm" @click="disableFixed">{{ tr('关闭') }}</button>
                    </div>
                    <button v-else-if="!fixed.open" class="btn soft sm" @click="fixed.open = true">{{ tr('开启无人值守') }}</button>
                    <div v-if="fixed.open" class="fixed">
                        <PasswordInput v-model="fixed.password" class="input" :placeholder="tr('固定密码（至少 8 位，包含字母和数字）')" />
                        <PasswordInput v-model="fixed.confirm" class="input" :placeholder="tr('再输入一次')" @keydown.enter="saveFixed" />
                        <div v-if="fixed.error" class="err">{{ tr(fixed.error) }}</div>
                        <div class="row"><button class="btn primary sm" :disabled="fixed.saving" @click="saveFixed">{{ tr('保存') }}</button><button class="btn sm" @click="fixed.open = false">{{ tr('取消') }}</button></div>
                        <p class="hint">{{ tr('密码只以不可逆的形式保存在本机，不会上传，也不会同步到其他电脑。') }}</p>
                    </div>
                    <label v-if="device.unattended" class="row toggle" style="margin-top: 10px"><input v-model="settings.unattendedHours.enabled" type="checkbox" /> {{ tr('只在指定时段允许无人值守') }}</label>
                    <div v-if="device.unattended && settings.unattendedHours.enabled" class="hours">
                        <div class="days">
                            <button v-for="d in WEEKDAYS" :key="d[0]" type="button" class="day" :class="{ on: settings.unattendedHours.days.includes(d[0]) }" @click="toggleDay(d[0])">{{ tr(d[1]) }}</button>
                        </div>
                        <div class="row">
                            <input v-model="settings.unattendedHours.start" class="input time" type="time" required @change="fixHours" />
                            <span class="hint">{{ tr('至') }}</span>
                            <input v-model="settings.unattendedHours.end" class="input time" type="time" required @change="fixHours" />
                            <span class="hint">{{ tr(hoursText) }}</span>
                        </div>
                        <p class="hint">{{ tr('时段外固定密码和“我的设备免密连接”不可用，信任设备也要本机确认，只能用临时密码。结束时间早于开始时间表示跨夜。到点时已在进行的远程不会被断开。') }}</p>
                    </div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('二次验证（动态码）') }} <span v-if="totp.enabled" class="chip accent">{{ tr('● 已开启') }}</span></div>
                    <p class="hint">{{ tr('开启后，用固定密码或“我的设备免密连接”连接本机时，还要输入你手机身份验证器（微信小程序“腾讯身份验证器”、微软 / 谷歌身份验证器等）上的 6 位动态码。密码即使泄露，别人也连不进来。临时密码连接本来就要本机点允许，不受影响。') }}</p>
                    <p v-if="totp.broken" class="hint warn-text">{{ tr('读不出二次验证的密钥（文件被占用或已损坏），为安全起见固定密码连接暂时无法通过。请关闭后重新开启二次验证。') }}</p>
                    <template v-if="totp.enabled">
                        <button class="btn soft warn-text sm" :class="{ armed: totpOffArmed }" @click="turnOffTotp">{{ totpOffArmed ? tr('再点一次确认关闭') : tr('关闭二次验证') }}</button>
                    </template>
                    <button v-else-if="!totpSetup" class="btn soft sm" @click="startTotp">{{ tr('开启二次验证') }}</button>
                    <div v-if="totpSetup" class="totp-setup">
                        <div class="qr-box" v-html="totpSetup.qr"></div>
                        <div class="totp-steps">
                            <p>{{ tr('1. 用手机身份验证器扫描左侧二维码（或手动输入密钥）') }}</p>
                            <code class="mono secret">{{ totpSetup.secret.replace(/(.{4})/g, '$1 ').trim() }}</code>
                            <p>{{ tr('2. 输入验证器上显示的 6 位数字完成绑定') }}</p>
                            <div class="row">
                                <input v-model="totpSetup.code" class="input mono" maxlength="6" inputmode="numeric" :placeholder="tr('6 位动态码')" style="width: 140px" @keydown.enter="confirmTotp" />
                                <button class="btn primary sm" @click="confirmTotp">{{ tr('确认开启') }}</button>
                                <button class="btn soft sm" @click="totpSetup = null">{{ tr('取消') }}</button>
                            </div>
                            <div v-if="totpSetup.error" class="err">{{ tr(totpSetup.error) }}</div>
                        </div>
                    </div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('我的设备免密连接') }}</div>
                    <label class="row toggle"><input type="checkbox" :checked="device.trust" @change="toggleTrust($event.target.checked, $event.target)" /> {{ tr('允许同一 uTools 账号的其他电脑免密连接本机') }}</label>
                    <p class="hint">{{ tr('开启后，你在其他电脑上登录同一个 uTools 账号，就能在“我的设备”里一键连接本机，不弹窗确认。只影响本机，每台电脑需单独开启。请确保 uTools 账号安全。') }}</p>
                </div>
                <div class="group">
                    <div class="title">{{ tr('设备共享') }} <i v-if="shareLocked" class="tier">SVIP</i></div>
                    <p class="hint">{{ tr('给同事或家人一个限时访问密码，到期自动失效，也可随时吊销。比把固定密码告诉别人更安全。') }}</p>
                    <div v-for="s in device.shares" :key="s.id" class="row item">
                        <span class="grow">{{ tr(s.label) }} <span class="hint">· {{ s.mode === 'view' ? tr('仅查看') : tr('完全控制') }}{{ s.consent ? tr(' · 需我确认') : '' }} · {{ tr(shareLeft(s)) }}</span></span>
                        <button class="btn soft warn-text sm" @click="revokeShare(s.id), endShareSessions(s.id)">{{ tr('吊销') }}</button>
                    </div>
                    <div v-if="shareForm.created" class="share-new">
                        <span>{{ tr('新的访问密码（只显示这一次）：') }}<b class="mono">{{ shareForm.created }}</b></span>
                        <button class="btn sm" @click="copyShare">{{ tr('复制设备码和密码') }}</button>
                        <button class="btn soft sm" @click="shareForm.created = ''">{{ tr('我已记下') }}</button>
                    </div>
                    <button v-if="!shareForm.open" class="btn sm" :disabled="shareLocked" @click="shareForm.open = true">{{ tr('新建共享') }}</button>
                    <div v-else class="fixed">
                        <input v-model="shareForm.label" class="input" maxlength="30" :placeholder="tr('给谁用（例如：同事小王）')" />
                        <div class="seg"><button v-for="d in [1, 7, 30, 90]" :key="d" :class="{ on: shareForm.days === d }" @click="shareForm.days = d">{{ d }} {{ tr('天') }}</button></div>
                        <div class="seg"><button :class="{ on: shareForm.mode === 'full' }" @click="shareForm.mode = 'full'">{{ tr('完全控制') }}</button><button :class="{ on: shareForm.mode === 'view' }" @click="shareForm.mode = 'view'">{{ tr('仅查看') }}</button></div>
                        <label class="row toggle"><input v-model="shareForm.consent" type="checkbox" /> {{ tr('每次连接都要我确认') }}</label>
                        <div class="row"><button class="btn primary sm" @click="addShare">{{ tr('生成访问密码') }}</button><button class="btn sm" @click="shareForm.open = false">{{ tr('取消') }}</button></div>
                    </div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('一对多演示') }} <i v-if="!tierHas(entitlement.tier, 'broadcast')" class="tier">SVIP</i></div>
                    <p class="hint">{{ tr('培训、开会时把本机屏幕同时给多人看（最多 12 人，只能看不能操作）。观众用设备码和演示密码连接，插件或手机浏览器都可以。结束演示后密码立即失效。') }}{{ settings.trustedOnly ? tr('（当前开启了“只允许信任的设备”，观众将无法连接）') : '' }}</p>
                    <div v-if="controlled.broadcast" class="row"><span class="chip accent">{{ tr('● 演示中') }}</span><span class="grow mono">{{ tr('演示密码') }} {{ controlled.broadcast.password }}</span><button class="btn sm" @click="stopBroadcastNow">{{ tr('结束演示') }}</button></div>
                    <button v-else class="btn sm" @click="beginBroadcast">{{ tr('开始演示') }}</button>
                </div>
                <div class="group">
                    <div class="title">{{ tr('临时密码') }}</div>
                    <label class="row toggle"><input v-model="settings.tempPasswordOn" type="checkbox" /> <span class="tl">{{ tr('允许用临时密码连接') }}<small>{{ tr('关闭后只能用固定密码、我的设备免密或扫码连接') }}</small></span></label>
                    <template v-if="settings.tempPasswordOn">
                    <div class="sub-label">{{ tr('什么时候换新密码') }}</div>
                    <div class="seg">
                        <button :class="{ on: settings.tempPasswordPolicy === 'session' }" @click="settings.tempPasswordPolicy = 'session'">{{ tr('每次远程结束后更换') }}</button>
                        <button :class="{ on: settings.tempPasswordPolicy === 'daily' }" @click="settings.tempPasswordPolicy = 'daily'">{{ tr('每天更换') }}</button>
                        <button :class="{ on: settings.tempPasswordPolicy === 'manual' }" @click="settings.tempPasswordPolicy = 'manual'">{{ tr('不自动更换') }}</button>
                    </div>
                    <div class="sub-label">{{ tr('密码样式') }}</div>
                    <div class="seg">
                        <button :class="{ on: settings.tempPasswordStyle === 'mixed' }" @click="setPasswordStyle('mixed')">{{ tr('8 位字母 + 数字') }}</button>
                        <button :class="{ on: settings.tempPasswordStyle === 'digits' }" @click="setPasswordStyle('digits')">{{ tr('10 位纯数字（手机输入方便）') }}</button>
                        <button :class="{ on: settings.tempPasswordStyle === 'strong' }" @click="setPasswordStyle('strong')">{{ tr('12 位强密码') }}</button>
                    </div>
                    <p class="hint">{{ tr('用临时密码连接时，本机总会弹窗让你确认（信任的设备除外）。') }}</p>
                    </template>
                </div>
                <div class="group adv">
                    <div class="title">{{ tr('确认窗口') }}</div>
                    <div class="row"><span class="hint">{{ tr('无人处理时') }}</span>
                        <div class="seg"><button v-for="s in [15, 30, 60]" :key="s" :class="{ on: settings.consentTimeout === s }" @click="settings.consentTimeout = s">{{ s }} {{ tr('秒') }}</button></div>
                        <span class="hint">{{ tr('后自动拒绝') }}</span>
                    </div>
                    <label class="row toggle" style="margin-top: 10px"><input v-model="settings.consentChime" type="checkbox" /> {{ tr('有人请求连接时响一声提示音') }}</label>
                </div>
                <h3 id="sec-access" class="sec-h">{{ tr('权限与访问控制') }}</h3>
                <div class="group">
                    <div class="title">{{ tr('默认允许对方') }}</div>
                    <div class="seg" style="margin-bottom: 10px">
                        <button :class="{ on: permPreset === 'full' }" @click="applyPermPreset('full')">{{ tr('完全访问') }}</button>
                        <button :class="{ on: permPreset === 'view' }" @click="applyPermPreset('view')">{{ tr('仅共享屏幕') }}</button>
                        <button :class="{ on: permPreset === 'custom' }" @click="permPreset !== 'custom' && applyPermPreset('custom')">{{ tr('自定义') }}</button>
                    </div>
                    <div class="perm-grid">
                        <label v-for="p in PERMISSIONS" :key="p.key" class="row toggle"><input v-model="settings.defaultPerms[p.key]" type="checkbox" /> {{ tr(p.name) }}</label>
                    </div>
                    <p class="hint">{{ tr('确认窗口会预先勾选这些项（可临时修改）；') }}{{ settings.trustedPermsOn ? tr('固定密码、我的设备、信任设备连接时按下方“免确认连接的权限”单独授予。') : tr('固定密码、我的设备、信任设备连接时直接按这里授予。') }}</p>
                </div>
                <div class="group">
                    <div class="title">{{ tr('谁可以连接本机') }}</div>
                    <label class="row toggle"><input v-model="settings.allowOthers" type="checkbox" /> <span class="tl">{{ tr('允许他人远程协助') }}<small>{{ tr('关闭后只有“我的设备”能连接本机') }}</small></span></label>
                    <label class="row toggle"><input v-model="settings.approveAll" type="checkbox" /> {{ tr('固定密码、我的设备、信任设备连接时也要我确认') }}</label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.trustedOnly" type="checkbox" /> <span class="tl">{{ tr('只允许信任的设备和我的设备连接') }}<small>{{ tr('其他人直接拒绝') }}</small></span></label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.allowRequest" type="checkbox" /> <span class="tl">{{ tr('允许对方不输密码直接“请求控制”') }}<small>{{ tr('每次都要我点允许') }}</small></span></label>
                    <div class="sub-title">{{ tr('只允许这些 IP 连接（可选）') }}</div>
                    <textarea v-model.lazy="settings.ipAllow" class="input ip-allow mono" rows="2" :placeholder="tr('每行一个，如 203.0.113.8 或 192.168.1.0/24；留空不限制')"></textarea>
                    <p v-if="ipInvalid.length" class="err">{{ tr('这些写法不对，不会生效：') }}{{ ipInvalid.join('、') }}</p>
                    <p v-else-if="settings.ipAllow.trim()" class="hint">{{ tr('已开启 IP 限制：只有列表里的 IP 能经互联网连接本机（局域网直连不受影响；目前只支持 IPv4，对方用 IPv6 上网时会被拒绝）。填错可能把自己挡在外面，请确认后再保存。') }}</p>
                    <p v-if="settings.allowRequest" class="hint">{{ tr('方便给家人朋友远程协助：对方只需输入设备码。请求没有密码保护，确认窗口会标明“没有输入密码”，不认识的请求请拒绝。') }}</p>
                </div>
                <div class="group adv">
                    <div class="title">{{ tr('免确认连接的权限') }}</div>
                    <div class="seg">
                        <button :class="{ on: settings.trustedMode === 'full' }" @click="settings.trustedMode = 'full'">{{ tr('完全控制') }}</button>
                        <button :class="{ on: settings.trustedMode === 'view' }" @click="settings.trustedMode = 'view'">{{ tr('仅查看') }}</button>
                    </div>
                    <label class="row toggle" style="margin-top: 10px"><input :checked="settings.trustedPermsOn" type="checkbox" @change="toggleTrustedPerms($event.target.checked)" /> <span class="tl">{{ tr('单独设置这些连接的权限') }}<small>{{ tr('例如自己的电脑全部允许，陌生人默认只给看') }}</small></span></label>
                    <div v-if="settings.trustedPermsOn" class="perm-grid" style="margin-top: 6px">
                        <label v-for="p in PERMISSIONS" :key="'t' + p.key" class="row toggle"><input v-model="settings.trustedPerms[p.key]" type="checkbox" /> {{ tr(p.name) }}</label>
                    </div>
                    <p class="hint">{{ tr('用固定密码、我的设备免密、信任设备连接本机时直接给予这些权限，不弹确认窗口。') }}{{ settings.trustedPermsOn ? '' : tr('当前沿用上面“默认允许对方”的勾选。') }}</p>
                </div>
                <h3 id="sec-privacy" class="sec-h">{{ tr('隐私与提示') }}</h3>
                <div class="group adv">
                    <div class="title">{{ tr('在线隐身') }}</div>
                    <label class="row toggle"><input type="checkbox" :checked="device.stealth" @change="toggleStealth($event.target.checked)" /> {{ tr('对外显示本机离线') }}</label>
                    <p class="hint">{{ tr('开启后，“我的设备”和其他人查询时都看到本机离线，知道设备码和密码仍可正常连接。只影响本机。') }}</p>
                </div>
                <div class="group">
                    <div class="title">{{ tr('被远程期间') }}</div>
                    <div class="row"><span v-if="locale !== 'en'" class="hint">{{ tr('对方') }}</span>
                        <div class="seg"><button v-for="m in [[0, tr('不限')], [10, tr('10 分钟')], [30, tr('30 分钟')], [60, tr('1 小时')]]" :key="m[0]" :class="{ on: settings.idleMinutes === m[0] }" @click="settings.idleMinutes = m[0]">{{ tr(m[1]) }}</button></div>
                        <span class="hint">{{ tr('没有操作就自动断开') }}</span>
                    </div>
                    <div class="row" style="margin-top: 8px"><span class="hint">{{ tr('每次远程最长') }}</span>
                        <div class="seg"><button v-for="m in [[0, tr('不限')], [30, tr('30 分钟')], [60, tr('1 小时')], [120, tr('2 小时')]]" :key="m[0]" :class="{ on: settings.maxSessionMinutes === m[0] }" @click="settings.maxSessionMinutes = m[0]">{{ tr(m[1]) }}</button></div>
                        <span class="hint" :title="tr('到点结束后 2 分钟内同一台设备再连，需要本机点“允许”（防止到点后立刻连回来绕过时长限制）')">{{ tr('到点自动结束（提前 1 分钟提醒）') }}</span>
                    </div>
                    <label v-if="isWindows" class="row toggle" style="margin-top: 10px"><input v-model="settings.hideWallpaper" type="checkbox" /> {{ tr('临时隐藏桌面壁纸（画面更简单，省流量、更流畅；结束后自动恢复）') }}</label>
                    <label v-if="isWindows && settings.allowPrivacy" class="row toggle" style="margin-top: 8px"><input v-model="settings.autoPrivacy" type="checkbox" /> {{ tr('被远程控制时自动开启隐私屏（适合无人值守的电脑，防止旁人看到屏幕）') }}</label>
                    <label v-if="isWindows" class="row toggle" style="margin-top: 8px"><input v-model="settings.allowPrivacy" type="checkbox" /> {{ tr('允许对方开启隐私屏（本机屏幕变黑、对方照常看，可随时在顶部提示条关闭）') }}</label>
                    <label v-if="isWindows && settings.allowPrivacy" class="row toggle"><input v-model="settings.privacyLockInput" type="checkbox" /> <span class="tl">{{ tr('隐私屏开启时锁定本机键鼠') }}<small>{{ tr('防止电脑旁的人干扰远程操作；本机随时可按 Ctrl+Alt+End 解除，远程结束自动恢复') }}</small></span></label>
                    <input v-if="isWindows && settings.allowPrivacy" v-model="settings.privacyText" class="input" maxlength="60" :placeholder="tr('隐私屏上显示的文字（默认：这台电脑正在被远程维护，请勿操作）')" style="margin-top: 6px" />
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.notifyControlled" type="checkbox" /> {{ tr('被远程开始与结束时弹出系统通知') }}</label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.notifyDevices" type="checkbox" /> {{ tr('我的设备上线、离线时弹出系统通知') }}</label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.watermark" type="checkbox" /> <span class="tl">{{ tr('在对方的远程画面上加水印') }}<small>{{ tr('显示对方名称与时间，防止拍照外泄') }}</small></span></label>
                    <div class="row field" style="margin-top: 8px"><span class="label">{{ tr('提示条位置') }}</span>
                        <div class="seg"><button v-for="p in [['right', tr('右侧中间')], ['top', tr('顶部居中')], ['top-right', tr('右上角')], ['bottom-right', tr('右下角')]]" :key="p[0]" :class="{ on: settings.barPlace === p[0] }" @click="settings.barPlace = p[0]">{{ tr(p[1]) }}</button></div>
                    </div>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.lockOnDisconnect" type="checkbox" /> {{ tr('被远程结束后自动锁定电脑') }}</label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.recordIncoming" type="checkbox" /> <span class="tl">{{ tr('自动录制被远程的过程') }}<small>{{ tr('保存在文件接收目录的“被远程录像”文件夹，只存本机') }}</small></span></label>
                    <p class="hint">{{ tr('被远程期间始终显示提示条：几秒后收成屏幕边上的小标签，点一下展开，可“暂停操作”（对方只能看）或一键断开。对方鼠标经过时它会自动让开。') }}</p>
                </div>
                <button v-if="advCount" class="adv-toggle" @click="toggleAdv"><Icon :name="showAdv ? 'chevron-down' : 'chevron-right'" size="14" />{{ showAdv ? tr('收起高级设置') : tr('显示高级设置（{n} 项）', { n: advCount }) }}</button>
            </section>

            <section v-else-if="tab === 'control'" class="pane">
                <div class="group">
                    <div class="title">{{ tr('默认画质') }}</div>
                    <div class="seg">
                        <button v-for="p in [['saver', tr('省流')], ['smooth', tr('流畅')], ['balanced', tr('均衡')], ['quality', tr('画质')], ['ultra', tr('原画')]]" :key="p[0]" :class="{ on: settings.ctlPreset === p[0] }" @click="settings.ctlPreset = p[0]">{{ tr(p[1]) }}</button>
                    </div>
                    <p class="hint">{{ tr('省流：流量最少，适合手机热点或中继很卡时；流畅：保帧率，适合操作；画质：保清晰，适合看文字。远程中也可随时在工具条“画面”里切换。') }}</p>
                </div>
                <div class="group">
                    <div class="title">{{ tr('画面') }}</div>
                    <div class="row field"><span class="label">{{ tr('显示方式') }}</span>
                        <div class="seg">
                            <button v-for="m in [['contain', tr('适应窗口')], ['fill', tr('铺满')], ['original', tr('原始尺寸 1:1')]]" :key="m[0]" :class="{ on: (viewPrefs.view || settings.ctlFit) === m[0] }" @click="setDefaultView(m[0])">{{ tr(m[1]) }}</button>
                        </div>
                    </div>
                    <div class="row field"><span class="label">{{ tr('帧率上限') }}</span>
                        <div class="seg"><button v-for="f in FPS_OPTIONS" :key="f" :class="{ on: viewPrefs.fps === f }" @click="viewPrefs.fps = f">{{ f || tr('自动') }}</button></div>
                    </div>
                    <div class="row field"><span class="label">{{ tr('画面编码') }}</span>
                        <div class="seg"><button v-for="c in CODEC_OPTIONS" :key="c[0]" :class="{ on: viewPrefs.codec === c[0] }" @click="viewPrefs.codec = c[0]">{{ tr(c[1]) }}</button></div>
                    </div>
                    <p class="hint">{{ tr('画面编码一般选“自动”即可（会优先用对方电脑的显卡加速）；只有画面异常时才需要换。帧率不会超过会员与线路允许的上限，远程中也可以在工具条“画面”里随时调整。') }}</p>
                </div>
                <div class="group">
                    <div class="title">{{ tr('鼠标与键盘') }}</div>
                    <label class="row toggle"><input v-model="viewPrefs.invertWheel" type="checkbox" /> {{ tr('反转滚轮方向') }}</label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="viewPrefs.swapButtons" type="checkbox" /> {{ tr('交换鼠标左右键') }}</label>
                    <div class="row field" style="margin-top: 8px"><span class="label">{{ tr('本机光标') }}</span>
                        <div class="seg"><button v-for="c in [['remote', tr('跟随对方（推荐）')], ['default', tr('箭头')], ['dot', tr('小圆点')]]" :key="c[0]" :class="{ on: (['default', 'dot'].includes(viewPrefs.cursor) ? viewPrefs.cursor : 'remote') === c[0] }" @click="viewPrefs.cursor = c[0]">{{ tr(c[1]) }}</button></div>
                    </div>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="viewPrefs.hotkeys" type="checkbox" /> <span class="tl">{{ tr('启用本地快捷键') }}<small>{{ tr('Ctrl+Alt+Shift+F 全屏、M 菜单、S 截图、G 游戏模式、N 下一块屏') }}</small></span></label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="viewPrefs.confirmClose" type="checkbox" /> <span class="tl">{{ tr('远程中关闭窗口时弹窗确认') }}<small>{{ tr('在确认框里勾选“以后不再询问”后，可在这里重新打开') }}</small></span></label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="viewPrefs.confirmDisconnect" type="checkbox" /> <span class="tl">{{ tr('点“断开”时需要再点一次确认') }}<small>{{ tr('防止误点') }}</small></span></label>
                </div>
                <div class="group">
                    <div class="title">{{ tr('远程窗口') }}</div>
                    <label class="row toggle"><input v-model="settings.ctlAudio" type="checkbox" /> {{ tr('连接后自动开启对方电脑的声音') }}</label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.ctlStats" type="checkbox" /> {{ tr('显示线路、延迟与帧率') }}</label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.ctlMaximize" type="checkbox" /> {{ tr('远程窗口打开时最大化') }}</label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.savePasswords" type="checkbox" /> <span class="tl">{{ tr('用固定密码连上对方后记住密码') }}<small>{{ tr('加密保存，下次一键连接；临时密码不会记') }}</small></span></label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.ctlKeepAwake" type="checkbox" /> {{ tr('远程期间保持本机屏幕常亮') }}</label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.ctlLockOnEnd" type="checkbox" /> <span class="tl">{{ tr('断开远程时锁定对方电脑') }}<small>{{ tr('需要对方允许控制') }}</small></span></label>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.ctlAskNote" type="checkbox" /> {{ tr('远程结束后提示给这台电脑写备注') }}</label>
                </div>
                <div class="group">
                    <div class="title">{{ tr('录制') }}</div>
                    <label class="row toggle"><input v-model="settings.ctlAutoRecord" type="checkbox" /> {{ tr('每次远程自动录制画面') }} <i v-if="autoRecordLocked" class="tier">{{ tr(requiredTierName('autoRecord')) }}</i></label>
                    <p class="hint">{{ tr('连上后自动开始录制，断开时保存到文件接收目录。录制内容只保存在本机。') }}{{ autoRecordLocked ? tr('对方是会员时也可使用。') : '' }}</p>
                </div>
                <div class="group adv">
                    <div class="title">{{ tr('AI 操作我的设备（MCP）') }} <span v-if="mcp.running" class="chip accent">{{ tr('● 运行中') }}</span></div>
                    <p class="hint">{{ tr('让 Claude Code、Cursor、Cherry Studio 等 AI 工具通过 MCP 操作你的电脑：开机、连接、看画面、点击输入、执行命令。只能操作“我的设备”里已开启免密连接的电脑；连接时会打开远程窗口，AI 的每一步你都看得见，关掉窗口即结束。') }}</p>
                    <label class="row toggle"><input :checked="mcp.enabled" type="checkbox" @change="setMcpEnabled($event.target.checked)" /> {{ tr('允许本机的 AI 工具操作我的设备') }}</label>
                    <div v-if="mcp.error" class="err">{{ tr(mcp.error) }}</div>
                    <template v-if="mcp.enabled">
                        <div class="mcp-kv"><span>{{ tr('服务地址') }}</span><code>{{ mcpUrl }}</code><button class="btn sm" @click="copy(mcpUrl, tr('已复制服务地址'))">{{ tr('复制') }}</button></div>
                        <div class="mcp-kv"><span>{{ tr('访问令牌') }}</span><code>{{ mcpTokenShown ? mcp.token : '•'.repeat(24) }}</code><button class="btn sm" @click="mcpTokenShown = !mcpTokenShown">{{ mcpTokenShown ? tr('隐藏') : tr('显示') }}</button><button class="btn sm" @click="copy(mcp.token, tr('已复制令牌，请只填到你信任的 AI 工具里'))">{{ tr('复制') }}</button><button class="btn sm" @click="resetToken">{{ tr('重置') }}</button></div>
                        <div class="mcp-kv"><span>Claude Code</span><code class="ellipsis">{{ mcpCli }}</code><button class="btn sm" @click="copy(cliFor(mcp.token), tr('已复制命令，在终端里运行即可添加'))">{{ tr('复制命令') }}</button></div>
                        <label class="row toggle" style="margin-top: 8px"><input :checked="mcp.commands" type="checkbox" @change="setMcpCommands($event.target.checked)" /> <span class="tl">{{ tr('开放命令行通道') }}<small>{{ tr('run_command 可直接拿到命令输出；还需对方允许命令行。不开启时 AI 也不能按 Win、Win+R、⌘+空格等能打开运行框或搜索的快捷键') }}</small></span></label>
                        <p class="hint">{{ tr('AI 连上后能像人一样操作整个桌面（包括自己打开命令窗口），只把令牌交给你信任的 AI 工具；截图和命令输出会发给该 AI 服务。服务只监听本机（127.0.0.1），网页和其他电脑无法访问；令牌泄露时点“重置”。手动关掉 AI 打开的远程窗口后，5 分钟内 AI 不能再连。') }}</p>
                        <div class="row" style="margin-top: 6px"><span class="hint grow">{{ tr('最近的 AI 操作') }}</span><button v-if="mcp.log.length" class="btn ghost sm" @click="clearMcpLog">{{ tr('清空') }}</button></div>
                        <div class="mcp-log">
                            <div v-for="(l, i) in mcp.log.slice(0, 30)" :key="i" class="mcp-row" :class="{ bad: !l.ok }"><span class="t">{{ new Date(l.at).toLocaleTimeString() }}</span><span class="n">{{ l.tool }}</span><span class="c">{{ l.code ? formatDeviceCode(l.code) : '' }}</span><span class="d ellipsis" :title="l.detail">{{ l.detail }}</span></div>
                            <div v-if="!mcp.log.length" class="hint">{{ tr('还没有记录') }}</div>
                        </div>
                    </template>
                </div>
                <button v-if="advCount" class="adv-toggle" @click="toggleAdv"><Icon :name="showAdv ? 'chevron-down' : 'chevron-right'" size="14" />{{ showAdv ? tr('收起高级设置') : tr('显示高级设置（{n} 项）', { n: advCount }) }}</button>
            </section>

            <section v-else-if="tab === 'files'" class="pane">
                <div class="group">
                    <div class="title">{{ tr('文件接收目录') }}</div>
                    <div class="row"><span class="path mono grow">{{ receiveDirText || tr('下载目录/uRemote') }}</span></div>
                    <div class="row" style="margin-top: 8px">
                        <button class="btn sm" @click="pickReceiveDir">{{ tr('更改') }}</button>
                        <button class="btn sm" @click="openReceiveDir">{{ tr('打开') }}</button>
                        <button v-if="settings.receiveDir" class="btn soft sm" @click="settings.receiveDir = ''">{{ tr('恢复默认') }}</button>
                    </div>
                    <p class="hint">{{ tr('远程时对方发来的文件、你在远程窗口里收到的文件都保存在这里。') }}</p>
                    <div class="sub-title">{{ tr('收到同名文件时') }}</div>
                    <div class="seg">
                        <button v-for="m in [['ask', tr('每次询问（推荐）')], ['rename', tr('自动改名')], ['overwrite', tr('覆盖')], ['skip', tr('跳过')]]" :key="m[0]" :class="{ on: settings.fileConflict === m[0] }" @click="settings.fileConflict = m[0]">{{ tr(m[1]) }}</button>
                    </div>
                    <p class="hint">{{ settings.fileConflict === 'ask' ? tr('在文件传输里上传、下载遇到同名文件时弹窗让你选：覆盖、保留两者或跳过；对方主动发来的文件按自动改名保存。') : settings.fileConflict === 'overwrite' ? tr('同名文件会被直接替换，请谨慎使用（程序和脚本文件出于安全考虑不会被替换，会自动改名保存）。') : settings.fileConflict === 'skip' ? tr('已有同名文件时不接收，对方会看到“已跳过”。') : tr('同名时自动加序号保存，不会覆盖原文件。') }}{{ tr('断点续传中的文件不受影响。') }}</p>
                </div>
                <div v-if="services?.recordings" class="group">
                    <div class="title">{{ tr('录像') }} <span class="hint">{{ tr('自己录的远程画面、被远程时自动录的') }}</span><span class="grow"></span><button class="btn soft sm" @click="loadRecs">{{ tr('刷新') }}</button></div>
                    <div v-if="!recs.length" class="empty-row"><Icon name="info" size="18" /><span>{{ tr('还没有录像。远程时点工具条“更多 → 录制”，或在“被控与安全”里开启被远程时自动录像。') }}</span></div>
                    <div v-for="r in recs.slice(0, 50)" :key="r.path" class="row item rec-row">
                        <span class="grow rec-name"><b class="ellipsis">{{ r.name.replace(/\.(webm|mp4)$/i, '') }}</b><small class="hint">{{ new Date(r.mtime).toLocaleString() }} · {{ recSize(r.size) }}{{ r.kind === 'incoming' ? tr(' · 被远程录像') : '' }}</small></span>
                        <button class="btn primary sm" @click="playRec(r)">{{ tr('播放') }}</button>
                        <button class="btn soft sm" @click="ut?.shellShowItemInFolder?.(r.path)">{{ tr('打开位置') }}</button>
                        <button class="btn soft warn-text sm" @click="trashRec(r)">{{ recArmed === r.path ? tr('确认删除') : tr('删除') }}</button>
                    </div>
                    <p v-if="recs.length > 50" class="hint">{{ tr('只显示最近 50 个，其余可在接收目录里查看。') }}</p>
                </div>
                <div v-if="playing" class="rec-mask" @click.self="playing = null">
                    <div class="rec-player">
                        <div class="row"><b class="grow ellipsis">{{ tr(playing.name) }}</b><button class="btn soft sm" @click="playing = null">{{ tr('关闭') }}</button></div>
                        <video :src="playing.url" controls autoplay class="rec-video" @keydown.esc="playing = null"></video>
                    </div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('剪贴板') }}</div>
                    <label class="row toggle"><input v-model="settings.clipboardSync" type="checkbox" /> <span class="tl">{{ tr('远程时同步剪贴板') }}<small>{{ tr('文字与图片') }}</small></span></label>
                    <div v-if="settings.clipboardSync" class="seg" style="margin-top: 8px">
                        <button v-for="m in [['both', tr('双向')], ['receive', tr('只接收对方复制的')], ['send', tr('只把我复制的发给对方')]]" :key="m[0]" :class="{ on: settings.clipboardMode === m[0] }" @click="settings.clipboardMode = m[0]">{{ tr(m[1]) }}</button>
                    </div>
                    <p class="hint">{{ tr('一边复制，另一边直接粘贴。只在远程期间同步，仅查看模式不同步；密码管理器复制的密码不会同步。') }}</p>
                </div>
            </section>

            <section v-else-if="tab === 'log'" class="pane">
                <div v-if="connlog.trusted.length" class="group">
                    <div class="title">{{ tr('信任的设备') }} <span class="hint">{{ tr('用密码连接本机时不再弹窗确认') }}</span></div>
                    <div v-for="d in connlog.trusted" :key="'t' + d.code" class="row item"><span class="grow">{{ d.name ? tr(d.name) : tr('未命名设备') }} <span class="hint mono">{{ formatDeviceCode(d.code) }}</span></span><button class="btn soft sm" @click="untrustDevice(d.code)">{{ tr('取消信任') }}</button></div>
                </div>
                <div v-if="connlog.blocked.length || activeIpBlocks.length" class="group">
                    <div class="title">{{ tr('黑名单') }} <span class="hint">{{ tr('这些设备或来源的连接请求直接拒绝') }}</span></div>
                    <div v-for="d in connlog.blocked" :key="'b' + d.code" class="row item"><span class="grow">{{ d.name ? tr(d.name) : tr('未命名设备') }} <span class="hint mono">{{ formatDeviceCode(d.code) }}{{ d.ip ? ' · ' + d.ip : '' }}</span></span><button class="btn soft sm" @click="unblockDevice(d.code)">{{ tr('移出黑名单') }}</button></div>
                    <div v-for="x in activeIpBlocks" :key="'ip' + x.ip" class="row item"><span class="grow">{{ tr('匿名来源') }} <span class="hint mono">{{ x.ip }} · {{ tr(ipBlockLeft(x)) }}</span></span><button class="btn soft sm" @click="unblockIp(x.ip)">{{ tr('移出黑名单') }}</button></div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('最近的连接') }} <span class="grow"></span><span v-if="connlog.log.length" class="btn-group"><button class="btn soft sm" @click="exportLog">{{ tr('导出 CSV') }}</button><button class="btn soft warn-text sm" @click="clearLog">{{ tr('清空') }}</button></span></div>
                    <div v-if="!connlog.log.length" class="empty-row"><Icon name="info" size="18" /><span>{{ tr('还没有人连接过本机。每次被连接（包括被拒绝的尝试）都会记在这里，可以在记录上把对方设为信任或拉黑。') }}</span></div>
                    <div v-if="connlog.log.length > 5" class="row log-tools">
                        <input v-model="logKeyword" class="input log-search" :placeholder="tr('搜索名称、设备码、IP、地点')" />
                        <div class="seg"><button v-for="f in [['all', tr('全部')], ['ok', tr('已连接')], ['bad', tr('被拒绝')]]" :key="f[0]" :class="{ on: logFilter === f[0] }" @click="logFilter = f[0]">{{ tr(f[1]) }}</button></div>
                    </div>
                    <div v-if="connlog.log.length && !shownLog.length" class="empty-row"><Icon name="info" size="18" /><span>{{ tr('没有符合条件的记录') }}</span></div>
                    <div v-for="(r, i) in shownLog" :key="i" class="log" :class="{ bad: !r.accepted }">
                        <div class="row">
                            <b class="grow ellipsis">{{ r.name ? tr(r.name) : r.from ? tr('未命名设备') : tr('未知设备（没有带设备身份）') }}<span v-if="r.from" class="hint mono"> {{ formatDeviceCode(r.from) }}</span></b>
                            <span class="tag">{{ tr(r.result) }}</span>
                        </div>
                        <div class="hint">{{ new Date(r.at).toLocaleString() }}{{ r.seconds ? tr(' · 时长 {n} 分钟', { n: Math.ceil(r.seconds / 60) }) : '' }}{{ r.loc ? ` · ${localizeLocation(r.loc)}` : '' }}{{ r.ip ? ` · ${r.ip}` : '' }}{{ r.count > 1 ? tr(' · 共 {n} 次', { n: r.count }) : '' }}{{ r.route ? tr(' · 线路：{v}', { v: tr(r.route) }) : '' }}{{ r.share ? tr(' · 共享：{v}', { v: r.share }) : '' }}{{ r.end ? ` · ${tr(r.end)}` : '' }}</div>
                        <div v-if="r.acts" class="hint">{{ tr('这次：') }}{{ r.acts }}</div>
                        <div v-if="!r.from && r.ip && !isPrivateIp(r.ip) && !isBlocked('', r.ip)" class="row acts">
                            <button class="btn soft warn-text sm" :title="tr('对方没有带设备身份：按这个 IP 拒绝 7 天（IP 可能变化，也可能是多人共用的出口）')" @click="blockIp(r.ip)">{{ tr('拉黑此 IP（7 天）') }}</button>
                        </div>
                        <div v-if="r.from" class="row acts">
                            <button v-if="!connlog.trusted.some((d) => d.code === r.from)" class="btn soft sm" @click="trustDevice(r.from, r.name, r.fp)">{{ tr('信任') }}</button>
                            <button v-if="!connlog.blocked.some((d) => d.code === r.from)" class="btn soft warn-text sm" @click="blockDevice(r.from, r.name, r.fp, r.ip)">{{ tr('拉黑') }}</button>
                        </div>
                    </div>
                </div>
            </section>

            <section v-else-if="tab === 'network'" class="pane">
                <div class="group">
                    <div class="title">{{ tr('中继用量') }} <span class="grow"></span><button class="btn soft sm" @click="queryRelayStatus">{{ tr('刷新') }}</button></div>
                    <template v-if="controlled.relay">
                        <div class="meter"><i :style="{ width: Math.min(100, (controlled.relay.used / (controlled.relay.quota || 1)) * 100) + '%' }" :class="{ full: controlled.relay.used >= controlled.relay.quota && !controlled.relay.whitelisted }"></i></div>
                        <p class="hint">{{ controlled.relay.whitelisted ? tr('本月实际走中继 {a}（本机在白名单内，不计额度）', { a: relayText(controlled.relay.usedAll) }) : tr('本月已用 {a} / {b} GB', { a: relayText(controlled.relay.used), b: +(controlled.relay.quota / 1e9).toFixed(1) }) }}</p>
                        <p class="hint">{{ tr('远程画面静止时几乎不占流量，只有画面变化时才传数据，所以日常远程的中继用量通常很小。统计约有几分钟延迟。') }}</p>
                    </template>
                    <p v-else-if="device.online" class="hint">{{ tr('正在读取本月中继用量…') }}</p>
                    <p v-else class="hint">{{ tr('连上服务后显示本月用量（当前未连上，可在首页点“重连”）') }}</p>
                    <p class="hint">{{ tr('只有双方网络都无法直连时才会走中继；局域网和直连不占额度、不限量。额度用完后仍可直连，下个月自动恢复。') }}</p>
                    <label class="row toggle" style="margin-top: 8px"><input v-model="settings.relayTcp" type="checkbox" /> <span class="tl">{{ tr('中继走 TCP') }}<small>{{ tr('本机被控和远程别人时都生效；走中继卡顿、花屏可试试，部分网络对出境 UDP 限速') }}</small></span></label>
                </div>
                <div class="group">
                    <div class="title">{{ tr('网络诊断') }}</div>
                    <NetCheck :signal-url="signalUrl()" :extra="upnpCheck" />
                </div>
                <div class="group adv">
                    <div class="title">{{ tr('自备中继服务器（高级）') }}</div>
                    <div class="turn-grid">
                        <input v-model="turnDraft.url" class="input" :placeholder="tr('turn:主机:3478')" :title="tr('例如 turn:turn.example.com:3478')" />
                        <input v-model="turnDraft.user" class="input" :placeholder="tr('用户名')" autocomplete="off" />
                        <PasswordInput v-model="turnDraft.credential" class="input" :placeholder="tr('密码')" autocomplete="new-password" />
                        <button class="btn primary" @click="saveTurn">{{ tr('保存') }}</button>
                    </div>
                    <p class="hint">{{ tr('填了自备中继后，直连不通时只走你自己的服务器，不再用内置中继（内置中继在海外，国内慢、按流量计费）。直连、局域网仍然优先。建议两台电脑都填上。密码保存在 uTools 加密存储中。') }}</p>
                    <button class="btn sm" @click="startTurnGuide">{{ turnGuide ? tr('收起') : tr('在自己的云服务器上部署（约 1 分钟）') }}</button>
                    <div v-if="turnGuide" class="turn-guide">
                        <p class="hint">{{ tr('需要一台有公网 IP 的服务器（国内云服务器最快，1 核 1G 即可），用 root 执行。在云服务器安全组里放行 UDP 和 TCP 3478、UDP 49160-49260。') }}</p>
                        <input v-model="turnHost" class="input" :placeholder="tr('服务器公网 IP 或域名')" />
                        <template v-if="turnCmd">
                            <p class="hint">{{ tr('在服务器上执行下面这条命令，然后点上面的“保存”：') }}</p>
                            <pre class="turn-cmd">{{ turnCmd }}</pre>
                            <button class="btn sm primary" @click="copyTurnCmd">{{ tr('复制命令') }}</button>
                        </template>
                    </div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('局域网发现') }}</div>
                    <label class="row toggle"><input v-model="settings.lanDiscovery" type="checkbox" /> {{ tr('让同一局域网内的 uRemote 设备看到本机') }}</label>
                    <p class="hint">{{ tr('开启后，同一 Wi-Fi 或局域网内的电脑会在首页自动列出彼此，点一下即可填入设备码；连接仍需密码。') }}{{ lan.peers.length ? tr('当前发现 {n} 台设备。', { n: lan.peers.length }) : '' }}</p>
                    <p v-if="lan.error" class="hint err">{{ tr('局域网发现未能启动：') }}{{ tr(lan.error) }}</p>
                    <label class="row toggle" style="margin-top: 10px"><input v-model="settings.lanDirect" type="checkbox" /> {{ tr('局域网直连：断网时同一局域网内也能互相远程') }}</label>
                    <p class="hint">{{ tr('开启后，本机在局域网上接收其他 uRemote 的连接（仍需密码）。没有外网时，首页“附近的设备”会自动改走局域网；也可以在设备码处直接填对方的 IP 地址。首次开启时 Windows 可能询问是否允许网络访问，请选择“允许”（专用网络）。') }}</p>
                    <p v-if="controlled.lanDirectError" class="hint err">{{ tr('局域网直连未能启动：') }}{{ tr(controlled.lanDirectError) }}</p>
                </div>
                <button v-if="advCount" class="adv-toggle" @click="toggleAdv"><Icon :name="showAdv ? 'chevron-down' : 'chevron-right'" size="14" />{{ showAdv ? tr('收起高级设置') : tr('显示高级设置（{n} 项）', { n: advCount }) }}</button>
            </section>

            <section v-else class="pane">
                <div class="group">
                    <div class="title">{{ tr('后台运行与开机自启') }}</div>
                    <p class="hint">{{ tr('想在外面随时连回这台电脑（无人值守），需要在 uTools 里设置两项（插件无法替你修改）：') }}</p>
                    <ol class="guide">
                        <li>{{ tr('uTools 设置 → 通用 → 勾选“开机启动”。') }}</li>
                        <li>{{ tr('在 uTools 中右键本插件（或插件右上角菜单）→ 选择“隐藏后不退出”（部分版本叫“后台运行”），并勾选“跟随主程序同时启动”，这样电脑重启后无需手动打开插件。') }}</li>
                        <li>{{ tr('在“被控与安全”页开启无人值守固定密码，或开启“我的设备免密连接”。') }}</li>
                    </ol>
                </div>
                <div class="group">
                    <div class="title">{{ tr('我的设备列表') }}</div>
                    <p class="hint">{{ tr('同一 uTools 账号的电脑会自动互相列出；远程时在“更多 → 对方电脑 → 加入我的设备”也能手动添加（要对方在他的电脑上点“同意”，不需要 uTools 会员）。加入后可互相看到在线状态，且不受“只允许信任设备”“允许他人远程协助”关闭限制；连接仍需密码，除非对方开启了“我的设备免密连接”。') }}</p>
                    <div class="row" style="margin-top: 8px">
                        <span class="grow hint">{{ tr('当前列出') }} {{ myDevices.list.length }} {{ tr('台其他电脑') }}</span>
                        <button class="btn soft warn-text sm" :class="{ armed: resetArmed }" @click="resetMine">{{ resetArmed ? tr('再点一次确认') : tr('把本机从所有设备列表移除') }}</button>
                    </div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('设置锁') }}</div>
                    <div v-if="device.settingsLocked" class="row">
                        <span class="chip accent">{{ tr('● 已开启') }}</span>
                        <span class="grow"></span>
                        <button class="btn sm" @click="lockForm.open = true">{{ tr('修改密码') }}</button>
                        <button class="btn sm" @click="clearLock">{{ tr('关闭') }}</button>
                    </div>
                    <button v-else-if="!lockForm.open" class="btn sm" @click="lockForm.open = true">{{ tr('开启设置锁') }}</button>
                    <div v-if="lockForm.open" class="fixed">
                        <PasswordInput v-model="lockForm.password" class="input" :placeholder="tr('设置锁密码（至少 4 位）')" />
                        <PasswordInput v-model="lockForm.confirm" class="input" :placeholder="tr('再输入一次')" @keydown.enter="saveLock" />
                        <div v-if="lockForm.error" class="err">{{ tr(lockForm.error) }}</div>
                        <div class="row"><button class="btn primary sm" @click="saveLock">{{ tr('保存') }}</button><button class="btn sm" @click="lockForm.open = false">{{ tr('取消') }}</button></div>
                    </div>
                    <p class="hint">{{ tr('开启后打开设置需要输入密码，防止别人改掉无人值守、权限等设置。只保存在本机，不同步。') }}</p>
                </div>
                <div class="group adv">
                    <div class="title">{{ tr('更换设备码') }}</div>
                    <div class="row"><span class="mono grow">{{ tr('当前：') }}{{ formatDeviceCode(device.code) }}</span><button class="btn soft warn-text sm" :class="{ danger: codeArmed }" @click="pressChangeCode">{{ codeArmed ? tr('再点一次确认更换') : tr('更换设备码') }}</button></div>
                    <p class="hint">{{ tr('设备码泄露、不想再被某人连接时使用。更换后旧设备码立即失效，别人保存的地址簿需改用新设备码；“我的设备”会自动更新。') }}</p>
                </div>
                <div class="group">
                    <div class="title">{{ tr('本机名称') }}</div>
                    <input v-model="settings.deviceName" class="input" maxlength="40" :placeholder="tr('例如：公司-工位电脑')" @focus="nameBefore = settings.deviceName" @change="settings.deviceName !== nameBefore && showToast(tr('本机名称已保存'))" />
                    <p class="hint">{{ tr('显示在对方的“最近连接”中，方便区分。') }}</p>
                </div>
                <div class="group adv">
                    <div class="title">{{ tr('信令服务地址（高级）') }}</div>
                    <div class="row"><input v-model="signalDraft" class="input mono grow" :placeholder="DEFAULT_SIGNAL_URL" /><button class="btn sm" @click="saveSignal">{{ tr('保存') }}</button></div>
                    <p class="hint">{{ tr('用于在不同网络间牵线，不经手画面与数据。一般无需修改。') }}</p>
                </div>
                <div class="group">
                    <div class="title">{{ tr('手机提醒') }} <span class="hint">{{ tr('有人连接或请求控制本机时推送到手机') }}</span></div>
                    <p class="hint">{{ tr('用手机浏览器扫下面的二维码，点“开启提醒”即可。没开 uRemote 也能收到，方便你在外面知道家里或公司的电脑被连接了。最多绑定 5 部手机。') }}</p>
                    <div v-if="pushQr" class="push-qr">
                        <div class="qr" v-html="pushQr"></div>
                        <div class="hint">{{ tr('二维码 10 分钟内有效、只能用一次。苹果手机需要先把网页“添加到主屏幕”，再从主屏幕打开扫码后的页面。') }}</div>
                    </div>
                    <div class="row" style="margin-top: 8px">
                        <span class="grow hint">{{ controlled.push.count == null ? '' : controlled.push.count ? `已绑定 ${controlled.push.count} 部手机` : tr('还没有绑定手机') }}</span>
                        <button class="btn soft sm" :disabled="!device.online" :title="device.online ? '' : tr('本机没有连上服务器')" @click="requestPushToken">{{ pushQr ? tr('换一个二维码') : tr('绑定手机') }}</button>
                        <button v-if="controlled.push.count" class="btn soft warn-text sm" @click="clearPush">{{ tr('解绑全部') }}</button>
                    </div>
                </div>
                <div class="group">
                    <div class="title">{{ tr('关于') }}</div>
                    <div class="row"><span class="grow">{{ tr('当前版本') }}</span><b class="mono">uRemote {{ services?.version || '—' }}</b></div>
                    <p class="hint">{{ tr('被控提示条、确认窗口等由被控那台电脑上的插件显示：两台电脑都更新到新版，新功能和修复才会完全生效。远程时在“更多 → 对方电脑 → 电脑信息”可看到对方的版本。') }}</p>
                </div>
                <button v-if="advCount" class="adv-toggle" @click="toggleAdv"><Icon :name="showAdv ? 'chevron-down' : 'chevron-right'" size="14" />{{ showAdv ? tr('收起高级设置') : tr('显示高级设置（{n} 项）', { n: advCount }) }}</button>
            </section>
            <!-- 始终占位：各页内容列位置一致，切换时不左右跳 -->
            <aside class="toc" :aria-label="tr('本页目录')">
                <div v-if="toc.length > 2" class="toc-title">{{ tr('本页') }}</div>
                <a v-for="t in toc.length > 2 ? toc : []" :key="t.i" :class="{ on: t.i === tocActive, sec: t.sec }" @click="!t.sec && jumpToc(t.i)">{{ tr(t.text) }}</a>
            </aside>
        </div>
    </div>
</template>

<style scoped>
.rec-row { gap: 8px; }
.rec-name { min-width: 0; display: flex; flex-direction: column; }
.rec-name b { font-size: 13px; font-weight: 500; }
.rec-mask { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: 20px; background: rgba(0, 0, 0, 0.6); }
.rec-player { width: min(960px, 100%); display: flex; flex-direction: column; gap: 10px; padding: 14px; border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-lg); }
.rec-video { width: 100%; max-height: 70vh; border-radius: var(--radius); background: #000; }
.log-tools { gap: 8px; margin-bottom: 6px; flex-wrap: nowrap; }
.log-search { flex: 1; min-width: 0; height: 32px; }
.log-tools .seg { flex: none; flex-wrap: nowrap; }
.log-tools .seg button { white-space: nowrap; }
.settings { height: 100%; display: flex; flex-direction: column; }
.head { height: 48px; flex: none; display: flex; align-items: center; gap: 10px; padding: 0 12px; background: var(--surface); border-bottom: 1px solid var(--border); }
.body { flex: 1; min-height: 0; display: flex; }
.tabs { width: auto; min-width: 148px; flex: none; padding: 12px 8px; display: flex; flex-direction: column; gap: 2px; border-right: 1px solid var(--border); background: var(--surface); }
.tabs button { text-align: left; padding: 9px 12px; font-size: 13px; white-space: nowrap; border: 0; background: transparent; border-radius: var(--radius-sm); cursor: pointer; color: var(--text-2); }
.tabs button.on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.pane { flex: 1; overflow: auto; padding: 16px 18px 24px; }
.sec-nav { position: sticky; top: -16px; z-index: 2; display: flex; gap: 6px; margin: -16px -18px 4px; padding: 10px 18px; background: var(--bg); border-bottom: 1px solid var(--border); }
.sec-nav a { padding: 4px 12px; border-radius: var(--radius-pill); background: var(--surface); border: 1px solid var(--border); color: var(--text-2); font-size: 12px; cursor: pointer; }
.sec-nav a:hover { border-color: var(--accent); color: var(--accent); }
.sec-h { margin: 18px 2px 8px; font-size: 13px; font-weight: 600; color: var(--text-3); letter-spacing: 0.04em; scroll-margin-top: 52px; }
.sec-nav + .sec-h { margin-top: 10px; }
.pane > * { max-width: 760px; margin-left: auto; margin-right: auto; } /* 单栏居中：长短内容都不失衡 */
/* 宽屏右侧“本页目录”：列出本页设置项，点击跳转，滚动时高亮当前位置 */
.toc { display: none; width: 200px; flex: none; padding: 20px 16px 20px 0; overflow: auto; }
@media (min-width: 1240px) {
    .toc { display: block; }
    .sec-nav { display: none; } /* 宽屏有右侧目录，顶部小节按钮就不重复显示 */
}
.toc-title { margin: 0 0 8px 10px; font-size: 12px; font-weight: 600; color: var(--text-3); }
.toc a { display: block; padding: 6px 10px; border-left: 2px solid var(--border); color: var(--text-2); font-size: 13px; cursor: pointer; line-height: 1.4; }
.toc a:hover { color: var(--text); background: var(--surface-2); }
.toc a.on { border-left-color: var(--accent); color: var(--accent); font-weight: 600; }
.toc a.sec { margin-top: 10px; border-left-color: transparent; color: var(--text-3); font-size: 12px; font-weight: 600; cursor: default; background: none; }
.locked { flex: 1; display: flex; align-items: center; justify-content: center; }
.lock-card { width: 300px; display: flex; flex-direction: column; gap: 10px; padding: 24px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow); }
.lock-card b { font-size: 16px; }
.lock-card .hint { margin: 0; }
.tier { font-style: normal; margin-left: 6px; padding: 1px 6px; border-radius: var(--radius-pill); background: linear-gradient(135deg, #f59e0b, #f97316); color: #fff; font-size: 10px; font-weight: 600; }
.share-new { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 8px 0; padding: 10px 12px; border-radius: var(--radius); background: var(--accent-soft); font-size: 13px; }
.share-new b { font-size: 15px; letter-spacing: 1px; user-select: all; }
.btn.danger { color: var(--danger); border-color: var(--danger); }
.field { gap: 10px; margin-bottom: 8px; flex-wrap: wrap; }
.field .label { width: 72px; flex: none; margin-bottom: 0; font-size: 13px; color: var(--text-2); }
.turn-grid { display: grid; grid-template-columns: 2fr 1fr 1fr auto; gap: 8px; align-items: center; }
.turn-grid .btn { height: 40px; padding: 0 20px; }
@media (max-width: 640px) { .turn-grid { grid-template-columns: 1fr 1fr; } .turn-grid .input.mono { grid-column: 1 / -1; } }
/* 每组设置一张卡片：组与组之间界线清楚 */
.group { scroll-margin-top: 56px; margin-bottom: 12px; padding: 14px 16px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); break-inside: avoid; }
.title { font-size: 14px; font-weight: 600; margin-bottom: 10px; display: flex; gap: 8px; align-items: center; min-height: 28px; color: var(--text); }
.title .hint { font-weight: 400; font-size: 12px; }
.styles { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }
.style-card { text-align: left; padding: 10px; border: 1px solid var(--border); background: var(--surface); border-radius: var(--radius); cursor: pointer; display: flex; flex-direction: column; gap: 4px; }
.style-card.on { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-ring); position: relative; }
.style-card.on::after { content: ''; position: absolute; right: 8px; top: 8px; width: 18px; height: 18px; border-radius: 50%; background: var(--accent) url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'><path d='M20 6 9 17l-5-5'/></svg>") center no-repeat; }
.preview-img { display: block; width: 100%; aspect-ratio: 3 / 2; object-fit: cover; object-position: top left; border-radius: var(--radius-sm); border: 1px solid var(--border); margin-bottom: 6px; background: var(--surface-2); }
.style-card.on .preview-img { border-color: var(--accent); }
.seg { display: inline-flex; background: var(--surface-2); border-radius: var(--radius); padding: 3px; gap: 2px; flex-wrap: wrap; }
.seg button { border: 0; background: transparent; padding: 6px 14px; border-radius: var(--radius-sm); cursor: pointer; color: var(--text-2); }
.seg button.on { background: var(--surface); color: var(--text); box-shadow: var(--shadow-sm); }
.swatches { display: flex; gap: 10px; flex-wrap: wrap; }
.swatch { width: 30px; height: 30px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; position: relative; }
.swatch.on { box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--text); }
.swatch.custom { background: var(--surface); display: flex; align-items: center; justify-content: center; color: var(--text-2); overflow: hidden; border: 1.5px dashed var(--text-3); }
.swatch.custom:hover { color: var(--accent); border-color: var(--accent); }
.swatch.custom input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
.range { accent-color: var(--accent); }
.demo { display: flex; gap: 10px; align-items: center; margin-top: 12px; flex-wrap: wrap; }
.fixed { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; max-width: 380px; }
.err { color: var(--danger); font-size: 12px; }
.item { padding: 6px 0; border-bottom: 1px solid var(--border); font-size: 13px; }
.log { padding: 8px 0; border-bottom: 1px solid var(--border); font-size: 13px; }
.log.bad b { color: var(--text-2); }
.log .tag { font-size: 11px; padding: 2px 8px; border-radius: var(--radius-pill); background: var(--accent-soft); color: var(--accent); flex: none; }
.log.bad .tag { background: var(--surface-2); color: var(--danger); }
.log .acts { margin-top: 6px; }
.log b .hint, .item .hint.mono { margin-left: 8px; font-weight: 400; }
.log { transition: background var(--t-fast); }
.totp-setup { display: flex; gap: 16px; margin-top: 10px; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.qr-box { flex: none; width: 150px; height: 150px; padding: 6px; background: #fff; border-radius: var(--radius-sm); }
.qr-box :deep(svg) { width: 100%; height: 100%; display: block; }
.totp-steps { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; font-size: 13px; }
.totp-steps p { margin: 0; color: var(--text-2); }
.secret { font-size: 13px; letter-spacing: 1px; word-break: break-all; color: var(--text); user-select: all; }
.sub-title { margin: 14px 0 6px; font-size: 13px; color: var(--text-2); }
.ip-allow { height: auto; padding: 8px 10px; resize: vertical; font-size: 12px; line-height: 1.6; }
.perm-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; }
.perm-grid > .toggle.row { margin-top: 0 !important; }
.btn.armed { background: var(--danger) !important; border-color: var(--danger) !important; color: #fff !important; }
.row > .hint:first-child, .row > .label:first-child { flex: none; white-space: nowrap; }
.meter { height: 8px; border-radius: 4px; background: var(--surface-3); overflow: hidden; margin-bottom: 6px; }
.meter i { display: block; height: 100%; background: var(--accent); }
.meter i.full { background: var(--danger); }
.guide { margin: 6px 0 0; padding-left: 20px; font-size: 12px; color: var(--text-2); line-height: 1.9; }
.path { padding: 8px 10px; border-radius: var(--radius-sm); background: var(--surface-2); font-size: 12px; word-break: break-all; }
/* 开关：替代原生复选框 */
.toggle { cursor: pointer; gap: 10px; align-items: flex-start; font-size: 13px; line-height: 20px; color: var(--text); }
/* 设置列表：文字在左、开关右对齐（参考 UU / 系统设置），长页面更整齐；权限两列网格保持开关在前 */
.pane > .group > .toggle, .pane > .group > label.toggle { flex-direction: row-reverse; justify-content: space-between; gap: 16px; }
.pane > .group > .toggle > input[type='checkbox'] { margin-top: 1px; }
.toggle + .toggle { margin-top: 10px !important; }
.settings:not(.show-adv) .pane > .group.adv { display: none; }
.push-qr { display: flex; gap: 14px; align-items: center; margin-top: 8px; }
.push-qr .qr { width: 148px; height: 148px; flex: none; background: #fff; border-radius: var(--radius); padding: 4px; }
.push-qr .qr :deep(svg) { width: 100%; height: 100%; }
.pane > .adv-toggle { display: flex; width: fit-content; align-items: center; gap: 4px; margin: 4px auto 16px; padding: 6px 12px; border: 1px dashed var(--border); border-radius: var(--radius-pill); background: transparent; color: var(--text-2); font-size: 12px; cursor: pointer; }
.adv-toggle:hover { color: var(--accent); border-color: var(--accent); }
/* 开关文字：主句一行，说明换到下一行灰色小字（不再用括号塞在一行里） */
.toggle .tl { display: flex; flex-direction: column; min-width: 0; }
.toggle .tl small { margin-top: 1px; font-size: 12px; line-height: 18px; color: var(--text-3); }
.toggle input[type='checkbox'] { appearance: none; -webkit-appearance: none; width: 34px; height: 20px; margin: 0; flex: none; border-radius: 10px; background: #a3acbd; position: relative; cursor: pointer; transition: background 0.15s; }
.toggle input[type='checkbox']::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25); transition: transform 0.15s; }
.toggle input[type='checkbox']:checked { background: var(--accent); }
.toggle input[type='checkbox']:checked::after { transform: translateX(14px); }
p.hint { margin: 8px 0 0; font-size: 13px; line-height: 1.7; color: color-mix(in srgb, var(--text-2) 65%, var(--text-3)); } /* 说明文字：比默认提示大一号、深一档，大段说明更好读 */
.group > .seg + .seg, .group > div + .seg { margin-top: 8px; }
.group > p.hint + .btn, .group > p.hint + .row, .group > .btn + p.hint { margin-top: 10px; }
@media (max-width: 640px) { .styles { grid-template-columns: 1fr; } .tabs { width: 110px; } }
.mcp-kv { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 13px; }
.mcp-kv > span { flex: none; width: 88px; color: var(--text-3); white-space: nowrap; }
.mcp-kv code { flex: 1; min-width: 0; padding: 5px 8px; border-radius: var(--radius-sm); background: var(--surface-2); font-family: var(--mono); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mcp-kv .btn { flex: none; }
.mcp-log { max-height: 180px; overflow: auto; border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 4px 8px; }
.mcp-row { display: flex; gap: 10px; font-size: 12px; padding: 3px 0; color: var(--text-2); }
.mcp-row.bad { color: var(--danger); }
.mcp-row .t { flex: none; width: 70px; color: var(--text-3); }
.mcp-row .n { flex: none; width: 90px; font-family: var(--mono); }
.mcp-row .c { flex: none; width: 96px; }
.mcp-row .d { flex: 1; min-width: 0; }
.empty-row { display: flex; align-items: flex-start; gap: 10px; padding: 12px; border: 1px dashed var(--border); border-radius: var(--radius-sm); color: var(--text-2); font-size: 13px; line-height: 1.6; }
.empty-row .ic { margin-top: 2px; color: var(--text-3); }
.sub-label { margin: 10px 0 6px; font-size: 12px; font-weight: 600; color: var(--text-2); }
.hours { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }
.days { display: flex; gap: 6px; }
.day { width: 32px; height: 30px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); color: var(--text-2); cursor: pointer; font-size: 13px; }
.day.on { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.input.time { width: 110px; flex: none; }
.turn-guide { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
.turn-cmd { margin: 0; padding: 8px 10px; border-radius: var(--radius-sm); background: var(--surface-2); font-family: var(--mono); font-size: 11.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-all; user-select: text; }
</style>
