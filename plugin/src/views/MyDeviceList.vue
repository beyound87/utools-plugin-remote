<script setup>
import { t as tr } from '@uremote/shared/i18n';
// 我的设备列表（三套首页共用）：同一 uTools 账号下的其他电脑，显示在线 / 同局域网 / 免密状态
import { computed, ref } from 'vue';
import Icon from '@uremote/shared/ui/Icon.vue';

// 设备行“…”菜单：连上后直接打开文件传输 / 命令行 / 端口映射，或只看不操作
const menuFor = ref('');
const MENU = [
    ['fm', '传文件'],
    ['shell', '命令行'],
    ['tunnel', '端口映射'],
    ['watch', '仅观看']
];
function pick(item, kind) {
    menuFor.value = '';
    props.h.connectMine(item, kind === 'watch' ? { watch: true } : { panel: kind });
}

const props = defineProps({
    h: { type: Object, required: true },
    variant: { type: String, default: 'list' } // list | tiles | bubbles
});

const items = computed(() =>
    props.h.myDevices.list.map((item) => ({ ...item, lan: props.h.lan.peers.some((peer) => peer.code === item.code) }))
);
function status(item) {
    if (!item.online) return tr('离线');
    const parts = [item.lan ? '同一局域网' : '在线'];
    if (item.trust) parts.push('免密');
    return parts.map((p) => tr(p)).join(' · ');
}
</script>

<template>
    <template v-if="items.length">
        <div v-if="variant !== 'bubbles'" class="sub">{{ tr('我的设备 · 同一 uTools 账号') }}<button class="link" :title="tr('刷新在线状态')" @click="h.refreshMyDevices">{{ tr('刷新') }}</button><button v-if="h.wallDevices.value.length >= 2" class="link" :title="tr('同时查看多台在线设备的画面（SVIP）')" @click="h.openWall">{{ tr('屏幕墙') }}</button><button v-if="items.filter((i) => !i.online).length >= 2" class="link" :title="tr('给所有离线的设备发送开机信号')" @click="h.wakeAll">{{ tr('全部开机') }}</button></div>

        <div v-if="variant === 'list'" class="list">
            <div v-for="item in items" :key="item.code" class="dev" :class="{ off: !item.online }">
                <span class="ico" :class="{ on: item.online, lan: item.lan }"><Icon name="monitor" size="18" /></span>
                <span class="grow">
                    <span class="n ellipsis">{{ item.name || h.formatDeviceCode(item.code) }}</span>
                    <span class="s">{{ h.formatDeviceCode(item.code) }} · {{ item.os }} · {{ status(item) }}</span>
                </span>
                <button v-if="item.online" class="btn sm primary" @click="h.connectMine(item)">{{ tr('连接') }}</button>
                <button v-else class="btn sm" :title="tr('通过网络唤醒开机（需在对方 BIOS 与网卡中开启网络唤醒）')" @click="h.wake(item)">{{ tr('开机') }}</button>
                <button class="btn soft sm" :disabled="!item.online" :title="tr('请这台电脑远程协助我')" @click="h.askHelp(item)">{{ tr('求助') }}</button>
                <span v-if="item.online" class="more-wrap"><button class="btn soft sm icon-only" :title="tr('更多连接方式')" :aria-label="tr('更多连接方式')" :aria-expanded="menuFor === item.code" @click="menuFor = menuFor === item.code ? '' : item.code"><Icon name="more" size="15" /></button><span v-if="menuFor === item.code" class="dmenu" role="menu"><button v-for="m in MENU" :key="m[0]" role="menuitem" @click="pick(item, m[0])">{{ tr(m[1]) }}</button></span></span>
            </div>
        </div>

        <div v-else-if="variant === 'tiles'" class="tiles">
            <div v-for="item in items" :key="item.code" class="tile" :class="{ off: !item.online }">
                <span class="thumb"><span class="tag mono">{{ h.formatDeviceCode(item.code) }}</span><span class="dot" :class="{ on: item.online, lan: item.lan }"></span></span>
                <span class="n ellipsis">{{ item.name || tr('未命名设备') }}</span>
                <span class="s">{{ status(item) }}</span>
                <span class="acts">
                    <button v-if="item.online" class="btn sm primary" @click="h.connectMine(item)">{{ tr('连接') }}</button>
                    <button v-else class="btn sm" :title="tr('通过网络唤醒开机')" @click="h.wake(item)">{{ tr('开机') }}</button>
                    <button class="btn soft sm" :disabled="!item.online" @click="h.askHelp(item)">{{ tr('求助') }}</button>
                    <span v-if="item.online" class="more-wrap"><button class="btn soft sm icon-only" :title="tr('更多连接方式')" :aria-label="tr('更多连接方式')" :aria-expanded="menuFor === item.code" @click="menuFor = menuFor === item.code ? '' : item.code"><Icon name="more" size="15" /></button><span v-if="menuFor === item.code" class="dmenu" role="menu"><button v-for="m in MENU" :key="m[0]" role="menuitem" @click="pick(item, m[0])">{{ tr(m[1]) }}</button></span></span>
                </span>
            </div>
        </div>

        <template v-else>
            <button v-for="item in items.slice(0, 6)" :key="item.code" class="bubble" :class="{ off: !item.online }" :title="item.online ? status(item) : tr('离线：已填入设备码（要开机请到“我的设备”列表点“开机”）')" @click="item.online ? h.connectMine(item) : (h.form.code = h.formatDeviceCode(item.code))">
                <span class="av" :class="{ on: item.online, lan: item.lan }"><Icon name="monitor" size="22" /></span>
                <span class="n ellipsis">{{ item.name || h.formatDeviceCode(item.code) }}</span>
            </button>
        </template>
    </template>
</template>

<style scoped>
.sub { font-size: 11px; color: var(--text-3); padding: 8px 6px 2px; display: flex; align-items: center; gap: 8px; grid-column: 1 / -1; }
.link { border: 0; background: none; color: var(--accent); cursor: pointer; font-size: 11px; padding: 0; }
.dev { display: flex; align-items: center; gap: 10px; padding: 8px 6px; border-radius: var(--radius-sm); }
.dev:hover { background: var(--surface-2); }
.off { opacity: 0.6; }
.ico { width: 34px; height: 34px; border-radius: var(--radius-sm); background: var(--surface-2); display: flex; align-items: center; justify-content: center; flex: none; position: relative; }
.ico.on::after, .dot { content: ''; position: absolute; right: -2px; bottom: -2px; width: 10px; height: 10px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 2px var(--surface); }
.ico.lan::after, .dot.lan { background: var(--lan); }
.dot { display: none; right: 6px; top: 6px; bottom: auto; }
.dot.on { display: block; }
.n { display: block; font-weight: 600; font-size: 13px; }
.s { display: block; font-size: 12px; color: var(--text-3); }
.tiles { display: contents; }
.tile { text-align: left; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 10px; display: flex; flex-direction: column; gap: 4px; }
.thumb { height: 60px; border-radius: var(--radius); background: linear-gradient(160deg, var(--accent-soft), var(--surface-3)); position: relative; margin-bottom: 4px; }
.tag { position: absolute; left: 6px; top: 6px; font-size: 10px; padding: 2px 6px; border-radius: var(--radius-pill); background: var(--surface); color: var(--text-2); }
.acts { display: flex; gap: 6px; margin-top: 4px; }
.bubble { width: 84px; border: 0; background: transparent; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: 6px; }
.av { width: 54px; height: 54px; border-radius: calc(18px * var(--r)); background: var(--surface-2); display: flex; align-items: center; justify-content: center; font-size: 22px; position: relative; }
.av.on { background: var(--accent-soft); box-shadow: inset 0 0 0 2px var(--ok); }
.av.lan { box-shadow: inset 0 0 0 2px var(--lan); }
.more-wrap { position: relative; display: inline-flex; }
.icon-only { width: 30px; padding: 0; justify-content: center; }
.dmenu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 20; min-width: 112px; display: flex; flex-direction: column; padding: 4px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-lg); }
.dmenu button { padding: 7px 10px; border: 0; border-radius: var(--radius-sm); background: none; color: var(--text); font-size: 12px; text-align: left; cursor: pointer; }
.dmenu button:hover { background: var(--surface-2); }
.bubble .n { width: 100%; font-size: 12px; text-align: center; color: var(--text); }
</style>
