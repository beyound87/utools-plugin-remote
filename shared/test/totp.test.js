import test from 'node:test';
import assert from 'node:assert/strict';
import { base32Encode, base32Decode, totpCode, verifyTotp, newTotpSecret, otpauthUrl } from '../src/totp.js';

const RFC_SECRET = new TextEncoder().encode('12345678901234567890'); // RFC 6238 SHA-1 测试密钥

test('TOTP matches RFC 6238 test vectors (SHA-1, 8 digits)', async () => {
    assert.equal(await totpCode(RFC_SECRET, 59 * 1000, 8), '94287082');
    assert.equal(await totpCode(RFC_SECRET, 1111111109 * 1000, 8), '07081804');
    assert.equal(await totpCode(RFC_SECRET, 20000000000 * 1000, 8), '65353130');
});

test('base32 round trip and verification window', async () => {
    const secret = base32Encode(RFC_SECRET);
    assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.deepEqual([...base32Decode(secret)], [...RFC_SECRET]);
    const now = 1_800_000_000_000;
    const code = await totpCode(secret, now);
    assert.ok(await verifyTotp(secret, code, now));
    assert.ok(await verifyTotp(secret, code, now + 30000), 'one step late still ok');
    assert.equal(await verifyTotp(secret, code, now + 90000), false, 'too old');
    assert.equal(await verifyTotp(secret, '12 34', now), false);
    assert.equal(await verifyTotp(secret, 'abcdef', now), false);
    assert.equal(newTotpSecret().length, 32);
    assert.match(otpauthUrl(secret, '公司电脑'), /^otpauth:\/\/totp\/uRemote%3A.+\?secret=GEZD.+&digits=6&period=30$/);
});
