// 端到端测试页：同一页面可扮演被控端或控制端（由测试脚本调用 window.uremoteTest.*）
import { generateIdentity, deriveDeviceCode } from '../../src/identity.js';
import { createVerifier, generateTempPassword } from '../../src/auth.js';
import { createLockout } from '../../src/lockout.js';
import { createDeviceLink, connectAsController } from '../../src/signal.js';
import { startControllerSession, createControlledSession, QUALITY } from '../../src/rtc.js';
import { createFileHub, blobSource } from '../../src/files.js';
import { sessionTier, tierHas } from '../../src/entitlement.js';
import { pipeTunnel } from '../../src/tunnel.js';
import { verifyTotp } from '../../src/totp.js';

async function sha256(parts) {
    const digest = await crypto.subtle.digest('SHA-256', await new Blob(parts).arrayBuffer());
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 内存接收：完成时记录文件名、大小与 SHA-256 */
function memorySink(list) {
    return ({ name, size, rel }) => {
        const parts = [];
        return {
            write: (data) => parts.push(data.slice()),
            finish: async () => {
                list.push({ name, size, sha: await sha256(parts), ...(rel ? { rel } : {}) });
                return { ok: true };
            },
            abort: () => (parts.length = 0)
        };
    };
}

function randomBlob(size) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(size, i + 65536)));
    return bytes;
}

async function waitFor(check, ms = 20000) {
    const started = Date.now();
    while (!check() && Date.now() - started < ms) await new Promise((r) => setTimeout(r, 50));
    return check();
}


// 默认连本地信令；?signal=wss://... 可指向线上服务做全链路验证
const SIGNAL = new URLSearchParams(location.search).get('signal') || 'ws://127.0.0.1:8787';

function animatedTrack() {
    const canvas = document.getElementById('screen');
    const ctx = canvas.getContext('2d');
    let frame = 0;
    setInterval(() => {
        frame += 1;
        ctx.fillStyle = `hsl(${frame % 360},70%,50%)`;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#fff';
        ctx.font = '40px sans-serif';
        ctx.fillText(`frame ${frame}`, 40, 180);
    }, 33);
    return canvas.captureStream(30).getVideoTracks()[0];
}

window.uremoteTest = {
    /** 被控端：注册上线，返回设备码与临时密码 */
    async startControlled({ consent = 'full', captureFails = false, rogue = false, tier = 'svip', perms = null, reuse = null, totp = '' } = {}) {
        // reuse：模拟电脑重启后用同一身份、同一密码重新上线
        const identity = reuse ? reuse.identity : await generateIdentity();
        const tempPassword = reuse ? reuse.tempPassword : generateTempPassword();
        window.controlledReuse = { identity, tempPassword };
        const verifiers = [await createVerifier(tempPassword, 'temp')];
        const lockout = createLockout();
        const state = { input: [], sessions: 0, ended: [], started: [], received: [], clipboard: [], transfers: [], chat: [] };
        window.controlledState = state;
        const sessions = new Map();
        const iceBySid = new Map();
        const code = await new Promise((resolve) => {
            const link = createDeviceLink({
                baseUrl: SIGNAL,
                identity,
                onState: (s) => s.online && resolve(s.code),
                onMessage: async (message) => {
                    if (message.type === 'incoming') state.incoming = message;
                    if (message.type === 'ice-servers') iceBySid.set(message.sid, message.iceServers);
                    else if (message.type === 'offer' && sessions.has(message.sid)) (state.iceRestarts = (state.iceRestarts || 0) + 1), sessions.get(message.sid).handleRestart(message.sdp); // 控制端恢复线路
                    else if (message.type === 'offer') {
                        let hub = null;
                        const session = createControlledSession({
                            sid: message.sid,
                            iceServers: iceBySid.get(message.sid) || [],
                            signalSend: (m) => link.send({ ...m, sid: message.sid }),
                            getVerifiers: async () => verifiers,
                            // 二次验证（测试：所有连接都要动态码）
                            needTotp: () => Boolean(totp),
                            verifyTotp: async (code) => (await verifyTotp(totp, code)) !== false,
                            lockout,
                            requestConsent: async () => consent,
                            capture: async (screenId) => {
                                if (captureFails) throw new Error('capture failed');
                                state.captured = screenId || 'screen:1';
                                return { track: animatedTrack(), screenId: screenId || 'screen:1' };
                            },
                            listScreens: async () => [{ id: 'screen:1', name: '屏幕 1' }, { id: 'screen:2', name: '屏幕 2' }],
                            // 模拟本机鼠标所在屏幕（window.cursorAt）
                            cursorScreen: () => window.cursorAt || null,
                            // 模拟端口映射：为第一个本机 UDP 候选补发一个外网候选（测试地址 203.0.113.9）
                            onLocalCandidate: (c, sendExtra) => {
                                if (c.type !== 'host' || c.protocol !== 'udp' || state.mappedSent) return;
                                state.mappedSent = true;
                                sendExtra({ candidate: 'candidate:9001 1 udp 1686052607 203.0.113.9 ' + c.port + ' typ srflx raddr 0.0.0.0 rport 0', sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex });
                            },
                            onCast: (track) => (state.cast = track ? track.readyState : 'stopped'),
                            onVoice: ({ on }) => (state.voice = on),
                            // 端口映射：模拟目标服务（把收到的文字转成大写回传）
                            onTunnel: (channel) => {
                                state.tunnelMeta = channel.protocol;
                                let hooks = {};
                                const fake = { watch: (id, h) => (hooks = h), write: (id, d) => (hooks.onData(new TextEncoder().encode(new TextDecoder().decode(d).toUpperCase())), 0), pause() {}, resume() {}, close() {} };
                                pipeTunnel(channel, fake, 1);
                            },
                            // 模拟中继线路的画质规则（window.forceEfficient 为真时要求省流量编码）
                            qualityFor: () => ({ ...QUALITY.direct, efficient: Boolean(window.forceEfficient) }),
                            tier: () => tier,
                            readyInfo: () => (perms ? { perms } : {}),
                            allow: (feature) => tierHas(sessionTier(tier, state.peerTier), feature),
                            captureAudio: async () => {
                                const ctx = new AudioContext();
                                const osc = ctx.createOscillator();
                                const dest = ctx.createMediaStreamDestination();
                                osc.connect(dest);
                                osc.start();
                                return dest.stream.getAudioTracks()[0];
                            },
                            onInput: (events) => state.input.push(...events),
                            onControl: (m) => {
                                if (hub.handleControl(m)) return;
                                if (m.type === 'clipboard') state.clipboard.push(m.text);
                                if (m.type === 'chat') state.chat.push(m.text);
                                if (m.type === 'tier') state.peerTier = m.tier;
                                if (m.type === 'power') {
                                    session.sendControl({ type: 'power', action: m.action, ok: true, delay: 0 });
                                    if (m.action === 'restart') {
                                        state.restarts = (state.restarts || 0) + 1;
                                        // 模拟重启：断开、下线 8 秒后用同一身份重新上线
                                        setTimeout(() => {
                                            session.end('restart');
                                            window.controlledLink.close();
                                            setTimeout(() => window.uremoteTest.startControlled({ reuse: window.controlledReuse }).then(() => (window.controlledState.rebooted = true)), 8000);
                                        }, 500);
                                    }
                                }
                                if (m.type === 'fs-roots') session.sendControl({ type: 'fs-result', req: m.req, ok: true, roots: [{ name: '桌面', path: 'C:\\Users\\t\\Desktop', kind: 'place' }, { name: 'C 盘', path: 'C:\\', kind: 'drive' }] });
                                if (m.type === 'fs-list') session.sendControl({ type: 'fs-result', req: m.req, ok: true, path: m.path, parent: 'C:\\Users\\t', sep: '\\', total: 2, offset: 0, entries: [{ name: '项目', dir: true, size: 0, mtime: 0 }, { name: '报价单.xlsx', dir: false, size: 20480, mtime: 0 }], more: false });
                                if (m.type === 'sysinfo-request') session.sendControl({ type: 'sysinfo', info: { hostname: 'TEST-PC', os: 'Windows_NT 10.0.26100', arch: 'x64', cpu: 'Test CPU', cores: 8, memTotal: 17179869184, memFree: 8589934592, uptime: 93784, displays: [{ width: 2560, height: 1600, scale: 1.5 }] } });
                            },
                            onFileData: (data) => hub.onChunk(data),
                            onStart: (info) => state.started.push(info),
                            onEnd: (reason) => state.ended.push(reason)
                        });
                        const sink = memorySink(state.received);
                        hub = createFileHub({
                            sendControl: (m) => session.sendControl(m),
                            channel: () => session.fileChannel(),
                            openSink: (offer) => (session.mode !== 'full' ? null : offer.purpose === 'clipboard' ? memorySink(state.clipboardImages = state.clipboardImages || [])(offer) : sink(offer)),
                            onUpdate: (list) => (state.transfers = list)
                        });
                        window.controlledHub = hub;
                        window.controlledSession = session;
                        sessions.set(message.sid, session);
                        state.sessions += 1;
                        await session.handleOffer(message.sdp);
                        // 冒充测试：不做密码验证，直接声称“已就绪”并推送剪贴板
                        if (rogue) {
                            const timer = setInterval(() => {
                                const ch = session.channels.control;
                                if (ch && ch.readyState === 'open') {
                                    clearInterval(timer);
                                    ch.send(JSON.stringify({ type: 'session-ready', mode: 'full', screens: [] }));
                                    ch.send(JSON.stringify({ type: 'clipboard', text: '伪造的剪贴板' }));
                                }
                            }, 50);
                        }
                    } else if (message.type === 'ice') sessions.get(message.sid)?.addIce(message.candidate);
                    else if (message.type === 'bye') sessions.get(message.sid)?.end('peer');
                }
            });
            window.controlledLink = link;
        });
        return { code, tempPassword };
    },

    /** 控制端：连接并在画面出现后返回线路信息 */
    /** 测试用签名身份（交换控制方向需要已验签的设备码） */
    async newIdentity() {
        const identity = await generateIdentity();
        return { identity, code: await deriveDeviceCode(identity.publicKey, 0) };
    },

    async connect(code, password, opts = {}) {
        const statuses = [];
        window.controllerStatuses = statuses;
        try {
            const signal = await connectAsController(SIGNAL, code, { identity: opts.identity || null, name: opts.name || '' });
            window.controllerReceived = [];
            window.controllerClipboard = [];
            window.controllerTransfers = [];
            let hub = null;
            const result = await new Promise((resolve) => {
                const session = startControllerSession({
                    signal,
                    password,
                    onStatus: (s) => {
                        statuses.push(s.stage);
                        (window.controllerStatusText = window.controllerStatusText || []).push(s.message || '');
                        // 二次验证：测试预先放好要输入的动态码
                        if (s.stage === 'totp' && window.totpCodes?.length) setTimeout(() => session.sendTotp(window.totpCodes.shift()), 100);
                        if (s.stage === 'failed' || s.stage === 'ended') resolve({ ok: false, message: s.message, statuses });
                    },
                    onStream: (stream) => {
                        const video = document.getElementById('remote');
                        video.srcObject = stream;
                    },
                    onFileData: (data) => hub.onChunk(data),
                    onVoice: (track) => (window.controllerVoiceTrack = track),
                    onControl: (m) => {
                        if (hub.handleControl(m)) return;
                        (window.controllerMessages = window.controllerMessages || []).push(m); // 全部记录（被控引擎集成测试用）
                        if (m.type === 'voice') window.controllerVoice = m;
                        if (m.type === 'clipboard') window.controllerClipboard.push(m.text);
                        if (m.type === 'chat') (window.controllerChat = window.controllerChat || []).push(m.text);
                        if (m.type === 'quality') window.controllerPreset = m.preset;
                        if (m.type === 'audio') window.controllerAudio = m.on;
                        if (m.type === 'sysinfo') window.controllerSysinfo = m.info;
                        if (m.type === 'session-ready') resolve({ ok: true, mode: m.mode, screens: m.screens, session });
                    }
                });
                hub = createFileHub({
                    sendControl: (m) => session.sendControl(m),
                    channel: () => session.fileChannel,
                    openSink: memorySink(window.controllerReceived),
                    onUpdate: (list) => (window.controllerTransfers = list)
                });
                window.controllerHub = hub;
                window.controllerSession = session;
            });
            if (!result.ok) return result;
            // 等待画面帧真正到达
            const video = document.getElementById('remote');
            const started = Date.now();
            while (video.videoWidth === 0 && Date.now() - started < 10000) await new Promise((r) => setTimeout(r, 100));
            await new Promise((r) => setTimeout(r, 1500));
            const stats = await result.session.stats();
            return { ok: true, mode: result.mode, screens: result.screens, videoWidth: video.videoWidth, stats, statuses };
        } catch (error) {
            return { ok: false, message: error.message, reason: error.reason, statuses };
        }
    },

    sendInput(batch) {
        window.controllerSession.sendInput(batch);
    },

    /** 控制端 → 被控端发送随机内容文件，返回发送内容的 SHA-256 与最终状态 */
    async sendFileToControlled(name, size, rel = '') {
        const bytes = randomBlob(size);
        const sha = await sha256([bytes]);
        const id = window.controllerHub.send(blobSource(new File([bytes], name), rel));
        await waitFor(() => ['done', 'failed', 'canceled'].includes(window.controllerTransfers.find((t) => t.id === id)?.state), 60000);
        const t = window.controllerTransfers.find((x) => x.id === id);
        return { sha, state: t?.state, error: t?.error };
    },

    /** 被控端 → 控制端发送文件 */
    async sendFileToController(name, size) {
        const bytes = randomBlob(size);
        const sha = await sha256([bytes]);
        const id = window.controlledHub.send(blobSource(new File([bytes], name)));
        await waitFor(() => ['done', 'failed', 'canceled'].includes(window.controlledState.transfers.find((t) => t.id === id)?.state), 60000);
        const t = window.controlledState.transfers.find((x) => x.id === id);
        return { sha, state: t?.state, error: t?.error };
    },

    sendClipboardFromController(text) {
        window.controllerSession.sendControl({ type: 'clipboard', text });
    },
    sendClipboardFromControlled(text) {
        window.controlledSession.sendControl({ type: 'clipboard', text });
    },
    waitFor
};
window.uremoteReady = true;
