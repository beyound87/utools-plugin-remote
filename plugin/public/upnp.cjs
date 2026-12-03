'use strict';

// 路由器端口映射（UPnP IGD）：被控端为 WebRTC 使用的本地 UDP 端口在家用路由器上开一个映射，
// 让处在严格网络（对称型 NAT）的控制端也能直连，减少走中继。
// - 只与局域网内的路由器通信（发现结果必须是内网地址）
// - 路由器的外网地址本身是内网 / 运营商级 NAT 地址时，映射没有意义，直接放弃
// - 映射有 1 小时租期，远程结束时删除
const dgram = require('dgram');
const http = require('http');
const os = require('os');

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const SEARCH_TARGETS = ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', 'urn:schemas-upnp-org:device:InternetGatewayDevice:2'];
const SERVICE_TYPES = ['urn:schemas-upnp-org:service:WANIPConnection:2', 'urn:schemas-upnp-org:service:WANIPConnection:1', 'urn:schemas-upnp-org:service:WANPPPConnection:1'];
const LEASE_SECONDS = 3600;

function isPrivate(ip) {
    return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.)/.test(ip);
}

function discover(timeoutMs = 2500) {
    return new Promise((resolve) => {
        const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        let done = false;
        const finish = (value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                socket.close();
            } catch {
                /* 已关闭 */
            }
            resolve(value);
        };
        const timer = setTimeout(() => finish(null), timeoutMs);
        socket.on('error', () => finish(null));
        socket.on('message', (buffer, rinfo) => {
            const match = /^location:\s*(\S+)/im.exec(buffer.toString('utf8'));
            if (!match) return;
            try {
                const url = new URL(match[1]);
                // 只认路由器自己的描述地址：必须与回应来源是同一主机、且不是本机回环（防止局域网内别的主机借此让本机请求任意内网地址）
                if (url.protocol === 'http:' && isPrivate(url.hostname) && url.hostname === rinfo?.address && !/^(127\.|0\.|169\.254\.)/.test(url.hostname)) finish(url);
            } catch {
                /* 忽略畸形回应 */
            }
        });
        socket.bind(() => {
            for (const st of SEARCH_TARGETS) {
                const msg = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_ADDR}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
                socket.send(msg, SSDP_PORT, SSDP_ADDR, () => {});
            }
        });
    });
}

function request(url, { method = 'GET', headers = {}, body = '' } = {}, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method, headers: { ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) }, timeout: timeoutMs }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                data += chunk;
                if (data.length > 256 * 1024) req.destroy(new Error('response too large'));
            });
            res.on('end', () => resolve({ status: res.statusCode, body: data }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

/** 从设备描述中找到 WAN 连接服务的控制地址 */
function findService(xml, location) {
    for (const type of SERVICE_TYPES) {
        const index = xml.indexOf(`<serviceType>${type}</serviceType>`);
        if (index < 0) continue;
        const block = xml.slice(index, xml.indexOf('</service>', index));
        const control = /<controlURL>([^<]+)<\/controlURL>/.exec(block);
        if (!control) continue;
        const base = /<URLBase>([^<]+)<\/URLBase>/.exec(xml);
        const url = new URL(control[1].trim(), base ? base[1].trim() : location);
        if (url.hostname !== new URL(location).hostname) continue; // 控制地址必须仍是路由器本身
        return { type, url };
    }
    return null;
}

async function soap(service, action, args = {}) {
    const params = Object.entries(args).map(([k, v]) => `<${k}>${String(v).replace(/[<&>]/g, '')}</${k}>`).join('');
    const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${service.type}">${params}</u:${action}></s:Body></s:Envelope>`;
    const res = await request(service.url, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${service.type}#${action}"` }, body });
    if (res.status !== 200) {
        const code = (/<errorCode>(\d+)</.exec(res.body || '') || [])[1] || '';
        throw Object.assign(new Error(`UPnP ${action} 失败（${res.status}${code ? ' / ' + code : ''}）`), { upnpCode: code });
    }
    return res.body;
}

/** 与路由器同一网段的本机地址（作为映射的内部地址） */
function localAddressFor(gateway) {
    const g = gateway.split('.').map(Number);
    for (const list of Object.values(os.networkInterfaces())) {
        for (const item of list || []) {
            if (item.family !== 'IPv4' || item.internal) continue;
            const a = item.address.split('.').map(Number);
            const m = item.netmask.split('.').map(Number);
            if (a.every((v, i) => (v & m[i]) === (g[i] & m[i]))) return item.address;
        }
    }
    return null;
}

let state = null; // { service, externalIp, internalIp } | { unusable: 原因 }
let lastGood = null; // 最近一次可用的路由器信息：重新发现偶尔失败时，续租和删除映射仍用它（否则映射续不上、也删不掉）
let preparing = null;
const mapped = new Set();

/** 发现路由器并检查是否可用（结果缓存 10 分钟） */
function prepare() {
    if (state && Date.now() - state.at < 10 * 60 * 1000) return Promise.resolve(state);
    if (preparing) return preparing;
    preparing = (async () => {
        try {
            const location = await discover();
            if (!location) return (state = { unusable: '局域网内没有发现支持 UPnP 的路由器', at: Date.now() });
            const desc = await request(location);
            const service = findService(desc.body, location);
            if (!service) return (state = { unusable: '路由器不支持端口映射', at: Date.now() });
            const ipXml = await soap(service, 'GetExternalIPAddress');
            const externalIp = (/<NewExternalIPAddress>([^<]*)</.exec(ipXml) || [])[1] || '';
            if (!/^\d+\.\d+\.\d+\.\d+$/.test(externalIp) || isPrivate(externalIp)) return (state = { unusable: '宽带没有公网地址（运营商级 NAT），端口映射无效', externalIp, at: Date.now() });
            const internalIp = localAddressFor(location.hostname);
            if (!internalIp) return (state = { unusable: '找不到与路由器同网段的本机地址', at: Date.now() });
            return (state = lastGood = { service, externalIp, internalIp, at: Date.now() });
        } catch (error) {
            return (state = { unusable: `端口映射不可用：${error.message}`, at: Date.now() });
        } finally {
            preparing = null;
        }
    })();
    return preparing;
}

let leaseZero = false; // 部分路由器只接受永久映射（错误 725）：之后都用 0
function addMapping(info, port) {
    const args = (lease) => ({ NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'UDP', NewInternalPort: port, NewInternalClient: info.internalIp, NewEnabled: 1, NewPortMappingDescription: 'uRemote', NewLeaseDuration: lease });
    return soap(info.service, 'AddPortMapping', args(leaseZero ? 0 : LEASE_SECONDS)).catch((error) => {
        if (error.upnpCode !== '725' || leaseZero) throw error;
        leaseZero = true;
        return soap(info.service, 'AddPortMapping', args(0));
    });
}
// 映射有 1 小时租期：远程超过 1 小时时每 25 分钟续一次，否则之后的线路恢复、直连升级都会失效
let renewTimer = null;
function scheduleRenew() {
    if (renewTimer || leaseZero) return;
    renewTimer = setInterval(() => {
        if (!mapped.size || !lastGood) return void (clearInterval(renewTimer), (renewTimer = null));
        for (const port of mapped) addMapping(lastGood, port).catch(() => {});
    }, 25 * 60 * 1000);
}

/**
 * 为本地 UDP 端口开映射；成功返回外网地址。
 * address：该端口所属的本机地址（看得到时）——不是与路由器同网段的网卡（虚拟机、VPN 网卡）就不映射
 */
async function map(port, address = '') {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    const info = await prepare();
    if (!info.service) return null;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(address) && address !== info.internalIp) return null;
    if (address.includes(':')) return null; // IPv6 本来就不需要端口映射
    pending.add(port);
    try {
        await addMapping(info, port);
    } finally {
        pending.delete(port);
    }
    mapped.add(port);
    if (cancelled.delete(port)) {
        await unmap(port); // 映射期间会话已结束：立即撤销，不留无人跟踪、被一直续租的映射
        return null;
    }
    scheduleRenew();
    return info.externalIp;
}

const pending = new Set(); // 正在映射的端口
const cancelled = new Set(); // 映射完成前就要求撤销的端口
async function unmap(port) {
    if (pending.has(port)) return void cancelled.add(port);
    if (!mapped.has(port) || !lastGood) return;
    mapped.delete(port);
    await soap(lastGood.service, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'UDP' }).catch(() => {});
}

async function unmapAll() {
    await Promise.all([...mapped].map((port) => unmap(port)));
}

/** 只读状态（诊断用） */
async function status() {
    const info = await prepare();
    return info.service ? { usable: true, externalIp: info.externalIp } : { usable: false, reason: info.unusable };
}

module.exports = { prepare, map, unmap, unmapAll, status, isPrivate };
