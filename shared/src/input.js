// 远程输入事件：控制端采集 → 数据通道 → 被控端校验 → 系统助手执行。
// 紧凑数组格式，便于高频发送：
//   ['m', x, y]        鼠标移动到当前屏幕的相对位置（0~1）
//   ['d', button]      按下（0 左 1 中 2 右 3 后退 4 前进）
//   ['u', button]      抬起
//   ['w', dx, dy]      滚轮（像素，正值 = 向右 / 向下）
//   ['r', dx, dy]      相对移动（游戏模式，像素整数）
//   ['t', id, phase, x, y]  触屏注入：手指编号 0~9，phase 0 按下 / 1 移动 / 2 抬起，坐标 0~1
//   ['kd', code]       键按下（KeyboardEvent.code）
//   ['ku', code]       键抬起
import { isKnownKey } from './keymap.js';

export const MAX_EVENTS_PER_BATCH = 200;
const MAX_WHEEL = 5000;
const MAX_RELATIVE = 2000;

function relative(value) {
    return Number.isInteger(value) && Math.abs(value) <= MAX_RELATIVE;
}

function unit(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function button(value) {
    return Number.isInteger(value) && value >= 0 && value <= 4;
}

function wheel(value) {
    return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_WHEEL;
}

/** 校验一批输入事件，丢弃非法项 */
export function sanitizeInput(batch) {
    if (!Array.isArray(batch)) return [];
    const out = [];
    for (const event of batch.slice(0, MAX_EVENTS_PER_BATCH)) {
        if (!Array.isArray(event)) continue;
        const [type, a, b] = event;
        if (type === 'm' && unit(a) && unit(b)) out.push(['m', a, b]);
        else if ((type === 'd' || type === 'u') && button(a)) out.push([type, a]);
        else if (type === 'w' && wheel(a) && wheel(b)) out.push(['w', a, b]);
        else if (type === 'r' && relative(a) && relative(b)) out.push(['r', a, b]);
        else if (type === 't' && Number.isInteger(a) && a >= 0 && a <= 9 && [0, 1, 2].includes(b) && unit(event[3]) && unit(event[4])) out.push(['t', a, b, event[3], event[4]]);
        else if ((type === 'kd' || type === 'ku') && isKnownKey(a)) out.push([type, a]);
        else if (type === 'p' && [0, 1, 2, 3].includes(a) && unit(b) && unit(event[3]) && typeof event[4] === 'number' && event[4] >= 0 && event[4] <= 1 && Number.isInteger(event[5]) && Math.abs(event[5]) <= 90 && Number.isInteger(event[6]) && Math.abs(event[6]) <= 90) out.push(['p', a, b, event[3], event[4], event[5], event[6]]);
    }
    return out;
}

/** 合并连续的鼠标移动，只保留最后位置（降低发送量） */
export function coalesce(batch) {
    const out = [];
    for (const event of batch) {
        const last = out[out.length - 1];
        if (event[0] === 'm' && last && last[0] === 'm') out[out.length - 1] = event;
        else if (event[0] === 'w' && last && last[0] === 'w') {
            const cap = (v) => Math.max(-MAX_WHEEL, Math.min(MAX_WHEEL, v));
            out[out.length - 1] = ['w', cap(last[1] + event[1]), cap(last[2] + event[2])];
        }
        else if (event[0] === 'r' && last && last[0] === 'r' && Math.abs(last[1] + event[1]) <= MAX_RELATIVE && Math.abs(last[2] + event[2]) <= MAX_RELATIVE) out[out.length - 1] = ['r', last[1] + event[1], last[2] + event[2]];
        else out.push(event);
    }
    return out;
}

/**
 * 被控端：记录按下中的键与鼠标键。会话断开或切换时全部抬起，避免对方电脑出现“粘键”。
 */
export function createPressedTracker() {
    const keys = new Set();
    const buttons = new Set();
    const touches = new Map(); // 手指编号 → 最后位置
    let pen = null; // 笔按着时的最后位置
    return {
        track(event) {
            if (event[0] === 'kd') keys.add(event[1]);
            else if (event[0] === 'ku') keys.delete(event[1]);
            else if (event[0] === 'd') buttons.add(event[1]);
            else if (event[0] === 'u') buttons.delete(event[1]);
            else if (event[0] === 't') {
                if (event[2] === 2) touches.delete(event[1]);
                else touches.set(event[1], [event[3], event[4]]);
            } else if (event[0] === 'p') {
                if (event[1] === 0 || event[1] === 1) pen = [event[2], event[3]];
                else if (event[1] === 2) pen = null;
            }
        },
        releaseAll() {
            const out = [...keys].map((code) => ['ku', code]).concat([...buttons].map((b) => ['u', b])).concat([...touches].map(([id, [x, y]]) => ['t', id, 2, x, y]));
            if (pen) out.push(['p', 2, pen[0], pen[1], 0, 0, 0]);
            pen = null;
            keys.clear();
            buttons.clear();
            touches.clear();
            return out;
        }
    };
}
