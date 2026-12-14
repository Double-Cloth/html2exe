const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const test = require("node:test");
const { validateBuildForm, parseLineItems } = require("../src/config");
const { createSettingsStore, exportSettings } = require("../src/main/settings");
const { createRuntimeVersionService } = require("../src/main/versions");
const { findFirstHtmlFile, inspectProjectDefaults } = require("../src/main/project");
const { prepareWorkspaceForBuild, htmlResources } = require("../src/main/workspace");
const { runCommandCapture } = require("../src/main/processes");
const { buildTargetConfig, mergeBuildConfig } = require("../src/main/build-config");
const { builderEnvironment } = require("../src/main/build");
const { clearLocalCaches, configureLocalAppPaths } = require("../src/main/cache");
const { validateBuildDirectories } = require("../src/main/files");
const { getPreBuildCleanupTargets } = require("../scripts/build-self");

async function temporaryDir(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "html2exe-services-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("损坏的设置不可静默覆盖，显式重置后队列可继续保存", async (t) => {
  const dir = await temporaryDir(t);
  const file = path.join(dir, "builder-settings.json");
  await fs.writeFile(file, "{bad");
  const store = createSettingsStore(dir);
  await assert.rejects(store.load(), /备份/);
  await assert.rejects(store.save({ author: "新设置" }), /备份/);
  assert.equal(await fs.readFile(file, "utf8"), "{bad");
  await Promise.all([store.reset(), store.save({ productName: "新项目" })]);
  assert.deepEqual(await store.load(), { productName: "新项目" });
  assert.deepEqual(await fs.readdir(dir), ["builder-settings.json"]);
});

test("超限导出保留旧备份且不会遗留临时文件", async (t) => {
  const dir = await temporaryDir(t);
  const file = path.join(dir, "saved.json");
  await fs.writeFile(file, "original");
  await assert.rejects(exportSettings(file, { author: "汉".repeat(350000) }), /1 MB/);
  assert.equal(await fs.readFile(file, "utf8"), "original");
  assert.deepEqual(await fs.readdir(dir), ["saved.json"]);
});

test("并发刷新只请求两个发布源，过期后断网可降级并恢复", async (t) => {
  const file = path.join(await temporaryDir(t), "runtime.json");
  let calls = 0;
  let offline = false;
  const getOptions = createRuntimeVersionService(file, async (url) => {
    calls++;
    if (offline) throw new Error("断网");
    return url.includes("nodejs.org") ? [{ version: "v24.0.0" }] : [
      { version: "44.0.0", chrome: "150.0.0.0", node: "24.0.0" },
    ];
  });
  const results = await Promise.all(Array.from({ length: 12 }, () => getOptions()));
  assert.equal(calls, 2);
  assert.ok(results.every((value) => value.source === "remote"));
  assert.equal((await getOptions()).source, "cache");
  assert.equal(calls, 2);
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  saved.updatedAt = "2000-01-01";
  await fs.writeFile(file, JSON.stringify(saved));
  offline = true;
  assert.equal((await getOptions()).source, "stale-cache");
  await fs.writeFile(file, "{");
  assert.equal((await getOptions()).source, "fallback");
  offline = false;
  assert.equal((await getOptions()).source, "remote");
});

test("同层优先 index.html，上一层普通页面仍高于下一层首页", async (t) => {
  const root = await temporaryDir(t);
  for (const dir of ["a", "b", "out"]) await fs.mkdir(path.join(root, dir));
  await fs.writeFile(path.join(root, "a", "help.html"), "");
  await fs.writeFile(path.join(root, "b", "Index.HTML"), "");
  assert.equal(await findFirstHtmlFile(root), path.join("b", "Index.HTML"));
  await fs.writeFile(path.join(root, "main.html"), "");
  assert.equal(await findFirstHtmlFile(root), "main.html");
});

test("项目清单单条文件规则与签名发行者可回填，空白覆盖保留原始配置", async (t) => {
  const root = await temporaryDir(t);
  const build = { files: "app/**", compression: "maximum", asar: { smartUnpack: false },
    nsis: { perMachine: true }, win: { signtoolOptions: { publisherName: "公司" } } };
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "demo", build }));
  const { defaults } = await inspectProjectDefaults(root);
  assert.equal(defaults.filesGlobs, "app/**");
  assert.equal(defaults.publisherName, "公司");
  const merged = mergeBuildConfig(build, buildTargetConfig({ asar: true, nsisOneClick: false }));
  assert.deepEqual(merged.asar, build.asar);
  assert.equal(merged.compression, "maximum");
  assert.deepEqual(merged.nsis, { perMachine: true, oneClick: false });
});

test("资源目标路径和规则类型在构建前校验，允许合法相对路径", () => {
  const form = { projectDir: ".", targetWindows: true };
  for (const to of ["../outside", "a/../b", "C:\\outside", "/outside", "\\\\host\\share", 12]) {
    assert.match(validateBuildForm({ ...form, extraResources: JSON.stringify({ to }) }), /相对路径/);
  }
  assert.match(validateBuildForm({ ...form, artifactName: "../escape.exe" }), /产物命名模板/);
  assert.throws(() => parseLineItems('{"filter":[false]}'), /filter/);
  assert.throws(() => parseLineItems('{"from":12}'), /from/);
  assert.throws(() => parseLineItems('{"__proto__":{}}'), /不支持/);
  assert.equal(validateBuildForm({ ...form, extraResources: '{"from":"src","to":"nested/media"}' }), "");
});

test("额外资源字符串共用包含与排除规则，并排除自定义输出", () => {
  const root = process.cwd();
  const items = parseLineItems(htmlResources("assets/**\n!assets/private/**", root, path.join(root, "custom")));
  assert.deepEqual(items[0].filter, ["assets/**", "!assets/private/**", "!custom/**"]);
});

test("纯 HTML 不追随越界链接，失败时仅回收当前工程", async (t) => {
  const root = await temporaryDir(t);
  const projectDir = path.join(root, "site");
  const temp = path.join(root, "temp");
  const other = path.join(root, "other");
  for (const dir of [projectDir, temp, other]) await fs.mkdir(dir);
  await fs.writeFile(path.join(projectDir, "index.html"), "");
  await fs.writeFile(path.join(other, "keep"), "ok");
  await fs.symlink(other, path.join(projectDir, "link"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(prepareWorkspaceForBuild({ projectDir }, () => {}, undefined, null, temp), /链接/);
  assert.equal(await fs.readFile(path.join(other, "keep"), "utf8"), "ok");
  assert.deepEqual(await fs.readdir(temp), []);
});

test("缓存清理保留配置和工具链，自定义输出不触碰默认 dist", async (t) => {
  const dir = await temporaryDir(t);
  const cache = configureLocalAppPaths({ setPath() {} }, dir);
  for (const root of Object.values(cache.paths)) await fs.writeFile(path.join(root, "file"), "data");
  const result = await clearLocalCaches(cache);
  assert.equal(result.removed, 7);
  assert.deepEqual(result.skipped, []);
  for (const root of [cache.paths.appUserData, cache.paths.toolchainRoot]) await fs.access(path.join(root, "file"));
  assert.deepEqual(await fs.readdir(cache.paths.builderTemp), []);
  assert.deepEqual(getPreBuildCleanupTargets(["--win", "-c.directories.output=other"], "win32", dir), []);
  await fs.writeFile(path.join(dir, "regular"), "data");
  await assert.rejects(validateBuildDirectories({ projectDir: dir, outputDir: "regular" }), /已经是文件/);
});

test("构建环境保留 Chromium 四段版本和 SemVer 元数据", () => {
  const form = { chromiumVersion: "152.0.7977.169", nodeVersion: "24.23.0+custom", electronVersion: "44.12.2" };
  const env = builderEnvironment({ paths: {} }, { mode: "electron-node" }, form, false, {}, () => {});
  assert.equal(env.CHROMIUM_VERSION, form.chromiumVersion);
  assert.equal(env.NODE_VERSION, form.nodeVersion);
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
});

test("分段日志正确拼接中文并遮蔽常见凭据，保留有限尾部", async () => {
  const lines = [];
  const result = await runCommandCapture(process.execPath, ["-e",
    'process.stdout.write("中文 https://a:secret@host/ token="); setTimeout(() => console.log("sensitive"), 20); process.stderr.write("x".repeat(1200000)+"结束")',
  ], { onLog: (line) => lines.push(line) });
  assert.equal(result.code, 0);
  assert.equal(result.stderr.length, 1024 * 1024);
  assert.ok(result.stderr.endsWith("结束"));
  assert.match(result.stdout, /中文 https:\/\/\*\*\*@host\/ token=\*\*\*/);
  assert.doesNotMatch(lines.join(""), /secret|sensitive/);
});

test("源码目录别名与输出真实路径共用排除规则，临时目录不可递归复制", async (t) => {
  const root = await temporaryDir(t);
  const source = path.join(root, "source");
  const alias = path.join(root, "alias");
  const temp = path.join(root, "temp");
  const outputDir = path.join(source, "old");
  await fs.mkdir(outputDir, { recursive: true });
  await fs.mkdir(temp);
  await fs.mkdir(path.join(source, "pages"));
  await fs.writeFile(path.join(outputDir, "index.html"), "旧版");
  await fs.writeFile(path.join(source, "pages", "home.html"), "当前");
  await fs.symlink(source, alias, process.platform === "win32" ? "junction" : "dir");
  const form = { projectDir: alias, outputDir };
  const prepared = await prepareWorkspaceForBuild(form, () => {}, undefined, null, temp);
  try {
    const config = JSON.parse(await fs.readFile(path.join(prepared.projectDir, "html-window.json"), "utf8"));
    assert.equal(config.htmlEntry, path.join("pages", "home.html"));
    assert.deepEqual(await fs.readdir(path.join(prepared.projectDir, "app-source")), ["pages"]);
  } finally { await prepared.cleanup(); }
  await assert.rejects(prepareWorkspaceForBuild(form, () => {}, undefined, null, source), /临时目录/);
});
