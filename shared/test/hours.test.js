import test from 'node:test';
import assert from 'node:assert/strict';
import { withinHours, normalizeHours } from '../src/hours.js';

const at = (day, hh, mm = 0) => {
    const d = new Date(2026, 10, 29 + day, hh, mm); // 2026-11-29 是周日
    assert.equal(d.getDay(), day % 7);
    return d;
};

test('unattended hours: disabled always allows', () => {
    assert.equal(withinHours({ enabled: false }, at(0, 3)), true);
    assert.equal(withinHours(null, at(0, 3)), true);
});

test('unattended hours: weekday office hours', () => {
    const h = { enabled: true, days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };
    assert.equal(withinHours(h, at(1, 9, 0)), true);
    assert.equal(withinHours(h, at(1, 17, 59)), true);
    assert.equal(withinHours(h, at(1, 18, 0)), false, 'end is exclusive');
    assert.equal(withinHours(h, at(1, 8, 59)), false);
    assert.equal(withinHours(h, at(6, 10)), false, 'saturday');
});

test('unattended hours: overnight window belongs to the start day', () => {
    const h = { enabled: true, days: [5], start: '22:00', end: '06:00' };
    assert.equal(withinHours(h, at(5, 23)), true, 'friday night');
    assert.equal(withinHours(h, at(6, 5, 59)), true, 'saturday early morning continues friday');
    assert.equal(withinHours(h, at(6, 6)), false);
    assert.equal(withinHours(h, at(5, 5)), false, 'friday early morning belongs to thursday');
});

test('unattended hours: bad input falls back to safe defaults', () => {
    assert.deepEqual(normalizeHours({ enabled: true, days: [9, 'x', 1], start: '25:00', end: 'abc' }), { enabled: true, days: [1], start: '09:00', end: '18:00' });
});
