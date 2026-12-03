import test from 'node:test';
import assert from 'node:assert/strict';
import { ipAllowed, invalidIpRules } from '../src/ipallow.js';

test('IP allow list: exact, CIDR, separators, empty means unrestricted', () => {
    assert.equal(ipAllowed('1.2.3.4', ''), true);
    assert.equal(ipAllowed('203.0.113.8', '203.0.113.8'), true);
    assert.equal(ipAllowed('203.0.113.9', '203.0.113.8'), false);
    assert.equal(ipAllowed('192.168.1.77', '10.0.0.0/8\n192.168.1.0/24'), true);
    assert.equal(ipAllowed('192.168.2.1', '192.168.1.0/24，10.0.0.0/8'), false);
    assert.equal(ipAllowed('::ffff:10.1.2.3', '10.0.0.0/8'), true);
    assert.equal(ipAllowed('', '10.0.0.0/8'), false, 'unknown IP rejected when list set');
    assert.equal(ipAllowed('8.8.8.8', '0.0.0.0/0'), true);
    assert.deepEqual(invalidIpRules('1.2.3.4 300.1.1.1 10.0.0.0/33 abc 10.0.0.0/8'), ['300.1.1.1', '10.0.0.0/33', 'abc']);
});

test('private source detection for LAN direct', async () => {
    const { isPrivateIp } = await import('../src/ipallow.js');
    for (const ip of ['192.168.1.5', '10.0.0.1', '172.20.1.1', '::ffff:192.168.0.2', 'fe80::1', '127.0.0.1']) assert.equal(isPrivateIp(ip), true, ip);
    for (const ip of ['8.8.8.8', '172.32.0.1', '203.0.113.5', '', '2400:da00::1']) assert.equal(isPrivateIp(ip), false, ip);
});
