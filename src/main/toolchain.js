const fs = require("node:fs/promises");
const fssync = require("node:fs");
const path = require("node:path");
const { resolveNpmCli } = require("../../scripts/npm-cli");
const { TOOLCHAIN_DEPENDENCIES, TOOLCHAIN_OVERRIDES } = require("../../scripts/pack-toolchain");
const { FPM_LINUX_TARGETS, normalizeVersionInput } = require("./build-config");
const { parseCommaList } = require("../config");
const { pathExists, rmWithRetry, assertInsideAllowedRoots } = require("./files");
const { assertBuildNotCanceled, runCommandCapture, hasExecutable } = require("./processes");
const { STEP_KEYS, updateStep } = require("./progress");

const appRoot = path.resolve(__dirname, "../..");
const builderVersion = TOOLCHAIN_DEPENDENCIES["electron-builder"];

// 仅在随包分发和开发时使用的已知位置查找，避免扫描整个 resources 目录。
function resolveTool(...paths) {
  const roots = [path.join(appRoot, "vendor/toolchain"), appRoot];
  if (process.resourcesPath) {
    roots.unshift(path.join(process.resourcesPath, "embedded/toolchain"), path.join(process.resourcesPath, "embedded"));
  }
  for (const root of roots) {
    for (const relative of paths) {
      const file = path.join(root, "node_modules", relative);
      if (fssync.existsSync(file)) return file;
    }
  }
  return "";
}

function resolveBundledRceditBinaryPath() {
  return resolveTool("rcedit/bin/rcedit.exe", "rcedit/rcedit.exe");
}

async function resolveBuilderRuntime(session, assetsDir) {
  if (await hasExecutable("node", ["--version"], session)) return { command: "node", mode: "node" };
  // builder 的依赖收集和项目安装脚本还会自行按名称调用 npm、node。
  // 入口仅存在于当前构建的子进程 PATH 中，路径通过环境变量传递。
  const cli = resolveNpmCli({ bundledCli: resolveTool("npm/bin/npm-cli.js") });
  if (!cli) throw new Error("内置 npm-cli 缺失，请重新生成工具链。");
  const bin = path.join(assetsDir, "bin");
  await fs.mkdir(bin);
  const windows = process.platform === "win32";
  for (const name of ["node", "npm"]) {
    const command = windows
      ? '@echo off\r\n"%HTML2EXE_NODE%" ' + (name === "npm" ? '"%HTML2EXE_NPM_CLI%" ' : "") + '%*\r\n'
      : '#!/bin/sh\nexec "$HTML2EXE_NODE" ' + (name === "npm" ? '"$HTML2EXE_NPM_CLI" ' : "") + '"$@"\n';
    await fs.writeFile(path.join(bin, windows ? name + ".cmd" : name), command, { mode: 0o700 });
  }
  const env = {
    ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ASAR: "1",
    HTML2EXE_NODE: process.execPath, HTML2EXE_NPM_CLI: cli,
    PATH: [bin, process.env.PATH].filter(Boolean).join(path.delimiter),
  };
  return { command: process.execPath, mode: "electron-node", env };
}

function createNpmCommand(runtime, paths) {
  const npmCli = runtime.env?.HTML2EXE_NPM_CLI || resolveNpmCli({ bundledCli: resolveTool("npm/bin/npm-cli.js") });
  if (!npmCli) throw new Error("未找到可用的 npm-cli，请安装 npm 或重新生成内置工具链。");
  const env = { ...process.env, ...runtime.env, npm_config_cache: paths.npmCache, NPM_CONFIG_CACHE: paths.npmCache };
  return { command: runtime.command, prefixArgs: [npmCli], env };
}

async function bootstrapCachedBuilderCli(runtime, paths, session, onLog) {
  const dir = path.join(paths.toolchainRoot, `electron-builder-${builderVersion}`);
  const cli = path.join(dir, "node_modules/electron-builder/cli.js");
  const marker = path.join(dir, ".installed");
  await assertInsideAllowedRoots(dir, [paths.toolchainRoot]);
  if (await pathExists(marker) && await pathExists(cli) &&
      await pathExists(path.join(dir, "node_modules/app-builder-lib/package.json"))) return cli;

  const npm = createNpmCommand(runtime, paths);
  await rmWithRetry(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({
    name: "html2exe-toolchain-cache", private: true, dependencies: { "electron-builder": builderVersion },
    overrides: TOOLCHAIN_OVERRIDES,
  }));
  onLog(`正在安装 electron-builder@${builderVersion} 到缓存目录...\n`);
  const result = await runCommandCapture(npm.command,
    [...npm.prefixArgs, "install", "--no-audit", "--no-fund", "--include=optional"],
    { cwd: dir, env: npm.env, buildSession: session, onLog });
  assertBuildNotCanceled(session);
  if (result.code !== 0 || !(await pathExists(cli))) {
    throw new Error(`缓存工具链安装失败: ${(result.stderr || result.stdout).trim().slice(-2048) || result.code}`);
  }
  await fs.writeFile(marker, builderVersion);
  return cli;
}

async function resolveBuilderLauncher(runtime, paths, session, onLog) {
  const builderCliPath = resolveTool("electron-builder/cli.js") || await bootstrapCachedBuilderCli(runtime, paths, session, onLog);
  const runnerPath = path.join(appRoot, "scripts", "electron-builder-runner.js");
  let prefixArgs = [runnerPath, builderCliPath];
  if (runtime.mode === "electron-node") {
    const patchCode = [
      "process.defaultApp = true; process.noAsar = true;",
      "const argv = process.argv.slice();",
      "if (argv.length > 1 && argv[1] === process.execPath) argv.splice(1, 1);",
      `process.argv = [process.execPath, ${JSON.stringify(runnerPath)}, ...argv.slice(1)];`,
      `require(${JSON.stringify(runnerPath)});`,
    ].join(" ");
    prefixArgs = ["-e", patchCode, builderCliPath];
  }
  onLog(`使用 electron-builder CLI: ${builderCliPath}\n`);
  return { ...runtime, prefixArgs, builderCliPath };
}

function assertFpmAvailableForBuild(
  form,
  {
    platform = process.platform,
    env = process.env,
    commandExists = () => false,
    fileExists = fssync.existsSync,
  } = {}
) {
  if (platform !== "win32" || !form || !form.targetLinux) {
    return;
  }

  const requestedTargets = parseCommaList(form.linuxTargets);
  const requestedFpmTargets = requestedTargets.filter((target) =>
    FPM_LINUX_TARGETS.has(target.toLowerCase())
  );
  if (requestedFpmTargets.length === 0) {
    return;
  }

  const customFpmPath = String((env && env.CUSTOM_FPM_PATH) || "").trim();
  const customFpmAvailable = Boolean(customFpmPath) && fileExists(customFpmPath);
  if (customFpmAvailable) {
    return;
  }
  if (commandExists("fpm", ["--version"])) {
    return;
  }

  throw new Error(
    `当前在 Windows 上选择了需要 FPM 的 Linux 产物（${requestedFpmTargets.join(
      ", "
    )}），但未检测到 fpm。electron-builder 不会在 Windows 上自动提供该工具。` +
      "请安装 fpm 并加入 PATH（或通过 CUSTOM_FPM_PATH 指定），或者在 Linux / electronuserland/builder Docker 环境中生成这些产物。"
  );
}

async function checkFpm(form, session) {
  if (process.platform !== "win32" || !form.targetLinux ||
      !parseCommaList(form.linuxTargets).some((target) => FPM_LINUX_TARGETS.has(target.toLowerCase()))) return;
  if (process.env.CUSTOM_FPM_PATH && fssync.existsSync(process.env.CUSTOM_FPM_PATH)) return;
  const available = await hasExecutable("fpm", ["--version"], session);
  assertFpmAvailableForBuild(form, { commandExists: () => available });
}

async function ensureProjectDependencies(projectDir, runtime, onLog, onStatus, options) {
  const pkgPath = path.join(projectDir, "package.json");
  if (!(await pathExists(pkgPath))) {
    return;
  }

  const nodeModulesPath = path.join(projectDir, "node_modules");
  if (await pathExists(nodeModulesPath)) {
    onLog("检测到项目 node_modules 已存在，跳过依赖安装。\n");
    updateStep(onStatus, STEP_KEYS.INSTALL, "done", "依赖已就绪（跳过安装）");
    return;
  }

  if (options.htmlOnly) {
    onLog("纯 HTML 自动补全项目无需预装 node_modules，跳过依赖安装。\n");
    updateStep(onStatus, STEP_KEYS.INSTALL, "done", "纯 HTML 模式无需安装依赖");
    return;
  }

  updateStep(onStatus, STEP_KEYS.INSTALL, "running", "安装项目依赖中");
  onLog("检测到项目缺少依赖，正在自动安装（先装依赖再打包）...\n");

  const npm = createNpmCommand(runtime, options.paths);
  const hasPackageLock = await pathExists(path.join(projectDir, "package-lock.json"));
  const installArgs = [
    hasPackageLock ? "ci" : "install",
    "--include=dev",
    "--no-audit",
    "--no-fund",
    "--include=optional",
  ];

  const { command, env } = npm;
  if (options.form) applyRuntimeVersionOverrides(options.form, env, onLog);
  const args = [...npm.prefixArgs, ...installArgs];
  onLog(`使用 npm-cli 安装项目依赖: ${npm.prefixArgs[0]}\n`);

  const installResult = await runCommandCapture(command, args, {
    buildSession: options.session,
    onLog,
    cwd: projectDir,
    windowsHide: true,
    env,
  });

  assertBuildNotCanceled(options.session);
  if (installResult.code !== 0) {
    updateStep(onStatus, STEP_KEYS.INSTALL, "failed", "项目依赖安装失败");
    const detail = (installResult.stderr || installResult.stdout || "").trim().slice(-2048);
    throw new Error(`项目依赖安装失败: ${detail || `npm 退出码 ${installResult.code}`}`);
  }

  updateStep(onStatus, STEP_KEYS.INSTALL, "done", "项目依赖安装完成");
  onLog("项目依赖安装完成，开始进入打包阶段。\n");
}

function applyRuntimeVersionOverrides(form, childEnv, onLog) {
  const electronVersion = normalizeVersionInput(form.electronVersion);
  const chromiumVersion = form.chromiumVersion?.trim();
  const nodeVersion = normalizeVersionInput(form.nodeVersion);

  if (electronVersion) {
    childEnv.npm_config_target = electronVersion;
    childEnv.NPM_CONFIG_TARGET = electronVersion;
    childEnv.npm_config_runtime = "electron";
    childEnv.NPM_CONFIG_RUNTIME = "electron";
    childEnv.npm_config_disturl = "https://electronjs.org/headers";
    childEnv.NPM_CONFIG_DISTURL = "https://electronjs.org/headers";
  }

  if (chromiumVersion) {
    childEnv.CHROMIUM_VERSION = chromiumVersion;
    childEnv.npm_config_chromium_version = chromiumVersion;
    childEnv.NPM_CONFIG_CHROMIUM_VERSION = chromiumVersion;
  }

  if (nodeVersion) {
    childEnv.NODE_VERSION = nodeVersion;
    childEnv.npm_config_node_version = nodeVersion;
    childEnv.NPM_CONFIG_NODE_VERSION = nodeVersion;
  }

  const runtimeSegments = [];
  if (electronVersion) {
    runtimeSegments.push(`Electron=${electronVersion}`);
  }
  if (chromiumVersion) {
    runtimeSegments.push(`Chromium=${chromiumVersion}`);
  }
  if (nodeVersion) {
    runtimeSegments.push(`Node.js=${nodeVersion}`);
  }

  if (runtimeSegments.length > 0) {
    onLog(`已应用运行时高级版本覆盖: ${runtimeSegments.join(", ")}\n`);
  }
}

module.exports = {
  resolveBundledRceditBinaryPath, resolveBuilderRuntime, resolveBuilderLauncher, checkFpm, assertFpmAvailableForBuild,
  ensureProjectDependencies, applyRuntimeVersionOverrides,
};
