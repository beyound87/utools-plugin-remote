<script setup>
import { t as tr } from '@uremote/shared/i18n';
// 会员：当前档位、VIP / SVIP 权益与价格（免费版权益放在底部一行）
import { computed } from 'vue';
import { entitlement, PLANS, PAYMENT_ENABLED, buyPlan } from '@/stores/entitlement';
import { TIER_NAMES, FEATURES, FEATURE_NAMES, FEATURE_TIPS, LIMITS } from '@uremote/shared/entitlement';
import { showToast } from '@/useHome';

const props = defineProps({ highlight: { type: String, default: '' } }); // 从远程窗口里点了某个会员功能跳过来

const current = computed(() => entitlement.value);
const expires = computed(() => (current.value.expiresAt ? new Date(current.value.expiresAt).toLocaleDateString() : ''));
const featuresOf = (tier) => Object.entries(FEATURES).filter(([k, t]) => t === tier && FEATURE_NAMES[k]).map(([k]) => k);

const TIERS = [
    { id: 'vip', name: 'VIP', tagline: '进阶体验：更清晰、更流畅、更多工具', features: featuresOf('vip') },
    { id: 'svip', name: 'SVIP', tagline: '包含 VIP 全部，另加运维与团队工具', features: featuresOf('svip') }
];
const PERIOD = { month: '月', quarter: '季', year: '年' };

function specs(tier) {
    const l = LIMITS[tier];
    return [l.maxHeight >= 2160 ? '最高 4K' : '最高 1080P', `公网 ${l.publicFps} 帧`, l.relayQuality === 'lite' ? '中继 1080P · 15 帧' : '中继全画质', `中继 ${+(l.relayBytes / 1e9).toFixed(1)}GB/月`, l.concurrentSessions === Infinity ? '同时远程不限台数' : `同时远程 ${l.concurrentSessions} 台`];
}

function plansOf(tier) {
    return PLANS.filter((p) => p.tier === tier).map((p) => ({ ...p, period: PERIOD[p.key.split('-')[1]] }));
}

async function buy(key) {
    const result = await buyPlan(key);
    if (result === 'disabled') showToast('目前全部功能限时免费，无需购买');
    else if (result === 'unavailable') showToast('暂时无法打开支付，请稍后再试', 'error');
    else if (result === 'ok') showToast(`已开通，当前为 ${TIER_NAMES[entitlement.value.tier]}`);
}
</script>

<template>
    <div class="member">
        <section class="status" :class="current.tier">
            <div class="badge">{{ tr(TIER_NAMES[current.tier]) }}</div>
            <div class="grow">
                <b>{{ current.launchFree ? tr('上架初期，全部功能限时免费') : expires ? tr('会员有效期至 {d}', { d: expires }) : tr('当前为免费版') }}</b>
                <p>{{ tr('会员权益在一次远程中取双方较高者：你开通后连接任何电脑都能用；用手机网页版连自己的电脑时，按电脑一方的会员。') }}</p>
            </div>
        </section>

        <p v-if="!PAYMENT_ENABLED && !current.launchFree" class="note">{{ tr('目前还没开通收费：所有功能都能直接用，点价格也不会扣费。') }}</p>
        <div class="plans">
            <section v-for="t in TIERS" :key="t.id" class="plan" :class="[t.id, { on: highlight && FEATURES[highlight] === t.id }]">
                <header>
                    <h3>{{ tr(t.name) }}</h3>
                    <span>{{ tr(t.tagline) }}</span>
                </header>
                <div class="specs">
                    <span v-for="s in specs(t.id)" :key="s">{{ tr(s) }}</span>
                </div>
                <ul class="features">
                    <li v-for="f in t.features" :key="f" :class="{ hl: f === highlight, tip: FEATURE_TIPS[f] }" :title="tr(FEATURE_TIPS[f] || '')">{{ tr(FEATURE_NAMES[f]) }}</li>
                </ul>
                <div v-if="current.launchFree" class="free-note">{{ tr('上架初期限免中：以下功能现在都能直接用，无需购买') }}</div>
                <div class="prices" :class="{ 'launch-free': current.launchFree }">
                    <button v-for="p in plansOf(t.id)" :key="p.key" class="price" :class="{ best: p.period === '年' }" @click="buy(p.key)">
                        <i v-if="p.period === tr('年')" class="rec">{{ tr('推荐') }}</i><b>¥{{ p.price }}</b><small>/{{ tr(p.period) }}</small>
                    </button>
                </div>
            </section>
        </div>

        <section class="free">
            <b>{{ tr('免费版已包含') }}</b>
            <span>{{ tr('远程控制 · 无人值守 · 我的设备 · 跨境连接 · 文件传输不限大小 · 远程文件管理 · 剪贴板文字、图片与文件 · 远程声音 · 截图 · 对方电脑信息 · 聊天 · 隐私屏 · 远程开关机 · 权限设置 · 手机网页版 · 局域网 60 帧') }}</span>
        </section>
    </div>
</template>

<style scoped>
.member { display: flex; flex-direction: column; gap: 12px; }

.status { display: flex; align-items: center; gap: 14px; padding: 14px 16px; border-radius: var(--radius-lg); background: var(--surface); border: 1px solid var(--border); }
.status b { display: block; font-size: 14px; margin-bottom: 4px; }
.status p { margin: 0; font-size: 12px; line-height: 1.7; color: var(--text-3); }
.badge { flex: none; min-width: 64px; padding: 8px 12px; border-radius: var(--radius); text-align: center; font-weight: 700; font-size: 15px; background: var(--surface-2); color: var(--text-2); }
.status.vip .badge { background: linear-gradient(135deg, #fbbf24, #f59e0b); color: #fff; }
.status.svip .badge { background: linear-gradient(135deg, #a78bfa, #7c3aed); color: #fff; }

.plans { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.plan { display: flex; flex-direction: column; gap: 12px; padding: 16px; border-radius: var(--radius-lg); background: var(--surface); border: 1px solid var(--border); }
.plan.on { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-ring); }
.plan header h3 { margin: 0 0 4px; font-size: 18px; }
.plan header span { font-size: 12px; color: var(--text-3); }
.plan.vip h3 { color: #d97706; }
.plan.svip h3 { color: #7c3aed; }

.specs { display: flex; flex-wrap: wrap; gap: 6px; }
.specs span { padding: 3px 8px; border-radius: var(--radius-pill); background: var(--surface-2); font-size: 11px; color: var(--text-2); }

.features { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 6px 12px; flex: 1; align-content: start; }
.features li { position: relative; padding-left: 18px; font-size: 12px; line-height: 1.5; color: var(--text-2); }
.features li::before { content: ''; position: absolute; left: 2px; top: 4px; width: 8px; height: 5px; border-left: 2px solid var(--ok); border-bottom: 2px solid var(--ok); transform: rotate(-45deg); }
.features li.hl { color: var(--accent); font-weight: 600; }

.prices { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.price { padding: 8px 4px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); cursor: pointer; color: var(--text); }
.price:hover { border-color: var(--accent); }
.price b { font-size: 15px; }
.prices.launch-free .price b { text-decoration: line-through; color: var(--text-3); font-weight: 500; } /* 限免期间：价格划掉，避免与“限时免费”矛盾 */
.free-note { margin: 0 0 8px; padding: 6px 10px; border-radius: var(--radius-sm); background: color-mix(in srgb, var(--ok) 12%, transparent); color: var(--ok); font-size: 12px; }
.price small { font-size: 11px; color: var(--text-3); margin-left: 2px; }
.plan.svip .price:last-child, .plan.vip .price:last-child { border-color: var(--accent); background: var(--accent-soft); }

.free { padding: 12px 16px; border-radius: var(--radius-lg); background: var(--surface); border: 1px dashed var(--border); font-size: 12px; line-height: 1.8; color: var(--text-2); }
.free b { display: block; font-size: 13px; color: var(--text); margin-bottom: 2px; }
.note { margin: 0; padding: 8px 12px; border-radius: var(--radius-sm); background: color-mix(in srgb, #f59e0b 14%, transparent); color: #b45309; font-size: 13px; }
.price { position: relative; }
.price .rec { position: absolute; top: -9px; right: 8px; padding: 1px 6px; border-radius: var(--radius-pill); background: var(--accent); color: var(--on-accent); font-size: 10px; font-style: normal; line-height: 16px; }
.features li.tip { text-decoration: underline dotted var(--text-3); text-underline-offset: 3px; cursor: help; }

@media (max-width: 720px) {
    .plans { grid-template-columns: 1fr; }
}
</style>
