import test from 'node:test';
import assert from 'node:assert/strict';
import { relayOverTcp, applyPreset, QUALITY, pickSendCodec, withOpusDtx, createPortPredictor, lossRatio, RELAY_LOSS_LIMIT, stunOnly } from '../src/rtc.js';

test('stunOnly: upgrade restart gathers no relay candidates', () => {
    const out = stunOnly([{ urls: ['stun:a:3478', 'turn:t:3478'], username: 'u', credential: 'c' }, { urls: 'turns:t:443' }, { urls: 'stun:b:3478' }]);
    assert.deepEqual(out, [{ urls: ['stun:a:3478'] }, { urls: ['stun:b:3478'] }]);
    assert.deepEqual(stunOnly([{ urls: ['turn:t'] }]), []);
});

test('relay over TCP keeps only TCP/TLS TURN urls and leaves STUN alone', () => {
    const out = relayOverTcp([{ urls: 'stun:a:3478' }, { urls: ['turn:t:3478?transport=udp', 'turn:t:3478?transport=tcp', 'turns:t:443?transport=tcp'], username: 'u', credential: 'c' }, { urls: ['turn:only-udp:3478'] }]);
    assert.deepEqual(out[0], { urls: 'stun:a:3478' });
    assert.deepEqual(out[1].urls, ['turn:t:3478?transport=tcp', 'turns:t:443?transport=tcp']);
    assert.equal(out[1].credential, 'c');
    assert.deepEqual(out[2].urls, ['turn:only-udp:3478'], 'server without TCP kept as is');
});

test('relay keeps resolution and lowers frame rate under pressure', () => {
    assert.equal(applyPreset(QUALITY.relay, 'balanced').degradation, 'maintain-resolution');
    assert.equal(applyPreset(QUALITY.direct, 'balanced').degradation, 'maintain-resolution', 'direct also keeps resolution by default');
    assert.equal(applyPreset(QUALITY.relay, 'smooth').degradation, 'maintain-framerate', 'user choice wins');
});

test('AV1 only on bandwidth-costly routes, when negotiated and CPU allows', () => {
    const codecs = [{ mimeType: 'video/H264' }, { mimeType: 'video/rtx' }, { mimeType: 'video/AV1' }, { mimeType: 'video/red' }];
    assert.equal(pickSendCodec(codecs, { efficient: true, cores: 8 }).mimeType, 'video/AV1');
    assert.equal(pickSendCodec(codecs, { efficient: false, cores: 8 }).mimeType, 'video/H264', 'direct/LAN keep the negotiated codec');
    assert.equal(pickSendCodec(codecs, { efficient: true, cores: 2 }).mimeType, 'video/H264', 'weak CPU');
    assert.equal(pickSendCodec(codecs, { efficient: true, cores: 6 }).mimeType, 'video/H264', 'software AV1 only on 8+ cores');
    assert.equal(pickSendCodec(codecs, { efficient: true, cores: 8, banned: true }).mimeType, 'video/H264', 'banned after CPU pressure');
    assert.equal(pickSendCodec([{ mimeType: 'video/VP8' }], { efficient: true, cores: 8 }).mimeType, 'video/VP8', 'peer without AV1');
    assert.equal(pickSendCodec([{ mimeType: 'video/rtx' }]), null);
    assert.equal(QUALITY.relay.efficient && QUALITY.relayFree.efficient && !QUALITY.direct.efficient && !QUALITY.lan.efficient, true);
});

test('Opus DTX added once, only to opus fmtp', () => {
    const sdp = 'a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1\r\na=rtpmap:96 VP8/90000\r\na=fmtp:96 x=1\r\n';
    const out = withOpusDtx(sdp);
    assert.match(out, /a=fmtp:111 minptime=10;useinbandfec=1;usedtx=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000\r\n/);
    assert.match(out, /a=fmtp:96 x=1\r\n/);
    assert.equal(withOpusDtx(out), out, 'idempotent');
    assert.equal(withOpusDtx('v=0\r\n'), 'v=0\r\n');
});

test('symmetric NAT: predict per exit IP once, below real srflx and above relay', () => {
    const predict = createPortPredictor(3);
    const c = (address, port, extra = {}) => ({ type: 'srflx', protocol: 'udp', address, port, sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'u1', ...extra });
    const ports = (list) => list.map((x) => Number(x.candidate.split(' ')[5]));
    assert.deepEqual(predict(c('113.98.236.114', 56303)), [], 'one mapping proves nothing');
    // 多线出口：国内 STUN、国外 STUN 各看到一个出口 IP、各一个端口 → 已是对称型，两个出口都按 +1 预测
    const out = predict(c('114.112.232.241', 21165));
    assert.deepEqual(ports(out), [56304, 56305, 56306, 21166, 21167, 21168]);
    assert.match(out[0].candidate, /^candidate:\d+ 1 udp 50331647 113\.98\.236\.114 56304 typ srflx raddr 0\.0\.0\.0 rport 0$/);
    assert.ok(50331647 < (100 << 24) && 50331647 > 16777215, 'between srflx and relay');
    assert.equal(out[0].usernameFragment, 'u1');
    assert.deepEqual(predict(c('113.98.236.114', 56310)), [], 'only once per exit');
    assert.deepEqual(ports(predict(c('1.1.1.1', 500))), [501, 502, 503], 'a newly seen exit is predicted right away');
    // 容易直连（各 STUN 看到同一地址同一端口）：不预测
    const easy = createPortPredictor(3);
    assert.deepEqual(easy(c('120.229.1.2', 4000)), []);
    assert.deepEqual(easy(c('120.229.1.2', 4000)), []);
    // 同一出口两次映射相近：沿步长预测；新一代 ICE 重新开始
    const step = createPortPredictor(3);
    step(c('113.98.236.114', 100, { usernameFragment: 'u2' }));
    assert.deepEqual(ports(step(c('113.98.236.114', 102, { usernameFragment: 'u2' }))), [104, 106, 108]);
    const random = createPortPredictor();
    random(c('1.2.3.4', 1000));
    // 两组端口池（相差很大，各自缓慢递增，公司出口实测）：围绕每个已知端口往后猜
    const pools = ports(random(c('1.2.3.4', 40000)));
    assert.ok(pools.includes(1001) && pools.includes(40001), 'predict after each observed port');
    assert.ok(!pools.includes(1000) && !pools.includes(40000), 'never repeat a real port');
    assert.deepEqual(createPortPredictor()({ type: 'host', protocol: 'udp', address: 'x.local', port: 1 }), []);
});

test('relay loss ratio ignores tiny samples and counter resets', () => {
    assert.equal(lossRatio(null, { packetsLost: 5, packetsReceived: 100 }), null);
    assert.equal(lossRatio({ packetsLost: 0, packetsReceived: 0 }, { packetsLost: 20, packetsReceived: 180 }), 0.1);
    assert.equal(lossRatio({ packetsLost: 0, packetsReceived: 0 }, { packetsLost: 1, packetsReceived: 50 }), null, 'static screen: too few packets');
    assert.equal(lossRatio({ packetsLost: 50, packetsReceived: 900 }, { packetsLost: 0, packetsReceived: 10 }), null, 'stats reset after restart');
    assert.ok(0.1 > RELAY_LOSS_LIMIT && 0.03 < RELAY_LOSS_LIMIT);
});

test('saver preset caps bitrate and frame rate', () => {
    const q = applyPreset(QUALITY.direct, 'saver');
    assert.ok(q.maxBitrate <= 1_500_000 && q.maxFramerate <= 15 && q.degradation === 'maintain-resolution');
});

test('ultra preset raises direct/LAN bitrate but never costs extra relay', () => {
    const lanUltra = applyPreset(QUALITY.lan, 'ultra');
    assert.ok(lanUltra.maxBitrate > applyPreset(QUALITY.lan, 'quality').maxBitrate && lanUltra.maxFramerate === QUALITY.lan.maxFramerate);
    assert.deepEqual(applyPreset(QUALITY.relay, 'ultra'), applyPreset(QUALITY.relay, 'quality'), 'relay: same as quality');
});

test('send codec follows the local hardware preference instead of the default VP8 offer order', () => {
    const negotiated = [{ mimeType: 'video/VP8' }, { mimeType: 'video/rtx' }, { mimeType: 'video/VP9' }, { mimeType: 'video/H264' }, { mimeType: 'video/AV1' }];
    assert.equal(pickSendCodec(negotiated, { prefer: ['video/VP9', 'video/H264'] }).mimeType, 'video/VP9');
    assert.equal(pickSendCodec(negotiated, { prefer: ['video/AV1', 'video/VP9'], banned: true }).mimeType, 'video/VP9', 'AV1 skipped once banned for CPU');
    assert.equal(pickSendCodec(negotiated, {}).mimeType, 'video/VP8', 'no preference: negotiated first');
});
