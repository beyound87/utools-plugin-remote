import test from 'node:test';
import assert from 'node:assert/strict';
import { drawInk, cleanInkText, INK_TEXT_MAX } from '../src/ink.js';

function fakeCtx() {
    const calls = [];
    const rec = (name) => (...args) => calls.push([name, ...args]);
    return { calls, beginPath: rec('begin'), moveTo: rec('move'), lineTo: rec('line'), rect: rec('rect'), stroke: rec('stroke') };
}

test('ink shapes draw the same way on both sides', () => {
    const rect = fakeCtx();
    drawInk(rect, { shape: 'rect', color: '#f00', pts: [[0.5, 0.5], [0.25, 0.25]] }, 100, 100, 3);
    assert.deepEqual(rect.calls.find((c) => c[0] === 'rect'), ['rect', 25, 25, 25, 25], 'normalized rectangle');
    const arrow = fakeCtx();
    drawInk(arrow, { shape: 'arrow', color: '#f00', pts: [[0, 0], [1, 0]] }, 100, 100, 3);
    assert.equal(arrow.calls.filter((c) => c[0] === 'line').length, 3, 'shaft plus two head lines');
    const pen = fakeCtx();
    drawInk(pen, { color: '#f00', pts: [[0, 0], [0.5, 0.5], [1, 1]] }, 10, 10, 3);
    assert.equal(pen.calls.filter((c) => c[0] === 'line').length, 2);
});

test('text annotation: outlined text at the point, size follows screen height; text cleaned', () => {
    const g = { ...fakeCtx(), fillText: (...a) => g.calls.push(['fill', ...a]), strokeText: (...a) => g.calls.push(['strokeText', ...a]) };
    drawInk(g, { shape: 'text', color: '#f00', pts: [[0.5, 0.25]], text: '点这里' }, 1000, 800, 3);
    assert.deepEqual(g.calls.find((c) => c[0] === 'fill'), ['fill', '点这里', 500, 200]);
    assert.ok(g.calls.some((c) => c[0] === 'strokeText'), 'dark outline for contrast');
    assert.match(g.font, /24px/);
    const empty = { ...fakeCtx(), fillText: () => assert.fail('no text') };
    drawInk(empty, { shape: 'text', color: '#f00', pts: [[0, 0]] }, 10, 10, 3);
    assert.equal(cleanInkText(' a\nb\u0007 '), 'a b');
    assert.equal(cleanInkText('x'.repeat(100)).length, INK_TEXT_MAX);
    assert.equal(cleanInkText(42), '');
});
