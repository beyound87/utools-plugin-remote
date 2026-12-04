// 控制端输入采集：鼠标、键盘、滚轮、触控（触控板模式 / 直接点按模式），换算为相对远程屏幕的 0~1 坐标。
// 插件会话窗口与网页端共用。
import { coalesce } from './input.js';
import { isKnownKey } from './keymap.js';

const LINE_PX = 40;
const PAGE_PX = 800;
const LONG_PRESS_MS = 450;
const TAP_SLOP_PX = 8;
const TRACKPAD_SPEED = 1.6;
const PINCH_THRESHOLD = 0.08; // 双指间距变化超过 8% 判定为缩放，否则为滚动
const SCROLL_THRESHOLD_PX = 10;

/** 视频在元素中的实际显示区域（object-fit: contain 的黑边） */
export function contentRect(video) {
    const box = video.getBoundingClientRect();
    // 铺满模式：画面拉伸到整个元素
    if (getComputedStyle(video).objectFit === 'fill') return { left: box.left, top: box.top, width: box.width, height: box.height };
    const vw = video.videoWidth || box.width;
    const vh = video.videoHeight || box.height;
    const scale = Math.min(box.width / vw, box.height / vh);
    const width = vw * scale;
    const height = vh * scale;
    // 黑边按 object-position 分配（默认居中；手机竖屏时画面靠上，为 50% 0%）
    const [px, py] = String(getComputedStyle(video).objectPosition || '50% 50%').split(' ').map((v) => (v.endsWith('%') ? parseFloat(v) / 100 : 0.5));
    const fx = Number.isFinite(px) ? px : 0.5;
    const fy = Number.isFinite(py) ? py : 0.5;
    return { left: box.left + (box.width - width) * fx, top: box.top + (box.height - height) * fy, width, height };
}

function clamp01(value) {
    return Math.min(1, Math.max(0, value));
}

// 同一帧里的多次移动只读一次画面位置（读布局和样式不便宜，高回报率鼠标每秒上千个移动事件）
const rectCache = new WeakMap();
export function normalizePoint(video, clientX, clientY) {
    const now = performance.now();
    let cached = rectCache.get(video);
    if (!cached || now - cached.at > 16) rectCache.set(video, (cached = { at: now, rect: contentRect(video) }));
    const rect = cached.rect;
    if (rect.width <= 0 || rect.height <= 0) return null;
    return [clamp01((clientX - rect.left) / rect.width), clamp01((clientY - rect.top) / rect.height)];
}

function wheelPixels(event) {
    const factor = event.deltaMode === 1 ? LINE_PX : event.deltaMode === 2 ? PAGE_PX : 1;
    return [event.deltaX * factor, event.deltaY * factor];
}

/**
 * 绑定输入采集。
 * @param {HTMLVideoElement} video
 * @param {object} options
 * @param {(events: Array) => void} options.send
 * @param {() => boolean} [options.enabled] 仅查看模式等情况返回 false
 * @param {() => 'trackpad'|'direct'} [options.touchMode]
 * @param {HTMLElement} [options.keyTarget] 键盘事件监听对象，默认 window
 * @param {(z: {factor: number, centerX: number, centerY: number, dx: number, dy: number}) => void} [options.onPinch] 双指缩放画面（不传则双指一律滚动）
 * @param {(cursor: number[]) => void} [options.onCursor] 触控板模式下光标位置变化（用于放大时让画面跟随光标）
 * @param {() => {invertWheel?: boolean, swapButtons?: boolean, trackpadSpeed?: number}} [options.prefs] 本机操作偏好
 * 游戏模式：画面处于指针锁定（requestPointerLock）时，鼠标移动以相对位移 ['r', dx, dy] 发送
 * @returns {{dispose: () => void, releaseAll: () => void, cursor: () => number[]}}
 */
export function attachInput(video, { send, enabled = () => true, touchMode = () => 'trackpad', keyTarget = window, onPinch, onCursor, prefs = () => ({}), remoteMac = () => false, raf = (cb) => requestAnimationFrame(cb), caf = (id) => cancelAnimationFrame(id) }) {
    /** 交换左右键：只换主键与次键，中键和侧键不变 */
    const mapButton = (button) => (prefs().swapButtons && (button === 0 || button === 2) ? 2 - button : button);
    let queue = [];
    let frame = 0;
    const pressedKeys = new Set();
    const pressedButtons = new Set();
    const buttonMap = new Map(); // 物理按键 → 按下时发出的按键（按住期间切换“交换左右键”也能正确抬起）
    // 本机不是 Mac、对方是 Mac：Ctrl 与 Command 对调（Windows 习惯的 Ctrl+C / V 在 Mac 上直接生效）
    const LOCAL_MAC = /Mac|iPhone|iPad/i.test(globalThis.navigator?.platform || '');
    const SWAP = { ControlLeft: 'MetaLeft', ControlRight: 'MetaRight', MetaLeft: 'ControlLeft', MetaRight: 'ControlRight' };
    const keySent = new Map(); // 物理键 → 按下时发出的键（按住期间切换选项也能正确抬起）
    const mapKey = (code) => (!LOCAL_MAC && remoteMac() && prefs().macCtrlCmd !== false && SWAP[code]) || code;
    const sentKey = (code) => keySent.get(code) || code;
    let cursor = [0.5, 0.5];

    function push(...events) {
        if (!enabled()) return;
        queue.push(...events);
        if (!frame) frame = raf(flush);
    }
    function flush() {
        frame = 0;
        if (!queue.length) return;
        const batch = coalesce(queue);
        queue = [];
        send(batch);
    }
    function pushNow(...events) {
        push(...events);
        caf(frame);
        flush();
    }
    /** 抬起类事件：不受“输入可用”开关限制（按下时发出去的，抬起必须发出去，否则被控端一直按着） */
    function pushRelease(...events) {
        queue.push(...events);
        caf(frame);
        flush();
    }

    // ---------- 鼠标 ----------
    let relRest = [0, 0]; // 相对位移的小数部分（高分屏下 movementX 可能是小数）
    const locked = () => document.pointerLockElement === video;
    // 手写笔（Surface 笔、数位屏等）：按笔事件发给对方，对方 Windows 收到的是真正的笔输入（压感、倾斜），画图、签字、批注都按笔处理
    let penDown = false;
    const penEvent = (event, phase) => {
        const point = normalizePoint(video, event.clientX, event.clientY);
        if (!point) return null;
        cursor = point;
        const tilt = (v) => Math.max(-90, Math.min(90, Math.round(Number(v) || 0)));
        return ['p', phase, point[0], point[1], phase === 3 || phase === 2 ? 0 : Math.max(0.01, Math.min(1, Number(event.pressure) || 0.5)), tilt(event.tiltX), tilt(event.tiltY)];
    };
    const isPen = (event) => event.pointerType === 'pen' && prefs().pen !== false && !locked();
    function onPointerMove(event) {
        if (event.pointerType === 'touch') return;
        if (isPen(event)) {
            const e = penEvent(event, penDown ? 1 : 3);
            if (e) push(e);
            return;
        }
        if (locked()) {
            const k = Number(prefs().relSpeed) || 1; // 游戏模式灵敏度
            const fx = event.movementX * k + relRest[0];
            const fy = event.movementY * k + relRest[1];
            const dx = Math.trunc(fx);
            const dy = Math.trunc(fy);
            relRest = [fx - dx, fy - dy];
            if (dx || dy) push(['r', dx, dy]);
            return;
        }
        const point = normalizePoint(video, event.clientX, event.clientY);
        if (point) {
            cursor = point;
            push(['m', point[0], point[1]]);
        }
    }
    function onPointerDown(event) {
        if (event.pointerType === 'touch') return;
        event.preventDefault();
        video.focus?.();
        if (isPen(event) && event.button === 0) {
            if (!enabled()) return; // 仅查看等：不落笔（否则抬笔时会发出一个对方没有对应落笔的抬起）
            const e = penEvent(event, 0);
            if (e) {
                penDown = true;
                pushNow(e);
            }
            try {
                video.setPointerCapture(event.pointerId);
            } catch {
                /* 忽略 */
            }
            return;
        }
        const point = normalizePoint(video, event.clientX, event.clientY);
        if (point) cursor = point;
        if (event.button >= 0 && event.button <= 4) {
            const button = mapButton(event.button);
            buttonMap.set(event.button, button);
            pressedButtons.add(button);
            if (locked()) pushNow(['d', button]);
            else pushNow(['m', cursor[0], cursor[1]], ['d', button]);
        }
        try {
            video.setPointerCapture(event.pointerId);
        } catch {
            /* 忽略 */
        }
    }
    function onPointerUp(event) {
        if (event.pointerType === 'touch') return;
        event.preventDefault();
        if (penDown && event.pointerType === 'pen') {
            penDown = false;
            pushRelease(event.type === 'pointercancel' ? ['p', 2, cursor[0], cursor[1], 0, 0, 0] : penEvent(event, 2) || ['p', 2, cursor[0], cursor[1], 0, 0, 0]); // 被打断时的坐标可能是 0,0：用最后位置
            return;
        }
        const button = buttonMap.has(event.button) ? buttonMap.get(event.button) : mapButton(event.button);
        buttonMap.delete(event.button);
        if (pressedButtons.delete(button)) pushRelease(['u', button]);
    }
    function onWheel(event) {
        if (!enabled()) return; // 仅查看等不转发：让页面自己滚动（原始尺寸）
        if (event.shiftKey && video.parentElement?.classList.contains('scroll')) return; // 原始尺寸：Shift+滚轮滚动本地画面
        event.preventDefault();
        const [dx, dy] = wheelPixels(event);
        const sign = (prefs().invertWheel ? -1 : 1) * (Number(prefs().wheelSpeed) || 1); // 反转 + 滚轮速度
        push(['w', dx * sign, dy * sign]);
    }
    const onContextMenu = (event) => event.preventDefault();

    // ---------- 键盘 ----------
    function onKeyDown(event) {
        if (!isKnownKey(event.code) || !enabled()) return;
        // 输入框（聊天、发送文字等）中的按键不转发
        if (event.target && /^(INPUT|TEXTAREA)$/.test(event.target.tagName)) return;
        if (event.target?.closest?.('[data-local-keys]')) return; // 文件管理等本地界面自己处理按键
        event.preventDefault();
        if (event.repeat && pressedKeys.has(event.code)) {
            pushNow(['kd', sentKey(event.code)]); // 按住自动重复
            return;
        }
        pressedKeys.add(event.code);
        keySent.set(event.code, mapKey(event.code));
        pushNow(['kd', sentKey(event.code)]);
    }
    function onKeyUp(event) {
        if (!pressedKeys.has(event.code)) return;
        event.preventDefault();
        pressedKeys.delete(event.code);
        pushRelease(['ku', sentKey(event.code)]);
        keySent.delete(event.code);
        // macOS 浏览器在按住 Command 期间不会触发其他键的 keyup：Command 抬起时把其他键一并抬起，避免对方“粘键”
        if (event.code === 'MetaLeft' || event.code === 'MetaRight') {
            const stuck = [...pressedKeys].filter((code) => code !== 'MetaLeft' && code !== 'MetaRight');
            for (const code of stuck) pressedKeys.delete(code);
            if (stuck.length) pushRelease(...stuck.map((code) => ['ku', sentKey(code)]));
            for (const code of stuck) keySent.delete(code);
        }
    }
    /** 窗口失去焦点时抬起所有按下的键，避免远程电脑“粘键” */
    function releaseAll() {
        const events = [...pressedKeys].map((code) => ['ku', sentKey(code)]).concat([...pressedButtons].map((b) => ['u', b]));
        pressedKeys.clear();
        keySent.clear();
        pressedButtons.clear();
        // A8 手机触控板长按拖拽中：补发左键抬起，并取消长按计时
        if (touch) {
            clearTimeout(touch.timer);
            if (touch.dragging) events.push(['u', 0]);
            touch.dragging = false;
        }
        if (penDown) {
            penDown = false;
            events.push(['p', 2, cursor[0], cursor[1], 0, 0, 0]); // 笔还按着：抬笔
        }
        // 触屏模式按在屏上的手指：全部抬起（坐标用最后已知的光标位置，抬起时对方只看编号）
        for (const id of fingers.values()) events.push(['t', id, 2, cursor[0], cursor[1]]);
        fingers.clear();
        if (events.length) pushRelease(...events);
    }
    const onHidden = () => document.visibilityState === 'hidden' && releaseAll();

    // ---------- 触控 ----------
    let touch = null; // { startX, startY, lastX, lastY, startAt, moved, dragging, timer, fingers }
    function onTouchStart(event) {
        if (touchMode() === 'touch') return realTouch(event);
        event.preventDefault();
        const t = event.targetTouches; // 只算落在画面上的手指（按在右侧滚动条等控件上的不算）
        if (t.length === 1) {
            if (touch?.dragging) pushRelease(['u', 0]); // 上一次拖动没收尾：先抬起，免得对方一直按着
            const first = t[0];
            touch = { startX: first.clientX, startY: first.clientY, lastX: first.clientX, lastY: first.clientY, startAt: Date.now(), moved: false, dragging: false, fingers: 1 };
            if (touchMode() === 'direct') {
                const point = normalizePoint(video, first.clientX, first.clientY);
                if (point) {
                    cursor = point;
                    push(['m', point[0], point[1]]);
                }
            }
            // 长按开始拖拽
            touch.timer = setTimeout(() => {
                if (touch && !touch.moved) {
                    touch.dragging = true;
                    pushNow(['m', cursor[0], cursor[1]], ['d', 0]);
                    navigator.vibrate?.(15);
                }
            }, LONG_PRESS_MS);
        } else if (t.length === 2) {
            // 两根手指同时落下（一个事件里就是两指）：没有单指阶段，按新的双指手势开始，不沿用上一次手势的残留状态
            if (!touch || event.changedTouches.length >= 2) {
                if (touch?.dragging) pushRelease(['u', 0]);
                if (touch) clearTimeout(touch.timer);
                touch = { startX: t[0].clientX, startY: t[0].clientY, startAt: Date.now(), moved: false, dragging: false, fingers: 2 };
            }
            clearTimeout(touch.timer);
            if (touch.dragging) {
                pushRelease(['u', 0]); // 单指拖动中加了第二根手指：改为双指手势，先松开左键
                touch.dragging = false;
                touch.moved = true; // 不再当作双指轻点（右键）
            }
            touch.fingers = 2;
            touch.lastY = (t[0].clientY + t[1].clientY) / 2;
            touch.lastX = (t[0].clientX + t[1].clientX) / 2;
            touch.startMidX = touch.lastX;
            touch.startMidY = touch.lastY;
            touch.startDist = touch.lastDist = Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) || 1;
            touch.gesture = null; // 'pinch' | 'scroll'，一次手势内保持不变
        }
    }
    // 触屏模式：把手指原样发给对方（对方是 Windows 触摸屏电脑时可多指缩放、滑动）
    const fingers = new Map(); // Touch.identifier → 编号 0~9
    function realTouch(event) {
        event.preventDefault();
        const out = [];
        for (const t of event.changedTouches) {
            const point = normalizePoint(video, t.clientX, t.clientY);
            if (!point) continue;
            let id = fingers.get(t.identifier);
            if (event.type === 'touchstart') {
                if (id == null) {
                    id = [...Array(10).keys()].find((n) => ![...fingers.values()].includes(n));
                    if (id == null) continue;
                    fingers.set(t.identifier, id);
                }
                out.push(['t', id, 0, point[0], point[1]]);
            } else if (id == null) continue;
            else if (event.type === 'touchmove') out.push(['t', id, 1, point[0], point[1]]);
            else {
                fingers.delete(t.identifier);
                out.push(['t', id, 2, point[0], point[1]]);
            }
        }
        if (!out.length) return;
        // 抬起必须发出去（面板打开、对方改成仅查看时按下的手指也要抬起）；按下、移动照常受“输入可用”限制
        if (event.type === 'touchend' || event.type === 'touchcancel') pushRelease(...out);
        else pushNow(...out);
    }
    function onTouchMove(event) {
        if (touchMode() === 'touch') return realTouch(event);
        event.preventDefault();
        if (!touch) return;
        const t = event.targetTouches;
        if (!t.length) return;
        if (touch.fingers === 2 && t.length >= 2) {
            const x = (t[0].clientX + t[1].clientX) / 2;
            const y = (t[0].clientY + t[1].clientY) / 2;
            const dist = Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) || 1;
            if (!touch.gesture) {
                if (onPinch && Math.abs(dist / touch.startDist - 1) > PINCH_THRESHOLD) touch.gesture = 'pinch';
                else if (Math.hypot(x - touch.startMidX, y - touch.startMidY) > SCROLL_THRESHOLD_PX) touch.gesture = 'scroll';
            }
            if (touch.gesture === 'pinch') {
                // 双指张合 = 缩放本地画面（不发给对方），同时可拖动
                onPinch({ factor: dist / touch.lastDist, centerX: x, centerY: y, dx: x - touch.lastX, dy: y - touch.lastY });
            } else if (touch.gesture === 'scroll') {
                // 双指平移 = 滚轮（自然滚动方向）
                push(['w', (touch.lastX - x) * 2, (touch.lastY - y) * 2]);
            }
            touch.lastX = x;
            touch.lastY = y;
            touch.lastDist = dist;
            if (touch.gesture) touch.moved = true; // 只有真的缩放 / 滚动才算移动：1px 抖动不取消双指轻点右键
            return;
        }
        const first = t[0];
        if (touch.fingers === 2) {
            // 双指手势中先抬起了一根手指：剩下的手指不再移动光标，避免光标跳动
            touch.lastX = first.clientX;
            touch.lastY = first.clientY;
            return;
        }
        if (Math.hypot(first.clientX - touch.startX, first.clientY - touch.startY) > TAP_SLOP_PX) {
            if (!touch.moved) {
                // 刚越过轻点阈值：从当前位置开始移动（之前的抖动不计入，光标不会先漂一下）
                touch.lastX = first.clientX;
                touch.lastY = first.clientY;
            }
            touch.moved = true;
            if (!touch.dragging) clearTimeout(touch.timer);
            if (touchMode() === 'direct' && !touch.dragging) {
                // 直接点按：单指拖动 = 按住左键拖（拖滚动条、选文字、拖窗口，与远程桌面类应用一致）；滚动用双指
                touch.dragging = true;
                pushNow(['m', cursor[0], cursor[1]], ['d', 0]);
            }
        }
        if (!touch.moved && !touch.dragging) return; // 还在“轻点”范围内：光标不动
        if (touchMode() === 'direct') {
            const point = normalizePoint(video, first.clientX, first.clientY);
            if (point) {
                cursor = point;
                push(['m', point[0], point[1]]);
            }
        } else {
            // 触控板模式：手指位移 → 光标相对移动
            const rect = contentRect(video);
            cursor = [
                clamp01(cursor[0] + ((first.clientX - touch.lastX) * (prefs().trackpadSpeed || TRACKPAD_SPEED)) / rect.width),
                clamp01(cursor[1] + ((first.clientY - touch.lastY) * (prefs().trackpadSpeed || TRACKPAD_SPEED)) / rect.height)
            ];
            push(['m', cursor[0], cursor[1]]);
            onCursor?.(cursor);
        }
        touch.lastX = first.clientX;
        touch.lastY = first.clientY;
    }
    function onTouchEnd(event) {
        if (touchMode() === 'touch') return realTouch(event);
        event.preventDefault();
        if (!touch) return;
        clearTimeout(touch.timer);
        if (event.type === 'touchcancel') {
            // 系统手势打断（下拉通知栏等）：无条件收尾，不点击
            if (touch.dragging) pushRelease(['u', 0]);
            touch = null;
            return;
        }
        if (event.targetTouches.length) return; // 画面上还有手指
        const quick = Date.now() - touch.startAt < LONG_PRESS_MS;
        if (touch.dragging) pushRelease(['u', 0]);
        else if (!touch.moved && quick) {
            const button = touch.fingers === 2 ? 2 : 0; // 双指轻点 = 右键
            pushNow(['m', cursor[0], cursor[1]], ['d', button], ['u', button]);
        }
        touch = null;
    }

    video.tabIndex = 0;
    video.style.touchAction = 'none';
    video.addEventListener('pointermove', onPointerMove);
    video.addEventListener('pointerdown', onPointerDown);
    video.addEventListener('pointerup', onPointerUp);
    video.addEventListener('pointercancel', onPointerUp); // 笔离开感应范围、被系统手势打断：同样按抬起处理
    video.addEventListener('wheel', onWheel, { passive: false });
    video.addEventListener('contextmenu', onContextMenu);
    video.addEventListener('touchstart', onTouchStart, { passive: false });
    video.addEventListener('touchmove', onTouchMove, { passive: false });
    video.addEventListener('touchend', onTouchEnd, { passive: false });
    video.addEventListener('touchcancel', onTouchEnd, { passive: false });
    keyTarget.addEventListener('keydown', onKeyDown);
    keyTarget.addEventListener('keyup', onKeyUp);
    const blurTarget = typeof keyTarget.focus === 'function' && keyTarget.window === keyTarget ? keyTarget : window; // 键盘监听在弹出窗口上时，失焦也看那个窗口
    blurTarget.addEventListener('blur', releaseAll);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', releaseAll);

    return {
        releaseAll,
        cursor: () => cursor,
        /** 发送一组组合键（依次按下、逆序抬起） */
        /** 发送组合键：由工具栏按钮直接触发，不受“面板打开时不转发输入”的限制（仅查看由调用方判断） */
        sendShortcut(codes) {
            const down = codes.map((code) => ['kd', code]);
            const up = [...codes].reverse().map((code) => ['ku', code]);
            caf(frame);
            frame = 0;
            const pending = queue.splice(0);
            send(coalesce([...pending, ...down, ...up]));
        },
        dispose() {
            releaseAll();
            caf(frame);
            video.removeEventListener('pointermove', onPointerMove);
            video.removeEventListener('pointerdown', onPointerDown);
            video.removeEventListener('pointerup', onPointerUp);
            video.removeEventListener('pointercancel', onPointerUp);
            video.removeEventListener('wheel', onWheel);
            video.removeEventListener('contextmenu', onContextMenu);
            video.removeEventListener('touchstart', onTouchStart);
            video.removeEventListener('touchmove', onTouchMove);
            video.removeEventListener('touchend', onTouchEnd);
            video.removeEventListener('touchcancel', onTouchEnd);
            keyTarget.removeEventListener('keydown', onKeyDown);
            keyTarget.removeEventListener('keyup', onKeyUp);
            blurTarget.removeEventListener('blur', releaseAll);
            document.removeEventListener('visibilitychange', onHidden);
            window.removeEventListener('pagehide', releaseAll);
        }
    };
}
