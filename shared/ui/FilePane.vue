<script setup>
import { t as tr } from '../src/i18n.js';
import { dragState } from './dragState.js';
import Icon from './Icon.vue';
// 文件管理的一栏（本机或对方电脑）：常用位置、路径导航、筛选、排序、多选、拖拽、新建 / 重命名 / 删除到回收站。
// 只负责展示与交互，具体读写由父组件（FileManager）执行。
import { ref, computed, watch, nextTick } from 'vue';
import { formatBytes } from '../src/files.js';

const props = defineProps({
    kind: { type: String, required: true }, // local / remote
    title: { type: String, required: true },
    data: { type: Object, required: true }, // { path, parent, sep, roots, entries, error, loading, more, total }
    canModify: { type: Boolean, default: true },
    acceptOsFiles: { type: Boolean, default: false }, // 可以直接拖入系统里的文件（对方栏：上传）
    nativeDrag: { type: Function, default: null } // 本机栏：用系统原生拖拽把文件拖出（返回 true 表示已接管）
});
const emit = defineEmits(['navigate', 'refresh', 'more', 'mkdir', 'rename', 'trash', 'activate', 'transfer', 'drop', 'drop-files', 'drag-out']);
const selected = defineModel('selected', { type: Array, default: () => [] });

// ---------- 排序与筛选 ----------
const sortKey = ref('name');
const sortAsc = ref(true);
const filter = ref('');
function setSort(key) {
    if (sortKey.value === key) sortAsc.value = !sortAsc.value;
    else {
        sortKey.value = key;
        sortAsc.value = key === 'name';
    }
}
const nameCollator = new Intl.Collator('zh-CN', { numeric: true });
const rows = computed(() => {
    const f = filter.value.trim().toLowerCase();
    const list = (props.data.entries || []).filter((e) => !f || e.name.toLowerCase().includes(f));
    const dir = sortAsc.value ? 1 : -1;
    return [...list].sort((a, b) => {
        if (a.dir !== b.dir) return a.dir ? -1 : 1; // 文件夹始终在前
        if (sortKey.value === 'size' && a.size !== b.size) return (a.size - b.size) * dir;
        if (sortKey.value === 'mtime' && a.mtime !== b.mtime) return (a.mtime - b.mtime) * dir;
        return nameCollator.compare(a.name, b.name) * dir;
    });
});
watch(
    () => props.data.path,
    () => {
        selected.value = [];
        filter.value = '';
        editing.value = false;
        renaming.value = '';
        creating.value = false;
        confirmTrash.value = false;
    }
);

// ---------- 选择 ----------
let anchor = '';
const selectedSet = computed(() => new Set(selected.value));
function onRowClick(event, item) {
    const names = rows.value.map((r) => r.name);
    if (event.shiftKey && anchor && names.includes(anchor)) {
        const [a, b] = [names.indexOf(anchor), names.indexOf(item.name)].sort((x, y) => x - y);
        selected.value = names.slice(a, b + 1);
        return;
    }
    if (event.ctrlKey || event.metaKey) {
        selected.value = selectedSet.value.has(item.name) ? selected.value.filter((n) => n !== item.name) : [...selected.value, item.name];
    } else selected.value = [item.name];
    anchor = item.name;
}
function onRowDblClick(item) {
    if (item.dir) emit('navigate', joinPath(props.data.path, item.name));
    else emit('activate', [item.name]);
}
const selectedItems = computed(() => rows.value.filter((r) => selectedSet.value.has(r.name)));
const selectedSize = computed(() => selectedItems.value.reduce((s, r) => s + (r.dir ? 0 : r.size || 0), 0));

// ---------- 路径 ----------
function joinPath(base, name) {
    const sep = props.data.sep || '\\';
    return base.endsWith(sep) ? base + name : base + sep + name;
}
/** 面包屑：C:\Users\me → [C:\, Users, me]；/home/me → [/, home, me] */
const crumbs = computed(() => {
    const path = props.data.path || '';
    const sep = props.data.sep || '\\';
    if (!path) return [];
    const parts = path.split(sep).filter(Boolean);
    const out = [];
    let acc = sep === '/' ? '/' : '';
    if (sep === '/') out.push({ name: '/', path: '/' });
    parts.forEach((part, i) => {
        acc = sep === '/' ? (acc.endsWith('/') ? acc + part : `${acc}/${part}`) : i === 0 ? `${part}\\` : acc.endsWith('\\') ? acc + part : `${acc}\\${part}`;
        out.push({ name: part, path: acc });
    });
    return out;
});
const editing = ref(false);
const pathDraft = ref('');
const pathInput = ref(null);
function startEdit() {
    pathDraft.value = props.data.path || '';
    editing.value = true;
    nextTick(() => pathInput.value?.select());
}
function commitPath() {
    const next = pathDraft.value.trim();
    editing.value = false;
    if (next && next !== props.data.path) emit('navigate', next);
}

// ---------- 新建、重命名、删除 ----------
const creating = ref(false);
const newName = ref('');
const createInput = ref(null);
function startCreate() {
    creating.value = true;
    newName.value = '新建文件夹';
    nextTick(() => createInput.value?.select());
}
function commitCreate(fromBlur = false) {
    if (!creating.value) return;
    const name = newName.value.trim();
    creating.value = false;
    if (fromBlur && name === '新建文件夹') return; // 点别处 = 放弃（没改名时不创建）
    if (name) emit('mkdir', name);
}
const renaming = ref('');
const renameDraft = ref('');
const renameInput = ref(null);
function startRename() {
    if (selected.value.length !== 1) return;
    renaming.value = selected.value[0];
    renameDraft.value = selected.value[0];
    nextTick(() => {
        const el = Array.isArray(renameInput.value) ? renameInput.value[0] : renameInput.value;
        if (!el) return;
        el.focus();
        const dot = renameDraft.value.lastIndexOf('.');
        el.setSelectionRange(0, dot > 0 ? dot : renameDraft.value.length); // 默认只选中文件名，不含扩展名
    });
}
function commitRename() {
    if (!renaming.value) return;
    const from = renaming.value;
    const next = renameDraft.value.trim();
    renaming.value = '';
    if (next && next !== from) emit('rename', from, next);
}
const confirmTrash = ref(false);
let confirmTimer = null;
watch(selected, () => (confirmTrash.value = false)); // 换了选择：要重新确认
function askTrash() {
    if (!selected.value.length) return;
    if (!confirmTrash.value) {
        confirmTrash.value = true;
        clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => (confirmTrash.value = false), 4000);
        return;
    }
    confirmTrash.value = false;
    emit('trash', [...selected.value]);
    selected.value = [];
}

// ---------- 键盘 ----------
function onKey(event) {
    if (/^(INPUT|TEXTAREA)$/.test(event.target.tagName)) return;
    const key = event.key;
    if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'a') {
        selected.value = rows.value.map((r) => r.name);
    } else if (key === 'Delete' && props.canModify) {
        if (!event.repeat) askTrash(); // 按住不放的自动重复不算第二次确认
    }
    else if (key === 'F2' && props.canModify) startRename();
    else if (key === 'F5') emit('refresh');
    else if (key === 'Backspace' && props.data.parent) emit('navigate', props.data.parent);
    else if (key === 'Enter' && selectedItems.value.length) {
        const only = selectedItems.value.length === 1 ? selectedItems.value[0] : null;
        if (only?.dir) emit('navigate', joinPath(props.data.path, only.name));
        else emit('transfer', [...selected.value]);
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
        const names = rows.value.map((r) => r.name);
        if (!names.length) return;
        const cur = names.indexOf(selected.value[selected.value.length - 1]);
        const next = Math.max(0, Math.min(names.length - 1, cur + (key === 'ArrowDown' ? 1 : -1)));
        selected.value = [names[next]];
        anchor = names[next];
        nextTick(() => listEl.value?.querySelector('.fp-row.sel')?.scrollIntoView({ block: 'nearest' }));
    } else return;
    event.preventDefault();
}

// ---------- 拖拽：从一栏拖到另一栏即传输；对方栏也可以拖入系统文件 ----------
const MIME = (kind) => `application/x-uremote-${kind}`;
const dropping = ref(false);
const listEl = ref(null);
// 本机栏发起的原生拖拽：拖进对方栏时仍按本机路径上传（保留断点续传），而不是当作浏览器文件读取
function onDragStart(event, item) {
    // 直接拖一个没选中的文件：就拖这一个（选中状态由父组件更新，这里不能读刚赋的值）
    const names = selectedSet.value.has(item.name) ? [...selected.value] : [item.name];
    selected.value = names;
    // 本机栏：改用系统原生文件拖拽（能拖到桌面、资源管理器、聊天软件；拖到对方栏照样上传）
    if (props.kind === 'local' && props.nativeDrag) {
        const files = names.map((n) => props.data.entries.find((e) => e.name === n)).filter((e) => e && !e.dir);
        if (files.length && files.length === names.length && props.nativeDrag(files.map((e) => e.name))) {
            event.preventDefault();
            dragState.native = { names, at: Date.now() };
            return;
        }
    }
    event.dataTransfer.setData(MIME(props.kind), JSON.stringify(names));
    event.dataTransfer.effectAllowed = 'copy';
}
/** 对方栏的文件被拖到窗口外面（桌面、资源管理器）：交给上层取回到本机，取回后可从传输列表直接拖出 */
// 拖拽过程中最后一次还在本窗口里的时间：松手时如果早已离开窗口，才算拖到了外面（桌面、资源管理器）
let lastInside = 0;
function trackInside() {
    lastInside = Date.now();
}
function onDragEnd(event, item) {
    const win = event.view || event.target?.ownerDocument?.defaultView || window; // 独立文件窗口里要用它自己的窗口
    win.removeEventListener('dragover', trackInside, true);
    if (props.kind !== 'remote' || event.dataTransfer?.dropEffect !== 'none') return;
    if (Date.now() - lastInside < 250) return; // 在窗口里松手或按 Esc 取消：不算
    emit('drag-out', [...selected.value]);
}
function onDragBegin(event) {
    const win = event.view || event.target?.ownerDocument?.defaultView || window;
    lastInside = Date.now();
    win.addEventListener('dragover', trackInside, true);
}
function acceptable(event) {
    const types = [...(event.dataTransfer?.types || [])];
    const other = props.kind === 'local' ? 'remote' : 'local';
    return types.includes(MIME(other)) || (props.acceptOsFiles && types.includes('Files'));
}
function onDragOver(event) {
    if (!acceptable(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    dropping.value = true;
}
function onDrop(event) {
    dropping.value = false;
    if (!acceptable(event)) return;
    event.preventDefault();
    event.stopPropagation(); // 不再交给远程画面的“拖文件发送”处理
    const other = props.kind === 'local' ? 'remote' : 'local';
    const raw = event.dataTransfer.getData(MIME(other));
    // 刚从本机栏原生拖过来的：按本机路径上传
    const dropped = [...(event.dataTransfer.files || [])].map((f) => f.name).sort().join('|');
    if (!raw && props.kind === 'remote' && dragState.native && Date.now() - dragState.native.at < 60000 && dropped === [...dragState.native.names].sort().join('|')) {
        const names = dragState.native.names;
        dragState.native = null;
        return emit('drop', names);
    }
    if (raw) {
        try {
            const names = JSON.parse(raw);
            if (Array.isArray(names) && names.length) emit('drop', names.filter((n) => typeof n === 'string'));
        } catch {
            /* 忽略 */
        }
    } else if (props.acceptOsFiles && event.dataTransfer.files?.length) {
        // 从系统拖进来的文件夹在这里只是个空壳（0 字节或读不出）：只传文件，文件夹提示改用左栏上传
        const items = [...(event.dataTransfer.items || [])].filter((i) => i.kind === 'file');
        const folders = items.filter((i) => i.webkitGetAsEntry?.()?.isDirectory).length;
        const files = items.length ? items.filter((i) => !i.webkitGetAsEntry?.()?.isDirectory).map((i) => i.getAsFile()).filter(Boolean) : [...event.dataTransfer.files];
        emit('drop-files', files, folders);
    }
}

// ---------- 显示 ----------
const TYPES = [
    [/^(png|jpe?g|gif|bmp|webp|svg|ico|heic|tiff?)$/, 'img', '#16a34a'],
    [/^(mp4|mkv|mov|avi|wmv|flv|webm|m4v)$/, 'vid', '#db2777'],
    [/^(mp3|wav|flac|aac|ogg|m4a|wma)$/, 'aud', '#9333ea'],
    [/^(zip|rar|7z|tar|gz|bz2|xz|iso)$/, 'zip', '#ca8a04'],
    [/^(pdf)$/, 'pdf', '#dc2626'],
    [/^(docx?|wps|rtf|odt)$/, 'doc', '#2563eb'],
    [/^(xlsx?|csv|et|ods)$/, 'xls', '#15803d'],
    [/^(pptx?|dps|odp)$/, 'ppt', '#ea580c'],
    [/^(exe|msi|bat|cmd|sh|app|dmg|apk)$/, 'exe', '#475569'],
    [/^(js|ts|vue|py|java|go|rs|c|cpp|h|cs|php|rb|json|xml|ya?ml|html?|css|sql|md)$/, 'code', '#0891b2'],
    [/^(txt|log|ini|conf|cfg)$/, 'txt', '#64748b']
];
function typeOf(item) {
    if (item.dir) return { label: '', color: '#f59e0b' };
    const ext = (item.name.includes('.') ? item.name.split('.').pop() : '').toLowerCase();
    const hit = TYPES.find(([re]) => re.test(ext));
    return { label: (ext || 'file').slice(0, 4).toUpperCase(), color: hit ? hit[2] : '#94a3b8' };
}
function timeText(ms) {
    if (!ms || ms < 365 * 86400000) return '—'; // 没有时间或明显无效（1970 年）
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return `${sameYear ? '' : `${d.getFullYear()}-`}${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
defineExpose({ clear: () => (selected.value = []) });
</script>

<template>
    <section class="fp" :class="{ dropping }" tabindex="0" data-local-keys @keydown="onKey" @dragover="onDragOver" @dragleave.self="dropping = false" @drop="onDrop">
        <header class="fp-head">
            <b>{{ tr(title) }}</b>
            <div class="fp-places">
                <button v-for="r in data.roots || []" :key="r.path" :class="{ on: data.path === r.path }" :title="r.path" @click="emit('navigate', r.path)">{{ tr(r.name) }}</button>
            </div>
        </header>
        <div class="fp-bar">
            <button class="ib" :disabled="!data.parent" :title="tr('上一级（Backspace）')" @click="emit('navigate', data.parent)">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5" /><path d="M5 12l7-7 7 7" /></svg>
            </button>
            <button class="ib" :title="tr('刷新（F5）')" @click="emit('refresh')">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" /></svg>
            </button>
            <input v-if="editing" ref="pathInput" v-model="pathDraft" class="fp-path-input" spellcheck="false" :placeholder="tr('输入路径，回车前往')" @keydown.enter.prevent="commitPath" @keydown.esc.stop.prevent="editing = false" @blur="editing = false" />
            <div v-else class="crumbs" :title="tr('双击可直接输入路径')" @dblclick="startEdit">
                <template v-for="(c, i) in crumbs" :key="c.path">
                    <Icon v-if="i > 0" class="crumb-sep" name="chevron-right" size="12" />
                    <button class="crumb" :class="{ last: i === crumbs.length - 1 }" @click="emit('navigate', c.path)">{{ tr(c.name) }}</button>
                </template>
                <span v-if="!crumbs.length" class="hint">…</span>
            </div>
            <input v-model="filter" class="fp-filter" :placeholder="tr('筛选')" spellcheck="false" />
        </div>
        <div class="fp-tools">
            <button v-if="canModify" class="btn soft sm" :disabled="!data.path" @click="startCreate">{{ tr('新建文件夹') }}</button>
            <button v-if="canModify && selected.length === 1" class="btn soft sm" title="F2" @click="startRename">{{ tr('重命名') }}</button>
            <button v-if="canModify && selected.length" class="btn soft sm warn-text" :class="{ armed: confirmTrash }" :title="tr('移到回收站（Delete），可在回收站恢复')" @click="askTrash">{{ confirmTrash ? `确认删除 ${selected.length} 项` : tr('删除') }}</button>
            <span class="grow"></span>
            <slot name="tools"></slot>
        </div>
        <div class="fp-table">
            <div class="fp-row head">
                <button class="c-name" @click="setSort('name')">{{ tr('名称') }}<i v-if="sortKey === 'name'">{{ sortAsc ? '▲' : '▼' }}</i></button>
                <button class="c-size" @click="setSort('size')">{{ tr('大小') }}<i v-if="sortKey === 'size'">{{ sortAsc ? '▲' : '▼' }}</i></button>
                <button class="c-time" @click="setSort('mtime')">{{ tr('修改时间') }}<i v-if="sortKey === 'mtime'">{{ sortAsc ? '▲' : '▼' }}</i></button>
            </div>
            <div ref="listEl" class="fp-list" @click.self="selected = []">
                <div v-if="creating" class="fp-row editing">
                    <span class="c-name"><span class="ftile folder"></span><input ref="createInput" v-model="newName" class="fp-inline" maxlength="120" @keydown.enter.prevent="commitCreate()" @keydown.esc.stop.prevent="creating = false" @blur="commitCreate(true)" /></span>
                </div>
                <div
                    v-for="item in rows"
                    :key="item.name"
                    class="fp-row"
                    :class="{ sel: selectedSet.has(item.name) }"
                    draggable="true"
                    :title="item.dir ? tr('双击打开') : tr('双击传到另一边')"
                    @click="onRowClick($event, item)"
                    @dblclick="onRowDblClick(item)"
                    @dragstart="onDragStart($event, item), onDragBegin($event)"
                    @dragend="onDragEnd($event, item)"
                >
                    <span class="c-name">
                        <span class="ftile" :class="{ folder: item.dir }" :style="item.dir ? null : { background: typeOf(item).color }">{{ typeOf(item).label }}</span>
                        <input v-if="renaming === item.name" ref="renameInput" v-model="renameDraft" class="fp-inline" maxlength="200" @click.stop @dblclick.stop @keydown.enter.prevent="commitRename" @keydown.esc.stop.prevent="renaming = ''" @blur="commitRename" />
                        <span v-else class="ellipsis">{{ item.name }}</span>
                    </span>
                    <span class="c-size">{{ item.dir ? '' : formatBytes(item.size) }}</span>
                    <span class="c-time">{{ tr(timeText(item.mtime)) }}</span>
                </div>
                <div v-if="data.loading && !rows.length" class="fp-empty">{{ tr('正在读取…') }}</div>
                <div v-else-if="data.error" class="fp-empty err">{{ tr(data.error) }}</div>
                <div v-else-if="!rows.length" class="fp-empty">{{ filter ? tr('没有匹配的文件') : acceptOsFiles ? tr('空文件夹，可把文件拖到这里上传') : tr('空文件夹') }}</div>
                <button v-if="data.more && !filter" class="btn soft sm fp-more" @click="emit('more')">{{ tr('加载更多（共') }} {{ data.total }} {{ tr('项）') }}</button>
            </div>
        </div>
        <footer class="fp-foot">
            <span>{{ rows.length }} {{ tr('项') }}</span>
            <span v-if="selected.length">{{ tr('已选') }} {{ selected.length }} {{ tr('项') }}{{ selectedSize ? ` · ${formatBytes(selectedSize)}` : '' }}</span>
        </footer>
    </section>
</template>

<style scoped>
.fp { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); outline: none; overflow: hidden; transition: border-color var(--t-fast), box-shadow var(--t-fast); }
.fp:focus-within { border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
.fp.dropping { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-ring); }
.fp-head { display: flex; align-items: center; gap: 10px; padding: 10px 12px 6px; min-width: 0; }
.fp-head b { flex: none; font-size: 13px; }
.fp-places { display: flex; gap: 4px; overflow-x: auto; scrollbar-width: none; }
.fp-places button { flex: none; height: 24px; padding: 0 9px; border: 1px solid var(--border); border-radius: var(--radius-pill); background: var(--surface); color: var(--text-2); font-size: 12px; cursor: pointer; white-space: nowrap; }
.fp-places button:hover { border-color: var(--accent); color: var(--accent); }
.fp-places button.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
.fp-bar { display: flex; align-items: center; gap: 4px; padding: 4px 10px; }
.ib { flex: none; width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text-2); cursor: pointer; }
.ib:hover:not(:disabled) { color: var(--accent); border-color: var(--accent); }
.ib:disabled { opacity: 0.4; cursor: default; }
.crumbs { flex: 1; min-width: 0; height: 28px; display: flex; align-items: center; gap: 1px; padding: 0 6px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); overflow-x: auto; scrollbar-width: none; cursor: text; }
.crumb { flex: none; height: 22px; padding: 0 5px; border: 0; border-radius: 4px; background: transparent; color: var(--text-2); font-size: 12px; cursor: pointer; white-space: nowrap; }
.crumb:hover { background: var(--surface-3); color: var(--text); }
.crumb.last { color: var(--text); font-weight: 600; }
.crumb-sep { color: var(--text-3); font-size: 12px; }
.fp-path-input, .fp-filter { height: 28px; padding: 0 8px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); font-size: 12px; outline: none; }
.fp-path-input { flex: 1; min-width: 0; font-family: var(--mono); border-color: var(--accent); }
.fp-filter { flex: none; width: 96px; }
.fp-filter:focus { border-color: var(--accent); width: 140px; }
.fp-tools { display: flex; align-items: center; gap: 6px; padding: 4px 10px 8px; }
.btn.armed { background: var(--danger) !important; border-color: var(--danger) !important; color: #fff !important; }
.fp-table { flex: 1; min-height: 0; display: flex; flex-direction: column; border-top: 1px solid var(--border); }
.fp-row { display: grid; grid-template-columns: minmax(0, 1fr) 76px 108px; align-items: center; gap: 8px; height: 32px; padding: 0 12px; font-size: 12.5px; color: var(--text); cursor: default; user-select: none; }
.fp-row.head { height: 28px; background: var(--surface-2); border-bottom: 1px solid var(--border); }
.fp-row.head button { display: flex; align-items: center; gap: 4px; height: 100%; padding: 0; border: 0; background: transparent; color: var(--text-3); font-size: 11.5px; font-weight: 600; cursor: pointer; }
.fp-row.head button:hover { color: var(--text); }
.fp-row.head .c-size, .fp-row.head .c-time { justify-content: flex-end; }
.fp-row.head i { font-style: normal; font-size: 9px; }
.fp-list { flex: 1; min-height: 0; overflow: auto; padding: 2px 0; }
.fp-list .fp-row:hover { background: var(--surface-2); }
.fp-list .fp-row.sel { background: var(--accent-soft); }
.fp-list .fp-row.sel .ellipsis { color: var(--accent); font-weight: 600; }
.c-name { display: flex; align-items: center; gap: 8px; min-width: 0; }
.c-size, .c-time { text-align: right; color: var(--text-3); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; }
.ftile { flex: none; width: 24px; height: 20px; border-radius: 4px; display: inline-flex; align-items: center; justify-content: center; color: #fff; font-size: 7.5px; font-weight: 800; letter-spacing: 0.2px; }
.ftile.folder { background: linear-gradient(180deg, #fbbf24, #f59e0b); position: relative; border-radius: 3px 4px 4px 4px; }
.ftile.folder::before { content: ''; position: absolute; left: 0; top: -3px; width: 10px; height: 4px; border-radius: 2px 2px 0 0; background: #f59e0b; }
.fp-inline { flex: 1; min-width: 0; height: 24px; padding: 0 6px; border: 1px solid var(--accent); border-radius: 4px; background: var(--surface); color: var(--text); font-size: 12.5px; outline: none; box-shadow: 0 0 0 2px var(--accent-ring); }
.fp-empty { padding: 28px 12px; text-align: center; color: var(--text-3); font-size: 12px; }
.fp-empty.err { color: var(--danger); }
.fp-more { display: block; margin: 6px auto; }
.fp-foot { display: flex; justify-content: space-between; gap: 8px; padding: 6px 12px; border-top: 1px solid var(--border); font-size: 11.5px; color: var(--text-3); }
@media (max-width: 760px) { .fp-row { grid-template-columns: minmax(0, 1fr) 64px; } .fp-row .c-time, .fp-row.head button.c-time { display: none; } .fp-filter { width: 72px; } .fp-list { min-height: 120px; } }
</style>
