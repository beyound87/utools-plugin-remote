'use strict';

// 局域网发现：UDP 组播广播本机设备码与名称，同时收集同一局域网内其他 uRemote 设备。
// 只用于在界面上列出“附近的设备”，连接仍走正常的密码验证，不因“在局域网内”放宽任何安全要求。
const dgram = require('dgram');
const os = require('os');

const GROUP = '239.255.77.77';
const PORT = 47877;
const ANNOUNCE_MS = 15000; // 平时 15 秒公告一次（省电省网）；发现新设备时立刻回应一次，对方不用等
const MAX_PACKET = 512;

function ipv4Interfaces() {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) {
        for (const item of list || []) {
            if (item.family === 'IPv4' && !item.internal) out.push(item.address);
        }
    }
    return out;
}

/**
 * @param {{code: string, name: string}} self 本机信息（可通过返回值的 update 修改）
 * @param {(peer: {code: string, name: string, address: string}) => void} onPeer
 * @param {(error: string) => void} [onError]
 * @param {{loopback?: boolean}} [testOptions] 仅测试用：接收本机发出的公告
 */
function startLan(self, onPeer, onError, testOptions = {}) {
    let info = { code: String(self.code || ''), name: String(self.name || '').slice(0, 40), direct: Number(self.direct) || 0 };
    let socket = null;
    let timer = null;
    const heard = new Map(); // 设备码 → 最近一次听到它的时间
    let lastReply = 0;
    let stopped = false;
    let joined = [];

    function joinGroups() {
        const addresses = ipv4Interfaces();
        for (const address of addresses) {
            if (joined.includes(address)) continue;
            try {
                socket.addMembership(GROUP, address);
                joined.push(address);
            } catch {
                /* 该网卡不支持组播 */
            }
        }
        return addresses;
    }

    function announce() {
        if (stopped || !socket || !/^\d{9}$/.test(info.code)) return;
        const packet = Buffer.from(JSON.stringify({ app: 'uremote', v: 1, code: info.code, name: info.name, ...(info.direct ? { direct: info.direct } : {}) }));
        // 每块网卡各发一次，多网卡（有线 + 无线 + 虚拟网卡）时都能被发现。
        // 发送是异步的：必须等上一块网卡发完再切换出口网卡，否则会全部从最后一块网卡发出
        const addresses = joinGroups();
        const next = (index) => {
            if (index >= addresses.length || stopped || !socket) return;
            try {
                socket.setMulticastInterface(addresses[index]);
                socket.send(packet, PORT, GROUP, () => next(index + 1)); // 单次失败（网卡断开、VPN 网卡）忽略，继续下一块
            } catch {
                next(index + 1);
            }
        };
        next(0);
    }

    let retryTimer = null;
    const friendly = (error) =>
        error && (error.code === 'EACCES' || error.code === 'EADDRINUSE')
            ? '局域网发现端口被占用（可能同时运行了两份 uRemote，或刚重新打开插件），会自动重试'
            : (error && error.message) || '局域网发现未能启动';
    function retryLater(error) {
        if (onError) onError(friendly(error));
        try {
            socket && socket.close();
        } catch {
            /* 已关闭 */
        }
        socket = null;
        joined = [];
        clearInterval(timer);
        if (!stopped) retryTimer = setTimeout(open, 15000);
    }

    function open() {
    if (stopped) return;
    try {
        socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        let bound = false;
        socket.on('error', (error) => (bound ? onError && onError(friendly(error)) : retryLater(error)));
        socket.on('message', (buffer, remote) => {
            if (buffer.length > MAX_PACKET) return;
            let data;
            try {
                data = JSON.parse(buffer.toString('utf8'));
            } catch {
                return;
            }
            if (!data || data.app !== 'uremote' || data.v !== 1 || !/^\d{9}$/.test(data.code) || data.code === info.code) return;
            const name = typeof data.name === 'string' ? data.name.replace(/[\u0000-\u001f]/g, '').slice(0, 40) : '';
            const direct = Number.isInteger(data.direct) && data.direct > 1024 && data.direct < 65536 ? data.direct : 0;
            onPeer({ code: data.code, name, address: remote.address, direct });
            // 新出现（或很久没见）的设备：马上回应一次公告，双方几乎同时互相看到（每 2 秒最多一次）
            const last = heard.get(data.code) || 0;
            heard.set(data.code, Date.now());
            if (heard.size > 100) heard.delete(heard.keys().next().value);
            if (Date.now() - last > ANNOUNCE_MS * 2 && Date.now() - lastReply > 2000) {
                lastReply = Date.now();
                announce();
            }
        });
        socket.bind(PORT, () => {
            bound = true;
            if (onError) onError(''); // 清除之前的报错
            try {
                socket.setMulticastTTL(1); // 只在本网段内传播
                socket.setMulticastLoopback(Boolean(testOptions.loopback));
            } catch {
                /* 忽略 */
            }
            announce();
            timer = setInterval(announce, ANNOUNCE_MS);
        });
    } catch (error) {
        retryLater(error);
    }
    }
    open();

    return {
        update(next) {
            info = { code: String(next.code || ''), name: String(next.name || '').slice(0, 40), direct: Number(next.direct) || 0 };
            announce();
        },
        stop() {
            stopped = true;
            clearInterval(timer);
            clearTimeout(retryTimer);
            try {
                socket && socket.close();
            } catch {
                /* 已关闭 */
            }
            socket = null;
        }
    };
}

module.exports = { startLan, PORT, GROUP };
