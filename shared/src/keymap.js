// 物理按键映射：KeyboardEvent.code → 各平台按键编码。
// 远程控制按“键位”发送（与键盘布局、输入法无关）；中文等文字输入走“发送文字”。
// win: [扫描码, 是否扩展键]

export const KEYS = {
    Escape: { win: [0x01, 0] },
    Digit1: { win: [0x02, 0] }, Digit2: { win: [0x03, 0] }, Digit3: { win: [0x04, 0] }, Digit4: { win: [0x05, 0] },
    Digit5: { win: [0x06, 0] }, Digit6: { win: [0x07, 0] }, Digit7: { win: [0x08, 0] }, Digit8: { win: [0x09, 0] },
    Digit9: { win: [0x0a, 0] }, Digit0: { win: [0x0b, 0] }, Minus: { win: [0x0c, 0] }, Equal: { win: [0x0d, 0] },
    Backspace: { win: [0x0e, 0] }, Tab: { win: [0x0f, 0] },
    KeyQ: { win: [0x10, 0] }, KeyW: { win: [0x11, 0] }, KeyE: { win: [0x12, 0] }, KeyR: { win: [0x13, 0] },
    KeyT: { win: [0x14, 0] }, KeyY: { win: [0x15, 0] }, KeyU: { win: [0x16, 0] }, KeyI: { win: [0x17, 0] },
    KeyO: { win: [0x18, 0] }, KeyP: { win: [0x19, 0] }, BracketLeft: { win: [0x1a, 0] }, BracketRight: { win: [0x1b, 0] },
    Enter: { win: [0x1c, 0] }, ControlLeft: { win: [0x1d, 0] },
    KeyA: { win: [0x1e, 0] }, KeyS: { win: [0x1f, 0] }, KeyD: { win: [0x20, 0] }, KeyF: { win: [0x21, 0] },
    KeyG: { win: [0x22, 0] }, KeyH: { win: [0x23, 0] }, KeyJ: { win: [0x24, 0] }, KeyK: { win: [0x25, 0] },
    KeyL: { win: [0x26, 0] }, Semicolon: { win: [0x27, 0] }, Quote: { win: [0x28, 0] }, Backquote: { win: [0x29, 0] },
    ShiftLeft: { win: [0x2a, 0] }, Backslash: { win: [0x2b, 0] },
    KeyZ: { win: [0x2c, 0] }, KeyX: { win: [0x2d, 0] }, KeyC: { win: [0x2e, 0] }, KeyV: { win: [0x2f, 0] },
    KeyB: { win: [0x30, 0] }, KeyN: { win: [0x31, 0] }, KeyM: { win: [0x32, 0] }, Comma: { win: [0x33, 0] },
    Period: { win: [0x34, 0] }, Slash: { win: [0x35, 0] }, ShiftRight: { win: [0x36, 0] },
    NumpadMultiply: { win: [0x37, 0] }, AltLeft: { win: [0x38, 0] }, Space: { win: [0x39, 0] }, CapsLock: { win: [0x3a, 0] },
    F1: { win: [0x3b, 0] }, F2: { win: [0x3c, 0] }, F3: { win: [0x3d, 0] }, F4: { win: [0x3e, 0] }, F5: { win: [0x3f, 0] },
    F6: { win: [0x40, 0] }, F7: { win: [0x41, 0] }, F8: { win: [0x42, 0] }, F9: { win: [0x43, 0] }, F10: { win: [0x44, 0] },
    NumLock: { win: [0x45, 1] }, ScrollLock: { win: [0x46, 0] },
    Numpad7: { win: [0x47, 0] }, Numpad8: { win: [0x48, 0] }, Numpad9: { win: [0x49, 0] }, NumpadSubtract: { win: [0x4a, 0] },
    Numpad4: { win: [0x4b, 0] }, Numpad5: { win: [0x4c, 0] }, Numpad6: { win: [0x4d, 0] }, NumpadAdd: { win: [0x4e, 0] },
    Numpad1: { win: [0x4f, 0] }, Numpad2: { win: [0x50, 0] }, Numpad3: { win: [0x51, 0] }, Numpad0: { win: [0x52, 0] },
    NumpadDecimal: { win: [0x53, 0] }, IntlBackslash: { win: [0x56, 0] }, F11: { win: [0x57, 0] }, F12: { win: [0x58, 0] },
    NumpadEnter: { win: [0x1c, 1] }, ControlRight: { win: [0x1d, 1] }, NumpadDivide: { win: [0x35, 1] },
    PrintScreen: { win: [0x37, 1] }, AltRight: { win: [0x38, 1] }, Home: { win: [0x47, 1] }, ArrowUp: { win: [0x48, 1] },
    PageUp: { win: [0x49, 1] }, ArrowLeft: { win: [0x4b, 1] }, ArrowRight: { win: [0x4d, 1] }, End: { win: [0x4f, 1] },
    ArrowDown: { win: [0x50, 1] }, PageDown: { win: [0x51, 1] }, Insert: { win: [0x52, 1] }, Delete: { win: [0x53, 1] },
    MetaLeft: { win: [0x5b, 1] }, MetaRight: { win: [0x5c, 1] }, ContextMenu: { win: [0x5d, 1] },
    Pause: { win: [0x45, 0] }
};

export function isKnownKey(code) {
    return typeof code === 'string' && Object.prototype.hasOwnProperty.call(KEYS, code);
}

/** 组合键快捷条：显示名 → 按键序列（依次按下、逆序抬起） */
/** 按对方系统给出组合键（macOS 用 Command，Linux 没有任务管理器快捷键） */
export function shortcutsFor(platform) {
    if (platform === 'darwin') return MAC_SHORTCUTS;
    if (platform === 'linux') return LINUX_SHORTCUTS;
    return SHORTCUTS;
}

export const MAC_SHORTCUTS = {
    'Command+Tab 切换程序': ['MetaLeft', 'Tab'],
    'Command+Space 聚焦搜索': ['MetaLeft', 'Space'],
    'Command+Q 退出程序': ['MetaLeft', 'KeyQ'],
    'Command+W 关闭窗口': ['MetaLeft', 'KeyW'],
    'Command+Option+Esc 强制退出': ['MetaLeft', 'AltLeft', 'Escape'],
    'Control+Command+Q 锁屏': ['ControlLeft', 'MetaLeft', 'KeyQ'],
    'Command+Shift+3 截屏': ['MetaLeft', 'ShiftLeft', 'Digit3'],
    'Command+C 复制': ['MetaLeft', 'KeyC'],
    'Command+V 粘贴': ['MetaLeft', 'KeyV']
};

export const LINUX_SHORTCUTS = {
    'Super 活动 / 开始': ['MetaLeft'],
    'Alt+Tab 切换窗口': ['AltLeft', 'Tab'],
    'Alt+F4 关闭窗口': ['AltLeft', 'F4'],
    'Ctrl+Alt+T 终端': ['ControlLeft', 'AltLeft', 'KeyT'],
    'Ctrl+Alt+L 锁屏': ['ControlLeft', 'AltLeft', 'KeyL'],
    'Ctrl+C 复制': ['ControlLeft', 'KeyC'],
    'Ctrl+V 粘贴': ['ControlLeft', 'KeyV']
};

export const SHORTCUTS = {
    'Ctrl+Alt+Del（不支持）': null,
    'Win 开始菜单': ['MetaLeft'],
    'Alt+Tab 切换窗口': ['AltLeft', 'Tab'],
    'Win+D 显示桌面': ['MetaLeft', 'KeyD'],
    'Win+E 文件管理': ['MetaLeft', 'KeyE'],
    'Win+R 运行': ['MetaLeft', 'KeyR'],
    'Ctrl+Shift+Esc 任务管理器': ['ControlLeft', 'ShiftLeft', 'Escape'],
    'Win+L 锁屏': ['MetaLeft', 'KeyL'],
    'Alt+F4 关闭窗口': ['AltLeft', 'F4'],
    'Ctrl+C 复制': ['ControlLeft', 'KeyC'],
    'Ctrl+V 粘贴': ['ControlLeft', 'KeyV']
};

/** macOS 虚拟键码（kVK_*）。PrintScreen / ScrollLock / Pause 映射为 F13 / F14 / F15，Insert 映射为 Help */
export const MAC_KEYCODES = {
    KeyA: 0x00, KeyS: 0x01, KeyD: 0x02, KeyF: 0x03, KeyH: 0x04, KeyG: 0x05, KeyZ: 0x06, KeyX: 0x07, KeyC: 0x08, KeyV: 0x09,
    IntlBackslash: 0x0a, KeyB: 0x0b, KeyQ: 0x0c, KeyW: 0x0d, KeyE: 0x0e, KeyR: 0x0f, KeyY: 0x10, KeyT: 0x11,
    Digit1: 0x12, Digit2: 0x13, Digit3: 0x14, Digit4: 0x15, Digit6: 0x16, Digit5: 0x17, Equal: 0x18, Digit9: 0x19,
    Digit7: 0x1a, Minus: 0x1b, Digit8: 0x1c, Digit0: 0x1d, BracketRight: 0x1e, KeyO: 0x1f, KeyU: 0x20, BracketLeft: 0x21,
    KeyI: 0x22, KeyP: 0x23, Enter: 0x24, KeyL: 0x25, KeyJ: 0x26, Quote: 0x27, KeyK: 0x28, Semicolon: 0x29, Backslash: 0x2a,
    Comma: 0x2b, Slash: 0x2c, KeyN: 0x2d, KeyM: 0x2e, Period: 0x2f, Tab: 0x30, Space: 0x31, Backquote: 0x32, Backspace: 0x33,
    Escape: 0x35, MetaRight: 0x36, MetaLeft: 0x37, ShiftLeft: 0x38, CapsLock: 0x39, AltLeft: 0x3a, ControlLeft: 0x3b,
    ShiftRight: 0x3c, AltRight: 0x3d, ControlRight: 0x3e, NumpadDecimal: 0x41, NumpadMultiply: 0x43, NumpadAdd: 0x45,
    NumLock: 0x47, NumpadDivide: 0x4b, NumpadEnter: 0x4c, NumpadSubtract: 0x4e, Numpad0: 0x52, Numpad1: 0x53, Numpad2: 0x54,
    Numpad3: 0x55, Numpad4: 0x56, Numpad5: 0x57, Numpad6: 0x58, Numpad7: 0x59, Numpad8: 0x5b, Numpad9: 0x5c,
    F5: 0x60, F6: 0x61, F7: 0x62, F3: 0x63, F8: 0x64, F9: 0x65, F11: 0x67, PrintScreen: 0x69, ScrollLock: 0x6b, F10: 0x6d,
    ContextMenu: 0x6e, F12: 0x6f, Pause: 0x71, Insert: 0x72, Home: 0x73, PageUp: 0x74, Delete: 0x75, F4: 0x76, End: 0x77,
    F2: 0x78, PageDown: 0x79, F1: 0x7a, ArrowLeft: 0x7b, ArrowRight: 0x7c, ArrowDown: 0x7d, ArrowUp: 0x7e
};

/** Linux：扩展键的 evdev 键码（扫描码 → evdev）；其余按键 evdev 键码与扫描码相同。X 键码 = evdev + 8 */
const LINUX_EXTENDED = { 0x1c: 96, 0x1d: 97, 0x35: 98, 0x37: 99, 0x38: 100, 0x47: 102, 0x48: 103, 0x49: 104, 0x4b: 105, 0x4d: 106, 0x4f: 107, 0x50: 108, 0x51: 109, 0x52: 110, 0x53: 111, 0x5b: 125, 0x5c: 126, 0x5d: 127, 0x45: 69 };

/** 某个按键在目标系统上的原生编码：Windows [扫描码, 扩展]；macOS [键码, 0]；Linux [X 键码, 0] */
export function nativeKey(code, platform) {
    const key = KEYS[code];
    if (!key) return null;
    if (platform === 'darwin') return Object.prototype.hasOwnProperty.call(MAC_KEYCODES, code) ? [MAC_KEYCODES[code], 0] : null;
    if (platform === 'linux') {
        const [scan, extended] = key.win;
        const evdev = code === 'Pause' ? 119 : extended ? LINUX_EXTENDED[scan] : scan;
        return evdev ? [evdev + 8, 0] : null;
    }
    return key.win;
}
