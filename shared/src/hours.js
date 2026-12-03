// 无人值守允许时段（参考 TeamViewer 等的访问时段控制）：固定密码与“我的设备免密”只在这些时段有效。
// days：星期几（0 = 周日 … 6 = 周六）；start / end："HH:MM"，end 早于 start 表示跨夜（如 22:00–06:00）。

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function normalizeHours(value) {
    const v = value && typeof value === 'object' ? value : {};
    const days = Array.isArray(v.days) ? [...new Set(v.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [1, 2, 3, 4, 5];
    return { enabled: v.enabled === true, days, start: TIME.test(v.start) ? v.start : '09:00', end: TIME.test(v.end) ? v.end : '18:00' };
}

const minutes = (text) => {
    const [h, m] = text.split(':').map(Number);
    return h * 60 + m;
};

/** 现在是否在允许时段内（未开启时段限制时总是允许） */
export function withinHours(hours, now = new Date()) {
    const h = normalizeHours(hours);
    if (!h.enabled) return true;
    const start = minutes(h.start);
    const end = minutes(h.end);
    const cur = now.getHours() * 60 + now.getMinutes();
    const day = now.getDay();
    if (start === end) return h.days.includes(day); // 全天
    if (start < end) return h.days.includes(day) && cur >= start && cur < end;
    // 跨夜：开始当天的晚上，或前一天开始、延续到今天凌晨
    if (cur >= start) return h.days.includes(day);
    return cur < end && h.days.includes((day + 6) % 7);
}
