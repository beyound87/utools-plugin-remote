import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCredentials } from '../src/identity.js';

test('pasted invitation text fills device code and password', () => {
    assert.deepEqual(parseCredentials('uRemote 远程控制\n设备码：616 922 984\n临时密码：Fnaj-KaKd'), { code: '616922984', password: 'Fnaj-KaKd' });
    assert.deepEqual(parseCredentials('用 uRemote 连接我的电脑：https://remote.richlyva.com/#c=616922984\n设备码：616 922 984\n临时密码：Fnaj-KaKd'), { code: '616922984', password: 'Fnaj-KaKd' });
    assert.deepEqual(parseCredentials('设备码:616922984 密码: abcd1234，记得别外传'), { code: '616922984', password: 'abcd1234' });
    assert.deepEqual(parseCredentials('设备码：616 922 984\n演示密码：12345-67890'), { code: '616922984', password: '12345-67890' });
    assert.deepEqual(parseCredentials('打开 https://remote.richlyva.com/#c=616922984'), { code: '616922984', password: '' });
    assert.equal(parseCredentials('616922984'), null, 'plain code pastes normally');
    assert.equal(parseCredentials('设备码：012345678'), null, 'invalid code');
    assert.deepEqual(parseCredentials('设备码：616 922 984\n12345'), { code: '616922984', password: '' }, 'digits on next line not swallowed into code');
    assert.deepEqual(parseCredentials('设备码：616922984\n固定密码：ab,cd;1234'), { code: '616922984', password: 'ab,cd;1234' }, 'ascii punctuation inside a password is kept');
    assert.deepEqual(parseCredentials('设备码：616922984 密码：abcd1234.'), { code: '616922984', password: 'abcd1234' }, 'trailing sentence period dropped');
    assert.equal(parseCredentials(null), null);
});
