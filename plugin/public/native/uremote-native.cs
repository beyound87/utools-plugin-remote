// uRemote Windows 系统助手（明文 C# 源码，由 Windows 自带的 PowerShell / .NET 编译器在运行时编译）。
//
// 作用：执行远程键鼠输入（SendInput）、读取前台窗口权限、锁屏等。
// - 只通过本机命名管道接收请求（每行一个 JSON），管道只允许当前用户访问；不访问网络、不读写文件、不执行外部命令。
// - 所有判断逻辑在插件的 JS 代码中，这里只做系统调用封装。
// - 启动它的插件进程退出后，本助手随之退出。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

public static class UrNative
{
    // ---------- Win32 声明 ----------
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)]
    struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public InputUnion u; }

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool LockWorkStation();
    [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT value, int size);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }

    // 超级屏：显示器切成“复制”模式（只剩一块屏，所有程序都在上面）/ 恢复“扩展”模式（系统记住的多屏布局）
    [DllImport("user32.dll")] static extern int SetDisplayConfig(uint numPathArrayElements, IntPtr pathArray, uint numModeInfoArrayElements, IntPtr modeInfoArray, uint flags);
    static bool DisplayTopology(string mode) {
        const uint SDC_APPLY = 0x80, SDC_TOPOLOGY_CLONE = 0x2, SDC_TOPOLOGY_EXTEND = 0x4;
        uint topology = mode == "clone" ? SDC_TOPOLOGY_CLONE : mode == "extend" ? SDC_TOPOLOGY_EXTEND : 0;
        if (topology == 0) return false;
        bool ok = SetDisplayConfig(0, IntPtr.Zero, 0, IntPtr.Zero, SDC_APPLY | topology) == 0;
        if (ok) clonedByUs = mode == "clone";
        return ok;
    }
    static volatile bool clonedByUs;
    static void RestoreTopology() { if (clonedByUs) { try { DisplayTopology("extend"); } catch { } } }

    // 单窗口共享：窗口可见区域（物理像素，不含阴影）；最小化时先还原
    static object WindowRect(long handle) {
        var hwnd = new IntPtr(handle);
        if (!IsWindow(hwnd)) return null;
        if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
        RECT r;
        if (DwmGetWindowAttribute(hwnd, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0 && !GetWindowRect(hwnd, out r)) return null;
        return new Dictionary<string, object> { { "x", r.Left }, { "y", r.Top }, { "width", r.Right - r.Left }, { "height", r.Bottom - r.Top } };
    }
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    // 把对方的某个窗口切到前台（远程“窗口列表”）：最小化的先还原；
    // 系统的前台锁只允许前台线程切换前台：临时把本线程的输入挂到当前前台线程上（不模拟按键，不打断对方输入）
    static bool FocusWindow(long handle) {
        var hwnd = new IntPtr(handle);
        if (!IsWindow(hwnd)) return false;
        if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
        uint pid;
        uint fg = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        uint me = GetCurrentThreadId();
        bool attached = fg != 0 && fg != me && AttachThreadInput(me, fg, true);
        try {
            BringWindowToTop(hwnd);
            return SetForegroundWindow(hwnd);
        } finally {
            if (attached) AttachThreadInput(me, fg, false);
        }
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool SystemParametersInfo(uint action, uint param, StringBuilder value, uint flags);

    // 桌面壁纸：只临时修改（不写入用户配置，SPIF_SENDCHANGE），注销或重新登录后系统自动恢复原壁纸
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder info, int length, out int needed);
    // 当前接收输入的桌面：平时是 Default；UAC 确认框、锁屏等系统安全桌面普通进程打不开 → secure
    static string InputDesktop() {
        IntPtr h = OpenInputDesktop(0, false, 0x0001);
        if (h == IntPtr.Zero) return "secure";
        var sb = new StringBuilder(256);
        int needed;
        bool ok = GetUserObjectInformation(h, 2, sb, sb.Capacity * 2, out needed);
        CloseDesktop(h);
        return ok ? sb.ToString() : "secure";
    }
    static string GetWallpaper() { var sb = new StringBuilder(1024); SystemParametersInfo(0x0073, (uint)sb.Capacity, sb, 0); return sb.ToString(); }
    // 剪贴板文件列表：Windows 剪贴板 API 必须在 STA 线程调用
    static object RunSta(Func<object> work) {
        object result = null; Exception error = null;
        var t = new Thread(() => { try { result = work(); } catch (Exception e) { error = e; } });
        t.SetApartmentState(ApartmentState.STA); t.Start(); t.Join(5000);
        if (error != null) throw error;
        return result;
    }
    static object GetClipboardFiles() {
        return RunSta(() => {
            if (!System.Windows.Forms.Clipboard.ContainsFileDropList()) return new object[0];
            var list = new List<object>();
            foreach (var f in System.Windows.Forms.Clipboard.GetFileDropList()) { if (list.Count >= 100) break; list.Add(f); }
            return list.ToArray();
        });
    }
    static object SetClipboardFiles(object[] files) {
        return RunSta(() => {
            var c = new System.Collections.Specialized.StringCollection();
            foreach (var f in files) { var p = Convert.ToString(f); if (File.Exists(p) || Directory.Exists(p)) c.Add(p); }
            if (c.Count == 0) return false;
            System.Windows.Forms.Clipboard.SetFileDropList(c);
            return true;
        });
    }
    // ---------- 触屏注入（Windows 8+）：每帧带上所有按下中的手指 ----------
    [StructLayout(LayoutKind.Sequential)]
    struct POINTER_INFO { public int pointerType; public uint pointerId; public uint frameId; public int pointerFlags; public IntPtr sourceDevice; public IntPtr hwndTarget; public POINT ptPixelLocation; public POINT ptHimetricLocation; public POINT ptPixelLocationRaw; public POINT ptHimetricLocationRaw; public uint dwTime; public uint historyCount; public int inputData; public uint dwKeyStates; public ulong PerformanceCount; public int ButtonChangeType; }
    [StructLayout(LayoutKind.Sequential)]
    struct POINTER_TOUCH_INFO { public POINTER_INFO pointerInfo; public int touchFlags; public int touchMask; public RECT rcContact; public RECT rcContactRaw; public uint orientation; public uint pressure; }
    [DllImport("user32.dll", SetLastError = true)] static extern bool InitializeTouchInjection(uint maxCount, int mode);
    [DllImport("user32.dll", SetLastError = true)] static extern bool InjectTouchInput(uint count, [In] POINTER_TOUCH_INFO[] contacts);
    // ---------- 手写笔（合成笔设备，带压感与倾斜；Windows 10 1809+） ----------
    [StructLayout(LayoutKind.Sequential)]
    struct POINTER_PEN_INFO { public POINTER_INFO pointerInfo; public int penFlags; public int penMask; public uint pressure; public uint rotation; public int tiltX; public int tiltY; }
    [StructLayout(LayoutKind.Explicit)]
    struct POINTER_TYPE_INFO { [FieldOffset(0)] public int type; [FieldOffset(8)] public POINTER_PEN_INFO pen; [FieldOffset(8)] public POINTER_TOUCH_INFO touch; }
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr CreateSyntheticPointerDevice(int pointerType, uint maxCount, int mode);
    [DllImport("user32.dll", SetLastError = true)] static extern bool InjectSyntheticPointerInput(IntPtr device, [In] POINTER_TYPE_INFO[] info, uint count);
    static IntPtr penDevice = IntPtr.Zero;
    static bool penUnsupported;
    static volatile bool penDown;
    static int penX, penY; // 最后位置：连接断开时在这里抬笔（不能抬在屏幕左上角）
    static readonly object PenLock = new object();
    /** 返回 false：系统不支持合成笔，调用方改用鼠标 */
    static bool Pen(int phase, int x, int y, int pressure, int tiltX, int tiltY) {
        lock (PenLock) {
            if (penUnsupported) return false;
            if (penDevice == IntPtr.Zero) {
                try { penDevice = CreateSyntheticPointerDevice(3 /* PT_PEN */, 1, 1 /* POINTER_FEEDBACK_DEFAULT */); } catch { penDevice = IntPtr.Zero; }
                if (penDevice == IntPtr.Zero) { penUnsupported = true; return false; }
            }
            var info = new POINTER_TYPE_INFO { type = 3 };
            info.pen.pointerInfo.pointerType = 3;
            info.pen.pointerInfo.pointerId = 1;
            info.pen.pointerInfo.ptPixelLocation = new POINT { X = x, Y = y };
            // 0 落笔 1 书写 2 抬笔 3 悬停
            // 接触中带 FIRSTBUTTON：部分老程序靠它当作左键按下
            info.pen.pointerInfo.pointerFlags = phase == 0 ? (0x2 | 0x4 | 0x10 | 0x10000) : phase == 1 ? (0x2 | 0x4 | 0x10 | 0x20000) : phase == 2 ? (0x2 | 0x40000) : (0x2 | 0x20000);
            info.pen.penMask = 0x1 | 0x4 | 0x8; // 压力、倾斜 x、倾斜 y
            info.pen.pressure = (uint)Math.Max(0, Math.Min(1024, phase == 0 || phase == 1 ? Math.Max(1, pressure) : 0));
            info.pen.tiltX = Math.Max(-90, Math.Min(90, tiltX));
            info.pen.tiltY = Math.Max(-90, Math.Min(90, tiltY));
            bool ok = InjectSyntheticPointerInput(penDevice, new[] { info }, 1);
            if (ok) { penDown = phase == 0 || phase == 1 ? true : phase == 2 ? false : penDown; penX = x; penY = y; }
            return true; // 设备可用：偶发注入失败丢弃这一帧，不混入鼠标事件
        }
    }
    static void ReleasePen() {
        if (!penDown) return;
        try { Pen(2, penX, penY, 0, 0, 0); } catch { }
    }
    static bool touchReady;
    static readonly Dictionary<int, POINT> touches = new Dictionary<int, POINT>();
    /** events：[id, phase, x, y]（物理像素） */
    static readonly object TouchLock = new object();
    static void ReleaseTouches() {
        lock (TouchLock) {
            if (!touchReady || touches.Count == 0) return;
            try {
                var frame = new List<POINTER_TOUCH_INFO>();
                foreach (var kv in touches) frame.Add(Contact(kv.Key, kv.Value, 0x40000)); // 全部抬起
                InjectTouchInput((uint)frame.Count, frame.ToArray());
            } catch { }
            touches.Clear();
        }
    }
    static bool Touch(List<object[]> events) {
        lock (TouchLock) return TouchLocked(events);
    }
    static bool TouchLocked(List<object[]> events) {
        if (!touchReady) touchReady = InitializeTouchInjection(10, 1 /* TOUCH_FEEDBACK_DEFAULT */);
        if (!touchReady) return false;
        bool ok = true;
        foreach (var e in events) {
            int id = I(e[1]), phase = I(e[2]);
            var p = new POINT { X = I(e[3]), Y = I(e[4]) };
            var frame = new List<POINTER_TOUCH_INFO>();
            foreach (var kv in touches) if (kv.Key != id) frame.Add(Contact(kv.Key, kv.Value, 0x20000 | 0x2 | 0x4)); // 其他手指：保持按住
            int flags = phase == 0 ? (0x10000 | 0x2 | 0x4) : phase == 1 ? (0x20000 | 0x2 | 0x4) : 0x40000;
            if (phase != 0 && !touches.ContainsKey(id)) continue;
            if (phase == 0 && !touches.ContainsKey(id) && touches.Count >= 10) continue; // 最多 10 个接触点
            frame.Add(Contact(id, p, flags));
            if (phase == 2) touches.Remove(id); else touches[id] = p;
            ok &= InjectTouchInput((uint)frame.Count, frame.ToArray());
        }
        return ok;
    }
    static POINTER_TOUCH_INFO Contact(int id, POINT p, int flags) {
        var c = new POINTER_TOUCH_INFO();
        c.pointerInfo.pointerType = 2; // PT_TOUCH
        c.pointerInfo.pointerId = (uint)id;
        c.pointerInfo.pointerFlags = flags;
        c.pointerInfo.ptPixelLocation = p;
        c.touchFlags = 0;
        c.touchMask = 0x1 | 0x2 | 0x4; // 接触面积、方向、压力
        c.rcContact = new RECT { Left = p.X - 2, Top = p.Y - 2, Right = p.X + 2, Bottom = p.Y + 2 };
        c.orientation = 90;
        c.pressure = 32000;
        return c;
    }

    // ---------- 隐私屏：本机看到黑屏，远程画面照常 ----------
    // 必须由本助手自己建窗口：系统只允许窗口所属进程设置“排除于屏幕采集”（WDA_EXCLUDEFROMCAPTURE），
    // 而 Electron 的 setContentProtection 在实测中只设成 WDA_MONITOR（采集时涂黑 → 对方看到整屏黑）。
    // 设置后回读：不是 0x11（Windows 10 2004 以前的系统不支持）就关掉窗口并报告失败，绝不让对方看到黑屏。
    [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
    [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr hwnd, out uint affinity);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    const uint WDA_EXCLUDEFROMCAPTURE = 0x11;
    static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

    class PrivacyForm : System.Windows.Forms.Form {
        readonly string text;
        public PrivacyForm(int x, int y, int w, int h, string text) {
            this.text = text;
            FormBorderStyle = System.Windows.Forms.FormBorderStyle.None;
            StartPosition = System.Windows.Forms.FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            BackColor = System.Drawing.Color.Black;
            AutoScaleMode = System.Windows.Forms.AutoScaleMode.None; // 物理像素尺寸，不按字体缩放
            Bounds = new System.Drawing.Rectangle(x, y, w, h);
        }
        // 分层 + 鼠标穿透 + 工具窗口（不进 Alt+Tab）+ 不抢焦点：远程的键鼠落到下面的程序上
        protected override System.Windows.Forms.CreateParams CreateParams {
            get { var p = base.CreateParams; p.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x8000000; return p; }
        }
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override void OnPaint(System.Windows.Forms.PaintEventArgs e) {
            base.OnPaint(e);
            if (string.IsNullOrEmpty(text)) return;
            using (var font = new System.Drawing.Font("Microsoft YaHei UI", 20f))
            using (var brush = new System.Drawing.SolidBrush(System.Drawing.Color.FromArgb(150, 150, 150)))
            using (var format = new System.Drawing.StringFormat { Alignment = System.Drawing.StringAlignment.Center, LineAlignment = System.Drawing.StringAlignment.Center }) {
                e.Graphics.DrawString(text, font, brush, ClientRectangle, format);
            }
        }
    }
    [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint key, byte alpha, uint flags);
    static Thread privacyThread;
    static System.Windows.Forms.ApplicationContext privacyContext;
    static System.Windows.Forms.Form privacyHost; // 隐藏的消息窗口：其他线程经它把操作切到界面线程
    static readonly List<PrivacyForm> privacyForms = new List<PrivacyForm>();
    static System.Windows.Forms.Timer privacyTimer;
    static long privacyPingTick; // 插件最近一次确认隐私屏还要开着的时间

    static readonly object privacyLock = new object();
    static void EnsurePrivacyThread() {
        lock (privacyLock) { // 每个管道连接一个线程：并发调用时只建一次，且等它就绪
            if (privacyThread != null && privacyHost != null) return;
            var ready = new ManualResetEvent(false);
            var thread = new Thread(() => {
                try {
                    try { SetThreadDpiAwarenessContext(PerMonitorAwareV2); } catch { }
                    try { System.Windows.Forms.Application.SetUnhandledExceptionMode(System.Windows.Forms.UnhandledExceptionMode.CatchException); } catch { } // 只能在建第一个窗口前设一次：重建线程时会抛，忽略
                    System.Windows.Forms.Application.ThreadException += (s, e) => { }; // 界面线程的异常不弹窗、不拖垮助手（键鼠注入还靠它）
                    var host = new System.Windows.Forms.Form { ShowInTaskbar = false, Opacity = 0, Size = new System.Drawing.Size(1, 1) };
                    var handle = host.Handle; // 建出窗口句柄，Invoke 才可用
                    privacyTimer = new System.Windows.Forms.Timer { Interval = 2000 };
                    // 定期保持最上层（其他置顶窗口可能盖过来）
                    privacyTimer.Tick += (s, e) => {
                        if (privacyForms.Count > 0 && Now() - privacyPingTick > 30000) { ClosePrivacyForms(); return; } // 插件失联：撤掉黑屏
                        try { foreach (var f in privacyForms) SetWindowPos(f.Handle, HWND_TOPMOST, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 /* NOSIZE|NOMOVE|NOACTIVATE */); } catch { }
                    };
                    privacyContext = new System.Windows.Forms.ApplicationContext();
                    privacyHost = host;
                    ready.Set();
                    System.Windows.Forms.Application.Run(privacyContext);
                } catch { }
                finally { privacyHost = null; ready.Set(); } // 初始化失败或线程退出：下次调用重新创建
            });
            thread.SetApartmentState(ApartmentState.STA);
            thread.IsBackground = true;
            privacyThread = thread;
            thread.Start();
            ready.WaitOne(5000);
        }
    }
    static object OnPrivacyThread(Func<object> work) {
        EnsurePrivacyThread();
        if (privacyHost == null) throw new Exception("隐私屏界面线程未就绪");
        return privacyHost.Invoke(work);
    }
    static void ClosePrivacyForms() {
        UnlockLocalInput(); // 隐私屏撤掉（远程结束、插件失联 30 秒、本机 Ctrl+Alt+End）：本机键鼠一并恢复
        privacyTimer.Stop();
        foreach (var f in privacyForms) { try { f.Close(); f.Dispose(); } catch { } }
        privacyForms.Clear();
    }
    /** rects：[[x, y, w, h], ...]（物理像素，每块显示器一项）；全部窗口都确认排除于采集才算成功 */
    static volatile bool inputLockFailed;
    static bool PrivacyShow(object[] rects, string text, bool lockInput) {
        inputLockFailed = false;
        if (rects == null || rects.Length == 0 || rects.Length > 16) return false;
        privacyPingTick = Now();
        return (bool)OnPrivacyThread(() => {
            ClosePrivacyForms();
            foreach (var item in rects) {
                var r = item as object[];
                if (r == null || r.Length < 4) continue;
                int w = I(r[2]), h = I(r[3]);
                if (w <= 0 || h <= 0 || w > 20000 || h > 20000) continue;
                var f = new PrivacyForm(I(r[0]), I(r[1]), w, h, text);
                var hwnd = f.Handle; // 先建句柄、设好排除，再显示：显示前就不会被采集到
                SetLayeredWindowAttributes(hwnd, 0, 255, 2 /* LWA_ALPHA */);
                uint affinity = 0;
                if (!SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) || !GetWindowDisplayAffinity(hwnd, out affinity) || affinity != WDA_EXCLUDEFROMCAPTURE) {
                    f.Dispose();
                    ClosePrivacyForms();
                    return false;
                }
                privacyForms.Add(f);
            }
            if (privacyForms.Count == 0) return false;
            foreach (var f in privacyForms) f.Show();
            privacyTimer.Start();
            if (lockInput && !LockLocalInput()) inputLockFailed = true;
            return true;
        });
    }
    // ---------- 隐私屏期间锁定本机键鼠（只挡实体输入；远程注入的带“注入”标记，照常通过） ----------
    delegate IntPtr LowLevelProc(int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int idHook, LowLevelProc fn, IntPtr hMod, uint threadId);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
    static IntPtr kbHook = IntPtr.Zero, msHook = IntPtr.Zero;
    static LowLevelProc kbProc, msProc; // 保持引用，防止被回收
    static bool physCtrl, physAlt;
    static readonly HashSet<int> swallowedKeys = new HashSet<int>(); // 锁定期间吞掉的按下：对应的抬起也吞
    static int swallowedButtons; // 同上（鼠标键位掩码）
    static IntPtr KeyboardHook(int nCode, IntPtr wParam, IntPtr lParam) {
        if (nCode >= 0) {
            int vk = Marshal.ReadInt32(lParam), flags = Marshal.ReadInt32(lParam, 8);
            bool injected = (flags & 0x10) != 0; // LLKHF_INJECTED
            if (!injected) {
                bool down = wParam == (IntPtr)0x100 || wParam == (IntPtr)0x104;
                if (vk == 0x11 || vk == 0xA2 || vk == 0xA3) physCtrl = down;
                if (vk == 0x12 || vk == 0xA4 || vk == 0xA5) physAlt = down;
                if (down && vk == 0x23 && physCtrl && physAlt) { // Ctrl+Alt+End：本机解除锁定并撤掉隐私屏
                    try { privacyHost.BeginInvoke(new Action(() => ClosePrivacyForms())); } catch { }
                    return CallNextHookEx(kbHook, nCode, wParam, lParam);
                }
                if (down) { swallowedKeys.Add(vk); return (IntPtr)1; } // 挡住本机实体按键
                if (swallowedKeys.Remove(vk)) return (IntPtr)1; // 它的按下被吞了：抬起也吞
                return CallNextHookEx(kbHook, nCode, wParam, lParam); // 锁定前就按着的键：抬起放行，免得解锁后粘住
            }
        }
        return CallNextHookEx(kbHook, nCode, wParam, lParam);
    }
    static IntPtr MouseHook(int nCode, IntPtr wParam, IntPtr lParam) {
        if (nCode >= 0) {
            int flags = Marshal.ReadInt32(lParam, 12);
            if ((flags & 0x01) == 0) {
                int msg = (int)wParam;
                int bit = msg == 0x201 || msg == 0x202 ? 1 : msg == 0x204 || msg == 0x205 ? 2 : msg == 0x207 || msg == 0x208 ? 4 : 0;
                bool up = msg == 0x202 || msg == 0x205 || msg == 0x208;
                if (bit != 0 && up && (swallowedButtons & bit) == 0) return CallNextHookEx(msHook, nCode, wParam, lParam); // 锁定前就按着：抬起放行
                if (bit != 0) swallowedButtons = up ? swallowedButtons & ~bit : swallowedButtons | bit;
                return (IntPtr)1; // 本机实体鼠标（移动、按键、滚轮）：挡住
            }
        }
        return CallNextHookEx(msHook, nCode, wParam, lParam);
    }
    static bool LockLocalInput() { // 在隐私屏界面线程（有消息循环）上调用
        if (kbHook != IntPtr.Zero && msHook != IntPtr.Zero) return true;
        UnlockLocalInput();
        physCtrl = physAlt = false;
        swallowedKeys.Clear();
        swallowedButtons = 0;
        kbProc = KeyboardHook;
        msProc = MouseHook;
        var mod = GetModuleHandle(null);
        kbHook = SetWindowsHookEx(13 /* WH_KEYBOARD_LL */, kbProc, mod, 0);
        msHook = SetWindowsHookEx(14 /* WH_MOUSE_LL */, msProc, mod, 0);
        if (kbHook == IntPtr.Zero || msHook == IntPtr.Zero) { UnlockLocalInput(); return false; } // 只装上一半：都撤掉，如实报告没锁上
        return true;
    }
    static void UnlockLocalInput() {
        if (kbHook != IntPtr.Zero) { try { UnhookWindowsHookEx(kbHook); } catch { } kbHook = IntPtr.Zero; }
        if (msHook != IntPtr.Zero) { try { UnhookWindowsHookEx(msHook); } catch { } msHook = IntPtr.Zero; }
    }
    static bool PrivacyHide() {
        if (privacyThread == null) return true;
        return (bool)OnPrivacyThread(() => { ClosePrivacyForms(); return true; });
    }

    // ---------- 远程期间防止休眠 / 关屏（专用线程设置，助手退出即自动恢复） ----------
    [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint flags);
    static volatile bool awake;
    static Thread awakeThread;
    static bool KeepAwake(bool on) {
        awake = on;
        if (awakeThread == null) {
            awakeThread = new Thread(() => {
                bool current = false;
                while (true) {
                    if (awake != current) {
                        current = awake;
                        SetThreadExecutionState(current ? 0x80000003u /* CONTINUOUS | SYSTEM | DISPLAY */ : 0x80000000u);
                    }
                    Thread.Sleep(1000);
                }
            });
            awakeThread.IsBackground = true;
            awakeThread.Start();
        }
        return true;
    }

    // ---------- 显示分辨率（远程调整，临时生效：CDS_FULLSCREEN 不写入注册表，重置或注销后恢复） ----------
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DEVMODE {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
        public short dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra;
        public int dmFields, dmPositionX, dmPositionY, dmDisplayOrientation, dmDisplayFixedOutput;
        public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
        public short dmLogPixels;
        public int dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency, dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DISPLAY_DEVICE {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public int StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplayDevices(string device, uint index, ref DISPLAY_DEVICE info, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettings(string device, int mode, ref DEVMODE info);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ChangeDisplaySettingsEx(string device, ref DEVMODE mode, IntPtr hwnd, uint flags, IntPtr param);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ChangeDisplaySettingsEx(string device, IntPtr mode, IntPtr hwnd, uint flags, IntPtr param);
    const int ENUM_CURRENT_SETTINGS = -1;
    static DEVMODE NewMode() { var m = new DEVMODE(); m.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE)); return m; }

    /** 位于 (x, y)（物理像素）的显示器：当前分辨率与可选分辨率 */
    static object DisplayModes(int x, int y) {
        var dev = new DISPLAY_DEVICE(); dev.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
        for (uint i = 0; EnumDisplayDevices(null, i, ref dev, 0); i++, dev.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE))) {
            if ((dev.StateFlags & 1) == 0) continue; // 未接入桌面
            var cur = NewMode();
            if (!EnumDisplaySettings(dev.DeviceName, ENUM_CURRENT_SETTINGS, ref cur) || cur.dmPositionX != x || cur.dmPositionY != y) continue;
            var seen = new HashSet<string>();
            var modes = new List<object>();
            var m = NewMode();
            for (int n = 0; EnumDisplaySettings(dev.DeviceName, n, ref m) && n < 2000; n++, m = NewMode()) {
                if (m.dmBitsPerPel < 32 || m.dmPelsWidth < 800 || m.dmPelsHeight < 600 || m.dmDisplayOrientation != cur.dmDisplayOrientation) continue;
                var key = m.dmPelsWidth + "x" + m.dmPelsHeight;
                if (!seen.Add(key)) continue;
                modes.Add(new Dictionary<string, object> { { "w", m.dmPelsWidth }, { "h", m.dmPelsHeight } });
            }
            return new Dictionary<string, object> { { "device", dev.DeviceName }, { "w", cur.dmPelsWidth }, { "h", cur.dmPelsHeight }, { "hz", cur.dmDisplayFrequency }, { "modes", modes.ToArray() } };
        }
        return null;
    }
    /** 临时切换分辨率（优先保持当前刷新率）；返回是否成功 */
    static bool SetResolution(string device, int w, int h) {
        var cur = NewMode();
        if (!EnumDisplaySettings(device, ENUM_CURRENT_SETTINGS, ref cur)) return false;
        DEVMODE best = NewMode(); bool found = false;
        var m = NewMode();
        for (int n = 0; EnumDisplaySettings(device, n, ref m) && n < 2000; n++, m = NewMode()) {
            if (m.dmPelsWidth != w || m.dmPelsHeight != h || m.dmBitsPerPel < 32 || m.dmDisplayOrientation != cur.dmDisplayOrientation) continue;
            if (!found || m.dmDisplayFrequency == cur.dmDisplayFrequency || (best.dmDisplayFrequency != cur.dmDisplayFrequency && m.dmDisplayFrequency > best.dmDisplayFrequency)) { best = m; found = true; }
        }
        if (!found) return false;
        best.dmFields = 0x80000 | 0x100000 | 0x400000; // DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY
        return ChangeDisplaySettingsEx(device, ref best, IntPtr.Zero, 0x04 /* CDS_FULLSCREEN：临时 */, IntPtr.Zero) == 0;
    }
    /** 恢复为系统设置中的分辨率 */
    static bool ResetResolution(string device) {
        return ChangeDisplaySettingsEx(string.IsNullOrEmpty(device) ? null : device, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero) == 0;
    }

    // ---------- 本机绘制光标：远程操作期间隐藏被控端的系统光标（控制端按光标形状在本机画，跟手），读取当前光标形状 ----------
    [StructLayout(LayoutKind.Sequential)] struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT ptScreenPos; }
    [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO info);
    [DllImport("user32.dll")] static extern IntPtr LoadCursor(IntPtr instance, IntPtr name);
    [DllImport("user32.dll")] static extern bool SetSystemCursor(IntPtr cursor, uint id);
    [DllImport("user32.dll")] static extern IntPtr CreateCursor(IntPtr instance, int hotX, int hotY, int width, int height, byte[] andPlane, byte[] xorPlane);
    [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW")] static extern bool SystemParametersInfoPtr(uint action, uint param, IntPtr value, uint flags);
    // 标准光标编号（OCR_* 与 IDC_* 数值相同）→ 控制端用的 CSS 光标名
    static readonly uint[] CursorIds = { 32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651 };
    static readonly string[] CursorNames = { "default", "text", "wait", "crosshair", "default", "nwse-resize", "nesw-resize", "ew-resize", "ns-resize", "move", "not-allowed", "pointer", "progress", "help" };
    static readonly Dictionary<IntPtr, string> CursorByHandle = new Dictionary<IntPtr, string>();
    static readonly object CursorLock = new object();
    static bool cursorHidden;
    // 毫秒计时用 Stopwatch：Environment.TickCount 每 24.9 天回绕，回绕前后会误判（.NET Framework 没有 TickCount64）
    static readonly Stopwatch Clock = Stopwatch.StartNew();
    static long Now() { return Clock.ElapsedMilliseconds; }
    static long lastInjectTick = -100000;
    static long physicalTick = -100000;
    static long lastContactTick = 0; // 插件最近一次查询光标 / 要求隐藏的时间：插件卡死或被结束后不再查询，到期自动恢复光标

    static void InitCursors() {
        RestoreCursor(true); // 上次异常退出可能留下隐藏的光标：先恢复（同时建好光标对照表）
        BuildCursorMap();
        // 本机有人动了真鼠标：立即恢复显示光标（远程注入的移动不算）
        var watch = new Thread(() => {
            POINT last; GetCursorPos(out last);
            while (true) {
                Thread.Sleep(100);
                POINT now;
                // 读不到鼠标位置，或已进入锁屏 / UAC 等安全桌面：立即恢复光标（这时检测不到本机鼠标，不能让对方面对一个没有光标的界面）
                bool gotPos = GetCursorPos(out now);
                if (!gotPos || (cursorHidden && !string.Equals(InputDesktop(), "Default", StringComparison.OrdinalIgnoreCase))) {
                    lock (CursorLock) { if (cursorHidden) RestoreCursor(); }
                    physicalTick = Now();
                    continue;
                }
                // 租约：隐藏期间插件 8 秒没来联系（插件卡死、被结束而助手还活着）：自行恢复，不让本机一直没有光标
                if (cursorHidden && Now() - lastContactTick > 8000) { lock (CursorLock) { if (cursorHidden) RestoreCursor(); } }
                bool moved = now.X != last.X || now.Y != last.Y;
                last = now;
                if (!moved || Now() - lastInjectTick < 300) continue;
                physicalTick = Now();
                lock (CursorLock) { if (cursorHidden) RestoreCursor(); }
            }
        }) { IsBackground = true };
        watch.Start();
    }
    static string CursorShape() {
        lastContactTick = Now();
        var info = new CURSORINFO { cbSize = Marshal.SizeOf(typeof(CURSORINFO)) };
        if (!GetCursorInfo(ref info)) return "default";
        if ((info.flags & 1) == 0) return "none"; // 程序自己隐藏了光标（看视频、打字时）
        string name;
        lock (CursorByHandle) return CursorByHandle.TryGetValue(info.hCursor, out name) ? name : "default";
    }
    /** on：把所有标准光标换成透明的（系统接管这些副本）；off：从注册表重新加载用户的光标方案 */
    static bool HideCursor(bool on) {
        lock (CursorLock) {
            lastContactTick = Now();
            if (!on) { RestoreCursor(); return !cursorHidden; } // 返回是否真的恢复了（失败时插件保留“已隐藏”标记，稍后重试）
            if (cursorHidden) return true;
            if (Now() - physicalTick < 3000) return false; // 本机有人在用鼠标：不隐藏
            var andPlane = new byte[128]; var xorPlane = new byte[128];
            for (int i = 0; i < andPlane.Length; i++) andPlane[i] = 0xFF;
            foreach (var id in CursorIds) {
                var blank = CreateCursor(IntPtr.Zero, 0, 0, 32, 32, andPlane, xorPlane);
                if (blank != IntPtr.Zero) SetSystemCursor(blank, id);
            }
            cursorHidden = true;
            BuildCursorMap(); // 隐藏后各光标的句柄换了：重建，形状同步照常
            return true;
        }
    }
    static void RestoreCursor(bool force = false) {
        if (!cursorHidden && !force) return;
        // 只有系统确认重新加载了光标方案才算恢复；失败（例如此刻在安全桌面）保留标志，监视线程下一轮重试
        if (SystemParametersInfoPtr(0x0057 /* SPI_SETCURSORS */, 0, IntPtr.Zero, 0)) {
            cursorHidden = false;
            BuildCursorMap();
        } else cursorHidden = true;
    }
    /** 系统光标句柄 → 名称（隐藏 / 恢复后句柄会变，必须重建，否则读到的形状都成了“箭头”） */
    static void BuildCursorMap() {
        lock (CursorByHandle) {
            CursorByHandle.Clear();
            for (int i = 0; i < CursorIds.Length; i++) {
                var handle = LoadCursor(IntPtr.Zero, new IntPtr(CursorIds[i]));
                if (handle != IntPtr.Zero && !CursorByHandle.ContainsKey(handle)) CursorByHandle[handle] = CursorNames[i];
            }
        }
    }

    static bool SetWallpaper(string path) { return SystemParametersInfo(0x0014, 0, new StringBuilder(path ?? ""), 0x02); }
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT point);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returned);
    [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
    [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X; public int Y; }

    static readonly IntPtr PerMonitorAwareV2 = new IntPtr(-4);
    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    const uint MOUSEEVENTF_MOVE = 0x0001, MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004,
        MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010, MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040,
        MOUSEEVENTF_XDOWN = 0x0080, MOUSEEVENTF_XUP = 0x0100, MOUSEEVENTF_WHEEL = 0x0800, MOUSEEVENTF_HWHEEL = 0x1000,
        MOUSEEVENTF_VIRTUALDESK = 0x4000, MOUSEEVENTF_ABSOLUTE = 0x8000;
    const uint KEYEVENTF_EXTENDEDKEY = 0x0001, KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004, KEYEVENTF_SCANCODE = 0x0008;
    const int SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77, SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;

    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };
    static Mutex helperMutex;

    public static void Run(string pipeName, int ownerPid)
    {
        try { SetProcessDpiAwarenessContext(PerMonitorAwareV2); } catch { }
        bool created;
        helperMutex = new Mutex(true, "Local\\uRemote.NativeHelper." + pipeName, out created);
        if (!created) return;
        InitCursors();
        AppDomain.CurrentDomain.ProcessExit += (s, e) => { ReleaseAllHeld(); ReleaseTouches(); ReleasePen(); RestoreTopology(); lock (CursorLock) RestoreCursor(true); };
        WatchOwner(ownerPid);
        var security = new PipeSecurity();
        security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
        var next = CreateServer(pipeName, security);
        while (true)
        {
            var server = next;
            try { server.WaitForConnection(); }
            catch
            {
                try { server.Dispose(); } catch { }
                next = CreateServer(pipeName, security);
                continue;
            }
            next = CreateServer(pipeName, security);
            var thread = new Thread(() => Serve(server)) { IsBackground = true };
            thread.Start();
        }
    }

    static NamedPipeServerStream CreateServer(string pipeName, PipeSecurity security)
    {
        for (int attempt = 0; ; attempt++)
        {
            try
            {
                return new NamedPipeServerStream(pipeName, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances,
                    PipeTransmissionMode.Byte, PipeOptions.None, 0, 0, security);
            }
            catch
            {
                if (attempt >= 50) throw;
                Thread.Sleep(20);
            }
        }
    }

    static readonly HashSet<int> Owners = new HashSet<int>();

    static void WatchOwner(int ownerPid)
    {
        lock (Owners) { if (!Owners.Add(ownerPid)) return; }
        var thread = new Thread(() =>
        {
            try { Process.GetProcessById(ownerPid).WaitForExit(); } catch { }
            lock (Owners)
            {
                Owners.Remove(ownerPid);
                if (Owners.Count == 0) { lock (CursorLock) RestoreCursor(true); Environment.Exit(0); }
            }
        }) { IsBackground = true };
        thread.Start();
    }

    // 按下未抬起的键（"k:扫描码:扩展"）与鼠标键（"b:编号"），按连接分别记录
    [ThreadStatic] static HashSet<string> held;
    static readonly object HeldLock = new object();
    static readonly List<HashSet<string>> AllHeld = new List<HashSet<string>>();
    static void ReleaseHeld(HashSet<string> set)
    {
        if (set == null) return;
        var list = new List<INPUT>();
        lock (HeldLock)
        {
            foreach (var k in set)
            {
                var p = k.Split(':');
                if (p[0] == "k")
                {
                    var input = new INPUT { type = INPUT_KEYBOARD };
                    input.u.ki.wScan = (ushort)int.Parse(p[1]);
                    input.u.ki.dwFlags = KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP | (p[2] == "1" ? KEYEVENTF_EXTENDEDKEY : 0);
                    list.Add(input);
                }
                else if (p[0] == "b")
                {
                    var input = new INPUT { type = INPUT_MOUSE };
                    switch (int.Parse(p[1]))
                    {
                        case 0: input.u.mi.dwFlags = MOUSEEVENTF_LEFTUP; break;
                        case 1: input.u.mi.dwFlags = MOUSEEVENTF_MIDDLEUP; break;
                        case 2: input.u.mi.dwFlags = MOUSEEVENTF_RIGHTUP; break;
                        case 3: input.u.mi.dwFlags = MOUSEEVENTF_XUP; input.u.mi.mouseData = 1; break;
                        case 4: input.u.mi.dwFlags = MOUSEEVENTF_XUP; input.u.mi.mouseData = 2; break;
                        default: continue;
                    }
                    list.Add(input);
                }
            }
            set.Clear();
        }
        if (list.Count == 0) return;
        try { var arr = list.ToArray(); SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT))); } catch { }
    }
    static void ReleaseAllHeld()
    {
        List<HashSet<string>> sets;
        lock (HeldLock) sets = new List<HashSet<string>>(AllHeld);
        foreach (var set in sets) ReleaseHeld(set);
    }

    static void Serve(NamedPipeServerStream server)
    {
        try { SetThreadDpiAwarenessContext(PerMonitorAwareV2); } catch { }
        held = new HashSet<string>();
        lock (HeldLock) AllHeld.Add(held);
        try
        {
            var reader = new StreamReader(server, new UTF8Encoding(false));
            var writer = new StreamWriter(server, new UTF8Encoding(false)) { AutoFlush = true };
            string line;
            while ((line = reader.ReadLine()) != null)
            {
                object result = null;
                string error = null;
                try
                {
                    var request = (Dictionary<string, object>)Json.DeserializeObject(line);
                    var args = request.ContainsKey("a") && request["a"] is object[] ? (object[])request["a"] : new object[0];
                    result = Dispatch((string)request["op"], args);
                }
                catch (Exception e) { error = e.Message; }
                var reply = new Dictionary<string, object>();
                if (error != null) reply["e"] = error; else reply["r"] = result;
                writer.Write(Json.Serialize(reply) + "\n");
            }
        }
        catch { }
        finally
        {
            ReleaseHeld(held); // 连接断开：这条连接按下的键、鼠标键全部抬起
            ReleaseTouches(); // 以及按在屏上的手指
            ReleasePen(); // 和按着的笔
            lock (HeldLock) AllHeld.Remove(held);
            try { server.Dispose(); } catch { }
        }
    }

    static int I(object value) { return Convert.ToInt32(value); }
    static double D(object value) { return Convert.ToDouble(value); }

    static object Dispatch(string op, object[] a)
    {
        switch (op)
        {
            case "ping": return "pong";
            case "own": WatchOwner(I(a[0])); return true;
            case "input": return Input((object[])a[0]);
            case "text": return TypeText(Convert.ToString(a[0]));
            case "cursor": { POINT p; GetCursorPos(out p); return new Dictionary<string, object> { { "x", p.X }, { "y", p.Y } }; }
            case "cursorShape": return CursorShape();
            case "hideCursor": return HideCursor(Convert.ToBoolean(a[0]));
            case "foregroundElevated": return ForegroundElevated();
            case "inputDesktop": return InputDesktop();
            case "lock": { lock (CursorLock) RestoreCursor(); return LockWorkStation(); } // 锁屏前先恢复光标（锁屏界面上不能没有光标）
            case "clipSeq": return (long)GetClipboardSequenceNumber();
            case "windowRect": return WindowRect(Convert.ToInt64(a[0]));
            case "windowRectQuiet": {
                // 超级桌面：只读窗口位置，最小化 / 不可见的返回 null（不弹出窗口）
                var hq = new IntPtr(Convert.ToInt64(a[0]));
                if (!IsWindow(hq) || IsIconic(hq) || !IsWindowVisible(hq)) return null;
                RECT rq;
                if (DwmGetWindowAttribute(hq, 9, out rq, Marshal.SizeOf(typeof(RECT))) != 0 && !GetWindowRect(hq, out rq)) return null;
                return new Dictionary<string, object> { { "x", rq.Left }, { "y", rq.Top }, { "width", rq.Right - rq.Left }, { "height", rq.Bottom - rq.Top } };
            }
            case "foregroundRect": {
                var fg = GetForegroundWindow();
                if (fg == IntPtr.Zero) return null;
                RECT fr;
                if (DwmGetWindowAttribute(fg, 9, out fr, Marshal.SizeOf(typeof(RECT))) != 0 && !GetWindowRect(fg, out fr)) return null;
                return new Dictionary<string, object> { { "handle", fg.ToInt64() }, { "x", fr.Left }, { "y", fr.Top }, { "width", fr.Right - fr.Left }, { "height", fr.Bottom - fr.Top } };
            }
            case "focusWindow": return FocusWindow(Convert.ToInt64(a[0]));
            case "displayTopology": return DisplayTopology(Convert.ToString(a[0]));
            case "keepAwake": return KeepAwake(Convert.ToBoolean(a[0]));
            case "privacyShow": return PrivacyShow(a[0] as object[], a.Length > 1 ? Convert.ToString(a[1]) : "", a.Length > 2 && Convert.ToBoolean(a[2]));
            case "privacyHide": return PrivacyHide();
            case "privacyKeep": { privacyPingTick = Now(); return privacyForms.Count > 0; }
            case "privacyLockFailed": return inputLockFailed;
            case "penReady": return penDevice != IntPtr.Zero && !penUnsupported; // 手写笔走的是系统笔输入（而不是退回鼠标）
            case "clipFiles": return GetClipboardFiles();
            case "setClipFiles": return SetClipboardFiles((object[])a[0]);
            case "wallpaperGet": return GetWallpaper();
            case "wallpaperSet": return SetWallpaper(Convert.ToString(a[0]));
            case "displayModes": return DisplayModes(I(a[0]), I(a[1]));
            case "setResolution": return SetResolution(Convert.ToString(a[0]), I(a[1]), I(a[2]));
            case "resetResolution": return ResetResolution(Convert.ToString(a[0]));
            case "metrics": return new Dictionary<string, object> {
                { "vx", GetSystemMetrics(SM_XVIRTUALSCREEN) }, { "vy", GetSystemMetrics(SM_YVIRTUALSCREEN) },
                { "vw", GetSystemMetrics(SM_CXVIRTUALSCREEN) }, { "vh", GetSystemMetrics(SM_CYVIRTUALSCREEN) } };
            default: throw new Exception("不支持的操作：" + op);
        }
    }

    // ---------- 键鼠输入 ----------
    // 事件格式（由插件换算好）：
    //   ["m", x, y]        移动到虚拟桌面物理像素坐标
    //   ["d"/"u", button]  0 左 1 中 2 右 3 后退 4 前进
    //   ["w", dx, dy]      滚轮，单位为 WHEEL_DELTA（120 = 一格），正值 = 向右 / 向下
    //   ["r", dx, dy]      相对移动（游戏模式）
    //   ["kd"/"ku", scan, extended]
    static int Input(object[] events)
    {
        var list = new List<INPUT>();
        var touchEvents = new List<object[]>();
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN), vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1), vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1);
        foreach (var item in events)
        {
            var e = item as object[];
            if (e == null || e.Length < 2) continue;
            var type = Convert.ToString(e[0]);
            if (type == "m" && e.Length >= 3)
            {
                lastInjectTick = Now();
                double x = D(e[1]), y = D(e[2]);
                var input = new INPUT { type = INPUT_MOUSE };
                input.u.mi.dx = (int)Math.Round((x - vx) * 65535.0 / vw);
                input.u.mi.dy = (int)Math.Round((y - vy) * 65535.0 / vh);
                input.u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                list.Add(input);
            }
            else if (type == "t" && e.Length >= 5)
            {
                lastInjectTick = Now();
                touchEvents.Add(e);
            }
            else if (type == "p" && e.Length >= 7)
            {
                lastInjectTick = Now();
                int phase = I(e[1]), px = I(e[2]), py = I(e[3]);
                // 先把前面排着的鼠标 / 键盘事件发出去，保持先后顺序
                if (list.Count > 0) { var pending = list.ToArray(); SendInput((uint)pending.Length, pending, Marshal.SizeOf(typeof(INPUT))); list.Clear(); }
                if (!Pen(phase, px, py, I(e[4]), I(e[5]), I(e[6])))
                {
                    // 不支持合成笔（Windows 10 1809 以前）：笔当鼠标
                    var move = new INPUT { type = INPUT_MOUSE };
                    move.u.mi.dx = (int)Math.Round((px - vx) * 65535.0 / vw);
                    move.u.mi.dy = (int)Math.Round((py - vy) * 65535.0 / vh);
                    move.u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                    list.Add(move);
                    if (phase == 0 || phase == 2)
                    {
                        var btn = new INPUT { type = INPUT_MOUSE };
                        btn.u.mi.dwFlags = phase == 0 ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
                        list.Add(btn);
                        if (held != null) lock (HeldLock) { if (phase == 0) held.Add("b:0"); else held.Remove("b:0"); } // 连接断开时补抬左键
                    }
                }
            }
            else if (type == "r" && e.Length >= 3)
            {
                lastInjectTick = Now();
                // 相对移动：不带 ABSOLUTE，游戏通过原始输入读取位移
                var input = new INPUT { type = INPUT_MOUSE };
                input.u.mi.dx = Math.Max(-2000, Math.Min(2000, I(e[1])));
                input.u.mi.dy = Math.Max(-2000, Math.Min(2000, I(e[2])));
                input.u.mi.dwFlags = MOUSEEVENTF_MOVE;
                list.Add(input);
            }
            else if (type == "d" || type == "u")
            {
                bool down = type == "d";
                int button = I(e[1]);
                var input = new INPUT { type = INPUT_MOUSE };
                switch (button)
                {
                    case 0: input.u.mi.dwFlags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP; break;
                    case 1: input.u.mi.dwFlags = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP; break;
                    case 2: input.u.mi.dwFlags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP; break;
                    case 3: input.u.mi.dwFlags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; input.u.mi.mouseData = 1; break;
                    case 4: input.u.mi.dwFlags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; input.u.mi.mouseData = 2; break;
                    default: continue;
                }
                list.Add(input);
            }
            else if (type == "w" && e.Length >= 3)
            {
                int dx = I(e[1]), dy = I(e[2]);
                if (dy != 0)
                {
                    var input = new INPUT { type = INPUT_MOUSE };
                    input.u.mi.dwFlags = MOUSEEVENTF_WHEEL;
                    input.u.mi.mouseData = unchecked((uint)(-dy)); // Windows：正值向上滚
                    list.Add(input);
                }
                if (dx != 0)
                {
                    var input = new INPUT { type = INPUT_MOUSE };
                    input.u.mi.dwFlags = MOUSEEVENTF_HWHEEL;
                    input.u.mi.mouseData = unchecked((uint)dx);
                    list.Add(input);
                }
            }
            else if ((type == "kd" || type == "ku") && e.Length >= 3)
            {
                var input = new INPUT { type = INPUT_KEYBOARD };
                input.u.ki.wScan = (ushort)I(e[1]);
                input.u.ki.dwFlags = KEYEVENTF_SCANCODE | (I(e[2]) != 0 ? KEYEVENTF_EXTENDEDKEY : 0) | (type == "ku" ? KEYEVENTF_KEYUP : 0);
                list.Add(input);
            }
        }
        if (touchEvents.Count > 0) Touch(touchEvents);
        if (list.Count == 0) return 0;
        var array = list.ToArray();
        var sent = SendInput((uint)array.Length, array, Marshal.SizeOf(typeof(INPUT)));
        if (sent != array.Length) throw new Exception("系统拒绝了输入（对方当前窗口可能需要管理员权限）");
        if (held != null)
        {
            lock (HeldLock)
            {
                foreach (var item in events)
                {
                    var e = item as object[];
                    if (e == null || e.Length < 2) continue;
                    var type = Convert.ToString(e[0]);
                    if ((type == "kd" || type == "ku") && e.Length >= 3)
                    {
                        var key = "k:" + I(e[1]) + ":" + (I(e[2]) != 0 ? "1" : "0");
                        if (type == "kd") held.Add(key); else held.Remove(key);
                    }
                    else if (type == "d") held.Add("b:" + I(e[1]));
                    else if (type == "u") held.Remove("b:" + I(e[1]));
                }
            }
        }
        return (int)sent;
    }

    // 发送文字：逐字符 Unicode 输入，绕开对方的输入法与键盘布局
    static int TypeText(string text)
    {
        if (string.IsNullOrEmpty(text)) return 0;
        if (text.Length > 4000) throw new Exception("文字过长");
        var list = new List<INPUT>();
        foreach (var ch in text.Replace("\r\n", "\n"))
        {
            if (ch == '\n')
            {
                // 回车用真实按键，兼容不接受 Unicode 回车的程序
                list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wScan = 0x1c, dwFlags = KEYEVENTF_SCANCODE } } });
                list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wScan = 0x1c, dwFlags = KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP } } });
                continue;
            }
            list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wScan = ch, dwFlags = KEYEVENTF_UNICODE } } });
            list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wScan = ch, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } } });
        }
        var array = list.ToArray();
        return (int)SendInput((uint)array.Length, array, Marshal.SizeOf(typeof(INPUT)));
    }

    // ---------- 前台窗口是否以管理员身份运行（普通进程无法操作，需提示用户） ----------
    static object ForegroundElevated()
    {
        uint pid;
        GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        if (pid == 0) return false;
        int target = IntegrityOf(pid), self = IntegrityOf((uint)Process.GetCurrentProcess().Id);
        return target > 0 && self > 0 && target > self;
    }

    static int IntegrityOf(uint pid)
    {
        IntPtr process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (process == IntPtr.Zero) return -1;
        IntPtr token = IntPtr.Zero, info = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(process, 0x0008, out token)) return -1; // TOKEN_QUERY
            int length;
            GetTokenInformation(token, 25, IntPtr.Zero, 0, out length); // TokenIntegrityLevel
            if (length <= 0) return -1;
            info = Marshal.AllocHGlobal(length);
            if (!GetTokenInformation(token, 25, info, length, out length)) return -1;
            IntPtr sid = Marshal.ReadIntPtr(info);
            int count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
            return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
        }
        finally
        {
            if (info != IntPtr.Zero) Marshal.FreeHGlobal(info);
            if (token != IntPtr.Zero) CloseHandle(token);
            CloseHandle(process);
        }
    }
}
