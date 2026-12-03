"use strict";

// 与 Windows 原生助手（uremote-native.cs）通信的同步通道。
// 助手由系统自带的 PowerShell 在运行时编译明文 C# 源码启动，插件包内不含任何二进制。
// 同一插件实例的各个进程（主界面、后台运行进程、WinTab 标签栏）共用一个助手：
// 先尝试连接已有助手，连不上再启动；所有使用方进程退出后助手自动退出。

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");

const SOURCE_FILE = path.join(__dirname, "uremote-native.cs");
const PIPE_ENV = "UREMOTE_NATIVE_PIPE";
const START_TIMEOUT_MS = 15000;
const START_FAILURE_COOLDOWN_MS = 30000;
// 启动超时（通常是安全软件拦截或系统过慢）后等待更久再重试，避免定时任务反复让界面卡顿
const START_TIMEOUT_COOLDOWN_MS = 5 * 60 * 1000;
const PIPE_ERROR_CODES = new Set(["EPIPE", "EOF", "ECONNRESET", "EBADF", "ENOENT", "EINVAL"]);

// PowerShell 加载器：校验源码摘要后编译，再进入命名管道服务。不读取其他文件、不访问网络。
const LOADER = [
  "$ErrorActionPreference='Stop'",
  "$bytes=[IO.File]::ReadAllBytes($env:UREMOTE_NATIVE_SOURCE)",
  "$sha=[Security.Cryptography.SHA256]::Create()",
  "$hash=-join($sha.ComputeHash($bytes)|ForEach-Object{$_.ToString('x2')})",
  "if($hash -ne $env:UREMOTE_NATIVE_SHA256){throw 'uRemote native source checksum mismatch'}",
  "Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString($bytes)) -Language CSharp -ReferencedAssemblies System.Web.Extensions,System.Windows.Forms,System.Drawing",
  "[UrNative]::Run($env:UREMOTE_NATIVE_PIPE,[int]$env:UREMOTE_NATIVE_OWNER)",
].join(";");

function resolvePipeName() {
  if (process.env[PIPE_ENV]) return process.env[PIPE_ENV];
  // uTools 主界面与 WinTab 标签栏是同一 uTools 主进程下的渲染进程，父进程号相同
  // 带上源码指纹：插件更新后源码变了就启动新助手（旧助手要等 uTools 完全退出才结束，不带指纹会一直连到旧助手，新功能静默失效）
  let sourceDigest = "";
  try { sourceDigest = createHash("sha256").update(fs.readFileSync(SOURCE_FILE)).digest("hex").slice(0, 12); } catch {}
  const key = createHash("sha256").update(`${__dirname}|${process.ppid}|${sourceDigest}`).digest("hex").slice(0, 16);
  return `uremote-native-${key}`;
}

function powershellPath() {
  const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  return path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

// 插件可能被打包为 asar，PowerShell 无法读取包内文件；把明文源码复制到临时目录，由加载器校验摘要后编译
function prepareSource() {
  const source = fs.readFileSync(SOURCE_FILE);
  const digest = createHash("sha256").update(source).digest("hex");
  const target = path.join(os.tmpdir(), `uremote-native-${digest.slice(0, 16)}.cs`);
  let current = null;
  try { current = fs.readFileSync(target); } catch {}
  if (!current || !current.equals(source)) {
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, source);
    try {
      fs.renameSync(temp, target);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      // 其他进程正在使用同一文件时，只要内容一致即可继续
      if (!fs.existsSync(target) || !fs.readFileSync(target).equals(source)) throw error;
    }
  }
  removeStaleSources(target);
  return { file: target, digest };
}

// 插件升级后旧版本的源码副本不再使用：只清理一天前的，避免影响正在启动的其他版本实例
function removeStaleSources(current) {
  try {
    const directory = path.dirname(current);
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(directory)) {
      if (!/^uremote-native-[0-9a-f]{16}\.cs$/.test(name)) continue;
      const file = path.join(directory, name);
      if (file === current) continue;
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
      } catch { /* 文件可能已被其他实例删除 */ }
    }
  } catch { /* 清理失败不影响启动 */ }
}

// 返回文件描述符；助手不存在时返回 "missing"，管道存在但实例正忙时返回 "busy"
function tryOpen(pipeName) {
  try {
    return fs.openSync(`\\\\.\\pipe\\${pipeName}`, "r+");
  } catch (error) {
    if (error && error.code === "ENOENT") return "missing";
    if (error && error.code === "EBUSY") return "busy";
    throw error;
  }
}

function pause(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // 渲染进程主线程不允许 Atomics.wait，只能短暂忙等
    const until = Date.now() + ms;
    while (Date.now() < until) { /* wait */ }
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

function startHelper(pipeName) {
  const { file, digest } = prepareSource();
  // 仅用于启动失败时给出原因；固定文件名、每次覆盖，不会累积
  const logFile = path.join(os.tmpdir(), "uremote-native-startup.log");
  const logFd = fs.openSync(logFile, "w");
  let child;
  try {
    child = spawn(powershellPath(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", LOADER], {
      stdio: ["ignore", "ignore", logFd],
      windowsHide: true,
      env: {
        ...process.env,
        UREMOTE_NATIVE_SOURCE: file,
        UREMOTE_NATIVE_SHA256: digest,
        UREMOTE_NATIVE_PIPE: pipeName,
        UREMOTE_NATIVE_OWNER: String(process.pid),
      },
    });
  } finally {
    fs.closeSync(logFd);
  }
  child.on("error", () => {});
  child.unref();
  return { pid: child.pid, logFile };
}

function readLog(logFile) {
  try {
    return fs.readFileSync(logFile, "utf8").replace(/\s+/g, " ").trim().slice(0, 300);
  } catch {
    return "";
  }
}

let lastStartFailure = null;

function connect(pipeName) {
  // 管道正忙说明助手已在运行，只需稍等空闲实例，不能再启动新的助手
  const busyDeadline = Date.now() + 2000;
  let state = tryOpen(pipeName);
  while (state === "busy" && Date.now() < busyDeadline) {
    pause(5);
    state = tryOpen(pipeName);
  }
  if (typeof state === "number") {
    lastStartFailure = null;
    return state;
  }
  if (state === "busy") throw new Error("uRemote Windows 助手繁忙，请稍后重试");
  // 启动失败后冷却一段时间：期间直接返回上次的原因，不反复拉起 PowerShell
  if (lastStartFailure && Date.now() - lastStartFailure.at < lastStartFailure.cooldown) {
    throw new Error(lastStartFailure.message);
  }
  const helper = startHelper(pipeName);
  if (!helper.pid) failStart("uRemote Windows 助手启动失败：无法运行系统 PowerShell");
  const deadline = Date.now() + START_TIMEOUT_MS;
  let helperExited = false;
  while (Date.now() < deadline) {
    const fd = tryOpen(pipeName);
    if (typeof fd === "number") {
      lastStartFailure = null;
      return fd;
    }
    // 本次启动的助手已退出：若有错误输出即为启动失败；没有输出说明另一个进程的助手已抢先运行，继续等它的管道
    if (!helperExited && helper.pid && !processAlive(helper.pid)) {
      helperExited = true;
      const detail = readLog(helper.logFile);
      if (detail) failStart(`uRemote Windows 助手启动失败：${detail}`);
    }
    pause(20);
  }
  if (helperExited) failStart("uRemote Windows 助手启动失败（PowerShell 可能被系统策略禁用）");
  failStart("uRemote Windows 助手启动超时（PowerShell 可能被系统策略或安全软件拦截）", START_TIMEOUT_COOLDOWN_MS);
}

function failStart(message, cooldown = START_FAILURE_COOLDOWN_MS) {
  lastStartFailure = { message, at: Date.now(), cooldown };
  throw new Error(message);
}

/**
 * 异步准备助手：未运行时在后台启动，并以定时器等待其管道就绪，不阻塞界面。
 * 之后 createNativeHost 的同步调用会直接连上已就绪的助手。
 */
async function prepareNativeHost(options = {}) {
  const pipeName = options.pipeName || resolvePipeName();
  process.env[PIPE_ENV] = pipeName;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let state = tryOpen(pipeName);
  if (typeof state === "number") {
    fs.closeSync(state);
    lastStartFailure = null;
    return;
  }
  if (state === "busy") return;
  if (lastStartFailure && Date.now() - lastStartFailure.at < lastStartFailure.cooldown) throw new Error(lastStartFailure.message);
  const helper = startHelper(pipeName);
  if (!helper.pid) failStart("uRemote Windows 助手启动失败：无法运行系统 PowerShell");
  const deadline = Date.now() + START_TIMEOUT_MS;
  let helperExited = false;
  while (Date.now() < deadline) {
    await sleep(30);
    state = tryOpen(pipeName);
    if (typeof state === "number") {
      fs.closeSync(state);
      lastStartFailure = null;
      return;
    }
    if (state === "busy") return;
    if (!helperExited && !processAlive(helper.pid)) {
      helperExited = true;
      const detail = readLog(helper.logFile);
      if (detail) failStart(`uRemote Windows 助手启动失败：${detail}`);
    }
  }
  if (helperExited) failStart("uRemote Windows 助手启动失败（PowerShell 可能被系统策略禁用）");
  failStart("uRemote Windows 助手启动超时（PowerShell 可能被系统策略或安全软件拦截）", START_TIMEOUT_COOLDOWN_MS);
}

function isPipeError(error) {
  return Boolean(error && PIPE_ERROR_CODES.has(error.code));
}

function createNativeHost(options = {}) {
  const pipeName = options.pipeName || resolvePipeName();
  // 后续 fork 的子进程继承环境变量，连接同一个助手
  process.env[PIPE_ENV] = pipeName;
  const buffer = Buffer.alloc(256 * 1024);
  // 按字节流解码：多字节 UTF-8 字符可能被拆在两次读取之间
  let decoder = new StringDecoder("utf8");
  const restoreHooks = [];
  let fd = null;
  let pending = "";
  let disposed = false;

  function writeAll(text) {
    const data = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < data.length) offset += fs.writeSync(fd, data, offset, data.length - offset);
  }

  function readLine() {
    for (;;) {
      const index = pending.indexOf("\n");
      if (index >= 0) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        return line;
      }
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) {
        const error = new Error("uRemote Windows 助手连接已断开");
        error.code = "EOF";
        throw error;
      }
      pending += decoder.write(buffer.subarray(0, count));
    }
  }

  function exchange(op, args) {
    writeAll(`${JSON.stringify({ op, a: args })}\n`);
    const reply = JSON.parse(readLine());
    if (Object.prototype.hasOwnProperty.call(reply, "e")) throw new Error(reply.e);
    return reply.r;
  }

  function close() {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    fd = null;
    pending = "";
    decoder = new StringDecoder("utf8");
  }

  function ensureConnected() {
    if (fd !== null) return;
    fd = connect(pipeName);
    try {
      exchange("own", [process.pid]);
      // 助手重启后恢复本连接持有的状态（单实例锁、事件订阅）；单项恢复失败不影响后续调用
      for (const hook of restoreHooks) {
        try { hook(); } catch { /* 钩子自行回退对应状态 */ }
      }
    } catch (error) {
      close();
      throw error;
    }
  }

  function call(op, ...args) {
    if (disposed) throw new Error("uRemote Windows 助手已关闭");
    for (let attempt = 0; ; attempt += 1) {
      try {
        ensureConnected();
        return exchange(op, args);
      } catch (error) {
        if (!isPipeError(error) || attempt >= 1) throw error;
        close();
      }
    }
  }

  return {
    pipeName,
    call,
    // 仅在已连接时发送，供恢复钩子内部使用，避免递归重连
    send: (op, ...args) => exchange(op, args),
    onReconnect(hook) { restoreHooks.push(hook); },
    dispose() {
      disposed = true;
      close();
    },
  };
}

module.exports = { createNativeHost, prepareNativeHost, resolvePipeName };
