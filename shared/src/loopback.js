/**
 * 本机两个窗口之间转发远程画面（超级桌面的程序窗口）。
 * uTools 创建的窗口拦截 window.open，插件也无法放开（处理函数经跨进程代理设置拿不到返回值），
 * 所以独立窗口只能用 uTools 的 createBrowserWindow 创建，它在另一个进程里，不能直接共用画面对象。
 * 这里用本机回环 WebRTC 把已解码的远程画面再转给它：只走本机，不经网络、不增加远程流量。
 * 信令（offer / answer / 候选）经主窗口转发，可能乱序：远端描述设置好之前到达的候选先排队。
 */
const LOCAL_CONFIG = { iceServers: [] };

function preferH264(transceiver) {
    // 本机转发的分辨率常是整屏：优先硬件编码的 H.264，CPU 占用低
    const caps = globalThis.RTCRtpSender?.getCapabilities?.('video')?.codecs;
    if (!caps || typeof transceiver.setCodecPreferences !== 'function') return;
    const h264 = caps.filter((c) => /h264/i.test(c.mimeType));
    const rest = caps.filter((c) => !/h264/i.test(c.mimeType));
    if (!h264.length) return;
    try {
        transceiver.setCodecPreferences([...h264, ...rest]);
    } catch {
        /* 不支持就用默认编码 */
    }
}

function candidateQueue(pc) {
    const queue = [];
    return {
        add(candidate) {
            if (!candidate) return;
            if (pc.remoteDescription) pc.addIceCandidate(candidate).catch(() => {});
            else queue.push(candidate);
        },
        flush() {
            for (const c of queue.splice(0)) pc.addIceCandidate(c).catch(() => {});
        }
    };
}

/**
 * 先裁再转：只把画面里需要的那一块（如对方某个程序窗口）交给编码器，画面小得多，编码、解码都更快，延迟更低。
 * 浏览器不支持逐帧处理时返回 null（退回整屏转发、由接收端裁切）。
 * @param {() => {x: number, y: number, w: number, h: number}} getRect 0~1 的裁切范围（随对方窗口移动实时变化）
 */
function croppedTrack(track, getRect) {
    const Processor = globalThis.MediaStreamTrackProcessor;
    const Generator = globalThis.MediaStreamTrackGenerator;
    if (!Processor || !Generator || !globalThis.VideoFrame) return null;
    let reader = null;
    let writer = null;
    let generator = null;
    try {
        reader = new Processor({ track }).readable.getReader();
        generator = new Generator({ kind: 'video' });
        writer = generator.writable.getWriter();
    } catch {
        return null;
    }
    const even = (v) => Math.max(0, Math.floor(v / 2) * 2);
    let last = null;
    (async () => {
        for (;;) {
            const { value: frame, done } = await reader.read();
            if (done) break;
            let out = frame;
            try {
                const W = frame.displayWidth || frame.codedWidth;
                const H = frame.displayHeight || frame.codedHeight;
                const r = getRect();
                if (r && r.w > 0 && r.h > 0) {
                    const x = Math.min(even(r.x * W), W - 16);
                    const y = Math.min(even(r.y * H), H - 16);
                    const width = Math.max(16, Math.min(even(r.w * W), even(W - x)));
                    const height = Math.max(16, Math.min(even(r.h * H), even(H - y)));
                    last = { x, y, width, height };
                }
                if (last) {
                    out = new VideoFrame(frame, { visibleRect: last });
                    frame.close();
                }
            } catch {
                out = frame; // 这一帧裁不了：原样转发
            }
            try {
                await writer.write(out);
            } catch {
                out.close?.();
                break; // 已关闭
            }
        }
    })().catch(() => {});
    return {
        track: generator,
        stop() {
            reader.cancel().catch(() => {});
            generator.stop?.();
        }
    };
}

/**
 * 发送端（远程窗口）：把远程画面轨道转给本机另一个窗口
 * @param {(() => object) | null} [getRect] 传了就先裁再转（cropped 为 true 时接收端不用再裁）
 */
export function createLoopbackSender(track, post, getRect = null) {
    const pc = new RTCPeerConnection(LOCAL_CONFIG);
    let crop = getRect ? croppedTrack(track, getRect) : null;
    const transceiver = pc.addTransceiver(crop ? crop.track : track, { direction: 'sendonly' });
    preferH264(transceiver);
    const pending = candidateQueue(pc);
    pc.onicecandidate = (e) => e.candidate && post({ t: 'ice', c: e.candidate.toJSON() });
    (async () => {
        await pc.setLocalDescription(await pc.createOffer());
        post({ t: 'offer', sdp: pc.localDescription.sdp });
        // 本机转发不缺带宽：码率给足，保分辨率（文字清楚）
        const params = transceiver.sender.getParameters();
        if (params.encodings?.length) {
            params.encodings[0].maxBitrate = 30_000_000;
            params.degradationPreference = 'maintain-resolution';
            await transceiver.sender.setParameters(params).catch(() => {});
        }
    })().catch(() => {});
    return {
        onMessage(m) {
            if (m?.t === 'answer' && typeof m.sdp === 'string') pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).then(() => pending.flush()).catch(() => {});
            else if (m?.t === 'ice') pending.add(m.c);
        },
        /** 远程断线重连后画面换了一路：换上新的轨道，不用重新协商 */
        setTrack(next) {
            if (!next) return;
            if (crop) {
                const fresh = croppedTrack(next, getRect);
                if (!fresh) return;
                crop.stop();
                crop = fresh;
                transceiver.sender.replaceTrack(fresh.track).catch(() => {});
            } else if (next !== transceiver.sender.track) transceiver.sender.replaceTrack(next).catch(() => {});
        },
        get cropped() {
            return Boolean(crop);
        },
        close() {
            crop?.stop();
            pc.close();
        }
    };
}

/** 接收端（独立窗口）：收到远程窗口转来的画面 */
export function createLoopbackReceiver(post, onStream) {
    const pc = new RTCPeerConnection(LOCAL_CONFIG);
    const pending = candidateQueue(pc);
    pc.onicecandidate = (e) => e.candidate && post({ t: 'ice', c: e.candidate.toJSON() });
    pc.ontrack = (e) => {
        try {
            e.receiver.playoutDelayHint = 0; // 本机转发：不要额外的播放缓冲，操作跟手
        } catch {
            /* 不支持 */
        }
        onStream(new MediaStream([e.track]));
    };
    return {
        async onMessage(m) {
            if (m?.t === 'offer' && typeof m.sdp === 'string') {
                await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
                pending.flush();
                await pc.setLocalDescription(await pc.createAnswer());
                post({ t: 'answer', sdp: pc.localDescription.sdp });
            } else if (m?.t === 'ice') pending.add(m.c);
        },
        close() {
            pc.close();
        }
    };
}
