// 错误密码锁定：同一来源连续输错后逐步延长锁定时间，成功后清零。
// 被控端按“来源设备 / 网页会话”记录；信令服务另按来源 IP 限流，两层叠加防暴力猜测。

const FREE_ATTEMPTS = 5; // 前 5 次不锁
const BASE_LOCK_MS = 60 * 1000; // 第 6 次起锁 1 分钟，之后每次翻倍
const MAX_LOCK_MS = 60 * 60 * 1000; // 最长 1 小时
const FORGET_MS = 24 * 60 * 60 * 1000; // 一天没有再试则遗忘
const MAX_KEYS = 1000;

export function createLockout({ now = () => Date.now(), freeAttempts = FREE_ATTEMPTS, maxLockMs = MAX_LOCK_MS } = {}) {
    const records = new Map();

    function prune(time) {
        for (const [key, record] of records) {
            if (time - record.lastAt > FORGET_MS) records.delete(key);
        }
        // 被大量伪造来源灌满时只保留最近的记录
        while (records.size > MAX_KEYS) records.delete(records.keys().next().value);
    }

    return {
        /** 是否允许尝试；被锁定时返回剩余毫秒 */
        check(key) {
            const record = records.get(key);
            const time = now();
            if (!record || record.lockedUntil <= time) return { allowed: true, retryAfterMs: 0 };
            return { allowed: false, retryAfterMs: record.lockedUntil - time };
        },
        failure(key) {
            const time = now();
            prune(time);
            const record = records.get(key) || { failures: 0, lockedUntil: 0, lastAt: time };
            record.failures += 1;
            record.lastAt = time;
            if (record.failures > freeAttempts) {
                const step = record.failures - freeAttempts - 1;
                record.lockedUntil = time + Math.min(maxLockMs, BASE_LOCK_MS * 2 ** step);
            }
            records.delete(key);
            records.set(key, record);
            prune(time);
            return { failures: record.failures, retryAfterMs: Math.max(0, record.lockedUntil - time) };
        },
        success(key) {
            records.delete(key);
        },
        size() {
            return records.size;
        }
    };
}
