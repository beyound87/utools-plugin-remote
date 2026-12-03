import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeInput, coalesce } from '../src/input.js';

test('relative mouse events are validated and merged', () => {
    assert.deepEqual(sanitizeInput([['r', 5, -3], ['r', 1.5, 0], ['r', 3000, 0], ['r', 'x', 1]]), [['r', 5, -3]], 'only bounded integers pass');
    assert.deepEqual(coalesce([['r', 5, -3], ['r', 2, 1], ['d', 0], ['r', 1, 1]]), [['r', 7, -2], ['d', 0], ['r', 1, 1]]);
    assert.deepEqual(coalesce([['r', 1500, 0], ['r', 1000, 0]]), [['r', 1500, 0], ['r', 1000, 0]], 'merge never exceeds bound');
});

test('touch injection events are validated', () => {
    assert.deepEqual(sanitizeInput([['t', 0, 0, 0.5, 0.5], ['t', 10, 0, 0.5, 0.5], ['t', 1, 3, 0.5, 0.5], ['t', 1, 1, 1.2, 0.5]]), [['t', 0, 0, 0.5, 0.5]]);
});
