// 主界面共用的数据与操作（三套风格的首页都基于它）
import { ref, reactive, computed, watch, effectScope } from 'vue';
import { renderSVG } from 'uqr';
import { ut, svc, copyText, systemDark, WEB_URL } from '@/platform';
import { settings, signalUrl, receiveDir, displayName, customIceServers, onSettingsWarn } from '@/stores/settings';
import { setMcpHost, applyMcp, onMcpResult, onMcpWindowClosed } from '@/engine/mcp';
import { device, rotateTempPassword, getIdentity, codeSalt, createSwitchToken, revokeSwitchToken, createScanToken, revokeScanToken, scanUsed } from '@/stores/device';
import { controlled, endAll, sendFilesToController, sendFolderToController, cancelTransfer, holdTransfer, clearTransfers, startBroadcast, stopBroadcast, restartControlled } from '@/engine/controlled';
import { recent, touchRecent, setRecentNote, addRecentStats, setRecentPerms } from '@/stores/recent';
import { lan } from '@/stores/lan';
import { entitlement } from '@/stores/entitlement';
import { limitsFor, FEATURE_NAMES, tierHas } from '@uremote/shared/entitlement';
import { viewPrefs } from '@uremote/shared/ui/viewPrefs.js';
import { myDevices, accountKey, requestHelp, dismissHelp, refreshMyDevices, wakeDevice, groupKeyNow } from '@/stores/mydevices';
import { formatDeviceCode, normalizeDeviceCode, parseCredentials } from '@uremote/shared/identity';
import { saveThumb } from '@/stores/thumbs';
import { rememberPassword, forgetPassword, savedPassword } from '@/stores/addressbook';

export const toast = reactive({ text: '', type: 'info', timer: null });
export function showToast(text, type = 'info') {
    clearTimeout(toast.timer);
    toast.text = text;
    toast.type = type;
    toast.timer = setTimeout(() => (toast.text = ''), type === 'error' ? 5000 : 2600); // 错误提示通常更长：多留一会儿
}
onSettingsWarn((text) => showToast(text, 'error')); // 设置没能保存时提示

const form = reactive({ code: '', password: '', pendingExtra: null });
/** 预热远程窗口：看样子马上要连接时（选中设备、输入完设备码）提前在后台建好窗口，点连接后立即出现 */
export function prewarmSession() {
    try {
        svc?.windows?.prewarm?.('session', { width: 1280, height: 800, minWidth: 480, minHeight: 320, center: true, backgroundColor: '#000000' });
    } catch {
        /* 预热失败不影响连接 */
    }
}
watch(
    () => normalizeDeviceCode(form.code),
    (code) => code && prewarmSession()
);
let wallId = null; // 屏幕墙窗口（三套首页共用）
// ---------- 键鼠共享细条 ----------
const shareBars = new Map(); // 会话窗口 id → 细条窗口 id
function toggleShareBar(sessionId, data) {
    const old = shareBars.get(sessionId);
    if (old) {
        shareBars.delete(sessionId);
        svc.windows.close(old);
    }
    const edge = data && ['right', 'left', 'top', 'bottom'].includes(data.edge) ? data.edge : null;
    if (!edge) return;
    const b = (ut.getDisplayNearestPoint && ut.getCursorScreenPoint ? ut.getDisplayNearestPoint(ut.getCursorScreenPoint()) : ut.getPrimaryDisplay()).bounds;
    const T = 6; // 细条粗细
    const rect =
        edge === 'left' ? { x: b.x, y: b.y + Math.round(b.height * 0.15), width: T, height: Math.round(b.height * 0.7) }
        : edge === 'top' ? { x: b.x + Math.round(b.width * 0.15), y: b.y, width: Math.round(b.width * 0.7), height: T }
        : edge === 'bottom' ? { x: b.x + Math.round(b.width * 0.15), y: b.y + b.height - T, width: Math.round(b.width * 0.7), height: T }
        : { x: b.x + b.width - T, y: b.y + Math.round(b.height * 0.15), width: T, height: Math.round(b.height * 0.7) };
    const barId = svc.windows.open(
        'sharebar',
        { ...rect, frame: false, transparent: true, resizable: false, movable: false, minimizable: false, maximizable: false, skipTaskbar: true, hasShadow: false, alwaysOnTop: true, minWidth: 1, minHeight: 1, topLevel: 'top' },
        { edge, width: Number(data.width) || 1920, height: Number(data.height) || 1080 },
        (m) => {
            // 细条采集到的键鼠 → 远程会话窗口发出去
            if (m.type === 'share-input' && Array.isArray(m.data)) svc.windows.send(sessionId, { type: 'share-input', events: m.data.slice(0, 200) });
            else if (m.type === 'share-state') svc.windows.send(sessionId, { type: 'share-state', locked: m.data === true });
            else if (m.type === 'share-stop') svc.windows.send(sessionId, { type: 'share-stop' });
            else if (m.type === 'closed' && shareBars.get(sessionId) === barId) {
                shareBars.delete(sessionId);
                svc.windows.send(sessionId, { type: 'share-stop' });
            }
        }
    );
    shareBars.set(sessionId, barId);
}
const ui = reactive({ qrOpen: false, filesOpen: false, view: 'home', settingsTab: '', highlight: '', sessionsOpen: true, note: null });

/** 打开会员页（可高亮某个功能） */
export const homeUi = ui;

/** 会员页暂不开放：设置里隐藏“会员”标签，需要会员的入口只提示、不跳转（恢复时改为 false） */
export const MEMBERSHIP_HIDDEN = true;
export function openMembership(feature = '') {
    if (MEMBERSHIP_HIDDEN) return showToast('这个功能暂未开放');
    ui.settingsTab = 'member';
    ui.highlight = feature;
    ui.view = 'settings';
    try {
        ut?.showMainWindow?.();
    } catch {
        /* 忽略 */
    }
}
const platformState = reactive({ trusted: null, wayland: false });
/** 读取一次被控能力状态（macOS 辅助功能授权在用户去设置里勾选后会变化，进入插件时重新读取） */
export function refreshPlatformState() {
    try {
        if (svc?.platform === 'darwin') platformState.trusted = svc.native.accessibilityTrusted();
        if (svc?.platform === 'linux') platformState.wayland = Boolean(svc.native.linuxInfo()?.wayland);
    } catch {
        /* 忽略 */
    }
}
const sessions = reactive({ list: [] }); // 本机作为控制端打开的会话窗口
// 首页“正在远程”卡片只列真正连上的（连接中、失败、被取消的不算，免得卡片残留）
const liveSessions = computed(() => sessions.list.filter((s) => s.connected && s.stage !== 'failed' && s.stage !== 'ended'));
// 把打开的远程列表推给每个会话窗口：在远程窗口里就能切换到另一台（类似标签页）
watch(
    () => sessions.list.map((s) => `${s.id}|${s.name}|${s.code}|${s.stage}`).join(','),
    () => {
        const list = sessions.list.map((s) => ({ id: s.id, name: s.name || formatDeviceCode(s.code) || s.code, stage: s.stage }));
        for (const s of sessions.list) svc?.windows.send(s.id, { type: 'sessions', self: s.id, list });
    }
);

// 交换控制方向的两头（只注册一次，不随首页组件卸载）：
//   本机同意了对方的交换请求 → 用对方给的一次性口令连过去；对方已按本机的请求连上来 → 关掉本机控制它的窗口
let mcpReady = false;
/** AI 操作我的设备：把连接与远程窗口交给 MCP 模块（只注册一次） */
function initMcp(connectMine) {
    if (mcpReady) return;
    mcpReady = true;
    setMcpHost({ connectMine, sessions: () => sessions.list.filter((s) => svc?.windows.isOpen(s.id)), send: (id, message) => Boolean(svc?.windows.send(id, message)) });
    applyMcp().catch(() => {});
}
let switchScope = null;
const switchWindows = new Map(); // 对方设备码 → 发起交换的远程窗口（对方连上来后只关这个窗口）
function watchSwitchSides(connect) {
    if (switchScope) return;
    switchScope = effectScope(true);
    switchScope.run(() => {
        watch(
            () => controlled.switchTo,
            (req) => {
                if (!req) return;
                controlled.switchTo = null;
                if (Date.now() - req.at >= 30000) return;
                const open = sessions.list.find((s) => s.code === req.code && svc?.windows.isOpen(s.id));
                if (open) svc.windows.focus(open.id); // 已有连它的窗口：不重复打开
                else connect(req.code, req.token, req.name);
            }
        );
        watch(
            () => controlled.switched,
            (info) => {
                if (!info) return;
                controlled.switched = null;
                const id = switchWindows.get(info.code);
                switchWindows.delete(info.code);
                if (id && sessions.list.some((s) => s.id === id)) svc?.windows.send(id, { type: 'disconnect' });
            }
        );
    });
}

// （只注册一次：useHome 在多处调用，各自生成会互相顶掉，二维码里的口令就失效了）
// 扫码连接：每次打开二维码生成一次性口令（网址 # 片段不会发给服务器，网页打开后立即从地址栏抹掉）
const scanLink = ref('');
let scanRefresh = null;
let scanGen = 0;
async function refreshScanLink() {
    clearTimeout(scanRefresh);
    const gen = ++scanGen;
    scanLink.value = '';
    if (!ui.qrOpen) return revokeScanToken(); // 关闭二维码：口令立即作废（被拍照、截图转发也用不了）
    if (!device.code) return;
    try {
        const token = await createScanToken();
        if (gen !== scanGen) return; // 期间又换过一次：以最新的为准（服务端只认最后生成的口令）
        if (!ui.qrOpen) return revokeScanToken(); // 生成期间二维码已关闭
        scanLink.value = `${WEB_URL}/#c=${device.code}&k=${token}`;
        scanRefresh = setTimeout(refreshScanLink, 9 * 60 * 1000); // 口令 10 分钟有效：二维码一直开着时提前换新
    } catch {
        scanLink.value = `${WEB_URL}/#c=${device.code}`; // 生成失败：退回只含设备码
    }
}
watch(() => ui.qrOpen, refreshScanLink);
// 口令刚被用掉（有人扫码连上）：二维码还开着就立即换新口令
watch(() => scanUsed.count, () => ui.qrOpen && refreshScanLink());

export function useHome() {
    const codeText = computed(() => formatDeviceCode(device.code));
    const statusText = computed(() => {
        if (!device.ready) return device.error ? `启动失败：${device.error}` : '正在准备…';
        if (controlled.sessions.length) return `正在被远程控制（${controlled.sessions.length}）`;
        return device.online ? '在线 · 可被连接' : '正在连接网络…';
    });

    function copyCredentials() {
        if (settings.tempPasswordOn === false) return showToast('临时密码已关闭：请在设置 → 被控与安全里开启，或用“扫码连接”“邀请链接”', 'error');
        copyText(`uRemote 远程控制\n设备码：${codeText.value}\n临时密码：${device.tempPassword}`);
        showToast('已复制设备码和临时密码');
    }

    /** 粘贴对方发来的整段信息（含设备码和密码）：两项一起填好 */
    function pasteCredentials(event) {
        const parsed = parseCredentials(event?.clipboardData?.getData('text') || '');
        if (!parsed) return false;
        event.preventDefault();
        form.code = formatDeviceCode(parsed.code);
        if (parsed.password) form.password = parsed.password;
        showToast(parsed.password ? '已识别设备码和密码，点“远程控制”即可连接' : '已识别设备码');
        return true;
    }

    function copyCode() {
        if (!device.code) return;
        copyText(device.code);
        showToast('已复制设备码');
    }

    function copyPassword() {
        if (!device.tempPassword || settings.tempPasswordOn === false) return;
        copyText(device.tempPassword);
        showToast('已复制临时密码');
    }

    function copyInvite() {
        // 邀请链接只带设备码；密码请另行告诉对方（链接可能被转发）
        copyText(`用 uRemote 连接我的电脑：${inviteLink.value}\n设备码：${codeText.value}` + (settings.tempPasswordOn === false ? '\n密码：请向我要固定密码' : `\n临时密码：${device.tempPassword}`));
        showToast('已复制邀请信息，发给对方即可');
    }

    const inviteLink = computed(() => (device.code ? `${WEB_URL}/#c=${device.code}` : ''));
    /** 邀请二维码：手机扫码打开网页版并自动填好设备码（不含密码） */
    const qrSvg = computed(() => (scanLink.value ? renderSVG(scanLink.value, { border: 2, ecc: 'M' }) : ''));

    /** 附近的设备：局域网内发现的 uRemote 设备，带上最近连接中的备注名 */
    const nearby = computed(() =>
        lan.peers.map((peer) => ({ ...peer, name: recent.list.find((item) => item.code === peer.code)?.name || peer.name }))
    );

    /** 被控能力提示：macOS 需授权“辅助功能”；Linux Wayland 下只能控制部分程序 */
    const platformTip = computed(() => {
        if (!svc?.native) return '';
        if (svc.platform === 'darwin' && platformState.trusted === false) return '要让别人能操作这台 Mac，请在“系统设置 → 隐私与安全性 → 辅助功能”中允许 uTools，并在“屏幕录制”中允许 uTools。';
        if (svc.platform === 'linux' && platformState.wayland) return '当前是 Wayland 桌面：远程只能看到画面，键鼠只能控制部分程序。需要完整控制请在登录界面切换到 X11（Xorg）会话。';
        return '';
    });

    const receiveDirText = computed(() => (settings.receiveDir, receiveDir() || '下载目录'));

    function revealFile(file) {
        if (file && ut?.shellShowItemInFolder) ut.shellShowItemInFolder(file);
    }

    /** 被控期间把本机文件发给对方 */
    function pickFilesForController() {
        if (!ut?.showOpenDialog) return;
        const paths = ut.showOpenDialog({ title: '选择要发给对方的文件', properties: ['openFile', 'multiSelections'] });
        if (!paths || !paths.length) return;
        const count = sendFilesToController(paths);
        if (count) {
            ui.filesOpen = true;
            showToast(`正在发送 ${paths.length} 个文件`);
        } else showToast('发送失败：没有正在进行的远程', 'error');
    }

    /**
     * 连接我的设备：对方开启了免密，或对方正在向我求助时，用账号密钥直接连接；否则填好设备码等待输入密码
     */
    function connectMine(item, extra = {}) {
        const helping = myDevices.helpRequests.some((r) => r.code === item.code);
        const key = accountKey();
        if ((item.trust || helping) && key) {
            dismissHelp(item.code);
            return connect(item.code, key, item.name, extra);
        }
        form.code = formatDeviceCode(item.code);
        form.pendingExtra = extra && Object.keys(extra).length ? { ...extra, code: item.code } : null; // 输完密码连接时沿用所选的打开方式
        showToast(item.trust ? '这台电脑还没同步到账号密钥，请输入对方的密码' : '对方未开启免密连接，请输入对方的密码');
    }

    function wake(item) {
        const result = wakeDevice(item.code);
        if (result === 'sent') showToast(`已向「${item.name || formatDeviceCode(item.code)}」发送开机信号，稍等片刻刷新在线状态`);
        else if (result === 'relayed') showToast('已请同一局域网内的另一台电脑代发开机信号');
        else if (result === 'no-mac') showToast('这台电脑还没登记网卡信息（需在它上面打开过新版 uRemote）', 'error');
        else showToast('没有找到与它同一局域网的在线电脑来代发开机信号', 'error');
    }

    /** 批量开机：给所有离线的我的设备发开机信号 */
    let waking = false;
    async function wakeAll() {
        if (waking) return showToast('正在逐台发送开机信号，请稍候');
        const offline = myDevices.list.filter((d) => d.online === false && d.code !== device.code);
        waking = true;
        let sent = 0;
        try {
            for (const d of offline) {
                let result = '';
                try {
                    result = wakeDevice(d.code);
                } catch {
                    result = '';
                }
                if (result === 'sent' || result === 'relayed') sent += 1;
                if (result === 'relayed' && d !== offline[offline.length - 1]) {
                    showToast(`已发送 ${sent} 台，其余经局域网内的设备代发，每 10 秒一台…`);
                    await new Promise((r) => setTimeout(r, 11000));
                }
            }
        } finally {
            waking = false;
        }
        showToast(sent ? `已向 ${sent} 台设备发送开机信号，稍等片刻刷新在线状态` : '没有可唤醒的设备（需要它们登记过网卡，且同一局域网内有在线设备代发）', sent ? 'info' : 'error');
    }

    function askHelp(item) {
        if (!item.online) return showToast('对方不在线', 'error');
        if (!requestHelp(item.code)) return showToast('当前 uTools 不支持加密存储，无法发起求助', 'error');
        showToast(`已向「${item.name || formatDeviceCode(item.code)}」求助，对方连过来时本机会弹窗确认`);
    }

    /** 被控期间把整个文件夹发给对方（保持目录结构） */
    function pickFolderForController() {
        if (!ut?.showOpenDialog) return;
        const dirs = ut.showOpenDialog({ title: '选择要发给对方的文件夹', properties: ['openDirectory'] });
        if (!dirs || !dirs[0]) return;
        try {
            const result = sendFolderToController(dirs[0]);
            if (!result.files) return showToast('这个文件夹是空的', 'error');
            ui.filesOpen = true;
            if (result.capped) showToast(`文件夹里有 ${result.files} 个文件，一次最多排队 200 个：已发送前 ${result.capped} 个，其余请稍后再发，或请对方用“传文件”浏览下载`, 'error');
            else showToast(`正在发送文件夹（${result.files} 个文件）`);
        } catch (error) {
            showToast(error.message, 'error');
        }
    }

    async function refreshPassword() {
        await rotateTempPassword();
        showToast('已更换临时密码');
    }

    /**
     * 超级桌面的程序窗口：uTools 窗口不能 window.open，由主窗口用 uTools 接口创建，
     * 远程窗口与它之间的消息（本机回环画面的协商、键鼠操作）经这里转发
     */
    const appWinIds = new Map(); // "远程窗口编号|key" → 程序窗口编号
    function openAppWin(sessionId, d) {
        const key = typeof d?.key === 'string' && /^[a-z0-9-]{4,40}$/.test(d.key) ? d.key : '';
        if (!key || appWinIds.has(`${sessionId}|${key}`) || appWinIds.size >= 12) return;
        const size = (v, min, max) => Math.min(max, Math.max(min, Math.round(Number(v) || 0)));
        const title = String(d.title || 'uRemote').slice(0, 200);
        let winId = null;
        try {
            winId = svc.windows.open('appwin', { width: size(d.width, 320, 3840), height: size(d.height, 200, 2160), minWidth: 240, minHeight: 160, center: true, backgroundColor: '#000000', title }, { title, rect: d.rect, cfg: d.cfg }, (msg) => {
                if (msg.type === 'app') svc.windows.send(sessionId, { type: 'appwin-msg', key, m: msg.data });
                else if (msg.type === 'closed') {
                    appWinIds.delete(`${sessionId}|${key}`);
                    svc.windows.close?.(winId);
                    svc.windows.send(sessionId, { type: 'appwin-closed', key });
                }
            });
        } catch (error) {
            svc.windows.send(sessionId, { type: 'appwin-closed', key, error: error.message });
            return;
        }
        appWinIds.set(`${sessionId}|${key}`, winId);
    }
    function closeAppWin(sessionId, key) {
        const winId = appWinIds.get(`${sessionId}|${key}`);
        if (!winId) return;
        appWinIds.delete(`${sessionId}|${key}`);
        svc.windows.close?.(winId);
    }

    /** extra.panel：连上后直接打开的面板（fm 文件传输 / shell 终端 / tunnel 端口映射） */
    function connect(code = form.code, password = form.password, name = '', extra = {}) {
        if (form.pendingExtra && !Object.keys(extra).length && normalizeDeviceCode(code) === form.pendingExtra.code) extra = form.pendingExtra;
        form.pendingExtra = null;
        // 手动 IP 直连：输入框里填的是局域网地址（如 192.168.1.20），不经信令服务器
        const ip = /^\s*(\d{1,3}(?:\.\d{1,3}){3})\s*$/.exec(String(code || ''))?.[1] || '';
        const target = ip ? '' : normalizeDeviceCode(code);
        if (!target && !ip) return showToast('设备码应为 9 位数字（同一局域网内也可以直接填对方的 IP 地址）', 'error');
        // 断网（连不上信令服务）时，同一局域网内开启了直连的设备自动改走局域网
        const peer = target && !device.online ? lan.peers.find((p) => p.code === target && p.direct) : null;
        const lanTarget = ip ? { host: ip, port: 0 } : peer ? { host: peer.address, port: peer.direct } : null;
        if (target === device.code) return showToast('不能连接本机', 'error');
        const already = svc && sessions.list.find((s) => s.code === (target || ip) && svc.windows.isOpen(s.id));
        if (already) return svc.windows.focus(already.id); // 已经开着这台的远程窗口：切过去
        // 不填密码：向对方请求控制（对方需开启“无密码请求控制”，并点允许）
        if (!String(password || '').trim()) showToast('未填密码：将向对方发送控制请求，需要对方点“允许”');
        if (!svc) return showToast('请在 uTools 中使用', 'error');
        // 同时远程的电脑数量按会员档位（已打开的同一台电脑不算）
        const limit = limitsFor(entitlement.value).concurrentSessions;
        const open = sessions.list.filter((s) => svc.windows.isOpen(s.id));
        sessions.list = open;
        if (open.length >= limit && !open.some((s) => s.code === (target || ip))) {
            showToast(`免费版最多同时远程 ${limit} 台电脑，开通 VIP 不限数量`, 'error');
            return openMembership('multiSession');
        }
        const recentName = name || recent.list.find((item) => item.code === target)?.name || '';
        let id = null;
        try {
            id = svc.windows.open(
                'session',
                { width: 1280, height: 800, minWidth: 480, minHeight: 320, center: true, backgroundColor: '#000000', maximize: settings.ctlMaximize },
                {
                    code: target,
                    lan: lanTarget,
                    password,
                    signalUrl: signalUrl(),
                    receiveDir: receiveDir(),
                    fileConflict: settings.fileConflict,
                    savePasswords: settings.savePasswords,
                    usedSaved: Boolean(target) && password === savedPassword(target) && Boolean(password), // 用的是记住的密码（被拒时要忘掉）
                    accountAuth: Boolean(accountKey()) && password === accountKey(), // 用账号密钥免密连接（失败时提示原因，而不是“密码错误”）
                    lockOnEnd: settings.ctlLockOnEnd,
                    keepAwake: settings.ctlKeepAwake,
                    tier: entitlement.value.tier,
                    // 用本机设备身份签名连接请求：对方能看到“来自哪台电脑”，可设为信任或拉黑
                    identity: getIdentity() ? { ...getIdentity(), codeSalt: codeSalt() } : null,
                    name: displayName(),
                    clipboardSync: settings.clipboardSync,
                    clipboardMode: settings.clipboardMode,
                    extraIceServers: customIceServers(),
                    viewPrefs: { ...viewPrefs },
                    prefs: { preset: settings.ctlPreset, audio: settings.ctlAudio, fit: settings.ctlFit, stats: settings.ctlStats, autoRecord: settings.ctlAutoRecord, relayTcp: settings.relayTcp },
                    appearance: { ...settings.appearance },
                    systemDark: systemDark(),
                    title: recentName || (target ? formatDeviceCode(target) : ip),
                    startPanel: ['fm', 'shell', 'tunnel'].includes(extra?.panel) ? extra.panel : '',
                    watch: extra?.watch === true,
                    pair: { key: groupKeyNow(), acct: myDevices.acct, auto: Boolean(accountKey()) && password === accountKey() } // auto：只有用账号密钥连上（证明同一账号）才自动互加
                },
                (message) => {
                    if (message.type === 'stage') {
                        const entry = sessions.list.find((s) => s.id === id);
                        if (entry) {
                            entry.stage = message.data?.stage;
                            if (entry.stage === 'connected') entry.connected = true;
                        }
                        if (message.data?.stage === 'connected' && target) touchRecent(target, recentName);
                    } else if (message.type === 'upgrade') {
                        openMembership(typeof message.data === 'string' && FEATURE_NAMES[message.data] ? message.data : '');
                    } else if (message.type === 'share-bar') {
                        // 键鼠共享：在屏幕边缘开细条窗口 / 关闭（data 为 null 时关闭）
                        toggleShareBar(id, message.data);
                    } else if (message.type === 'remember-password') {
                        // 账号密钥（我的设备免密）不是对方的密码，不记
                        if (target && settings.savePasswords && typeof message.data === 'string' && message.data.length <= 128 && message.data !== accountKey()) rememberPassword(target, message.data);
                    } else if (message.type === 'switch-token') {
                        // 交换控制方向：对方要通过信令服务连回本机，本机须在线
                        if (!target) svc.windows.send(id, { type: 'switch-token', error: '局域网 IP 直连时不能交换，请用设备码连接' });
                        else if (!device.online) svc.windows.send(id, { type: 'switch-token', error: '本机没有连上服务器，对方连不回来' });
                        else createSwitchToken(target).then((token) => (switchWindows.set(target, id), svc.windows.send(id, { type: 'switch-token', code: device.code, token }))).catch(() => svc.windows.send(id, { type: 'switch-token', error: '生成口令失败' }));
                    } else if (message.type === 'switch-refused') {
                        if (target) revokeSwitchToken(target);
                    } else if (message.type === 'switch-session') {
                        if (typeof message.data === 'string' && sessions.list.some((s) => s.id === message.data)) svc.windows.focus(message.data);
                    } else if (message.type === 'mcp-result') {
                        onMcpResult(message.data);
                    } else if (message.type === 'appwin-open') {
                        openAppWin(id, message.data);
                    } else if (message.type === 'appwin-msg') {
                        const w = appWinIds.get(`${id}|${message.data?.key}`);
                        if (w) svc.windows.send(w, message.data.m);
                    } else if (message.type === 'appwin-close') {
                        closeAppWin(id, message.data?.key);
                    } else if (message.type === 'fit') {
                        if (message.data && Number.isFinite(message.data.w) && Number.isFinite(message.data.h)) svc.windows.fit?.(id, Math.round(message.data.w), Math.round(message.data.h));
                    } else if (message.type === 'ai') {
                        // 命令行 AI 助手：远程窗口发来对话，主窗口调用 uTools 自带 AI（uTools 7.0+），只回文字，不执行任何命令
                        const req = message.data?.req;
                        const msgs = Array.isArray(message.data?.messages) ? message.data.messages.filter((m) => m && ['system', 'user', 'assistant'].includes(m.role) && typeof m.content === 'string').slice(-8).map((m) => ({ role: m.role, content: m.content.slice(0, 8000) })) : [];
                        const ai = window.utools?.ai;
                        if (typeof req !== 'string' || !msgs.length) return;
                        if (typeof ai !== 'function') svc.windows.send(id, { type: 'ai-result', req, ok: false, error: '当前 uTools 版本不支持 AI（需要 7.0 以上）' });
                        else Promise.resolve(ai({ messages: msgs })).then((r) => svc.windows.send(id, { type: 'ai-result', req, ok: true, text: String(r?.content || '').slice(0, 12000) })).catch((e) => svc.windows.send(id, { type: 'ai-result', req, ok: false, error: String(e?.message || e || 'AI 调用失败').slice(0, 200) }));
                    } else if (message.type === 'forget-password') {
                        if (target) forgetPassword(target); // 记住的密码被对方拒绝（对方改了密码）：忘掉，下次让用户重新输入
                    } else if (message.type === 'perms') {
                        if (target && message.data && typeof message.data === 'object') setRecentPerms(target, message.data);
                    } else if (message.type === 'summary') {
                        if (target && message.data && typeof message.data === 'object') addRecentStats(target, message.data);
                    } else if (message.type === 'thumb') {
                        if (target) saveThumb(target, message.data);
                    } else if (message.type === 'paired') {
                        setTimeout(() => refreshMyDevices(), 2500);
                    } else if (message.type === 'mini') {
                        svc.windows.mini?.(id, message.data === true, message.data === 'release');
                    } else if (message.type === 'opacity') {
                        svc.windows.opacity?.(id, Number(message.data));
                    } else if (message.type === 'reveal') {
                        revealFile(typeof message.data === 'string' ? message.data : '');
                    } else if (message.type === 'closed') {
                        for (const k of [...appWinIds.keys()]) if (k.startsWith(`${id}|`)) closeAppWin(id, k.slice(id.length + 1)); // 远程窗口关了：它的程序窗口一起关
                        svc.windows.close?.(id); // 窗口已关：清掉后台的窗口记录与消息处理（否则每关一个窗口留一条）
                        onMcpWindowClosed(id);
                        toggleShareBar(id, null); // 会话窗口关了：细条一起关
                        const entry = sessions.list.find((s) => s.id === id);
                        sessions.list = sessions.list.filter((s) => s.id !== id);
                        // 连上过的远程结束后，询问是否写个备注（可忽略）
                        if (settings.ctlAskNote && entry?.connected && target && !ui.note) ui.note = { code: target, name: entry.name || formatDeviceCode(target), text: recent.list.find((r) => r.code === target)?.note || '' };
                    }
                }
            );
        } catch (error) {
            return showToast(error.message, 'error');
        }
        sessions.list.push({ id, code: target || ip, name: recentName || (ip ? `局域网 ${ip}` : ''), stage: 'finding' });
        form.password = '';
    }

    /** 屏幕墙：同时查看多台在线、已开启免密的我的设备（SVIP） */
    const wallDevices = computed(() => myDevices.list.filter((d) => d.online && d.trust && d.code !== device.code));
    function openWall() {
        if (!tierHas(entitlement.value.tier, 'monitorWall')) return openMembership('monitorWall');
        const key = accountKey();
        if (!key) return showToast('当前 uTools 版本不支持加密存储，无法使用屏幕墙', 'error');
        const devices = wallDevices.value.slice(0, 9).map((d) => ({ code: d.code, name: d.name || formatDeviceCode(d.code) }));
        if (!devices.length) return showToast('没有在线且开启了免密连接的设备', 'error');
        if (wallId && svc.windows.isOpen(wallId)) return svc.windows.focus(wallId); // 已经打开：切过去
        const id = svc.windows.open(
            'wall',
            { width: 1280, height: 760, minWidth: 480, minHeight: 320, center: true, backgroundColor: '#0b0f17' },
            { devices, password: key, signalUrl: signalUrl(), tier: entitlement.value.tier, identity: getIdentity() ? { ...getIdentity(), codeSalt: codeSalt() } : null, name: displayName(), extraIceServers: customIceServers(), appearance: { ...settings.appearance }, systemDark: systemDark() },
            (message) => {
                if (message.type === 'open') {
                    const item = myDevices.list.find((d) => d.code === message.data);
                    if (item) connectMine(item);
                } else if (message.type === 'closed' && wallId === id) wallId = null;
            }
        );
        wallId = id;
    }

    /** 会话管理：切换到某个远程窗口 / 结束它 */
    function focusSession(id) {
        svc?.windows.focus(id);
    }
    function closeSession(id) {
        svc?.windows.send(id, { type: 'disconnect' }); // 会话窗口保存完录像后自己关闭
        setTimeout(() => svc?.windows.isOpen(id) && svc.windows.close(id), 15000); // 窗口关闭时由 closed 事件从列表移除
    }
    function saveNote() {
        if (ui.note) setRecentNote(ui.note.code, ui.note.text);
        ui.note = null;
    }

    /** 一对多演示（SVIP） */
    async function beginBroadcast() {
        if (!tierHas(entitlement.value.tier, 'broadcast')) return openMembership('broadcast');
        const password = await startBroadcast();
        if (password) showToast('已开始演示：把设备码和演示密码发给观众即可观看（只能看，不能操作）');
    }
    function copyBroadcast() {
        if (!controlled.broadcast) return;
        copyText(`设备码：${formatDeviceCode(device.code)}\n演示密码：${controlled.broadcast.password}\n（可用 uTools 插件 uRemote 或手机浏览器打开 ${WEB_URL} 观看）`);
        showToast('已复制观看方式');
    }

    watchSwitchSides(connect);
    initMcp(connectMine);
    return {
        beginBroadcast,
        stopBroadcast,
        copyBroadcast,
        openWall,
        wallDevices,
        focusSession,
        closeSession,
        saveNote,
        device,
        settings,
        controlled,
        recent,
        sessions,
        liveSessions,
        form,
        ui,
        lan,
        nearby,
        myDevices,
        connectMine,
        wakeAll,
        askHelp,
        wake,
        dismissHelp,
        refreshMyDevices,
        inviteLink,
        qrSvg,
        receiveDirText,
        platformTip,
        codeText,
        statusText,
        /** 离线时点状态标签：立即重新连接服务器 */
        reconnectServer() {
            if (device.online) return;
            restartControlled();
            showToast('正在重新连接服务器…');
        },
        copyCredentials,
        copyCode,
        copyPassword,
        pasteCredentials,
        copyInvite,
        refreshPassword,
        connect,
        endControlled: () => endAll('local'),
        pickFilesForController,
        pickFolderForController,
        cancelTransfer,
        holdTransfer,
        clearTransfers,
        revealFile,
        formatDeviceCode
    };
}
