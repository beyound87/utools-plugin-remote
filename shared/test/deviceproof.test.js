import test from 'node:test';
import assert from 'node:assert/strict';
import { generateIdentity, deriveDeviceCode } from '../src/identity.js';
import { makeDeviceProof, checkDeviceProof, pinIp, ipPinnedCode } from '../src/deviceproof.js';

const fps = { controllerFingerprint: 'sha-256 AA:AA', controlledFingerprint: 'sha-256 BB:BB' };
const nonce = 'nonce-123';

test('被控端设备身份证明：正常通过，中间人与冒充都被拒绝', async () => {
    const id = await generateIdentity();
    const code = await deriveDeviceCode(id.publicKey, 0);
    const proof = await makeDeviceProof(id, 0, fps, nonce);

    // 正常：签名有效、设备码吻合、未记住过
    assert.equal((await checkDeviceProof(proof, code, fps, nonce, '')).ok, true);
    // 中间人替换了加密指纹：签名对不上
    assert.equal((await checkDeviceProof(proof, code, { ...fps, controlledFingerprint: 'sha-256 EE:EE' }, nonce, '')).ok, false);
    // 证明被挪到另一次挑战：随机数不同
    assert.equal((await checkDeviceProof(proof, code, fps, 'other-nonce', '')).ok, false);
    // 冒充者用自己的密钥签名：推导出的设备码不是拨的号
    const fake = await generateIdentity();
    const fakeProof = await makeDeviceProof(fake, 0, fps, nonce);
    assert.equal((await checkDeviceProof(fakeProof, code, fps, nonce, '')).ok, false);
    // 记住的公钥与这次不同
    assert.equal((await checkDeviceProof(proof, code, fps, nonce, fake.publicKey)).ok, false);
    // 记住过公钥却不提供证明（降级攻击）
    assert.equal((await checkDeviceProof(null, code, fps, nonce, id.publicKey)).ok, false);
    // 老版本被控端、从没记住过：放行（兼容）
    assert.equal((await checkDeviceProof(null, code, fps, nonce, '')).ok, true);
    // 按局域网 IP 直连（不知道设备码）：只核验签名
    assert.equal((await checkDeviceProof(proof, '', fps, nonce, '')).ok, true);
    // 返回推导出的设备码（按 IP 直连时据此记住这个地址对应的设备）
    assert.equal((await checkDeviceProof(proof, '', fps, nonce, '')).code, code);
});

test('按局域网 IP 直连：记住地址对应的设备码，冒充者推导不出同一设备码', async () => {
    const id = await generateIdentity();
    const code = await deriveDeviceCode(id.publicKey, 0);
    pinIp('192.168.1.20', code);
    assert.equal(ipPinnedCode('192.168.1.20'), code);
    assert.equal(ipPinnedCode('192.168.1.21'), '');
    const fake = await generateIdentity();
    const fakeProof = await makeDeviceProof(fake, 0, fps, nonce);
    assert.equal((await checkDeviceProof(fakeProof, ipPinnedCode('192.168.1.20'), fps, nonce, '')).ok, false);
});
