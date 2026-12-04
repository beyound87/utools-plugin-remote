import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeInput } from '../src/input.js';

// 手写笔事件：阶段、坐标、压力、倾斜都要在范围内，否则丢弃（对方发来的输入一律校验）
test('pen events are validated', () => {
    assert.deepEqual(sanitizeInput([['p', 0, 0.5, 0.5, 0.7, 10, -20]]), [['p', 0, 0.5, 0.5, 0.7, 10, -20]]);
    assert.deepEqual(sanitizeInput([['p', 3, 0.1, 0.9, 0, 0, 0]]), [['p', 3, 0.1, 0.9, 0, 0, 0]]);
    for (const bad of [['p', 4, 0.5, 0.5, 0.5, 0, 0], ['p', 1, 1.5, 0.5, 0.5, 0, 0], ['p', 1, 0.5, 0.5, 2, 0, 0], ['p', 1, 0.5, 0.5, 0.5, 120, 0], ['p', 1, 0.5, 0.5, 0.5, 1.5, 0], ['p', 1, 0.5, 0.5]]) assert.deepEqual(sanitizeInput([bad]), [], JSON.stringify(bad));
});

test('pressed tracker lifts a held pen where it was', async () => {
    const { createPressedTracker } = await import('../src/input.js');
    const t = createPressedTracker();
    t.track(['p', 0, 0.3, 0.4, 0.5, 0, 0]);
    t.track(['p', 1, 0.35, 0.45, 0.6, 0, 0]);
    assert.deepEqual(t.releaseAll(), [['p', 2, 0.35, 0.45, 0, 0, 0]]);
    t.track(['p', 0, 0.3, 0.4, 0.5, 0, 0]);
    t.track(['p', 2, 0.3, 0.4, 0, 0, 0]);
    assert.deepEqual(t.releaseAll(), []);
});
