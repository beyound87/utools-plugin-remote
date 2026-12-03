// uRemote macOS 系统助手（明文 JXA 脚本，由系统自带的 /usr/bin/osascript -l JavaScript 执行）。
//
// 作用：远程控制时，通过 CoreGraphics 把对方的鼠标、键盘、文字输入注入本机；读取剪贴板变化计数；锁屏。
// - 需要用户在 系统设置 > 隐私与安全性 > 辅助功能 中允许 uTools（未允许时系统会丢弃注入的事件）。
// - 只通过插件创建的两条本地 FIFO 管道收发 JSON 行，不访问网络、不写文件、不启动其他程序。
// - 插件进程退出后请求管道关闭，本助手随之退出。
// 注意：本文件不是 Node 模块，只由 osascript 执行。
ObjC.import("Foundation");
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
ObjC.bindFunction("AXIsProcessTrusted", ["bool", []]);
// 以“任意指针”声明，传入 $.malloc 分配的 UTF-16 缓冲区（JS 数组不会自动转换成 C 数组）
ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["void *", "unsigned long", "void *"]]);

var TOTAL_CALLS_BEFORE_RECYCLE = 60000; // 长期运行的 osascript 会累积对象：处理一定次数后退出，由插件透明重启
var RECYCLE_NOTICE = 2000;
var totalCalls = 0;
var WHEEL_UNIT = 120;

// CGEventType
var MOVED = 5, LEFT_DOWN = 1, LEFT_UP = 2, RIGHT_DOWN = 3, RIGHT_UP = 4, OTHER_DOWN = 25, OTHER_UP = 26;
var LEFT_DRAGGED = 6, RIGHT_DRAGGED = 7, OTHER_DRAGGED = 27;
var TAP = 0; // kCGHIDEventTap
// 修饰键：键码 → 标志位（注入按键时附带，组合键才能生效）
var MODIFIER_FLAGS = { 0x38: 0x20000, 0x3c: 0x20000, 0x3b: 0x40000, 0x3e: 0x40000, 0x3a: 0x80000, 0x3d: 0x80000, 0x37: 0x100000, 0x36: 0x100000, 0x39: 0x10000 };

var position = { x: 0, y: 0 };
var buttonsDown = {};
var modifiers = {};
var clickState = { at: 0, x: 0, y: 0, count: 0, button: -1 };
var wheel = [0, 0];

function flags() {
    var value = 0;
    for (var code in modifiers) if (modifiers[code]) value |= MODIFIER_FLAGS[code] || 0;
    return value;
}

function post(event) {
    if (!event) return;
    $.CGEventSetFlags(event, flags());
    $.CGEventPost(TAP, event);
    $.CFRelease(event);
}

function mouseEvent(type, button) {
    var cgButton = button === 2 ? 1 : button === 0 ? 0 : 2;
    return $.CGEventCreateMouseEvent(null, type, $.CGPointMake(position.x, position.y), cgButton);
}

function move(x, y) {
    position = { x: x, y: y };
    // 按住按键时移动要发“拖动”事件，否则拖拽、框选不生效
    var type = buttonsDown[0] ? LEFT_DRAGGED : buttonsDown[2] ? RIGHT_DRAGGED : buttonsDown[1] ? OTHER_DRAGGED : MOVED;
    post(mouseEvent(type, buttonsDown[0] ? 0 : buttonsDown[2] ? 2 : 1));
}

function button(index, down) {
    if (index < 0 || index > 4) return;
    if (index > 2) return; // 后退 / 前进键 macOS 没有统一含义，忽略
    var type = index === 0 ? (down ? LEFT_DOWN : LEFT_UP) : index === 2 ? (down ? RIGHT_DOWN : RIGHT_UP) : down ? OTHER_DOWN : OTHER_UP;
    var event = mouseEvent(type, index);
    if (down) {
        // 双击：同一位置 0.4 秒内再次按下，需要告诉系统点击次数
        var now = Date.now();
        var near = Math.abs(position.x - clickState.x) < 5 && Math.abs(position.y - clickState.y) < 5;
        clickState.count = clickState.button === index && near && now - clickState.at < 400 ? clickState.count + 1 : 1;
        clickState = { at: now, x: position.x, y: position.y, count: clickState.count, button: index };
    }
    $.CGEventSetIntegerValueField(event, 1, clickState.count); // kCGMouseEventClickState
    buttonsDown[index] = down;
    post(event);
}

function scroll(dx, dy) {
    wheel[0] += dx;
    wheel[1] += dy;
    var lines = [Math.trunc(wheel[0] / WHEEL_UNIT * 3), Math.trunc(wheel[1] / WHEEL_UNIT * 3)];
    if (!lines[0] && !lines[1]) return;
    wheel[0] -= lines[0] * WHEEL_UNIT / 3;
    wheel[1] -= lines[1] * WHEEL_UNIT / 3;
    // 约定：正值 = 向下 / 向右；CoreGraphics：正值 = 向上 / 向左
    post($.CGEventCreateScrollWheelEvent(null, 1, 2, -lines[1], -lines[0]));
}

function key(code, down) {
    if (code < 0 || code > 0x7f) return;
    if (MODIFIER_FLAGS[code] !== undefined) modifiers[code] = down;
    post($.CGEventCreateKeyboardEvent(null, code, down));
}

function text(value) {
    var str = String(value || "").slice(0, 4000);
    var typed = 0;
    // 每个事件最多带 20 个 UTF-16 字符
    var chars = Array.from(str); // 按字符切段：代理对（emoji 等）不被劈开
    for (var i = 0; i < chars.length; i += 20) {
        var chunk = chars.slice(i, i + 20).join("").replace(/\r/g, "");
        if (!chunk) continue;
        var length = chunk.length; // JS 字符串长度即 UTF-16 单元数
        var down = null;
        var up = null;
        var buffer = null;
        try {
            buffer = $.malloc(length * 2);
            for (var j = 0; j < length; j++) {
                var unit = chunk.charCodeAt(j);
                buffer[j * 2] = unit & 0xff;
                buffer[j * 2 + 1] = (unit >> 8) & 0xff;
            }
            down = $.CGEventCreateKeyboardEvent(null, 0, true);
            up = $.CGEventCreateKeyboardEvent(null, 0, false);
            $.CGEventKeyboardSetUnicodeString(down, length, buffer);
            $.CGEventKeyboardSetUnicodeString(up, length, buffer);
            $.CGEventPost(TAP, down);
            $.CGEventPost(TAP, up);
        } catch (error) {
            // 兜底：用系统“辅助功能”的 keystroke 输入（同样支持中文，速度稍慢）
            systemEvents().keystroke(chunk);
        } finally {
            if (down) $.CFRelease(down);
            if (up) $.CFRelease(up);
            if (buffer) $.free(buffer);
        }
        typed += length;
    }
    return typed;
}

var systemEventsApp = null;
function systemEvents() {
    if (!systemEventsApp) systemEventsApp = Application("System Events");
    return systemEventsApp;
}

function events(list) {
    var count = 0;
    var items = (list || []).slice(0, 200);
    for (var i = 0; i < items.length; i++) {
        var e = items[i];
        if (e[0] === "m") move(Number(e[1]), Number(e[2]));
        else if (e[0] === "d" || e[0] === "u") button(Number(e[1]), e[0] === "d");
        else if (e[0] === "w") scroll(Number(e[1]) || 0, Number(e[2]) || 0);
        else if (e[0] === "kd" || e[0] === "ku") key(Number(e[1]), e[0] === "kd");
        else continue;
        count++;
    }
    return count;
}

/** 锁屏：Control + Command + Q（macOS 10.13+ 的系统锁屏快捷键） */
function lock() {
    modifiers = { 0x3b: true, 0x37: true };
    key(0x0c, true);
    key(0x0c, false);
    modifiers = {};
    return true;
}

function dispatch(op, args) {
    switch (op) {
        case "ping": return "pong";
        case "trusted": return Boolean($.AXIsProcessTrusted());
        case "input": return events(args[0]);
        case "text": return text(args[0]);
        case "clipSeq": return Number($.NSPasteboard.generalPasteboard.changeCount);
        case "lock": return lock();
        default: throw new Error("unknown op " + op);
    }
}

function write(output, value) {
    var text = $(JSON.stringify(value) + "\n");
    output.writeData(text.dataUsingEncoding($.NSUTF8StringEncoding));
}

function run(argv) {
    var requestPath = argv[argv.length - 2];
    var responsePath = argv[argv.length - 1];
    var input = $.NSFileHandle.fileHandleForReadingAtPath(requestPath);
    var output = $.NSFileHandle.fileHandleForWritingAtPath(responsePath);
    if (!input || input.isNil() || !output || output.isNil()) return;
    write(output, { r: { backend: "quartz" } });
    var pending = "";
    var raw = $.NSMutableData.data;
    for (;;) {
        var data;
        try {
            data = input.availableData;
        } catch (error) {
            return;
        }
        if (!data || data.isNil() || Number(data.length) === 0) return;
        raw.appendData(data);
        // 一次读到半个中文字符时整体解码会失败：先攒着，等后续字节到齐再解码
        var chunk = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(raw, $.NSUTF8StringEncoding));
        if (typeof chunk !== "string") continue;
        raw.setLength(0);
        pending += chunk;
        var index;
        while ((index = pending.indexOf("\n")) >= 0) {
            var line = pending.slice(0, index);
            pending = pending.slice(index + 1);
            var reply;
            try {
                var request = JSON.parse(line);
                reply = { r: dispatch(request.op, request.a || []) };
                if (reply.r === undefined) reply.r = null;
            } catch (error) {
                reply = { e: String((error && error.message) || error) };
            }
            totalCalls += 1;
            if (totalCalls >= TOTAL_CALLS_BEFORE_RECYCLE) reply.recycle = true;
            else if (totalCalls >= TOTAL_CALLS_BEFORE_RECYCLE - RECYCLE_NOTICE) reply.recycleSoon = true;
            write(output, reply);
            if (reply.recycle) return;
        }
    }
}
