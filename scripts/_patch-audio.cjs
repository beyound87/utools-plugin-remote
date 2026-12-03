const fs = require('fs');
function patch(file, pairs) {
    let s = fs.readFileSync(file, 'utf8');
    for (const [a, b] of pairs) {
        if (!s.includes(a)) throw new Error(file + ' missing: ' + a);
        s = s.replace(a, b);
    }
    fs.writeFileSync(file, s);
}
patch('shared/src/protocol.js', [
    [`'chat', 'sysinfo-request', 'sysinfo', 'bye', 'error'`, `'chat', 'sysinfo-request', 'sysinfo', 'audio', 'bye', 'error'`]
]);
patch('shared/src/rtc.js', [
    // 控制端：再预留一个只收的声音通道；画面与声音合并到同一个 MediaStream
    [`    pc.addTransceiver('video', { direction: 'recvonly' });`, `    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' }); // 远程声音：对方开启后才有数据`],
    [`    pc.ontrack = (event) => onStream?.(event.streams[0] || new MediaStream([event.track]));`, `    const remoteStream = new MediaStream();
    pc.ontrack = (event) => {
        if (!remoteStream.getTracks().includes(event.track)) remoteStream.addTrack(event.track);
        onStream?.(remoteStream);
    };`],
    // 被控端：声音按需挂上 / 摘下
    [` * @param {() => Promise<object[]>} options.listScreens`, ` * @param {() => Promise<object[]>} options.listScreens
 * @param {() => Promise<MediaStreamTrack>} [options.captureAudio] 采集系统声音（不支持的平台不传）`],
    [`    const { sid, iceServers, signalSend, getVerifiers, lockout, requestConsent, capture, listScreens, onInput, onControl, onFileData, onStart, onEnd, qualityFor } = options;`, `    const { sid, iceServers, signalSend, getVerifiers, lockout, requestConsent, capture, captureAudio, listScreens, onInput, onControl, onFileData, onStart, onEnd, qualityFor } = options;`],
    [`    let preset = 'balanced';`, `    let preset = 'balanced';
    let audioTransceiver = null;
    let audioTrack = null;

    async function setAudio(on) {
        if (!audioTransceiver) return false;
        if (on && !audioTrack) {
            if (!captureAudio) throw new Error('对方电脑暂不支持传输声音');
            audioTrack = await captureAudio();
            if (ended) return audioTrack.stop();
            await audioTransceiver.sender.replaceTrack(audioTrack);
        } else if (!on && audioTrack) {
            await audioTransceiver.sender.replaceTrack(null);
            audioTrack.stop();
            audioTrack = null;
        }
        return Boolean(audioTrack);
    }`],
    [`        track?.stop();
        pc.close();`, `        track?.stop();
        audioTrack?.stop();
        pc.close();`],
    [`        } else if (message.type === 'quality' && PRESETS.includes(message.preset)) {`, `        } else if (message.type === 'audio' && typeof message.on === 'boolean') {
            try {
                send(channels.control, { type: 'audio', on: await setAudio(message.on) });
            } catch (error) {
                send(channels.control, { type: 'audio', on: false, message: error.message || '无法采集声音' });
            }
        } else if (message.type === 'quality' && PRESETS.includes(message.preset)) {`],
    [`            transceiver.direction = 'sendonly';`, `            transceiver.direction = 'sendonly';
            audioTransceiver = pc.getTransceivers().find((t) => t.receiver.track.kind === 'audio') || null;
            if (audioTransceiver) audioTransceiver.direction = 'sendonly';`]
]);
patch('plugin/src/engine/controlled.js', [
    [`/** 当前屏幕在虚拟桌面中的物理像素矩形（混合缩放、多屏时也准确） */`, `/** 系统声音（Windows：桌面采集附带系统回放声音；需同时请求画面，取到后立即停掉画面） */
async function captureAudio() {
    const stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'desktop' } },
        video: { mandatory: { chromeMediaSource: 'desktop', maxWidth: 16, maxHeight: 16, maxFrameRate: 1 } }
    });
    stream.getVideoTracks().forEach((t) => t.stop());
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('没有可采集的系统声音');
    return track;
}

/** 当前屏幕在虚拟桌面中的物理像素矩形（混合缩放、多屏时也准确） */`],
    [`        listScreens,
        onInput: (events) => applyInput(sid, events),`, `        listScreens,
        captureAudio: svc?.platform === 'win32' ? captureAudio : undefined,
        onInput: (events) => applyInput(sid, events),`]
]);
patch('shared/ui/useRemoteSession.js', [
    [`        preset: 'balanced', // 画质偏好（对方确认后更新）`, `        preset: 'balanced', // 画质偏好（对方确认后更新）
        audio: false, // 远程声音是否开启（对方确认后更新）`],
    [`                } else if (message.type === 'quality' && ['smooth', 'balanced', 'quality'].includes(message.preset)) {`, `                } else if (message.type === 'audio') {
                    state.audio = message.on === true;
                    if (message.message) notice(message.message);
                } else if (message.type === 'quality' && ['smooth', 'balanced', 'quality'].includes(message.preset)) {`],
    [`        setPreset: (preset) => session?.sendControl({ type: 'quality', preset }),`, `        setPreset: (preset) => session?.sendControl({ type: 'quality', preset }),
        setAudio: (on) => session?.sendControl({ type: 'audio', on: Boolean(on) }),`]
]);
patch('shared/ui/RemoteView.vue', [
    [`function openInfo() {`, `/** 声音：点击（用户手势）后取消静音，满足手机浏览器的自动播放限制，再通知对方开始传声音 */
function toggleAudio() {
    const on = !state.value.audio;
    if (video.value) {
        video.value.muted = !on;
        if (on) video.value.play?.().catch(() => {});
    }
    props.remote.setAudio(on);
    menuOpen.value = false;
}
watch(
    () => state.value.audio,
    (on) => video.value && (video.value.muted = !on)
);
function openInfo() {`],
    [`            <button class="tb" :class="{ rec: state.recording }" @click="togglePanel('more')">更多 ▾</button>`, `            <button class="tb" :class="{ on: state.audio }" :title="state.audio ? '关闭远程声音' : '开启远程声音'" @click="toggleAudio">{{ state.audio ? '声音 开' : '声音' }}</button>
            <button class="tb" :class="{ rec: state.recording }" @click="togglePanel('more')">更多 ▾</button>`],
    [`                <button class="dk" :class="{ rec: state.recording }" title="更多：截图、录制、系统信息" @click="togglePanel('more')">⋯</button>`, `                <button class="dk" :class="{ on: state.audio }" :title="state.audio ? '关闭远程声音' : '开启远程声音'" @click="toggleAudio">{{ state.audio ? '♪' : '♩' }}</button>
                <button class="dk" :class="{ rec: state.recording }" title="更多：截图、录制、系统信息" @click="togglePanel('more')">⋯</button>`],
    [`                <button class="mi" @click="openInfo">对方电脑信息</button>
            </div>`, `                <button class="mi" @click="openInfo">对方电脑信息</button>
                <button class="mi" @click="toggleAudio">{{ state.audio ? '关闭远程声音' : '开启远程声音' }}</button>
            </div>`],
    [`.tb.rec, .dk.rec { color: var(--danger); font-weight: 600; }`, `.tb.rec, .dk.rec { color: var(--danger); font-weight: 600; }
.tb.on, .dk.on { color: var(--accent); font-weight: 600; }`]
]);
// 测试页：被控端用合成音频模拟系统声音
patch('shared/test/e2e/harness.js', [
    [`                            listScreens: async () => [{ id: 'screen-1', name: '屏幕 1' }],`, `                            listScreens: async () => [{ id: 'screen-1', name: '屏幕 1' }],
                            captureAudio: async () => {
                                const ctx = new AudioContext();
                                const osc = ctx.createOscillator();
                                const dest = ctx.createMediaStreamDestination();
                                osc.connect(dest);
                                osc.start();
                                return dest.stream.getAudioTracks()[0];
                            },`],
    [`                        if (m.type === 'quality') window.controllerPreset = m.preset;`, `                        if (m.type === 'quality') window.controllerPreset = m.preset;
                        if (m.type === 'audio') window.controllerAudio = m.on;`]
]);
console.log('ok');
