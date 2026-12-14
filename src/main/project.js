const fs = require("node:fs/promises");
const fssync = require("node:fs");
const path = require("node:path");
const { isPathInside } = require("./files");
const { defaults, resolveIconPathAgainstProject } = require("./icons");
const {
  normalizeVersionInput, sanitizeName, parseBuildTargetNames, toAuthorText, toAuthorEmail,
  repositoryToHomepage, stringifyBuildArrayForForm,
} = require("./build-config");
const { assertBuildNotCanceled } = require("./processes");

const ignored = new Set(["node_modules", ".git", ".cache", "win-unpacked", "app.asar.unpacked", "release", "dist", "out"]);

function shouldSkipHtmlCopyPath(sourceDir, outputDir, currentPath) {
  const relative = path.relative(sourceDir, currentPath);
  if (!relative) return false;
  if (relative.split(path.sep).some((name) => ignored.has(name.toLowerCase()))) return true;
  return Boolean(outputDir && isPathInside(sourceDir, outputDir) &&
    (!path.relative(outputDir, currentPath) || isPathInside(outputDir, currentPath)));
}

async function findFirstHtmlFile(rootDir, outputDir = "", session) {
  // 逐层查找，同一层所有目录的 index.html 都优先于其他 HTML。
  let level = [""];
  while (level.length) {
    const next = [];
    let fallback;
    for (const dir of level) {
      assertBuildNotCanceled(session);
      const entries = await fs.readdir(path.join(rootDir, dir), { withFileTypes: true });
      for (const entry of entries) {
        const name = entry.name.toLowerCase();
        if (entry.isFile() && name.endsWith(".html")) {
          if (name === "index.html") return path.join(dir, entry.name);
          fallback ??= path.join(dir, entry.name);
        } else if (entry.isDirectory() && !ignored.has(name)) {
          const relative = path.join(dir, entry.name);
          if (!outputDir || path.relative(outputDir, path.join(rootDir, relative))) next.push(relative);
        }
      }
    }
    if (fallback) return fallback;
    level = next;
  }
  return "";
}

function resolveLocalElectronVersion() {
  if (process.versions.electron) return process.versions.electron;
  try {
    return require("electron/package.json").version;
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
    return "44.3.0";
  }
}

function getDefaultFormSettings() {
  return { ...defaults, electronVersion: resolveLocalElectronVersion(), chromiumVersion: "", nodeVersion: "" };
}

function resolveElectronVersionFromManifest(pkg, build) {
  const fromBuild = normalizeVersionInput(build && build.electronVersion);
  if (fromBuild) {
    return fromBuild;
  }

  const fromDev = normalizeVersionInput(pkg && pkg.devDependencies && pkg.devDependencies.electron);
  if (fromDev) {
    return fromDev;
  }

  const fromDeps = normalizeVersionInput(pkg && pkg.dependencies && pkg.dependencies.electron);
  if (fromDeps) {
    return fromDeps;
  }

  return resolveLocalElectronVersion();
}

async function readProjectManifest(projectDir) {
  const pkgPath = path.join(projectDir, "package.json");
  try {
    const pkg = JSON.parse((await fs.readFile(pkgPath, "utf8")).replace(/^\uFEFF/, ""));
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error("清单内容必须是对象");
    return pkg;
  } catch (error) {
    throw new Error(`无法读取项目清单 ${pkgPath}: ${error.message}`);
  }
}

async function inspectProjectDefaults(projectDirInput) {
  if (typeof projectDirInput !== "string" || !projectDirInput.trim()) {
    throw new Error("请先选择项目目录。");
  }

  const projectDir = path.resolve(projectDirInput.trim());
  const pkgPath = path.join(projectDir, "package.json");
  const hasPkg = fssync.existsSync(pkgPath);

  if (!hasPkg) {
    const htmlEntry = await findFirstHtmlFile(projectDir);
    if (!htmlEntry) {
      throw new Error("目录中没有 package.json，也没有 html 文件。");
    }

    return {
      defaults: {
        appId: "",
        productName: path.basename(projectDir),
        executableName: sanitizeName(path.basename(projectDir)),
        artifactName: "",
        version: "1.0.0",
        author: "",
        authorEmail: "",
        homepage: "",
        description: "",
        outputDir: "release",
        filesGlobs: "**/*\n!release/**",
        extraResources: "",
        asarUnpack: "",
        windowTitle: path.basename(projectDir),
        windowWidth: "1280",
        windowHeight: "800",
        windowShowMenuBar: true,
        windowFrame: true,
        windowResizable: true,
        windowFullscreenable: true,
        windowAlwaysOnTop: false,
        winIcon: defaults.winIcon,
        linuxIcon: defaults.linuxIcon,
        macIcon: defaults.macIcon,
      },
      mode: "html-only",
      htmlEntry,
    };
  }

  const pkg = await readProjectManifest(projectDir);
  const build = pkg.build || {};
  const winTargetNames = parseBuildTargetNames(build.win && build.win.target);
  const linuxTargetNames = parseBuildTargetNames(build.linux && build.linux.target);
  const macTargetNames = parseBuildTargetNames(build.mac && build.mac.target);
  const electronVersion = resolveElectronVersionFromManifest(pkg, build);

  return {
    defaults: {
      appId: build.appId || "",
      productName: build.productName || pkg.productName || pkg.name || "",
      executableName: build.executableName || "",
      artifactName: build.artifactName || "",
      version: pkg.version || "",
      author: toAuthorText(pkg.author),
      authorEmail: toAuthorEmail(pkg.author),
      homepage:
        (typeof pkg.homepage === "string" && pkg.homepage) ||
        repositoryToHomepage(pkg.repository),
      description: pkg.description || "",
      outputDir:
        (build.directories && build.directories.output) || "release",
      electronVersion,
      compression: build.compression || "normal",
      asar: build.asar !== false,
      npmRebuild: build.npmRebuild !== false,
      nsisOneClick: build.nsis?.oneClick !== false,
      nsisPerMachine: Boolean(build.nsis?.perMachine),
      nsisAllowElevation: build.nsis?.allowElevation !== false,
      nsisAllowChangeDir: Boolean(build.nsis?.allowToChangeInstallationDirectory),
      publisherName: typeof build.win?.signtoolOptions?.publisherName === "string" ? build.win.signtoolOptions.publisherName : "",
      linuxCategory: build.linux?.category || "",
      macCategory: build.mac?.category || "",
      chromiumVersion: "",
      nodeVersion: "",
      winTargets: winTargetNames
        .filter((target) => target.toLowerCase() !== "portable")
        .join(", "),
      winPortable: winTargetNames.some(
        (target) => target.toLowerCase() === "portable"
      ),
      linuxTargets: linuxTargetNames.join(", "),
      linuxMaintainer:
        build.linux && typeof build.linux.maintainer === "string"
          ? build.linux.maintainer
          : "",
      macTargets: macTargetNames.join(", "),
      filesGlobs: stringifyBuildArrayForForm(build.files),
      extraResources: stringifyBuildArrayForForm(build.extraResources),
      asarUnpack: stringifyBuildArrayForForm(build.asarUnpack),
      nsisShortcutName:
        build.nsis && typeof build.nsis.shortcutName === "string"
          ? build.nsis.shortcutName
          : "",
      nsisCreateDesktopShortcut:
        build.nsis && typeof build.nsis.createDesktopShortcut === "boolean"
          ? build.nsis.createDesktopShortcut
            ? "always"
            : "never"
          : "auto",
      nsisDeleteAppData:
        Boolean(build.nsis?.deleteAppDataOnUninstall),
      windowTitle: build.productName || pkg.productName || pkg.name || "",
      windowWidth: "1280",
      windowHeight: "800",
      windowShowMenuBar: true,
      windowFrame: true,
      windowResizable: true,
      windowFullscreenable: true,
      windowAlwaysOnTop: false,
      winIcon: resolveIconPathAgainstProject(build.win?.icon || build.icon || "", projectDir) || defaults.winIcon,
      linuxIcon: resolveIconPathAgainstProject(build.linux?.icon || build.icon || "", projectDir) || defaults.linuxIcon,
      macIcon: resolveIconPathAgainstProject(build.mac?.icon || "", projectDir) || defaults.macIcon,
    },
    mode: "electron-project",
  };
}

module.exports = {
  shouldSkipHtmlCopyPath, findFirstHtmlFile, getDefaultFormSettings, inspectProjectDefaults,
  readProjectManifest, resolveLocalElectronVersion, resolveElectronVersionFromManifest,
};
