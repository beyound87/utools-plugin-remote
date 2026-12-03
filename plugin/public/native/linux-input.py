# uRemote Linux 系统助手（明文 python3 脚本，由系统自带解释器执行）。
#
# 作用：远程控制时，通过 X11 的 XTest 扩展把对方的鼠标、键盘、文字输入注入本机。
# - 只通过插件创建的两条本地 FIFO 管道收发 JSON 行，不访问网络、不写文件。
# - Wayland 桌面下 XTest 只能控制 XWayland 程序（系统限制），插件会提示用户。
# - 插件进程退出后请求管道关闭，本助手随之退出。
import ctypes
import ctypes.util
import json
import os
import sys
import time

IMPORT_ERROR = ""


def load(names):
    for name in names:
        path = ctypes.util.find_library(name) or ("lib%s.so" % name)
        try:
            return ctypes.CDLL(path)
        except OSError:
            continue
    return None


xlib = load(["X11"])
xtst = load(["Xtst"])
if not xlib:
    IMPORT_ERROR = "缺少 libX11，无法控制本机（请确认使用 X11 桌面）"
elif not xtst:
    IMPORT_ERROR = "缺少 libXtst，请安装后重试（例如 sudo apt install libxtst6）"

if not IMPORT_ERROR:
    xlib.XOpenDisplay.restype = ctypes.c_void_p
    xlib.XOpenDisplay.argtypes = [ctypes.c_char_p]
    xlib.XFlush.argtypes = [ctypes.c_void_p]
    xlib.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
    xlib.XDisplayKeycodes.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
    xlib.XGetKeyboardMapping.restype = ctypes.POINTER(ctypes.c_ulong)
    xlib.XGetKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
    xlib.XChangeKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_ulong), ctypes.c_int]
    xlib.XFree.argtypes = [ctypes.c_void_p]
    xlib.XKeysymToKeycode.restype = ctypes.c_ubyte
    xlib.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
    xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
    xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]

# 浏览器按键编号 → X 鼠标按键：左 1、中 2、右 3、后退 8、前进 9
BUTTONS = {0: 1, 1: 2, 2: 3, 3: 8, 4: 9}
WHEEL_UNIT = 120


class Input:
    def __init__(self):
        self.display = xlib.XOpenDisplay(None)
        if not self.display:
            raise RuntimeError("无法连接 X 显示服务（DISPLAY 未设置或不是 X11 桌面）")
        self.wheel = [0, 0]
        low, high = ctypes.c_int(), ctypes.c_int()
        xlib.XDisplayKeycodes(self.display, ctypes.byref(low), ctypes.byref(high))
        self.spare = self.find_spare(low.value, high.value)

    def find_spare(self, low, high):
        """找一个没有绑定任何字符的键码，用来临时映射要输入的 Unicode 字符"""
        per = ctypes.c_int()
        count = high - low + 1
        mapping = xlib.XGetKeyboardMapping(self.display, low, count, ctypes.byref(per))
        try:
            for index in range(count - 1, -1, -1):
                if all(mapping[index * per.value + j] == 0 for j in range(per.value)):
                    return low + index
        finally:
            xlib.XFree(mapping)
        return 0

    def button(self, code, down):
        xtst.XTestFakeButtonEvent(self.display, code, 1 if down else 0, 0)

    def scroll(self, axis, amount):
        # 累积到一格再发送：X 的滚轮是离散的按键 4/5（上下）、6/7（左右）
        self.wheel[axis] += amount
        while abs(self.wheel[axis]) >= WHEEL_UNIT:
            step = 1 if self.wheel[axis] > 0 else -1
            if axis == 1:
                code = 5 if step > 0 else 4
            else:
                code = 7 if step > 0 else 6
            self.button(code, True)
            self.button(code, False)
            self.wheel[axis] -= step * WHEEL_UNIT

    def events(self, items):
        count = 0
        for item in items[:200]:
            kind = item[0]
            if kind == "m":
                xtst.XTestFakeMotionEvent(self.display, -1, int(item[1]), int(item[2]), 0)
            elif kind in ("d", "u") and item[1] in BUTTONS:
                self.button(BUTTONS[item[1]], kind == "d")
            elif kind == "w":
                if item[1]:
                    self.scroll(0, int(item[1]))
                if item[2]:
                    self.scroll(1, int(item[2]))
            elif kind in ("kd", "ku") and 8 <= int(item[1]) <= 255:
                xtst.XTestFakeKeyEvent(self.display, int(item[1]), 1 if kind == "kd" else 0, 0)
            else:
                continue
            count += 1
        xlib.XFlush(self.display)
        return count

    def symbols(self, code):
        """某个键码的前两级字符：(不按 Shift, 按住 Shift)"""
        per = ctypes.c_int()
        mapping = xlib.XGetKeyboardMapping(self.display, code, 1, ctypes.byref(per))
        try:
            return (mapping[0] if per.value > 0 else 0, mapping[1] if per.value > 1 else 0)
        finally:
            xlib.XFree(mapping)

    def press(self, code, shift):
        shift_code = xlib.XKeysymToKeycode(self.display, 0xFFE1) if shift else 0  # Shift_L
        if shift_code:
            xtst.XTestFakeKeyEvent(self.display, shift_code, 1, 0)
        xtst.XTestFakeKeyEvent(self.display, code, 1, 0)
        xtst.XTestFakeKeyEvent(self.display, code, 0, 0)
        if shift_code:
            xtst.XTestFakeKeyEvent(self.display, shift_code, 0, 0)

    def type_char(self, char):
        point = ord(char)
        keysym = point if 0x20 <= point <= 0x7E or 0xA0 <= point <= 0xFF else 0x01000000 + point
        if char == "\n":
            keysym = 0xFF0D  # Return
        elif char == "\t":
            keysym = 0xFF09
        code = xlib.XKeysymToKeycode(self.display, keysym)
        temporary = False
        shift = False
        if code:
            # 字符在该键的哪一级：基础级直接按；Shift 级（大写字母、!@# 等）按住 Shift 再按
            base, shifted = self.symbols(code)
            if base == keysym:
                shift = False
            elif shifted == keysym:
                shift = True
            else:
                code = 0
        if not code:
            # 键盘布局里没有这个字符：临时把空闲键码映射到它，按完再恢复
            if not self.spare:
                return False
            syms = (ctypes.c_ulong * 1)(keysym)
            xlib.XChangeKeyboardMapping(self.display, self.spare, 1, syms, 1)
            xlib.XSync(self.display, 0)
            code = self.spare
            temporary = True
            # X 规定：键上只有一个大写字母时按“小写/大写”一对处理，不按 Shift 会输成小写
            shift = char.isalpha() and char != char.lower()
        self.press(code, shift)
        xlib.XSync(self.display, 0)
        if temporary:
            time.sleep(0.004)  # 等目标程序读取映射后再恢复
            empty = (ctypes.c_ulong * 1)(0)
            xlib.XChangeKeyboardMapping(self.display, self.spare, 1, empty, 1)
            xlib.XSync(self.display, 0)
        return True

    def text(self, value):
        typed = 0
        for char in str(value)[:4000]:
            if char == "\r":
                continue
            if self.type_char(char):
                typed += 1
        return typed

    def dispatch(self, op, args):
        if op == "ping":
            return "pong"
        if op == "input":
            return self.events(args[0] if args else [])
        if op == "text":
            return self.text(args[0] if args else "")
        if op == "info":
            return {"wayland": bool(os.environ.get("WAYLAND_DISPLAY")), "session": os.environ.get("XDG_SESSION_TYPE", "")}
        raise ValueError("unknown op %s" % op)


def write_line(fd, value):
    data = (json.dumps(value, ensure_ascii=False) + "\n").encode("utf-8")
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        view = view[written:]


def main():
    if len(sys.argv) < 3:
        return 2
    request_path, response_path = sys.argv[-2], sys.argv[-1]
    request = os.open(request_path, os.O_RDONLY)
    response = os.open(response_path, os.O_WRONLY)
    if IMPORT_ERROR:
        write_line(response, {"e": IMPORT_ERROR})
        return 1
    try:
        handler = Input()
    except Exception as error:
        write_line(response, {"e": str(error)})
        return 1
    write_line(response, {"r": {"backend": "xtest"}})
    pending = b""
    while True:
        chunk = os.read(request, 65536)
        if not chunk:
            return 0
        pending += chunk
        while b"\n" in pending:
            line, pending = pending.split(b"\n", 1)
            try:
                value = json.loads(line.decode("utf-8"))
                write_line(response, {"r": handler.dispatch(value.get("op"), value.get("a") or [])})
            except Exception as error:
                write_line(response, {"e": str(error) or error.__class__.__name__})


if __name__ == "__main__":
    sys.exit(main())
