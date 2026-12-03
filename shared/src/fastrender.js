// 低延迟显示：绕过浏览器内核的视频缓冲队列。
//
// 浏览器为了“看视频平滑”，会把收到的画面先在缓冲里排一段再显示（实测局域网 16~180ms，画面变化大时还会涨），
// 远程控制要的是“跟手”。这里在接收端拿到编码后的帧，交给 WebCodecs 解码后立即写进一条生成的视频轨道显示，
// 不经过那段缓冲；原来的解码链路照常运行（统计、丢包后请求关键帧都靠它），解码出问题时自动切回原画面。
// 需要 Chromium 的 Encoded Insertable Streams、WebCodecs 与 MediaStreamTrackGenerator（Electron / Chrome / Edge），其他浏览器不启用。

export function fastRenderSupported() {
    return (
        typeof RTCRtpReceiver !== 'undefined' &&
        'createEncodedStreams' in RTCRtpReceiver.prototype &&
        'createEncodedStreams' in RTCRtpSender.prototype &&
        typeof VideoDecoder !== 'undefined' &&
        typeof EncodedVideoChunk !== 'undefined' &&
        typeof MediaStreamTrackGenerator !== 'undefined'
    );
}

/** 不需要处理的发送 / 接收：原样转交（开启 encodedInsertableStreams 后每一路都必须接上，否则不出数据） */
export function passThrough(endpoint) {
    try {
        const { readable, writable } = endpoint.createEncodedStreams();
        readable.pipeTo(writable).catch(() => {});
    } catch {
        /* 已经接过 */
    }
}

/** RTP 协商出的编码 → WebCodecs 编码字符串 */
export function webCodecFor(codec) {
    if (!codec?.mimeType) return '';
    const mime = codec.mimeType.toLowerCase();
    const fmtp = codec.sdpFmtpLine || '';
    if (mime === 'video/vp8') return 'vp8';
    if (mime === 'video/vp9') return /profile-id=2/.test(fmtp) ? 'vp09.02.10.10' : 'vp09.00.10.08';
    if (mime === 'video/av1') return 'av01.0.04M.08';
    if (mime === 'video/h264') {
        const level = /profile-level-id=([0-9a-f]{6})/i.exec(fmtp)?.[1] || '42e01f';
        return `avc1.${level.toLowerCase()}`; // 不给 description：按 Annex B 码流解码（WebRTC 收到的 H.264 就是 Annex B）
    }
    return '';
}

/**
 * 接到画面接收端上。返回 { track, setNative(track), stop() }。
 * track 是始终不变的一条显示轨道（录像、分屏都用它，不会因切换而中断）：
 *   低延迟解码正常出帧时写入它；低延迟画面停顿超过 250ms（等关键帧、换编码、解码出错）时，
 *   由原链路解码出的画面补上（setNative 传入原来的轨道）。
 */
export function attachFastRender(receiver, { onNeedKey = null } = {}) {
    // 需要关键帧（解码器重置、丢帧缺口）：请对方立即发一个，不干等下一个自然关键帧（静止画面可能很久才有）；最多 8 秒一次
    let lastKeyAsk = 0;
    const askKey = () => {
        if (!onNeedKey || Date.now() - lastKeyAsk < 8000) return; // 对方“刷新画面”会让编码停一下再恢复：别太频繁
        lastKeyAsk = Date.now();
        try {
            onNeedKey();
        } catch {
            /* 忽略 */
        }
    };
    const { readable, writable } = receiver.createEncodedStreams();
    const generator = new MediaStreamTrackGenerator({ kind: 'video' });
    const writer = generator.writable.getWriter();
    const codecs = new Map(); // payloadType → 编码
    const decodedIds = new Set(); // 最近已送进解码器的帧编号（检查依赖是否齐全）
    let decoder = null;
    let configured = '';
    let needKey = true;
    let failures = 0;
    let goodStreak = 0;
    let stopped = false; // 整体停止（会话结束）
    let gaveUp = false; // 放弃低延迟解码（屡次失败）：之后只用原画面
    let lastFast = 0; // 低延迟画面最后一次出帧的时间
    let nativeReader = null;
    const debug = (globalThis.__fastRender = { frames: 0, keys: 0, decoded: 0, dropped: 0, skippedNoKey: 0, gaps: 0, backlogResets: 0, errors: 0, native: 0, paced: 0, late: 0 }); // 诊断计数

    // ---------- 帧整形（小缓冲）----------
    // Wi-Fi 常把好几帧攒在一起送到，几帧落在同一个屏幕刷新周期里，播放器只显示最后一帧、其余直接丢掉（实测丢 25%~44%），
    // 看起来就是一顿一顿。这里按对方的采集时间（RTP 时间戳）把帧均匀放出：目标显示时刻 = 采集时刻 + 近 2 秒里最快的那一帧的传输耗时 + 少量余量。
    // 余量按抖动自适应、最多 50ms（浏览器原来的缓冲是 100~200ms），到得晚的帧不等、立即显示。
    const PACE_MIN_MS = 8;
    // 余量上限按线路：局域网 50ms；直连 80ms、中继 120ms（跨网抖动大得多，上限太小盖不住，帧照样扎堆）
    const PACE_MAX_BY_ROUTE = { lan: 50, direct: 80, relay: 120 };
    let paceMax = 50;
    const HOLD_EXTRA_MS = 10; // 最多压住“余量上限 + 10ms”（时间基准异常时也不会越压越久）
    let rtpLast = -1;
    let rtpWrap = 0;
    const transit = []; // 最近帧的“到达时刻 − 采集时刻”（同一时间基准下只看相对大小）
    const pending = []; // 等待显示的帧（按采集时间先后）
    let paceTimer = null;
    function mediaUs(frame) {
        const rtp = frame.getMetadata?.().rtpTimestamp ?? frame.timestamp;
        if (!Number.isFinite(rtp)) return Math.round(performance.now() * 1000);
        if (rtpLast >= 0 && rtp < rtpLast && rtpLast - rtp > 0x80000000) rtpWrap += 0x100000000; // 32 位回绕
        rtpLast = rtp;
        return Math.round(((rtp + rtpWrap) * 1000) / 90);
    }
    function pace(frame) {
        const now = performance.now();
        const media = frame.timestamp / 1000;
        transit.push(now - media);
        if (transit.length > 120) transit.shift(); // 约 2 秒
        // 余量按实际抖动自适应：近 2 秒里 80% 的帧都能赶上的那个值（8~50ms）。网络稳几乎不加延迟，网络抖就多缓冲一点保平滑
        const sorted = transit.slice().sort((x, y) => x - y);
        const fastest = sorted[0];
        const margin = Math.max(PACE_MIN_MS, Math.min(paceMax, sorted[Math.floor(sorted.length * 0.8)] - fastest));
        debug.marginMs = Math.round(margin);
        const target = Math.min(media + fastest + margin, now + paceMax + HOLD_EXTRA_MS);
        if (target <= now + 1 && !pending.length) {
            debug.late += 1;
            return write(frame);
        }
        pending.push({ frame, target });
        if (pending.length > 4) write(pending.shift().frame); // 积压太多：最旧的立即放出，不让延迟越积越大
        schedule();
    }
    function schedule() {
        if (paceTimer || !pending.length) return;
        const wait = Math.max(0, pending[0].target - performance.now());
        paceTimer = setTimeout(() => {
            paceTimer = null;
            const now = performance.now();
            while (pending.length && pending[0].target <= now + 1) {
                debug.paced += 1;
                write(pending.shift().frame);
            }
            schedule();
        }, wait);
    }
    function dropPending() {
        clearTimeout(paceTimer);
        paceTimer = null;
        for (const item of pending.splice(0)) item.frame.close();
        transit.length = 0;
    }

    function write(frame) {
        // 显示端忙不过来时丢掉这一帧（不排队：排队就又有延迟了）
        if (stopped || (writer.desiredSize != null && writer.desiredSize <= 0)) { // 注意：放弃低延迟解码（gaveUp）后原画面仍要写入
            debug.dropped += 1;
            return frame.close();
        }
        writer.write(frame).catch(() => frame.close());
    }
    function codecOf(frame) {
        const pt = frame.getMetadata?.().payloadType;
        if (!codecs.size || (pt != null && !codecs.has(pt))) for (const c of receiver.getParameters().codecs || []) codecs.set(c.payloadType, c);
        return webCodecFor(codecs.get(pt) || [...codecs.values()][0]);
    }
    function reset() {
        try {
            decoder?.close();
        } catch {
            /* 已关闭 */
        }
        decoder = null;
        configured = '';
        needKey = true;
        decodedIds.clear();
        dropPending();
        askKey();
    }
    function fail() {
        debug.errors += 1;
        failures += 1;
        goodStreak = 0;
        reset();
        if (failures >= 5 && !gaveUp) {
            gaveUp = true; // 短时间内屡次失败：先停用低延迟解码，原画面照常显示
            setTimeout(() => {
                if (stopped) return;
                gaveUp = false; // 10 分钟后再试（偶发的解码器问题多半已过去；长会话不一直停在慢的显示方式）
                failures = 0;
            }, 10 * 60 * 1000);
        }
    }
    function ensureDecoder(codec) {
        if (decoder && configured === codec) return true;
        reset();
        try {
            decoder = new VideoDecoder({
                output: (frame) => {
                    if (stopped || gaveUp) return frame.close();
                    lastFast = performance.now();
                    debug.decoded += 1;
                    if (++goodStreak > 600) failures = 0; // 持续正常一段时间：清掉偶发错误的累计
                    pace(frame);
                },
                error: () => fail()
            });
            decoder.configure({ codec, optimizeForLatency: true });
            configured = codec;
            return true;
        } catch {
            fail();
            return false;
        }
    }

    const transform = new TransformStream({
        transform(frame, controller) {
            const type = frame.type;
            const meta = frame.getMetadata?.() || {};
            const stamp = mediaUs(frame);
            debug.frames += 1;
            if (type === 'key') debug.keys += 1;
            // 先复制数据再转交原链路（转交后数据可能被移走）
            const copy = !stopped && !gaveUp && (type === 'key' || !needKey) ? new Uint8Array(frame.data).slice() : null;
            const codec = copy ? codecOf(frame) : '';
            controller.enqueue(frame);
            if (!copy || !codec || !ensureDecoder(codec)) return;
            if (needKey && type !== 'key') return void (debug.skippedNoKey += 1);
            // 依赖的帧没送进过解码器（丢帧）：解出来会花屏，跳过直到下一个关键帧（期间原画面补上）
            if (type !== 'key' && Array.isArray(meta.dependencies) && meta.dependencies.some((id) => !decodedIds.has(id))) {
                debug.gaps += 1;
                needKey = true;
                askKey();
                return;
            }
            if (decoder.decodeQueueSize > 30) {
                // 长时间跟不上才重置（短暂积压让解码器自己追上）
                debug.backlogResets += 1;
                reset();
                return;
            }
            needKey = false;
            if (meta.frameId != null) {
                if (type === 'key') decodedIds.clear();
                decodedIds.add(meta.frameId);
                if (decodedIds.size > 300) decodedIds.delete(decodedIds.values().next().value);
            }
            try {
                decoder.decode(new EncodedVideoChunk({ type: type === 'key' ? 'key' : 'delta', timestamp: stamp, data: copy })); // 时间戳 = 对方采集时间（整形用）
            } catch {
                fail();
            }
        }
    });
    readable.pipeThrough(transform).pipeTo(writable).catch(() => {});

    /** 原链路的画面：低延迟画面停顿超过 250ms 时补上，否则丢掉 */
    async function pumpNative(track) {
        nativeReader?.cancel().catch(() => {});
        if (typeof MediaStreamTrackProcessor === 'undefined') return;
        const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
        nativeReader = reader;
        while (!stopped && nativeReader === reader) {
            const { value, done } = await reader.read().catch(() => ({ done: true }));
            if (done) break;
            if (gaveUp || performance.now() - lastFast > 250) {
                debug.native += 1;
                write(value);
            } else value.close();
        }
    }

    return {
        track: generator,
        setNative: (track) => void pumpNative(track),
        setRoute(route) {
            paceMax = PACE_MAX_BY_ROUTE[route] || 50;
        },
        stop() {
            stopped = true;
            nativeReader?.cancel().catch(() => {});
            reset();
            try {
                generator.stop();
            } catch {
                /* 已停止 */
            }
        }
    };
}
