import test from 'node:test';
import assert from 'node:assert/strict';
import {
    generateTempPassword, normalizePassword, checkFixedPassword, createVerifier, createChallenge,
    answerChallenge, verifyAnswer, sdpFingerprint, fingerprintPair
} from '../src/auth.js';

const CONTROLLER_FP = 'sha-256 AA:BB:CC';
const CONTROLLED_FP = 'sha-256 11:22:33';

async function handshake(password, verifiers, { controllerView, controlledView } = {}) {
    const challenge = createChallenge(verifiers);
    const controllerFps = controllerView || fingerprintPair(CONTROLLER_FP, CONTROLLED_FP, 'controller');
    const controlledFps = controlledView || fingerprintPair(CONTROLLED_FP, CONTROLLER_FP, 'controlled');
    const client = await answerChallenge(password, challenge, controllerFps);
    const result = await verifyAnswer(verifiers, challenge, client.answer, controlledFps);
    const serverOk = result.ok ? await client.verifyServerProof({ id: result.id, serverProof: result.serverProof }) : false;
    return { result, serverOk };
}

test('temporary password format and normalization', () => {
    const pwd = generateTempPassword();
    assert.match(pwd, /^[a-km-zA-HJ-NP-Z2-9]{4}-[a-km-zA-HJ-NP-Z2-9]{4}$/);
    assert.equal(normalizePassword(' ab cd-EF23 ', 'temp'), 'abcdEF23');
    assert.equal(normalizePassword(' a-b c ', 'fixed'), 'a-b c');
    assert.equal(checkFixedPassword('short1'), '密码至少 8 位');
    assert.equal(checkFixedPassword('onlyletters'), '密码需同时包含字母和数字');
    assert.equal(checkFixedPassword('good-pass-123'), null);
    assert.match(checkFixedPassword('password123') || '', /常见/);
    assert.match(checkFixedPassword('1qaz2wsx') || '', /常见/);
});

test('mutual authentication succeeds and reports which password matched', async () => {
    const temp = await createVerifier('k7Q2-9mPa', 'temp');
    const fixed = await createVerifier('Home-PC-2026', 'fixed');
    const viaTemp = await handshake('k7Q29mPa', [temp, fixed]); // 用户没输横线
    assert.equal(viaTemp.result.ok, true);
    assert.equal(viaTemp.result.kind, 'temp');
    assert.equal(viaTemp.serverOk, true);
    const viaFixed = await handshake('Home-PC-2026', [temp, fixed]);
    assert.equal(viaFixed.result.kind, 'fixed');
    assert.equal(viaFixed.serverOk, true);
});

test('wrong password and man-in-the-middle fingerprints are rejected', async () => {
    const fixed = await createVerifier('Home-PC-2026', 'fixed');
    assert.equal((await handshake('Home-PC-2025', [fixed])).result.ok, false);
    // 中间人：双方看到的对端指纹不同
    const mitm = await handshake('Home-PC-2026', [fixed], {
        controllerView: fingerprintPair(CONTROLLER_FP, 'sha-256 EV:IL', 'controller'),
        controlledView: fingerprintPair(CONTROLLED_FP, 'sha-256 EV:IL:2', 'controlled')
    });
    assert.equal(mitm.result.ok, false);
});

test('controller detects an impostor that does not know the password', async () => {
    const real = await createVerifier('Home-PC-2026', 'fixed');
    const challenge = createChallenge([real]);
    const client = await answerChallenge('Home-PC-2026', challenge, fingerprintPair(CONTROLLER_FP, CONTROLLED_FP, 'controller'));
    // 冒充的被控端用另一个密钥伪造“通过”
    const fake = await createVerifier('attacker-guess-1', 'fixed');
    const forged = await verifyAnswer([{ ...fake, id: real.id, salt: real.salt }], challenge, client.answer, fingerprintPair(CONTROLLED_FP, CONTROLLER_FP, 'controlled'));
    assert.equal(forged.ok, false);
    assert.equal(await client.verifyServerProof({ id: real.id, serverProof: 'AAAA' }), false);
});

test('malformed challenges and answers are refused', async () => {
    await assert.rejects(answerChallenge('x', { serverNonce: 'n', entries: [] }, {}), /格式不正确/);
    await assert.rejects(answerChallenge('x', { serverNonce: 'n', entries: [{ id: 'a', kind: 'fixed', salt: 'AAAA', iterations: 10 }] }, {}), /参数无效/);
    const fixed = await createVerifier('Home-PC-2026', 'fixed');
    const challenge = createChallenge([fixed]);
    assert.deepEqual(await verifyAnswer([fixed], challenge, { clientNonce: 'x', proofs: [{ id: fixed.id, proof: '!!' }] }, {}), { ok: false });
    assert.deepEqual(await verifyAnswer([fixed], challenge, null, {}), { ok: false });
});

test('fingerprints are extracted from SDP', () => {
    const sdp = 'v=0\r\na=fingerprint:SHA-256 ab:cd:ef\r\nm=video\r\na=fingerprint:sha-256 AB:CD:EF\r\n';
    assert.equal(sdpFingerprint(sdp), 'sha-256 AB:CD:EF');
    assert.throws(() => sdpFingerprint('v=0'), /缺少加密指纹/);
});

test('a share password beyond the old 4-entry limit still authenticates', async () => {
    const list = [await createVerifier('k7Q2-9mPa', 'temp'), await createVerifier('Home-PC-2026', 'fixed')];
    for (let i = 0; i < 4; i++) list.push(await createVerifier(`ShareCode${i}x`, 'fixed', `share:s${i}`));
    const last = await handshake('ShareCode3x', list);
    assert.equal(last.result.ok, true);
    assert.equal(last.result.id, 'share:s3');
});
