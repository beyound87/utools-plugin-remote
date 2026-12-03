// 多屏同时看（被控端）：把多块显示器按实际摆放位置合成到一个画面。
// 合成由“任意一路来了新帧”驱动（插入式流 MediaStreamTrackProcessor / Generator），
// 不依赖定时器——插件窗口隐藏到后台时 Chromium 会把定时器降到每秒一次。

const MAX_WIDTH = 3840; // 合成画面最大尺寸（再由画质上限与自适应缩放）
const MAX_HEIGHT = 2160;
const MAX_FPS = 30;
const even = (v) => Math.max(2, Math.round(v / 2) * 2); // 编码器要求偶数尺寸

/** 多个矩形的外接矩形 */
export function unionRect(rects) {
    const left = Math.min(...rects.map((r) => r.x));
    const top = Math.min(...rects.map((r) => r.y));
    const right = Math.max(...rects.map((r) => r.x + r.width));
    const bottom = Math.max(...rects.map((r) => r.y + r.height));
    return { x: left, y: top, width: right - left, height: bottom - top };
}

/** 多屏：合成画布尺寸与每块屏在画布上的位置 */
export function layout(rects) {
    const union = unionRect(rects);
    const scale = Math.min(1, MAX_WIDTH / union.width, MAX_HEIGHT / union.height);
    return {
        union,
        width: even(union.width * scale),
        height: even(union.height * scale),
        slots: rects.map((r) => ({
            x: Math.round((r.x - union.x) * scale),
            y: Math.round((r.y - union.y) * scale),
            width: Math.round(r.width * scale),
            height: Math.round(r.height * scale)
        }))
    };
}

export function supported() {
    return typeof globalThis.MediaStreamTrackProcessor === 'function' && typeof globalThis.MediaStreamTrackGenerator === 'function' && typeof globalThis.OffscreenCanvas === 'function';
}

/**
 * 通用合成器：任一路来新帧时调用 draw(ctx, latestFrames, dirty) 重画有变化的部分并输出一帧（dirty：自上次输出后有新帧 / 结束的路）。
 * @param {{stopAllOnEnd?: boolean}} [options] 任一路结束是否整体结束（默认是）
 */
function compose(tracks, width, height, draw, { stopAllOnEnd = true } = {}) {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    const generator = new MediaStreamTrackGenerator({ kind: 'video' });
    const writer = generator.writable.getWriter();
    const latest = new Array(tracks.length).fill(null);
    const dirty = new Set();
    const readers = [];
    let stopped = false;
    let lastEmit = 0;
    let writing = false;
    let tail = null;
    let lastTimestamp = 0;

    async function emit(timestamp) {
        const now = performance.now();
        if (writing || now - lastEmit < 1000 / MAX_FPS - 4) { // 留 4ms 余量：60fps 来源的帧间隔有抖动，不至于把该出的帧丢掉
            // 被限流丢掉的可能是变化后的最后一帧：稍后补发，避免画面停在旧状态
            clearTimeout(tail);
            tail = setTimeout(() => !stopped && emit(timestamp + 1), 1000 / MAX_FPS);
            return;
        }
        writing = true;
        lastEmit = now;
        lastTimestamp = Math.max(timestamp, lastTimestamp + 1); // 输出帧的时间戳必须递增（多路来源的时间戳互不相关）
        try {
            draw(ctx, latest, dirty);
            dirty.clear();
            await writer.write(new VideoFrame(canvas, { timestamp: lastTimestamp }));
        } catch {
            /* 停止过程中写入失败 */
        } finally {
            writing = false;
        }
    }

    tracks.forEach((track, index) => {
        const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
        readers.push(reader);
        (async () => {
            while (!stopped) {
                const { value, done } = await reader.read().catch(() => ({ done: true }));
                if (done) break;
                if (stopped) {
                    value.close(); // 停止后读到的帧：直接释放（否则泄漏显存）
                    break;
                }
                latest[index]?.close();
                latest[index] = value;
                dirty.add(index);
                emit(value.timestamp);
            }
        })();
    });

    function cleanup() {
        if (stopped) return;
        stopped = true;
        clearTimeout(tail);
        for (const reader of readers) reader.cancel().catch(() => {});
        for (const track of tracks) track.stop();
        latest.forEach((frame) => frame?.close());
        writer.close().catch(() => {});
    }
    generator.uremoteHeight = height;
    const stop = generator.stop.bind(generator);
    generator.stop = () => {
        cleanup();
        stop();
    };
    tracks.forEach((track, index) =>
        track.addEventListener('ended', () => {
            if (stopAllOnEnd) return generator.stop();
            latest[index]?.close();
            latest[index] = null;
            dirty.add(index);
            emit(lastTimestamp + 1);
        })
    );
    return generator;
}

/**
 * 多屏同时看。
 * @param {MediaStreamTrack[]} tracks 每块屏的采集轨道
 * @param {{x,y,width,height}[]} rects 每块屏在虚拟桌面中的物理像素矩形
 */
export function composeScreens(tracks, rects) {
    const plan = layout(rects);
    return compose(tracks, plan.width, plan.height, (ctx, latest, dirty) => {
        for (const i of dirty) {
            const frame = latest[i];
            const slot = plan.slots[i];
            if (frame) ctx.drawImage(frame, slot.x, slot.y, slot.width, slot.height);
            else ctx.fillRect(slot.x, slot.y, slot.width, slot.height); // 这块屏没了：涂黑
        }
    });
}

