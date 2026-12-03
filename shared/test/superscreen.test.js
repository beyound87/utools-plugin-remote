import test from 'node:test';
import assert from 'node:assert/strict';
import { layout, unionRect } from '../../plugin/src/engine/superscreen.js';

test('super screen layout follows the physical arrangement', () => {
    // 主屏在右、副屏在左上方错开
    const rects = [{ x: 0, y: 0, width: 2560, height: 1440 }, { x: -1920, y: -300, width: 1920, height: 1080 }];
    assert.deepEqual(unionRect(rects), { x: -1920, y: -300, width: 4480, height: 1740 });
    const plan = layout(rects);
    assert.ok(plan.width <= 3840 && plan.height <= 2160, 'capped to 4K');
    assert.equal(plan.width % 2, 0);
    assert.equal(plan.height % 2, 0);
    const s = 3840 / 4480;
    assert.deepEqual(plan.slots[1], { x: 0, y: 0, width: Math.round(1920 * s), height: Math.round(1080 * s) });
    assert.equal(plan.slots[0].x, Math.round(1920 * s));
    assert.equal(plan.slots[0].y, Math.round(300 * s));
});

test('small arrangements are not upscaled', () => {
    const plan = layout([{ x: 0, y: 0, width: 1280, height: 720 }, { x: 0, y: 720, width: 1280, height: 720 }]);
    assert.equal(plan.width, 1280);
    assert.equal(plan.height, 1440);
    assert.deepEqual(plan.slots[1], { x: 0, y: 720, width: 1280, height: 720 });
});
