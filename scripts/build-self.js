const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { validatePortableTemplate } = require("./portable-template");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const { assertInsideAllowedRoots, rmWithRetry, isLockRelatedError } = require("../src/main/files");

function resolveLocalBuilderCliPath() {
  return require.resolve("electron-builder/cli.js", { paths: [PROJECT_ROOT] });
}

function resolveElectronBuilderRunnerPath() {
  return path.join(__dirname, "electron-builder-runner.js");
}

function shouldPatchPortableTemplate(argv = [], platform = process.platform) {
  const args = argv.map((arg) => String(arg || "").toLowerCase());
  const hasWindowsTarget = args.some((arg) => arg === "--win" || arg === "--windows" || arg.startsWith("--win="));
  if (hasWindowsTarget) {
    return true;
  }

  const hasOtherPlatformTarget = args.some(
    (arg) =>
      arg === "--linux" ||
      arg.startsWith("--linux=") ||
      arg === "--mac" ||
      arg === "--macos" ||
      arg.startsWith("--mac=")
  );
  if (hasOtherPlatformTarget) {
    return false;
  }

  return platform === "win32";
}

function getPreBuildCleanupTargets(argv = [], platform = process.platform, projectRoot = PROJECT_ROOT) {
  if (hasOutputOverride(argv) || !shouldPatchPortableTemplate(argv, platform)) {
    return [];
  }

  return [
    path.join(projectRoot, "dist", "win-unpacked"),
    path.join(projectRoot, "dist", "win-unpacked.tmp"),
  ];
}

function hasOutputOverride(argv = []) {
  return argv.some((arg) => {
    const value = String(arg || "").toLowerCase();
    return (
      ["--config", "-c", "--config.directories.output", "-c.directories.output"].includes(value) ||
      value.startsWith("--config=") || value.startsWith("-c=") ||
      value.startsWith("-c.directories.output=") ||
      value.startsWith("--config.directories.output=")
    );
  });
}

function resolveSelfBuildOutputRoot(options = {}) {
  return path.resolve(options.selfBuildOutputRoot || path.join(os.tmpdir(), "html2exe-self-build"));
}

function createBuildInvocation(argv = [], options = {}) {
  const projectRoot = options.projectRoot || PROJECT_ROOT;
  const platform = options.platform || process.platform;
  const buildId = options.buildId || `build-${Date.now()}-${process.pid}`;
  const finalOutputDir = path.join(projectRoot, "dist");
  const hasOtherPlatform = argv.some((arg) => /^--(?:linux|mac|macos)(?:=|$)/i.test(arg));
  const directoryOnly = argv.some((arg) => arg === "--dir" || arg === "dir");
  const isolated = shouldPatchPortableTemplate(argv, platform) && !hasOutputOverride(argv) && !hasOtherPlatform && !directoryOnly;

  if (!isolated) {
    return {
      argv: [...argv],
      cleanupRoots: [],
      finalOutputDir,
      isolated: false,
      outputDir: "",
    };
  }

  const selfBuildOutputRoot = resolveSelfBuildOutputRoot(options);
  if (!buildId || buildId === "." || buildId === ".." || path.basename(buildId) !== buildId) throw new Error("自打包临时目录名称无效。");
  const outputDir = path.join(selfBuildOutputRoot, buildId);

  return {
    argv: [...argv, `-c.directories.output=${outputDir}`],
    cleanupRoots: [selfBuildOutputRoot],
    finalOutputDir,
    isolated: true,
    outputDir,
  };
}

async function removePathWithRetry(targetPath, options = {}) {
  const roots = [
    options.projectRoot || PROJECT_ROOT,
    ...(options.allowedRoots || []),
  ];
  await assertInsideAllowedRoots(targetPath, roots);
  try {
    await rmWithRetry(targetPath, { recursive: true, force: true }, (options.attempts || 6) - 1, options.retryDelayMs ?? 150);
  } catch (error) {
    if (!isLockRelatedError(error)) throw error;
    throw new Error(`无法清理旧的 Windows 构建目录: ${targetPath}\n请关闭占用文件的程序后重试。`, { cause: error });
  }
}

async function cleanupPreBuildOutputs(argv = [], options = {}) {
  const projectRoot = options.projectRoot || PROJECT_ROOT;
  const targets = getPreBuildCleanupTargets(argv, options.platform, projectRoot);
  for (const targetPath of targets) {
    await removePathWithRetry(targetPath, {
      projectRoot,
      attempts: options.attempts,
      retryDelayMs: options.retryDelayMs,
    });
  }
}

async function publishTopLevelExecutables(outputDir, finalOutputDir, options = {}) {
  await fs.mkdir(finalOutputDir, { recursive: true });
  const entries = await fs.readdir(outputDir, { withFileTypes: true });
  const executables = entries.filter(
    (entry) => entry.isFile() && !/^builder-(?:debug|effective-config)\./i.test(entry.name)
  );

  if (executables.length === 0) {
    throw new Error(`构建已完成，但未在临时输出目录找到可发布的产物: ${outputDir}`);
  }

  for (const entry of executables) {
    const from = path.join(outputDir, entry.name);
    const to = path.join(finalOutputDir, entry.name);
    try {
      const stagedPath = `${to}.html2exe-${process.pid}.tmp`;
      try {
        await fs.copyFile(from, stagedPath);
        await fs.rename(stagedPath, to);
      } finally {
        await fs.rm(stagedPath, { force: true }).catch(() => {});
      }
    } catch (error) {
      if (["EPERM", "EBUSY"].includes(error && error.code)) {
        throw new Error(
          `无法写入最终产物: ${to}\n` +
            "请关闭正在运行的旧 EXE、资源管理器预览窗口或杀毒软件占用后重试。"
        );
      }
      throw error;
    }
  }

  if (options.log !== false) {
    console.log(`已发布自打包产物到 ${finalOutputDir}`);
  }
}

function createElectronBuilderCommand(builderCliPath, argv, options = {}) {
  return {
    args: [options.runnerPath || resolveElectronBuilderRunnerPath(), builderCliPath, ...argv],
    command: process.execPath,
    cwd: options.cwd || PROJECT_ROOT,
    env: { ...process.env, HTML2EXE_PERSISTENT_PORTABLE: shouldPatchPortableTemplate(argv, options.platform) ? "1" : "0" },
  };
}

function runElectronBuilder(builderCliPath, argv, options = {}) {
  return new Promise((resolve, reject) => {
    const command = createElectronBuilderCommand(builderCliPath, argv, options);
    const child = spawn(command.command, command.args, {
      cwd: command.cwd,
      env: command.env,
      stdio: "inherit",
    });

    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`electron-builder failed${signal ? ` with signal ${signal}` : ` with code ${code}`}`));
    });
  });
}

async function buildSelf(argv = process.argv.slice(2), options = {}) {
  const builderCliPath = options.builderCliPath || resolveLocalBuilderCliPath();
  await cleanupPreBuildOutputs(argv, options);
  const invocation = createBuildInvocation(argv, options);
  if (shouldPatchPortableTemplate(argv, options.platform)) {
    validatePortableTemplate(builderCliPath);
  }

  let keepOutput = false;
  try {
    await runElectronBuilder(builderCliPath, invocation.argv, options);
    if (invocation.isolated) {
      keepOutput = true;
      await publishTopLevelExecutables(invocation.outputDir, invocation.finalOutputDir, options);
      keepOutput = false;
    }
  } finally {
    if (invocation.isolated && !keepOutput) {
      await removePathWithRetry(invocation.outputDir, {
        projectRoot: options.projectRoot || PROJECT_ROOT,
        allowedRoots: invocation.cleanupRoots,
        attempts: options.attempts,
        retryDelayMs: options.retryDelayMs,
      });
    } else if (keepOutput) {
      console.error(`发布失败，构建产物已保留在: ${invocation.outputDir}`);
    }
  }
}

if (require.main === module) {
  buildSelf().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}

module.exports = {
  buildSelf,
  cleanupPreBuildOutputs,
  createBuildInvocation,
  createElectronBuilderCommand,
  getPreBuildCleanupTargets,
  publishTopLevelExecutables,
  resolveSelfBuildOutputRoot,
  shouldPatchPortableTemplate,
};
