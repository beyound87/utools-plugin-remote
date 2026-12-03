"use strict";

// macOS / Linux 原生助手的同步通信通道。
// 助手是插件包内的明文脚本（macOS：osascript 运行的 JXA；Linux：python3 脚本），由系统自带解释器执行，
// 插件包内不含任何二进制。双方通过仅当前用户可访问的临时目录中的两条 FIFO 管道收发 JSON 行：
//   req  插件 -> 助手（请求）
//   resp 助手 -> 插件（回复）
// 插件进程退出时请求管道关闭，助手读到 EOF 后自行退出。

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");

const START_TIMEOUT_MS = 15000;
const START_FAILURE_COOLDOWN_MS = 30000;
const WRITE_TIMEOUT_MS = 10000;
// 单次请求的最长等待：助手卡住（例如系统权限弹窗未处理）时不让 uTools 长时间无响应
const REPLY_TIMEOUT_MS = 10000;
// 窗口控制类请求在首次使用时可能等待系统权限弹窗，给用户留出操作时间
const SLOW_REPLY_TIMEOUT_MS = 60000;
const PIPE_ERROR_CODES = new Set(["EPIPE", "EOF", "ECONNRESET", "EBADF"]);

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

// 渲染进程同步等待期间 libuv 无法回收已退出的子进程（僵尸进程仍能通过 kill(pid, 0) 检测）
// 只看进程是否真的退出（助手可能向 stderr 输出无害的警告，不能据此判定失败）
let lastPsCheck = 0;
function processExited(pid) {
  if (!pid || !processAlive(pid)) return true;
  try {
    // Linux：/proc/<pid>/stat 形如 "123 (python3) S ..."，取右括号后的状态字符
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 1).trim().charAt(0);
    return state === "Z" || state === "X";
  } catch { /* 非 Linux 或无 /proc */ }
  // macOS 没有 /proc：每 500 ms 用 ps 查询一次是否已成为僵尸进程
  const now = Date.now();
  if (now - lastPsCheck < 500) return false;
  lastPsCheck = now;
  try {
    const state = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return !state || state.charAt(0) === "Z";
  } catch {
    // ps 找不到该进程时以非零状态退出
    return true;
  }
}

function mkfifoCommand() {
  for (const candidate of ["/usr/bin/mkfifo", "/bin/mkfifo"]) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* try next */ }
  }
  return "mkfifo";
}

function readLog(file) {
  try {
    return fs.readFileSync(file, "utf8").replace(/\s+/g, " ").trim().slice(-300);
  } catch {
    return "";
  }
}

/**
 * @param {object} options
 * @param {string} options.name        助手名称（用于临时目录与错误信息）
 * @param {string} options.command     系统解释器绝对路径（如 /usr/bin/osascript、python3）
 * @param {string[]} options.args      脚本之前的解释器参数
 * @param {string} options.script      插件包内的明文助手脚本
 * @param {string} options.label       面向用户的助手描述
 * @param {string[]} options.slowOps   可能等待系统权限弹窗等用户操作的请求，使用更长的超时
 */
function createPosixHost(options) {
  const { name, command, args = [], script, label = "uRemote 系统助手", slowOps = [] } = options;
  const slow = new Set(slowOps);
  const buffer = Buffer.alloc(256 * 1024);
  let session = null;
  let lastFailure = null;
  let disposed = false;

  // 启动失败：冷却时间由 startSteps 的 catch 统一记录（后台预备失败且现有连接可用时不记）
  function failStart(message) {
    throw new Error(message);
  }

  // 启动步骤写成生成器：需要等待时 yield 等待毫秒数，由同步执行器（忙等）或异步执行器（定时器）驱动
  function start() {
    const steps = startSteps();
    for (let step = steps.next(); ; step = steps.next()) {
      if (step.done) return step.value;
      pause(step.value);
    }
  }

  async function startAsync() {
    const steps = startSteps();
    for (let step = steps.next(); ; step = steps.next()) {
      if (step.done) return step.value;
      await new Promise((resolve) => setTimeout(resolve, step.value));
    }
  }

  function* startSteps() {
    if (lastFailure && Date.now() - lastFailure.at < START_FAILURE_COOLDOWN_MS) throw new Error(lastFailure.message);
    // mkdtemp 默认权限 0700：其他用户无法访问管道
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `uzones-${name}-`));
    const request = path.join(dir, "req");
    const response = path.join(dir, "resp");
    const logFile = path.join(dir, "stderr.log");
    const current = { dir, child: null, requestFd: null, responseFd: null, pending: "", decoder: new StringDecoder("utf8") };
    let probeFd = null;
    try {
      try {
        execFileSync(mkfifoCommand(), ["-m", "600", request, response], { stdio: "ignore" });
      } catch {
        failStart(`${label}启动失败：系统缺少 mkfifo 命令`);
      }
      // 插件可能以 asar 包安装，系统解释器无法读取包内文件：把明文脚本复制到本次的私有临时目录再运行
      const scriptCopy = path.join(dir, path.basename(script));
      fs.writeFileSync(scriptCopy, fs.readFileSync(script), { mode: 0o600 });
      const logFd = fs.openSync(logFile, "w", 0o600);
      try {
        current.child = spawn(command, [...args, scriptCopy, request, response], {
          stdio: ["ignore", "ignore", logFd],
          detached: false,
        });
      } finally {
        fs.closeSync(logFd);
      }
      current.child.on("error", () => {});
      if (typeof current.child.unref === "function") current.child.unref();
      if (!current.child.pid) failStart(`${label}启动失败：无法运行 ${command}`);

      // 先以非阻塞方式打开回复管道的读端，助手打开写端时不会阻塞
      probeFd = fs.openSync(response, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const deadline = Date.now() + START_TIMEOUT_MS;
      // 等待助手打开请求管道的读端
      while (current.requestFd === null) {
        try {
          current.requestFd = fs.openSync(request, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
        } catch (error) {
          if (!error || error.code !== "ENXIO") throw error;
          yield* checkStarting(current, logFile, deadline);
          yield 10;
        }
      }
      // 等待助手报告就绪（它在加载系统框架/库之后才会回复）
      let ready = "";
      const decoder = new StringDecoder("utf8");
      while (!ready.includes("\n")) {
        let count = 0;
        try {
          count = fs.readSync(probeFd, buffer, 0, buffer.length, null);
        } catch (error) {
          if (!error || error.code !== "EAGAIN") throw error;
        }
        if (count > 0) {
          ready += decoder.write(buffer.subarray(0, count));
          continue;
        }
        yield* checkStarting(current, logFile, deadline);
        yield 10;
      }
      const line = ready.slice(0, ready.indexOf("\n"));
      const hello = JSON.parse(line);
      if (hello && hello.e) failStart(`${label}启动失败：${hello.e}`);
      current.pending = ready.slice(ready.indexOf("\n") + 1);
      // 读端保持非阻塞，后续读取带截止时间
      current.responseFd = probeFd;
      probeFd = null;
      current.info = hello && hello.r ? hello.r : {};
      // 双方都已打开管道：立即删除临时目录，进程异常退出时也不会残留
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      lastFailure = null;
      return current;
    } catch (error) {
      if (probeFd !== null) {
        try { fs.closeSync(probeFd); } catch {}
      }
      teardown(current);
      // 每次真正尝试启动失败都重新计算冷却时间（冷却期内的调用不会走到这里）；
      // 后台预备新助手失败时现有连接仍然可用，不记入冷却，避免影响之后的正常重启
      if (!session) lastFailure = { message: error.message, at: Date.now() };
      throw error;
    }
  }

  function* checkStarting(current, logFile, deadline) {
    if (current.child && processExited(current.child.pid)) {
      // 给助手一点时间写完错误信息
      yield 50;
      const detail = readLog(logFile);
      failStart(`${label}启动失败${detail ? `：${detail}` : ""}`);
    }
    if (Date.now() > deadline) failStart(`${label}启动超时`);
  }

  function teardown(current) {
    if (!current) return;
    for (const key of ["requestFd", "responseFd"]) {
      if (current[key] !== null && current[key] !== undefined) {
        try { fs.closeSync(current[key]); } catch {}
        current[key] = null;
      }
    }
    if (current.child && current.child.pid && processAlive(current.child.pid)) {
      try { current.child.kill(); } catch {}
    }
    try { fs.rmSync(current.dir, { recursive: true, force: true }); } catch {}
  }

  function writeAll(current, text) {
    try {
      writeAllUnchecked(current, text);
    } catch (error) {
      // 写入失败说明请求未送达助手，可以安全地重启后重发
      if (error) error.undelivered = true;
      throw error;
    }
  }

  function writeAllUnchecked(current, text) {
    const data = Buffer.from(text, "utf8");
    let offset = 0;
    const deadline = Date.now() + WRITE_TIMEOUT_MS;
    while (offset < data.length) {
      try {
        offset += fs.writeSync(current.requestFd, data, offset, data.length - offset);
      } catch (error) {
        if (!error || error.code !== "EAGAIN") throw error;
        if (Date.now() > deadline) {
          const timeout = new Error(`${label}无响应`);
          timeout.code = "EPIPE";
          throw timeout;
        }
        pause(2);
      }
    }
  }

  function readLine(current, timeoutMs) {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    for (;;) {
      const index = current.pending.indexOf("\n");
      if (index >= 0) {
        const line = current.pending.slice(0, index);
        current.pending = current.pending.slice(index + 1);
        return line;
      }
      let count;
      try {
        count = fs.readSync(current.responseFd, buffer, 0, buffer.length, null);
      } catch (error) {
        if (!error || error.code !== "EAGAIN") throw error;
        if (Date.now() > deadline) {
          const timeout = new Error(`${label}响应超时`);
          timeout.code = "ETIMEDOUT";
          throw timeout;
        }
        // 大多数回复在 1 ms 内到达：前 3 ms 连续检查，之后逐步放宽等待间隔以降低 CPU 占用
        const waited = Date.now() - startedAt;
        if (waited >= 3) pause(waited < 200 ? 1 : 5);
        continue;
      }
      if (count === 0) {
        const error = new Error(`${label}已退出`);
        error.code = "EOF";
        throw error;
      }
      current.pending += current.decoder.write(buffer.subarray(0, count));
      // 助手持续输出却迟迟没有完整的一行时同样按超时处理
      if (!current.pending.includes("\n") && Date.now() > deadline) {
        const timeout = new Error(`${label}响应超时`);
        timeout.code = "ETIMEDOUT";
        throw timeout;
      }
    }
  }

  function exchange(current, op, callArgs) {
    writeAll(current, `${JSON.stringify({ op, a: callArgs })}\n`);
    const reply = JSON.parse(readLine(current, slow.has(op) ? SLOW_REPLY_TIMEOUT_MS : REPLY_TIMEOUT_MS));
    // 助手按调用次数主动回收：recycleSoon 表示临近上限（后台预备新助手），recycle 表示这是最后一次回复
    if (reply.recycle) current.retiring = true;
    else if (reply.recycleSoon) prepareStandby(current);
    if (Object.prototype.hasOwnProperty.call(reply, "e")) throw new Error(reply.e);
    return reply.r;
  }

  // 在后台启动接替的助手，就绪后再切换：切换发生在两次同步调用之间，调用方无需等待重启
  let standby = null;
  function prepareStandby(current) {
    if (standby || disposed || current.standbyRequested) return;
    current.standbyRequested = true;
    standby = startAsync().then((next) => {
      if (disposed) teardown(next);
      else if (session === current) {
        teardown(current);
        session = next;
      } else if (!session) session = next;
      else teardown(next);
    }, () => { /* 预备失败：到达上限时按原流程重启 */ }).finally(() => { standby = null; });
  }

  // 助手即将退出：立即丢弃该连接并在后台启动新助手，后续调用不必在界面线程同步重启
  function retireIfNeeded(current) {
    if (!current || !current.retiring || session !== current) return;
    teardown(current);
    session = null;
    if (!standby) prepare().catch(() => { /* 失败时下次调用会同步重启并报告错误 */ });
  }

  function call(op, ...callArgs) {
    if (disposed) throw new Error(`${label}已关闭`);
    for (let attempt = 0; ; attempt += 1) {
      if (!session) session = start();
      const current = session;
      try {
        const result = exchange(current, op, callArgs);
        retireIfNeeded(current);
        return result;
      } catch (error) {
        if (current.retiring) {
          retireIfNeeded(current);
          throw error;
        }
        if (error && error.code === "ETIMEDOUT") {
          // 卡住的助手直接结束，并进入冷却期，避免定时任务反复重启导致界面持续卡顿
          teardown(session);
          session = null;
          lastFailure = { message: error.message, at: Date.now() };
          throw error;
        }
        if (!error || !PIPE_ERROR_CODES.has(error.code)) throw error;
        // 只有请求确实未送达时才重发；读取回复时断开的请求可能已执行（如关闭窗口），不能重复执行
        if (attempt >= 1 || !error.undelivered) {
          teardown(session);
          session = null;
          throw error;
        }
        // 助手意外退出：清理后重启一次
        teardown(session);
        session = null;
      }
    }
  }

  const onExit = () => teardown(session);

  function dispose() {
    disposed = true;
    teardown(session);
    session = null;
    process.removeListener("exit", onExit);
  }

  process.once("exit", onExit);

  let preparing = null;
  /** 异步启动助手（不阻塞界面）；之后的同步调用直接复用该连接 */
  function prepare() {
    if (disposed) return Promise.reject(new Error(`${label}已关闭`));
    if (session) return Promise.resolve();
    if (lastFailure && Date.now() - lastFailure.at < START_FAILURE_COOLDOWN_MS) return Promise.reject(new Error(lastFailure.message));
    if (!preparing) {
      preparing = startAsync().then((value) => {
        if (disposed) teardown(value);
        else if (!session) session = value;
        else teardown(value);
      }).finally(() => { preparing = null; });
    }
    return preparing;
  }

  return {
    call,
    prepare,
    info() {
      if (disposed) throw new Error(`${label}已关闭`);
      if (!session) session = start();
      return session.info;
    },
    dispose,
  };
}

module.exports = { createPosixHost };
