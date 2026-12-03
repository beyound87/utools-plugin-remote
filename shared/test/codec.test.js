import test from 'node:test';
import assert from 'node:assert/strict';
import { preferredCodecOrder, createAdaptiveLevel, LADDER } from '../src/codec.js';
import { applyPreset, QUALITY } from '../src/rtc.js';

const ALL = ['video/VP8', 'video/rtx', 'video/H264', 'video/AV1', 'video/VP9', 'video/red'];

test('H.264 always first for compatibility; hardware formats next; VP8 before VP9/AV1', async () => {
    assert.deepEqual(await preferredCodecOrder(ALL, async (type) => type === 'video/H264'), ['video/H264', 'video/VP8', 'video/VP9', 'video/AV1']);
    assert.deepEqual(await preferredCodecOrder(ALL, async (type) => type === 'video/AV1'), ['video/H264', 'video/AV1', 'video/VP8', 'video/VP9'], 'hardware AV1 right after H.264');
    assert.deepEqual(await preferredCodecOrder(ALL, async () => false), ['video/H264', 'video/VP8', 'video/VP9', 'video/AV1'], 'no hardware');
    assert.deepEqual(await preferredCodecOrder(ALL, async () => null), ['video/H264', 'video/VP8', 'video/VP9', 'video/AV1'], 'query unsupported');
    assert.deepEqual(await preferredCodecOrder(['video/VP8', 'video/VP9'], async () => false), ['video/VP8', 'video/VP9'], 'browser without H.264');
});

test('adaptive level steps down on sustained CPU limits and recovers after 20s', () => {
    let now = 0;
    const level = createAdaptiveLevel({ now: () => now });
    assert.equal(level.update('cpu'), false, 'one strike is not enough');
    assert.equal(level.update('cpu'), true);
    assert.equal(level.level, 1);
    assert.deepEqual(level.params({ maxFps: 60 }), { scale: LADDER[1].scale, fps: LADDER[1].fps });
    assert.deepEqual(level.params({ maxFps: 30, minScale: 2 }), { scale: 2, fps: 30 }, 'caps from route/tier still apply');
    now += 10000;
    assert.equal(level.update('none'), false);
    now += 20000;
    assert.equal(level.update('bandwidth'), true, 'recovers when CPU is no longer the limit');
    assert.equal(level.level, 0);
    for (let i = 0; i < 40; i++) level.update('cpu');
    assert.equal(level.level, LADDER.length - 1, 'never goes below the lowest step');
});

test('adaptive level backs off when an upgrade is immediately followed by CPU limits', () => {
    let now = 0;
    const level = createAdaptiveLevel({ now: () => now });
    level.update('cpu');
    level.update('cpu'); // 降到 1 档
    now += 20000;
    assert.equal(level.update('none'), true, 'first upgrade after 20s');
    now += 6000;
    level.update('cpu');
    assert.equal(level.update('cpu'), true, 'CPU limited again right after upgrading');
    now += 20000;
    assert.equal(level.update('none'), false, 'does not upgrade after only 20s this time');
    now += 20000;
    assert.equal(level.update('none'), true, 'upgrades after the doubled 40s');
});

test('quality presets adjust bitrate, frame rate and degradation on top of route limits', () => {
    const lan = { ...QUALITY.lan, maxHeight: 2160 };
    const smooth = applyPreset(lan, 'smooth');
    assert.equal(smooth.degradation, 'maintain-framerate');
    assert.equal(smooth.maxHeight, 1080, 'smooth caps at 1080p');
    assert.ok(smooth.maxBitrate < lan.maxBitrate);
    const quality = applyPreset(lan, 'quality');
    assert.equal(quality.degradation, 'maintain-resolution');
    assert.equal(quality.maxFramerate, 30);
    assert.equal(quality.maxHeight, 2160, '4K kept');
    assert.ok(quality.maxBitrate > lan.maxBitrate);
    assert.equal(applyPreset(lan, 'balanced').degradation, 'maintain-resolution', 'LAN default keeps resolution (no 480p blur at start)');
    assert.equal(applyPreset(QUALITY.direct, 'balanced').degradation, 'maintain-resolution', 'direct also keeps resolution');
    assert.equal(applyPreset(QUALITY.direct, 'smooth').degradation, 'maintain-framerate', 'smooth preset keeps frame rate');
    assert.equal(applyPreset(QUALITY.relayFree, 'quality').maxHeight, 1080, 'free relay keeps 1080p (text stays sharp), saves bandwidth via fps/bitrate');
});

test('desktop viewer gets hardware VP9/AV1 when H.264 is software-only; phones keep H.264 first', async () => {
    const all = ['video/H264', 'video/AV1', 'video/VP9', 'video/VP8'];
    const hwVp9 = async (t) => t === 'video/VP9';
    assert.equal((await preferredCodecOrder(all, hwVp9, { strongDecoder: true }))[0], 'video/VP9');
    assert.equal((await preferredCodecOrder(all, hwVp9, { strongDecoder: false }))[0], 'video/H264');
    const hwH264 = async (t) => t === 'video/H264' || t === 'video/VP9';
    assert.equal((await preferredCodecOrder(all, hwH264, { strongDecoder: true }))[0], 'video/H264', 'hardware H.264 stays first');
});

test('CPU 吃紧降档时：保分辨率模式只降帧率，分辨率始终不变', () => {
    let now = 0;
    const level = createAdaptiveLevel({ now: () => now });
    for (let i = 0; i < 10; i++) level.update('cpu');
    const kept = level.params({ maxFps: 60, keepResolution: true });
    assert.equal(kept.scale, 1, 'resolution never reduced');
    assert.ok(kept.fps < 60, 'frame rate reduced instead');
    assert.ok(level.params({ maxFps: 60 }).scale > 1, 'smooth preset may still reduce resolution');
});
