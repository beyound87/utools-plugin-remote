// 授权计算：根据购买记录与商品表得出当前档位与到期时间。
// 收费开关关闭（下载量破千、开通收费之前）时，所有人按最高档使用。

export const TIERS = ['free', 'vip', 'svip'];
const RANK = { free: 0, vip: 1, svip: 2 };
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 功能 → 最低档位（与设计文档第 2.4 / 3 节一致；数量类权益见 LIMITS）。
 * 原则（2026-12-01 确认）：免费版要强于竞品免费版——跨境免费、无人值守与设备列表免费、文件不限大小、局域网 60 帧；
 * 付费只收进阶体验（VIP）与团队运维（SVIP）。
 */
export const FEATURES = {
    // 免费
    remoteAssist: 'free',
    unattended: 'free',
    myDevices: 'free',
    lanDiscovery: 'free',
    webController: 'free',
    textClipboard: 'free',
    imageClipboard: 'free',
    fileTransfer: 'free',
    sendText: 'free',
    chat: 'free',
    helpRequest: 'free',
    trustedDevices: 'free',
    wakeOnLan: 'free',
    powerActions: 'free',
    privacyScreen: 'free',
    permissions: 'free',
    addressBook: 'free',
    folderTransfer: 'free',
    lanDirect: 'free',
    // 直连时没有成本的基础能力：免费（2026-12 调整，原为 VIP）
    remoteAudio: 'free',
    fileClipboard: 'free',
    fileManager: 'free',
    systemInfo: 'free',
    screenshot: 'free',
    // VIP：进阶体验
    multiSession: 'vip',
    quality4k: 'vip',
    superScreen: 'vip',
    multiScreenView: 'vip',
    sharedInput: 'vip',
    windowShare: 'vip',
    castScreen: 'vip',
    voiceCall: 'vip',
    screenshotRecord: 'vip', // 录制画面（截图已免费）
    annotation: 'vip',
    dualPaneFiles: 'vip',
    autoRecord: 'vip',
    relativeMouse: 'vip',
    remoteResolution: 'vip',
    touchInjection: 'vip',
    ultraQuality: 'vip',
    // SVIP：团队与运维
    deviceSharing: 'svip',
    monitorWall: 'svip',
    broadcast: 'svip',
    taskManager: 'svip',
    remoteCamera: 'svip',
    remoteShell: 'svip',
    portForward: 'svip',
    folderSync: 'svip'
};

/** 数量类权益：跨境连接不设限制（与国内一致） */
export const LIMITS = {
    free: { relayBytes: 0.4e9, concurrentSessions: 2, maxHeight: 1080, publicFps: 30, lanFps: 60, relayQuality: 'lite', addressGroups: 3 },
    vip: { relayBytes: 1.5e9, concurrentSessions: Infinity, maxHeight: 2160, publicFps: 60, lanFps: 60, relayQuality: 'full', addressGroups: Infinity },
    svip: { relayBytes: 4e9, concurrentSessions: Infinity, maxHeight: 2160, publicFps: 60, lanFps: 60, relayQuality: 'full', addressGroups: Infinity }
};

export const TIER_NAMES = { free: '免费版', vip: 'VIP', svip: 'SVIP' };

/** 功能的一句话说明（会员页悬停显示；名称保持简短，不折行） */
export const FEATURE_TIPS = {
    superScreen: '多块显示器临时合成一块，所有程序都在这块屏上（Windows）',
    multiScreenView: '把对方几块屏幕同时显示在一个画面里，或每块屏单独开一个窗口',
    sharedInput: '一套键盘鼠标在两台电脑间来回移动',
    windowShare: '只看对方某一个程序窗口，其他内容不传',
    castScreen: '把本机画面推给对方看',
    fileClipboard: '复制文件，在对方电脑上直接粘贴',
    fileManager: '浏览对方电脑的文件，上传、下载',
    dualPaneFiles: '本机与对方磁盘并排显示，拖拽传输',
    relativeMouse: '玩游戏、做 3D 时鼠标不跑偏',
    touchInjection: '对方是触摸屏时可以直接点按',
    ultraQuality: '直连时不压缩画质，适合设计、看视频',
    deviceSharing: '给别人一个限时访问密码',
    monitorWall: '同时看多台电脑的画面',
    broadcast: '把本机画面同时给多人看',
    folderSync: '本机与对方的文件夹保持一致'
};

/** 功能的中文名（升级提示用） */
export const FEATURE_NAMES = {
    multiSession: '同时远程多台电脑',
    quality4k: '2K / 4K 高清画质',
    superScreen: '超级屏',
    multiScreenView: '多屏同时看 / 分屏窗口',
    sharedInput: '键鼠共享',
    windowShare: '只看某个窗口',
    remoteAudio: '远程声音',
    castScreen: '投屏',
    fileClipboard: '剪贴板文件',
    fileManager: '远程文件管理',
    voiceCall: '语音通话',
    screenshotRecord: '录制画面',
    systemInfo: '对方电脑信息',
    annotation: '白板标注',
    dualPaneFiles: '双栏传输',
    autoRecord: '自动录制',
    relativeMouse: '游戏鼠标模式',
    remoteResolution: '调整对方分辨率',
    touchInjection: '触屏操作',
    ultraQuality: '原画画质',
    deviceSharing: '设备共享',
    monitorWall: '屏幕墙',
    broadcast: '一对多演示',
    taskManager: '任务管理器',
    remoteCamera: '远程摄像头',
    remoteShell: '远程终端',
    portForward: '端口映射',
    folderSync: '文件夹同步'
};

function validTier(tier) {
    return Object.prototype.hasOwnProperty.call(RANK, tier) ? tier : 'free';
}

/** 一次远程的有效档位：控制端与被控端取较高者（任一方开通即可解锁；网页端没有账号，用电脑一方的权益） */
export function sessionTier(a, b) {
    const x = validTier(a);
    const y = validTier(b);
    return RANK[x] >= RANK[y] ? x : y;
}

/** 按档位判断功能（档位字符串版本） */
export function tierHas(tier, feature) {
    return hasFeature({ tier: validTier(tier) }, feature);
}

/** 某功能需要的档位名称（“VIP” / “SVIP”） */
export function requiredTierName(feature) {
    return TIER_NAMES[FEATURES[feature]] || '';
}

function parseTime(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'string' || !value) return NaN;
    // uTools 返回 "yyyy-MM-dd HH:mm:ss"（北京时间）
    const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(value);
    if (match) {
        const [, y, mo, d, h, mi, s] = match.map(Number);
        return Date.UTC(y, mo - 1, d, h - 8, mi, s);
    }
    return Date.parse(value);
}

/**
 * @param {object} input
 * @param {boolean} input.enabled 收费开关
 * @param {Array<{goods_id: string, paid_at: string|number}>} input.payments 购买记录
 * @param {Record<string, {tier: 'vip'|'svip', days: number}>} input.goods 商品表
 * @param {number} [input.now]
 * @returns {{tier: 'free'|'vip'|'svip', expiresAt: number|null, launchFree: boolean}}
 */
export function computeEntitlement({ enabled, payments = [], goods = {}, now = Date.now() }) {
    if (!enabled) return { tier: 'svip', expiresAt: null, launchFree: true };
    const ends = { vip: 0, svip: 0 };
    const sorted = payments
        .map((payment) => ({ item: goods[payment && payment.goods_id], paidAt: parseTime(payment && payment.paid_at) }))
        .filter(({ item, paidAt }) => item && RANK[item.tier] > 0 && Number.isFinite(item.days) && item.days > 0 && Number.isFinite(paidAt))
        .sort((a, b) => a.paidAt - b.paidAt);
    // 同档位多次购买按顺序顺延：在该档位仍有效时续费，从原到期时间往后加
    for (const { item, paidAt } of sorted) {
        ends[item.tier] = Math.max(ends[item.tier], paidAt) + item.days * DAY_MS;
    }
    if (ends.svip > now) return { tier: 'svip', expiresAt: ends.svip, launchFree: false };
    if (ends.vip > now) return { tier: 'vip', expiresAt: ends.vip, launchFree: false };
    return { tier: 'free', expiresAt: null, launchFree: false };
}

export function hasFeature(entitlement, feature) {
    const required = FEATURES[feature];
    if (!required) throw new Error(`未知功能：${feature}`);
    return RANK[entitlement.tier] >= RANK[required];
}

export function limitsFor(entitlement) {
    return LIMITS[entitlement.tier] || LIMITS.free;
}
