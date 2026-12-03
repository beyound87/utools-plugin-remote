// 界面语言：中文为源文案，英文按“中文原文 → 英文”查表；没有翻译的保持中文（逐步补全，不会出现空白或键名）。
// 默认跟随系统 / 浏览器语言，可在设置里手动切换（存在本机）。
import { ref } from 'vue';
import EN from './i18n-en.js';

const KEY = 'uremote.lang';
function detect() {
    try {
        const saved = globalThis.localStorage?.getItem(KEY);
        if (saved === 'zh' || saved === 'en') return saved;
    } catch {
        /* 不可读：按系统 */
    }
    const lang = String(globalThis.navigator?.language || 'zh').toLowerCase();
    return lang.startsWith('zh') ? 'zh' : 'en';
}

/** 当前语言：'zh' | 'en'（响应式，切换后界面自动刷新） */
export const locale = ref(detect());
if (globalThis.document) document.documentElement.lang = locale.value === 'en' ? 'en' : 'zh-CN';

export function setLocale(value) {
    locale.value = value === 'en' ? 'en' : 'zh';
    try {
        globalThis.localStorage?.setItem(KEY, locale.value);
    } catch {
        /* 不可写 */
    }
    if (globalThis.document) document.documentElement.lang = locale.value === 'en' ? 'en' : 'zh-CN';
}

/**
 * 取当前语言的文案：t('已连接 {n} 台', { n: 3 })
 * @param {string} zh 中文原文（同时是查表的键）
 * @param {Record<string, string|number>} [vars] 占位符 {name} 的值
 */
export function t(zh, vars) {
    let text = locale.value === 'en' ? EN[zh] || (vars ? zh : matchPattern(zh)) : zh;
    if (vars) for (const [k, v] of Object.entries(vars)) text = text.split(`{${k}}`).join(String(v));
    return text;
}

// 运行时拼出来的中文（如“已暂停 · 1.2 MB / 3 MB”）：词典里写成带占位符的条目，显示时按模式匹配后填回数值；
// 数值本身若是中文也查表（如传输状态）。只在英文界面、精确查不到时才匹配，结果缓存。
let patterns = null;
const patternCache = new Map();
function compilePatterns() {
    patterns = [];
    for (const [key, value] of Object.entries(EN)) {
        if (!/\{\w+\}/.test(key)) continue;
        const fixed = key.replace(/\{\w+\}/g, '').trim();
        // 箭头分隔的结构（“局域网 → 中继”）：先拆开再逐段翻译，优先于其他模式
        const split = /^[→↔]$/.test(fixed);
        // 固定文字太少（如“{n}帧”）会误伤别的句子：只供带变量的调用精确使用，不参与模式匹配
        if (!split && fixed.length < 3) continue;
        const names = [];
        const source = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{(\w+)\\\}/g, (_, name) => (names.push(name), '([\\s\\S]+?)'));
        // 优先级：带箭头又有其他文字的（“{a} ↔ {b}（{c}）”）> 纯箭头拆分 > 其余按固定文字长度
        const weight = /[→↔]/.test(fixed) ? (split ? 1000 : 2000) : key.replace(/\{\w+\}/g, '').length;
        patterns.push({ re: new RegExp(`^${source}$`), names, value, weight });
    }
    patterns.sort((a, b) => b.weight - a.weight); // 固定文字越多越具体，优先匹配
}
function matchPattern(text) {
    if (typeof text !== 'string' || !/[一-鿿]/.test(text)) return text;
    if (patternCache.has(text)) return patternCache.get(text);
    if (!patterns) compilePatterns();
    let out = text;
    for (const p of patterns) {
        const m = p.re.exec(text);
        if (!m) continue;
        out = p.value;
        p.names.forEach((name, i) => (out = out.split(`{${name}}`).join(EN[m[i + 1]] || matchPattern(m[i + 1])))); // 片段本身也可能是要翻译的（嵌套的动态文案）
        break;
    }
    if (patternCache.size > 500) patternCache.clear();
    patternCache.set(text, out);
    return out;
}

/** 测试与统计用：某段中文是否已有英文 */
export const hasEnglish = (zh) => Object.prototype.hasOwnProperty.call(EN, zh);
