// 网络诊断：测信令服务连通与延迟、NAT 类型（能否直连），并给出大白话结论。
// NAT 判断：向两个不同的 STUN 服务器各问一次本机的公网地址——
//   拿不到公网地址：UDP 被屏蔽；两次端口一致：普通 NAT（大多能直连）；端口不同：对称型 NAT（多数情况需中继）。

// 国内两台（判断 NAT 类型，同一出口）+ 国外一台（发现“国内外走不同出口”的多线网络）
export const DIAG_STUN = ['stun:stun.chat.bilibili.com:3478', 'stun:stun.hitv.com:3478'];
export const FALLBACK_STUN = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'];
const STUN_TIMEOUT_MS = 4000;

function withTimeout(promise, ms, fallback) {
    let timer;
    return Promise.race([promise, new Promise((resolve) => (timer = setTimeout(() => resolve(fallback), ms)))]).finally(() => clearTimeout(timer));
}

/** 信令服务：返回往返毫秒数，连不上返回 null */
export async function pingSignal(signalUrl, fetchImpl = globalThis.fetch) {
    const url = String(signalUrl || '').replace(/^ws/i, 'http').replace(/\/+$/, '') + '/health';
    const best = [];
    for (let i = 0; i < 3; i++) {
        const started = performance.now();
        try {
            const res = await withTimeout(fetchImpl(url, { cache: 'no-store' }), 8000, null);
            if (!res || !res.ok) return best.length ? Math.min(...best) : null;
            await res.json();
            best.push(Math.round(performance.now() - started));
        } catch {
            return best.length ? Math.min(...best) : null;
        }
    }
    return Math.min(...best);
}

/** 向一个 STUN 服务器询问本机公网地址（srflx 候选） */
async function mappedAddress(stunUrl) {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] });
    try {
        pc.createDataChannel('probe');
        const found = new Promise((resolve) => {
            pc.onicecandidate = (event) => {
                if (!event.candidate) return resolve(null);
                const c = event.candidate;
                if (c.type === 'srflx' && c.address && c.port) resolve({ ip: c.address, port: c.port, protocol: c.protocol });
            };
        });
        await pc.setLocalDescription(await pc.createOffer());
        return await withTimeout(found, STUN_TIMEOUT_MS, null);
    } catch {
        return null;
    } finally {
        pc.close();
    }
}

/**
 * 同一个连接同时问两个 STUN 服务器。浏览器会合并完全相同的候选：
 *   普通 NAT：每块网卡只得到一个公网地址（两个服务器看到的相同）；
 *   对称型 NAT：同一网卡对不同服务器映射出不同端口，公网地址数会多于网卡数。
 * 浏览器出于隐私隐藏了本地端口（relatedPort 为 0），所以用“公网地址数 > 本地网卡数”来判断。
 */
async function countMappings(stunUrls) {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrls }] });
    const hosts = new Set();
    const mapped = new Set();
    try {
        pc.createDataChannel('probe');
        const done = new Promise((resolve) => {
            pc.onicecandidate = (event) => {
                if (!event.candidate) return resolve();
                const c = event.candidate;
                if (c.protocol !== 'udp') return;
                if (c.type === 'host') hosts.add(`${c.address}:${c.port}`);
                else if (c.type === 'srflx' && c.port) mapped.add(`${c.foundation || ''}|${c.address}|${c.port}`); // foundation：同一块网卡（同一本地端口）发出的公网映射编号相同
            };
        });
        await pc.setLocalDescription(await pc.createOffer());
        await withTimeout(done, STUN_TIMEOUT_MS + 1000, null);
    } catch {
        /* 返回已收集到的部分 */
    } finally {
        pc.close();
    }
    // 按“网卡 + 公网 IP”分组数端口：同一块网卡、同一公网 IP 却对两个服务器给出不同端口 = 对称型 NAT。
    // 不再拿总数和网卡数比：虚拟网卡（VMware、VPN 等）会把网卡数撑大、掩盖对称型；多线出口（不同服务器看到不同公网 IP）也不算对称型
    const perBaseIp = new Map();
    for (const key of mapped) {
        const group = key.slice(0, key.lastIndexOf('|'));
        perBaseIp.set(group, (perBaseIp.get(group) || 0) + 1);
    }
    return { hosts: hosts.size, mapped: mapped.size, maxPerIp: perBaseIp.size ? Math.max(...perBaseIp.values()) : 0 };
}

/** 本机有没有可用的公网 IPv6（向支持 IPv6 的 STUN 服务器询问，拿到 IPv6 公网地址即可用） */
export const IPV6_STUN = ['stun:stun.hitv.com:3478', 'stun:stun.cloudflare.com:3478'];
export async function detectIpv6(stunUrls = IPV6_STUN) {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrls }] });
    try {
        pc.createDataChannel('probe');
        const found = new Promise((resolve) => {
            pc.onicecandidate = (event) => {
                if (!event.candidate) return resolve(false);
                const a = event.candidate.address || '';
                if (a.includes(':') && !/^(fe80|fc|fd)/i.test(a)) resolve(true);
            };
        });
        await pc.setLocalDescription(await pc.createOffer());
        return await withTimeout(found, STUN_TIMEOUT_MS, false);
    } catch {
        return false;
    } finally {
        pc.close();
    }
}

/**
 * @returns {Promise<{nat: 'open'|'symmetric'|'blocked'|'unknown', mapped: object[]}>}
 */
export async function detectNat(stunUrls = DIAG_STUN, fallback = FALLBACK_STUN) {
    // 先确认每个 STUN 服务器各自可达（分别查询）；国内服务器不通（如海外网络）时改用国外的一组
    const [primary, other] = await Promise.all([Promise.all(stunUrls.map(mappedAddress)), Promise.all(fallback.map(mappedAddress))]);
    let urls = stunUrls;
    let mapped = primary.filter(Boolean);
    const outside = other.filter(Boolean);
    if (mapped.length < 2 && outside.length > mapped.length) {
        urls = fallback;
        mapped = outside;
    }
    // 访问国内与国外时公网 IP 不同：多线出口（常见于公司网络），对方会按实际出口打洞
    const multiExit = Boolean(primary.find(Boolean) && outside.length && primary.find(Boolean).ip !== outside[0].ip);
    if (!mapped.length) return { nat: 'blocked', mapped, multiExit };
    if (mapped.length < 2) return { nat: 'unknown', mapped, multiExit };
    const counts = await countMappings(urls);
    return { nat: classifyNat(counts), mapped, multiExit };
}

/** 两个 STUN 服务器都可达时，根据本地网卡数与公网地址数判断 NAT 类型 */
export function classifyNat({ hosts, mapped, maxPerIp }) {
    if (!mapped) return 'unknown';
    if (!hosts) return 'unknown';
    // 对称型 NAT 的特征：同一个公网 IP 对不同服务器分配不同端口（端口数多于网卡数）；只是公网 IP 不同 = 多线出口
    if (Number.isFinite(maxPerIp)) return maxPerIp > 1 ? 'symmetric' : 'open'; // 同一网卡同一公网 IP 下端口数
    return mapped > hosts ? 'symmetric' : 'open';
}

/** 完整诊断 */
export async function checkNetwork(signalUrl) {
    const [signalMs, natInfo, ipv6] = await Promise.all([pingSignal(signalUrl), detectNat(), detectIpv6()]);
    return { signalMs, nat: natInfo.nat, multiExit: natInfo.multiExit, ipv6, publicIp: natInfo.mapped[0]?.ip || '', online: typeof navigator === 'undefined' ? true : navigator.onLine !== false };
}

/** 诊断结果 → 逐项结论（level: ok / warn / bad） */
export function explainNetwork(result) {
    const items = [];
    if (!result.online) items.push({ level: 'bad', title: '网络未连接', text: '本机当前没有联网，请检查 Wi-Fi 或网线。' });
    if (result.signalMs == null) {
        items.push({ level: 'bad', title: '连接服务不可用', text: '无法访问 uRemote 的连接服务。可能是网络限制或代理设置导致，请检查网络后重试；局域网内的设备仍可在“附近的设备”中看到。' });
    } else {
        const level = result.signalMs > 800 ? 'warn' : 'ok';
        items.push({ level, title: `连接服务正常（${result.signalMs} ms）`, text: level === 'ok' ? '可以正常找到对方并建立连接。' : '连接服务响应较慢，建立连接时可能需要多等几秒。' });
    }
    if (result.nat === 'open') items.push({ level: 'ok', title: '网络类型：容易直连', text: '和大多数网络能直接连通。但如果对方是严格网络（如公司多线出口、对称型 NAT），双方仍可能需要中继。' });
    else if (result.nat === 'symmetric') items.push({ level: 'warn', title: '网络类型：限制较严（对称型 NAT）', text: '如果对方的网络也比较严格，会自动改走中继，仍然可以使用，只是延迟略高。公司网络、手机流量常见这种情况。' });
    else if (result.nat === 'blocked') items.push({ level: 'bad', title: '网络类型：UDP 被屏蔽', text: '当前网络屏蔽了远程画面常用的 UDP 通道，只能尝试经中继的 TCP 方式，可能连不上或较卡。可换个网络（例如手机热点）再试。' });
    else items.push({ level: 'warn', title: '网络类型：未能完全判断', text: '只拿到了部分检测结果，一般不影响使用。' });
    if (result.ipv6 === true) items.push({ level: 'ok', title: 'IPv6 可用', text: '本机有公网 IPv6。对方也有 IPv6 时，即使双方都是严格网络，也多半能直接连通，不用走中继。' });
    else if (result.ipv6 === false && result.nat === 'symmetric') items.push({ level: 'warn', title: '没有 IPv6', text: '本机没有公网 IPv6。在路由器（或光猫）设置里开启 IPv6 后，严格网络之间也更容易直连，减少走中继。' });
    if (result.multiExit) items.push({ level: 'ok', title: '多线出口网络', text: '访问国内和国外走的是不同的公网出口（公司网络常见）。uRemote 会按国内出口与对方打洞，国内设备之间仍优先直连。' });
    return items;
}
