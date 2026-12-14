const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function isPathInside(parentPath, childPath) {
  const relativePath = path.relative(parentPath, childPath);
  return Boolean(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

async function resolvePhysicalPath(targetPath) {
  try { return await fs.realpath(targetPath); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = path.dirname(targetPath);
    if (parent === targetPath) throw error;
    return path.join(await resolvePhysicalPath(parent), path.basename(targetPath));
  }
}

async function validateBuildDirectories(form) {
  const sourceDir = path.resolve(form.projectDir);
  const stat = await fs.stat(sourceDir);
  if (!stat.isDirectory()) throw new Error("项目路径必须是目录。");
  const outputDir = path.resolve(sourceDir, form.outputDir || "release");
  const source = await resolvePhysicalPath(sourceDir);
  const output = await resolvePhysicalPath(outputDir);
  if (!path.relative(source, output) || isPathInside(output, source)) {
    throw new Error("输出目录不能是项目目录本身或其上级目录，请选择独立的子目录。");
  }
  if (await pathExists(output) && !(await fs.stat(output)).isDirectory()) {
    throw new Error("输出路径已经是文件，请选择目录。");
  }
  return outputDir;
}

async function assertInsideAllowedRoots(target, roots) {
  // 同时检查字面路径和真实路径，避免中间目录链接把清理操作带出允许范围。
  for (const root of roots) {
    if (isPathInside(root, target) &&
        isPathInside(await resolvePhysicalPath(path.resolve(root)), await resolvePhysicalPath(path.resolve(target)))) return;
  }
  throw new Error(`拒绝清理允许目录外的路径: ${target}`);
}

async function rmWithRetry(target, options = {}, retries = 8, delayMs = 180) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rm(target, options);
      return attempt;
    } catch (error) {
      if (attempt >= retries || !isLockRelatedError(error)) throw error;
      await delay(delayMs * (attempt + 1));
    }
  }
}

function isLockRelatedError(error) {
  const code = error && error.code;
  return code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
}

async function writeFileAtomic(target, content) {
  const temp = path.join(path.dirname(target), `.html2exe-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, content, { flag: "wx", mode: 0o600 });
    await fs.rename(temp, target);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

module.exports = {
  pathExists, isPathInside, resolvePhysicalPath, validateBuildDirectories,
  assertInsideAllowedRoots, rmWithRetry, isLockRelatedError, writeFileAtomic,
};
