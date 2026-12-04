<script setup>
import { t as tr } from '@uremote/shared/i18n';
// 风格 0 · 设备中心（默认）：参考 UU 远程的排版——左侧列出全部设备（我的设备 / 收藏 / 最近 / 附近），
// 点一下右侧显示设备详情，可“进入桌面”或直接打开文件传输、终端、端口映射；
// 保留本机设备码、临时密码一键复制、邀请链接、扫码这些优势，放在“开始协助”页。
import { formatBytes } from '@uremote/shared/files';
import { ref, computed, watch, nextTick } from 'vue';
import Icon from '@uremote/shared/ui/Icon.vue';
import PasswordInput from '@uremote/shared/ui/PasswordInput.vue';
import { useHome, showToast, prewarmSession } from '@/useHome';
import { book, savedPassword, upsertItem, removeItem, forgetPassword } from '@/stores/addressbook';
import { renameRecent, setRecentNote, removeRecent } from '@/stores/recent';
import { accountKey } from '@/stores/mydevices';
import { thumbs, removeThumb } from '@/stores/thumbs';

const emit = defineEmits(['settings', 'book']);
const h = useHome();

// ---------- 设备列表（去重：我的设备 > 收藏 > 最近 > 附近） ----------
const lanCodes = computed(() => new Set(h.lan.peers.map((p) => p.code)));
const mine = computed(() => h.myDevices.list.map((d) => ({ ...d, kind: 'mine', lan: lanCodes.value.has(d.code) })));
const recentOf = (code) => h.recent.list.find((r) => r.code === code);
const favorites = computed(() => {
    const seen = new Set(mine.value.map((d) => d.code));
    return book.items.filter((b) => !seen.has(b.code)).map((b) => ({ code: b.code, name: b.name, note: b.note, kind: 'book', online: Boolean(h.recent.online[b.code]), lan: lanCodes.value.has(b.code), lastAt: recentOf(b.code)?.lastAt || 0 }));
});
const recents = computed(() => {
    const seen = new Set([...mine.value, ...favorites.value].map((d) => d.code));
    return h.recent.list.filter((r) => !seen.has(r.code)).slice(0, 10).map((r) => ({ ...r, kind: 'recent', online: Boolean(h.recent.online[r.code]), lan: lanCodes.value.has(r.code) }));
});
const nearby = computed(() => {
    const seen = new Set([...mine.value, ...favorites.value, ...recents.value].map((d) => d.code));
    return h.nearby.value.filter((p) => !seen.has(p.code)).map((p) => ({ code: p.code, name: p.name, kind: 'lan', online: true, lan: true }));
});
const all = computed(() => [...mine.value, ...favorites.value, ...recents.value, ...nearby.value]);
const sections = computed(() =>
    [
        { key: 'mine', title: '我的设备', hint: '同一 uTools 账号的电脑自动同步', items: mine.value },
        { key: 'book', title: '收藏设备', hint: '地址簿', items: favorites.value },
        { key: 'recent', title: '最近连接', hint: '', items: recents.value },
        { key: 'lan', title: '附近设备', hint: '同一局域网，直连最快', items: nearby.value }
    ].filter((s) => s.items.length)
);
const collapsed = ref({});
// ---------- 首页设备区（参考 RustDesk）：标签、搜索、排序、视图，选择会记住 ----------
const HUB_KEY = 'uremote.hubView';
const hub = ref((() => {
    try {
        const v = JSON.parse(localStorage.getItem(HUB_KEY) || '{}');
        return { tab: ['all', 'mine', 'book', 'recent', 'lan'].includes(v.tab) ? v.tab : 'all', sort: ['online', 'recent', 'name'].includes(v.sort) ? v.sort : 'online', view: v.view === 'list' ? 'list' : 'grid', q: '' };
    } catch {
        return { tab: 'all', sort: 'online', view: 'grid', q: '' };
    }
})());
watch(hub, (v) => {
    try {
        localStorage.setItem(HUB_KEY, JSON.stringify({ tab: v.tab, sort: v.sort, view: v.view }));
    } catch {
        /* 忽略 */
    }
}, { deep: true });
const KIND_TEXT = { mine: '我的设备', book: '收藏', recent: '最近连接', lan: '附近' };
const EMPTY_TEXT = { all: '还没有设备。在上方输入对方设备码连接一次，就会出现在这里', mine: '同一 uTools 账号登录的其他电脑会自动出现在这里', book: '在设备详情里点“收藏”，常用的电脑就会出现在这里', recent: '连接过的电脑会出现在这里', lan: '同一局域网里打开了 uRemote 的电脑会自动出现在这里' };
const hubTabs = computed(() => [
    { key: 'all', label: '全部', count: all.value.length },
    { key: 'mine', label: '我的设备', count: mine.value.length },
    { key: 'book', label: '收藏', count: favorites.value.length },
    { key: 'recent', label: '最近', count: recents.value.length },
    { key: 'lan', label: '附近', count: nearby.value.length }
]);
const lastAtOf = (d) => d.lastAt || recentOf(d.code)?.lastAt || 0;
const hubList = computed(() => {
    const k = hub.value.q.trim().toLowerCase().replace(/[\s-]/g, '');
    let list = hub.value.tab === 'all' ? all.value : all.value.filter((d) => d.kind === hub.value.tab);
    if (k) list = list.filter((d) => [d.name, d.code, d.note, recentOf(d.code)?.note].some((x) => String(x || '').toLowerCase().replace(/[\s-]/g, '').includes(k)));
    const byName = (a, b) => nameOf(a).localeCompare(nameOf(b), 'zh-CN');
    const sorted = [...list];
    if (hub.value.sort === 'name') sorted.sort(byName);
    else if (hub.value.sort === 'recent') sorted.sort((a, b) => lastAtOf(b) - lastAtOf(a) || byName(a, b));
    else sorted.sort((a, b) => Number(b.online) - Number(a.online) || lastAtOf(b) - lastAtOf(a) || byName(a, b));
    return sorted;
});
function relTime(ms) {
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return tr('刚刚');
    if (m < 60) return tr('{n} 分钟前', { n: m });
    if (m < 1440) return tr('{n} 小时前', { n: Math.round(m / 60) });
    return tr('{n} 天前', { n: Math.round(m / 1440) });
}
/** 列表里的“连接”：打开设备详情后直接连接 */
function enterSoon() {
    setTimeout(() => {
        const d = current.value;
        // 没记密码、不是免密的设备：先停在详情里输入密码（不填再点连接才发“请求控制”），不直接打扰对方
        if (d && !mineKeyless(d) && !savedPassword(d.code) && !password.value) {
            showToast('请输入对方密码；不填直接点连接，会请对方在电脑上点“允许”');
            return nextTick(() => heroPwd.value?.focus());
        }
        enter();
    }, 0);
}
const heroPwd = ref(null);
// 设备多时可以搜索（名称、设备码、备注）
const search = ref('');
const filtered = computed(() => {
    const k = search.value.trim().toLowerCase().replace(/[\s-]/g, '');
    if (!k) return sections.value;
    const hit = (d) => [d.name, d.code, d.note].some((v) => String(v || '').toLowerCase().replace(/[\s-]/g, '').includes(k));
    return sections.value.map((s) => ({ ...s, items: s.items.filter(hit) })).filter((s) => s.items.length);
});
// 设备菜单：改名、备注、从列表移除
const menuOpen = ref(false);
const editing = ref(null); // { name, note }
function startEdit() {
    menuOpen.value = false;
    const d = current.value;
    editing.value = { name: d.name || '', note: d.note || recentOf(d.code)?.note || '' };
}
function saveEdit() {
    const d = current.value;
    const e = editing.value;
    editing.value = null;
    if (!d || !e) return;
    const name = e.name.trim().slice(0, 40);
    const note = e.note.trim().slice(0, 200);
    if (book.items.some((b) => b.code === d.code)) {
        const item = book.items.find((b) => b.code === d.code);
        upsertItem({ ...item, name, note, remember: undefined });
    }
    if (recentOf(d.code)) {
        renameRecent(d.code, name);
        setRecentNote(d.code, note);
    }
    if (!book.items.some((b) => b.code === d.code) && !recentOf(d.code)) upsertItem({ code: d.code, name, note });
    showToast('已保存');
}
const removeArmed = ref(false);
let removeTimer = null;
function removeCurrent() {
    if (!removeArmed.value) {
        removeArmed.value = true; // 防误点：点两次才删除
        clearTimeout(removeTimer);
        removeTimer = setTimeout(() => (removeArmed.value = false), 3000);
        return;
    }
    removeArmed.value = false;
    menuOpen.value = false;
    const d = current.value;
    if (!d) return;
    if (d.kind === 'book') removeItem(d.code);
    else if (d.kind === 'recent') removeRecent(d.code);
    if (d.kind !== 'mine' && !recentOf(d.code) && !book.items.some((b) => b.code === d.code)) removeThumb(d.code);
    selCode.value = '';
    showToast(d.kind === 'book' ? '已从地址簿删除' : '已从最近连接移除');
}

// ---------- 当前选中 ----------
const selCode = ref(''); // '' = 开始协助页
const current = computed(() => all.value.find((d) => d.code === selCode.value) || null);
watch(
    () => current.value?.code,
    (code) => code && prewarmSession()
);
watch(selCode, () => {
    password.value = ''; // 只在换设备时清空，刷新在线状态不打断输入
    editing.value = null;
    menuOpen.value = false;
});
watch(
    () => all.value.length,
    (n) => n <= 6 && (search.value = '') // 搜索框隐藏时清掉关键字
);
watch(current, (d) => {
    if (selCode.value && !d) selCode.value = '';
});
const password = ref('');
const nameOf = (d) => d?.name || h.formatDeviceCode(d?.code);
const isFav = computed(() => current.value && book.items.some((b) => b.code === current.value.code));
// 免密：我的设备已开启且本机有账号密钥，或地址簿里记住了密码
const mineKeyless = (d) => d.kind === 'mine' && d.trust && Boolean(accountKey());
const passwordless = computed(() => (book.pwRev, current.value && (mineKeyless(current.value) || Boolean(savedPassword(current.value.code))))); // pwRev：忘掉密码后重新判断
/** 上次远程时对方没给的权限：对应按钮置灰并说明（不用点进去才知道） */
const lastPerms = computed(() => (current.value ? recentOf(current.value.code)?.perms || {} : {}));
const permOff = (key) => lastPerms.value[key] === false;
function statusOf(d) {
    if (!d.online) return tr(d.kind === 'mine' || d.kind === 'book' || d.kind === 'recent' ? '离线' : '未知');
    return tr(d.lan ? '同一局域网' : '在线');
}
function osMark(os) {
    if (/mac/i.test(os || '')) return 'mac';
    if (/linux/i.test(os || '')) return 'linux';
    return 'win';
}

// ---------- 操作 ----------
function forgetSaved() {
    if (!current.value) return;
    forgetPassword(current.value.code);
    showToast(tr('已忘记这台电脑的密码'));
}
function enter(panel = '', watch = false) {
    const d = current.value;
    if (!d) return;
    const extra = { ...(panel ? { panel } : {}), ...(watch ? { watch: true } : {}) };
    if (mineKeyless(d)) return h.connectMine(d, extra);
    const saved = savedPassword(d.code);
    h.connect(d.code, saved || password.value, nameOf(d), extra);
}
function toggleFav() {
    const d = current.value;
    if (!d || isFav.value) return emit('book');
    try {
        upsertItem({ code: d.code, name: d.name || '', note: d.note || '' });
        showToast('已收藏到地址簿，可在地址簿里分组、记住密码');
    } catch (error) {
        showToast(error.message, 'error');
    }
}
function copyTarget() {
    h.form.code = h.formatDeviceCode(current.value.code);
    Promise.resolve(navigator.clipboard?.writeText(current.value.code))
        .then(() => showToast('已复制设备码'))
        .catch(() => showToast('复制失败，请手动选择设备码复制', 'error'));
}
const lastText = (ms) => (ms ? new Date(ms).toLocaleString() : '');
/** 累计远程：次数 · 时长 · 流量（中继占比） */
function statsText(s) {
    const h = Math.floor(s.seconds / 3600);
    const m = Math.round((s.seconds % 3600) / 60);
    const time = h ? tr('{h} 小时 {m} 分', { h, m }) : tr('{m} 分钟', { m: m || 1 });
    const relay = s.bytes > 0 && s.relayBytes > 0 ? tr('，中继 {p}%', { p: Math.max(1, Math.round((s.relayBytes / s.bytes) * 100)) }) : '';
    return `${tr('{n} 次', { n: s.count })} · ${time} · ${formatBytes(s.bytes)}${relay}`;
}
</script>

<template>
    <div class="hub">
        <aside class="side">
            <div class="brand">
                <span class="logo"></span><b>uRemote</b>
                <span class="grow"></span>
                <button class="state" :class="{ on: h.device.online, busy: h.controlled.sessions.length, off: !h.device.online && !h.controlled.sessions.length }" :title="h.device.online ? tr(h.statusText.value) : tr(h.statusText.value) + tr('（点击重新连接）')" @click="h.reconnectServer()">{{ h.controlled.sessions.length ? tr('被控中') : h.device.online ? tr('在线') : tr('离线 · 重连') }}</button>
            </div>
            <nav class="nav">
                <button class="nav-it start" :class="{ on: !selCode }" @click="selCode = ''">
                    <span class="ni-ico">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>
                    </span>
                    <span class="grow">{{ tr('开始协助') }}</span>
                    <small class="mono">{{ h.codeText.value }}</small>
                </button>
                <input v-if="all.length > 6" v-model="search" class="side-search" :placeholder="tr('搜索设备名称、设备码、备注')" spellcheck="false" />
                <template v-for="s in filtered" :key="s.key">
                    <button class="nav-h" :aria-expanded="!collapsed[s.key]" :title="collapsed[s.key] ? tr('展开') : tr('收起')" @click="collapsed[s.key] = !collapsed[s.key]">
                        <svg class="chev" :class="{ shut: collapsed[s.key] }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
                        <span class="grow">{{ tr(s.title) }}</span>
                        <span class="count">{{ s.items.length }}</span>
                    </button>
                    <template v-if="!collapsed[s.key] || search">
                        <button v-for="d in s.items" :key="s.key + d.code" class="nav-it dev" :class="{ on: selCode === d.code, off: !d.online }" :title="`${nameOf(d)} · ${h.formatDeviceCode(d.code)} · ${statusOf(d)}`" @click="selCode = d.code">
                            <span class="dot" :class="{ on: d.online, lan: d.lan }"></span>
                            <span class="os" :class="osMark(d.os)"></span>
                            <span class="grow ellipsis">{{ nameOf(d) }}</span>
                            <small v-if="d.lan" class="lan-tag">{{ tr('局域网') }}</small>
                        </button>
                    </template>
                </template>
                <div v-if="search && !filtered.length" class="nav-empty">{{ tr('没有匹配的设备') }}</div>
                <div v-if="!sections.length" class="nav-empty">{{ tr('连接过的电脑、同账号的电脑、收藏的电脑会列在这里') }}</div>
            </nav>
            <div class="side-foot">
                <button v-if="h.wallDevices.value.length >= 2" class="nav-it" :title="tr('同时查看多台在线设备的画面（SVIP）')" @click="h.openWall">
                    <span class="ni-ico"><Icon name="monitor" /></span><span class="grow">{{ tr('屏幕墙') }}</span><small class="count">{{ h.wallDevices.value.length }}</small>
                </button>
                <button v-if="mine.filter((d) => !d.online).length >= 2" class="nav-it" :title="tr('给所有离线的我的设备发送开机信号（需对方支持网络唤醒）')" @click="h.wakeAll">
                    <span class="ni-ico"><Icon name="power" /></span><span class="grow">{{ tr('全部开机') }}</span>
                </button>
                <button class="nav-it" @click="emit('book')">
                    <span class="ni-ico"><Icon name="book" /></span><span class="grow">{{ tr('地址簿') }}</span>
                </button>
                <button class="nav-it" @click="emit('settings')">
                    <span class="ni-ico"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg></span><span class="grow">{{ tr('设置') }}</span>
                </button>
            </div>
        </aside>

        <main class="main">
            <div v-if="h.controlled.sessions.length" class="banner">
                <span>{{ tr('你的电脑正在被远程控制') }}</span>
                <button class="btn danger sm" @click="h.endControlled">{{ tr('全部断开') }}</button>
            </div>

            <!-- 开始协助：本机设备码 + 连接别人 -->
            <template v-if="!current">
                <h1 class="page-title">{{ tr('开始协助') }}</h1>
                <div class="start-grid">
                    <section class="card me">
                        <div class="card-h">{{ tr('让别人控制本机') }} <span class="hint">{{ tr('把下面两项告诉对方') }}</span><span class="grow"></span><button class="btn ghost sm demo-btn" :disabled="Boolean(h.controlled.broadcast)" :title="tr('把本机屏幕同时给多人看（只能看不能操作）')" @click="h.beginBroadcast"><Icon name="monitor" size="14" />{{ tr('演示') }}</button></div>
                        <div class="kv">
                            <span class="k">{{ tr('设备码') }}</span>
                            <span class="v code mono">{{ h.codeText.value || '— — —' }}</span>
                            <button class="btn soft sm" @click="h.copyCode">{{ tr('复制') }}</button>
                        </div>
                        <div class="kv">
                            <span class="k">{{ tr('临时密码') }}</span>
                            <span class="v pwd mono">{{ h.settings.tempPasswordOn === false ? tr('已关闭') : h.device.tempPassword }}</span>
                            <button class="btn soft sm" @click="h.copyPassword">{{ tr('复制') }}</button>
                            <button class="btn soft sm icon-btn" :title="tr('换一个临时密码')" :aria-label="tr('换一个临时密码')" @click="h.refreshPassword"><Icon name="refresh" size="15" /></button>
                        </div>
                        <div class="hint pw-policy">{{ h.settings.tempPasswordPolicy === 'session' ? tr('每次远程结束后自动更换') : h.settings.tempPasswordPolicy === 'daily' ? tr('每天自动更换') : tr('不自动更换') }}{{ h.device.unattended ? tr(' · 已开启无人值守，也可用固定密码连接') : '' }}</div>
                        <div class="row acts">
                            <button class="btn primary sm" @click="h.copyCredentials">{{ tr('复制设备码和密码') }}</button>
                            <button class="btn soft sm" @click="h.copyInvite"><Icon name="link" size="15" />{{ tr('邀请链接') }}</button>
                            <button class="btn soft sm" @click="h.ui.qrOpen = true"><Icon name="qr" size="15" />{{ tr('扫码连接') }}</button>
                        </div>
                    </section>
                    <section class="card">
                        <div class="card-h">{{ tr('控制别人的电脑') }} <span class="hint">{{ tr('可直接粘贴对方发来的整段信息') }}</span></div>
                        <input v-model="h.form.code" class="input code-input" :placeholder="tr('对方设备码（或局域网 IP）')" maxlength="15" inputmode="numeric" @keydown.enter="$refs.pwd.focus()" @paste="h.pasteCredentials" />
                        <PasswordInput ref="pwd" v-model="h.form.password" class="input" :placeholder="tr('对方密码（不填则请求对方允许）')" style="margin-top: 10px" @keydown.enter="h.connect()" @paste="h.pasteCredentials" />
                        <button class="btn primary lg block" style="margin-top: 12px" @click="h.connect()">{{ h.form.password.trim() || !h.form.code.trim() ? tr('远程控制') : tr('请求对方允许') }}</button>
                    </section>
                </div>
                <section class="devs">
                    <div class="devs-bar">
                        <div class="devs-tabs" role="tablist">
                            <button v-for="t in hubTabs" :key="t.key" role="tab" :aria-selected="hub.tab === t.key" :class="{ on: hub.tab === t.key, zero: !t.count && t.key !== 'all' }" @click="hub.tab = t.key">{{ tr(t.label) }}<small>{{ t.count }}</small></button>
                        </div>
                        <span class="grow"></span>
                        <label class="devs-search"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg><input v-model="hub.q" :placeholder="tr('搜索设备')" :title="tr('按名称、设备码、备注搜索')" spellcheck="false" /></label>
                        <select v-model="hub.sort" class="devs-sort" :title="tr('排序')">
                            <option value="online">{{ tr('在线优先') }}</option>
                            <option value="recent">{{ tr('最近使用') }}</option>
                            <option value="name">{{ tr('按名称') }}</option>
                        </select>
                        <div class="devs-view" role="group" :aria-label="tr('视图')">
                            <button :class="{ on: hub.view === 'grid' }" :title="tr('卡片')" :aria-label="tr('卡片视图')" @click="hub.view = 'grid'"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></svg></button>
                            <button :class="{ on: hub.view === 'list' }" :title="tr('列表')" :aria-label="tr('列表视图')" @click="hub.view = 'list'"><Icon name="menu" size="15" /></button>
                        </div>
                    </div>
                    <div v-if="hubList.length && hub.view === 'grid'" class="dev-grid">
                        <div v-for="d in hubList" :key="'g' + d.code" class="dev-card" :class="{ off: !d.online }" role="button" tabindex="0" :title="`${nameOf(d)}：查看详情`" @mouseenter="d.online && prewarmSession()" @click="selCode = d.code" @keydown.enter.self="selCode = d.code" @keydown.space.self.prevent="selCode = d.code">
                            <span class="thumb" :class="[osMark(d.os), { shot: thumbs[d.code] }]" :style="thumbs[d.code] ? { backgroundImage: `url(${thumbs[d.code].img})` } : null"><span class="dot" :class="{ on: d.online, lan: d.lan }"></span></span>
                            <b class="ellipsis">{{ nameOf(d) }}</b>
                            <span class="card-foot">
                                <small class="st" :class="{ on: d.online, lan: d.lan }"><i></i>{{ statusOf(d) }}</small>
                                <button class="btn sm card-go" :class="d.online ? 'primary' : 'soft'" :title="d.online ? tr('连接这台电脑') : tr('对方可能离线，仍可尝试连接')" @click.stop="(selCode = d.code), enterSoon()">{{ tr('连接') }}</button>
                            </span>
                        </div>
                    </div>
                    <div v-else-if="hubList.length" class="dev-list">
                        <div v-for="d in hubList" :key="'l' + d.code" class="dev-row" :class="{ off: !d.online }" role="button" tabindex="0" @mouseenter="d.online && prewarmSession()" @click="selCode = d.code" @keydown.enter.self="selCode = d.code" @keydown.space.self.prevent="selCode = d.code">
                            <span class="dr-dot" :class="{ on: d.online, lan: d.lan }"></span>
                            <b class="ellipsis">{{ nameOf(d) }}</b>
                            <span class="mono dr-code">{{ h.formatDeviceCode(d.code) }}</span>
                            <span class="dr-kind">{{ tr(KIND_TEXT[d.kind] || '') }}</span>
                            <span class="dr-last">{{ lastAtOf(d) ? relTime(lastAtOf(d)) : '' }}</span>
                            <button class="btn soft sm" @click.stop="(selCode = d.code), enterSoon()">{{ tr('连接') }}</button>
                        </div>
                    </div>
                    <div v-else class="devs-empty"><Icon :name="hub.q ? 'info' : 'monitor'" size="28" /><p>{{ hub.q ? tr('没有匹配的设备，换个关键词试试') : tr(EMPTY_TEXT[hub.tab]) }}</p></div>
                </section>
            </template>

            <!-- 设备详情 -->
            <template v-else>
                <div class="dev-head">
                    <span class="pill" :class="{ on: current.online, lan: current.lan }"><i></i>{{ statusOf(current) }}</span>
                    <h1 class="ellipsis">{{ nameOf(current) }}</h1>
                    <span class="grow"></span>
                    <button class="btn soft sm fav-btn" :class="{ faved: isFav }" :title="isFav ? tr('在地址簿中编辑') : tr('收藏到地址簿，以后在“收藏设备”里直接找到')" @click="toggleFav"><Icon name="star" size="15" />{{ isFav ? tr('已收藏') : tr('收藏') }}</button>
                    <div class="more-wrap">
                        <button class="btn soft sm icon-btn more-btn" :title="tr('更多操作')" :aria-label="tr('更多操作')" @click="menuOpen = !menuOpen"><Icon name="more" size="18" /></button>
                        <div v-if="menuOpen" class="more-menu" @mouseleave="(menuOpen = false), (removeArmed = false)">
                            <button v-if="current.kind !== 'mine'" @click="startEdit">{{ tr('修改名称和备注') }}</button>
                            <button @click="copyTarget(), (menuOpen = false)">{{ tr('复制设备码') }}</button>
                            <template v-if="current.kind === 'book' || current.kind === 'recent'"><hr /><button class="danger" @click="removeCurrent">{{ removeArmed ? tr('再点一次确认（不影响对方电脑）') : current.kind === 'book' ? tr('从地址簿删除') : tr('从最近连接移除') }}</button></template>
                        </div>
                    </div>
                </div>
                <div v-if="editing" class="edit-card">
                    <input v-model="editing.name" class="input" maxlength="40" :placeholder="tr('名称，例如：客户-王总电脑')" @keydown.enter="!$event.isComposing && saveEdit()" @keydown.esc="editing = null" />
                    <input v-model="editing.note" class="input" maxlength="200" :placeholder="tr('备注（可选）')" @keydown.enter="!$event.isComposing && saveEdit()" @keydown.esc="editing = null" />
                    <button class="btn primary sm" @click="saveEdit">{{ tr('保存') }}</button>
                    <button class="btn soft sm" @click="editing = null">{{ tr('取消') }}</button>
                </div>
                <div class="hero" :class="[osMark(current.os), { off: !current.online, shot: thumbs[current.code] }]" :style="thumbs[current.code] ? { backgroundImage: `linear-gradient(rgba(15,23,42,0.35), rgba(15,23,42,0.55)), url(${thumbs[current.code].img})` } : null">
                    <div class="hero-meta">
                        <span class="mono">{{ h.formatDeviceCode(current.code) }}</span>
                        <span v-if="current.os">{{ current.os }}</span>
                        <span v-if="thumbs[current.code]">{{ tr('上次画面') }} {{ lastText(thumbs[current.code].at) }}</span>
                    </div>
                    <div class="hero-center">
                        <template v-if="current.online || current.kind !== 'mine'">
                            <PasswordInput v-if="!passwordless" ref="heroPwd" v-model="password" class="input hero-pwd" :placeholder="tr('对方密码（不填则请求对方允许）')" @keydown.enter="enter()" />
                            <button class="enter" @click="enter()"><Icon name="monitor" size="18" />{{ current.online ? tr('进入桌面') : tr('仍然尝试连接') }}</button>
                            <small v-if="!current.online" class="hero-tip">{{ tr('对方可能没开机或没打开 uTools，也可以试试连接') }}</small>
                        </template>
                        <template v-else>
                            <div class="hero-off">{{ tr('设备离线') }}</div>
                            <button class="enter ghosty" @click="h.wake(current)">{{ tr('发送开机信号') }}</button>
                            <small class="hero-tip">{{ tr('需要对方开启网络唤醒，且同一局域网内有在线的电脑代发') }}</small>
                        </template>
                    </div>
                </div>
                <div class="actbar">
                    <button :disabled="current.kind === 'mine' && !current.online" :title="tr('只看对方屏幕，鼠标键盘不会误操作；随时可切换为控制')" @click="enter('', true)">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="12" rx="2" /><path d="M10 9l4 2-4 2z" /><path d="M8 21h8" /></svg>{{ tr('观看模式') }}
                    </button>
                    <button :disabled="(current.kind === 'mine' && !current.online) || permOff('files')" :title="permOff('files') ? tr('上次连接时对方没有允许传输文件') : ''" @click="enter('fm')">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><path d="M9 13h6M13 11l2 2-2 2" /></svg>{{ tr('文件传输') }}
                    </button>
                    <button :disabled="(current.kind === 'mine' && !current.online) || permOff('shell')" :title="permOff('shell') ? tr('上次连接时对方没有允许命令行（对方可在确认窗口或设置里勾选）') : ''" @click="enter('shell')">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9l3 3-3 3M12 15h5" /></svg>{{ tr('终端') }}
                    </button>
                    <button :disabled="(current.kind === 'mine' && !current.online) || permOff('tunnel')" :title="permOff('tunnel') ? tr('上次连接时对方没有允许端口映射') : ''" @click="enter('tunnel')">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="7" height="10" rx="2" /><rect x="15" y="7" width="7" height="10" rx="2" /><path d="M9 12h6" /></svg>{{ tr('端口映射') }}
                    </button>
                    <button v-if="current.kind === 'mine'" :disabled="!current.online" :title="tr('请这台电脑远程协助我')" @click="h.askHelp(current)">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" /><path d="M9.5 9a2.5 2.5 0 0 1 5 0c0 1.7-2.5 2-2.5 4M12 17h.01" /></svg>{{ tr('求助') }}
                    </button>
                    <button v-if="current.kind === 'mine'" :disabled="current.online" :title="tr('通过网络唤醒开机')" @click="h.wake(current)">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v9" /><path d="M6.3 6.3a8 8 0 1 0 11.4 0" /></svg>{{ tr('开机') }}
                    </button>
                    <button @click="copyTarget">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>{{ tr('复制设备码') }}
                    </button>
                </div>
                <div class="info">
                    <div><span>{{ tr('设备码') }}</span><b class="mono">{{ h.formatDeviceCode(current.code) }}</b></div>
                    <div><span>{{ tr('来源') }}</span><b>{{ { mine: tr('我的设备（同一 uTools 账号）'), book: tr('地址簿收藏'), recent: tr('最近连接'), lan: tr('同一局域网自动发现') }[current.kind] }}</b></div>
                    <div v-if="current.kind === 'mine'"><span>{{ tr('免密连接') }}</span><b>{{ mineKeyless(current) ? tr('已开启，可直接进入') : savedPassword(current.code) ? tr('已记住密码，可直接进入') : current.trust ? tr('已开启，但这台电脑还没同步到账号密钥（需输入密码）') : tr('未开启（需输入密码）') }}</b></div>
                    <div v-else-if="passwordless"><span>{{ tr('密码') }}</span><b>{{ tr('已记住，可直接进入') }} <button class="link-btn" @click="forgetSaved">{{ tr('忘记密码') }}</button></b></div>
                    <div v-if="current.lastAt || recentOf(current.code)?.lastAt"><span>{{ tr('上次连接') }}</span><b>{{ lastText(current.lastAt || recentOf(current.code)?.lastAt) }}</b></div>
                    <div v-if="current.note || recentOf(current.code)?.note"><span>{{ tr('备注') }}</span><b>{{ current.note || recentOf(current.code)?.note }}</b></div>
                    <div v-if="recentOf(current.code)?.stats?.count"><span>{{ tr('累计远程') }}</span><b>{{ statsText(recentOf(current.code).stats) }}</b></div>
                    <div v-if="recentOf(current.code)?.stats?.monthRelay"><span>{{ tr('本月走中继') }}</span><b>{{ formatBytes(recentOf(current.code).stats.monthRelay) }}</b></div>
                </div>
            </template>
        </main>
    </div>
</template>

<style scoped>
.link-btn { border: 0; background: none; padding: 0 0 0 6px; color: var(--accent); font-size: 12px; cursor: pointer; }
.hub { height: 100%; display: flex; --extras-left: 232px; }
.side { width: 232px; flex: none; display: flex; flex-direction: column; background: var(--surface); border-right: 1px solid var(--border); min-height: 0; }
.brand { height: 48px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 12px 0 16px; }
.brand b { font-size: 14px; }
.logo { flex: none; width: 22px; height: 22px; border-radius: var(--radius-sm); background: linear-gradient(135deg, var(--accent), var(--accent-hover)); }
.state { white-space: nowrap; flex: none; height: 20px; padding: 0 8px; border: 0; border-radius: var(--radius-pill); background: var(--surface-2); color: var(--text-3); font-size: 11px; display: inline-flex; align-items: center; cursor: default; }
.state.off { cursor: pointer; color: var(--danger); }
.state.off:hover { background: color-mix(in srgb, var(--danger) 12%, transparent); }
.state.on { background: color-mix(in srgb, var(--ok) 14%, transparent); color: var(--ok); }
.state.busy { background: var(--accent-soft); color: var(--accent); }
.nav { flex: 1; min-height: 0; overflow: auto; padding: 4px 8px; display: flex; flex-direction: column; gap: 1px; }
.nav-it { width: 100%; display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 10px; border: 0; border-radius: var(--radius); background: transparent; color: var(--text); font-size: 13px; cursor: pointer; text-align: left; position: relative; }
.nav-it:hover { background: var(--surface-2); }
.nav-it.on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.nav-it.on::before { content: ''; position: absolute; left: -8px; top: 9px; bottom: 9px; width: 3px; border-radius: 2px; background: var(--accent); }
.nav-it.off { color: var(--text-3); }
.nav-it small { color: var(--text-3); font-size: 11px; font-weight: 400; }
.nav-it.start { height: 42px; margin-bottom: 4px; }
.ni-ico { width: 20px; display: inline-flex; justify-content: center; color: var(--text-2); }
.nav-it.on .ni-ico { color: var(--accent); }
.nav-h { display: flex; align-items: center; gap: 6px; width: 100%; height: 30px; margin-top: 8px; padding: 0 8px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-3); font-size: 12px; font-weight: 600; letter-spacing: 0.02em; cursor: pointer; text-align: left; transition: background var(--t-fast), color var(--t-fast); }
.nav-h:hover { color: var(--text); background: var(--surface-2); }
.nav-h .count { min-width: 20px; height: 18px; padding: 0 6px; border-radius: var(--radius-pill); background: var(--surface-2); color: var(--text-3); font-size: 11px; font-weight: 600; line-height: 18px; text-align: center; }
.nav-h:hover .count { background: var(--surface); }
.chev { flex: none; color: var(--text-3); transition: transform 0.15s; }
.chev.shut { transform: rotate(-90deg); }
.dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--text-3); opacity: 0.5; }
.dot.on { background: var(--ok); opacity: 1; box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 18%, transparent); }
.os { flex: none; width: 16px; height: 16px; border-radius: 4px; background: var(--accent); opacity: 0.85; mask: var(--os-mask) center / 14px no-repeat; -webkit-mask: var(--os-mask) center / 14px no-repeat; }
.os, .thumb, .hero { --os-mask: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><path d='M1 2.5 7 1.7v5.6H1zM8 1.6l7-1v6.7H8zM1 8.3h6v5.6l-6-.8zM8 8.3h7V15l-7-1z'/></svg>"); }
.os.mac, .thumb.mac, .hero.mac { --os-mask: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><path d='M11.2 8.5c0-1.5 1.2-2.2 1.3-2.3-.7-1-1.8-1.2-2.2-1.2-.9-.1-1.8.6-2.3.6s-1.2-.5-2-.5C4.9 5.1 3.9 5.7 3.3 6.7c-1.2 2-.3 5 .9 6.7.6.8 1.2 1.7 2.1 1.7.8 0 1.2-.5 2.1-.5s1.3.5 2.2.5c.9 0 1.4-.8 2-1.7.6-.9.9-1.8.9-1.9-.1 0-1.9-.7-2.3-3zM9.7 3.9c.5-.6.8-1.4.7-2.2-.7 0-1.5.5-2 1.1-.4.5-.8 1.3-.7 2.1.8.1 1.5-.4 2-1z'/></svg>"); }
.os.linux, .thumb.linux, .hero.linux { --os-mask: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><path d='M8 1c-1.6 0-2.4 1.4-2.4 3.2 0 1.1-.6 2-1.3 3.1C3.5 8.6 2.8 10 3.4 11.6c.5 1.3 2 2.4 4.6 2.4s4.1-1.1 4.6-2.4c.6-1.6-.1-3-.9-4.3-.7-1.1-1.3-2-1.3-3.1C10.4 2.4 9.6 1 8 1z'/></svg>"); }
.lan-tag { color: var(--ok) !important; }
.side-search { margin: 2px 2px 4px; height: 30px; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text); font-size: 12px; outline: none; }
.side-search:focus { border-color: var(--accent); background: var(--surface); }
.more-wrap { position: relative; }
.more-menu { position: absolute; right: 0; top: 34px; z-index: 20; min-width: 160px; padding: 4px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-lg); display: flex; flex-direction: column; }
.more-menu button { height: 32px; padding: 0 10px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text); font-size: 13px; text-align: left; cursor: pointer; }
.more-menu button:hover { background: var(--surface-2); }
.more-menu button.danger { color: var(--danger); }
.more-menu hr { margin: 4px 0; border: 0; border-top: 1px solid var(--border); }
.icon-btn { display: inline-flex; align-items: center; justify-content: center; min-width: 32px; padding: 0 8px; }
.more-btn { min-width: 36px; height: 32px; }
.fav-btn { display: inline-flex; align-items: center; gap: 6px; height: 32px; }
.fav-btn.faved { color: #d97706; }
.fav-btn.faved :deep(svg) { fill: currentColor; }
.edit-card { display: grid; grid-template-columns: 1fr 1.4fr auto auto; gap: 8px; align-items: center; margin-bottom: 12px; padding: 10px; border: 1px solid var(--accent); border-radius: var(--radius-lg); background: var(--surface); }
.edit-card .input { height: 34px; }
.nav-empty { padding: 14px 10px; color: var(--text-3); font-size: 12px; line-height: 1.6; }
.side-foot { flex: none; padding: 6px 8px 10px; border-top: 1px solid var(--border); }
.main { flex: 1; min-width: 0; overflow: auto; padding: 18px 22px 80px; }
.banner { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; padding: 8px 12px; border-radius: var(--radius); background: var(--accent-soft); color: var(--accent); font-size: 13px; }
.banner span { flex: 1; }
.page-title, .dev-head h1 { margin: 0; font-size: 20px; font-weight: 700; }
.page-title { margin-bottom: 14px; }
.start-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; }
.start-grid > .card:nth-child(2) { order: -1; } /* 宽窄窗口一致：“控制别人的电脑”在前（大多数人打开是要连别人） */
.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 16px; }
.card-h { font-size: 13px; font-weight: 600; margin-bottom: 12px; display: flex; align-items: baseline; gap: 8px; }
.card-h .demo-btn { flex: none; align-self: center; margin: -6px -6px -6px 0; font-weight: 400; }
.card-h { white-space: nowrap; min-width: 0; }
.card-h .hint { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.kv { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.kv .k { width: 56px; flex: none; font-size: 12px; color: var(--text-3); }
:root[lang='en'] .kv .k { width: 128px; } /* 英文标签（Temporary password）更长：不折行、与数值对齐 */
.kv .v { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.code { font-size: 24px; font-weight: 700; letter-spacing: 1.5px; white-space: nowrap; }
.pwd { font-size: 19px; font-weight: 600; letter-spacing: 1.5px; white-space: nowrap; }
.pw-policy { margin: 0 0 10px 64px; }
.acts { flex-wrap: wrap; gap: 6px; }
.acts .btn { padding: 0 10px; gap: 4px; }
.acts .btn .ic { width: 14px; height: 14px; }
.devs { margin-top: 20px; }
.devs-bar { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; } /* 放得下一行；放不下时右侧工具换到下一行，分类标签始终完整可见 */
.devs-bar > * { flex-shrink: 0; }
.devs-bar > .devs-tabs { flex-shrink: 0; margin-right: auto; }
.devs-tabs { display: flex; gap: 2px; padding: 3px; border-radius: var(--radius); background: var(--surface-2); min-width: 0; overflow-x: auto; scrollbar-width: none; }
.devs-tabs::-webkit-scrollbar { display: none; }
.devs-tabs button { flex: none; white-space: nowrap; display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 10px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-2); font-size: 13px; cursor: pointer; }
.devs-tabs button small { color: var(--text-3); font-size: 11px; }
.devs-tabs button.zero:not(.on) { opacity: 0.5; }
.devs-tabs button.on { background: var(--surface); color: var(--text); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
.devs-search { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text-3); }
.devs-search input { width: 76px; border: 0; outline: 0; background: transparent; color: var(--text); font: inherit; font-size: 13px; }
.devs-sort { height: 32px; padding: 0 8px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text); font-size: 13px; }
.devs-view { display: flex; padding: 2px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.devs-view button { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 26px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-3); cursor: pointer; }
.devs-view button.on { background: var(--surface-2); color: var(--accent); }
.dev-list { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); overflow: hidden; }
.dev-row { display: grid; grid-template-columns: 10px minmax(120px, 1.4fr) 110px 80px 90px auto; align-items: center; gap: 12px; padding: 9px 14px; border-top: 1px solid var(--border); cursor: pointer; font-size: 13px; }
.dev-row:first-child { border-top: 0; }
.dev-row:hover { background: var(--surface-2); }
.dev-row.off b { color: var(--text-2); }
.dr-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--text-3); opacity: 0.5; }
.dr-dot.on { background: #16a34a; opacity: 1; }
.dr-code, .dr-kind, .dr-last { color: var(--text-3); font-size: 12px; }
.devs-empty { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 32px 16px; border: 1px dashed var(--border); border-radius: var(--radius-lg); color: var(--text-3); text-align: center; }
.devs-empty p { margin: 0; font-size: 13px; }
.sec-title { margin: 22px 0 10px; font-size: 13px; font-weight: 600; display: flex; gap: 8px; align-items: baseline; }
.dev-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.dev-card { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: 10px; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); cursor: pointer; text-align: left; color: var(--text); transition: border-color var(--t-fast), transform var(--t-fast); }
.dev-card:hover { border-color: var(--accent); transform: translateY(-1px); }
.dev-card b { max-width: 100%; font-size: 13px; }
.dev-card small { font-size: 11px; color: var(--text-3); }
.dev-card .st { display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
.card-foot { display: flex; align-items: center; gap: 6px; width: 100%; }
.card-foot .st { flex: 1; }
.card-go { flex: none; height: 26px; padding: 0 10px; }
.dev-card .st i { width: 6px; height: 6px; border-radius: 50%; background: var(--text-3); opacity: 0.6; }
.dev-card .st.on { color: var(--success, #16a34a); }
.dev-card .st.on i { background: currentColor; opacity: 1; }
.dev-card.off { opacity: 0.75; }
.thumb { position: relative; width: 100%; height: 64px; margin-bottom: 6px; border-radius: var(--radius); background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 80%, #0ea5e9), color-mix(in srgb, var(--accent) 60%, #111827)); }
.thumb::after { content: ''; position: absolute; inset: 0; background: rgba(255, 255, 255, 0.9); mask: var(--os-mask) center / 24px no-repeat; -webkit-mask: var(--os-mask) center / 24px no-repeat; }
.dev-card.off .thumb { filter: grayscale(0.8); }
.thumb.shot { background-size: cover; background-position: center; }
.thumb.shot::after { display: none; }
.hero.shot { background-size: cover; background-position: center; }
.hero.shot::before { display: none; }
.hero.off.shot { filter: grayscale(0.7); }
.thumb .dot { position: absolute; top: 8px; right: 8px; z-index: 1; }
.dev-head { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; min-width: 0; }
.pill { flex: none; display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px; border-radius: var(--radius-pill); background: var(--surface-3); color: var(--text-2); font-size: 12px; font-weight: 600; }
.pill i { width: 7px; height: 7px; border-radius: 50%; background: var(--text-3); }
.pill.on { background: #111827; color: #fff; }
.pill.on i { background: #22c55e; }
.hero { position: relative; height: 260px; border-radius: var(--radius-lg) var(--radius-lg) 0 0; overflow: hidden; background: radial-gradient(120% 140% at 30% 20%, color-mix(in srgb, var(--accent) 55%, #7dd3fc) 0%, color-mix(in srgb, var(--accent) 85%, #1e3a8a) 55%, #0f172a 100%); color: #fff; display: flex; align-items: center; justify-content: center; }
.hero::before { content: ''; position: absolute; right: -40px; bottom: -40px; width: 260px; height: 260px; opacity: 0.12; background: #fff; mask: var(--os-mask) center / 220px no-repeat; -webkit-mask: var(--os-mask) center / 220px no-repeat; }
.hero.off { background: radial-gradient(120% 140% at 30% 20%, #94a3b8 0%, #475569 60%, #1e293b 100%); }
.hero-meta { position: absolute; left: 16px; top: 14px; display: flex; gap: 10px; font-size: 12px; opacity: 0.85; }
.hero-center { position: relative; display: flex; flex-direction: column; align-items: center; gap: 10px; width: min(340px, 80%); }
.hero-pwd { background: rgba(255, 255, 255, 0.95) !important; color: #111827; border-color: transparent !important; }
.enter { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-width: 168px; height: 46px; padding: 0 26px; border: 0; border-radius: var(--radius-pill); background: var(--accent); color: var(--on-accent); font-size: 16px; font-weight: 600; cursor: pointer; box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25); transition: filter var(--t-fast), transform var(--t-fast); }
.enter:hover { filter: brightness(1.08); transform: translateY(-1px); }
.enter.soft { background: rgba(255, 255, 255, 0.18); color: #fff; border: 1px solid rgba(255, 255, 255, 0.55); box-shadow: none; backdrop-filter: blur(6px); }
.enter.soft:hover { background: rgba(255, 255, 255, 0.28); filter: none; }
.hero-off { font-size: 18px; font-weight: 700; opacity: 0.9; }
.hero-tip { max-width: 360px; padding: 4px 12px; border-radius: var(--radius-pill); background: rgba(0, 0, 0, 0.35); font-size: 12px; line-height: 1.6; text-align: center; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.4); }
.actbar { display: flex; border: 1px solid var(--border); border-top: 0; border-radius: 0 0 var(--radius-lg) var(--radius-lg); background: var(--surface); overflow-x: auto; }
.actbar button { flex: 1; min-width: 92px; display: flex; align-items: center; justify-content: center; gap: 7px; height: 48px; border: 0; border-right: 1px solid var(--border); background: transparent; color: var(--text); font-size: 13px; cursor: pointer; white-space: nowrap; }
.actbar button:last-child { border-right: 0; }
.actbar button:hover:not(:disabled) { background: var(--surface-2); color: var(--accent); }
.actbar button:disabled { opacity: 0.4; cursor: default; }
.info { margin-top: 14px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 6px 16px; }
.info div { display: flex; gap: 12px; padding: 8px 0; font-size: 13px; border-bottom: 1px solid var(--border); }
.info div:last-child { border-bottom: 0; }
.info span { width: 72px; flex: none; color: var(--text-3); }
:root[lang='en'] .info span { width: 128px; } /* 英文标签（Password-free access）更长：不折成两三行 */
.info b { font-weight: 500; min-width: 0; word-break: break-all; }
@media (max-width: 760px) {
    .hub { --extras-left: 0px; }
    .side { width: 188px; }
    .start-grid { grid-template-columns: 1fr; }
    .main { padding: 14px; }
    /* 窄窗口：分类一行，搜索、排序、视图一行（整齐两行，不再零散折行） */
    .devs-bar { flex-wrap: wrap; }
    .devs-tabs { flex-basis: 100%; }
    .devs-bar > .grow { display: none; }
    .devs-search { flex: 1; }
    .devs-search input { width: 100%; }
    .nav-it.start small { display: none; }
}
.nav-it { white-space: nowrap; }
</style>
