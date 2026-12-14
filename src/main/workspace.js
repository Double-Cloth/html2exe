const fs = require("node:fs/promises");
const fssync = require("node:fs");
const path = require("node:path");
const { parseLineItems } = require("../config");
const { rmWithRetry, isPathInside, resolvePhysicalPath } = require("./files");
const { assertBuildNotCanceled } = require("./processes");
const { findFirstHtmlFile, shouldSkipHtmlCopyPath, resolveLocalElectronVersion } = require("./project");
const { resolveIconPathAgainstProject } = require("./icons");
const { stringifyBuildArrayForForm, sanitizeName, toAuthorMetadata, normalizeVersionInput } = require("./build-config");
const { updateStep, STEP_KEYS } = require("./progress");

function toPosixPath(inputPath) {
  return String(inputPath || "").replace(/\\/g, "/");
}

function uniqueLines(lines) {
  return Array.from(new Set(lines.filter(Boolean)));
}

function normalizeHtmlOnlyFilesGlobs(raw) {
  const required = [
    "main.js",
    "html-window.json",
    "package.json",
    "app-source/**",
    "!release/**",
    "!dist/**",
    "!out/**",
    "!**/win-unpacked/**",
    "!**/app.asar.unpacked/**",
  ];
  const userLines = parseLineItems(raw).map((item) => {
    if (typeof item === "string") return item.startsWith("!") ? `!app-source/${item.slice(1)}` : `app-source/${item}`;
    const from = item.from && path.isAbsolute(item.from) ? item.from : path.posix.join("app-source", toPosixPath(item.from || "."));
    return JSON.stringify({ ...item, from, to: path.posix.join("app-source", toPosixPath(item.to || ".")) });
  });

  if (userLines.length === 0) {
    return required.join("\n");
  }

  // 规则以原始 HTML 目录为基准；排除项放在包含项之后，避免被重新包含。
  return uniqueLines([...required, ...userLines.filter((line) => !line.startsWith("!")), ...userLines.filter((line) => line.startsWith("!"))]).join("\n");
}

function parsePositiveInt(raw, fallback) {
  const value = Number.parseInt(String(raw || ""), 10);
  if (Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

function getGeneratedWindowOptions(form) {
  const width = parsePositiveInt(form.windowWidth, 1280);
  const height = parsePositiveInt(form.windowHeight, 800);
  const showMenuBar = form.windowShowMenuBar !== false;

  return {
    title: form.windowTitle || form.productName || "HTML App",
    width,
    height,
    frame: form.windowFrame !== false,
    resizable: form.windowResizable !== false,
    fullscreenable: form.windowFullscreenable !== false,
    alwaysOnTop: Boolean(form.windowAlwaysOnTop),
    autoHideMenuBar: !showMenuBar,
    showMenuBar,
  };
}

function hasWindowUiOverride(form) {
  return (
    Boolean(form.windowTitle) ||
    Boolean(form.windowWidth) ||
    Boolean(form.windowHeight) ||
    form.windowShowMenuBar === false ||
    form.windowFrame === false ||
    form.windowResizable === false ||
    form.windowFullscreenable === false ||
    Boolean(form.windowAlwaysOnTop)
  );
}

async function copyRuntimeIcons(form, source, workspace, onLog) {
  const icons = {};
  const runtimeIconRelative = {};
  const platforms = [
    ["win32", "winIcon", form.targetWindows],
    ["linux", "linuxIcon", form.targetLinux],
    ["darwin", "macIcon", form.targetMac],
  ];
  const hasSelection = platforms.some(([, , selected]) => selected);
  for (const [platform, field, selected] of platforms) {
    if ((hasSelection && !selected) || !form[field]) continue;
    const icon = resolveIconPathAgainstProject(form[field], source);
    const relative = `app-icons/icon-${platform}${path.extname(icon) || ".png"}`;
    const destination = path.join(workspace, relative);
    try {
      await fs.copyFile(icon, destination);
    } catch (error) {
      throw new Error(`纯 HTML 模式复制图标失败(${platform}): ${icon}（${error.message}）`, { cause: error });
    }
    icons[field] = destination;
    runtimeIconRelative[platform] = relative;
    onLog(`纯 HTML 模式已写入运行时图标(${platform}): ${destination}\n`);
  }
  return { icons, runtimeIconRelative };
}

function htmlResources(raw, sourceDir, outputDir) {
  const entries = parseLineItems(raw);
  const strings = entries.filter((item) => typeof item === "string");
  const resources = entries.filter((item) => typeof item !== "string").map((item) => ({
    ...item, from: path.resolve(sourceDir, item.from || "."),
  }));
  // 同一组包含和排除规则须交给同一个匹配器。
  if (strings.length) resources.unshift({ from: sourceDir, to: ".", filter: strings });
  for (const resource of resources) {
    if (!path.relative(resource.from, outputDir)) throw new Error("额外资源来源不能是输出目录。");
    if (!isPathInside(resource.from, outputDir)) continue;
    const relative = toPosixPath(path.relative(resource.from, outputDir));
    resource.filter = [...[].concat(resource.filter || "**/*"), `!${relative}/**`];
  }
  resources.push({ from: "app-icons", to: "app-icons" });
  return stringifyBuildArrayForForm(resources);
}

async function copyHtmlSource(source, destination, output, session) {
  // 使用目录项识别链接，普通文件无需逐个 realpath。链接只允许指向源码内非排除资源。
  async function copyDirectory(dir, target, ancestors) {
    assertBuildNotCanceled(session);
    await fs.mkdir(target, { recursive: true });
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      assertBuildNotCanceled(session);
      const file = path.join(dir, entry.name);
      const dest = path.join(target, entry.name);
      if (shouldSkipHtmlCopyPath(source, output, file)) continue;
      let stat = entry;
      let resolved = file;
      if (entry.isSymbolicLink()) {
        const real = await fs.realpath(file);
        resolved = real;
        if (!isPathInside(source, real) || shouldSkipHtmlCopyPath(source, output, resolved)) {
          throw new Error(`HTML 资源链接指向源码外或已排除目录: ${file}`);
        }
        stat = await fs.stat(real);
      }
      if (stat.isDirectory()) {
        if (ancestors.has(resolved)) throw new Error(`HTML 资源存在循环链接: ${file}`);
        ancestors.add(resolved);
        await copyDirectory(resolved, dest, ancestors);
        ancestors.delete(resolved);
      } else if (stat.isFile()) {
        await fs.copyFile(resolved, dest);
      } else {
        throw new Error(`无法复制特殊文件: ${file}`);
      }
    }
  }
  await copyDirectory(source, destination, new Set([source]));
}

async function prepareWorkspaceForBuild(form, onLog, onStatus = () => {}, session, tempRoot) {
  const sourceDir = path.resolve(form.projectDir);
  if (fssync.existsSync(path.join(sourceDir, "package.json"))) {
    if (hasWindowUiOverride(form)) onLog("提示: 现有 Electron 项目将使用自身的窗口代码。\n");
    updateStep(onStatus, STEP_KEYS.TEMP_PROJECT, "done", "使用原项目");
    return { projectDir: sourceDir, cleanup: async () => {}, normalizedForm: form, htmlOnly: false };
  }

  updateStep(onStatus, STEP_KEYS.TEMP_PROJECT, "running", "创建临时 Electron 项目");
  const outputDir = path.resolve(sourceDir, form.outputDir || "release");
  // 查找入口、排除已有输出与复制源码共享真实路径，避免目录别名导致结果不一致。
  const source = await fs.realpath(sourceDir);
  const output = await resolvePhysicalPath(outputDir);
  const temp = await fs.realpath(tempRoot);
  if (!path.relative(source, temp) || (isPathInside(source, temp) && !shouldSkipHtmlCopyPath(source, output, temp))) {
    throw new Error("HTML 源码不能包含正在使用的构建临时目录，请单独选择静态文件目录。");
  }
  const htmlEntry = await findFirstHtmlFile(source, output, session);
  if (!htmlEntry) throw new Error("目录缺少 package.json，且未找到任何 .html 文件，无法自动补全打包。");
  const filesGlobs = normalizeHtmlOnlyFilesGlobs(form.filesGlobs);
  const extraResources = htmlResources(form.extraResources, source, output);
  const tempProjectDir = await fs.mkdtemp(path.join(tempRoot, "electron-html-pack-"));
  const cleanup = () => rmWithRetry(tempProjectDir, { recursive: true, force: true });
  try {
    await fs.mkdir(path.join(tempProjectDir, "app-icons"));
    const { icons, runtimeIconRelative } = await copyRuntimeIcons(form, sourceDir, tempProjectDir, onLog);
    const fallbackName = sanitizeName(path.basename(sourceDir));
    const fixedElectronVersion = resolveLocalElectronVersion();
    const requestedElectronVersion = normalizeVersionInput(form.electronVersion) || fixedElectronVersion;
    const packageJson = {
      name: fallbackName,
      version: form.version || "1.0.0",
      description: form.description || "Auto generated from html directory",
      author: toAuthorMetadata(form.author, form.authorEmail) || "",
      homepage: form.homepage || undefined,
      main: "main.js",
      private: true,
      devDependencies: {
        electron: requestedElectronVersion,
      },
    };
    const windowConfig = { windowOptions: getGeneratedWindowOptions(form), runtimeIconRelative, htmlEntry };
    await fs.copyFile(path.join(__dirname, "html-entry.cjs"), path.join(tempProjectDir, "main.js"));
    await fs.writeFile(path.join(tempProjectDir, "html-window.json"), JSON.stringify(windowConfig, null, 2));
    await fs.writeFile(path.join(tempProjectDir, "package.json"), JSON.stringify(packageJson, null, 2));
    await copyHtmlSource(source, path.join(tempProjectDir, "app-source"), output, session);
    onLog(`已创建纯 HTML 临时工程，入口为 ${htmlEntry}，输出至 ${outputDir}\n`);
    updateStep(onStatus, STEP_KEYS.TEMP_PROJECT, "done", "临时项目创建完成");
    return {
      projectDir: tempProjectDir, cleanup, htmlOnly: true,
      normalizedForm: {
        ...form, ...icons, outputDir, filesGlobs, extraResources,
        asar: form.asar !== false, npmRebuild: false, electronVersion: requestedElectronVersion,
      },
    };
  } catch (error) {
    await cleanup().catch((failure) => onLog(`清理未完成的临时工程失败: ${failure.message}\n`));
    throw error;
  }
}

module.exports = { prepareWorkspaceForBuild, normalizeHtmlOnlyFilesGlobs, htmlResources };
