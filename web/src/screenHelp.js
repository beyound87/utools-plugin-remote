// 网页求助：没装 uTools 的电脑打开网页、共享屏幕，把设备码和临时密码告诉帮忙的人，对方用 uRemote 连进来“只看不控”。
// 复用被控端的连接与验证流程（临时密码 + 本页确认），只是画面来自浏览器的屏幕共享、不接收任何键鼠操作。
import { createDeviceLink } from '@uremote/shared/signal';
import { createControlledSession } from '@uremote/shared/rtc';
import { createVerifier, generateTempPassword } from '@uremote/shared/auth';
import { createLockout } from '@uremote/shared/lockout';

const MAX_VIEWERS = 3;

/**
 * @param {object} o
 * @param {string} o.signalUrl
 * @param {{publicKey: string, privateJwk: object}} o.identity
 * @param {string} o.name 本页显示给对方的名字
 * @param {MediaStream} o.stream 浏览器屏幕共享得到的画面
 * @param {(s: {online: boolean, code: string|null}) => void} o.onState
 * @param {(caller: object) => Promise<boolean>} o.onRequest 有人要看：本页确认（true 允许）
 * @param {(list: object[]) => void} o.onViewers 当前正在看的人
 * @param {(message: object) => void} [o.onChat] 对方发来的聊天
 */
export async function startScreenHelp({ signalUrl, identity, name, stream, onState, onRequest, onViewers, onChat }) {
    const password = generateTempPassword(); // 与插件的临时密码同样格式（8 位，中间一条横线，输入时可不带横线）
    const verifier = await createVerifier(password, 'temp', 'temp');
    const lockout = createLockout();
    const iceBySid = new Map();
    const callerBySid = new Map();
    const sessions = new Map(); // sid → { session, caller, mode }
    let stopped = false;
    const viewers = () => onViewers?.([...sessions.values()].filter((e) => e.mode).map((e) => ({ sid: e.sid, name: e.caller.name || '', loc: e.caller.loc || '' })));
    const link = createDeviceLink({ baseUrl: signalUrl, identity, name, onState: (s) => onState?.({ online: s.online, code: s.code }), onMessage });

    function send(message) {
        link.send(message);
    }
    function finish(sid) {
        const entry = sessions.get(sid);
        sessions.delete(sid);
        iceBySid.delete(sid);
        callerBySid.delete(sid);
        if (entry) viewers();
    }
    function onMessage(message) {
        if (stopped) return;
        const { sid } = message;
        if (message.type === 'ice-servers') {
            iceBySid.set(sid, message.iceServers);
        } else if (message.type === 'incoming') {
            if (sessions.size >= MAX_VIEWERS) return send({ type: 'reject', sid, reason: 'busy' });
            callerBySid.set(sid, { from: message.from || '', name: typeof message.name === 'string' ? message.name.slice(0, 40) : '', ip: typeof message.ip === 'string' ? message.ip : '', loc: typeof message.loc === 'string' ? message.loc : '' });
            if (callerBySid.size > 20) callerBySid.delete(callerBySid.keys().next().value);
        } else if (message.type === 'offer' && sessions.has(sid)) {
            sessions.get(sid).session.handleRestart(message.sdp).catch(() => {});
        } else if (message.type === 'offer') {
            startSession(message).catch(() => {
                send({ type: 'reject', sid, reason: 'error' });
                sessions.get(sid)?.session.end('error');
                finish(sid);
            });
        } else if (message.type === 'ice') {
            sessions.get(sid)?.session.addIce(message.candidate);
        } else if (message.type === 'bye') {
            const entry = sessions.get(sid);
            if (entry && (!entry.mode || message.final === true)) entry.session.end('peer');
        }
    }

    async function startSession(message) {
        const { sid } = message;
        if (sessions.has(sid) || !callerBySid.has(sid)) return send({ type: 'reject', sid, reason: 'error' });
        if (sessions.size >= MAX_VIEWERS) return send({ type: 'reject', sid, reason: 'busy' });
        const caller = callerBySid.get(sid);
        const entry = { sid, caller, mode: null };
        entry.session = createControlledSession({
            sid,
            iceServers: iceBySid.get(sid) || [],
            signalSend: (m) => send({ ...m, sid }),
            getVerifiers: async () => [verifier],
            lockout,
            lockKey: caller.from ? `dev:${caller.from}` : caller.ip ? `ip:${caller.ip}` : 'remote',
            // 每个来看的人都要在本页点“允许”，而且只能看
            requestConsent: async () => ((await onRequest(caller)) ? 'view' : 'deny'),
            grantFor: () => 'view',
            needConsent: () => true,
            platform: 'web',
            tier: () => 'free',
            allow: () => false,
            capture: async () => {
                const track = stream.getVideoTracks()[0];
                if (!track || track.readyState !== 'live') throw new Error('屏幕共享已停止');
                return { track: track.clone(), screenId: 'screen' }; // 每人一份副本：某人断开不会停掉共享
            },
            listScreens: async () => [{ id: 'screen', name: '屏幕', primary: true, bounds: null }],
            onInput: () => {}, // 网页求助只能看：不接收任何键鼠操作
            onFileData: () => {},
            onControl: (m) => {
                if (m?.type === 'chat' && typeof m.text === 'string') onChat?.({ sid, name: caller.name || '', text: m.text.slice(0, 500) });
            },
            onStart: ({ mode }) => {
                entry.mode = mode;
                viewers();
            },
            onEnd: () => finish(sid)
        });
        sessions.set(sid, entry);
        await entry.session.handleOffer(message.sdp, { client: message.client === 'desktop' ? 'desktop' : 'mobile' });
    }

    // 用户在浏览器上点了“停止共享”：全部结束
    stream.getVideoTracks()[0]?.addEventListener('ended', () => stop());

    function stop() {
        if (stopped) return;
        stopped = true;
        for (const entry of sessions.values()) entry.session.end('local');
        sessions.clear();
        link.close();
        stream.getTracks().forEach((t) => t.stop());
    }

    return {
        password,
        stop,
        /** 结束某个人的查看 */
        kick: (sid) => sessions.get(sid)?.session.end('local'),
        /** 发聊天给所有正在看的人 */
        chat: (text) => {
            for (const entry of sessions.values()) if (entry.mode) entry.session.sendControl?.({ type: 'chat', text: String(text).slice(0, 500), at: Date.now() });
        }
    };
}
