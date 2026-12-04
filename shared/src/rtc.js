// WebRTC 会话（插件与网页端共用，依赖浏览器标准 RTCPeerConnection）
//
// 通道划分：
//   control  可靠有序：认证、按键、鼠标按键、剪贴板、文件控制、聊天等
//   mouse    有序但不重传：鼠标移动与滚轮（丢掉过时的位置比等待重传更流畅）
//   file     可靠有序：文件数据块
// 画面：控制端预留只收不发的视频收发器；被控端认证与确认通过后才把屏幕画面挂上（replaceTrack，无需重新协商）。
import { parseMessage, encodeMessage, CONTROL_TYPES } from './protocol.js';
import { sdpFingerprint, fingerprintPair, answerChallenge, createChallenge, verifyAnswer } from './auth.js';
import { sanitizeInput } from './input.js';
import { checkDeviceProof, pinKey, ipPinnedCode, pinIp } from './deviceproof.js';
import { fastRenderSupported, attachFastRender, passThrough } from './fastrender.js';
import { preferredCodecOrder, applyCodecOrder, createAdaptiveLevel } from './codec.js';

const AUTH_TIMEOUT_MS = 20000;
const CONSENT_TIMEOUT_MS = 65000; // 被控端确认窗口最长 60 秒，再留余量
const CONNECT_TIMEOUT_MS = 40000; // 被控端：40 秒内未完成验证就释放这个连接名额（验证通过后改由动态码与确认窗口各自的超时约束）

/** 画质档位：按线路类型与授权决定（局域网不花带宽，放开上限） */
export const QUALITY = {
    // keepResolution：局域网带宽充足，默认保持分辨率（“均衡”策略会在带宽估计还没升上来时先降到 480×270，画面很糊）
    lan: { maxBitrate: 20_000_000, maxFramerate: 60, scale: 1, keepResolution: true },
    // 直连也默认保持分辨率：带宽暂时不够时先降帧率（远程桌面最怕文字糊）；“流畅”档才优先保帧率
    direct: { maxBitrate: 8_000_000, maxFramerate: 30, scale: 1, keepResolution: true },
    directPlus: { maxBitrate: 12_000_000, maxFramerate: 60, scale: 1, keepResolution: true },
    // 中继多为跨地域长链路（延迟高、易丢包）：优先保证清晰度（文字看得清），带宽不够时降帧率而不是降分辨率。
    // efficient：双方支持时改用 AV1（屏幕内容编码工具，同等清晰度码率约省 25% 以上），省中继流量
    // 免费中继：不降分辨率（720p 放大到 1080p 屏上文字明显发糊），改为降帧率、限码率省流量；静止画面几乎不耗流量，停下来文字就是清楚的
    relayFree: { maxBitrate: 1_200_000, maxFramerate: 20, maxHeight: 1080, preferResolution: true, efficient: true },
    relay: { maxBitrate: 4_000_000, maxFramerate: 24, scale: 1, preferResolution: true, efficient: true }
};

/** AV1 同等清晰度下的码率系数（屏幕内容实测省 25%~50%，取保守值） */
export const AV1_BITRATE_FACTOR = 0.7;
const HELPER_CODEC = /\/(rtx|red|ulpfec|flexfec-03)$/i;

/**
 * 选择本次发送用的编码：需要省流量（efficient）且双方都协商了 AV1、本机 CPU 够用时用 AV1，否则用协商结果的首选编码。
 * @param {object[]} negotiated sender.getParameters().codecs
 */
export function pickSendCodec(negotiated, { efficient = false, banned = false, cores = 0, prefer = [] } = {}) {
    const list = (negotiated || []).filter((c) => c?.mimeType && !HELPER_CODEC.test(c.mimeType));
    if (!list.length) return null;
    const av1 = list.find((c) => /\/av1$/i.test(c.mimeType));
    if (efficient && av1 && !banned && cores >= 8) return av1;
    // 发送编码默认跟对方 offer 的顺序走（浏览器默认 VP8，软件编码）：改为按本机能力排出的顺序挑第一个协商到的
    // （本机有硬件 H.264 / VP9 时就用它：同样码率更清晰，CPU 占用低得多）
    for (const mime of prefer) {
        if (banned && /\/av1$/i.test(mime)) continue;
        const hit = list.find((c) => c.mimeType.toLowerCase() === mime.toLowerCase());
        if (hit) return hit;
    }
    return list[0];
}

/**
 * 对称型 NAT 端口预测（公司网络常见）：本机连向不同地址时，出口分配不同端口，且多为顺序分配（实测 +1）。
 * 据此补发“下一批可能的端口”给对方，对方往这些端口打洞，撞上本机连向对方时新分配的端口就能直连。
 * 多线出口：国内、国外 STUN 各走一个出口 IP，每个 IP 往往只观测到一个端口（国内 STUN 只有一个可用），
 * 所以只要同一线路下出现两个不同的公网地址或端口，就判定为对称型，并对每个出口 IP 分别预测。
 * 预测候选的优先级低于真实公网地址、高于中继：不影响正常直连，打不通也只多几次探测。
 * @returns {(candidate: RTCIceCandidate) => object[]} 返回需要补发的候选（每个出口 IP 只返回一次）
 */
export function createPortPredictor(count = 16) { // 猜 16 个：公司出口同时有很多人在用，端口被别人占掉几个后仍能撞上
    const groups = new Map();
    let seq = 0;
    // 类型偏好 2（真实公网地址为 100、中继为 0）
    const priority = (2 << 24) + (65535 << 8) + 255;
    const guess = (ports) => {
        const sorted = [...ports].sort((a, b) => a - b);
        const last = sorted[sorted.length - 1];
        if (sorted.length < 2) return Array.from({ length: count }, (_, i) => last + i + 1); // 只见过一个端口：按实测的 +1 顺序往后猜
        const step = last - sorted[sorted.length - 2];
        if (step >= 1 && step <= 16) return Array.from({ length: count }, (_, i) => last + step * (i + 1));
        // 相差很大（同一 IP 下有两组端口池，各自缓慢递增，如 23512→23523、4573→4579）→ 围绕每个已知端口分别往后猜
        return sorted.slice(-3).flatMap((base) => Array.from({ length: Math.ceil(count / 2) }, (_, i) => base + i + 1));
    };
    return (c) => {
        if (!c || c.type !== 'srflx' || c.protocol !== 'udp' || !c.address || !c.port) return [];
        const key = `${c.sdpMid}|${c.usernameFragment || ''}`; // 线路重启（新 ufrag）后重新预测
        const group = groups.get(key) || { ips: new Map(), done: new Set() };
        groups.set(key, group);
        const ports = group.ips.get(c.address) || new Set();
        ports.add(c.port);
        group.ips.set(c.address, ports);
        const endpoints = [...group.ips.values()].reduce((n, set) => n + set.size, 0);
        if (endpoints < 2) return []; // 只见过一个公网地址：还看不出是不是对称型
        const out = [];
        for (const [address, known] of group.ips) {
            if (group.done.has(address)) continue;
            group.done.add(address);
            for (const port of [...new Set(guess(known))]) {
                if (port > 65535 || known.has(port)) continue;
                seq += 1;
                out.push({ candidate: `candidate:${9100 + seq} 1 udp ${priority} ${address} ${port} typ srflx raddr 0.0.0.0 rport 0`, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex, usernameFragment: c.usernameFragment });
            }
        }
        return out;
    };
}

/**
 * Opus 静音不发包（DTX）：没人说话、电脑没声音时几乎不占流量；并声明可收立体声、最高 128kbps
 * （参考 UU 双声道：对方电脑放音乐 / 视频时左右声道都在，说话时 Opus 会自动用低码率）。
 * SDP 里的 fmtp 是接收方的偏好，双方都加上，两个方向都生效。
 */
const OPUS_EXTRA = ['usedtx=1', 'stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=128000'];
export function withOpusDtx(sdp) {
    const opus = new Set();
    for (const m of String(sdp).matchAll(/^a=rtpmap:(\d+) opus\/48000/gim)) opus.add(m[1]);
    if (!opus.size) return sdp;
    return String(sdp).replace(/^a=fmtp:(\d+) ([^\r\n]*)$/gm, (line, pt, fmtp) => {
        if (!opus.has(pt)) return line;
        const have = new Set(fmtp.split(';').map((kv) => kv.trim().split('=')[0].toLowerCase()));
        const add = OPUS_EXTRA.filter((kv) => !have.has(kv.split('=')[0]));
        return add.length ? `a=fmtp:${pt} ${fmtp};${add.join(';')}` : line;
    });
}

/**
 * 设置本端连接描述：先用调过音频参数的版本（Opus DTX 等，省流量）；部分浏览器（iPhone Safari、一些手机内置浏览器）
 * 不接受改写过的描述、报 OperationError，这时退回浏览器原样生成的版本（只少了音频省流量，连接不受影响）
 */
async function setLocalTuned(pc, desc) {
    const tuned = withOpusDtx(desc.sdp);
    if (tuned !== desc.sdp) {
        try {
            return await pc.setLocalDescription({ type: desc.type, sdp: tuned });
        } catch {
            /* 退回原样 */
        }
    }
    return pc.setLocalDescription({ type: desc.type, sdp: desc.sdp });
}

/** 画质偏好：流畅（保帧率）/ 均衡 / 画质（保清晰度） */
export const PRESETS = ['saver', 'smooth', 'balanced', 'quality', 'ultra'];
/** 带宽上限可选值（kbps，0 = 不限） */
export const BW_CAPS = [0, 500, 1000, 2000, 4000, 8000];

/** 在线路与授权上限的基础上按偏好调整：码率倍数、帧率上限、最低缩放、降级策略 */
export function applyPreset(quality, preset) {
    // 省流：手机热点、按流量计费或中继很卡时，大幅降低码率（约为均衡的三分之一），保清晰度降帧率
    if (preset === 'saver') return { ...quality, maxBitrate: Math.min(1_500_000, Math.round(quality.maxBitrate * 0.35)), maxFramerate: Math.min(quality.maxFramerate, 15), maxHeight: Math.min(quality.maxHeight || 1080, 1080), degradation: 'maintain-resolution' };
    if (preset === 'smooth') return { ...quality, maxBitrate: Math.round(quality.maxBitrate * 0.7), maxHeight: Math.min(quality.maxHeight || 1080, 1080), degradation: 'maintain-framerate' };
    // 原画（会员）：直连 / 局域网时码率放到最高、保持原始分辨率与 60 帧，适合设计稿、视频剪辑；走中继时按“画质”处理，不额外耗中继
    if (preset === 'ultra') return quality.efficient ? applyPreset(quality, 'quality') : { ...quality, maxBitrate: Math.round(quality.maxBitrate * 2.5), degradation: 'maintain-resolution' };
    if (preset === 'quality') return { ...quality, maxBitrate: Math.round(quality.maxBitrate * 1.6), maxFramerate: Math.min(quality.maxFramerate, 30), degradation: 'maintain-resolution' };
    return { ...quality, degradation: quality.preferResolution || quality.keepResolution ? 'maintain-resolution' : 'balanced' };
}

function send(channel, message) {
    if (!channel || channel.readyState !== 'open') return false;
    try {
        channel.send(encodeMessage(message));
        return true;
    } catch {
        return false; // 消息过大或通道刚关闭：丢弃这一条，不让异常打断调用方
    }
}

/**
 * 本机网络地址判断。浏览器出于隐私会隐藏主机候选的真实 IP（地址为空或 .local），
 * 双方都是主机候选（未经 NAT 映射、未经中继）且地址不可见时，按局域网直连处理。
 */
function isLocalAddress(address) {
    if (!address) return true;
    return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.|::1$|fd|fc|fe80:)/i.test(address) || address.endsWith('.local');
}

/** 读取当前选中的线路：lan（局域网直连）/ direct（公网直连）/ relay（中继） */
export async function readRoute(pc, given = null) {
    const report = given || (await pc.getStats()); // 已经取到的报告可以直接传进来，不必再取一次
    let pair = null;
    for (const stat of report.values()) {
        if (stat.type === 'transport' && stat.selectedCandidatePairId) pair = report.get(stat.selectedCandidatePairId);
    }
    if (!pair) {
        for (const stat of report.values()) {
            if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded') pair = stat;
        }
    }
    if (!pair) return null;
    const local = report.get(pair.localCandidateId) || {};
    const remote = report.get(pair.remoteCandidateId) || {};
    let route = 'direct';
    if (local.candidateType === 'relay' || remote.candidateType === 'relay') route = 'relay';
    else if (local.candidateType === 'host' && remote.candidateType === 'host' && isLocalAddress(local.address) && isLocalAddress(remote.address)) route = 'lan';
    let inbound = null;
    for (const stat of report.values()) {
        if (stat.type === 'inbound-rtp' && stat.kind === 'video') inbound = stat;
    }
    const codec = inbound?.codecId ? report.get(inbound.codecId) : null;
    const v6 = (a) => typeof a === 'string' && a.includes(':') && !/^(fe80:|fc|fd)/i.test(a);
    return {
        route,
        ipv6: route !== 'relay' && (v6(local.address) || v6(remote.address)), // 经 IPv6 直连（显示用）
        local: { type: local.candidateType, address: local.address, protocol: local.protocol, relayProtocol: local.relayProtocol || '' },
        remote: { type: remote.candidateType, address: remote.address, protocol: remote.protocol },
        rttMs: Number.isFinite(pair.currentRoundTripTime) ? Math.round(pair.currentRoundTripTime * 1000) : null,
        fps: inbound && Number.isFinite(inbound.framesPerSecond) ? Math.round(inbound.framesPerSecond) : null,
        width: inbound?.frameWidth || null,
        height: inbound?.frameHeight || null,
        bytesReceived: inbound?.bytesReceived || 0,
        // 连接质量详情
        codec: codec?.mimeType ? codec.mimeType.replace(/^video\//i, '') : '',
        decoder: inbound?.decoderImplementation || '',
        packetsLost: inbound?.packetsLost || 0,
        packetsReceived: inbound?.packetsReceived || 0,
        framesDropped: inbound?.framesDropped || 0,
        framesReceived: inbound?.framesReceived || 0,
        framesDecoded: inbound?.framesDecoded || 0,
        jitterMs: Number.isFinite(inbound?.jitter) ? Math.round(inbound.jitter * 1000) : null,
        at: Date.now()
    };
}

/**
 * 线路建立失败时，根据双方收集到的候选类型给出原因（大白话）。
 *   host 本机地址 / srflx 经 STUN 得到的公网地址 / relay 中继地址
 */
export async function explainIceFailure(pc, relayLimited = false) {
    const report = await pc.getStats();
    const local = new Set();
    const remote = new Set();
    for (const stat of report.values()) {
        if (stat.type === 'local-candidate') local.add(stat.candidateType);
        else if (stat.type === 'remote-candidate') remote.add(stat.candidateType);
    }
    if (!remote.size) return '没有收到对方的网络信息，对方可能已离线或网络中断';
    if (!local.has('srflx') && !local.has('relay')) return '你当前的网络限制了对外连接（UDP 被屏蔽且无法使用中继）。可换个网络再试，例如手机热点';
    if (!local.has('relay') && relayLimited) return '双方网络之间无法直连，且这台电脑的中继连接次数已达每小时上限，请稍后再试。让双方处于同一局域网可以直接连接';
    if (!local.has('relay')) return '双方网络之间无法直连，且中继服务暂不可用（可能是本月中继额度已用完）。让双方处于同一局域网可以直接连接';
    if (!remote.has('relay') && !remote.has('srflx')) return '对方的网络限制了对外连接，请让对方换个网络再试';
    return '双方网络限制都比较严格，经中继也未能连通，请稍后再试或换个网络';
}

/**
 * 中继只走 TCP / TLS：国内不少网络对出境 UDP 限速或丢包严重，走 TCP 443 反而更稳。
 * 只影响中继候选；直连、局域网不受影响。没有 TCP 地址的服务器保持原样。
 */
export function relayOverTcp(iceServers) {
    return (iceServers || []).map((server) => {
        const urls = [].concat(server.urls || []);
        if (!urls.some((u) => /^turns?:/i.test(u))) return server;
        const kept = urls.filter((u) => !/^turns?:/i.test(u) || /^turns:/i.test(u) || /transport=tcp/i.test(u));
        return kept.some((u) => /^turns?:/i.test(u)) ? { ...server, urls: kept } : server;
    });
}

/**
 * 只保留 STUN（去掉中继服务器）：走中继后后台找直连时用。
 * 实测本机中继候选多达 50 个，乘以对方 40 多个候选，几千条线路排队，而已连通时浏览器每条线路要隔很久才试一次，
 * 真正可能打通的“本机 ⇄ 对方预测端口”几乎轮不到。去掉本机中继候选后只剩几十条，几秒内就能试完。
 * 对方的中继候选仍在：新线路找不到直连时也能经对方中继接上，旧线路在新线路接上前照常使用。
 */
export function stunOnly(iceServers) {
    return (iceServers || [])
        .map((server) => ({ urls: [].concat(server.urls || []).filter((u) => /^stuns?:/i.test(u)) }))
        .filter((server) => server.urls.length);
}

/**
 * 合并中继服务器：配置了自备中继（国内服务器上自建的 TURN）时，只用自备的，不再用内置的 Cloudflare 中继
 * （内置中继从国内绕到海外、慢且按流量计费）；内置的 STUN 保留，直连、局域网照常优先
 */
export function withOwnRelay(builtIn, own) {
    const mine = (own || []).filter((s) => [].concat(s?.urls || []).some((u) => /^turns?:/i.test(u)));
    if (!mine.length) return [...(builtIn || []), ...(own || [])];
    const stunOnly = (builtIn || [])
        .map((s) => ({ ...s, urls: [].concat(s?.urls || []).filter((u) => /^stuns?:/i.test(u)) }))
        .filter((s) => s.urls.length)
        .map(({ username, credential, ...rest }) => rest);
    return [...stunOnly, ...mine];
}

/** 中继丢包率超过此值（连续两个 5 秒窗口）时自动改走 TCP 中继 */
export const RELAY_LOSS_LIMIT = 0.08;

/** 两次统计之间画面的丢包率；样本太少（画面静止时几乎不发包）返回 null */
export function lossRatio(prev, cur) {
    if (!prev || !cur) return null;
    const lost = (cur.packetsLost || 0) - (prev.packetsLost || 0);
    const got = (cur.packetsReceived || 0) - (prev.packetsReceived || 0);
    if (lost < 0 || got < 0 || lost + got < 150) return null;
    return lost / (lost + got);
}

/** 只提供指定编码（及重传 / 纠错）：对方必须用它编码；本机不支持该编码时不做限制 */
function preferCodec(transceiver, codec) {
    if (!codec || codec === 'auto' || !transceiver.setCodecPreferences) return;
    const all = globalThis.RTCRtpReceiver?.getCapabilities?.('video')?.codecs || [];
    const wanted = all.filter((c) => c.mimeType.toLowerCase() === `video/${codec}`);
    if (!wanted.length) return;
    const helpers = all.filter((c) => /\/(rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType));
    try {
        transceiver.setCodecPreferences([...wanted, ...helpers]);
    } catch {
        /* 不支持则自动协商 */
    }
}

/**
 * 控制端会话。
 * @param {object} options
 * @param {{iceServers: object[], send: Function, on: Function, close: Function}} options.signal 已建立的信令（connectAsController 返回）
 * @param {string} options.password
 * @param {(status: {stage: string, message?: string}) => void} options.onStatus
 * @param {(stream: MediaStream) => void} options.onStream
 * @param {(message: object) => void} [options.onControl] 被控端发来的其他控制消息（screens、clipboard、chat 等）
 * @param {(data: ArrayBuffer) => void} [options.onFileData] 文件通道的数据块
 * @param {string} [options.codec] 指定画面编码（h264 / vp9 / vp8 / av1；auto 或对方不支持时自动协商）
 * @param {object[]} [options.extraIceServers] 用户自备的中继服务器
 */
export function startControllerSession({ signal, password, onStatus, onStream, onControl, onFileData, onVoice, onLocalCandidate, codec = 'auto', extraIceServers = [], relayTcp = false, netSignature = null, deviceCode = '', lanHost = '', fastRender = true }) {
    const servers = withOwnRelay(signal.iceServers, extraIceServers);
    const ownRelay = servers.some((s) => extraIceServers.includes(s) && [].concat(s.urls || []).some((u) => /^turns?:/i.test(u))); // 本次只用自备中继（没用内置中继）
    const fast = fastRender && fastRenderSupported(); // 低延迟显示（绕过内核视频缓冲），见 fastrender.js
    const pc = new RTCPeerConnection({ iceServers: relayTcp ? relayOverTcp(servers) : servers, ...(fast ? { encodedInsertableStreams: true } : {}) });
    const control = pc.createDataChannel('control', { ordered: true });
    const mouse = pc.createDataChannel('mouse', { ordered: true, maxRetransmits: 0 });
    const file = pc.createDataChannel('file', { ordered: true });
    file.binaryType = 'arraybuffer';
    file.onmessage = (event) => ready && event.data instanceof ArrayBuffer && onFileData?.(event.data);
    const videoTransceiver = pc.addTransceiver('video', { direction: 'recvonly' });
    preferCodec(videoTransceiver, codec); // 手机不再改编码偏好：部分手机自带浏览器会因此拒绝连接描述；被控端对手机本就优先 H.264、AV1 排最后
    const audioTransceiver = pc.addTransceiver('audio', { direction: 'recvonly' }); // 远程声音：对方开启后才有数据
    const castTransceiver = pc.addTransceiver('video', { direction: 'sendonly' }); // 投屏：把本机屏幕推给对方，开启后才有数据
    const voiceTransceiver = pc.addTransceiver('audio', { direction: 'sendrecv' }); // 语音通话：双方麦克风，开启后才有数据
    // 低延迟显示：画面接收端接上 WebCodecs；其余每一路都必须原样接通（开启 encodedInsertableStreams 后不接就不出数据）
    let fastView = null;
    let nativeVideo = null;
    if (fast) {
        for (const endpoint of [audioTransceiver.receiver, castTransceiver.sender, voiceTransceiver.sender, voiceTransceiver.receiver]) passThrough(endpoint);
        try {
            fastView = attachFastRender(videoTransceiver.receiver, { onNeedKey: () => ready && !ended && send(control, { type: 'refresh' }) }); // 低延迟显示需要关键帧时向对方要
        } catch {
            passThrough(videoTransceiver.receiver);
            fastView = null;
        }
    }
    let voiceTrack = null;
    let tunnelSeq = 0;
    let castTrack = null;
    let ended = false;
    let ready = false;
    let verified = false; // 对方已证明知道密码（防止被信令中间人冒充被控端）
    let verifiedFingerprint = ''; // 验证时对方的 DTLS 指纹（之后重启线路必须一致）
    let lastPointer = [0.5, 0.5];
    let settleTimer = null;
    let relativeMode = false;

    const status = (stage, message, reason = '') => !ended && onStatus?.({ stage, message, reason });
    function end(message, stage = 'ended', reason = '') {
        if (ended) return;
        status(stage, message, reason);
        ended = true;
        try {
            send(control, { type: 'bye' });
        } catch {
            /* 通道已关闭 */
        }
        castTrack?.stop();
        voiceTrack?.stop();
        fastView?.stop();
        clearTimeout(authTimer);
        clearTimeout(settleTimer);
        clearTimeout(restartGuard);
        clearTimeout(restartTimer);
        clearTimeout(disconnectTimer);
        clearTimeout(upgradeTimer);
        clearInterval(netTimer);
        clearInterval(lossTimer);
        clearTimeout(tcpPending?.timer);
        globalThis.removeEventListener?.('online', onNetworkChange);
        globalThis.navigator?.connection?.removeEventListener?.('change', onNetworkChange);
        try {
            signal.send({ type: 'bye', final: true }); // 信令也发一份（final：用户主动结束；普通的信令断开不带）：数据通道来不及送出时，对方也能立即释放名额、恢复光标与隐私屏
        } catch {
            /* 信令已断 */
        }
        // 数据通道里的 bye 还没送出就关连接会被丢掉：稍等再关（被控端同样等 300 毫秒）
        const closeAll = () => {
            pc.close();
            signal.close();
        };
        if (control.readyState === 'open') setTimeout(closeAll, 300);
        else closeAll();
    }

    let videoReceiver = null;
    let lowLatency = null;
    /** 局域网：画面一到就显示（Chromium 低延迟播放），省掉几十毫秒缓冲；其他线路保持默认缓冲，避免抖动卡顿 */
    function tuneLatency(route) {
        fastView?.setRoute?.(route); // 帧整形的缓冲上限按线路调整（直连、中继抖动更大）
        const want = route === 'lan' ? 0 : route === 'direct' ? 0.06 : null;
        if (!videoReceiver || want === lowLatency) return;
        lowLatency = want;
        try {
            if ('playoutDelayHint' in videoReceiver) videoReceiver.playoutDelayHint = want;
        } catch {
            /* 不支持：保持默认 */
        }
    }
    const predictPorts = createPortPredictor();
    const remoteStream = new MediaStream();
    /** 画面轨道：低延迟时始终用同一条生成轨道（原画面只在低延迟画面停顿时补帧），录像、分屏不会因切换而中断 */
    function showVideo() {
        if (!nativeVideo) return;
        if (fastView) fastView.setNative(nativeVideo);
        const want = fastView ? fastView.track : nativeVideo;
        if (remoteStream.getVideoTracks()[0] === want) return;
        for (const t of remoteStream.getVideoTracks()) remoteStream.removeTrack(t);
        remoteStream.addTrack(want);
        if (!ended) onStream?.(remoteStream);
    }
    pc.ontrack = (event) => {
        // 对方的麦克风单独播放（不受“远程声音”开关影响）
        if (event.transceiver === voiceTransceiver) return onVoice?.(event.track);
        if (event.track.kind === 'video') {
            videoReceiver = event.receiver;
            nativeVideo = event.track;
            return showVideo();
        }
        if (!remoteStream.getTracks().includes(event.track)) remoteStream.addTrack(event.track);
        onStream?.(remoteStream);
    };
    pc.onicecandidate = (event) => {
        if (!event.candidate) return;
        signal.send({ type: 'ice', candidate: event.candidate.toJSON() });
        // 端口预测只在连上之后找直连时用（线路重启）：刚建立连接时发几十个猜测地址会让浏览器先逐个试它们，中继要等很久才轮到，连接明显变慢
        if (ready) for (const extra of predictPorts(event.candidate)) signal.send({ type: 'ice', candidate: extra });
        // 本机路由器端口映射成功后补发一个外网候选
        onLocalCandidate?.(event.candidate, (extra) => !ended && signal.send({ type: 'ice', candidate: extra }));
    };
    // ---------- 线路自动恢复（ICE 重启） ----------
    let signalOpen = true;
    let restarts = 0; // 本次断线已尝试的次数
    let restartTimer = null;
    let disconnectTimer = null;
    let restarting = false;
    let restartGuard = null;
    async function restartIce(quiet = false) {
        if (ended || !ready || !signalOpen || restarting || signal.open === false) return false;
        restarting = true;
        try {
            pc.restartIce?.();
            const offer = await pc.createOffer({ iceRestart: true });
            await setLocalTuned(pc, offer);
            signal.send({ type: 'offer', sdp: pc.localDescription.sdp });
        } catch {
            restarting = false;
            return false;
        }
        clearTimeout(restartGuard);
        restartGuard = setTimeout(() => (restarting = false), 10000); // 回应丢失也不会卡住之后的恢复
        if (!quiet) status('reconnecting', '网络有变化，正在自动恢复线路…');
        return true;
    }
    function scheduleRecovery() {
        if (restartTimer || ended) return;
        // 信令已断开、无法重启线路：短暂断续让浏览器自己恢复，真正失败（failed）才结束
        // 信令已断开、无法重启线路：给浏览器 6 秒自己恢复（短暂断续），仍没恢复就结束，交给上层整体重连（以前要等到 failed，约 30 秒以上）
        if (ready && !signalOpen) {
            if (pc.connectionState === 'failed') return giveUp();
            restartTimer = setTimeout(() => {
                restartTimer = null;
                if (!ended && pc.connectionState !== 'connected') giveUp();
            }, 30000);
            return;
        }
        if (!ready || restarts >= 3) return giveUp();
        restoreServers?.(); // 正在找直连（只用 STUN）时断了：恢复中继再找线路
        if (restarts >= 1) revertTcp(); // 已因丢包改走 TCP 中继：第一次恢复仍用 TCP（换回 UDP 多半还会断），再不行才恢复原配置
        restarts += 1;
        restartIce().then((ok) => !ok && (restarts = Math.max(0, restarts - 1))); // 没发出去（上一次重启还没结束）不算用掉一次机会
        // 15 秒内恢复不了就再试，三次都不行才结束
        restartTimer = setTimeout(() => {
            restartTimer = null;
            restarting = false;
            if (pc.connectionState !== 'connected') scheduleRecovery();
        }, 15000);
    }
    async function giveUp() {
        const reason = ready ? '网络连接中断' : await explainIceFailure(pc, signal.relayLimited === true).catch(() => '双方之间无法建立线路');
        end(ready ? `${reason}，请检查网络后重新连接` : reason, 'failed', !ready && ownRelay ? 'ice-own' : undefined); // 只用自备中继也没连上：上层改用内置中继再试一次
    }
    pc.onconnectionstatechange = async () => {
        const st = pc.connectionState;
        if (st === 'failed') {
            clearTimeout(disconnectTimer);
            if (ready) scheduleRecovery();
            else giveUp();
        } else if (st === 'disconnected') {
            if (!ready) return; // 还没连上：不打断确认流程
            status('reconnecting', '网络不稳定，正在恢复…');
            // 断续超过 3 秒还没自己恢复：主动重启线路（比等系统判定失败快得多）
            clearTimeout(disconnectTimer);
            disconnectTimer = setTimeout(() => pc.connectionState === 'disconnected' && scheduleRecovery(), 2000); // 系统判定断续前已等了约 5 秒，再等 2 秒足够
        } else if (st === 'connected') {
            clearTimeout(disconnectTimer);
            clearTimeout(restartTimer);
            restartTimer = null;
            restarting = false;
            restarts = 0;
            if (ready) status('connected');
        }
    };
    signal.on('answer', (m) => {
        // L2：只在自己发出 offer、等待回应时接受；重启时指纹必须与验证时相同
        if (pc.signalingState !== 'have-local-offer') return;
        if (verifiedFingerprint && sdpFingerprint(m.sdp) !== verifiedFingerprint) return;
        restarting = false;
        pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(() => !ready && end('对方的连接信息无效', 'failed'));
    });
    signal.on('ice', (m) => m.candidate && pc.addIceCandidate(m.candidate).catch(() => {}));
    // 远程建立后以数据通道与连接状态为准：信令断开（对方网络抖动、信令服务重启）时服务端发来的 reject / bye 不结束远程
    signal.on('reject', (m) => !ready && end(m.reason === 'denied' ? '对方的设置不接受你的连接（可能未开启远程协助、只允许信任的设备，或你被拒绝过）' : '对方无法接受连接', 'failed', String(m.reason || '')));
    signal.on('bye', (m) => (!ready || m?.final === true) && end('对方已结束远程'));
    signal.on('relay-quota', (m) => onControl?.(m)); // 信令服务告知：对方电脑本月中继额度已用完
    signal.on('close', () => {
        signalOpen = false; // 之后无法再重启线路
        // 连接建立后信令断开不影响会话
        if (!ready) end('信令连接已断开', 'failed');
    });

    let upgradeTimer = null;
    let restoreServers = null; // 找直连期间临时只用 STUN：恢复原配置
    let restoreTimer = null;
    let relaySince = 0; // 这次走上中继的时刻（离开中继清零）
    let upgradeTries = 0; // 这次走中继期间已经试过几次找直连
    // 走中继后找直连的时间点（相对走上中继的时刻）：5 秒、20 秒、2 分钟、10 分钟，之后每 30 分钟（线路重启期间中继照常使用，画面不断）
    const UPGRADE_AT = [5000, 20000, 120000, 600000];
    function scheduleUpgrade() {
        if (ended) return;
        clearTimeout(upgradeTimer);
        upgradeTimer = setTimeout(async () => {
            const info = await readRoute(pc).catch(() => null);
            if (ended) return;
            if (!info) {
                /* 重启线路期间暂时读不到选中的线路：这一轮不算，免得清零后反复重启 */
            } else if (info.route !== 'relay') {
                relaySince = 0; // 不在中继上：重新开始计时
                upgradeTries = 0;
            } else {
                if (!relaySince) relaySince = Date.now();
                const due = UPGRADE_AT[upgradeTries] ?? 600000 + (upgradeTries - UPGRADE_AT.length + 1) * 1800000;
                if (Date.now() - relaySince >= due && pc.connectionState === 'connected') {
                    upgradeTries += 1;
                    const before = pc.getConfiguration().iceServers || [];
                    const lean = stunOnly(before);
                    let swapped = false;
                    if (lean.length) {
                        try {
                            pc.setConfiguration({ ...pc.getConfiguration(), iceServers: lean }); // 只影响这次重启收集的候选，当前线路不受影响
                            swapped = true;
                        } catch {
                            /* 不支持就照旧 */
                        }
                    }
                    const ok = await restartIce(true);
                    if (ok) setTimeout(() => (restarting = false), 10000); // 回应丢失时也别卡住之后的恢复
                    if (swapped) {
                        const leanKey = JSON.stringify(lean);
                        restoreServers = () => {
                            restoreServers = null;
                            clearTimeout(restoreTimer);
                            try {
                                // 期间换过配置（改用 TCP 中继等）就不覆盖
                                if (JSON.stringify(pc.getConfiguration().iceServers || []) === leanKey) pc.setConfiguration({ ...pc.getConfiguration(), iceServers: before });
                            } catch {
                                /* 已关闭 */
                            }
                        };
                        clearTimeout(restoreTimer);
                        restoreTimer = setTimeout(() => restoreServers?.(), ok ? 20000 : 0);
                    }
                }
            }
            scheduleUpgrade();
        }, 5000); // 每 5 秒看一次线路（只读统计，开销很小）
    }
    // 网络变了（Wi-Fi 切 4G、换了网络、断网又恢复）：立即找新线路，不等连接超时（省下 3~30 秒）。
    // 只认真正的网络切换（online 事件、网络类型变了）：手机浏览器的网速估算一变也会发 change 事件，不能因此反复重启线路
    let netNudge = 0;
    let netType = globalThis.navigator?.connection?.type || '';
    /** 网络有变化：立即重新找线路（线路重启期间旧线路照常使用，画面不断）；gap 内不重复 */
    function nudgeRoute(gap = 30000, delay = 500) {
        if (ended || !ready) return;
        if (['disconnected', 'failed'].includes(pc.connectionState)) return; // 断线恢复流程（scheduleRecovery）在管，不另发
        if (Date.now() - netNudge < gap) return;
        setTimeout(() => {
            if (ended || pc.connectionState !== 'connected') return;
            restartIce(true).then((ok) => {
                if (!ok) return; // 没发出去（正在重启线路等）：不计入冷却，下次变化还能触发
                netNudge = Date.now();
                setTimeout(() => (restarting = false), 10000);
            });
        }, delay);
    }
    async function onNetworkChange(event) {
        if (ended || !ready) return;
        if (event?.type === 'change') {
            const type = globalThis.navigator?.connection?.type || '';
            if (type && type !== netType) {
                netType = type;
                return nudgeRoute();
            }
            // 同类网络之间切换（如换了一个 Wi-Fi，从外面回到公司局域网）：只在走中继时找直连，每分钟最多一次
            // （手机浏览器的网速估算一变也会发 change 事件，线路已是直连时不理会）
            const info = await readRoute(pc).catch(() => null);
            if (info?.route === 'relay') nudgeRoute(60000);
            return;
        }
        nudgeRoute();
    }
    globalThis.addEventListener?.('online', onNetworkChange);
    globalThis.navigator?.connection?.addEventListener?.('change', onNetworkChange);
    // 插件：每 5 秒比对本机网卡地址，一变（换了网络、回到局域网）2 秒后重新找线路；网页读不到网卡地址，靠上面的事件
    let netSig = null; // null：还没读过（第一次只记录）
    const netTimer = typeof netSignature === 'function' ? setInterval(async () => {
        // 已是局域网直连：没有更好的线路可换，不读网卡（Windows 上读一次约 9ms）
        if (!ready || (await readRoute(pc).catch(() => null))?.route === 'lan') return void (netSig = null);
        let sig = '';
        try {
            sig = String(netSignature() || '');
        } catch {
            return;
        }
        if (netSig !== null && sig !== netSig && sig) nudgeRoute(15000, 2000); // 网卡全断时不找（没网），恢复时再找
        netSig = sig;
    }, 5000) : null;

    // 中继经 UDP 严重丢包（国内不少网络对出境 UDP 限速）：自动改用 TCP 中继，双方一起换，只换一次。
    // 先让对方换好配置（对方回复后才重启线路，保证上行画面的那一端也换了）；线路重启期间旧线路继续使用；
    // 换完 15 秒还没连好、或之后线路断了，双方都恢复原配置再恢复线路，不会因为 TCP 中继不可用而断开。
    let lossTimer = null;
    let tcpSwitched = relayTcp;
    let tcpActive = false;
    let tcpPending = null;
    function revertTcp() {
        if (!tcpActive) return;
        tcpActive = false;
        try {
            pc.setConfiguration({ ...pc.getConfiguration(), iceServers: servers });
        } catch {
            /* 保持现状 */
        }
        send(control, { type: 'relay-tcp', on: false });
    }
    function onRelayTcpReply(message) {
        if (!tcpPending) return;
        clearTimeout(tcpPending.timer);
        const { tcpServers } = tcpPending;
        tcpPending = null;
        if (!message.ok || message.on === false || ended) return;
        try {
            pc.setConfiguration({ ...pc.getConfiguration(), iceServers: tcpServers });
        } catch {
            return send(control, { type: 'relay-tcp', on: false });
        }
        tcpActive = true;
        onControl?.({ type: 'relay-tcp', auto: true });
        restartIce(true).then((ok) => ok && setTimeout(() => (restarting = false), 10000));
        setTimeout(() => !ended && pc.connectionState !== 'connected' && revertTcp(), 15000);
    }
    function watchRelayLoss() {
        let last = null;
        let bad = 0;
        lossTimer = setInterval(async () => {
            if (ended || tcpSwitched) return clearInterval(lossTimer);
            const info = await readRoute(pc).catch(() => null);
            if (!info || info.route !== 'relay' || pc.connectionState !== 'connected') return (last = null), (bad = 0);
            const ratio = lossRatio(last, info);
            last = info;
            bad = ratio !== null && ratio > RELAY_LOSS_LIMIT ? bad + 1 : 0;
            if (bad < 2) return;
            tcpSwitched = true;
            clearInterval(lossTimer);
            const tcpServers = relayOverTcp(servers);
            const alreadyTcp = info.local.type === 'relay' && /^(tcp|tls)$/i.test(info.local.relayProtocol) && info.remote.type !== 'relay';
            if (alreadyTcp || JSON.stringify(tcpServers) === JSON.stringify(servers)) return; // 已经是 TCP，或中继服务器没有 TCP 地址
            // 对方 5 秒内没回复（旧版本或通道拥塞）：放弃本次切换
            tcpPending = { tcpServers, timer: setTimeout(() => (tcpPending = null), 5000) };
            send(control, { type: 'relay-tcp', on: true });
        }, 5000);
    }

    let authTimer = setTimeout(() => !ready && end('对方没有响应验证请求', 'failed'), AUTH_TIMEOUT_MS + CONSENT_TIMEOUT_MS);
    // 进入动态码 / 等待确认阶段：重新计时（对方输入动态码与本机点允许各有自己的超时）
    const extendAuth = () => {
        clearTimeout(authTimer);
        authTimer = setTimeout(() => !ready && end('对方没有响应验证请求', 'failed'), AUTH_TIMEOUT_MS + CONSENT_TIMEOUT_MS);
    };

    // 对方结束时“bye”可能来不及发出：控制通道关闭即视为对方结束（不必等网络超时）
    control.onclose = () => setTimeout(() => ready && !ended && (pc.connectionState === 'connected' ? end('对方已结束远程') : end('网络连接中断（数据通道已断开），请检查网络', 'failed')), 1000); // 对方正常结束会先发 bye（已在上面处理）；没收到 bye 多半是网络断了：允许自动重连
    // 控制消息按到达顺序逐条处理：验证对方身份是异步的，期间到达的后续消息（动态码提示、等待确认）不能被当成“未验证”丢掉
    let controlChain = Promise.resolve();
    control.onmessage = (event) => {
        controlChain = controlChain.then(() => handleControl(event)).catch(() => {});
    };
    const handleControl = async (event) => {
        const message = parseMessage(event.data, CONTROL_TYPES);
        if (!message) return;
        if (message.type === 'auth-challenge') {
            status('verifying', '正在验证密码…');
            try {
                const fps = fingerprintPair(sdpFingerprint(pc.localDescription.sdp), sdpFingerprint(pc.remoteDescription.sdp), 'controller');
                // 先核验对方的设备身份，再交出密码证明：冒充被控端的中间人拿不到可离线爆破的证明
                // 按局域网 IP 直连（没有设备码）：用这个地址上次连接时记下的设备码核对（首次信任）
                const ipCode = !deviceCode && lanHost ? ipPinnedCode(lanHost) : '';
                const identityCheck = await checkDeviceProof(message.device || null, deviceCode || ipCode, fps, message.challenge?.serverNonce);
                if (!identityCheck.ok) return end(ipCode ? `这个地址上次连接的是另一台设备（设备码 ${ipCode}），这次身份不同，可能被冒充，连接已中止；如果对方确实换了电脑，请改用设备码连接` : identityCheck.error, 'failed');
                control.devicePub = identityCheck.pub || '';
                control.deviceCode = identityCheck.code || '';
                const client = await answerChallenge(password, message.challenge, fps);
                control.pendingVerify = client.verifyServerProof;
                send(control, { type: 'auth-answer', answer: client.answer });
            } catch (error) {
                end(error.message || '验证失败', 'failed');
            }
        } else if (message.type === 'auth-result') {
            if (!message.ok) {
                if (message.reason === 'no-password') return end('对方关闭了临时密码，请向对方要固定密码，或让对方打开“扫码连接”给你扫', 'failed');
                const wait = message.retryAfterMs ? `，请 ${Math.ceil(message.retryAfterMs / 60000)} 分钟后再试` : '';
                return end(message.locked ? `密码错误次数过多，对方已暂时锁定${wait}` : '密码错误', 'failed');
            }
            const genuine = await control.pendingVerify?.({ id: message.id, serverProof: message.serverProof });
            if (!genuine) return end('对方身份验证失败，连接已中止（可能存在中间人攻击）', 'failed');
            verified = true;
            if (control.devicePub && control.deviceCode) pinKey(control.deviceCode, control.devicePub); // 验证通过后记住对方的设备公钥
            if (!deviceCode && lanHost && control.deviceCode) pinIp(lanHost, control.deviceCode); // 按 IP 直连：记住这个地址对应的设备
            verifiedFingerprint = sdpFingerprint(pc.remoteDescription.sdp);
            status('verified');
        } else if (!verified) {
            // 对方还没证明身份：除了“结束”和报错，其他一律忽略（不显示画面、不收文件与剪贴板）
            if (message.type === 'bye') end('对方已结束远程');
            else if (message.type === 'error' && typeof message.message === 'string') end(message.message.slice(0, 200), 'failed');
        } else if (message.type === 'totp-required') {
            extendAuth();
            status('totp', '对方开启了二次验证，请输入对方手机身份验证器上的 6 位动态码');
        } else if (message.type === 'totp-result') {
            if (message.ok) status('verifying', '验证通过，正在建立连接…');
            else if (message.left > 0) status('totp', `动态码不正确（同一个码只能用一次，刚用过请等下一个），还可以再试 ${message.left} 次`);
            else end(message.locked ? '动态码错误次数过多，对方已暂时锁定，请稍后再试' : '动态码错误次数过多，连接已结束', 'failed');
        } else if (message.type === 'consent-wait') {
            extendAuth();
            status('consent', '等待对方确认…');
        } else if (message.type === 'consent-result' && !message.ok) {
            end(message.reason === 'timeout' ? '对方没有确认连接请求' : '对方拒绝了你的连接请求', 'failed');
        } else if (message.type === 'session-ready') {
            ready = true;
            clearTimeout(authTimer);
            status('connected');
            onControl?.(message);
            scheduleUpgrade();
            watchRelayLoss();
        } else if (message.type === 'bye') {
            if (message.final === false) end('网络连接中断，请检查网络后重新连接', 'failed'); // 对方因网络结束：允许自动重连
            else end('对方已结束远程');
        } else if (message.type === 'relay-tcp') {
            onRelayTcpReply(message);
        } else if (message.type === 'net-changed') {
            nudgeRoute(15000, 2000); // 对方电脑换了网络：线路只能由本端重启
        } else if (message.type === 'error' && !ready && typeof message.message === 'string') {
            // 连接建立前对方报错（如无法采集屏幕）：直接作为失败原因显示
            end(message.message.slice(0, 200), 'failed');
        } else {
            onControl?.(message);
        }
    };

    (async () => {
        status('connecting', '正在建立线路…');
        let offer = await pc.createOffer();
        try {
            await setLocalTuned(pc, offer);
        } catch (error) {
            // 部分手机浏览器不接受改过的编码偏好（如去掉 AV1 后残留的重传条目），报 ERROR_CONTENT：清掉偏好、用浏览器默认设置重来一次
            if (!videoTransceiver.setCodecPreferences) throw error;
            videoTransceiver.setCodecPreferences([]);
            offer = await pc.createOffer();
            await setLocalTuned(pc, offer);
        }
        signal.send({ type: 'offer', sdp: pc.localDescription.sdp, client: globalThis.matchMedia?.('(pointer: coarse)').matches ? 'mobile' : 'desktop' }); // 告诉对方本端是手机还是电脑：电脑解码能力强，对方可优先用硬件编码的 VP9 / AV1
    })().catch((error) => end(`无法创建连接（${String(error?.name || '错误')}：${String(error?.message || '').slice(0, 200)}）`, 'failed', fast ? 'create-fast' : 'create')); // 带上浏览器给出的原因；用了低延迟显示时上层会关掉它重试

    return {
        pc,
        tuneLatency,
        /** 发送输入：移动和滚轮走低延迟通道；按键与鼠标按键走可靠通道，并附带当前位置防止点错 */
        sendInput(batch) {
            if (!ready || ended) return;
            const events = sanitizeInput(batch);
            const fast = [];
            const reliable = [];
            for (const event of events) {
                if (event[0] === 'm') {
                    lastPointer = [event[1], event[2]];
                    relativeMode = false;
                    fast.push(event);
                } else if (event[0] === 'r') {
                    relativeMode = true; // 游戏模式：点击时不再附带绝对位置（否则光标会跳回原处）
                    fast.push(event);
                } else if (event[0] === 'w') fast.push(event);
                else {
                    if ((event[0] === 'd' || event[0] === 'u') && !relativeMode) reliable.push(['m', lastPointer[0], lastPointer[1]]);
                    reliable.push(event);
                }
            }
            // 鼠标移动走不重传通道（丢一个无所谓，下一个就纠正）；网络卡住积压时丢掉过时的移动，不排队回放
            const congested = mouse.bufferedAmount >= 64 * 1024;
            const outgoing = congested ? fast.filter((e) => e[0] !== 'm') : fast; // 拥堵时只丢过时的绝对移动（滚轮、游戏模式相对位移不能丢）
            if (outgoing.length && mouse.readyState === 'open') mouse.send(JSON.stringify(outgoing));
            if (reliable.length) send(control, { type: 'key', events: reliable });
            // 鼠标停下后把最终位置经可靠通道补发一次：停手那一下的移动恰好丢包时，对方光标不会停在半路
            if (fast.some((e) => e[0] === 'm')) {
                clearTimeout(settleTimer);
                settleTimer = setTimeout(() => !ended && !relativeMode && control.bufferedAmount < 16 * 1024 && send(control, { type: 'key', events: [['m', lastPointer[0], lastPointer[1]]] }), 120);
            }
        },
        sendControl(message) {
            send(control, message);
        },
        /** 二次验证：发送动态码 */
        sendTotp(code) {
            send(control, { type: 'totp', code: String(code || '').replace(/\s/g, '').slice(0, 6) });
        },
        /** 投屏：开始推送本机画面（track）或停止（null） */
        async setCast(track) {
            if (!ready || ended) {
                track?.stop();
                return false;
            }
            const old = castTrack;
            castTrack = track || null;
            await castTransceiver.sender.replaceTrack(castTrack);
            if (castTrack) {
                const params = castTransceiver.sender.getParameters();
                if (!params.encodings || !params.encodings.length) params.encodings = [{}];
                params.encodings[0].maxBitrate = 4_000_000;
                await castTransceiver.sender.setParameters(params).catch(() => {});
            }
            if (old && old !== castTrack) old.stop();
            send(control, { type: 'cast', on: Boolean(castTrack) });
            return true;
        },
        /** 语音通话：开始发送本机麦克风（track）或挂断（null） */
        async setVoice(track) {
            if (!ready || ended) {
                track?.stop();
                return false;
            }
            const old = voiceTrack;
            voiceTrack = track || null;
            await voiceTransceiver.sender.replaceTrack(voiceTrack);
            if (old && old !== voiceTrack) old.stop();
            send(control, { type: 'voice', on: Boolean(voiceTrack) });
            return true;
        },
        /** 端口映射：为一个本地 TCP 连接开一条数据通道，由对方连接目标地址 */
        openTunnel(meta) {
            if (!ready || ended) return null;
            tunnelSeq += 1;
            return pc.createDataChannel(`tcp:${tunnelSeq}`, { ordered: true, protocol: JSON.stringify({ host: meta.host, port: meta.port }) });
        },
        fileChannel: file,
        /** 手动重新寻找线路（测试与“网络有变化”时用） */
        restartIce: () => restartIce(),
        stats: () => readRoute(pc),
        /** 对方在浏览器线路里出现过的公网地址（打洞测试用来补充对方各端口段的预测起点） */
        async remoteSrflx() {
            const out = [];
            (await pc.getStats()).forEach((s) => s.type === 'remote-candidate' && s.candidateType === 'srflx' && s.address && s.port && out.push({ ip: s.address, port: s.port }));
            return out.slice(0, 48);
        },
        /** 连接诊断：双方候选地址类型与每条线路的尝试结果（地址只保留前两段） */
        async diag() {
            const report = await pc.getStats();
            const mask = (a) => String(a || '').replace(/^(\d+\.\d+)\.\d+\.\d+$/, '$1.x.x').replace(/^([0-9a-f]+:[0-9a-f]+):.*$/i, '$1:…');
            const cand = (c) => (c ? `${c.candidateType}/${c.protocol}${c.relayProtocol ? '(' + c.relayProtocol + ')' : ''} ${mask(c.address)}${c.port ? ':' + c.port : ''}` : '?');
            const lines = [];
            let selected = null;
            report.forEach((s) => s.type === 'transport' && s.selectedCandidatePairId && (selected = s.selectedCandidatePairId));
            const pairs = [];
            report.forEach((s) => s.type === 'candidate-pair' && pairs.push(s));
            const score = (s) => (s.id === selected ? 1e9 : 0) + (s.state === 'succeeded' ? 1e6 : 0) + (s.requestsReceived || 0) * 1000 + (s.responsesReceived || 0) * 100 + (s.requestsSent || 0);
            const isRelay = (s) => report.get(s.localCandidateId)?.candidateType === 'relay';
            const stateCount = {};
            for (const s of pairs) stateCount[s.state] = (stateCount[s.state] || 0) + 1;
            lines.push(`  共 ${pairs.length} 条：${Object.entries(stateCount).map(([k, v]) => k + ' ' + v).join('，')}；收到对方请求的 ${pairs.filter((s) => s.requestsReceived).length} 条`);
            for (const s of pairs.filter((p) => p.id === selected || !isRelay(p)).sort((a, b) => score(b) - score(a))) {
                lines.push(`${s.id === selected ? '★' : ' '} ${cand(report.get(s.localCandidateId))} ⇄ ${cand(report.get(s.remoteCandidateId))} ${s.state} 请求${s.requestsSent || 0}/回应${s.responsesReceived || 0}/收到${s.requestsReceived || 0}`);
            }
            const locals = [];
            const remotes = [];
            report.forEach((s) => {
                if (s.type === 'local-candidate') locals.push(cand(s));
                if (s.type === 'remote-candidate') remotes.push(cand(s));
            });
            return ['本机候选：' + [...new Set(locals)].join('；'), '对方候选：' + [...new Set(remotes)].join('；'), '线路尝试（★ 为正在用的）：', ...lines.slice(0, 60)].join('\n');
        },
        close: () => end('已结束远程')
    };
}

/**
 * 被控端会话（收到一个连接请求时创建）。
 * @param {object} options
 * @param {string} options.sid
 * @param {object[]} options.iceServers
 * @param {(message: object) => void} options.signalSend 发往该控制端的信令（自动附带 sid）
 * @param {() => Promise<object[]>} options.getVerifiers 当前启用的密码校验材料
 * @param {{check: Function, failure: Function, success: Function}} options.lockout
 * @param {(info: {kind: string}) => Promise<'full'|'view'|'deny'|'timeout'>} options.requestConsent 临时密码时弹窗
 * @param {(kind: string) => 'full'|'view'} [options.grantFor] 固定密码等不弹窗连接的权限（默认完全控制）
 * @param {(screenId?: string) => Promise<MediaStreamTrack>} options.capture
 * @param {() => Promise<object[]>} options.listScreens
 * @param {() => Promise<MediaStreamTrack>} [options.captureAudio] 采集系统声音（不支持的平台不传）
 * @param {(track: MediaStreamTrack|null) => void} [options.onCast] 对方开始 / 停止投屏
 * @param {(info: {on: boolean, track: MediaStreamTrack|null}) => void} [options.onVoice] 对方发起 / 挂断语音通话
 * @param {(channel: RTCDataChannel) => void} [options.onTunnel] 对方为端口映射开的数据通道（仅完全控制时转交）
 * @param {string} [options.lockKey] 错误密码计数的来源标识（控制端设备码或 IP），避免陌生人锁死所有人
 * @param {string} [options.platform] 本机系统，告诉控制端以便显示对应的组合键
 * @param {() => string} [options.tier] 本机会员档位（告诉控制端，用于计算本次远程的有效档位）
 * @param {(feature: string) => boolean} [options.allow] 本次远程是否可用某会员功能（按双方较高档位）
 * @param {(kind: string) => boolean} [options.needConsent] 非临时密码的连接是否也要弹窗确认（批准模式）
 * @param {() => object} [options.readyInfo] 就绪时附带给控制端的信息（如本次授予的权限）
 * @param {(route: string, previous: string|null) => void} [options.onRouteChange] 线路变化（如中继切回直连）
 * @param {(candidate: RTCIceCandidate, sendExtra: (c: object) => void) => void} [options.onLocalCandidate] 本机候选地址（可据此补充端口映射后的外网候选）
 * @param {(events: Array) => void} options.onInput 已校验的输入事件（仅完全控制模式）
 * @param {(message: object) => void} [options.onControl] 其他控制消息
 * @param {(data: ArrayBuffer) => void} [options.onFileData] 文件数据块（仅完全控制模式）
 * @param {(info: {mode: string, kind: string}) => void} [options.onStart]
 * @param {(reason: string) => void} [options.onEnd]
 * @param {(route: string) => object} [options.qualityFor] 根据线路给出画质参数
 * @param {() => string|null} [options.cursorScreen] 本机鼠标当前所在屏幕的编号（“跟随鼠标切换屏幕”用）
 */
export function createControlledSession(options) {
    const { deviceProof, needTotp, verifyTotp, sid, iceServers, signalSend, getVerifiers, lockout, requestConsent, grantFor, capture, captureAudio, onCast, onVoice, onTunnel, onCameraEnd, lockKey, platform, tier, allow, needConsent, readyInfo, onRouteChange, onLocalCandidate, listScreens, onInput, onControl, onFileData, onStart, onEnd, qualityFor, cursorScreen, focusScreen } = options;
    const pc = new RTCPeerConnection({ iceServers });
    const channels = {};
    let ended = false;
    let mode = null; // 'full' | 'view'
    let challenge = null;
    let verifiers = null;
    let track = null;
    let transceiver = null;
    let authTimer = null;
    let adaptTimer = null;
    let preset = 'balanced';
    let currentRoute = null; // 当前线路：lan / direct / relay
    let videoPaused = false; // 控制端窗口不可见时暂停画面
    let linkDown = false; // 线路断开中：暂停编码（控制端崩溃、断网时不再空转编码，省 CPU，也不和别的会话抢）
    let fpsCap = 0; // 控制端自选的帧率上限（0 = 自动）
    let bwCap = 0; // 控制端自选的带宽上限（kbps，0 = 不限；参考 ToDesk“带宽限制”）
    let resumedAt = Date.now(); // 控制端最近一次重新看画面的时间（窗口从隐藏恢复）
    let audioTransceiver = null;
    let sendOrder = []; // 本机发送画面的编码偏好（硬件编码优先），连接时按本机能力与对方类型算出
    let castTransceiver = null;
    let casting = false;
    let audioTrack = null;
    let voiceTransceiver = null;
    let voiceOn = false;
    let cameraTrack = null; // 远程摄像头：临时替换屏幕画面
    let totpWaiter = null; // 等待对方输入动态验证码
    // 跟随鼠标切换屏幕（参考向日葵）：鼠标从一块屏移到另一块屏时，画面自动切过去；
    // 只在“移入”时切换，控制端手动选的屏不会被拉回；多屏同看、超级屏、只看窗口、摄像头时不跟随
    let followTimer = null;
    let followLast = null;
    let followBusy = false;
    let followFocus = false; // 同时跟随对方的前台窗口（参考 RustDesk“跟随远程窗口焦点”）
    let followMouse = true; // 跟随对方鼠标所在的屏
    let focusLastHandle = null;
    function setFollow(on, focus = false, mouse = true) {
        followMouse = mouse !== false;
        clearInterval(followTimer);
        followTimer = null;
        followLast = null;
        followFocus = Boolean(focus) && typeof focusScreen === 'function';
        focusLastHandle = null;
        if (!on || !cursorScreen) return;
        followTimer = setInterval(async () => {
            if (ended || followBusy || cameraTrack) return;
            let cur = null;
            let target = null;
            try {
                cur = cursorScreen();
                // 前台窗口换了，且新窗口在另一块屏上：跟过去（只在窗口切换的那一刻触发，之后仍以鼠标为准）
                if (followFocus) {
                    const f = focusScreen();
                    if (f?.handle && f.handle !== focusLastHandle) {
                        if (focusLastHandle !== null && f.id) target = f.id;
                        focusLastHandle = f.handle;
                    }
                }
            } catch {
                return;
            }
            const prev = followLast;
            followLast = cur;
            const id = target || (followMouse && cur && prev && prev !== cur ? cur : null);
            if (!id || id === currentScreen) return;
            if (!String(currentScreen || '').startsWith('screen:') || !id.startsWith('screen:')) return;
            followBusy = true;
            try {
                // 显示器刚插拔时对应关系可能过时：目标屏不在列表里就不切（否则会退回第一块屏）
                if (!(await listScreens().catch(() => [])).some((x) => x.id === id)) return;
                if ((!target && followLast !== id) || id === currentScreen || !String(currentScreen || '').startsWith('screen:')) return; // 等待期间鼠标又动了或已手动切换
                await attachScreen(id);
                send(channels.control, { type: 'screens', screens: await screensFor(), screen: currentScreen });
            } catch {
                /* 切换失败保持原屏 */
            } finally {
                followBusy = false;
            }
        }, 600);
    }

    let audioPending = null;
    async function setAudio(on) {
        if (!audioTransceiver) return false;
        if (audioPending) await audioPending.catch(() => {});
        if (on && !audioTrack) {
            if (!captureAudio) throw new Error('对方电脑暂不支持传输声音');
            audioPending = captureAudio();
            let next;
            try {
                next = await audioPending;
            } finally {
                audioPending = null;
            }
            if (ended) {
                next.stop();
                return false;
            }
            audioTrack = next;
            await audioTransceiver.sender.replaceTrack(audioTrack);
        } else if (!on && audioTrack) {
            await audioTransceiver.sender.replaceTrack(null);
            audioTrack.stop();
            audioTrack = null;
        }
        return Boolean(audioTrack);
    }
    const adaptive = createAdaptiveLevel();
    const CORES = globalThis.navigator?.hardwareConcurrency || 0;
    const predictPorts = createPortPredictor();
    let codecSwitch = true; // 浏览器支持会话中切换编码（不支持时首次失败后关闭）
    // AV1 让 CPU 吃紧后不再使用：记在本机 30 天（每次新远程不必再卡几秒才换回）
    const AV1_BAN_KEY = 'uremote.av1Banned';
    let av1Banned = (() => {
        try {
            return Date.now() - Number(globalThis.localStorage?.getItem(AV1_BAN_KEY) || 0) < 30 * 86400000;
        } catch {
            return false;
        }
    })();
    let codecSafe = false; // 黑屏保护触发过：本次远程只用协商出的兼容编码
    let baseCodec = ''; // 协商出的默认发送编码（第一次换编码前记下：换过之后浏览器会把选中的编码排到列表第一位）
    let av1Strikes = 0;
    let sendCodec = '';
    const LOCK_KEY = lockKey || 'remote';
    // 一直没完成验证（例如线路始终建不起来）也要释放名额，防止被人占满
    const connectTimer = setTimeout(() => !mode && end('connect-timeout'), CONNECT_TIMEOUT_MS);

    function end(reason) {
        if (ended) return;
        ended = true;
        pendingEarly?.then((n) => n && (n.track || n).stop()); // 确认期间预先准备、还没用上的采集
        pendingEarly = null;
        clearTimeout(authTimer);
        clearTimeout(connectTimer);
        clearTimeout(failTimer);
        clearInterval(adaptTimer);
        clearInterval(followTimer);
        // 除网络中断外都是有意结束（本机断开、退出、空闲、拉黑……）：告诉对方“到此为止”，对方不得自动重连
        const final = reason !== 'network';
        try {
            send(channels.control, { type: 'bye', final });
        } catch {
            /* 通道已关闭 */
        }
        signalSend({ type: 'bye', final }); // 数据通道来不及发出时，信令这条也能送到
        track?.stop();
        audioTrack?.stop();
        cameraTrack?.stop();
        if (casting) onCast?.(null);
        if (voiceOn) onVoice?.({ on: false, track: null });
        if (final && channels.control?.readyState === 'open') setTimeout(() => pc.close(), 300); // 等 bye 发出去再关线路
        else pc.close();
        onEnd?.(reason);
    }

    pc.onicecandidate = (event) => {
        if (!event.candidate) return;
        signalSend({ type: 'ice', candidate: event.candidate.toJSON() });
        if (mode) for (const extra of predictPorts(event.candidate)) signalSend({ type: 'ice', candidate: extra }); // 同上：只在连上之后的线路重启时猜端口，不拖慢首次连接
        onLocalCandidate?.(event.candidate, (extra) => !ended && signalSend({ type: 'ice', candidate: extra }));
    };
    let failTimer = null;
    let tcpOnly = false;
    function restoreRelayConfig() {
        if (!tcpOnly) return;
        tcpOnly = false;
        try {
            pc.setConfiguration({ ...pc.getConfiguration(), iceServers });
        } catch {
            /* 保持现状 */
        }
    }
    pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'closed') return end('network');
        const down = pc.connectionState === 'disconnected' || pc.connectionState === 'failed';
        if (down !== linkDown && mode) {
            linkDown = down;
            applyQuality().catch(() => {}); // 断开时停编码，恢复后立即继续
        }
        if (pc.connectionState === 'failed') {
            // 已建立的远程：等控制端重启线路（网络切换常见），20 秒内没恢复才结束
            if (!mode) return end('network');
            restoreRelayConfig(); // 只用 TCP 中继后线路断了：恢复原来的中继配置，恢复时什么方式都试
            clearTimeout(failTimer);
            failTimer = setTimeout(() => pc.connectionState !== 'connected' && end('network'), 50000); // 与控制端的恢复时长（3 次 × 15 秒）对齐：别在对方还在找线路时先放弃
        } else if (pc.connectionState === 'connected') clearTimeout(failTimer);
    };
    pc.ondatachannel = (event) => {
        const channel = event.channel;
        if (channel.label.startsWith('tcp:')) {
            // 端口映射通道：认证通过且完全控制时才交给上层，否则直接关闭
            if (mode !== 'full' || !onTunnel) channel.close();
            else onTunnel(channel);
            return;
        }
        // 每种通道只认第一条：重复开 control 通道能反复触发验证、绕过错误次数限制
        if (channels[channel.label]) return channel.close();
        channels[channel.label] = channel;
        if (channel.label === 'control') {
            channel.onopen = startAuth;
            channel.onmessage = onControlMessage;
            channel.onclose = () => end(pc.connectionState === 'connected' ? 'closed' : 'network');
        } else if (channel.label === 'mouse') {
            channel.onmessage = (e) => {
                if (mode !== 'full' || typeof e.data !== 'string' || e.data.length > 16384) return;
                try {
                    const events = sanitizeInput(JSON.parse(e.data)).filter((ev) => ev[0] === 'm' || ev[0] === 'w' || ev[0] === 'r');
                    if (events.length) onInput(events);
                } catch {
                    /* 丢弃畸形数据 */
                }
            };
        } else if (channel.label === 'file') {
            channel.binaryType = 'arraybuffer';
            // 认证通过前丢弃一切文件数据；仅查看模式不接收文件
            channel.onmessage = (e) => mode === 'full' && e.data instanceof ArrayBuffer && onFileData?.(e.data);
        }
    };

    /** 发给控制端的屏幕列表：仅查看的人（含演示观众）看不到窗口标题（可能含文档名、网址），也没有超级屏入口 */
    async function screensFor() {
        const list = await listScreens().catch(() => []);
        return mode === 'full' ? list : list.filter((x) => x.kind !== 'window' && x.id !== 'super' && x.id !== 'super-exit');
    }
    let authStarted = false;
    async function startAuth() {
        if (authStarted) return; // 一个会话只发一次挑战：失败一次就结束
        authStarted = true;
        const lock = lockout.check(LOCK_KEY);
        if (!lock.allowed) {
            send(channels.control, { type: 'auth-result', ok: false, locked: true, retryAfterMs: lock.retryAfterMs });
            return setTimeout(() => end('locked'), 500);
        }
        verifiers = await getVerifiers();
        if (!verifiers.length) {
            send(channels.control, { type: 'auth-result', ok: false, reason: 'no-password' }); // 告诉对方原因，而不是只看到连接断开
            return setTimeout(() => end('no-password'), 500);
        }
        challenge = createChallenge(verifiers);
        // 设备身份证明：用设备私钥签本次连接的双方指纹与挑战随机数（控制端核验后才交出密码证明）
        let device = null;
        if (typeof deviceProof === 'function') {
            try {
                device = await deviceProof(fingerprintPair(sdpFingerprint(pc.localDescription.sdp), sdpFingerprint(pc.remoteDescription.sdp), 'controlled'), challenge.serverNonce);
            } catch {
                device = null;
            }
        }
        send(channels.control, { type: 'auth-challenge', challenge, ...(device ? { device } : {}) });
        authTimer = setTimeout(() => !mode && end('auth-timeout'), AUTH_TIMEOUT_MS);
    }

    async function onControlMessage(event) {
        const message = parseMessage(event.data, CONTROL_TYPES);
        if (!message) return;
        if (message.type === 'auth-answer' && challenge && !mode) {
            // 每个挑战只能用一次：验证前先取走，防止验证期间并发提交多个答案绕过错误计数
            const current = challenge;
            challenge = null;
            const fps = fingerprintPair(sdpFingerprint(pc.localDescription.sdp), sdpFingerprint(pc.remoteDescription.sdp), 'controlled');
            const result = await verifyAnswer(verifiers, current, message.answer, fps);
            if (!result.ok) {
                const failure = lockout.failure(LOCK_KEY);
                send(channels.control, { type: 'auth-result', ok: false, locked: failure.retryAfterMs > 0, retryAfterMs: failure.retryAfterMs });
                return setTimeout(() => end('bad-password'), 500);
            }
            const totpNeeded = Boolean(needTotp?.(result.kind, result.id));
            if (!totpNeeded) lockout.success(LOCK_KEY, result.id); // 需要动态码时，等动态码也通过才清零错误计数（否则可无限次猜动态码）
            send(channels.control, { type: 'auth-result', ok: true, id: result.id, serverProof: result.serverProof });
            clearTimeout(authTimer);
            clearTimeout(connectTimer); // 已证明知道密码：之后由动态码与确认窗口各自的超时约束
            // 二次验证：固定密码 / 我的设备免密连接时，还要输入本机设置的动态验证码（最多 3 次，错误计入锁定）
            if (totpNeeded) {
                send(channels.control, { type: 'totp-required' });
                const passed = await new Promise((resolve) => {
                    let left = 3;
                    const timer = setTimeout(() => ((totpWaiter = null), resolve(false)), 55000);
                    const handler = async (code) => {
                        const ok = await Promise.resolve(verifyTotp(code)).catch(() => false);
                        if (ok) {
                            clearTimeout(timer);
                            totpWaiter = null;
                            return resolve(true);
                        }
                        left -= 1;
                        const failure = lockout.failure(LOCK_KEY);
                        if (left <= 0 || failure.retryAfterMs > 0) {
                            clearTimeout(timer);
                            totpWaiter = null;
                            send(channels.control, { type: 'totp-result', ok: false, left: 0, locked: failure.retryAfterMs > 0, retryAfterMs: failure.retryAfterMs });
                            return resolve(false);
                        }
                        totpWaiter = handler; // 可以再试
                        send(channels.control, { type: 'totp-result', ok: false, left });
                    };
                    totpWaiter = handler;
                });
                if (!passed) return setTimeout(() => end('bad-totp'), 500);
                if (ended) return;
                lockout.success(LOCK_KEY, result.id);
                send(channels.control, { type: 'totp-result', ok: true });
            }
            let granted = grantFor ? grantFor(result.kind, result.id) : 'full';
            if (granted === 'deny') {
                // 凭据已失效（如共享刚被吊销）：拒绝，不能当成完全控制
                send(channels.control, { type: 'consent-result', ok: false, reason: 'denied' });
                return setTimeout(() => end('denied'), 500);
            }
            if (granted !== 'view') granted = 'full';
            let early = null; // 等本机确认的同时先把屏幕采集准备好（只是准备，确认之前不会发出任何画面）
            if (result.kind === 'temp' || needConsent?.(result.kind, result.id)) {
                send(channels.control, { type: 'consent-wait' });
                // 确认期间预先采集已停用（真实设备上出现过连接异常，收益只有 0.1~0.4 秒）：early 保持 null，确认后再采集
                granted = await Promise.resolve(requestConsent({ kind: result.kind, id: result.id })).catch(() => 'deny'); // 确认窗口出错按拒绝处理
                if (granted !== 'full' && granted !== 'view') {
                    early?.then((n) => n && (n.track || n).stop()); // 拒绝：准备好的采集立即关掉
                    send(channels.control, { type: 'consent-result', ok: false, reason: granted === 'timeout' ? 'timeout' : 'denied' });
                    return setTimeout(() => end('denied'), 500);
                }
            }
            if (ended) {
                early?.then((n) => n && (n.track || n).stop());
                return;
            }
            // 先挂上画面再开放控制：采集失败时直接结束，绝不出现“对方能操作、本机却没有被控提示”的状态
            try {
                await attachScreen(undefined, early);
            } catch {
                send(channels.control, { type: 'error', code: 'capture', message: '对方电脑无法采集屏幕画面，连接已结束' });
                return setTimeout(() => end('capture-failed'), 300);
            }
            if (ended) return;
            const screens = await screensFor();
            if (ended) return;
            mode = granted;
            startAdaptation();
            onStart?.({ mode, kind: result.kind }); // 先显示被控提示条，再告诉对方可以操作
            send(channels.control, { type: 'session-ready', mode, screens, screen: currentScreen, platform: platform || '', tier: tier ? tier() : 'free', ...(readyInfo ? readyInfo() : {}) });
            return;
        }
        if (message.type === 'totp' && totpWaiter && typeof message.code === 'string') {
            const waiter = totpWaiter;
            totpWaiter = null; // 一次只处理一个，防止并发猜测
            waiter(message.code.slice(0, 12)).then(() => {}, () => {});
            return;
        }
        if (!mode) return; // 认证通过前忽略一切其他消息
        if (message.type === 'key') {
            if (mode !== 'full' || !Array.isArray(message.events)) return;
            const events = sanitizeInput(message.events);
            if (events.length) onInput(events);
        } else if (message.type === 'select-screen' && typeof message.screen === 'string') {
            const need = message.screen === 'all' ? 'multiScreenView' : message.screen === 'super' ? 'superScreen' : message.screen.startsWith('window:') ? 'windowShare' : '';
            // 超级屏会改动本机的显示器布局、只看某个窗口会暴露窗口内容：仅查看的人（含演示观众）不能切
            if (mode !== 'full' && (message.screen === 'super' || message.screen === 'super-exit' || message.screen.startsWith('window:'))) {
                send(channels.control, { type: 'error', code: 'view-only', message: '仅查看模式不能切换到这个画面' });
                return;
            }
            if (need && allow && !allow(need)) {
                send(channels.control, { type: 'error', code: 'tier', feature: need, message: { superScreen: '超级屏需要 VIP', multiScreenView: '多屏同时看需要 VIP' }[need] || '只看某个窗口需要 VIP' });
                return;
            }
            followLast = null; // 手动选的屏：不因鼠标仍在别的屏而被拉回
            try {
                await attachScreen(message.screen);
            } catch {
                send(channels.control, { type: 'error', code: 'capture', message: '切换屏幕失败，请稍后再试' });
            }
            send(channels.control, { type: 'screens', screens: await screensFor(), screen: currentScreen });
        } else if (message.type === 'cast' && typeof message.on === 'boolean') {
            if (message.on && mode !== 'full') return; // 仅查看授权下不允许对方往本机推送画面
            if (message.on && allow && !allow('castScreen')) return;
            casting = message.on && Boolean(castTransceiver);
            onCast?.(casting ? castTransceiver.receiver.track : null);
        } else if (message.type === 'audio' && typeof message.on === 'boolean') {
            if (message.on && allow && !allow('remoteAudio')) {
                send(channels.control, { type: 'audio', on: false, message: '远程声音需要 VIP' });
                return;
            }
            try {
                send(channels.control, { type: 'audio', on: await setAudio(message.on) });
            } catch (error) {
                send(channels.control, { type: 'audio', on: false, message: error.message || '无法采集声音' });
            }
        } else if (message.type === 'voice' && typeof message.on === 'boolean') {
            if (message.on && mode !== 'full') return send(channels.control, { type: 'voice', on: false, message: '仅完全控制时可以语音通话' }); // 仅查看的观众不能向本机推送声音
            if (message.on && !voiceTransceiver) return send(channels.control, { type: 'voice', on: false, message: '对方的版本不支持语音通话，请对方更新' });
            if (message.on && allow && !allow('voiceCall')) return send(channels.control, { type: 'voice', on: false, message: '语音通话需要 VIP' });
            voiceOn = message.on;
            onVoice?.({ on: voiceOn, track: voiceOn ? voiceTransceiver.receiver.track : null });
        } else if (message.type === 'refresh') {
            // 刷新画面：暂停再恢复编码，促使编码器立即发送完整的关键帧（花屏、残影时使用）
            if (videoPaused || !transceiver) return;
            await applyQuality({ forceInactive: true });
            await applyQuality();
        } else if (message.type === 'video-stall') {
            // 控制端收到帧却解码不出：先退回兼容编码；已经是兼容编码时只重发关键帧
            if (videoPaused || !transceiver) return;
            if (!codecSafe && baseCodec && sendCodec && sendCodec !== baseCodec) return fallbackCodec('decode-stall');
            await applyQuality({ forceInactive: true });
            await applyQuality();
        } else if (message.type === 'screens-request') {
            send(channels.control, { type: 'screens', screens: await screensFor(), screen: currentScreen });
        } else if (message.type === 'follow' && typeof message.on === 'boolean') {
            setFollow(message.on, message.focus === true, message.mouse !== false);
            send(channels.control, { type: 'follow', on: Boolean(followTimer), focus: followFocus, mouse: followMouse });
        } else if (message.type === 'bwcap' && BW_CAPS.includes(message.kbps)) {
            bwCap = message.kbps;
            await applyQuality();
            send(channels.control, { type: 'bwcap', kbps: bwCap });
        } else if (message.type === 'fps' && [0, 5, 15, 30, 60].includes(message.fps)) {
            fpsCap = message.fps;
            await applyQuality();
            send(channels.control, { type: 'fps', fps: fpsCap });
        } else if (message.type === 'video-pause' && typeof message.paused === 'boolean') {
            if (videoPaused && !message.paused) resumedAt = Date.now();
            videoPaused = message.paused;
            await applyQuality();
        } else if (message.type === 'quality' && PRESETS.includes(message.preset)) {
            preset = message.preset === 'ultra' && allow && !allow('ultraQuality') ? 'quality' : message.preset; // 原画需要会员
            await applyQuality();
            send(channels.control, { type: 'quality', preset });
        } else if (message.type === 'relay-tcp') {
            // 控制端发现中继 UDP 严重丢包：本端下次寻找线路时也只用 TCP 中继（on: false 为还原）；设置好再回复，对方收到才重启线路
            try {
                pc.setConfiguration({ ...pc.getConfiguration(), iceServers: message.on === false ? iceServers : relayOverTcp(iceServers) });
                tcpOnly = message.on !== false;
                send(channels.control, { type: 'relay-tcp', ok: true, on: tcpOnly });
            } catch {
                send(channels.control, { type: 'relay-tcp', ok: false });
            }
        } else if (message.type === 'bye') {
            end('peer');
        } else {
            onControl?.(message);
        }
    }

    let currentScreen = null;
    // 切换屏幕串行执行（手动选择与跟随鼠标可能同时发生，交错会让画面与点击坐标对不上）
    let screenChain = Promise.resolve();
    function attachScreen(screenId, early = null) {
        const run = screenChain.then(() => attachScreenNow(screenId, early));
        screenChain = run.catch(() => {});
        return run;
    }
    let pendingEarly = null; // 确认期间预先准备的采集（会话中途结束时由 end 关掉）
    async function attachScreenNow(screenId, early = null) {
        if (early && early === pendingEarly) pendingEarly = null; // 交给本次挂载处理
        if (cameraTrack) {
            await setCamera(null); // 切换屏幕时先关闭摄像头画面
            onCameraEnd?.();
        }
        // 确认期间已准备好的采集（还活着就直接用，省掉一次采集启动时间），否则现采
        const ready = early ? await early : null;
        const next = ready && (ready.track || ready).readyState === 'live' ? ready : await capture(screenId);
        if (ready && next !== ready) (ready.track || ready).stop();
        if (ended) {
            (next.track || next).stop();
            throw new Error('会话已结束');
        }
        currentScreen = next.screenId || screenId || null;
        const old = track;
        track = next.track || next;
        if ('contentHint' in track) track.contentHint = 'detail'; // 优先文字清晰
        // 采集源没了（共享的窗口被关掉、显示器被拔掉）：自动切回主屏并告诉对方，而不是画面静默冻结
        const mine = track;
        mine.addEventListener?.('ended', async () => {
            if (ended || track !== mine) return;
            try {
                await attachScreen();
                send(channels.control, { type: 'error', code: 'capture-ended', message: '原来的窗口或显示器已不可用，已切回主屏幕' });
            } catch {
                send(channels.control, { type: 'error', code: 'capture', message: '画面采集中断，正在自动恢复…' });
                for (let i = 0; i < 20 && !ended && track === mine; i++) {
                    await new Promise((r) => setTimeout(r, 3000));
                    if (ended || track !== mine) break;
                    try {
                        await attachScreen();
                        send(channels.control, { type: 'error', code: 'capture-ended', message: '画面已恢复' });
                        break;
                    } catch {
                        /* 还不能采集（锁屏、安全桌面中）：稍后再试 */
                    }
                }
            }
            send(channels.control, { type: 'screens', screens: await screensFor(), screen: currentScreen });
        });
        await transceiver.sender.replaceTrack(track);
        old?.stop();
        await applyQuality();
    }

    /** 远程摄像头：传入摄像头画面替换屏幕；传 null 恢复屏幕画面 */
    async function setCamera(next) {
        if (ended) {
            next?.stop();
            return;
        }
        if (next) {
            const old = cameraTrack;
            cameraTrack = next;
            await transceiver.sender.replaceTrack(next);
            old?.stop();
        } else if (cameraTrack) {
            cameraTrack.stop();
            cameraTrack = null;
            await transceiver.sender.replaceTrack(track);
        }
        await applyQuality();
    }

    // ---------- 黑屏保护 ----------
    // 换编码后检查：采集源在出帧、编码器却一帧不出（部分显卡的硬件编码会卡死） → 退回协商出的兼容编码；
    // 控制端发来 video-stall（收到帧但解码不出）同样退回。只退一次，之后本次远程不再换编码。
    let encoderWatch = null;
    let watchGen = 0;
    async function sendCounts() {
        const report = await pc.getStats().catch(() => null); // 按轨道筛选时部分版本不带 media-source，取完整统计
        if (!report) return null;
        let encoded = null;
        let source = null;
        for (const stat of report.values()) {
            if (stat.type === 'outbound-rtp' && stat.kind === 'video') encoded = stat.framesEncoded || 0;
            else if (stat.type === 'media-source' && stat.kind === 'video') source = stat.frames || 0;
        }
        return encoded === null || source === null ? null : { encoded, source };
    }
    function watchEncoder() {
        clearTimeout(encoderWatch);
        const gen = ++watchGen; // 期间又换了编码：旧的采样作废
        encoderWatch = setTimeout(async () => {
            const first = await sendCounts();
            if (!first || ended || gen !== watchGen) return;
            encoderWatch = setTimeout(async () => {
                const second = await sendCounts();
                if (!second || ended || codecSafe || videoPaused || gen !== watchGen) return;
                if (second.source - first.source >= 3 && second.encoded === first.encoded) fallbackCodec('encoder-stall');
            }, 2500);
        }, 1500);
    }
    async function fallbackCodec(reason) {
        if (codecSafe || ended || !transceiver || !baseCodec || sendCodec === baseCodec) return; // 没换过编码：无可回退
        codecSafe = true;
        clearTimeout(encoderWatch);
        watchGen += 1;
        const from = sendCodec;
        await applyQuality(); // 换回兼容编码（换编码会让编码器重新出关键帧）
        if (sendCodec !== baseCodec) return; // 没换回去（浏览器拒绝）：不发误导性的提示
        send(channels.control, { type: 'error', code: 'codec-fallback', message: `画面编码异常（${from.replace(/^video\//i, '') || '未知'}，${reason === 'decode-stall' ? '对方解码失败' : '编码器无输出'}），已自动切换为兼容编码` });
    }

    // 画质设置串行执行：两次 getParameters → setParameters 交叉时，后一次会因参数过期被拒（InvalidModificationError），
    // 曾被误当成“不支持换编码”而永久关掉编码切换（黑屏保护的回退也因此失效）
    let qualityChain = Promise.resolve();
    function applyQuality(options) {
        const run = qualityChain.then(() => applyQualityNow(options));
        qualityChain = run.catch(() => {});
        return run;
    }
    // 画质 = 线路与授权决定的上限（qualityFor） ∩ CPU 自适应档位
    async function applyQualityNow({ forceInactive = false } = {}) {
        const info = await readRoute(pc).catch(() => null);
        const quality = applyPreset(qualityFor ? qualityFor(info?.route || 'direct') : QUALITY.direct, preset);
        const params = transceiver.sender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        const current = cameraTrack || track;
        // 编码器内容模式：“流畅”偏好按视频处理（看视频、玩游戏更顺），其余按屏幕文字处理（更清晰、静止时几乎不占流量）
        // 走中继（efficient）时即使选“流畅”也按屏幕文字编码：静止画面几乎不占中继流量
        // 局域网 / 直连按“动态画面”编码：实测 detail（屏幕文字模式）下每个包要在发送队列排 270~500ms，motion 降到 0~90ms，跟手得多；
        // 中继（省流量）与“画质 / 原画”档（明确要清晰度）仍按 detail
        const hint = !quality.efficient && preset !== 'quality' && preset !== 'ultra' ? 'motion' : 'detail';
        if (track && !cameraTrack && 'contentHint' in track && track.contentHint !== hint) track.contentHint = hint;
        const settings = current?.getSettings ? current.getSettings() : {};
        const sourceHeight = settings.height || track?.uremoteHeight || 0;
        const heightScale = quality.maxHeight && sourceHeight > quality.maxHeight ? sourceHeight / quality.maxHeight : 1;
        const keepResolution = quality.degradation === 'maintain-resolution'; // 默认（均衡 / 画质 / 原画）都保分辨率；“流畅”档才允许降分辨率换帧率
        const adapted = adaptive.params({ maxFps: fpsCap ? Math.min(fpsCap, quality.maxFramerate) : quality.maxFramerate, minScale: heightScale, keepResolution });
        // 需要省流量的线路（中继）切到 AV1，无需重新协商；摄像头画面不是屏幕内容，保持原编码
        // 按本机能力换成更清晰的编码（如硬件 VP9）；黑屏保护触发后（codecSafe）本次远程只用协商出的兼容编码
        const pinned = params.encodings[0].codec;
        if (!baseCodec && !pinned) baseCodec = pickSendCodec(params.codecs)?.mimeType || '';
        const codec = codecSwitch ? pickSendCodec(params.codecs, { efficient: quality.efficient && !cameraTrack && !codecSafe, banned: av1Banned, cores: CORES, prefer: codecSafe ? [baseCodec] : sendOrder }) : null;
        const switching = codec && (pinned ? codec.mimeType !== pinned.mimeType : codec !== pickSendCodec(params.codecs));
        if (switching) params.encodings[0].codec = codec;
        sendCodec = (codec || params.encodings[0].codec)?.mimeType || '';
        const av1 = /\/av1$/i.test(sendCodec);
        // 高分辨率（2K / 4K）按像素数适当放宽码率上限，否则同样码率摊到 4 倍像素上文字会糊；中继不放宽（省流量）
        const pixels = ((settings.width || 0) / adapted.scale) * ((settings.height || 0) / adapted.scale);
        const pixelFactor = !quality.efficient && pixels > 2073600 ? Math.min(2.4, Math.pow(pixels / 2073600, 0.7)) : 1;
        const bitrate = Math.round((av1 ? quality.maxBitrate * AV1_BITRATE_FACTOR : quality.maxBitrate) * pixelFactor);
        params.encodings[0].maxBitrate = bwCap ? Math.min(bitrate, bwCap * 1000) : bitrate;
        params.encodings[0].maxFramerate = adapted.fps;
        params.encodings[0].scaleResolutionDownBy = adapted.scale;
        params.encodings[0].active = !videoPaused && !forceInactive && !linkDown; // 控制端看不见画面、或线路断开时停止编码发送（省流量、省 CPU）
        params.degradationPreference = quality.degradation;
        // 采集帧率跟着编码上限走：编码只发 15/24 帧时，桌面采集不必再按 60 帧抓（省被控电脑的 CPU / GPU）。
        // 部分采集源（画布合成的超级屏等）不支持改约束，浏览器会拒绝，保持原样即可
        const captureFps = Math.max(5, adapted.fps || 0);
        const live = cameraTrack || track;
        if (live && live.readyState === 'live' && live.uremoteFps !== captureFps && typeof live.applyConstraints === 'function') {
            live.uremoteFps = captureFps;
            // live.applyConstraints({ frameRate: { max: captureFps } })：部分显卡改约束后采集停止出帧（黑屏），暂停使用
        }
        // 远程声音：中继时上限 64kbps（双声道音乐也够听，省约一半中继流量），直连 / 局域网不限
        if (audioTransceiver?.sender) {
            const audio = audioTransceiver.sender.getParameters();
            if (audio.encodings?.length) {
                const want = quality.efficient ? 64000 : undefined;
                if (audio.encodings[0].maxBitrate !== want) {
                    if (want) audio.encodings[0].maxBitrate = want;
                    else delete audio.encodings[0].maxBitrate;
                    audioTransceiver.sender.setParameters(audio).catch(() => {});
                }
            }
        }
        try {
            await transceiver.sender.setParameters(params);
            if (switching && !codecSafe) watchEncoder();
        } catch (error) {
            // 只有“不支持按编码设置”类错误才关闭切换；状态类偶发错误下次套用画质时会再试
            if (switching && ['InvalidModificationError', 'OperationError', 'TypeError', 'NotSupportedError'].includes(error?.name)) {
                // 浏览器不支持会话中换编码：以后不再尝试，其余参数照常生效
                codecSwitch = false;
                sendCodec = '';
                return applyQualityNow({ forceInactive }); // 已在串行队列里：直接重试，不能再排队（会等自己）
            }
        }
        return info?.route;
    }

    /** 每 3 秒检查编码是否受 CPU 限制，自动升降档；线路变化（如直连恢复）也会重新套用上限 */
    function startAdaptation() {
        clearInterval(adaptTimer);
        let lastRoute = null;
        // 线路一变（直连掉到中继、或中继升级成直连）立即重新套用画质，不等下一个 3 秒：掉到中继的那几秒不再按直连码率灌数据
        const ice = pc.sctp?.transport?.iceTransport;
        if (ice && !ice.uremoteWatched) {
            ice.uremoteWatched = true;
            let soon = null;
            ice.addEventListener?.('selectedcandidatepairchange', () => {
                clearTimeout(soon);
                soon = setTimeout(() => !ended && tick(true), 300);
            });
        }
        // routeOnly：线路变化事件触发时只处理线路，不计入 CPU 自适应（那个按 3 秒节奏统计）
        const tick = async (routeOnly = false) => {
            if (ended || !transceiver) return;
            let reason = 'none';
            let route = null;
            try {
                const report = await pc.getStats();
                let out = null;
                let source = null;
                for (const stat of report.values()) {
                    if (stat.type === 'outbound-rtp' && stat.kind === 'video') (reason = stat.qualityLimitationReason || 'none'), (out = stat);
                    if (stat.type === 'media-source' && stat.kind === 'video') source = stat;
                }
                if (out && !routeOnly && mode) {
                    const prev = perfPrev;
                    perfPrev = { at: Date.now(), frames: out.framesEncoded || 0, encodeTime: out.totalEncodeTime || 0, packets: out.packetsSent || 0, sendDelay: out.totalPacketSendDelay || 0 };
                    if (prev) {
                        const frames = perfPrev.frames - prev.frames;
                        const packets = perfPrev.packets - prev.packets;
                        send(channels.control, {
                            type: 'perf',
                            encodeFps: Math.round((frames / Math.max(1, perfPrev.at - prev.at)) * 1000),
                            captureFps: Math.round(source?.framesPerSecond || 0),
                            encodeMs: frames > 0 ? Math.round(((perfPrev.encodeTime - prev.encodeTime) / frames) * 1000) : 0,
                            queueMs: packets > 0 ? Math.round(((perfPrev.sendDelay - prev.sendDelay) / packets) * 1000) : 0,
                            targetKbps: Math.round((out.targetBitrate || 0) / 1000),
                            encoder: String(out.encoderImplementation || '').slice(0, 60),
                            limit: String(reason).slice(0, 12)
                        });
                    }
                }
                route = (await readRoute(pc, report))?.route || null; // 复用同一份报告（以前每 3 秒取两次完整统计）
            } catch {
                return;
            }
            if (route && route !== lastRoute) onRouteChange?.(route, lastRoute);
            currentRoute = route || currentRoute;
            if (routeOnly) {
                if (route !== lastRoute) await applyQuality();
                lastRoute = route;
                return;
            }
            // AV1 让 CPU 吃紧：先退回原编码（通常有硬件加速），而不是降低分辨率
            av1Strikes = reason === 'cpu' && /\/av1$/i.test(sendCodec) ? av1Strikes + 1 : 0;
            if (av1Strikes >= 2) {
                av1Banned = true;
                try {
                    globalThis.localStorage?.setItem(AV1_BAN_KEY, String(Date.now()));
                } catch {
                    /* 存不了：只本次有效 */
                }
                av1Strikes = 0;
                adaptive.update('none'); // 清掉 AV1 期间累计的 CPU 计数，换回原编码后不必再降分辨率
                await applyQuality();
            } else if (adaptive.update(reason) || route !== lastRoute) await applyQuality();
            lastRoute = route;
        };
        let perfPrev = null;
        adaptTimer = setInterval(() => tick(), 3000);
    }

    return {
        pc,
        channels,
        get mode() {
            return mode;
        },
        get route() {
            return currentRoute;
        },
        /** 控制端窗口不可见（画面已暂停编码，几乎不占流量） */
        get videoPaused() {
            return videoPaused;
        },
        get preset() {
            return preset;
        },
        get resumedAt() {
            return resumedAt;
        },
        /** 控制端恢复线路（ICE 重启）发来的新 offer */
        async handleRestart(sdp) {
            if (ended || !mode) return;
            if (sdpFingerprint(sdp) !== sdpFingerprint(pc.remoteDescription?.sdp || '')) return; // 指纹变了：不是原来的控制端，忽略
            if (pc.signalingState !== 'stable') return;
            await pc.setRemoteDescription({ type: 'offer', sdp });
            const answer = await pc.createAnswer();
            await setLocalTuned(pc, answer);
            signalSend({ type: 'answer', sdp: pc.localDescription.sdp });
        },
        async handleOffer(sdp, hints = {}) {
            await pc.setRemoteDescription({ type: 'offer', sdp });
            const videos = pc.getTransceivers().filter((t) => t.receiver.track.kind === 'video');
            transceiver = videos[0];
            castTransceiver = videos[1] || null; // 对方的投屏通道（旧版本没有）
            if (castTransceiver) castTransceiver.direction = 'recvonly';
            if (!transceiver) throw new Error('对方的连接请求缺少画面通道');
            transceiver.direction = 'sendonly';
            const audios = pc.getTransceivers().filter((t) => t.receiver.track.kind === 'audio');
            audioTransceiver = audios[0] || null; // 系统声音
            if (audioTransceiver) audioTransceiver.direction = 'sendonly';
            voiceTransceiver = audios[1] || null; // 语音通话（旧版本控制端没有）
            if (voiceTransceiver) voiceTransceiver.direction = 'sendrecv';
            // 按本机能力排列编码：有硬件编码优先，否则软件 VP9 / VP8
            const available = (globalThis.RTCRtpSender?.getCapabilities('video')?.codecs || []).map((codec) => codec.mimeType);
            sendOrder = await preferredCodecOrder(available, undefined, { strongDecoder: hints.client === 'desktop' });
            applyCodecOrder(transceiver, sendOrder);
            const answer = await pc.createAnswer();
            await setLocalTuned(pc, answer);
            signalSend({ type: 'answer', sdp: pc.localDescription.sdp });
        },
        addIce(candidate) {
            if (candidate) pc.addIceCandidate(candidate).catch(() => {});
        },
        sendControl(message) {
            if (mode) send(channels.control, message);
        },
        fileChannel: () => channels.file || null,
        /** 语音通话：本机麦克风（接听后传 track，静音或挂断传 null） */
        setCamera,
        get camera() {
            return Boolean(cameraTrack);
        },
        async setMic(micTrack) {
            if (!voiceTransceiver || ended) return false;
            await voiceTransceiver.sender.replaceTrack(micTrack || null);
            return true;
        },
        applyQuality,
        /** 被控端主动改画质偏好（如中继额度快用完时切省流），并告诉控制端 */
        async setPreset(next) {
            if (!PRESETS.includes(next) || ended) return;
            preset = next;
            await applyQuality();
            send(channels.control, { type: 'quality', preset });
        },
        end
    };
}
