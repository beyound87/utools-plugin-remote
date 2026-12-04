// 文件传输调度（控制端与被控端共用）：
//   控制信息走 control 通道（file-offer / file-accept / file-reject / file-done / file-cancel），
//   数据块走 file 通道（transfer.js 的二进制格式）。
// 发送端逐个排队发送，按 bufferedAmount 做流量控制；接收端按序写入，校验总大小后才算完成。
import { CHUNK_SIZE, encodeChunk, decodeChunk, chunkCount, createReceiver, safeFileName, safeRelPath } from './transfer.js';

const HIGH_WATER = 8 * 1024 * 1024; // 通道缓冲超过 8 MB 先等待，避免占满内存
const LOW_WATER = 1024 * 1024;
const ACCEPT_TIMEOUT_MS = 60000;
const IDLE_TIMEOUT_MS = 60000; // 接收中超过 60 秒没有新数据即中止
const MAX_INCOMING = 4; // 同时接收的文件数上限
const MAX_NAME_LENGTH = 255;
/** 剪贴板图片：经文件通道传输，收到后直接写入剪贴板 */
export const CLIPBOARD_IMAGE_MAX = 20 * 1024 * 1024;
// clipboard：剪贴板图片（写入剪贴板，不落盘）；clipboard-files：剪贴板文件（存到临时目录后放进系统剪贴板）
// print：远程打印（对方收到后交给默认打印机，不留在接收目录）
const PURPOSES = new Set(['clipboard', 'clipboard-files', 'print']);
export const PRINT_MAX = 200 * 1024 * 1024; // 远程打印的单个文件上限
export const PRINT_TEXT_MAX = 2 * 1024 * 1024; // 文本单独限制：2 MB 已是上千页，再大会卡住打印程序、打出成堆的纸
/** 超出远程打印大小上限 */
export const printTooBig = (name, size) => size > (/\.txt$/i.test(String(name)) ? PRINT_TEXT_MAX : PRINT_MAX);
/** 远程打印支持的文件类型（交给系统默认程序打印；可执行文件、脚本一律不收） */
// 只收 PDF、文本、图片：Office 文档打印时会被 Word / Excel 打开，可能执行宏，越过“只有传文件权限”的边界（请先另存为 PDF）
export const PRINT_TYPES = ['pdf', 'txt', 'jpg', 'jpeg', 'png', 'bmp', 'gif', 'tif', 'tiff'];
export const printable = (name) => PRINT_TYPES.includes(String(name).split('.').pop().toLowerCase());
export const CLIPBOARD_FILES_MAX = 100; // 一次最多同步的文件数
export const CLIPBOARD_FILE_MAX = 2 * 1024 * 1024 * 1024; // 单个剪贴板文件上限

/** 发给对方的错误原因：只保留不含本机路径的固定文案 */
function publicReason(message) {
    const text = String(message || '');
    return !text || /[\\/:]/.test(text) || text.length > 60 ? '对方无法保存文件' : text;
}

/** 等待对方回应，超时按给定结果处理；结束后清掉计时器 */
function waitAnswer(t, ms, timeoutValue) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(timeoutValue), ms);
        t.onAnswer = (value) => {
            clearTimeout(timer);
            resolve(value);
        };
    });
}

// ---------- 增量传输 ----------
const DELTA_BLOCK = 1024 * 1024;
const DELTA_MAX_BLOCKS = 600; // 512MB 以内
const noDelta = new Set(); // 增量校验失败过的文件：重试时改为整个传
async function blockHash(data) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    let bin = '';
    for (let i = 0; i < 12; i++) bin += String.fromCharCode(digest[i]);
    return btoa(bin);
}
const validHashes = (list, max) => Array.isArray(list) && list.length <= max && list.every((h) => typeof h === 'string' && h.length <= 24);
/** 增量接收：只收改过的块（块号递增、可跳过），写到对应位置；对方说明发了几块后，收齐才算完 */
function createDeltaReceiver(size, sink) {
    let last = -1;
    let count = 0;
    let failed = null;
    let expected = null;
    let received = 0;
    return {
        get received() {
            return received;
        },
        get done() {
            return !failed && expected !== null && count === expected;
        },
        get error() {
            return failed;
        },
        expect(n) {
            expected = n;
        },
        async push(chunk) {
            const offset = chunk.seq * CHUNK_SIZE;
            const len = chunk.data.length;
            if (chunk.seq <= last || offset + len > size || (len !== CHUNK_SIZE && offset + len !== size)) {
                failed = '数据错误';
                return false;
            }
            await sink.writeAt(offset, chunk.data);
            last = chunk.seq;
            count += 1;
            received = Math.max(received, offset + len);
            return true;
        }
    };
}

export const FILE_TYPES = new Set(['file-offer', 'file-accept', 'file-reject', 'file-done', 'file-cancel', 'file-hold']);
const HOLD_ACK_MS = 3000; // 请对方暂停后等它确认的时间（旧版本不认识暂停，不会确认）

function validId(value) {
    return Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

function randomId() {
    const value = new Uint32Array(1);
    crypto.getRandomValues(value);
    return value[0] || 1;
}

/**
 * @param {object} options
 * @param {(message: object) => void} options.sendControl 发送控制消息
 * @param {() => RTCDataChannel|null} options.channel 文件数据通道
 * @param {(offer: {id: number, name: string, size: number}) => Promise<object|null>|object|null} options.openSink
 *        接收端：返回 { write(Uint8Array), finish() => 结果, abort() }；返回 null 表示拒绝
 * @param {(reason: string) => string} [options.rejectText]
 * @param {(list: object[]) => void} [options.onUpdate] 传输列表变化
 */
export function createFileHub({ sendControl, channel, openSink, onUpdate, highWater = () => HIGH_WATER }) {
    const transfers = new Map(); // id → 传输记录（界面可见部分在 view 中）
    const queue = [];
    let sending = false;
    let closed = false;

    // 最多每 120ms 通知一次界面（首次立即，之后合并）：大文件夹入队、每 1MB 进度不再每次复制整份列表
    let emitTimer = null;
    let lastEmit = 0;
    function emit() {
        if (emitTimer) return;
        const wait = 120 - (Date.now() - lastEmit);
        if (wait <= 0) return emitNow();
        emitTimer = setTimeout(emitNow, wait);
    }
    function emitNow() {
        clearTimeout(emitTimer);
        emitTimer = null;
        lastEmit = Date.now();
        // 已结束的记录最多保留 300 条（对方连续发被拒绝的文件请求时，列表不会无限增长拖慢界面）
        // 先删已成功的；失败 / 取消的要留着给用户看、给“全部重试”用，只在它们自己超过 300 条时才删最旧的
        if (transfers.size > 300) {
            for (const [id, t] of transfers) {
                if (transfers.size <= 300) break;
                if (t.settled && t.view.state === 'done') transfers.delete(id);
            }
            let failed = [...transfers.values()].filter((t) => t.settled && t.view.state !== 'done').length;
            for (const [id, t] of transfers) {
                if (failed <= 300) break;
                if (t.settled && t.view.state !== 'done') {
                    transfers.delete(id);
                    failed -= 1;
                }
            }
        }
        // 剪贴板图片不进列表；剪贴板文件可能很大，显示进度
        onUpdate?.([...transfers.values()].filter((t) => t.purpose !== 'clipboard').map((t) => ({ ...t.view })));
    }

    function update(t, patch) {
        Object.assign(t.view, patch);
        // 状态变化（完成、失败、取消等）立即显示；列表很大（大文件夹）时仍合并，避免反复复制整份列表
        if ('state' in patch && transfers.size <= 200) emitNow();
        else emit();
    }

    function finishOutgoing(t, state, error = '') {
        if (t.settled) return;
        t.settled = true;
        try {
            t.source.close?.(); // 尽早释放发送端的文件句柄
        } catch {
            /* 忽略 */
        }
        t.source = null; // 释放数据（剪贴板图片可能有 20 MB）
        if (drainOwner === t) wakeDrain?.(); // 它正卡在等缓冲排空：立即醒来，取消 / 失败的文件不再堵住后面的队列
        t.resume?.(); // 暂停中被取消 / 断开：发送循环醒来退出
        update(t, { state, error });
        if (t.purpose === 'clipboard') transfers.delete(t.id);
    }

    // ---------- 发送 ----------
    /**
     * @param {{name: string, size: number, read: (offset: number, length: number) => Promise<Uint8Array>}} source
     */
    function send(source) {
        const id = randomId();
        const t = {
            id,
            source,
            purpose: PURPOSES.has(source.purpose) ? source.purpose : undefined,
            dir: typeof source.dir === 'string' && source.dir.length <= 1000 ? source.dir : undefined,
            rel: safeRelPath(source.rel) || undefined, // 文件夹传输：文件所在的相对子目录
            key: typeof source.key === 'string' && source.key.length <= 80 ? source.key : undefined, // 续传标识（同一文件再次发送时可从断点继续）
            tag: typeof source.tag === 'string' && /^[\w-]{1,32}$/.test(source.tag) ? source.tag : undefined, // 请求标签（双栏下载）
            mtime: Number.isSafeInteger(source.mtime) && source.mtime > 0 ? source.mtime : undefined, // 源文件修改时间（同步用）
            canDelta: Boolean(globalThis.crypto?.subtle) && !source.purpose && Number.isSafeInteger(source.size) && source.size >= DELTA_BLOCK && !noDelta.has(`${source.name}|${source.size}`), // 对方要覆盖同名旧文件时只传改过的部分
            conflict: ['overwrite', 'rename', 'skip'].includes(source.conflict) ? source.conflict : undefined, // 同名文件：发送前已让用户选好（覆盖 / 改名 / 跳过）
            settled: false,
            view: { id, dir: 'out', ...(source.purpose === 'print' ? { print: true } : {}), name: safeFileName(source.name), rel: safeRelPath(source.rel), size: source.size, done: 0, state: 'queued', error: '', ...(typeof source.tag === 'string' && /^[\w-]{1,32}$/.test(source.tag) ? { tag: source.tag } : {}) }
        };
        transfers.set(id, t);
        queue.push(t);
        emit();
        pump();
        return id;
    }

    async function pump() {
        if (sending) return;
        sending = true;
        while (queue.length && !closed) {
            const t = queue.shift();
            if (t.settled) continue;
            if (t.held) {
                t.parked = true; // 排队中就被暂停：先放一边，不挡后面的文件；继续时重新排队
                continue;
            }
            await sendOne(t).catch((error) => {
                sendControl({ type: 'file-cancel', id: t.id, reason: String(error.message || '发送失败').slice(0, 100), keep: true }); // 出错中止：对方保留已收到的部分，重试时续传
                finishOutgoing(t, 'failed', error.message || '发送失败');
            });
        }
        sending = false;
    }

    let wakeDrain = null;
    let drainOwner = null; // 正在等缓冲排空的那个传输
    function waitDrain(ch) {
        // 发送缓冲上限可按线路调整（中继线路小一些：排队的数据少，键鼠消息不会被大文件块挤在后面）
        const high = Math.max(256 * 1024, Math.min(HIGH_WATER, Number(highWater()) || HIGH_WATER));
        if (ch.bufferedAmount <= high) return Promise.resolve();
        return new Promise((resolve) => {
            ch.bufferedAmountLowThreshold = Math.min(LOW_WATER, Math.floor(high / 2));
            const done = () => {
                ch.removeEventListener('bufferedamountlow', done);
                ch.removeEventListener('close', done);
                if (wakeDrain === done) wakeDrain = null;
                resolve();
            };
            wakeDrain = done;
            ch.addEventListener('bufferedamountlow', done);
            ch.addEventListener('close', done);
        });
    }

    /** 暂停中的发送：等到双方都不再暂停（或传输结束） */
    function waitResume(t) {
        return new Promise((resolve) => {
            t.resume = () => {
                if (t.settled || closed || (!t.held && !t.heldByPeer)) {
                    t.resume = null;
                    resolve();
                }
            };
            t.resume();
        });
    }

    async function sendOne(t) {
        update(t, { state: 'waiting' });
        const accepted = waitAnswer(t, ACCEPT_TIMEOUT_MS, { ok: false, reason: 'timeout' });
        sendControl({ type: 'file-offer', id: t.id, name: t.view.name, size: t.view.size, ...(t.purpose ? { purpose: t.purpose } : {}), ...(t.dir ? { dir: t.dir } : {}), ...(t.rel ? { rel: t.rel } : {}), ...(t.key ? { key: t.key } : {}), ...(t.tag ? { tag: t.tag } : {}), ...(t.mtime ? { mtime: t.mtime } : {}), ...(t.conflict ? { conflict: t.conflict } : {}), ...(t.canDelta ? { canDelta: true } : {}) });
        const answer = await accepted;
        t.onAnswer = null;
        if (t.settled) return;
        if (!answer.ok) return finishOutgoing(t, 'failed', answer.reason === 'timeout' ? '对方没有响应' : answer.reason || '对方拒绝接收');
        if (t.canDelta && answer.delta && answer.delta.block === DELTA_BLOCK && validHashes(answer.delta.hashes, DELTA_MAX_BLOCKS)) {
            return sendDelta(t, answer.delta.hashes).catch((error) => {
                noDelta.add(`${t.view.name}|${t.view.size}`); // 增量出错：重试时整个传
                throw error;
            });
        }
        // 对方已有部分数据（续传）：从该位置继续
        const offsetStart = Number.isSafeInteger(answer.offset) && answer.offset > 0 && answer.offset % CHUNK_SIZE === 0 && answer.offset <= t.view.size ? answer.offset : 0;
        update(t, { state: 'sending', done: offsetStart, resumed: offsetStart });
        const total = chunkCount(t.view.size);
        for (let seq = offsetStart / CHUNK_SIZE; seq < total; seq++) {
            if (t.held || t.heldByPeer) await waitResume(t); // 暂停：原地等待，继续后从这一块接着发
            if (t.settled || closed) return;
            const ch = channel();
            if (!ch || ch.readyState !== 'open') throw new Error('连接已断开');
            const offset = seq * CHUNK_SIZE;
            const length = Math.min(CHUNK_SIZE, t.view.size - offset);
            const data = length > 0 ? await t.source.read(offset, length) : new Uint8Array(0);
            if (!data || data.length !== length) throw new Error('读取文件失败');
            drainOwner = t;
            await waitDrain(ch);
            drainOwner = null;
            if (t.settled) return;
            ch.send(encodeChunk(t.id, seq, data));
            t.view.done = offset + length;
            emit(); // 每块都通知（emit 自带 120ms 合并）：慢线路上进度和速度也能连续更新
        }
        sendControl({ type: 'file-done', id: t.id });
        // 等待对方确认写入完成（对方校验失败会回 file-cancel）
        const backlog = channel()?.bufferedAmount || 0; // 慢线路上缓冲里还积压着数据：按至少 8KB/s 估算，加到确认等待时间上
        const confirmed = await waitAnswer(t, ACCEPT_TIMEOUT_MS + Math.ceil(backlog / 8192) * 1000, { ok: false, reason: '对方没有确认收到文件' });
        t.onAnswer = null;
        if (confirmed.ok) finishOutgoing(t, 'done');
        else finishOutgoing(t, 'failed', confirmed.reason || '对方未能保存文件');
    }

    /** 增量发送：逐块算摘要，和对方旧文件不同的块才发；最后附上每块摘要，供对方逐块核对 */
    async function sendDelta(t, have) {
        update(t, { state: 'sending', done: 0, resumed: 0 });
        const mine = [];
        let count = 0;
        let same = 0;
        const blocks = Math.max(1, Math.ceil(t.view.size / DELTA_BLOCK));
        for (let b = 0; b < blocks; b++) {
            if (t.held || t.heldByPeer) await waitResume(t);
            if (t.settled || closed) return;
            const start = b * DELTA_BLOCK;
            const len = Math.min(DELTA_BLOCK, t.view.size - start);
            const data = len > 0 ? await t.source.read(start, len) : new Uint8Array(0);
            if (!data || data.length !== len) throw new Error('读取文件失败');
            const hash = await blockHash(data);
            mine.push(hash);
            if (hash === have[b]) same += len;
            else {
                for (let off = 0; off < len; off += CHUNK_SIZE) {
                    const ch = channel();
                    if (!ch || ch.readyState !== 'open') throw new Error('连接已断开');
                    drainOwner = t;
                    await waitDrain(ch);
                    drainOwner = null;
                    if (t.settled) return;
                    ch.send(encodeChunk(t.id, (start + off) / CHUNK_SIZE, data.subarray(off, Math.min(len, off + CHUNK_SIZE))));
                    count += 1;
                }
            }
            t.view.done = start + len;
            t.view.saved = same; // 没重传的字节数（界面可显示“只传了改过的部分”）
            emit();
        }
        sendControl({ type: 'file-done', id: t.id, hashes: mine, count });
        const backlog = channel()?.bufferedAmount || 0;
        const confirmed = await waitAnswer(t, ACCEPT_TIMEOUT_MS + Math.ceil(backlog / 8192) * 1000 + 30000, { ok: false, reason: '对方没有确认收到文件' }); // 对方要核对整个文件：多等一会
        t.onAnswer = null;
        if (confirmed.ok) finishOutgoing(t, 'done');
        else {
            if (/增量/.test(confirmed.reason || '')) noDelta.add(`${t.view.name}|${t.view.size}`); // 校验失败：重试时整个传
            finishOutgoing(t, 'failed', confirmed.reason || '对方未能保存文件');
        }
    }

    // ---------- 接收 ----------
    async function onOffer(message) {
        const { id, name, size } = message;
        const purpose = message.purpose === undefined ? undefined : PURPOSES.has(message.purpose) ? message.purpose : null;
        if (purpose === null || (purpose === 'clipboard' && size > CLIPBOARD_IMAGE_MAX) || (purpose === 'clipboard-files' && size > CLIPBOARD_FILE_MAX) || (purpose === 'print' && (printTooBig(name, size) || !printable(name)))) {
            if (validId(id)) sendControl({ type: 'file-reject', id, reason: '不支持的传输' });
            return;
        }
        if (!validId(id) || typeof name !== 'string' || name.length > MAX_NAME_LENGTH || !Number.isSafeInteger(size) || size < 0 || transfers.has(id)) {
            if (validId(id) && !transfers.has(id)) sendControl({ type: 'file-reject', id, reason: '文件信息无效' });
            return;
        }
        const receiving = [...transfers.values()].filter((x) => x.view.dir === 'in' && !x.settled).length;
        if (receiving >= MAX_INCOMING) return sendControl({ type: 'file-reject', id, reason: '对方同时接收的文件过多，请稍后再发' });
        const rel = safeRelPath(message.rel);
        const key = typeof message.key === 'string' && message.key.length <= 80 ? message.key : '';
        const viewTag = typeof message.tag === 'string' && /^[\w-]{1,32}$/.test(message.tag) ? message.tag : undefined; // 文件夹下载 / 同步据此统计失败数
        const t = { id, purpose, settled: false, chain: Promise.resolve(), view: { id, dir: 'in', name: safeFileName(name), rel, size, done: 0, state: 'receiving', error: '', ...(viewTag ? { tag: viewTag } : {}) } };
        transfers.set(id, t);
        emit();
        let sink = null;
        try {
            const dir = typeof message.dir === 'string' && message.dir.length <= 1000 ? message.dir : undefined;
            const tag = typeof message.tag === 'string' && /^[\w-]{1,32}$/.test(message.tag) ? message.tag : undefined;
            const mtime = Number.isSafeInteger(message.mtime) && message.mtime > 0 ? message.mtime : undefined;
            const conflict = ['overwrite', 'rename', 'skip'].includes(message.conflict) ? message.conflict : undefined;
            sink = await openSink({ id, name: t.view.name, size, purpose, dir, rel, key, tag, mtime, conflict, canDelta: message.canDelta === true });
        } catch (error) {
            sink = null;
            t.view.error = error.message;
        }
        if (!sink && t.view.error === '已取消') {
            sendControl({ type: 'file-reject', id, reason: '对方已取消' });
            t.settled = true;
            transfers.delete(id); // 用户自己取消的下载：不在列表里显示失败
            return emit();
        }
        if (!sink) {
            const local = t.view.error || '未接收';
            sendControl({ type: 'file-reject', id, reason: t.view.error ? publicReason(t.view.error) : '对方未开放文件接收' });
            t.settled = true;
            return update(t, { state: 'failed', error: local });
        }
        if (t.settled || closed) {
            try {
                sink.abort();
            } catch {
                /* 忽略 */
            }
            return;
        }
        t.sink = sink;
        // 增量：接收方要覆盖的旧文件可复用，把旧文件的块摘要告诉对方，只收改过的块
        if (sink.delta && typeof sink.writeAt === 'function' && sink.delta.block === DELTA_BLOCK && validHashes(sink.delta.hashes, DELTA_MAX_BLOCKS)) {
            t.delta = true;
            t.receiver = createDeltaReceiver(size, sink);
            t.view.done = 0;
            armIdle(t);
            sendControl({ type: 'file-accept', id, delta: { block: DELTA_BLOCK, hashes: sink.delta.hashes } });
            return;
        }
        // 续传：接收方已有部分数据时从该位置继续（只接受块边界）
        const offset = Number.isSafeInteger(sink.offset) && sink.offset > 0 && sink.offset % CHUNK_SIZE === 0 && sink.offset <= size ? sink.offset : 0;
        t.receiver = createReceiver({ id, name: t.view.name, size }, (data) => sink.write(data), offset);
        t.view.done = offset;
        t.view.resumed = offset;
        armIdle(t);
        sendControl({ type: 'file-accept', id, ...(offset ? { offset } : {}) });
    }

    function armIdle(t) {
        clearTimeout(t.idle);
        if (t.held || t.heldByPeer) return; // 暂停中：不按“长时间没有数据”中止
        const armedAt = Date.now();
        t.idle = setTimeout(() => {
            // 页面在后台或刚被冻结过（定时器晚了很久才触发）：不是对方没发，是本机暂停了；重新计时
            if (globalThis.document?.hidden || Date.now() - armedAt > IDLE_TIMEOUT_MS + 5000) return armIdle(t);
            failIncoming(t, '传输超时：长时间没有收到数据', true, true);
        }, t.delta ? IDLE_TIMEOUT_MS * 5 : IDLE_TIMEOUT_MS); // 增量：对方要先读完、比对大段相同的内容才发数据，中间可能很久没有数据
    }

    function failIncoming(t, error, notify = true, keepPartial = false) {
        if (t.settled) return;
        t.settled = true;
        clearTimeout(t.idle);
        try {
            t.sink?.abort(keepPartial); // 网络中断时保留已收到的部分，下次可续传
        } catch {
            /* 忽略 */
        }
        if (notify) sendControl({ type: 'file-cancel', id: t.id, reason: error === '已取消' ? '对方已取消' : publicReason(error) });
        update(t, { state: error === '已取消' ? 'canceled' : 'failed', error });
    }

    function onChunk(buffer) {
        const chunk = decodeChunk(buffer);
        if (!chunk) return;
        const t = transfers.get(chunk.transferId);
        if (!t || t.view.dir !== 'in' || t.settled || !t.receiver) return;
        // 写入按顺序串行执行（写入函数可能是异步的）
        t.chain = t.chain.then(async () => {
            if (t.settled) return;
            const ok = await t.receiver.push(chunk).catch((error) => {
                failIncoming(t, error.message || '保存失败');
                return false;
            });
            if (!ok) return failIncoming(t, t.receiver.error || '数据错误');
            t.view.done = t.receiver.received;
            armIdle(t);
            emit();
            if (t.doneRequested && t.receiver.done) await finalize(t);
        });
    }

    // file-done 走 control 通道，可能早于最后几块数据到达：两者都到齐才收尾
    function onDone(t, message = {}) {
        if (!t.receiver) return;
        if (t.delta) {
            // 增量：对方说明发了几块、每块的摘要（收齐后逐块核对）
            const count = Number(message.count);
            if (!Number.isSafeInteger(count) || count < 0 || count > chunkCount(t.view.size) || !validHashes(message.hashes, DELTA_MAX_BLOCKS)) return failIncoming(t, '数据错误');
            t.deltaHashes = message.hashes;
            t.receiver.expect(count);
        }
        t.doneRequested = true;
        t.chain = t.chain.then(() => t.receiver.done && finalize(t));
    }

    async function finalize(t) {
        if (t.settled || t.finalizing) return;
        t.finalizing = true;
        try {
            const result = await t.sink.finish(t.delta ? { hashes: t.deltaHashes } : undefined);
            t.settled = true;
            clearTimeout(t.idle);
            t.sink = null;
            update(t, { state: 'done', done: t.view.size, result: result ?? null });
            if (t.purpose === 'clipboard') transfers.delete(t.id);
            sendControl({ type: 'file-accept', id: t.id, done: true });
        } catch (error) {
            failIncoming(t, error.message || '保存失败');
        }
    }

    function handleControl(message) {
        if (!FILE_TYPES.has(message.type)) return false;
        const t = transfers.get(message.id);
        const reason = typeof message.reason === 'string' ? message.reason.slice(0, 100) : '';
        if (message.type === 'file-offer') onOffer(message);
        else if (!t) return true;
        else if (message.type === 'file-accept' && t.view.dir === 'out') t.onAnswer?.({ ok: true, offset: Number.isSafeInteger(message.offset) ? message.offset : 0, ...(message.delta && typeof message.delta === 'object' ? { delta: message.delta } : {}) });
        else if (message.type === 'file-reject' && t.view.dir === 'out') t.onAnswer?.({ ok: false, reason });
        else if (message.type === 'file-done' && t.view.dir === 'in') onDone(t, message);
        else if (message.type === 'file-hold') onHold(t, message);
        else if (message.type === 'file-cancel') {
            if (t.view.dir === 'out') {
                const why = reason || '对方已取消';
                if (t.onAnswer) t.onAnswer({ ok: false, reason: why });
                finishOutgoing(t, why === '对方已取消' ? 'canceled' : 'failed', why);
            } else if (message.paused === true) failIncoming(t, '对方暂停了发送', false, true); // 暂停：保留已收到的部分，继续时续传
            else failIncoming(t, reason || '对方已取消', false, message.keep === true);
        }
        return true;
    }

    function cancel(id, opts = {}) {
        const t = transfers.get(id);
        if (!t || t.settled) return;
        const reason = opts.reason || '已取消';
        if (t.view.dir === 'out') {
            sendControl({ type: 'file-cancel', id, reason: opts.reason || '对方已取消', ...(opts.keep ? { keep: true } : {}) });
            t.onAnswer?.({ ok: false, reason });
            finishOutgoing(t, 'canceled', reason);
        } else failIncoming(t, reason, true, Boolean(opts.keep));
    }

    // ---------- 原地暂停 / 继续（双方都可以，收发两个方向都行；连接与文件句柄保留，暂停期间不超时） ----------
    function applyHold(t) {
        const on = Boolean(t.held || t.heldByPeer);
        update(t, { held: Boolean(t.held), peerHeld: Boolean(t.heldByPeer) });
        if (t.view.dir === 'out') t.resume?.();
        else if (!on) armIdle(t);
        else clearTimeout(t.idle);
    }
    function onHold(t, message) {
        if (t.settled) return;
        if (message.ack === true) {
            // 对方确认了我的暂停 / 继续请求（只认与当前状态一致的确认：快速连点时旧确认不能清掉新请求的超时）
            if (message.on === Boolean(t.held)) clearTimeout(t.holdTimer);
            return;
        }
        t.heldByPeer = message.on === true;
        sendControl({ type: 'file-hold', id: t.id, on: t.heldByPeer, ack: true });
        applyHold(t);
    }
    /** 暂停 / 继续一个进行中的传输。返回 false：不能暂停（已结束） */
    function hold(id, on) {
        const t = transfers.get(id);
        if (!t || t.settled || !['sending', 'receiving', 'waiting', 'queued'].includes(t.view.state)) return false;
        t.held = Boolean(on);
        applyHold(t);
        if (!t.held && t.parked) {
            t.parked = false;
            queue.push(t);
            pump();
        }
        if (t.view.dir === 'in' || t.view.state === 'sending') {
            sendControl({ type: 'file-hold', id, on: t.held });
            // 旧版本不认识这条消息、不会确认：接收方暂停靠对方停发，做不到；发送方暂停时旧版接收端 60 秒后会判超时失败。都恢复原状并提示
            clearTimeout(t.holdTimer);
            if (t.held) {
                t.holdTimer = setTimeout(() => {
                    if (t.settled || !t.held) return;
                    t.held = false;
                    applyHold(t);
                    sendControl({ type: 'file-hold', id, on: false }); // 确认晚到时对方可能已经停发：明确告诉它继续，两端状态一致
                    update(t, { error: t.view.dir === 'in' ? '对方版本较旧，不支持暂停接收（请对方更新 uRemote）' : '对方版本较旧，不支持原地暂停（请对方更新 uRemote）' });
                }, HOLD_ACK_MS + Math.ceil((channel()?.bufferedAmount || 0) / 32768) * 1000);
            }
        }
        return true;
    }

    /** 暂停发送：对方保留已收到的部分，之后重新发送同一文件会从断点继续 */
    function pause(id) {
        const t = transfers.get(id);
        if (!t || t.settled || t.view.dir !== 'out') return;
        sendControl({ type: 'file-cancel', id, paused: true, reason: '对方暂停了发送' });
        t.onAnswer?.({ ok: false, reason: '已暂停' });
        finishOutgoing(t, 'paused', '已暂停');
    }

    /** 连接结束：未完成的传输全部标记失败并清理临时文件 */
    function close() {
        clearTimeout(emitTimer);
        emitTimer = null;
        closed = true;
        for (const t of transfers.values()) {
            if (t.settled) continue;
            if (t.view.dir === 'out') {
                t.onAnswer?.({ ok: false, reason: '连接已断开' });
                finishOutgoing(t, 'failed', '连接已断开');
            } else failIncoming(t, '连接已断开', false, true);
        }
        emitNow(); // 最终状态同步推送（大文件夹时状态更新走节流，关闭后调用方马上要读取历史），之后不留定时器
    }

    function clearFinished() {
        for (const [id, t] of transfers) if (t.settled) transfers.delete(id);
        emit();
    }

    /** 移除一条已结束的记录（重试后去掉旧的那条） */
    function forget(id) {
        const t = transfers.get(id);
        if (t && t.settled) {
            transfers.delete(id);
            emit();
        }
    }
    /** 有正在进行的传输（被控端据此不按空闲断开） */
    const busy = () => [...transfers.values()].some((t) => !t.settled);
    const active = () => [...transfers.values()].filter((t) => !t.settled).length;
    /** 取消所有进行中的传输（被控端按“暂停操作”时用） */
    /** 全部中止；keep：保留对方已收到的部分（之后重新发送可续传），如被控端暂停操作 */
    const cancelAll = (opts = {}) => {
        for (const t of [...transfers.values()]) if (!t.settled) cancel(t.id, opts);
    };
    return { send, handleControl, onChunk, cancel, pause, hold, close, clearFinished, forget, busy, active, cancelAll };
}

/** 续传标识：同名、同大小、同修改时间视为同一个文件 */
export function resumeKey(name, size, mtime) {
    let hash = 0;
    for (const ch of String(name)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    return `${size}-${Math.round(Number(mtime) || 0)}-${hash.toString(36)}`;
}

/** 浏览器 File / Blob 作为发送源；rel 为文件夹传输时的相对子目录 */
export function blobSource(file, rel = '') {
    const relPath = rel || (file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(0, -1).join('/') : '');
    return {
        name: file.name || '未命名文件',
        size: file.size,
        rel: relPath,
        key: file.lastModified ? resumeKey(file.name, file.size, file.lastModified) : undefined,
        read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer())
    };
}

/** 网页端接收的单文件上限：文件先放在内存里，手机内存紧张，限制更低 */
export function downloadLimit() {
    const mobile = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    return mobile ? 512 * 1024 * 1024 : 2 * 1024 * 1024 * 1024;
}

/** 浏览器内存接收：完成后生成 Blob 并触发下载（网页端用） */
export function downloadSink({ name, size }) {
    const limit = downloadLimit();
    if (size > limit) throw new Error(`网页端单个文件最大 ${formatBytes(limit)}，更大的文件请用插件接收`);
    // 每攒 32MB 先合成一个 Blob（浏览器可把大 Blob 放到磁盘），最后再拼起来：拼 Blob 不复制数据，峰值内存不再是文件的两倍
    let parts = [];
    let buffered = 0;
    const blobs = [];
    return {
        write(data) {
            parts.push(data.slice());
            buffered += data.length;
            if (buffered >= 32 * 1024 * 1024) {
                blobs.push(new Blob(parts));
                parts = [];
                buffered = 0;
            }
        },
        finish() {
            const blob = new Blob([...blobs, ...parts]);
            parts = [];
            blobs.length = 0;
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            a.rel = 'noopener';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 600000); // iPhone 弹出保存提示后用户可能过一会儿才点：留 10 分钟
            return { downloaded: true };
        },
        abort() {
            parts = [];
            blobs.length = 0;
        }
    };
}

export function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
