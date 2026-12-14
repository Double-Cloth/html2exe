const path = require("node:path");
const fssync = require("node:fs");
const { parseLineItems, parseCommaList } = require("../config");
const FPM_LINUX_TARGETS = new Set(["deb", "rpm", "sh", "freebsd", "pacman", "p5p", "apk"]);

function sanitizeName(name) {
  return String(name || "html-app")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "html-app";
}

function sanitizeWindowsFileName(name, fallback = "html-app") {
  const cleaned = String(name || "")
    .trim()
    .replace(/[$<>:"/\\|?*\x00-\x1f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "");

  const safeName = cleaned || sanitizeName(fallback);
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(safeName)) {
    return safeName.replace(/^([^.]+)/, "$1-app");
  }

  return safeName;
}

function getPortableUnpackDirName(form) {
  return sanitizeWindowsFileName(
    form.executableName || form.productName || form.appId || "html-app",
    form.productName || form.appId || "html-app"
  );
}

function stringifyBuildArrayForForm(value) {
  if (value && !Array.isArray(value)) value = [value];
  if (!Array.isArray(value) || value.length === 0) {
    return "";
  }

  return value
    .map((item) => {
      if (typeof item === "string") {
        return item;
      }
      if (item && typeof item === "object") {
        try {
          return JSON.stringify(item);
        } catch (error) {
          return String(item);
        }
      }
      return String(item);
    })
    .filter((line) => line && line.trim())
    .join("\n");
}

function normalizeVersionInput(raw) {
  const value = String(raw || "").trim();
  if (!value) {
    return "";
  }
  const match = value.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/);
  return match ? match[0] : "";
}

function shouldPatchPersistentPortableTemplate(form, config, platform = process.platform) {
  if (!config || !config.portable) {
    return false;
  }

  const winTargets = parseBuildTargetNames(config.win?.target);
  const hasPortableTarget = winTargets.some((target) => String(target || "").toLowerCase() === "portable");
  if (!hasPortableTarget) {
    return false;
  }

  if (form && form.targetWindows) {
    return true;
  }

  const hasExplicitPlatform =
    Boolean(form && form.targetWindows) ||
    Boolean(form && form.targetLinux) ||
    Boolean(form && form.targetMac);

  return !hasExplicitPlatform && platform === "win32";
}

function toAuthorText(author) {
  const metadata = toAuthorMetadata(author);
  return metadata ? metadata.name : "";
}

function toAuthorEmail(author) {
  const metadata = toAuthorMetadata(author);
  return metadata && metadata.email ? metadata.email : "";
}

function toAuthorMetadata(author, emailOverride = "") {
  if (!author) {
    return undefined;
  }

  const override = typeof emailOverride === "string" ? emailOverride.trim() : "";
  if (typeof author === "string") {
    const value = author.trim();
    const match = value.match(/^(.*?)\s*<([^<>]+)>/);
    const name = (match ? match[1] : value).trim();
    const email = override || (match ? match[2].trim() : "");
    return name ? { name, ...(email ? { email } : {}) } : undefined;
  }
  if (typeof author === "object") {
    const name = typeof author.name === "string" ? author.name.trim() : "";
    const email = override || (typeof author.email === "string" ? author.email.trim() : "");
    return name ? { ...author, name, ...(email ? { email } : {}) } : undefined;
  }
  return undefined;
}

function repositoryToHomepage(repository) {
  const raw =
    typeof repository === "string"
      ? repository
      : repository && typeof repository.url === "string"
      ? repository.url
      : "";
  const value = raw.trim().replace(/^git\+/, "").replace(/\.git$/, "");
  return /^https?:\/\//i.test(value) ? value : "";
}

function normalizeLinuxPackageMetadata(form, pkg, onLog = () => {}) {
  const normalized = { ...form };
  const needsFpmMetadata =
    Boolean(normalized.targetLinux) &&
    parseCommaList(normalized.linuxTargets).some((target) => FPM_LINUX_TARGETS.has(target.toLowerCase()));

  if (!needsFpmMetadata) {
    return normalized;
  }

  const manifest = pkg && typeof pkg === "object" ? pkg : {};
  const manifestAuthor = toAuthorMetadata(manifest.author);
  const fallbackName =
    String(normalized.productName || manifest.productName || manifest.name || "Application").trim() ||
    "Application";
  const authorName =
    String(normalized.author || "").trim() ||
    (manifestAuthor ? manifestAuthor.name : "") ||
    fallbackName;
  let authorEmail =
    String(normalized.authorEmail || "").trim() ||
    (manifestAuthor && manifestAuthor.email ? manifestAuthor.email : "");
  let homepage =
    String(normalized.homepage || "").trim() ||
    (typeof manifest.homepage === "string" ? manifest.homepage.trim() : "") ||
    repositoryToHomepage(manifest.repository);
  let linuxMaintainer =
    String(normalized.linuxMaintainer || "").trim() ||
    (manifest.build && manifest.build.linux && typeof manifest.build.linux.maintainer === "string"
      ? manifest.build.linux.maintainer.trim()
      : "");
  const placeholderFields = [];

  if (!authorEmail && !linuxMaintainer) {
    authorEmail = "noreply@example.invalid";
    placeholderFields.push("开发者邮箱");
  }
  if (!homepage) {
    const packageSlug = encodeURIComponent(String(manifest.name || "application").trim() || "application");
    homepage = `https://example.invalid/${packageSlug}`;
    placeholderFields.push("项目主页");
  }
  if (!linuxMaintainer) {
    linuxMaintainer = `${authorName} <${authorEmail}>`;
  }

  if (placeholderFields.length > 0) {
    onLog(
      `警告: Linux 系统包缺少 ${placeholderFields.join("、")}，已使用 example.invalid 占位元数据以继续构建；正式发布前请填写真实信息。\n`
    );
  }

  return {
    ...normalized,
    author: authorName,
    authorEmail,
    homepage,
    linuxMaintainer,
  };
}

function parseBuildTargetNames(rawTarget) {
  if (!rawTarget) {
    return [];
  }

  if (typeof rawTarget === "string") {
    return [rawTarget];
  }

  if (!Array.isArray(rawTarget)) {
    return typeof rawTarget.target === "string" ? [rawTarget.target] : [];
  }

  return rawTarget
    .map((item) => {
      if (typeof item === "string") {
        return item;
      }
      if (item && typeof item === "object" && typeof item.target === "string") {
        return item.target;
      }
      return "";
    })
    .filter(Boolean);
}

function buildTargetConfig(form) {
  const winTargets = parseCommaList(form.winTargets);
  if (form.winPortable && !winTargets.some((target) => target.toLowerCase() === "portable")) winTargets.push("portable");

  // 留空的可选字段不覆盖清单，显式的 false 必须保留。
  const config = { directories: { output: form.outputDir || "release" } };
  for (const key of ["appId", "productName", "artifactName", "executableName", "compression", "electronVersion"]) {
    if (form[key]) config[key] = form[key];
  }
  for (const key of ["asar", "npmRebuild"]) {
    if (typeof form[key] === "boolean") config[key] = form[key];
  }
  for (const [key, raw] of [["files", form.filesGlobs], ["asarUnpack", form.asarUnpack], ["extraResources", form.extraResources]]) {
    const rules = parseLineItems(raw);
    if (rules.length) config[key] = rules;
  }

  const metadata = {};
  for (const key of ["version", "description", "homepage"]) {
    if (form[key]) metadata[key] = form[key];
  }
  const author = toAuthorMetadata(form.author, form.authorEmail);
  if (author) metadata.author = author;
  if (Object.keys(metadata).length) config.extraMetadata = metadata;

  for (const platform of ["win", "linux", "mac"]) {
    const target = platform === "win" ? winTargets : parseCommaList(form[platform + "Targets"]);
    const options = {};
    if (target.length) options.target = target;
    if (form[platform + "Icon"]) options.icon = form[platform + "Icon"];
    if (platform !== "win" && form[platform + "Category"]) options.category = form[platform + "Category"];
    if (platform === "linux" && form.linuxMaintainer) options.maintainer = form.linuxMaintainer;
    if (platform === "win" && form.publisherName) options.signtoolOptions = { publisherName: form.publisherName };
    if (Object.keys(options).length) config[platform] = options;
  }
  const nsis = {};
  for (const [field, key] of Object.entries({
    nsisOneClick: "oneClick", nsisPerMachine: "perMachine", nsisAllowElevation: "allowElevation",
    nsisAllowChangeDir: "allowToChangeInstallationDirectory", nsisDeleteAppData: "deleteAppDataOnUninstall",
  })) {
    if (typeof form[field] === "boolean") nsis[key] = form[field];
  }
  if (form.nsisShortcutName) nsis.shortcutName = form.nsisShortcutName;
  if (["always", "never"].includes(form.nsisCreateDesktopShortcut)) {
    nsis.createDesktopShortcut = form.nsisCreateDesktopShortcut === "always";
  }
  if (Object.keys(nsis).length) config.nsis = nsis;
  if (winTargets.some((target) => target.toLowerCase() === "portable")) {
    config.portable = { unpackDirName: getPortableUnpackDirName(form), requestExecutionLevel: "user" };
  }
  return config;
}

function mergeBuildConfig(base, overrides) {
  const result = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (key === "asar" && value === true && base?.asar && typeof base.asar === "object") continue;
    if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error(`不支持的构建配置键: ${key}`);
    result[key] = value && typeof value === "object" && !Array.isArray(value)
      ? mergeBuildConfig(base && typeof base[key] === "object" && !Array.isArray(base[key]) ? base[key] : {}, value)
      : value;
  }
  return result;
}

function injectSelfBuildToolchainResources(projectDir, config, pkg) {
  if (pkg.name !== "html2exe" || !fssync.existsSync(path.join(projectDir, "scripts", "pack-toolchain.js")) ||
      !fssync.existsSync(path.join(projectDir, "preload.js"))) return config;
  const toolchainResource = {
    from: "vendor/toolchain/node_modules",
    to: "embedded/toolchain/node_modules",
  };

  const existing = [].concat(config.extraResources || []);
  const hasToolchainResource = existing.some((item) => {
    if (!item || typeof item !== "object") {
      return false;
    }

    return item.from === toolchainResource.from && item.to === toolchainResource.to;
  });

  if (!hasToolchainResource) {
    config.extraResources = [...existing, toolchainResource];
  }

  return config;
}

module.exports = {
  sanitizeName, stringifyBuildArrayForForm, normalizeVersionInput, shouldPatchPersistentPortableTemplate,
  toAuthorText, toAuthorEmail, toAuthorMetadata, repositoryToHomepage, normalizeLinuxPackageMetadata,
  parseBuildTargetNames, buildTargetConfig, mergeBuildConfig, injectSelfBuildToolchainResources, FPM_LINUX_TARGETS,
};
