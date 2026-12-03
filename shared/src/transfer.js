// 文件分块传输（数据通道 file 专用）：
// 二进制块格式 = 4 字节传输 ID + 4 字节序号 + 数据；控制信息（file-offer 等）走 control 通道。
// 接收端严格校验：序号连续、总大小一致、文件名不含路径，任何异常即中止该传输。

export const CHUNK_SIZE = 64 * 1024;
const HEADER = 8;
const MAX_NAME = 200;

/**
 * 文件夹传输的相对路径：按 / 分段逐段清理，去掉 . 与 ..，最多 12 层、1000 字符（遍历最深 8 层再加根目录名，留足余量，
 * 不会把深层文件静默压到上一层）；超出时返回空串（放在根目录）
 */
export function safeRelPath(rel) {
    const segments = String(rel ?? '')
        .split(/[\\/]+/)
        .map((s) => s.trim())
        .filter((s) => s && s !== '.' && s !== '..')
        .map((s) => safeFileName(s));
    const joined = segments.join('/');
    return segments.length > 12 || joined.length > 1000 ? '' : joined;
}

/** 清理文件名：去掉路径与控制字符，保留扩展名；空名用默认名 */
export function safeFileName(name) {
    let value = String(name ?? '').split(/[\\/]/).pop() || '';
    value = value.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/[. ]+$/, '').trim(); // 与接收端一致：Windows 会去掉结尾的点和空格
    if (/^\.+$/.test(value)) value = '_'; // 只拦 . 和 ..；.env、.gitignore 保留原名（登录脚本等危险点文件由接收端写入保护拦截）
    // Windows 保留名
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(value)) value = `_${value}`;
    // 长度上限：200 个字符且 UTF-8 不超过 200 字节（与接收端一致，留出临时文件后缀的位置）；按完整字符截断，不劈开 emoji
    if (value.length > MAX_NAME || new TextEncoder().encode(value).length > 200) {
        const dot = value.lastIndexOf('.');
        const ext = dot > 0 && value.length - dot <= 16 ? value.slice(dot) : '';
        let base = '';
        let bytes = new TextEncoder().encode(ext).length;
        for (const ch of value.slice(0, value.length - ext.length)) {
            const b = new TextEncoder().encode(ch).length;
            if (bytes + b > 200 || base.length + ch.length + ext.length > MAX_NAME) break;
            base += ch;
            bytes += b;
        }
        value = base + ext;
    }
    return value || '未命名文件';
}

export function encodeChunk(transferId, seq, data) {
    const out = new Uint8Array(HEADER + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, transferId >>> 0);
    view.setUint32(4, seq >>> 0);
    out.set(data, HEADER);
    return out;
}

export function decodeChunk(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.length < HEADER) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { transferId: view.getUint32(0), seq: view.getUint32(4), data: bytes.subarray(HEADER) };
}

export function chunkCount(size) {
    return Math.max(1, Math.ceil(size / CHUNK_SIZE));
}

/**
 * 接收端状态机：按顺序接收块，交给 write（例如写文件流）。
 * @param {{id: number, name: string, size: number}} offer
 * @param {(data: Uint8Array) => void | Promise<void>} write
 */
export function createReceiver(offer, write, startOffset = 0) {
    if (!Number.isSafeInteger(offer.size) || offer.size < 0) throw new Error('文件大小无效');
    if (!Number.isSafeInteger(startOffset) || startOffset < 0 || startOffset % CHUNK_SIZE !== 0 || startOffset > offer.size) throw new Error('续传位置无效');
    // 续传：已收到 startOffset 字节，从对应的块继续
    let expectedSeq = startOffset / CHUNK_SIZE;
    let received = startOffset;
    let failed = null;
    const total = chunkCount(offer.size);
    return {
        name: safeFileName(offer.name),
        get received() {
            return received;
        },
        get done() {
            return !failed && expectedSeq === total && received === offer.size;
        },
        get error() {
            return failed;
        },
        async push(chunk) {
            if (failed) return false;
            if (chunk.transferId !== offer.id) return false;
            if (chunk.seq !== expectedSeq) {
                failed = '数据块顺序错误';
                return false;
            }
            const last = chunk.seq === total - 1;
            const expectedLength = last ? offer.size - CHUNK_SIZE * (total - 1) : CHUNK_SIZE;
            if (chunk.data.length !== expectedLength) {
                failed = '数据块大小不一致';
                return false;
            }
            await write(chunk.data);
            received += chunk.data.length;
            expectedSeq += 1;
            return true;
        }
    };
}
