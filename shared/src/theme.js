// 外观设置：界面风格（A/B/C）、亮暗模式、主题色、圆角强度。插件与网页端共用。
// 只修改 <html> 上的 data 属性与 CSS 变量；颜色变体用 JS 计算（兼容不支持 color-mix 的 Chromium 108 / iOS Safari 15）。

export const STYLES = [
    { id: 'hub', name: '设备中心', desc: '左侧列出全部设备，点一下看详情、进入桌面（推荐）' },
    { id: 'clean', name: '清爽卡片', desc: '信息分块清楚，一目了然' },
    { id: 'console', name: '专业控制台', desc: '深色科技感，设备卡片墙，适合多设备' },
    { id: 'focus', name: '极简聚焦', desc: '超大设备码，操作最少，适合帮长辈远程' }
];

export const ACCENTS = [
    { id: 'indigo', name: '靛蓝', color: '#4f46e5' },
    { id: 'sky', name: '天青', color: '#0891b2' },
    { id: 'green', name: '翠绿', color: '#16a34a' },
    { id: 'amber', name: '琥珀', color: '#d97706' },
    { id: 'orange', name: '橙', color: '#ea580c' },
    { id: 'rose', name: '玫红', color: '#e11d48' },
    { id: 'violet', name: '紫', color: '#7c3aed' },
    { id: 'graphite', name: '石墨', color: '#475569' }
];

export const DEFAULT_APPEARANCE = { style: 'hub', mode: 'auto', accent: '#4f46e5', radius: 1 };
export const RADIUS_MAX = 2;

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

export function parseHex(hex) {
    const match = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!match) return null;
    const n = parseInt(match[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex([r, g, b]) {
    return `#${[r, g, b].map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('')}`;
}

function mix(a, b, amount) {
    return a.map((v, i) => v + (b[i] - v) * amount);
}

/** 相对亮度（WCAG），用于决定主题色上的文字用黑还是白 */
function luminance([r, g, b]) {
    const c = [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

/** 校验并规整外观设置（来自存储或用户输入） */
export function sanitizeAppearance(value) {
    const input = value && typeof value === 'object' ? value : {};
    return {
        style: STYLES.some((s) => s.id === input.style) ? input.style : DEFAULT_APPEARANCE.style,
        mode: ['auto', 'light', 'dark'].includes(input.mode) ? input.mode : DEFAULT_APPEARANCE.mode,
        accent: parseHex(input.accent) ? toHex(parseHex(input.accent)) : DEFAULT_APPEARANCE.accent,
        radius: Number.isFinite(input.radius) ? clamp(Math.round(input.radius * 20) / 20, 0, RADIUS_MAX) : DEFAULT_APPEARANCE.radius
    };
}

/** 由主题色计算各种变体（亮色与暗色背景各一套） */
export function accentPalette(hex, dark) {
    const base = parseHex(hex) || parseHex(DEFAULT_APPEARANCE.accent);
    const white = [255, 255, 255];
    const black = [0, 0, 0];
    // 暗色模式下主题色稍微提亮，保证在深色背景上可读
    const accent = dark ? mix(base, white, 0.12) : base;
    return {
        '--accent': toHex(accent),
        '--accent-hover': toHex(dark ? mix(accent, white, 0.12) : mix(accent, black, 0.1)),
        '--accent-soft': toHex(dark ? mix([24, 26, 36], accent, 0.22) : mix(white, accent, 0.12)),
        '--accent-ring': `rgba(${accent.map(Math.round).join(',')},0.35)`,
        '--on-accent': luminance(accent) > 0.45 ? '#111111' : '#ffffff'
    };
}

/**
 * 应用外观到文档。
 * @param {object} appearance 已规整的设置
 * @param {boolean} systemDark 系统（uTools / 浏览器）当前是否暗色
 * @param {Document} [doc]
 */
export function applyAppearance(appearance, systemDark, doc = globalThis.document) {
    const a = sanitizeAppearance(appearance);
    const dark = a.mode === 'dark' || (a.mode === 'auto' && systemDark);
    const root = doc.documentElement;
    root.dataset.style = a.style;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.style.setProperty('--r', String(a.radius));
    for (const [name, value] of Object.entries(accentPalette(a.accent, dark))) root.style.setProperty(name, value);
    return { ...a, dark };
}
