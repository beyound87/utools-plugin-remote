// 编码自适应：连接时按本机能力选择编码；会话中按 CPU 负载自动升降档。
// 目标是任何设备都流畅：有硬件编码用 H.264 / AV1，没有就用软件 VP9（屏幕内容压缩率高），最后兜底 VP8。

const CANDIDATES = [
    { mime: 'video/H264', contentType: 'video/H264' },
    { mime: 'video/AV1', contentType: 'video/AV1' },
    { mime: 'video/VP9', contentType: 'video/VP9' },
    { mime: 'video/VP8', contentType: 'video/VP8' }
];

/** 查询某编码在本机是否有硬件加速（不支持该查询的浏览器返回 null） */
async function hardwareInfo(contentType) {
    const mc = globalThis.navigator && navigator.mediaCapabilities;
    if (!mc || typeof mc.encodingInfo !== 'function') return null;
    try {
        const info = await mc.encodingInfo({
            type: 'webrtc',
            video: { contentType, width: 1920, height: 1080, bitrate: 8_000_000, framerate: 30 }
        });
        return info && info.supported ? Boolean(info.powerEfficient) : false;
    } catch {
        return null;
    }
}

/**
 * 计算编码优先顺序（MIME 列表）。
 * @param {string[]} available 本端支持的编码 MIME
 * @param {(contentType: string) => Promise<boolean|null>} [probe] 测试注入
 */
export async function preferredCodecOrder(available, probe = hardwareInfo, { strongDecoder = false } = {}) {
    const has = (mime) => available.includes(mime);
    const hardware = [];
    for (const candidate of CANDIDATES) {
        if (!has(candidate.mime)) continue;
        if ((await probe(candidate.contentType)) === true) hardware.push(candidate.mime);
    }
    // 兼容性优先：H.264 几乎所有手机与浏览器都能硬件解码（iPhone、安卓、国产浏览器），始终排第一；
    // 其后是本机有硬件编码的其他格式，再是 VP8（老设备兼容），VP9 / AV1 最后（部分手机解码吃力或不支持）
    // 例外：本机 H.264 只能软件编码、而 VP9 / AV1 有硬件编码，且对方是电脑（解码能力强）时，硬件编码的排最前：
    // 同样码率更清晰、本机 CPU 占用低得多
    if (strongDecoder && !hardware.includes('video/H264')) {
        const fast = ['video/VP9'].filter((m) => hardware.includes(m)); // 只换 VP9：电脑基本都能硬解；AV1 在旧电脑上软解吃力，不主动用
        if (fast.length) return [...new Set([...fast, 'video/H264', ...hardware, 'video/VP8', 'video/VP9', 'video/AV1'])].filter(has);
    }
    const order = ['video/H264', ...hardware, 'video/VP8', 'video/VP9', 'video/AV1'];
    return [...new Set(order)].filter(has);
}

/** 按优先顺序重排收发器的编码列表（保留 rtx/red/ulpfec 等辅助项） */
export function applyCodecOrder(transceiver, order) {
    if (!transceiver || typeof transceiver.setCodecPreferences !== 'function' || !globalThis.RTCRtpReceiver) return false;
    const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs || []; // 新版 Chromium 只接受接收能力里的编码（用发送能力会被拒绝）
    if (!codecs.length) return false;
    const rank = (codec) => {
        const index = order.indexOf(codec.mimeType);
        return index >= 0 ? index : order.length;
    };
    const sorted = [...codecs].sort((a, b) => rank(a) - rank(b));
    try {
        transceiver.setCodecPreferences(sorted);
        return true;
    } catch {
        return false;
    }
}

/** 自适应档位：分辨率缩放倍数与帧率上限，从高到低 */
/** 保分辨率时每档的帧率（与 LADDER 档位一一对应） */
export const KEEP_RES_FPS = [60, 30, 24, 20, 15, 12];
export const LADDER = [
    { scale: 1, fps: 60 },
    { scale: 1, fps: 30 },
    { scale: 1.5, fps: 30 },
    { scale: 2, fps: 30 },
    { scale: 2, fps: 20 },
    { scale: 3, fps: 15 }
];

/**
 * CPU 自适应控制器：连续两次检测到 CPU 受限就降一档；稳定一段时间（起始 20 秒）后尝试升一档。
 * 升档后很快又因 CPU 降档（电脑本来就吃力）时，下次升档的等待翻倍，避免每半分钟来回切换导致画面周期性变糊。
 * @param {{maxFps: number, minScale: number}} limits 由线路与授权决定的上限
 */
export function createAdaptiveLevel({ now = () => Date.now() } = {}) {
    let level = 0;
    let cpuStrikes = 0;
    let stableSince = now();
    let upHold = 20000; // 升档前需要稳定的时间
    let lastUpAt = -Infinity;
    return {
        get level() {
            return level;
        },
        /** @param {string} reason outbound-rtp 的 qualityLimitationReason */
        update(reason) {
            const time = now();
            if (reason === 'cpu') {
                cpuStrikes += 1;
                stableSince = time;
                if (cpuStrikes >= 2 && level < LADDER.length - 1) {
                    if (time - lastUpAt < 60000) upHold = Math.min(300000, upHold * 2); // 刚升上去又扛不住：下次多等一会儿
                    level += 1;
                    cpuStrikes = 0;
                    return true;
                }
                return false;
            }
            cpuStrikes = 0;
            if (level === 0 && time - stableSince >= 600000) upHold = 20000; // 最高档稳定 10 分钟：恢复默认节奏
            if (level > 0 && time - stableSince >= upHold) {
                level -= 1;
                stableSince = time;
                lastUpAt = time;
                return true;
            }
            return false;
        },
        /** 结合上限得到实际编码参数 */
        params({ maxFps, minScale = 1, keepResolution = false }) {
            // 保分辨率（远程桌面默认）：CPU 吃紧时只降帧率，分辨率不动（降分辨率文字马上就糊）
            if (keepResolution) return { scale: minScale, fps: Math.min(KEEP_RES_FPS[level], maxFps) };
            const step = LADDER[level];
            return { scale: Math.max(step.scale, minScale), fps: Math.min(step.fps, maxFps) };
        }
    };
}
