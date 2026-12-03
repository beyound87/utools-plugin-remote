// 端口映射：把一条 WebRTC 数据通道与一个 TCP 连接双向接通（两端共用）
const CHUNK = 16 * 1024;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;

/**
 * @param {RTCDataChannel} channel 已打开或即将打开的数据通道
 * @param {{watch: Function, write: Function, pause: Function, resume: Function, close: Function}} tcp 本机 TCP 接口（按编号操作）
 * @param {number} id TCP 连接编号
 * @param {{onConnect?: Function, onClose?: Function}} [hooks]
 */
export function pipeTunnel(channel, tcp, id, hooks = {}) {
    let done = false;
    channel.binaryType = 'arraybuffer';
    const finish = () => {
        if (done) return;
        done = true;
        tcp.close(id);
        try {
            channel.close();
        } catch {
            /* 已关闭 */
        }
        hooks.onClose?.();
    };
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.onbufferedamountlow = () => tcp.resume(id);
    tcp.watch(id, {
        onData(data) {
            if (channel.readyState !== 'open') return;
            for (let i = 0; i < data.length; i += CHUNK) channel.send(data.subarray(i, i + CHUNK));
            hooks.onBytes?.(data.length, 0);
            // 对方读得慢：暂停读取本地 TCP，等通道缓冲降下来再继续
            if (channel.bufferedAmount > HIGH_WATER) tcp.pause(id);
        },
        onClose: finish,
        onConnect: hooks.onConnect
    });
    channel.onmessage = (event) => {
        if (!(event.data instanceof ArrayBuffer)) return;
        hooks.onBytes?.(0, event.data.byteLength);
        if (tcp.write(id, new Uint8Array(event.data)) < 0) finish();
    };
    channel.onclose = finish;
    channel.onerror = finish;
    if (channel.readyState === 'open') tcp.resume(id);
    else channel.onopen = () => tcp.resume(id);
    return { close: finish };
}

/** 端口映射规则校验（控制端添加时用） */
export function validTunnel({ localPort, host, port }) {
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) return '本机端口应在 1~65535 之间';
    if (!Number.isInteger(port) || port < 1 || port > 65535) return '对方端口应在 1~65535 之间';
    if (typeof host !== 'string' || !/^[A-Za-z0-9.:\-[\]_]{1,253}$/.test(host)) return '目标地址无效（例如 127.0.0.1 或 192.168.1.10）';
    return '';
}
