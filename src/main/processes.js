const { spawn } = require("node:child_process");

// 只在命令结束时拼接尾部，避免高频输出反复复制大字符串。
function createTail(limit = 1024 * 1024) {
  const chunks = [];
  let offset = 0;
  let length = 0;
  return {
    append(text) {
      chunks.push(text);
      length += text.length;
      while (length - chunks[offset].length >= limit) {
        length -= chunks[offset].length;
        chunks[offset++] = null;
      }
      if (offset >= 256) {
        chunks.splice(0, offset);
        offset = 0;
      }
    },
    text: () => chunks.join("").slice(-limit),
  };
}

function assertBuildNotCanceled(session) {
  if (session && session.canceled) {
    throw new Error("构建已取消。");
  }
}

async function terminateBuildChild(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode) return;
  if (process.platform === "win32") {
    await new Promise((resolve, reject) => {
      const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 10000 });
      killer.once("error", reject);
      killer.once("close", (code) => {
        if (code === 0 || child.exitCode !== null || child.signalCode) resolve();
        else reject(new Error(`无法终止构建进程树，taskkill 退出码: ${code}`));
      });
    });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    child.kill("SIGKILL");
  }
}

function redactLog(text) {
  return text.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1***@")
    .replace(/((?:_authToken|password|access_token|token|api_key)\s*[=:]\s*)[^&\s]+/gi, "$1***")
    .replace(/(authorization:\s*(?:bearer|basic)\s+)[^\s]+/gi, "$1***");
}

function captureStream(stream, onLog) {
  const tail = createTail();
  let pending = "";
  function emit(text) {
    const safe = redactLog(text);
    tail.append(safe);
    onLog(safe);
  }
  stream.setEncoding("utf8");
  stream.on("data", (text) => {
    // 分块到达的同一行先合并，避免凭据和进度关键字在块边界处被切断。
    pending += text;
    const end = Math.max(pending.lastIndexOf("\n"), pending.lastIndexOf("\r")) + 1;
    if (end) {
      emit(pending.slice(0, end));
      pending = pending.slice(end);
    }
    if (pending.length >= 64 * 1024) {
      emit(pending);
      pending = "";
    }
  });
  stream.once("end", () => { if (pending) emit(pending); });
  return tail;
}

function runCommandCapture(command, args, options = {}) {
  const { buildSession: session = null, onLog = () => {}, ...spawnOptions } = options;
  assertBuildNotCanceled(session);
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      ...spawnOptions,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (session) session.child = child;
    const stdout = captureStream(child.stdout, onLog);
    const stderr = captureStream(child.stderr, onLog);
    let launchError = null;
    child.once("error", (error) => { launchError = error; });
    child.once("close", (code, signal) => {
      if (session && session.child === child) session.child = null;
      resolve({ code: code === null ? -1 : code, signal, stdout: stdout.text(),
        stderr: launchError ? `${stderr.text()}\n${launchError.message}`.trim() : stderr.text(),
        launchError });
    });
  });
}

async function hasExecutable(command, args = ["--version"], session) {
  const result = await runCommandCapture(command, args, { timeout: 5000, buildSession: session });
  assertBuildNotCanceled(session);
  return result.code === 0;
}

module.exports = { assertBuildNotCanceled, terminateBuildChild, runCommandCapture, hasExecutable };
