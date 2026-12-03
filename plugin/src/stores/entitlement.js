// 授权状态：收费开关关闭期间（下载量破千、开通收费之前）所有人按最高档使用
import { ref } from 'vue';
import { ut } from '@/platform';
import { computeEntitlement } from '@uremote/shared/entitlement';

/**
 * 收费开关：开通收费后改为 true，并在 PLANS 中填写 uTools 商品 ID。
 * 开启前必须先做“服务端签名档位”：信令服务用 uTools 服务端 API（open.u-tools.cn/baseinfo，插件 ID + 密钥 HMAC 签名）核验付费后签发档位凭证，
 * 被控端验证凭证后才把控制端的会员计入（engine/controlled.js effectiveTier 的 peerTierVerified）；否则开启收费后控制端的会员在别人的电脑上不生效。
 */
export const PAYMENT_ENABLED = false;

/**
 * 套餐（价格 2026-12-01 老板确认；不设永久档）。goodsId 在 uTools 开发者工具创建商品后填写。
 * 同档位多次购买自动顺延；SVIP 包含全部 VIP 功能。
 */
export const PLANS = [
    { key: 'vip-month', tier: 'vip', days: 31, price: 10, label: 'VIP 月卡', goodsId: '' },
    { key: 'vip-quarter', tier: 'vip', days: 92, price: 28, label: 'VIP 季卡', goodsId: '' },
    { key: 'vip-year', tier: 'vip', days: 366, price: 99, label: 'VIP 年卡', goodsId: '' },
    { key: 'svip-month', tier: 'svip', days: 31, price: 16, label: 'SVIP 月卡', goodsId: '' },
    { key: 'svip-quarter', tier: 'svip', days: 92, price: 45, label: 'SVIP 季卡', goodsId: '' },
    { key: 'svip-year', tier: 'svip', days: 366, price: 160, label: 'SVIP 年卡', goodsId: '' }
];

/** 商品表：goodsId → 档位与天数（由 PLANS 生成） */
export const GOODS = Object.fromEntries(PLANS.filter((p) => p.goodsId).map((p) => [p.goodsId, { tier: p.tier, days: p.days }]));

export const entitlement = ref(computeEntitlement({ enabled: PAYMENT_ENABLED }));

export async function refreshEntitlement() {
    if (!PAYMENT_ENABLED || !ut || typeof ut.fetchUserPayments !== 'function') return entitlement.value;
    try {
        const payments = await ut.fetchUserPayments();
        entitlement.value = computeEntitlement({ enabled: true, payments, goods: GOODS });
    } catch {
        /* 网络不可用时保留上次结果 */
    }
    return entitlement.value;
}

/**
 * 购买套餐：打开 uTools 支付，成功后刷新权益。
 * @returns {Promise<'ok'|'disabled'|'unavailable'>}
 */
export function buyPlan(key) {
    const plan = PLANS.find((p) => p.key === key);
    if (!PAYMENT_ENABLED) return Promise.resolve('disabled');
    if (!plan?.goodsId || !ut || typeof ut.openPayment !== 'function') return Promise.resolve('unavailable');
    return new Promise((resolve) => {
        try {
            ut.openPayment({ goodsId: plan.goodsId }, async () => {
                await refreshEntitlement();
                resolve('ok');
            });
        } catch {
            resolve('unavailable');
        }
    });
}
