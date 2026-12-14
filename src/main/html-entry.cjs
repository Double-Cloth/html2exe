const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const { windowOptions: WINDOW_OPTIONS, runtimeIconRelative: WINDOW_ICON_RELATIVE, htmlEntry } = require("./html-window.json");

function resolveWindowIcon() {
  const relativeIcon = WINDOW_ICON_RELATIVE[process.platform] || "";
  if (!relativeIcon) {
    return undefined;
  }

  const candidatePaths = [
    path.join(process.resourcesPath || "", relativeIcon),
    path.join(__dirname, relativeIcon),
  ];

  const absPath = candidatePaths.find((candidate) => candidate && fs.existsSync(candidate));
  return absPath || undefined;
}

function createWindow() {
  const { showMenuBar, ...browserWindowOptions } = WINDOW_OPTIONS;
  const win = new BrowserWindow({
    ...browserWindowOptions,
    icon: resolveWindowIcon(),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenuBarVisibility(Boolean(showMenuBar));
  win.loadFile(path.join(__dirname, "app-source", htmlEntry));
}

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
