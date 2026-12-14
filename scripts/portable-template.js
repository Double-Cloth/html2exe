const fs = require("node:fs");
const path = require("node:path");

function createPersistentPortableNsiScript(script) {
  const source = String(script || "");
  const flexibleNewline = "\\r?\\n\\s*";
  const tempDirBlockPattern = new RegExp(
    [
      ' StrCpy \\$INSTDIR "\\$PLUGINSDIR\\\\app"',
      "!ifdef UNPACK_DIR_NAME",
      'StrCpy \\$INSTDIR "\\$TEMP\\\\\\$\\{UNPACK_DIR_NAME\\}"',
      "!endif",
    ].join(flexibleNewline)
  );
  const persistentDirBlock = [
    ' StrCpy $INSTDIR "$PLUGINSDIR\\app"',
    " !ifdef UNPACK_DIR_NAME",
    ' StrCpy $INSTDIR "$EXEDIR\\${UNPACK_DIR_NAME}"',
    " !endif",
  ].join("\n");

  if (!tempDirBlockPattern.test(source)) {
    throw new Error("当前 electron-builder portable.nsi 模板结构不匹配，无法启用当前目录持久化绿色版。");
  }

  const withVisibleProgress = source.replace(/^CRCCheck off$/m, "CRCCheck on")
    .replace(
      /(AutoCloseWindow\s+True[^\S\r\n]*(?:\r?\n))/,
      (_, autoClose) => `${autoClose}${fs.readFileSync(path.join(__dirname, "portable-ui.nsh"), "utf8")}\n`
    )
    .replace(
      /([ \t]*)!ifndef SPLASH_IMAGE[^\S\r\n]*(?:\r?\n)[ \t]*SetSilent silent[^\S\r\n]*(?:\r?\n)[ \t]*!endif/,
      "$1; 自解压时显示进度窗口。"
    );
  // 仅刷新本工具解压过的同名应用。拒绝重解析点、用户已有目录及旧版无标记目录。
  const guard = fs.readFileSync(path.join(__dirname, "portable-guard.nsh"), "utf8");
  const withPersistentDir = withVisibleProgress.replace(tempDirBlockPattern, () => persistentDirBlock + "\n" + guard);
  const launchAppPattern =
    /^([ \t]*)ExecWait\s+"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}[^"]*"\s+\$0[^\S\r\n]*(?:\r?\n[ \t]*SetErrorLevel\s+\$0[^\S\r\n]*)?/m;
  const withCleanupCheck = withPersistentDir.replace(/RMDir \/r \$INSTDIR(?=\s+SetOutPath \$INSTDIR)/, (command) =>
    [command, '  IfErrors 0 +4', '  MessageBox MB_OK|MB_ICONSTOP "无法刷新解压目录，请关闭正在运行的应用后重试。" /SD IDOK',
      '  SetErrorLevel 1', '  Quit'].join("\n"));
  const withoutLaunch = withCleanupCheck.replace(
    launchAppPattern,
    () => [
      '  IfFileExists "$INSTDIR\\${APP_EXECUTABLE_FILENAME}" +4',
      '  MessageBox MB_OK|MB_ICONSTOP "解压失败，未找到应用程序。" /SD IDOK',
      "  SetErrorLevel 1",
      "  Quit",
      '  WriteINIStr "$INSTDIR\\.html2exe.ini" "portable" "exe" "${APP_EXECUTABLE_FILENAME}"',
      "  ; 自解压完成后由用户手动启动应用。",
    ].join("\n")
  );
  const exitCleanupPattern = /([ \t]*SetOutPath \$EXEDIR[^\S\r\n]*(?:\r?\n)(?:[ \t]*(?:\r?\n))*)([ \t]*)RMDir \/r \$INSTDIR(?=\r?\n|$)/;
  if (!exitCleanupPattern.test(withoutLaunch)) {
    throw new Error("当前 electron-builder portable.nsi 未找到退出清理语句，无法安全 patch。");
  }

  return withoutLaunch.replace(
    exitCleanupPattern,
    "$1$2System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'\n$2RMDir /r \"$$PLUGINSDIR\"\n$2MessageBox MB_OK|MB_ICONINFORMATION \"解压完成$\\r$\\n$\\r$\\n文件保存在：$\\r$\\n$INSTDIR$\\r$\\n$\\r$\\n请打开该目录，手动运行 ${APP_EXECUTABLE_FILENAME}。\" /SD IDOK\n$2; 保留 EXE 所在目录中的解压文件。"
  );
}


function resolvePortableTemplatePathFromBuilderCli(builderCliPath) {
  try {
    const manifest = require.resolve("app-builder-lib/package.json", { paths: [path.dirname(builderCliPath)] });
    const template = path.join(path.dirname(manifest), "templates", "nsis", "portable.nsi");
    return fs.existsSync(template) ? template : "";
  } catch (error) { return ""; }
}

function validatePortableTemplate(builderCliPath) {
  const templatePath = resolvePortableTemplatePathFromBuilderCli(builderCliPath);
  if (!templatePath) throw new Error("无法定位 electron-builder portable.nsi 模板，不能生成持久化绿色版。");
  const script = createPersistentPortableNsiScript(fs.readFileSync(templatePath, "utf8"));
  if (!script.includes("WriteINIStr") || /ExecWait|SetSilent silent/.test(script) ||
      !script.includes("PortableProgressShow") || !script.includes("html2exeRefresh:")) {
    throw new Error("当前 portable 模板的启动或解压流程不兼容，已停止构建。");
  }
  return { templatePath, script };
}

function installPortableTemplateOverride(builderCliPath) {
  const { templatePath, script } = validatePortableTemplate(builderCliPath);
  const library = require.resolve("app-builder-lib/package.json", { paths: [path.dirname(builderCliPath)] });
  const builderFs = require(require.resolve("fs-extra", { paths: [path.dirname(library)] }));
  const originalReadFile = builderFs.readFile;
  // 仅替换当前构建子进程读取的 portable 模板，不改写共享依赖文件。
  builderFs.readFile = function (file, ...args) {
    if (typeof file !== "string" || path.resolve(file) !== templatePath) return originalReadFile.call(this, file, ...args);
    const encoding = typeof args[0] === "string" ? args[0] : args[0]?.encoding;
    const value = encoding ? script : Buffer.from(script);
    const callback = args.find((arg) => typeof arg === "function");
    if (callback) { queueMicrotask(() => callback(null, value)); return; }
    return Promise.resolve(value);
  };
  return () => { builderFs.readFile = originalReadFile; };
}

module.exports = { createPersistentPortableNsiScript, resolvePortableTemplatePathFromBuilderCli, validatePortableTemplate, installPortableTemplateOverride };
