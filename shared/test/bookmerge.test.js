import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeBook } from '../src/bookmerge.js';

const now = 1_800_000_000_000;
const item = (code, at, extra = {}) => ({ code, name: code, group: '', note: '', tags: [], at, ...extra });

test('address book merge: newer edit wins per device, both sides keep their additions', () => {
    const a = { groups: [], items: [item('111111111', 10, { name: 'A-old' }), item('222222222', 5)] };
    const b = { groups: [], items: [item('111111111', 20, { name: 'B-new' }), item('333333333', 7)] };
    const m = mergeBook(a, b, now);
    assert.deepEqual(m.items.map((i) => i.code).sort(), ['111111111', '222222222', '333333333']);
    assert.equal(m.items.find((i) => i.code === '111111111').name, 'B-new');
});

test('address book merge: deletion is not undone by the other machine’s stale copy', () => {
    const a = { groups: [], items: [], removed: { '111111111': now - 1000 } };
    const b = { groups: [], items: [item('111111111', now - 5000)] };
    assert.equal(mergeBook(a, b, now).items.length, 0);
    // 删除之后另一台又改了它：保留（改得更晚）
    const c = { groups: [], items: [item('111111111', now - 10)] };
    assert.equal(mergeBook(a, c, now).items.length, 1);
});

test('address book merge: removed group clears membership; old tombstones expire', () => {
    const a = { groups: [], items: [item('111111111', now - 50, { group: 'g1' })], removedGroups: { g1: now - 100 } };
    const b = { groups: [{ id: 'g1', name: 'Work', at: now - 1000 }], items: [] };
    const m = mergeBook(a, b, now);
    assert.equal(m.groups.length, 0);
    assert.equal(m.items[0].group, '');
    assert.deepEqual(mergeBook({ groups: [], items: [], removed: { x: now - 200 * 86400000 } }, { groups: [], items: [] }, now).removed, {});
});
