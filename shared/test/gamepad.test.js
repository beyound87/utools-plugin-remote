import { test } from 'node:test';
import assert from 'node:assert/strict';

// 手柄映射：模拟浏览器的 Gamepad API 与帧调度，逐帧推进
test('gamepad: game template maps buttons/sticks and releases everything when disabled', async () => {
    const pad = { connected: true, id: 'Xbox Controller (STANDARD GAMEPAD)', buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })), axes: [0, 0, 0, 0] };
    const frames = [];
    Object.defineProperty(globalThis, 'navigator', { value: { getGamepads: () => [pad] }, configurable: true }); // Node 自带只读的 navigator：覆盖成模拟的
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    globalThis.document = { visibilityState: 'visible' };
    globalThis.requestAnimationFrame = (fn) => (frames.push(fn), frames.length);
    globalThis.cancelAnimationFrame = () => {};
    const { attachGamepad } = await import('../src/gamepad.js');
    const sent = [];
    let enabled = true;
    const g = attachGamepad({ send: (e) => sent.push(...e), enabled: () => enabled, template: () => 'game' });
    let t = 0;
    const step = () => frames.shift()?.((t += 16));
    step();
    pad.buttons[0].pressed = true; // A
    pad.axes[1] = -1; // 左摇杆向上
    step();
    assert.deepEqual(sent.splice(0), [['kd', 'Space'], ['kd', 'KeyW']]);
    pad.buttons[7].value = 1; // RT = 左键
    step();
    assert.deepEqual(sent.splice(0), [['d', 0]]);
    pad.axes[2] = 1; // 右摇杆向右：鼠标右移
    step();
    const move = sent.splice(0).find((e) => e[0] === 'm');
    assert.ok(move && move[1] > 0.5, 'cursor moved right');
    enabled = false; // 打开面板、关闭映射：按住的全部抬起
    step();
    assert.deepEqual(sent.splice(0).sort(), [['ku', 'KeyW'], ['ku', 'Space'], ['u', 0]].sort());
    g.dispose();
});
