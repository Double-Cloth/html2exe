const { app, BrowserWindow, dialog, ipcMain, nativeImage, shell } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { normalizeSettingsRecord, validateBuildForm } = require("./src/config");
const { configureLocalAppPaths, cleanupLegacyTempArtifacts, clearLocalCaches } = require("./src/main/cache");
const { createSettingsStore, parseSettingsExport, exportSettings, readConfigFile } = require("./src/main/settings");
const { createRuntimeVersionService, getNewAppRelease } = require("./src/main/versions");
const { inspectProjectDefaults, getDefaultFormSettings } = require("./src/main/project");
const { defaults } = require("./src/main/icons");
const { terminateBuildChild } = require("./src/main/processes");
const { updateOverall, updateStep, STEP_KEYS } = require("./src/main/progress");
const build = require("./src/main/build");

const RUNTIME_VERSION_REQUEST_TIMEOUT_MS = 8000;
const APP_LATEST_RELEASE_URL = "https://api.github.com/repos/Double-Cloth/html2exe/releases/latest";
const cache = configureLocalAppPaths(app, __dirname);
const settingsStore = createSettingsStore(app.getPath("userData"));
const getRuntimeVersionOptions = createRuntimeVersionService(
  path.join(cache.paths.appCache, "runtime-versions.json"), fetchJsonWithTimeout
);
const trustedPages = new Set(["index.html", "output.html"].map((name) => pathToFileURL(path.join(__dirname, "src", name)).href));

let mainWindow;
let activeBuild = null;
let cacheMaintenance = null;
let appUpdateCheckStarted = false;

async function fetchJsonWithTimeout(url, timeoutMs = RUNTIME_VERSION_REQUEST_TIMEOUT_MS) {
  if (typeof fetch !== "function") {
    throw new Error("当前运行时不支持网络版本检查。");
  }

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeout = setTimeout(() => controller && controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": `html2exe/${app.getVersion()}`,
      },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) {
      throw new Error(`版本服务返回 HTTP ${response.status}。`);
    }
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function checkForAppUpdates() {
  if (appUpdateCheckStarted || !mainWindow || mainWindow.isDestroyed()) return;
  appUpdateCheckStarted = true;
  const window = mainWindow;

  try {
    const currentVersion = app.getVersion();
    const release = await fetchJsonWithTimeout(APP_LATEST_RELEASE_URL);
    const update = getNewAppRelease(release, currentVersion);
    if (!update || window !== mainWindow || window.isDestroyed()) return;

    const { response } = await dialog.showMessageBox(window, {
      type: "info",
      title: "发现新版本",
      message: `html2exe ${update.version} 已发布`,
      detail: `当前版本：${currentVersion}\n最新版本：${update.version}\n\n可前往 GitHub 发布页查看更新说明并下载新版本。`,
      buttons: ["前往发布页", "稍后再说"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0 && window === mainWindow && !window.isDestroyed()) {
      await shell.openExternal(update.url);
    }
  } catch (error) {
    // 自动检查失败时保持安静，不影响启动、配置与构建；下次启动重新检查。
    console.warn("自动检查更新失败：", error.message);
  }
}

function createWindow() {
  const defaultIcon = defaults.linuxIcon;
  const window = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 1080,
    minHeight: 680,
    autoHideMenuBar: true,
    icon: defaultIcon || undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow = window;
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedPageUrl(url)) event.preventDefault();
  });
  mainWindow.webContents.on("will-attach-webview", (event) => event.preventDefault());
  mainWindow.on("closed", () => { if (mainWindow === window) mainWindow = null; });
  mainWindow.once("ready-to-show", () => { void checkForAppUpdates(); });
  mainWindow.loadFile(path.join(__dirname, "src", "index.html"));
}

function isTrustedPageUrl(url) {
  return trustedPages.has(url);
}

function validateIpcSender(event) {
  if (!mainWindow || !event.senderFrame || event.sender !== mainWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame || !isTrustedPageUrl(event.senderFrame.url)) {
    throw new Error("拒绝来自非应用页面的请求。");
  }
}

function registerIpcHandler(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    validateIpcSender(event);
    return handler(event, ...args);
  });
}

async function runBuild(form, onLog = () => {}, onStatus = () => {}) {
  if (activeBuild || cacheMaintenance) {
    throw new Error("已有构建或缓存清理任务在运行，请等待其完成。");
  }
  if (!form || typeof form.projectDir !== "string" || !form.projectDir.trim()) {
    throw new Error("请先选择要打包的 Electron 项目目录。");
  }
  form = normalizeSettingsRecord(form);
  const invalid = validateBuildForm(form);
  if (invalid) throw new Error(invalid);
  const session = { child: null, canceled: false, startMs: Date.now(), cleanups: [] };
  session.finished = new Promise((resolve) => { session.finish = resolve; });
  activeBuild = session;
  try {
    return await build.executeBuild(form, onLog, onStatus, session, { cache, nativeImage });
  } catch (error) {
    if (session.canceled) {
      updateOverall(onStatus, "canceled", "构建已取消");
      updateStep(onStatus, STEP_KEYS.COMPLETE, "failed", "构建已取消");
      return { success: false, canceled: true, code: -1, durationMs: Date.now() - session.startMs };
    }
    updateOverall(onStatus, "failed", "构建失败");
    updateStep(onStatus, STEP_KEYS.COMPLETE, "failed", error.message);
    throw error;
  } finally {
    session.settling = true;
    for (const cleanup of session.cleanups.reverse()) {
      try { await cleanup(); }
      catch (error) { onLog(`清理构建资源失败: ${error.message}\n`); }
    }
    if (activeBuild === session) activeBuild = null;
    session.finish();
  }
}

app.whenReady().then(() => {
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  cacheMaintenance = cleanupLegacyTempArtifacts(cache).catch((error) => console.warn("回收历史临时文件失败", error.message)).finally(() => { cacheMaintenance = null; });
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", (event) => {
  if (!activeBuild) return;
  event.preventDefault();
  const session = activeBuild;
  cancelSession(session).catch((error) => console.warn("终止构建失败", error.message));
  session.finished.then(() => app.quit());
});

function sendToWindow(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

async function pickPath(options) {
  const result = await dialog.showOpenDialog(mainWindow, options);
  return result.canceled ? "" : result.filePaths[0] || "";
}

registerIpcHandler("dialog:pickProject", () => pickPath({
  properties: ["openDirectory"], title: "选择 Electron 项目或纯 HTML 目录",
}));

registerIpcHandler("dialog:pickOutput", () => pickPath({
  properties: ["openDirectory", "createDirectory"], title: "选择打包输出目录",
}));

registerIpcHandler("dialog:pickIcon", (_, extensions) => {
  const allowed = ["ico", "icns", "png", "svg"];
  const selected = Array.isArray(extensions) ? allowed.filter((ext) => extensions.includes(ext)) : [];
  return pickPath({
    properties: ["openFile"],
    filters: [{ name: "图标", extensions: selected.length ? selected : allowed }, { name: "所有文件", extensions: ["*"] }],
  });
});

registerIpcHandler("settings:load", async () => {
  return { ...getDefaultFormSettings(), ...await settingsStore.load() };
});

registerIpcHandler("app:getVersion", async () => {
  return app.getVersion();
});

registerIpcHandler("runtime:getVersionOptions", async () => {
  return getRuntimeVersionOptions();
});

registerIpcHandler("settings:save", async (_, settings) => {
  await settingsStore.save(settings);
  return { success: true };
});

registerIpcHandler("settings:export", async (_, settings) => {
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: "导出 html2exe 配置",
      defaultPath: "html2exe-config.json",
      filters: [
        { name: "JSON 配置文件", extensions: ["json"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });

    if (result.canceled || !result.filePath) {
      return { success: false, canceled: true };
    }

    const filePath = path.extname(result.filePath) ? result.filePath : `${result.filePath}.json`;
    await exportSettings(filePath, settings || {});
    return { success: true, filePath };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

registerIpcHandler("settings:import", async () => {
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "导入 html2exe 配置",
      properties: ["openFile"],
      filters: [
        { name: "JSON 配置文件", extensions: ["json"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }

    const filePath = result.filePaths[0];
    const content = await readConfigFile(filePath);
    return {
      success: true,
      filePath,
      settings: parseSettingsExport(content),
      defaults: getDefaultFormSettings(),
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

registerIpcHandler("settings:reset", async () => {
  try {
    await settingsStore.reset();
    return { success: true, settings: getDefaultFormSettings() };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

registerIpcHandler("project:inspect", async (_, projectDir) => {
  try {
    const result = await inspectProjectDefaults(projectDir);
    return { success: true, ...result };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

function cancelSession(session) {
  session.canceled = true;
  session.termination ??= terminateBuildChild(session.child).finally(() => { session.termination = null; });
  return session.termination;
}

registerIpcHandler("builder:cancel", async () => {
  if (!activeBuild || activeBuild.settling) return { success: false, error: "当前没有正在运行的打包任务。" };
  try {
    await cancelSession(activeBuild);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

registerIpcHandler("cache:clear", async () => {
  if (activeBuild || cacheMaintenance) {
    return { success: false, error: "构建或缓存清理进行中，请稍后再试。" };
  }

  try {
    cacheMaintenance = clearLocalCaches(cache);
    const result = await cacheMaintenance;
    return { success: true, ...result };
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    cacheMaintenance = null;
  }
});

registerIpcHandler("builder:run", async (_, form) => {
  if (!mainWindow) {
    throw new Error("窗口未初始化。");
  }

  try {
    const result = await runBuild(
      form,
      (line) => {
        sendToWindow("builder:log", line);
      },
      (payload) => {
        sendToWindow("builder:status", payload);
      }
    );
    return { success: true, result };
  } catch (error) {
    return { success: false, error: error.message };
  }
});
