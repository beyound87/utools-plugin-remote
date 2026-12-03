import test from 'node:test';
import assert from 'node:assert/strict';
import { cropStyle } from '../ui/screenCrop.js';

const px = (v) => Number(String(v).replace('px', ''));

test('crop shows only the target screen and keeps aspect ratio', () => {
    // 合成画面 2560×720：左右两块 1280×720；容器 1100×700
    const s = cropStyle({ w: 1100, h: 700 }, { w: 2560, h: 720 }, { x: 0.5, y: 0, w: 0.5, h: 1 });
    const W = px(s.width);
    const H = px(s.height);
    assert.ok(Math.abs(W / H - 2560 / 720) < 1e-6, 'video box keeps composite aspect (input mapping stays correct)');
    // 右半屏缩放后宽度正好是容器宽度
    assert.ok(Math.abs(W / 2 - 1100) < 1e-6);
    // 视频左移半幅，右半屏对齐容器左边
    assert.ok(Math.abs(px(s.left) + W / 2) < 1e-6);
    assert.equal(s.clipPath, `inset(0px 0px 0px ${W / 2}px)`);
});

test('crop returns null until sizes are known', () => {
    assert.equal(cropStyle({ w: 0, h: 0 }, { w: 2560, h: 720 }, { x: 0, y: 0, w: 0.5, h: 1 }), null);
    assert.equal(cropStyle({ w: 800, h: 600 }, { w: 0, h: 0 }, { x: 0, y: 0, w: 0.5, h: 1 }), null);
});
