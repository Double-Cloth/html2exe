const fs = require("node:fs/promises");
const path = require("node:path");
const { parseArches } = require("../config");
const { validatePortableTemplate } = require("../../scripts/portable-template");
const { validateBuildDirectories, rmWithRetry } = require("./files");
const { assertBuildNotCanceled, runCommandCapture } = require("./processes");
const { STEP_KEYS, updateOverall, updateStep, handleBuilderChunk } = require("./progress");
const { prepareWorkspaceForBuild } = require("./workspace");
const { readProjectManifest, resolveElectronVersionFromManifest } = require("./project");
const { materializeBuildIconsForExternalTools } = require("./icons");
const {
  normalizeLinuxPackageMetadata, injectSelfBuildToolchainResources, mergeBuildConfig,
  buildTargetConfig, shouldPatchPersistentPortableTemplate,
} = require("./build-config");
const {
  resolveBundledRceditBinaryPath, resolveBuilderRuntime, resolveBuilderLauncher, checkFpm,
  ensureProjectDependencies, applyRuntimeVersionOverrides,
} = require("./toolchain");

async function configureHtmlBuild(projectDir, config) {
  const before = path.join(projectDir, "builder-before-build.cjs");
  const after = path.join(projectDir, "builder-after-pack.cjs");
  // 让构建器执行 beforeBuild 后跳过依赖扫描，纯 HTML 不需要 node_modules。
  await fs.writeFile(before, "module.exports = async () => false;\n");
  await fs.copyFile(path.join(__dirname, "html-after-pack.cjs"), after);
  Object.assign(config, { npmRebuild: true, beforeBuild: before, afterPack: after, nodeGypRebuild: false, forceCodeSigning: false });
  config.win ??= {};
  config.win.signAndEditExecutable = false;
}

function builderEnvironment(cache, launcher, form, htmlOnly, config, onLog) {
  const { paths: CACHE_PATHS, root: LOCAL_CACHE_ROOT } = cache;
  const childEnv = {
    ...process.env,
    ...launcher.env,
    HTML2EXE_PERSISTENT_PORTABLE: launcher.persistentPortable ? "1" : "0",
    TEMP: CACHE_PATHS.appTemp,
    TMP: CACHE_PATHS.appTemp,
    TMPDIR: CACHE_PATHS.appTemp,
    XDG_CACHE_HOME: LOCAL_CACHE_ROOT,
    EBUILDER_CACHE: CACHE_PATHS.builderCache,
    ELECTRON_BUILDER_CACHE: CACHE_PATHS.builderCache,
    ELECTRON_CACHE: CACHE_PATHS.electronDownloadCache,
    npm_config_cache: CACHE_PATHS.npmCache,
    NPM_CONFIG_CACHE: CACHE_PATHS.npmCache,
  };
  for (const [key, fallback] of [
    ["ELECTRON_BUILDER_BINARIES_MIRROR", "https://npmmirror.com/mirrors/electron-builder-binaries/"],
    ["ELECTRON_MIRROR", "https://npmmirror.com/mirrors/electron/"],
  ]) {
    const url = childEnv[key]?.trim() || fallback;
    childEnv[key] = url.endsWith("/") ? url : url + "/";
    if (url === fallback) onLog(`使用默认 ${key}: ${fallback}\n`);
  }
  childEnv.npm_config_electron_mirror = childEnv.ELECTRON_MIRROR;
  childEnv.NPM_CONFIG_ELECTRON_MIRROR = childEnv.ELECTRON_MIRROR;
  applyRuntimeVersionOverrides(form, childEnv, onLog);
  if (launcher.mode === "electron-node") {
    childEnv.ELECTRON_RUN_AS_NODE = "1";
    childEnv.ELECTRON_NO_ASAR = "1";
  }
  if (htmlOnly) {
    childEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    if (form.targetWindows) {
      const rcedit = resolveBundledRceditBinaryPath();
      if (!rcedit) throw new Error("未检测到内置 rcedit，无法写入 Windows 主程序元数据。");
      childEnv.HTML2EXE_RCEDIT_PATH = rcedit;
      childEnv.HTML2EXE_WIN_ICON_PATH = config.win?.icon || "";
    }
  }
  return childEnv;
}

async function executeBuild(form, onLog, onStatus, session, { cache, nativeImage }) {
  updateOverall(onStatus, "running", "构建进行中");
  updateStep(onStatus, STEP_KEYS.PREPARE, "running", "准备构建参数");
  const outputDir = await validateBuildDirectories(form);
  form = { ...form, outputDir };
  assertBuildNotCanceled(session);
  await checkFpm(form, session);
  const paths = cache.paths;
  const projectDir = path.resolve(form.projectDir);
  const prepared = await prepareWorkspaceForBuild(form, onLog, onStatus, session, paths.builderTemp);
  session.cleanups.push(prepared.cleanup);
  assertBuildNotCanceled(session);
  const buildProjectDir = prepared.projectDir;
  const pkg = await readProjectManifest(buildProjectDir);
  if (typeof pkg.name !== "string" || !pkg.name.trim()) throw new Error("目标项目缺少有效名称，无法打包。");
  const normalizedForm = normalizeLinuxPackageMetadata(prepared.normalizedForm, pkg, onLog);
  normalizedForm.electronVersion ||= resolveElectronVersionFromManifest(pkg, pkg.build);
  const config = injectSelfBuildToolchainResources(buildProjectDir,
    mergeBuildConfig(pkg.build || {}, buildTargetConfig(normalizedForm)), pkg);
  if (prepared.htmlOnly) await configureHtmlBuild(buildProjectDir, config);
  if (!config.electronDownload) config.electronDownload = { cache: paths.electronDownloadCache };
  const platforms = [["win", form.targetWindows], ["linux", form.targetLinux], ["mac", form.targetMac]]
    .filter(([, enabled]) => enabled).map(([platform]) => platform);
  const assetsDir = await fs.mkdtemp(path.join(paths.builderTemp, "electron-builder-ui-"));
  session.cleanups.push(() => rmWithRetry(assetsDir, { recursive: true, force: true }));
  await materializeBuildIconsForExternalTools(config, projectDir, onLog, platforms, { nativeImage, assetsDir });
  assertBuildNotCanceled(session);
  updateStep(onStatus, STEP_KEYS.PREPARE, "done", "构建参数准备完成");
  const runtime = await resolveBuilderRuntime(session, assetsDir);
  await ensureProjectDependencies(buildProjectDir, runtime, onLog, onStatus, {
    htmlOnly: prepared.htmlOnly, form: normalizedForm, paths, session,
  });

  const tempConfigPath = path.join(assetsDir, "builder.json");
  assertBuildNotCanceled(session);
  const launcher = await resolveBuilderLauncher(runtime, paths, session, onLog);
  assertBuildNotCanceled(session);
  if (shouldPatchPersistentPortableTemplate(normalizedForm, config)) {
    const { templatePath } = validatePortableTemplate(launcher.builderCliPath);
    launcher.persistentPortable = true;
    onLog(`已启用构建进程内的绿色版模板: ${templatePath}\n`);
  }
  await fs.writeFile(tempConfigPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  const args = [
    "build", "--projectDir", buildProjectDir, "--config", tempConfigPath, "--publish", "never",
    ...parseArches(normalizedForm.arches).map((arch) => "--" + arch),
    ...platforms.map((platform) => "--" + platform),
  ];
  const childEnv = builderEnvironment(cache, launcher, normalizedForm, prepared.htmlOnly, config, onLog);
  onLog(`执行构建: ${launcher.mode} electron-builder ${args.join(" ")}\n`);

  assertBuildNotCanceled(session);
  const stepMarks = { installStarted: false, installCompleted: false, packageStarted: false, artifactStarted: false };
  const result = await runCommandCapture(launcher.command, [...launcher.prefixArgs, ...args], {
    cwd: buildProjectDir, env: childEnv, buildSession: session,
    onLog: (text) => { onLog(text); handleBuilderChunk(text, stepMarks, onStatus); },
  });
  assertBuildNotCanceled(session);
  if (result.code !== 0) {
    throw new Error(result.launchError ? `启动打包进程失败: ${result.launchError.message}` :
      `打包失败，退出码: ${result.code}${result.signal ? '，信号: ' + result.signal : ''}`);
  }
  for (const [step, text] of [[STEP_KEYS.INSTALL, "依赖已就绪"], [STEP_KEYS.PACKAGE, "应用封装完成"],
    [STEP_KEYS.ARTIFACT, "产物生成完成"], [STEP_KEYS.COMPLETE, "构建成功"]]) {
    updateStep(onStatus, step, "done", text);
  }
  updateOverall(onStatus, "success", "构建成功");
  return { success: true, code: 0, durationMs: Date.now() - session.startMs };
}

module.exports = { executeBuild, builderEnvironment };
