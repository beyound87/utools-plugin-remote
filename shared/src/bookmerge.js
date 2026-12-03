// 地址簿多台电脑同步的合并规则：按设备逐台比较修改时间，新的胜出；删除用“墓碑”记录，删得比改得晚就保持删除。
// 这样两台电脑各自增删改，同步后都不会互相整份覆盖，删掉的设备也不会被另一台“救回来”。

const TOMB_KEEP_MS = 180 * 86400000; // 墓碑保留半年（之后即使另一台电脑还留着旧数据，也不再记得删过）

function mergeTombs(a = {}, b = {}, now = Date.now()) {
    const out = {};
    for (const src of [a, b]) {
        for (const [k, ts] of Object.entries(src || {})) {
            if (!Number.isFinite(ts) || now - ts > TOMB_KEEP_MS) continue;
            if (!(out[k] >= ts)) out[k] = ts;
        }
    }
    return out;
}

function mergeList(a, b, key, tombs) {
    const byKey = new Map();
    const order = [];
    // 对方新增的排在前面（新加的设备通常想先看到），其余保持本机顺序
    for (const item of b) if (!a.some((x) => x[key] === item[key])) order.push(item[key]);
    for (const item of a) order.push(item[key]);
    for (const item of [...a, ...b]) {
        const cur = byKey.get(item[key]);
        if (!cur || (Number(item.at) || 0) > (Number(cur.at) || 0)) byKey.set(item[key], item);
    }
    return order.filter((k, i) => order.indexOf(k) === i).map((k) => byKey.get(k)).filter((item) => item && !(tombs[item[key]] >= (Number(item.at) || 0)));
}

/**
 * 合并两份地址簿（本机 a 与同步来的 b）
 * @param {{groups: object[], items: object[], removed?: object, removedGroups?: object}} a
 * @param {{groups: object[], items: object[], removed?: object, removedGroups?: object}} b
 */
export function mergeBook(a, b, now = Date.now()) {
    const removed = mergeTombs(a.removed, b.removed, now);
    const removedGroups = mergeTombs(a.removedGroups, b.removedGroups, now);
    const groups = mergeList(a.groups || [], b.groups || [], 'id', removedGroups);
    const groupIds = new Set(groups.map((g) => g.id));
    const items = mergeList(a.items || [], b.items || [], 'code', removed).map((i) => (i.group && !groupIds.has(i.group) ? { ...i, group: '' } : i));
    return { groups, items, removed, removedGroups };
}
