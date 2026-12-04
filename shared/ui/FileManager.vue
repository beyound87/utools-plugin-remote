<script setup>
import { t as tr } from '../src/i18n.js';
import Icon from './Icon.vue';
// 文件传输窗口：左本机、右对方电脑的双栏文件管理（参考 UU 远程、向日葵、RustDesk 的文件传输界面）。
// 拖动文件到另一栏、双击、或点中间按钮即可传输；底部是可折叠的传输队列，失败可重试、暂停可继续（断点续传）。
// 没有本机文件能力（网页端）时只显示对方一栏：上传用系统选择文件或直接拖入，下载存到浏览器下载目录。
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import FilePane from './FilePane.vue';
import { formatBytes, PRINT_TYPES } from '../src/files.js';

const props = defineProps({
    remote: { type: Object, required: true },
    dual: { type: Boolean, default: false },
    canReveal: { type: Boolean, default: false },
    lock: { type: Function, default: () => '' },
    percent: { type: Function, required: true },
    line: { type: Function, required: true },
    canPop: { type: Boolean, default: false }, // 可弹出为独立窗口
    popped: { type: Boolean, default: false } // 已在独立窗口中
});
const emit = defineEmits(['close', 'reveal', 'pop', 'dock']);
// 远程打印：选文件后交给对方的默认打印机
const printInput = ref(null);
const PRINT_ACCEPT = PRINT_TYPES.map((t) => '.' + t).join(',');
function onPrintPicked(event) {
    props.remote.printFiles?.(event.target.files);
    event.target.value = '';
}
const state = computed(() => props.remote.state);
const fs = computed(() => state.value.fs || {});
const routeLabel = computed(() => ({ lan: '局域网直连', direct: '点对点直连', relay: '服务器中继' })[state.value.stats?.route] || '');

// ---------- 本机栏 ----------
const lfs = ref({ path: '', parent: '', sep: '\\', roots: [], entries: [], error: '', loading: false });
const localSel = ref([]);
const remoteSel = ref([]);
const lf = () => props.remote.localFiles;
const LOCAL_DIR_KEY = 'uremote.fmdir.local';
function localList(path) {
    try {
        const r = lf().list(path, 0);
        let entries = r.entries;
        // 本机读取很快：一次加载全部（每页 400 项，最多 2 万项），否则后面的文件看不到也传不了
        while (entries.length < r.total && entries.length < 20000) {
            const next = lf().list(r.path, entries.length).entries;
            if (!next?.length) break;
            entries = entries.concat(next);
        }
        lfs.value = { ...lfs.value, path: r.path, parent: r.parent, sep: r.sep, entries, total: r.total, more: false, error: '' };
        try {
            localStorage.setItem(LOCAL_DIR_KEY, r.path); // 下次打开文件传输直接回到这里
        } catch {
            /* 本地存储不可用 */
        }
        return true;
    } catch (error) {
        lfs.value = { ...lfs.value, error: /EACCES|EPERM/.test(error.message) ? '没有权限访问这个文件夹' : /ENOENT/.test(error.message) ? '文件夹不存在' : error.message };
    }
}
const join = (base, name, sep) => (base.endsWith(sep) ? base + name : base + sep + name);
const localPath = (name) => join(lfs.value.path, name, lfs.value.sep);
const remotePath = (name) => join(fs.value.path, name, fs.value.sep);

onMounted(() => {
    if (!fs.value.roots?.length) props.remote.fsRoots();
    else if (!fs.value.path) props.remote.fsList(fs.value.roots[0].path);
    if (props.dual && !lfs.value.path) {
        try {
            const roots = lf().roots();
            lfs.value = { ...lfs.value, roots };
            let saved = '';
            try {
                saved = localStorage.getItem(LOCAL_DIR_KEY) || '';
            } catch {
                /* 本地存储不可用 */
            }
            // 上次打开的文件夹优先；打不开（被删、U 盘拔了）就回到第一个常用位置
            if (!(saved && localList(saved)) && roots[0]) localList(roots[0].path);
        } catch {
            /* 忽略 */
        }
    }
});

// ---------- 同名文件确认（设置为“每次询问”时）：覆盖 / 保留两者 / 跳过 / 取消，可勾选“后面的同名文件都这样” ----------
const conflictAsk = ref(null); // { name, mine, theirs, resolve }
const conflictAll = ref(false);
function answerConflict(choice) {
    const a = conflictAsk.value;
    conflictAsk.value = null;
    a?.resolve(choice);
}
/** 逐个确认要传的文件里与目标文件夹同名的；返回 名字 → 处理方式，取消返回 null */
async function confirmConflicts(items, targetEntries) {
    const out = new Map();
    if (props.remote.conflictMode?.() !== 'ask') return out;
    const existing = new Map((targetEntries || []).filter((e) => !e.dir).map((e) => [e.name.toLowerCase(), e]));
    let all = '';
    conflictAll.value = false;
    for (const item of items) {
        const theirs = existing.get(item.name.toLowerCase());
        if (!theirs) continue;
        const choice = all || (await new Promise((resolve) => (conflictAsk.value = { name: item.name, mine: item, theirs, resolve })));
        if (choice === 'cancel') return null;
        if (conflictAll.value) all = choice;
        out.set(item.name, choice);
    }
    return out;
}
// 弹出时 Esc 取消、回车覆盖（键盘留在本机，不发给对方）
function onAskKey(event) {
    if (!conflictAsk.value) return;
    if (event.key === 'Escape') answerConflict('cancel');
    else if (event.key === 'Enter') answerConflict('overwrite');
    else return;
    event.preventDefault();
    event.stopPropagation();
}
watch(conflictAsk, (open) => (open ? window.addEventListener('keydown', onAskKey, true) : window.removeEventListener('keydown', onAskKey, true)));
onBeforeUnmount(() => {
    window.removeEventListener('keydown', onAskKey, true);
    answerConflict('cancel');
});
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString() : '');

// ---------- 同步浏览（参考 FileZilla）：两边以当前文件夹为起点，一边进入子文件夹，另一边跟着进入同名的；对方没有就问要不要新建 ----------
const syncBrowse = ref(null); // { local, remote } 开启时两边的起点
const askBox = ref(null); // { text, okText, resolve }
const askYes = (text, okText) => new Promise((resolve) => (askBox.value = { text, okText, resolve }));
function answerAsk(ok) {
    const a = askBox.value;
    askBox.value = null;
    a?.resolve(ok);
}
watch(askBox, (open) => {
    if (!open) return;
    const key = (event) => {
        if (!askBox.value) return window.removeEventListener('keydown', key, true);
        if (event.key === 'Escape') answerAsk(false);
        else if (event.key === 'Enter') answerAsk(true);
        else return;
        event.preventDefault();
        event.stopPropagation();
    };
    window.addEventListener('keydown', key, true);
});
function toggleSyncBrowse() {
    if (syncBrowse.value) {
        syncBrowse.value = null;
        return props.remote.notify('已关闭同步浏览', 2500);
    }
    if (!lfs.value.path || !fs.value.path) return props.remote.notify('请先在两边各打开一个文件夹');
    syncBrowse.value = { local: lfs.value.path, remote: fs.value.path };
    props.remote.notify('已开启同步浏览：一边进入子文件夹，另一边会跟着进入同名的文件夹', 4000);
}
/** path 相对起点 base 的各级子文件夹名；不在起点之下返回 null（Windows 路径不分大小写） */
function relParts(base, path, sep) {
    const norm = (p) => String(p || '').replace(/[\\/]+$/, '');
    const b = norm(base);
    const p = norm(path);
    const same = (x, y) => (sep === '\\' ? x.toLowerCase() === y.toLowerCase() : x === y);
    if (same(p, b)) return [];
    const prefix = b + sep;
    if (p.length <= prefix.length || !same(p.slice(0, prefix.length), prefix)) return null;
    return p.slice(prefix.length).split(/[\\/]+/).filter(Boolean);
}
const joinParts = (base, parts, sep) => parts.reduce((acc, part) => join(acc, part, sep), String(base).replace(/[\\/]+$/, '') || base);
function leaveSync() {
    syncBrowse.value = null;
    props.remote.notify('已离开同步的起点文件夹，同步浏览已关闭', 3500);
}
async function onLocalNavigate(path) {
    if (!localList(path) || !syncBrowse.value) return;
    const base = syncBrowse.value;
    const parts = relParts(base.local, lfs.value.path, lfs.value.sep);
    if (!parts) return leaveSync();
    const target = joinParts(base.remote, parts, fs.value.sep);
    if (await props.remote.fsExists(target)) return props.remote.fsList(target);
    if (!(await askYes(tr('对方没有这个文件夹：') + target, tr('在对方新建')))) return leaveSync();
    try {
        let cur = String(base.remote).replace(/[\\/]+$/, '') || base.remote;
        for (const part of parts) {
            const next = join(cur, part, fs.value.sep);
            if (!(await props.remote.fsExists(next))) await props.remote.fsMkdirAsk(cur, part);
            cur = next;
        }
        props.remote.fsList(target);
    } catch (error) {
        props.remote.notify(error.message || '新建文件夹失败');
    }
}
async function onRemoteNavigate(path) {
    props.remote.fsList(path);
    if (!syncBrowse.value) return;
    const base = syncBrowse.value;
    const parts = relParts(base.remote, path, fs.value.sep);
    if (!parts) return leaveSync();
    const target = joinParts(base.local, parts, lfs.value.sep);
    if (localList(target)) return;
    if (!(await askYes(tr('本机没有这个文件夹：') + target, tr('在本机新建')))) return leaveSync();
    try {
        let cur = String(base.local).replace(/[\\/]+$/, '') || base.local;
        for (const part of parts) {
            const next = join(cur, part, lfs.value.sep);
            try {
                lf().list(next, 0);
            } catch {
                await lf().mkdir(cur, part);
            }
            cur = next;
        }
        localList(target);
    } catch (error) {
        props.remote.notify(error.message || '新建文件夹失败');
    }
}

// ---------- 传输 ----------
const entryOf = (list, name) => (list || []).find((e) => e.name === name);
async function upload(names = localSel.value) {
    const dest = fs.value.path; // 开始时的目标文件夹（上传期间切换目录也不影响）
    if (!dest) return props.remote.notify('请先在右侧打开要上传到的文件夹');
    const files = [];
    const picked = names.map((name) => ({ item: entryOf(lfs.value.entries, name), path: localPath(name) })); // 开始时定下：上传期间切换目录也不影响
    const choices = await confirmConflicts(picked.filter((p) => p.item && !p.item.dir).map((p) => p.item), dest === fs.value.path ? fs.value.entries : []);
    if (!choices) return; // 取消
    const conflicts = {};
    for (const { item, path } of picked) {
        if (!item) continue;
        if (item.dir) await props.remote.uploadFolder(path, dest);
        else {
            const c = choices.get(item.name);
            if (c === 'skip') continue;
            if (c) conflicts[path] = c;
            files.push(path);
        }
    }
    if (files.length) props.remote.fsUploadLocal(files, dest, conflicts);
    localSel.value = [];
}
async function download(names = remoteSel.value) {
    if (props.dual && !lfs.value.path) return props.remote.notify('请先在左侧打开要保存到的本机文件夹');
    const localDir = lfs.value.path;
    const picked = names.map((name) => ({ item: entryOf(fs.value.entries, name), path: remotePath(name) })); // 开始时定下：下载期间切换目录也不影响
    const choices = props.dual ? await confirmConflicts(picked.filter((p) => p.item && !p.item.dir).map((p) => p.item), localDir === lfs.value.path ? lfs.value.entries : []) : new Map();
    if (!choices) return; // 取消
    let asked = 0;
    for (const { item, path } of picked) {
        if (!item) continue;
        // 一次选很多文件：每请求 50 个看一下，对方还没发完的超过 120 个就等一等（对方同时排队最多 200 个，超出的会被拒）
        if (!item.dir && ++asked % 50 === 0) {
            while ((props.remote.downloadBacklog?.() || 0) > 120) {
                if (state.value.stage !== 'connected') return;
                await new Promise((r) => setTimeout(r, 400));
            }
        }
        const choice = choices.get(item.name);
        if (choice === 'skip') continue;
        if (!props.dual) {
            if (item.dir && props.remote.canSaveFolders) await props.remote.downloadFolder(path, ''); // 存到文件接收目录
            else if (item.dir) props.remote.notify('网页版暂不支持下载整个文件夹，请进入文件夹选择文件');
            else props.remote.fsGet(path);
        } else if (item.dir) await props.remote.downloadFolder(path, localDir);
        else props.remote.fsDownloadTo(path, localDir, choice || '');
    }
    remoteSel.value = [];
}
const uploadInput = ref(null);
function onPick(event) {
    if (event.target.files?.length) props.remote.fsUpload(event.target.files);
    event.target.value = '';
}

// 有文件传完：刷新两栏（下载到本机栏、上传到对方栏后不用手动刷新才看到）；合并 0.8 秒内的多次完成
let refreshTimer = null;
watch(
    () => (state.value.transfers || []).filter((t) => t.state === 'done').length,
    (n, old) => {
        if (!(n > (old || 0))) return;
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
            if (props.dual && lfs.value.path) localList(lfs.value.path);
            if (fs.value.path) props.remote.fsList(fs.value.path);
        }, 800);
    }
);
onBeforeUnmount(() => clearTimeout(refreshTimer));

// ---------- 新建、重命名、删除 ----------
async function localOp(fn, okText) {
    try {
        await fn();
        if (okText) props.remote.notify(okText, 2500);
    } catch (error) {
        props.remote.notify(error.message || '操作失败');
    }
    localList(lfs.value.path);
}
const localMkdir = (name) => localOp(() => lf().mkdir(lfs.value.path, name));
const localRename = (name, next) => localOp(() => lf().rename(lfs.value.path, name, next));
const localTrash = (names) =>
    localOp(async () => {
        for (const n of names) await lf().trash(lfs.value.path, n);
    }, `已移到回收站：${names.length} 项`);

// ---------- 传输队列 ----------
const ACTIVE = ['queued', 'waiting', 'sending', 'receiving'];
const queueOpen = ref(true);
// 正在传的最前（排队的按先后接在后面，正在传的那个不会被几千条排队挤出可见范围），其次失败 / 暂停 / 取消的，已完成的最后
const RUN_ORDER = { sending: 0, receiving: 0, waiting: 1, queued: 2 };
const transfers = computed(() => {
    const all = state.value.transfers || [];
    const running = all.filter((t) => ACTIVE.includes(t.state)).sort((a, b) => RUN_ORDER[a.state] - RUN_ORDER[b.state]);
    const list = [...all].reverse();
    return [...running, ...list.filter((t) => !ACTIVE.includes(t.state) && t.state !== 'done'), ...list.filter((t) => t.state === 'done')];
});
// 大文件夹可能上千条：只渲染前 150 条，其余显示数量（统计、全部重试仍按全部算）
const SHOW_MAX = 150;
const shownTransfers = computed(() => transfers.value.slice(0, SHOW_MAX));
const active = computed(() => transfers.value.filter((t) => ACTIVE.includes(t.state)));
const failed = computed(() => transfers.value.filter((t) => t.state === 'failed' && props.remote.canRetryFile?.(t.id, t.dir)));
const totalLeft = computed(() => active.value.reduce((s, t) => s + Math.max(0, (t.size || 0) - (t.done || 0)), 0));
function retryAll() {
    for (const t of failed.value) props.remote.retryFile(t.id, t.dir);
}
// ---------- 拖出到本机桌面 / 资源管理器 ----------
const canDragOut = computed(() => Boolean(lf()?.canDragOut?.()));
const nativeDrag = (names) => (canDragOut.value ? lf().startDrag(names.map((n) => localPath(n))) : false);
function dragOutDone(event, t) {
    if (!canDragOut.value || !t.result?.path) return;
    event.preventDefault();
    if (!lf().startDrag([t.result.path])) props.remote.notify('这个文件已不在原来的位置（可能被移动或删除了）');
    fetchedForDrag.value.delete(t.name);
}
const fetchedForDrag = ref(new Set()); // 因“拖出窗口”而取回的文件：完成后在传输列表里高亮
function remoteDragOut(names) {
    if (!canDragOut.value) return props.remote.notify('请把文件拖到左侧本机栏，或双击下载');
    const files = names.map((n) => entryOf(fs.value.entries, n)).filter((e) => e && !e.dir);
    if (!files.length) return props.remote.notify('文件夹请拖到左侧本机栏下载');
    for (const e of files) {
        fetchedForDrag.value.add(e.name);
        props.remote.fsGet(remotePath(e.name));
    }
    queueOpen.value = true;
    props.remote.notify(`正在取回 ${files.length} 个文件，完成后在下方传输列表里直接拖到桌面或任意文件夹`, 5000);
}
const canRetry = (t) => ['failed', 'canceled', 'paused'].includes(t.state) && props.remote.canRetryFile?.(t.id, t.dir);
</script>

<template>
    <div class="fm" data-local-keys>
        <header class="fm-top">
            <b>{{ tr('文件传输') }}</b>
            <span class="hint fm-tip">{{ dual ? (canDragOut ? tr('拖动文件到另一边、双击，或点中间箭头即可传输；左边和传输列表里收到的文件还能直接拖到桌面。') : tr('拖动文件到另一边、双击文件，或选中后点中间的箭头即可传输；文件夹也能整个传。')) : tr('拖入文件或点“上传文件”传到对方；双击对方的文件下载。') }}</span>
            <span class="grow"></span>
            <span v-if="routeLabel" class="fm-route" :class="state.stats?.route" :title="state.stats?.route === 'relay' ? tr('经服务器中继，速度受中继带宽限制') : tr('点对点直连，速度取决于双方网络')">{{ tr(routeLabel) }}</span>
            <i v-if="lock('fileManager')" class="tier">{{ tr(lock('fileManager')) }}</i>
            <button v-if="dual" class="btn soft sm" :class="{ 'sync-on': syncBrowse }" :title="tr('同步浏览：以两边当前的文件夹为起点，一边进入子文件夹，另一边跟着进入同名的；对方没有时会问你要不要新建')" @click="toggleSyncBrowse">{{ syncBrowse ? tr('同步浏览：开') : tr('同步浏览') }}</button>
            <button v-if="remote.printFiles" class="btn soft sm" :title="tr('选择文件，直接用对方电脑的默认打印机打印（支持 PDF、文本和图片；Office 文档请先另存为 PDF）')" @click="printInput?.click()">{{ tr('远程打印') }}</button>
            <input ref="printInput" type="file" multiple hidden :accept="PRINT_ACCEPT" @change="onPrintPicked" />
            <button v-if="popped" class="btn soft sm" :title="tr('停靠回远程窗口右侧，与画面并排')" @click="emit('dock')">{{ tr('停靠到远程窗口') }}</button>
            <button v-else-if="canPop" class="btn soft sm" :title="tr('弹出为单独的窗口，不挤占远程画面')" @click="emit('pop')">{{ tr('独立窗口') }}</button>
            <button class="fm-close" :title="tr('关闭（Esc）')" @click="emit('close')">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
            </button>
        </header>
        <div class="fm-body" :class="{ single: !dual }">
            <FilePane
                v-if="dual"
                v-model:selected="localSel"
                kind="local"
                :title="tr('本机')"
                :data="lfs"
                @navigate="onLocalNavigate"
                @refresh="localList(lfs.path)"
                @mkdir="localMkdir"
                @rename="localRename"
                @trash="localTrash"
                @activate="upload"
                @transfer="upload"
                @drop="download"
                :native-drag="canDragOut ? nativeDrag : null"
            />
            <div v-if="dual" class="fm-mid">
                <button class="arrow primary" :disabled="!localSel.length || !fs.path" :title="`上传到对方：${fs.path || ''}`" @click="upload()">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
                    <small>{{ tr('上传') }}{{ localSel.length ? ` ${localSel.length}` : '' }}</small>
                </button>
                <button class="arrow" :disabled="!remoteSel.length || !lfs.path" :title="`下载到本机：${lfs.path || ''}`" @click="download()">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M11 6l-6 6 6 6" /></svg>
                    <small>{{ tr('下载') }}{{ remoteSel.length ? ` ${remoteSel.length}` : '' }}</small>
                </button>
                <span class="mid-sep"></span>
                <button class="arrow sync" :disabled="!lfs.path || !fs.path || state.sync?.busy" :title="tr('同步：把左边文件夹里新增或改过的文件传到右边（不删除任何文件）')" @click="remote.syncFolder('push', lfs.path, fs.path)">
                    <small>{{ tr('同步 →') }}</small><i v-if="lock('folderSync')" class="tier">{{ tr(lock('folderSync')) }}</i>
                </button>
                <button class="arrow sync" :disabled="!lfs.path || !fs.path || state.sync?.busy" :title="tr('同步：把右边文件夹里新增或改过的文件传到左边（不删除任何文件）')" @click="remote.syncFolder('pull', lfs.path, fs.path)">
                    <small><Icon name="arrow-left" size="12" /> {{ tr('同步') }}</small><i v-if="lock('folderSync')" class="tier">{{ tr(lock('folderSync')) }}</i>
                </button>
            </div>
            <FilePane
                v-model:selected="remoteSel"
                kind="remote"
                :title="tr('对方电脑')"
                :data="fs"
                accept-os-files
                @navigate="onRemoteNavigate"
                @refresh="remote.fsList(fs.path)"
                @more="remote.fsList(fs.path, fs.entries.length)"
                @mkdir="(name) => remote.fsMkdir(fs.path, name)"
                @rename="(name, next) => remote.fsRename(fs.path, name, next)"
                @trash="(names) => remote.fsTrash(fs.path, names)"
                @activate="download"
                @transfer="download"
                @drop="upload"
                @drop-files="(files, folders) => (folders && remote.notify('拖进来的文件夹没有上传：文件夹请在左边本机栏里选中后点“上传”', 5000), files.length && remote.fsUpload(files))"
                @drag-out="remoteDragOut"
            >
                <template #tools>
                    <button class="btn soft sm" :disabled="!fs.path" @click="uploadInput.click()">{{ tr('上传文件') }}</button>
                    <button v-if="!dual && remoteSel.length" class="btn primary sm" @click="download()">{{ tr('下载') }} {{ remoteSel.length }}</button>
                </template>
            </FilePane>
            <input ref="uploadInput" type="file" multiple hidden @change="onPick" />
        </div>
        <div v-if="state.sync?.text" class="fm-status" :class="{ busy: state.sync.busy }"><span v-if="state.sync.busy" class="dot-spin"></span>{{ tr(state.sync.text) }}</div>
        <section class="fm-queue" :class="{ open: queueOpen }">
            <button class="q-head" @click="queueOpen = !queueOpen">
                <b>{{ tr('传输队列') }}</b>
                <span class="hint">{{ active.length ? tr('{n} 个进行中 · 剩余 {size}', { n: active.length, size: formatBytes(totalLeft) }) : transfers.length ? tr('{n} 条记录', { n: transfers.length }) : tr('还没有传输') }}</span>
                <span class="grow"></span>
                <span v-if="active.length > 1 || state.sync?.busy" class="btn soft sm" role="button" :title="tr('取消所有排队和正在传的文件（含正在进行的文件夹任务）')" @click.stop="remote.cancelAllFiles?.()">{{ tr('全部取消') }}</span>
                <span v-if="failed.length" class="btn soft sm warn-text" role="button" @click.stop="retryAll">{{ tr('全部重试（') }}{{ failed.length }}）</span>
                <span v-if="transfers.length > active.length" class="btn soft sm" role="button" @click.stop="remote.clearFiles()">{{ tr('清除已结束') }}</span>
                <Icon class="chev" :class="{ up: !queueOpen }" name="chevron-down" size="14" />
            </button>
            <div v-if="queueOpen && transfers.length" class="q-list">
                <div v-for="t in shownTransfers" :key="t.dir + t.id" class="q-item" :class="[t.state, { dragout: canDragOut && t.state === 'done' && t.result?.path, hot: fetchedForDrag.has(t.name) && t.state === 'done' }]" :draggable="canDragOut && t.state === 'done' && Boolean(t.result?.path)" :title="canDragOut && t.state === 'done' && t.result?.path ? tr('按住拖到桌面、文件夹或其他程序') : ''" @dragstart="dragOutDone($event, t)">
                    <span class="q-dir" :class="t.dir">{{ t.dir === 'out' ? '↑' : '↓' }}</span>
                    <div class="q-main">
                        <div class="q-name ellipsis" :title="t.rel ? `${t.rel}/${t.name}` : t.name">{{ t.rel ? `${t.rel}/` : '' }}<b>{{ tr(t.name) }}</b></div>
                        <div class="bar-track"><i :class="t.state" :style="{ width: percent(t) + '%' }"></i></div>
                        <div class="q-line" :class="{ err: t.state === 'failed' }">{{ tr(line(t)) }}</div>
                    </div>
                    <div class="q-acts">
                        <button v-if="(t.state === 'sending' || t.state === 'receiving') && remote.holdFile" class="btn soft sm" @click="remote.holdFile(t.id, !t.held)">{{ t.held ? tr('继续') : tr('暂停') }}</button>
                        <button v-if="ACTIVE.includes(t.state)" class="btn soft sm warn-text" @click="remote.cancelFile(t.id)">{{ tr('取消') }}</button>
                        <button v-else-if="canRetry(t)" class="btn soft sm" @click="remote.retryFile(t.id, t.dir)">{{ t.state === 'paused' ? tr('继续') : tr('重试') }}</button>
                        <button v-else-if="t.state === 'done' && t.result?.path && canReveal" class="btn soft sm" @click="emit('reveal', t.result.path)">{{ tr('打开位置') }}</button>
                    </div>
                </div>
                <div v-if="transfers.length > SHOW_MAX" class="q-more hint">{{ tr('另有') }} {{ transfers.length - SHOW_MAX }} {{ tr('条没有逐条显示（进度统计和“全部重试”都包含它们）') }}</div>
            </div>
        </section>
        <div v-if="askBox" class="fm-ask">
            <div class="fm-ask-card" role="dialog">
                <b>{{ tr('同步浏览') }}</b>
                <p class="fm-ask-path">{{ askBox.text }}</p>
                <div class="fm-ask-btns">
                    <button class="btn primary sm" @click="answerAsk(true)">{{ askBox.okText }}</button>
                    <button class="btn soft sm" @click="answerAsk(false)">{{ tr('不新建，关闭同步浏览') }}</button>
                </div>
            </div>
        </div>
        <div v-if="conflictAsk" class="fm-ask">
            <div class="fm-ask-card" role="dialog">
                <b>{{ tr('目标文件夹里已有同名文件') }}</b>
                <p class="ellipsis" :title="conflictAsk.name">{{ conflictAsk.name }}</p>
                <div class="fm-ask-cmp">
                    <span>{{ tr('要传的') }}</span><span>{{ formatBytes(conflictAsk.mine.size || 0) }}</span><span>{{ fmtTime(conflictAsk.mine.mtime) }}</span>
                    <span>{{ tr('已有的') }}</span><span>{{ formatBytes(conflictAsk.theirs.size || 0) }}</span><span>{{ fmtTime(conflictAsk.theirs.mtime) }}</span>
                </div>
                <label class="fm-ask-all"><input v-model="conflictAll" type="checkbox" /> {{ tr('后面的同名文件都这样处理') }}</label>
                <div class="fm-ask-btns">
                    <button class="btn primary sm" @click="answerConflict('overwrite')">{{ tr('覆盖') }}</button>
                    <button class="btn soft sm" @click="answerConflict('rename')">{{ tr('保留两者') }}</button>
                    <button class="btn soft sm" @click="answerConflict('skip')">{{ tr('跳过') }}</button>
                    <button class="btn soft sm" @click="answerConflict('cancel')">{{ tr('取消') }}</button>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.fm-ask { position: absolute; inset: 0; z-index: 20; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.35); }
.fm-ask-card { width: min(380px, 92%); display: flex; flex-direction: column; gap: 10px; padding: 18px 20px; border-radius: var(--radius-lg); background: var(--surface); color: var(--text); box-shadow: var(--shadow-lg); font-size: 13px; }
.fm-ask-card p { margin: 0; font-weight: 600; }
.fm-ask-cmp { display: grid; grid-template-columns: auto auto 1fr; gap: 4px 12px; color: var(--text-2); font-size: 12px; }
.fm-ask-path { word-break: break-all; font-weight: 400 !important; font-family: var(--mono); font-size: 12px; }
.sync-on { background: var(--accent) !important; color: var(--on-accent) !important; }
.fm-ask-all { display: flex; align-items: center; gap: 6px; color: var(--text-2); font-size: 12px; }
.fm-ask-btns { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
.q-item.dragout { cursor: grab; }
.q-item.hot { background: color-mix(in srgb, var(--accent) 8%, transparent); box-shadow: inset 3px 0 0 var(--accent); }
.q-more { padding: 8px 12px; text-align: center; }
.fm-route { flex: none; padding: 2px 8px; border-radius: var(--radius-pill); background: var(--surface-2); color: var(--text-2); font-size: 12px; }
.fm-route.relay { background: rgba(245, 158, 11, 0.14); color: #b45309; }
.fm-route.lan, .fm-route.direct { background: rgba(34, 197, 94, 0.12); color: #15803d; }
.fm.popped { inset: 0; border: 0; border-radius: 0; box-shadow: none; }
.fm.docked { inset: 0 0 0 auto; border-radius: 0; border-width: 0 0 0 1px; box-shadow: -8px 0 24px rgba(0, 0, 0, 0.18); }
.fm { position: absolute; inset: 10px; z-index: 5; display: flex; flex-direction: column; gap: 8px; padding: 10px 12px 12px; background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow-lg); color: var(--text); }
.fm-top { display: flex; align-items: center; gap: 10px; min-width: 0; }
.fm-top b { font-size: 15px; flex: none; }
.fm-tip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fm-close { flex: none; width: 30px; height: 30px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-2); cursor: pointer; }
.fm-close:hover { background: var(--surface-2); color: var(--text); }
.fm-body { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 64px minmax(0, 1fr); gap: 8px; }
.fm-body.single { grid-template-columns: minmax(0, 1fr); }
.fm-mid { display: flex; flex-direction: column; align-items: stretch; justify-content: center; gap: 8px; }
.arrow { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-height: 52px; padding: 6px 2px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text-2); cursor: pointer; transition: all var(--t-fast); }
.arrow small { font-size: 11px; white-space: nowrap; }
.arrow:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.arrow.primary:not(:disabled) { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.arrow:disabled { opacity: 0.45; cursor: default; }
.arrow.sync { min-height: 34px; }
.arrow .tier { margin: 2px 0 0; }
.mid-sep { height: 1px; background: var(--border); margin: 4px 6px; }
.fm-status { display: flex; align-items: center; gap: 8px; padding: 7px 12px; border-radius: var(--radius); background: var(--surface-2); font-size: 12px; color: var(--text-2); }
.fm-status.busy { background: var(--accent-soft); color: var(--accent); }
.dot-spin { width: 12px; height: 12px; border-radius: 50%; border: 2px solid currentColor; border-right-color: transparent; animation: fm-spin 0.8s linear infinite; }
@keyframes fm-spin { to { transform: rotate(360deg); } }
.fm-queue { flex: none; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); overflow: hidden; }
.q-head { width: 100%; display: flex; align-items: center; gap: 10px; height: 40px; padding: 0 12px; border: 0; background: transparent; color: var(--text); cursor: pointer; text-align: left; }
.q-head b { font-size: 13px; }
.chev { font-size: 16px; color: var(--text-3); transition: transform 0.15s; line-height: 1; }
.chev.up { transform: rotate(180deg); }
.q-list { max-height: 190px; overflow: auto; border-top: 1px solid var(--border); }
.q-item { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-bottom: 1px solid var(--border); }
.q-item:last-child { border-bottom: 0; }
.q-dir { flex: none; width: 24px; height: 24px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 700; background: var(--accent-soft); color: var(--accent); }
.q-dir.in { background: color-mix(in srgb, var(--ok) 14%, transparent); color: var(--ok); }
.q-main { flex: 1; min-width: 0; }
.q-name { font-size: 12.5px; color: var(--text-2); }
.q-name b { color: var(--text); font-weight: 600; }
.q-line { font-size: 11.5px; color: var(--text-3); }
.q-line.err { color: var(--danger); }
.q-acts { flex: none; display: flex; gap: 6px; }
.bar-track { height: 4px; border-radius: 2px; background: var(--surface-3); overflow: hidden; margin: 5px 0 3px; }
.bar-track i { display: block; height: 100%; background: var(--accent); transition: width 0.3s; }
.bar-track i.done { background: var(--ok); }
.bar-track i.failed, .bar-track i.canceled { background: var(--danger); }
.bar-track i.paused { background: var(--warn); }
.tier { font-style: normal; padding: 1px 6px; border-radius: var(--radius-pill); background: linear-gradient(135deg, #f59e0b, #f97316); color: #fff; font-size: 10px; font-weight: 600; }
@media (max-width: 760px) {
    .fm { inset: 4px; padding: 8px; }
    .fm-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) auto minmax(0, 1fr); }
    .fm-body.single { grid-template-rows: minmax(0, 1fr); } /* 只有对方一栏（网页端）：占满整个高度，不留半屏空白 */
    .fm-mid { flex-direction: row; }
    .fm-mid .arrow { flex: 1; min-height: 40px; }
    .fm-mid .arrow svg { transform: rotate(90deg); }
    .mid-sep { display: none; }
    .fm-tip { display: none; }
    .q-list { max-height: 120px; }
}
</style>
