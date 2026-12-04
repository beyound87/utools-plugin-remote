<script setup>
import { t as tr } from '@uremote/shared/i18n';
import Icon from '@uremote/shared/ui/Icon.vue';
// 地址簿：分组、搜索、添加 / 编辑 / 删除、一键连接（可用记住的密码）
import PasswordInput from '@uremote/shared/ui/PasswordInput.vue';
import { ref, computed, watch } from 'vue';
import { ref as vueRef, onMounted, onBeforeUnmount } from 'vue';
import { book, upsertItem, removeItem, addGroup, renameGroup, removeGroup, savedPassword, hasSavedPassword, canRememberPassword, exportBook, importBook } from '@/stores/addressbook';
import { svc } from '@/platform';
import { signalUrl } from '@/stores/settings';
import { recent } from '@/stores/recent';
import { entitlement } from '@/stores/entitlement';
import { limitsFor } from '@uremote/shared/entitlement';
import { formatDeviceCode, normalizeDeviceCode } from '@uremote/shared/identity';
import { useHome, showToast, openMembership, prewarmSession } from '@/useHome';

const emit = defineEmits(['back']);
const h = useHome();
const group = ref('all'); // all | '' (未分组) | 分组 id
const keyword = ref('');
const tag = ref(''); // 按标签筛选（点设备上的标签）
const allTags = computed(() => [...new Set(book.items.flatMap((i) => i.tags || []))].slice(0, 60));
watch(allTags, (list) => tag.value && !list.includes(tag.value) && (tag.value = '')); // 选中的标签已没有设备用：取消筛选，免得列表一直空着
const editing = ref(null); // 编辑中的表单
const newGroup = ref(null);
// 界面临时状态单独存放（不写进同步的地址簿数据）
const confirming = ref('');
const renaming = ref({ id: '', name: '' });

const groupLimit = computed(() => limitsFor(entitlement.value).addressGroups);
const items = computed(() => {
    const norm = (v) => String(v || '').toLowerCase().replace(/[\s-]/g, '');
    const k = norm(keyword.value);
    return book.items.filter((i) => (group.value === 'all' || i.group === group.value) && (!tag.value || (i.tags || []).includes(tag.value)) && (!k || [i.name, i.code, i.note, ...(i.tags || [])].some((v) => norm(v).includes(k))));
});
const groupName = (id) => book.groups.find((g) => g.id === id)?.name || '';
const notInBook = computed(() => recent.list.filter((r) => !book.items.some((i) => i.code === r.code)).slice(0, 8));

function edit(item = null, fromRecent = false) {
    editing.value = item
        ? { code: formatDeviceCode(item.code), name: item.name, group: item.group, note: item.note, tags: (item.tags || []).join('，'), password: '', remember: fromRecent || hasSavedPassword(item.code), isNew: fromRecent }
        : { code: '', name: '', group: group.value === 'all' ? '' : group.value, note: '', tags: tag.value, password: '', remember: true, isNew: true };
}

function saveItem() {
    try {
        const e = editing.value;
        const old = e.isNew ? book.items.find((i) => i.code === normalizeDeviceCode(e.code)) : null;
        // 添加的设备已在地址簿：没填的项保留原来的（以前会整条覆盖，分组、标签、备注都丢了）
        upsertItem(old ? { ...e, name: e.name || old.name, group: e.group || old.group, note: e.note || old.note, tags: e.tags || (old.tags || []).join('，') } : e);
        showToast(editing.value.isNew ? '已添加到地址簿' : '已保存');
        editing.value = null;
    } catch (error) {
        showToast(error.message, 'error');
    }
}

function connect(item) {
    const password = savedPassword(item.code);
    if (password) return h.connect(item.code, password, item.name);
    h.form.code = formatDeviceCode(item.code);
    emit('back');
    showToast('请输入对方的密码（可在地址簿中编辑这台设备并勾选“记住密码”）');
}

function confirmRemove(item) {
    if (confirming.value === item.code) {
        removeItem(item.code);
        confirming.value = '';
        return;
    }
    confirming.value = item.code;
    setTimeout(() => confirming.value === item.code && (confirming.value = ''), 3000);
}

function createGroup() {
    try {
        const g = addGroup(newGroup.value, groupLimit.value);
        group.value = g.id;
        newGroup.value = null;
    } catch (error) {
        showToast(error.message, 'error');
        if (book.groups.length >= groupLimit.value) openMembership();
    }
}

// ---------- 在线状态（每 30 秒查一次，只查本页显示的设备） ----------
const online = vueRef({});
let presenceTimer = null;
async function refreshOnline() {
    const codes = [...new Set(items.value.map((i) => i.code))].slice(0, 60);
    const base = signalUrl().replace(/^ws/i, 'http').replace(/\/+$/, '');
    const next = { ...online.value };
    for (let i = 0; i < codes.length; i += 20) {
        try {
            const res = await fetch(`${base}/presence?codes=${codes.slice(i, i + 20).join(',')}`, { cache: 'no-store' });
            Object.assign(next, (await res.json()).online || {});
        } catch {
            /* 网络不通：保留上次结果 */
        }
    }
    online.value = next;
}
onMounted(() => {
    refreshOnline();
    presenceTimer = setInterval(() => document.visibilityState === 'visible' && refreshOnline(), 120000); // 窗口可见时 2 分钟一刷
});
const onVisible = () => document.visibilityState === 'visible' && refreshOnline(); // 窗口切回可见时立即刷新
document.addEventListener('visibilitychange', onVisible);
onBeforeUnmount(() => {
    clearInterval(presenceTimer);
    document.removeEventListener('visibilitychange', onVisible);
});

// ---------- 导入导出 ----------
function doExport() {
    try {
        const file = svc?.saveText?.(`uRemote地址簿-${new Date().toISOString().slice(0, 10)}.json`, exportBook());
        if (file) showToast('已导出地址簿（不含密码）');
    } catch (error) {
        showToast(`导出失败：${error.message}`, 'error');
    }
}
/** 删除分组：点两次才删（3 秒内），防止误点 */
const delGroupArmed = ref('');
let delGroupTimer = null;
function confirmRemoveGroup(id) {
    if (delGroupArmed.value !== id) {
        delGroupArmed.value = id;
        clearTimeout(delGroupTimer);
        delGroupTimer = setTimeout(() => (delGroupArmed.value = ''), 3000);
        return showToast('再点一次删除这个分组（设备会移到未分组）');
    }
    delGroupArmed.value = '';
    removeGroup(id);
    group.value = 'all';
}
function doImport() {
    try {
        const text = svc?.openText?.('导入地址簿', ['json', 'csv', 'txt']);
        if (text == null) return;
        const { added, updated, skipped } = importBook(text, groupLimit.value);
        showToast(added || updated ? `已导入：新增 ${added} 台，更新 ${updated} 台` + (skipped ? `；地址簿已满，${skipped} 台未导入` : '') : skipped ? `地址簿已满，${skipped} 台未导入` : '文件里没有可导入的设备', skipped ? 'error' : undefined);
        refreshOnline();
    } catch (error) {
        showToast(`导入失败：${error.message}`, 'error');
    }
}

function finishRename() {
    if (renaming.value.id && renaming.value.name.trim()) renameGroup(renaming.value.id, renaming.value.name);
    renaming.value = { id: '', name: '' };
}
</script>

<template>
    <div class="book">
        <header class="head">
            <button class="btn ghost sm back-btn" @click="emit('back')"><Icon name="chevron-left" size="16" />{{ tr('返回') }}</button>
            <b>{{ tr('地址簿') }}</b>
            <span class="grow"></span>
            <input v-model="keyword" class="input search" :placeholder="tr('搜索名称、设备码、备注、标签')" />
            <button class="btn soft sm" :title="tr('从文件导入（JSON 或“设备码,名称,备注”的 CSV）')" @click="doImport">{{ tr('导入') }}</button>
            <button v-if="book.items.length" class="btn soft sm" :title="tr('导出为 JSON（不含密码）')" @click="doExport">{{ tr('导出') }}</button>
            <button class="btn primary sm" @click="edit()"><Icon name="plus" size="15" />{{ tr('添加设备') }}</button>
        </header>
        <div class="body">
            <nav class="groups">
                <button :class="{ on: group === 'all' }" @click="group = 'all'">{{ tr('全部') }} <small>{{ book.items.length }}</small></button>
                <button :class="{ on: group === '' }" @click="group = ''">{{ tr('未分组') }}</button>
                <div v-for="g in book.groups" :key="g.id" class="g-row">
                    <input v-if="renaming.id === g.id" v-model="renaming.name" class="input g-input" maxlength="20" @keydown.enter="!$event.isComposing && finishRename()" @blur="finishRename" />
                    <button v-else :class="{ on: group === g.id }" @click="group = g.id" @dblclick="renaming = { id: g.id, name: g.name }">{{ tr(g.name) }}</button>
                    <template v-if="group === g.id && renaming.id !== g.id"><button class="x" :title="tr('给分组改名')" :aria-label="tr('改名')" @click="renaming = { id: g.id, name: g.name }"><Icon name="edit" size="13" /></button><button class="x" :title="tr('删除分组（设备移到未分组）')" :aria-label="tr('删除分组')" :class="{ armed: delGroupArmed === g.id }" @click="confirmRemoveGroup(g.id)"><Icon name="trash" size="13" /></button></template>
                </div>
                <input v-if="newGroup !== null" v-model="newGroup" class="input g-input" maxlength="20" :placeholder="tr('分组名称，回车创建')" @keydown.enter="!$event.isComposing && createGroup()" @keydown.esc="newGroup = null" />
                <button v-else class="add-g" @click="newGroup = ''"><Icon name="plus" size="14" />{{ tr('新建分组') }}</button>
                <p class="hint">{{ groupLimit === Infinity ? '' : tr('免费版最多 {n} 个分组', { n: groupLimit }) }}</p>
                <template v-if="allTags.length">
                    <div class="tag-h">{{ tr('标签') }}</div>
                    <div class="tag-list"><button v-for="t in allTags" :key="t" class="tag" :class="{ on: tag === t }" @click="tag = tag === t ? '' : t">{{ t }}</button></div>
                </template>
            </nav>
            <main class="list">
                <div v-if="!items.length" class="empty">
                    <Icon class="empty-ic" name="book" size="36" /><p>{{ keyword || tag ? tr('没有匹配的设备') : tr('还没有设备。把常用的电脑加进来，下次点一下就能连接，还可以记住密码。') }}</p>
                    <button v-if="!keyword" class="btn primary sm cta" @click="edit()"><Icon name="plus" size="15" />{{ tr('添加第一台设备') }}</button>
                    <template v-if="notInBook.length && !keyword">
                        <p class="hint">{{ tr('从最近连接添加：') }}</p>
                        <button v-for="r in notInBook" :key="r.code" class="btn sm" @click="edit({ code: r.code, name: r.name, group: '', note: '' }, true)">{{ r.name || formatDeviceCode(r.code) }}</button>
                    </template>
                </div>
                <div v-for="item in items" :key="item.code" class="item" @mouseenter="prewarmSession()">
                    <span class="ico" :class="{ on: online[item.code] }" :title="online[item.code] ? tr('在线') : tr('离线或未知')"><Icon name="monitor" size="18" /></span>
                    <span class="grow">
                        <b class="ellipsis">{{ item.name || formatDeviceCode(item.code) }}</b>
                        <small>{{ formatDeviceCode(item.code) }}{{ item.group ? ` · ${groupName(item.group)}` : '' }}{{ (book.pwRev || 0) >= 0 && hasSavedPassword(item.code) ? tr(' · 已记住密码') : '' }}</small>
                        <small v-if="item.note" class="note ellipsis">{{ item.note }}</small>
                        <span v-if="item.tags?.length" class="tags"><button v-for="t in item.tags" :key="t" class="tag" :class="{ on: tag === t }" :title="tr('只看标签：') + t" @click="tag = tag === t ? '' : t">{{ t }}</button></span>
                    </span>
                    <button class="btn primary sm" @click="connect(item)">{{ tr('连接') }}</button>
                    <button class="btn soft sm" @click="edit(item)">{{ tr('编辑') }}</button>
                    <button :class="confirming === item.code ? 'btn danger sm' : 'btn soft warn-text sm'" @click="confirmRemove(item)">{{ confirming === item.code ? tr('确认删除') : tr('删除') }}</button>
                </div>
            </main>
        </div>

        <div v-if="editing" class="mask" @click.self="editing = null">
            <div class="dialog">
                <b>{{ editing.isNew ? tr('添加设备') : tr('编辑设备') }}</b>
                <input v-model="editing.code" class="input code-input" maxlength="11" :placeholder="tr('设备码（9 位数字）')" :disabled="!editing.isNew" />
                <input v-model="editing.name" class="input" maxlength="40" :placeholder="tr('名称，例如：公司电脑')" />
                <select v-model="editing.group" class="input">
                    <option value="">{{ tr('未分组') }}</option>
                    <option v-for="g in book.groups" :key="g.id" :value="g.id">{{ tr(g.name) }}</option>
                </select>
                <label class="fld"><span>{{ tr('标签') }}</span><input v-model="editing.tags" class="input" maxlength="120" :placeholder="tr('可选，用逗号或空格分开，例如：财务 三楼')" /></label>
                <textarea v-model="editing.note" class="input note-input" maxlength="200" rows="2" :placeholder="tr('备注（可选）')"></textarea>
                <template v-if="canRememberPassword()">
                    <label class="row toggle"><input v-model="editing.remember" type="checkbox" /> {{ tr('记住密码（加密保存，连接时自动填入）') }}</label>
                    <PasswordInput v-if="editing.remember" v-model="editing.password" class="input" maxlength="128" :placeholder="editing.isNew ? tr('对方的固定密码') : tr('留空则保持原来记住的密码')" />
                    <p class="hint">{{ tr('临时密码会变，建议记住对方设置的固定密码（无人值守密码）。') }}</p>
                </template>
                <div class="row"><span class="grow"></span><button class="btn sm" @click="editing = null">{{ tr('取消') }}</button><button class="btn primary sm" @click="saveItem">{{ tr('保存') }}</button></div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.empty-ic { display: block; margin: 0 auto 10px; color: var(--text-3); opacity: 0.7; }
.book { height: 100%; display: flex; flex-direction: column; }
.head { height: 48px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 12px; background: var(--surface); border-bottom: 1px solid var(--border); }
.search { width: 200px; height: 30px; }
.ico { position: relative; }
.ico.on::after { content: ''; position: absolute; right: -2px; bottom: 0; width: 8px; height: 8px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 2px var(--surface); }
.body { flex: 1; min-height: 0; display: flex; }
.groups { width: 160px; flex: none; padding: 10px 8px; display: flex; flex-direction: column; gap: 2px; border-right: 1px solid var(--border); overflow: auto; }
.groups button { text-align: left; padding: 8px 10px; border: 0; background: transparent; border-radius: var(--radius-sm); cursor: pointer; color: var(--text-2); }
.groups button.on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.groups small { color: var(--text-3); margin-left: 4px; }
.g-row { display: flex; align-items: center; }
.g-row button:first-child { flex: 1; }
.groups .x { padding: 4px 6px; color: var(--text-3); }
.g-input { height: 30px; font-size: 13px; }
.add-g { display: inline-flex !important; align-items: center; gap: 4px; color: var(--accent) !important; }
.groups .hint { margin: 8px 4px 0; font-size: 11px; }
.list { flex: 1; overflow: auto; padding: 10px 14px; }
.empty { margin: 24px auto; max-width: 420px; padding: 28px 20px; border: 1px dashed var(--border); border-radius: var(--radius-lg); color: var(--text-3); font-size: 13px; display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; text-align: center; }
.empty p { width: 100%; margin: 0 0 4px; line-height: 1.7; }
.empty .cta { margin-bottom: 6px; }
.item { display: flex; align-items: center; gap: 10px; padding: 9px 6px; border-bottom: 1px solid var(--border); }
.ico { width: 34px; height: 34px; border-radius: var(--radius-sm); background: var(--accent-soft); display: flex; align-items: center; justify-content: center; flex: none; }
.item b { display: block; font-size: 13px; }
.item small { display: block; font-size: 12px; color: var(--text-3); }
.item .note { color: var(--text-2); }
.danger:not(.btn) { color: var(--danger) !important; } /* 红底按钮（btn danger）保持白字 */
.tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }
.tag { padding: 1px 7px; border: 1px solid var(--border); border-radius: var(--radius-pill); background: var(--surface-2); color: var(--text-2); font-size: 11px; line-height: 16px; cursor: pointer; white-space: nowrap; }
.tag.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.tag-h { margin: 12px 4px 4px; color: var(--text-3); font-size: 11px; font-weight: 600; }
.tag-list { display: flex; flex-wrap: wrap; gap: 4px; padding: 0 4px; }
.groups .tag { padding: 1px 7px; text-align: center; border: 1px solid var(--border); background: var(--surface-2); border-radius: var(--radius-pill); color: var(--text-2); font-size: 11px; font-weight: 400; }
.groups .tag.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.fld { display: flex; align-items: center; gap: 8px; }
.fld > span { flex: none; width: 34px; color: var(--text-3); font-size: 12px; }
.fld > .input { flex: 1; min-width: 0; }
.mask { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); display: flex; align-items: center; justify-content: center; z-index: 40; }
.dialog { width: 360px; background: var(--surface); border-radius: var(--radius-lg); padding: 18px; display: flex; flex-direction: column; gap: 8px; box-shadow: var(--shadow-lg); }
.note-input { height: auto; padding: 6px 10px; resize: none; }
.dialog .hint { margin: 0; }
@media (max-width: 640px) { .groups { width: 110px; } .search { width: 120px; } }
</style>
