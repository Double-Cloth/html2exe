const fs = require("node:fs/promises");
const fssync = require("node:fs");
const path = require("node:path");
const { assertInsideAllowedRoots, rmWithRetry, isLockRelatedError } = require("./files");

function configureLocalAppPaths(app, appRoot) {
  const LOCAL_CACHE_ROOT = app.isPackaged
    ? path.join(app.getPath("appData"), app.getName() || "html2exe", ".cache")
    : path.join(appRoot, ".cache");
  const CACHE_PATHS = {
    appUserData: path.join(LOCAL_CACHE_ROOT, "electron", "user-data"),
    appCache: path.join(LOCAL_CACHE_ROOT, "electron", "cache"),
    appTemp: path.join(LOCAL_CACHE_ROOT, "electron", "temp"),
    appLogs: path.join(LOCAL_CACHE_ROOT, "electron", "logs"),
    builderTemp: path.join(LOCAL_CACHE_ROOT, "builder", "temp"),
    builderCache: path.join(LOCAL_CACHE_ROOT, "builder", "cache"),
    electronDownloadCache: path.join(LOCAL_CACHE_ROOT, "builder", "electron-download"),
    npmCache: path.join(LOCAL_CACHE_ROOT, "builder", "npm-cache"),
    toolchainRoot: path.join(LOCAL_CACHE_ROOT, "builder", "toolchain"),
  };
  function ensureLocalCacheDirs() {
    fssync.mkdirSync(LOCAL_CACHE_ROOT, { recursive: true });
    const root = fssync.realpathSync.native(LOCAL_CACHE_ROOT);
    for (const dir of Object.values(CACHE_PATHS)) {
      fssync.mkdirSync(dir, { recursive: true });
      // 缓存目录可能位于链接下，清理前必须再次验证。
      if (path.relative(root, fssync.realpathSync.native(dir)) !== path.relative(LOCAL_CACHE_ROOT, dir)) {
        throw new Error(`应用缓存路径指向意外位置: ${dir}`);
      }
    }
  }
  ensureLocalCacheDirs();
  app.setPath("userData", CACHE_PATHS.appUserData);
  app.setPath("cache", CACHE_PATHS.appCache);
  app.setPath("temp", CACHE_PATHS.appTemp);
  app.setPath("logs", CACHE_PATHS.appLogs);
  return { root: LOCAL_CACHE_ROOT, paths: CACHE_PATHS, ensureLocalCacheDirs };
}

async function removeTargets(targets, root) {
  // 保留历史 IPC 字段。文件占用只做有限重试，绝不终止其他应用。
  const result = { skipped: [], autoRecovered: 0, killedProcesses: 0, unlockedBy: [] };
  for (const target of targets) {
    await assertInsideAllowedRoots(target, [root]);
    try {
      const retries = await rmWithRetry(target, { recursive: true, force: true });
      if (retries) result.autoRecovered++;
    } catch (error) {
      if (!isLockRelatedError(error)) throw error;
      result.skipped.push({ path: target, code: error.code, message: error.message });
    }
  }
  return result;
}

async function cleanupLegacyTempArtifacts(cache) {
  const temp = cache.paths.builderTemp;
  await assertInsideAllowedRoots(temp, [cache.root]);
  let names;
  try {
    names = await fs.readdir(temp);
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("无法枚举历史构建目录", error.message);
    names = [];
  }
  const targets = names.filter((name) => /^(electron-html-pack-|electron-builder-ui-|runtime-assets$)/.test(name));
  return removeTargets(targets.map((name) => path.join(temp, name)), temp);
}

async function clearLocalCaches(cache) {
  const { appCache, appTemp, appLogs, builderTemp, builderCache, electronDownloadCache, npmCache } = cache.paths;
  const targets = [appCache, appTemp, appLogs, builderTemp, builderCache, electronDownloadCache, npmCache];
  try {
    const result = await removeTargets(targets, cache.root);
    return { cacheRoot: cache.root, removed: targets.length - result.skipped.length, ...result };
  } finally {
    cache.ensureLocalCacheDirs();
  }
}

module.exports = { configureLocalAppPaths, cleanupLegacyTempArtifacts, clearLocalCaches };
