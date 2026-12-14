module.exports = async function afterPackPatchWindowsExeResources(context) {
  if (!context || context.electronPlatformName !== "win32") {
    return;
  }

  const fs = require("node:fs");
  const path = require("node:path");
  const { spawnSync } = require("node:child_process");

  const iconPath = String(process.env.HTML2EXE_WIN_ICON_PATH || "").trim();
  if (iconPath && (!fs.existsSync(iconPath) || path.extname(iconPath).toLowerCase() !== ".ico")) {
    throw new Error(`[afterPack] Windows 图标不可用（需要存在的 .ico 文件）: ${iconPath}`);
  }

  const rceditPath = String(process.env.HTML2EXE_RCEDIT_PATH || "").trim();
  if (!rceditPath || !fs.existsSync(rceditPath)) {
    throw new Error(`[afterPack] 未检测到可用的 rcedit: ${rceditPath || "(空)"}`);
  }

  const appOutDir = context.appOutDir || "";
  if (!appOutDir || !fs.existsSync(appOutDir)) {
    throw new Error(`[afterPack] appOutDir 不存在: ${appOutDir || "(空)"}`);
  }

  const appInfo = context.packager && context.packager.appInfo ? context.packager.appInfo : null;
  const preferredExeNames = [];
  if (appInfo && typeof appInfo.productFilename === "string" && appInfo.productFilename.trim()) {
    preferredExeNames.push(`${appInfo.productFilename}.exe`);
  }
  if (appInfo && typeof appInfo.productName === "string" && appInfo.productName.trim()) {
    preferredExeNames.push(`${appInfo.productName}.exe`);
  }
  if (appInfo && typeof appInfo.name === "string" && appInfo.name.trim()) {
    preferredExeNames.push(`${appInfo.name}.exe`);
  }

  const uniqueNames = [...new Set(preferredExeNames.map((item) => item.trim()).filter(Boolean))];
  let exePath = "";
  for (const exeName of uniqueNames) {
    const candidate = path.join(appOutDir, exeName);
    if (path.basename(exeName) === exeName && fs.existsSync(candidate)) {
      exePath = candidate;
      break;
    }
  }

  if (!exePath) {
    const exeCandidates = fs
      .readdirSync(appOutDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".exe"))
      .map((entry) => path.join(appOutDir, entry.name))
      .filter((candidate) => !path.basename(candidate).toLowerCase().startsWith("uninstall"));

    exeCandidates.sort((a, b) => {
      const statA = fs.statSync(a);
      const statB = fs.statSync(b);
      return statB.size - statA.size;
    });

    exePath = exeCandidates[0] || "";
  }

  if (!exePath) {
    throw new Error(`[afterPack] 未在输出目录中找到主程序 exe: ${appOutDir}`);
  }

  const productName = String((appInfo && appInfo.productName) || "Application").trim() || "Application";
  const companyName = String((appInfo && appInfo.companyName) || productName).trim() || productName;
  const copyright = String((appInfo && appInfo.copyright) || companyName).trim() || companyName;
  const displayVersion = String((appInfo && (appInfo.shortVersion || appInfo.buildVersion || appInfo.version)) || "1.0.0").trim() || "1.0.0";
  const productDisplayVersion = String((appInfo && (appInfo.shortVersion || appInfo.version || appInfo.buildVersion)) || displayVersion).trim() || displayVersion;
  const windowsVersion = appInfo && typeof appInfo.getVersionInWeirdWindowsForm === "function"
    ? appInfo.getVersionInWeirdWindowsForm()
    : displayVersion;
  const productWindowsVersion = String((appInfo && appInfo.shortVersionWindows) || windowsVersion).trim() || windowsVersion;
  const args = [
    exePath,
    "--set-file-version",
    windowsVersion,
    "--set-product-version",
    productWindowsVersion,
  ];
  const versionStrings = {
    CompanyName: companyName,
    FileDescription: productName,
    ProductName: productName,
    LegalCopyright: copyright,
    FileVersion: displayVersion,
    ProductVersion: productDisplayVersion,
  };
  for (const [key, value] of Object.entries(versionStrings)) {
    args.push("--set-version-string", key, value);
  }
  if (iconPath) {
    args.push("--set-icon", iconPath);
  }

  const result = spawnSync(rceditPath, args, { stdio: "pipe", windowsHide: true, timeout: 30000 });
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString() : "";
    const stdout = result.stdout ? result.stdout.toString() : "";
    const detail = (result.error?.message || stderr || stdout || `退出码 ${result.status}`).trim();
    throw new Error(`[afterPack] rcedit 写入 Windows 可执行文件资源失败: ${detail}`);
  }

  console.log(`[afterPack] 已写入 Windows 可执行文件元数据${iconPath ? "和图标" : ""}: ${exePath}`);
};
