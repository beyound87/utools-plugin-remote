// 地址簿：手动收藏的设备（设备码、名称、分组、备注），随 uTools 账号同步；
// 记住的密码单独存入 uTools 加密存储（dbCryptoStorage），不与地址簿明文放在一起。
import { reactive } from 'vue';
import { ut, db, onDbPull } from '@/platform';
import { normalizeDeviceCode } from '@uremote/shared/identity';
import { mergeBook } from '@uremote/shared/bookmerge';

const KEY = 'ur.book';
const PW_PREFIX = 'ur.pw.';
const MAX_ITEMS = 500;

/** 标签：去重、去空，每台最多 8 个、每个 12 字以内（输入时用逗号、顿号或空格分隔） */
export function cleanTags(value) {
    const list = Array.isArray(value) ? value : String(value || '').split(/[,，、\s]+/);
    return [...new Set(list.map((t) => String(t || '').trim().slice(0, 12)).filter(Boolean))].slice(0, 8);
}

function load() {
    const data = db.get(KEY) || {};
    const groups = Array.isArray(data.groups) ? data.groups.filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string').slice(0, 50).map((g) => ({ id: g.id.slice(0, 20), name: g.name.slice(0, 20), at: Number(g.at) || 0 })) : [];
    const tombs = (o) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([k, v]) => typeof k === 'string' && k.length <= 20 && Number.isFinite(v)).slice(0, 1000)) : {});
    const items = Array.isArray(data.items)
        ? data.items
              .filter((i) => i && normalizeDeviceCode(i.code))
              .slice(0, MAX_ITEMS)
              .map((i) => ({
                  code: normalizeDeviceCode(i.code),
                  name: typeof i.name === 'string' ? i.name.slice(0, 40) : '',
                  group: typeof i.group === 'string' ? i.group.slice(0, 20) : '',
                  note: typeof i.note === 'string' ? i.note.slice(0, 200) : '',
                  tags: cleanTags(i.tags || []),
                  at: Number(i.at) || 0
              }))
        : [];
    return { groups, items, removed: tombs(data.removed), removedGroups: tombs(data.removedGroups) };
}

export const book = reactive(load());
// 其他电脑改了地址簿并同步过来：重新读取（否则本机下次保存会用旧数据覆盖掉对方的改动）
onDbPull(() => Object.assign(book, mergeBook(book, load())));

function save() {
    // 保存前先与同步存储里现有的合并：另一台电脑刚改的、还没拉到本机的，不会被本机整份覆盖
    const merged = mergeBook(book, load());
    Object.assign(book, merged);
    db.set(KEY, { groups: merged.groups, items: merged.items, removed: merged.removed, removedGroups: merged.removedGroups });
}

export const canRememberPassword = () => Boolean(ut?.dbCryptoStorage);

export function savedPassword(code) {
    try {
        const value = ut?.dbCryptoStorage?.getItem(PW_PREFIX + code);
        return typeof value === 'string' ? value : '';
    } catch {
        return '';
    }
}

export function hasSavedPassword(code) {
    return Boolean(savedPassword(code));
}

/** 连接成功后记住对方的固定密码（不加入地址簿，只保存在 uTools 加密存储） */
export function rememberPassword(code, password) {
    if (normalizeDeviceCode(code) && password) setPassword(normalizeDeviceCode(code), password);
}

/** 忘记记住的密码（对方改了密码、用户手动忘记） */
export function forgetPassword(code) {
    if (normalizeDeviceCode(code)) setPassword(normalizeDeviceCode(code), '');
    book.pwRev = (book.pwRev || 0) + 1; // 让界面重新判断“已记住密码”
}

function setPassword(code, password) {
    if (!ut?.dbCryptoStorage) return;
    try {
        if (password) ut.dbCryptoStorage.setItem(PW_PREFIX + code, String(password).slice(0, 128));
        else ut.dbCryptoStorage.removeItem(PW_PREFIX + code);
    } catch {
        /* 加密存储不可用时不记住 */
    }
}

/**
 * 新增或修改一台设备。
 * @param {{code: string, name?: string, group?: string, note?: string, password?: string, remember?: boolean}} item
 */
export function upsertItem(item) {
    const code = normalizeDeviceCode(item.code);
    if (!code) throw new Error('设备码应为 9 位数字');
    const index = book.items.findIndex((i) => i.code === code);
    const next = { code, name: String(item.name || '').trim().slice(0, 40), group: String(item.group || ''), note: String(item.note || '').trim().slice(0, 200), tags: cleanTags(item.tags), at: Date.now() };
    if (index >= 0) book.items.splice(index, 1, next);
    else {
        if (book.items.length >= MAX_ITEMS) throw new Error(`地址簿最多 ${MAX_ITEMS} 台设备`);
        book.items.unshift(next);
    }
    if (item.remember === false) setPassword(code, '');
    else if (item.password) setPassword(code, item.password);
    save();
    return next;
}

/** 导出（不含密码）：JSON，可在另一台电脑或另一个 uTools 账号导入 */
export function exportBook() {
    return JSON.stringify({ app: 'uremote-book', v: 1, groups: book.groups, items: book.items.map(({ code, name, group, note, tags }) => ({ code, name, group, note, tags })) }, null, 2);
}
/** 导入：支持本插件导出的 JSON，也支持“设备码,名称,备注”的 CSV；已有的设备只更新名称与备注 */
export function importBook(text, groupLimit = 50) {
    let added = 0;
    let updated = 0;
    let skipped = 0;
    const draft = { groups: book.groups.map((g) => ({ ...g })), items: book.items.map((i) => ({ ...i, tags: [...(i.tags || [])] })) };
    const put = (raw) => {
        if (!raw || typeof raw !== 'object') return; // 坏条目跳过
        const code = normalizeDeviceCode(raw.code);
        if (!code) return;
        const exists = draft.items.find((i) => i.code === code);
        if (exists) {
            exists.at = Date.now(); // 导入的修改算新改动（同步时胜出）
            exists.name = String(raw.name || exists.name).trim().slice(0, 40);
            exists.note = String(raw.note || exists.note).trim().slice(0, 200);
            if (raw.tags) exists.tags = cleanTags([...(exists.tags || []), ...cleanTags(raw.tags)]);
            updated += 1;
        } else if (draft.items.length >= MAX_ITEMS) {
            skipped += 1; // 超过地址簿上限
        } else {
            draft.items.push({ code, name: String(raw.name || '').trim().slice(0, 40), group: draft.groups.some((g) => g.id === raw.group) ? raw.group : '', note: String(raw.note || '').trim().slice(0, 200), tags: cleanTags(raw.tags || []), at: Date.now() });
            added += 1;
        }
    };
    const trimmed = String(text || '').trim();
    if (trimmed.startsWith('{')) {
        const data = JSON.parse(trimmed);
        if (data?.app !== 'uremote-book' || !Array.isArray(data.items)) throw new Error('不是 uRemote 地址簿文件');
        for (const g of Array.isArray(data.groups) ? data.groups : []) {
            if (g && typeof g.id === 'string' && typeof g.name === 'string' && !draft.groups.some((x) => x.id === g.id) && draft.groups.length < Math.min(50, groupLimit)) draft.groups.push({ id: g.id.slice(0, 20), name: g.name.slice(0, 20), at: Date.now() });
        }
        data.items.forEach(put);
    } else {
        for (const line of trimmed.split(/\r?\n/).slice(0, MAX_ITEMS + 1)) {
            const [code, name, note] = csvFields(line).map((v) => v.trim());
            if (/\d/.test(code || '')) put({ code, name, note });
        }
    }
    book.groups = draft.groups;
    book.items = draft.items;
    save();
    return { added, updated, skipped };
}

/** 一行 CSV（或制表符分隔）拆成字段：支持引号里含逗号、"" 转义 */
function csvFields(line) {
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quoted) {
            if (ch === '"' && line[i + 1] === '"') (cur += '"'), (i += 1);
            else if (ch === '"') quoted = false;
            else cur += ch;
        } else if (ch === '"' && !cur.trim()) quoted = true;
        else if (ch === ',' || ch === '\t') out.push(cur), (cur = '');
        else cur += ch;
    }
    out.push(cur);
    return out;
}

export function removeItem(code) {
    book.items = book.items.filter((i) => i.code !== code);
    book.removed = { ...(book.removed || {}), [code]: Date.now() }; // 墓碑：同步到其他电脑后也删掉
    setPassword(code, '');
    save();
}

export function addGroup(name, limit) {
    const clean = String(name || '').trim().slice(0, 20);
    if (!clean) throw new Error('请输入分组名称');
    if (book.groups.some((g) => g.name === clean)) throw new Error('已有同名分组');
    if (book.groups.length >= limit) throw new Error(`免费版最多 ${limit} 个分组，开通 VIP 不限`);
    const group = { id: `g${Date.now().toString(36)}`, name: clean, at: Date.now() };
    book.groups.push(group);
    save();
    return group;
}

export function renameGroup(id, name) {
    const group = book.groups.find((g) => g.id === id);
    const clean = String(name || '').trim().slice(0, 20);
    if (group && clean) {
        group.name = clean;
        group.at = Date.now();
        save();
    }
}

export function removeGroup(id) {
    book.groups = book.groups.filter((g) => g.id !== id);
    book.removedGroups = { ...(book.removedGroups || {}), [id]: Date.now() };
    for (const item of book.items) if (item.group === id) (item.group = ''), (item.at = Date.now());
    save();
}
