import test from 'node:test';
import assert from 'node:assert/strict';
import { magicPacket, normalizeMac, subnetOf } from '../src/wol.js';

test('magic packet layout', () => {
    const p = magicPacket('AA-BB-CC-DD-EE-FF');
    assert.equal(p.length, 102);
    assert.deepEqual([...p.slice(0, 6)], [255, 255, 255, 255, 255, 255]);
    assert.deepEqual([...p.slice(6, 12)], [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
    assert.deepEqual([...p.slice(96, 102)], [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
    assert.throws(() => magicPacket('00:00:00:00:00:00'));
    assert.equal(normalizeMac('aabbccddeeff'), 'aa:bb:cc:dd:ee:ff');
});

test('subnet and broadcast', () => {
    assert.deepEqual(subnetOf('192.168.3.46', '255.255.255.0'), { subnet: '192.168.3.0/24', broadcast: '192.168.3.255' });
    assert.deepEqual(subnetOf('10.1.2.3', '255.255.0.0'), { subnet: '10.1.0.0/16', broadcast: '10.1.255.255' });
    assert.equal(subnetOf('bad', '255.0.0.0'), null);
});
