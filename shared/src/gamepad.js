/**
 * 手柄映射成键鼠（参考 UU 远程、ToDesk 的手柄键位）：在控制端读实体手柄（浏览器 Gamepad API，无需驱动），
 * 按模板换成键盘、鼠标事件发给对方。对方电脑不需要装任何东西，也不需要虚拟手柄驱动。
 * 按标准布局（Xbox 排列）：buttons 0 A、1 B、2 X、3 Y、4 LB、5 RB、6 LT、7 RT、8 Back、9 Start、10 L3、11 R3、12~15 方向键；axes 0/1 左摇杆、2/3 右摇杆
 */

/** 模板：按键 → 动作（key：键盘按键码；mouse：鼠标键 0 左 1 中 2 右）；摇杆 → 用法 */
export const PAD_TEMPLATES = {
    game: {
        name: '游戏（WASD + 鼠标）',
        left: 'wasd',
        right: 'mouse',
        buttons: { 0: { key: 'Space' }, 1: { key: 'KeyC' }, 2: { key: 'KeyR' }, 3: { key: 'KeyE' }, 4: { key: 'KeyQ' }, 5: { key: 'KeyF' }, 6: { mouse: 2 }, 7: { mouse: 0 }, 8: { key: 'Tab' }, 9: { key: 'Escape' }, 10: { key: 'ShiftLeft' }, 11: { key: 'KeyV' }, 12: { key: 'Digit1' }, 13: { key: 'Digit2' }, 14: { key: 'Digit3' }, 15: { key: 'Digit4' } }
    },
    office: {
        name: '办公（摇杆当鼠标）',
        left: 'mouse',
        right: 'wheel',
        buttons: { 0: { mouse: 0 }, 1: { mouse: 2 }, 2: { key: 'Backspace' }, 3: { key: 'Space' }, 4: { key: 'PageUp' }, 5: { key: 'PageDown' }, 8: { key: 'Escape' }, 9: { key: 'Enter' }, 12: { key: 'ArrowUp' }, 13: { key: 'ArrowDown' }, 14: { key: 'ArrowLeft' }, 15: { key: 'ArrowRight' } }
    }
};

const DEAD = 0.18; // 摇杆死区（手柄静止时也有微小读数）
const curve = (v) => {
    const a = Math.abs(v);
    if (a < DEAD) return 0;
    const n = (a - DEAD) / (1 - DEAD);
    return Math.sign(v) * n * n; // 平方曲线：轻推慢、推满快，瞄准更细
};

/**
 * @param {{ send: (events: any[]) => void, enabled: () => boolean, template: () => string, onConnect?: (name: string) => void }} opts
 * @returns {{ dispose: () => void, active: () => boolean }}
 */
export function attachGamepad({ send, enabled, template, onConnect }) {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return { dispose() {}, active: () => false };
    const held = new Set(); // 已按下的键（"k:Code" / "b:0"）
    const cursor = [0.5, 0.5];
    let frame = 0;
    let last = 0;
    let wheelRest = 0;
    let disposed = false;

    function release() {
        const out = [];
        for (const h of held) out.push(h.startsWith('k:') ? ['ku', h.slice(2)] : ['u', Number(h.slice(2))]);
        held.clear();
        if (out.length) send(out);
    }
    function press(id, on, out) {
        if (on === held.has(id)) return;
        if (on) held.add(id);
        else held.delete(id);
        out.push(id.startsWith('k:') ? [on ? 'kd' : 'ku', id.slice(2)] : [on ? 'd' : 'u', Number(id.slice(2))]);
    }
    function poll(now) {
        frame = 0;
        if (disposed) return;
        const pad = [...navigator.getGamepads()].find((p) => p && p.connected);
        const tpl = PAD_TEMPLATES[template()];
        if (!pad || !tpl || !enabled() || document.visibilityState !== 'visible') {
            release(); // 手柄拔了、关了映射、面板打开、切到后台：按住的全部抬起
            if (pad && tpl) frame = requestAnimationFrame(poll);
            return;
        }
        const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
        last = now;
        const out = [];
        const btn = (i) => Boolean(pad.buttons[i]?.pressed || (pad.buttons[i]?.value || 0) > 0.5);
        for (const [i, act] of Object.entries(tpl.buttons)) press(act.key ? `k:${act.key}` : `b:${act.mouse}`, btn(Number(i)), out);
        for (const [mode, ax, ay] of [[tpl.left, 0, 1], [tpl.right, 2, 3]]) {
            const x = curve(pad.axes[ax] || 0);
            const y = curve(pad.axes[ay] || 0);
            if (mode === 'wasd') {
                press('k:KeyW', y < -0.3, out);
                press('k:KeyS', y > 0.3, out);
                press('k:KeyA', x < -0.3, out);
                press('k:KeyD', x > 0.3, out);
            } else if (mode === 'mouse' && (x || y) && dt) {
                cursor[0] = Math.min(1, Math.max(0, cursor[0] + x * dt * 0.7)); // 推满约 1.4 秒横跨整屏
                cursor[1] = Math.min(1, Math.max(0, cursor[1] + y * dt * 0.7));
                out.push(['m', cursor[0], cursor[1]]);
            } else if (mode === 'wheel' && y && dt) {
                wheelRest += y * dt * 1200;
                const step = Math.trunc(wheelRest / 120) * 120;
                if (step) {
                    wheelRest -= step;
                    out.push(['w', 0, step]);
                }
            }
        }
        if (out.length) send(out);
        frame = requestAnimationFrame(poll);
    }
    function onConnected(e) {
        onConnect?.(String(e.gamepad?.id || '手柄').replace(/\s*\(.*$/, '').slice(0, 40));
        last = 0;
        if (!frame) frame = requestAnimationFrame(poll);
    }
    const onDisconnected = () => release();
    const onHidden = () => document.visibilityState === 'hidden' && release(); // 隐藏后帧回调不再执行：在这里抬起
    window.addEventListener('gamepadconnected', onConnected);
    window.addEventListener('gamepaddisconnected', onDisconnected);
    window.addEventListener('blur', release);
    document.addEventListener?.('visibilitychange', onHidden);
    if ([...navigator.getGamepads()].some((p) => p && p.connected)) frame = requestAnimationFrame(poll); // 进来之前已经插着
    return {
        active: () => Boolean([...navigator.getGamepads()].some((p) => p && p.connected)),
        /** 换了模板 / 重新打开映射：继续读手柄（关闭映射时读取会停下省电） */
        refresh() {
            release(); // 换了模板：旧模板按下的键先抬起（新模板可能不再管它们）
            if (!frame && !disposed && [...navigator.getGamepads()].some((p) => p && p.connected)) frame = requestAnimationFrame(poll);
        },
        /** 光标起点跟随本地已知位置（切换模板或从触控板切过来时不跳） */
        setCursor(x, y) {
            if (Number.isFinite(x) && Number.isFinite(y)) (cursor[0] = x), (cursor[1] = y);
        },
        dispose() {
            disposed = true;
            cancelAnimationFrame(frame);
            release();
            window.removeEventListener('gamepadconnected', onConnected);
            window.removeEventListener('gamepaddisconnected', onDisconnected);
            window.removeEventListener('blur', release);
            document.removeEventListener?.('visibilitychange', onHidden);
        }
    };
}
