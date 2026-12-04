'use strict';

/**
 * 打洞测试（只测量，不承载画面）：浏览器内置的打洞在已有中继时每条线路很久才试一次，严格网络之间几乎打不通。
 * 这里用系统 UDP 自己打：开多个端口，查出各自的公网映射，再按“端口顺序递增”的规律高频往对方的预测端口发探测包。
 * 一方收到对方的探测包就回应答，另一方收到应答即算打通。两端都跑同一套逻辑（对方信息经远程的加密控制通道交换）。
 */
const dgram = require('dgram');
const dns = require('dns').promises;
const crypto = require('crypto');

const STUN_CN = ['stun.chat.bilibili.com', 3478]; // 国内出口
const STUN_INTL = ['stun.cloudflare.com', 3478]; // 多线网络的另一个出口
const MAGIC = Buffer.from([0x21, 0x12, 0xa4, 0x42]);
const PROBE = Buffer.from('URP1');
const ACK = Buffer.from('URA1');

function stunRequest() {
    return Buffer.concat([Buffer.from([0, 1, 0, 0]), MAGIC, crypto.randomBytes(12)]);
}
function parseStun(msg) {
    if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0101) return null;
    let p = 20;
    while (p + 4 <= msg.length) {
        const type = msg.readUInt16BE(p);
        const len = msg.readUInt16BE(p + 2);
        if ((type === 0x20 || type === 0x01) && len >= 8 && msg[p + 5] === 1) {
            let port = msg.readUInt16BE(p + 6);
            let ip = [...msg.subarray(p + 8, p + 12)];
            if (type === 0x20) {
                port ^= 0x2112;
                ip = ip.map((b, i) => b ^ MAGIC[i]);
            }
            return { ip: ip.join('.'), port };
        }
        p += 4 + len + ((4 - (len % 4)) % 4);
    }
    return null;
}

let allowPrivate = false; // 仅本机自测用
const net = require('net');
const isPublicV4 = (ip) =>
    typeof ip === 'string' &&
    net.isIPv4(ip) &&
    !ip.split('.').some((p) => p.length > 1 && p.startsWith('0')) && // 不接受带前导 0 的写法（可能被当成八进制）
    (allowPrivate || !/^(22[4-9]|2[3-5]\d)\./.test(ip)) && // 组播、保留、广播
    (allowPrivate || !/^(192\.0\.0\.|198\.1[89]\.)/.test(ip)) &&
    (allowPrivate || (/^\d+\.\d+\.\d+\.\d+$/.test(ip) && !/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)));

/**
 * @param {{ sockets?: number }} [opts]
 */
function createPuncher(opts = {}) {
    const count = Math.min(48, Math.max(1, opts.sockets || 24));
    const nonce = crypto.randomBytes(8);
    const socks = [];
    let peerNonce = null;
    let done = null; // { ms, via }
    let startAt = 0;
    let onDone = null;
    let timers = [];

    function onMessage(sock, msg, rinfo) {
        if (msg.length === 20 + 4 && msg.subarray(0, 4).equals(PROBE) && peerNonce && msg.subarray(4, 12).equals(peerNonce)) {
            // 对方的探测包到了：回应答（对方据此确认双向都通）
            sock.send(Buffer.concat([ACK, nonce, peerNonce, Buffer.alloc(4)]), rinfo.port, rinfo.address);
            finish(sock, rinfo, 'in');
        } else if (msg.length === 24 && msg.subarray(0, 4).equals(ACK) && peerNonce && msg.subarray(4, 12).equals(peerNonce) && msg.subarray(12, 20).equals(nonce)) {
            finish(sock, rinfo, 'ack');
        } else if (sock.stunWaiter) {
            const r = parseStun(msg);
            if (r) sock.stunWaiter(r);
        }
    }
    function finish(sock, rinfo, how) {
        if (done || !startAt) return;
        done = { ms: Date.now() - startAt, how, localPort: sock.address().port, remote: `${rinfo.address}:${rinfo.port}` };
        onDone?.(done);
    }
    const resolved = new Map();
    function resolve(host) {
        if (!resolved.has(host)) resolved.set(host, Promise.race([dns.lookup(host, { family: 4 }).then((r) => r.address), new Promise((r) => setTimeout(() => r(null), 2000))]).catch(() => null));
        return resolved.get(host);
    }
    async function stun(sock, [host, port], timeout = 1500) {
        const address = await resolve(host);
        if (!address) return null;
        return new Promise((resolve) => {
            const timer = setTimeout(() => ((sock.stunWaiter = null), resolve(null)), timeout);
            sock.stunWaiter = (r) => (clearTimeout(timer), (sock.stunWaiter = null), resolve(r));
            sock.send(stunRequest(), port, address);
        });
    }

    return {
        nonce: nonce.toString('hex'),
        /** 开端口并查出公网映射：返回给对方的信息 */
        async prepare() {
            for (let i = 0; i < count; i++) {
                const s = dgram.createSocket('udp4');
                s.on('message', (m, r) => onMessage(s, m, r));
                s.on('error', () => {});
                await new Promise((r) => s.bind(0, r));
                socks.push(s);
            }
            const mapped = [];
            // 国内 STUN 偶尔不响应（实测有一次只查到了另一个出口）：第一个端口查不到就全部改用另一台
            let server = STUN_CN;
            if (await resolve(server[0])) {
                let first = await stun(socks[0], server).catch(() => null);
                if (!first) {
                    server = STUN_INTL;
                    first = await stun(socks[0], server).catch(() => null);
                }
                if (first && isPublicV4(first.ip)) mapped.push(first);
                // 其余端口同时查（以前逐个查，STUN 偶尔丢包时累计要等二三十秒，对方等不及就判“没有响应”）；
                // 并发查到的端口仍落在同一段里，预测按范围扫，不受先后顺序影响
                const rest = await Promise.all(socks.slice(1).map((s) => stun(s, server).catch(() => null)));
                for (const r of rest) if (r && isPublicV4(r.ip)) mapped.push(r);
                // 多线网络：另一个端口查另一个出口
                const other = await stun(socks[socks.length - 1], server === STUN_CN ? STUN_INTL : STUN_CN).catch(() => null);
                if (other && isPublicV4(other.ip)) mapped.push(other);
            }
            return { nonce: nonce.toString('hex'), mapped: mapped.slice(0, 64), ...(allowPrivate ? { local: socks.map((x) => ({ ip: '127.0.0.1', port: x.address().port })) } : {}) };
        },
        /**
         * 开始互相探测，durationMs 内打通返回 { ms, how, localPort, remote }，否则 null
         * @param {{ nonce: string, mapped: {ip: string, port: number}[] }} peer
         */
        start(peer, durationMs = 10000) {
            if (!peer || typeof peer.nonce !== 'string' || !/^[0-9a-f]{16}$/.test(peer.nonce)) return Promise.resolve(null);
            peerNonce = Buffer.from(peer.nonce, 'hex');
            // 对方最多 2 个出口 IP、64 个端口；扫描目标最多 600 个（约 0.5 秒扫一轮）
            const ips = [];
            const endpoints = (Array.isArray(peer.mapped) ? peer.mapped : [])
                .filter((e) => e && isPublicV4(e.ip) && Number.isInteger(e.port) && e.port > 0 && e.port < 65536)
                .filter((e) => ips.includes(e.ip) || (ips.length < 2 && ips.push(e.ip)))
                .slice(0, 64);
            if (!endpoints.length || !socks.length) return Promise.resolve(null);
            // 预测端口：对方每个出口 IP 上，已见到的端口及其后（对方的端口按顺序分配：开完端口再往外发，会落在已见端口之后）
            const byIp = new Map();
            for (const e of endpoints) byIp.set(e.ip, [...(byIp.get(e.ip) || []), e.port]);
            const predicted = [];
            for (const [ip, ports] of byIp) {
                // 同一 IP 可能有几组端口池（相差很远）：每组各扫“已见范围 + 之后 64 个”
                const sorted = [...new Set(ports)].sort((a, b) => a - b);
                let lo = sorted[0];
                for (let i = 0; i < sorted.length; i++) {
                    if (i === sorted.length - 1 || sorted[i + 1] - sorted[i] > 256) {
                        // 先扫已见端口之后的 256 个（新开的端口最可能在这里），再扫之前的 256 个和已见范围（端口池会回绕、跳段）；总数最多 1600
                        const hi = sorted[i];
                        for (let p = hi + 1; p <= Math.min(65535, hi + 256) && predicted.length < 1600; p++) predicted.push([ip, p]);
                        for (let p = lo - 1; p >= Math.max(1, lo - 256) && predicted.length < 1600; p--) predicted.push([ip, p]);
                        for (let p = lo; p <= hi && predicted.length < 1600; p++) predicted.push([ip, p]);
                        lo = sorted[i + 1];
                    }
                }
            }
            const probe = Buffer.concat([PROBE, nonce, Buffer.alloc(12)]);
            startAt = Date.now();
            return new Promise((resolve) => {
                const stop = (result) => {
                    for (const t of timers) clearInterval(t), clearTimeout(t);
                    timers = [];
                    resolve(result);
                };
                onDone = (r) => setTimeout(() => stop(r), 300); // 稍等一下，让应答也送到对方
                // 每个端口只往对方的同一个地址（对方第一个端口的映射）发：对方若是“容易直连”型，这就能通；
                // 自己若是严格型，每个端口只新开一个映射，新端口紧跟在已见端口之后，对方的预测扫描才扫得到
                // （以前往对方所有地址发，严格型一侧一下新开几百个端口，远超对方的预测范围）
                const target = endpoints[0];
                timers.push(setInterval(() => {
                    for (const s of socks) s.send(probe, target.port, target.ip);
                }, 200));
                // 第一个端口往对方的预测端口扫（对方是严格型时靠这个撞上它新开的端口）
                let cursor = 0;
                timers.push(setInterval(() => {
                    for (let i = 0; i < 60 && predicted.length; i++) {
                        const [ip, port] = predicted[cursor++ % predicted.length];
                        socks[0].send(probe, port, ip);
                    }
                }, 50));
                timers.push(setTimeout(() => stop(done), durationMs));
            });
        },
        close() {
            for (const t of timers) clearInterval(t), clearTimeout(t);
            for (const s of socks.splice(0)) {
                try {
                    s.close();
                } catch {
                    /* 已关闭 */
                }
            }
        }
    };
}

const pool = new Map();
let seq = 0;
const api = {
    async prepare(opts) {
        const p = createPuncher(opts || {});
        const id = `p${++seq}`;
        pool.set(id, p);
        try {
            return { id, info: await p.prepare() };
        } catch (error) {
            p.close();
            pool.delete(id);
            throw error;
        }
    },
    async start(id, peer, ms) {
        const p = pool.get(id);
        if (!p) return null;
        try {
            return await p.start(peer, Math.min(25000, Number(ms) || 10000));
        } finally {
            p.close();
            pool.delete(id);
        }
    },
    close(id) {
        pool.get(id)?.close();
        pool.delete(id);
    }
};

module.exports = { createPuncher, parseStun, api, isPublicV4, _testAllowPrivate: (on) => (allowPrivate = Boolean(on)) };
