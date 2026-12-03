import test from 'node:test';
import assert from 'node:assert/strict';
import { computeEntitlement, sessionTier, tierHas, limitsFor, requiredTierName, FEATURES, FEATURE_NAMES } from '../src/entitlement.js';

const GOODS = { vipMonth: { tier: 'vip', days: 30 }, svipYear: { tier: 'svip', days: 365 } };
const DAY = 24 * 60 * 60 * 1000;

test('payment switch off: everyone gets the top tier', () => {
    assert.equal(computeEntitlement({ enabled: false }).tier, 'svip');
});

test('purchase, renewal stacking, expiry and downgrade', () => {
    const now = Date.UTC(2027, 0, 1);
    const paid = (daysAgo, goods_id) => ({ goods_id, paid_at: now - daysAgo * DAY });
    assert.equal(computeEntitlement({ enabled: true, payments: [], goods: GOODS, now }).tier, 'free');
    assert.equal(computeEntitlement({ enabled: true, payments: [paid(10, 'vipMonth')], goods: GOODS, now }).tier, 'vip');
    assert.equal(computeEntitlement({ enabled: true, payments: [paid(40, 'vipMonth')], goods: GOODS, now }).tier, 'free', 'expired VIP falls back to free');
    // 连续两个月：第二次续费从第一次到期时顺延
    const stacked = computeEntitlement({ enabled: true, payments: [paid(40, 'vipMonth'), paid(35, 'vipMonth')], goods: GOODS, now });
    assert.equal(stacked.tier, 'vip');
    // SVIP 到期后仍有 VIP 时降为 VIP
    const both = computeEntitlement({ enabled: true, payments: [paid(370, 'svipYear'), paid(5, 'vipMonth')], goods: GOODS, now });
    assert.equal(both.tier, 'vip');
    assert.equal(computeEntitlement({ enabled: true, payments: [{ goods_id: 'unknown', paid_at: now }], goods: GOODS, now }).tier, 'free', 'unknown goods ignored');
});

test('session tier is the higher side; unknown tier counts as free', () => {
    assert.equal(sessionTier('free', 'vip'), 'vip');
    assert.equal(sessionTier('svip', 'free'), 'svip');
    assert.equal(sessionTier('hacker', 'free'), 'free');
    assert.equal(sessionTier(undefined, undefined), 'free');
});

test('feature gating per tier', () => {
    assert.equal(tierHas('free', 'fileTransfer'), true);
    assert.equal(tierHas('free', 'privacyScreen'), true);
    assert.equal(tierHas('free', 'remoteAudio'), true); // 直连零成本的基础能力免费
    assert.equal(tierHas('free', 'fileManager'), true);
    assert.equal(tierHas('free', 'screenshot'), true);
    assert.equal(tierHas('free', 'screenshotRecord'), false); // 录制仍是会员
    assert.equal(tierHas('vip', 'screenshotRecord'), true);
    assert.equal(tierHas('vip', 'remoteShell'), false);
    assert.equal(tierHas('svip', 'remoteShell'), true);
    assert.equal(limitsFor({ tier: 'free' }).concurrentSessions, 2);
    assert.equal(limitsFor({ tier: 'free' }).relayQuality, 'lite');
    assert.equal(requiredTierName('remoteCamera'), 'SVIP');
    for (const [feature, tier] of Object.entries(FEATURES)) {
        if (tier !== 'free') assert.ok(FEATURE_NAMES[feature], `中文名缺失：${feature}`);
    }
});

test('high-risk permission (shell) is off unless explicitly granted; others default on', async () => {
    const { sanitizePerms, DEFAULT_PERMS } = await import('../src/permissions.js');
    assert.equal(DEFAULT_PERMS.shell, false);
    assert.equal(sanitizePerms(undefined).shell, false, 'missing → denied');
    assert.equal(sanitizePerms({ shell: 'yes' }).shell, false, 'non-boolean → denied');
    assert.equal(sanitizePerms({ shell: true }).shell, true);
    assert.equal(sanitizePerms({}).input, true, 'ordinary perms stay backward compatible');
});
