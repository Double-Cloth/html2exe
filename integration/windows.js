const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { executeBuild } = require("../src/main/build");
const { configureLocalAppPaths } = require("../src/main/cache");
const { getDefaultFormSettings } = require("../src/main/project");
const { rmWithRetry } = require("../src/main/files");

const repo = path.resolve(__dirname, "..");

test("Windows x64 实际打包、同名目录保护、重复解压和资源核验", {
  skip: process.platform !== "win32" || process.arch !== "x64",
}, async (t) => {
  const cache = configureLocalAppPaths({ isPackaged: false, setPath() {} }, repo);
  const dir = await fs.mkdtemp(path.join(cache.paths.builderTemp, "smoke-"));
  t.after(() => rmWithRetry(dir, { recursive: true, force: true }));
  const projectDir = path.join(dir, "静态示例");
  const outputDir = path.join(dir, "release");
  const executableName = "smoke-demo";
  await fs.mkdir(path.join(projectDir, "assets"), { recursive: true });
  await fs.writeFile(path.join(projectDir, "index.html"), "<title>静态示例</title>");
  await fs.writeFile(path.join(projectDir, "assets", "info.txt"), "附加资源");
  await fs.writeFile(path.join(projectDir, "ignore.txt"), "不应打包");
  const form = {
    ...getDefaultFormSettings(), projectDir, outputDir, productName: "Smoke", executableName,
    targetWindows: true, arches: "x64", winTargets: "portable", compression: "store",
    asar: false, filesGlobs: "**/*\n!ignore.txt", extraResources: '{"from":"assets","to":"media"}',
  };
  const session = { cleanups: [], startMs: Date.now() };
  const statuses = [];
  try {
    const result = await executeBuild(form, (line) => process.stdout.write(line), (status) => statuses.push(status), session, { cache });
    assert.equal(result.success, true);
    assert.equal(statuses.at(-1).state, "success");
  } finally {
    for (const cleanup of session.cleanups.reverse()) await cleanup();
  }

  const bundle = (await fs.readdir(outputDir)).find((file) => file.endsWith(".exe"));
  assert.ok(bundle);
  const unpack = () => {
    const result = spawnSync(path.join(outputDir, bundle), ["/S"], { cwd: outputDir, windowsHide: true, timeout: 90000 });
    if (result.error) throw result.error;
    return result.status;
  };
  const dest = path.join(outputDir, executableName);
  await fs.mkdir(dest);
  await fs.writeFile(path.join(dest, "keep.txt"), "保留");
  assert.equal(unpack(), 1);
  assert.equal(await fs.readFile(path.join(dest, "keep.txt"), "utf8"), "保留");
  await fs.rename(dest, path.join(dir, "保留目录"));

  for (let i = 0; i < 2; i++) {
    assert.equal(unpack(), 0);
    await fs.access(path.join(dest, ".html2exe.ini"));
    await fs.access(path.join(dest, executableName + ".exe"));
    const resources = path.join(dest, "resources");
    await fs.access(path.join(resources, "app", "app-source", "index.html"));
    await assert.rejects(fs.access(path.join(resources, "app", "app-source", "ignore.txt")), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(resources, "media", "info.txt"), "utf8"), "附加资源");
  }
});

test("无系统 Node 和 npm 时使用 Electron 完成安装、依赖收集和归档", {
  skip: process.platform !== "win32" || process.arch !== "x64",
}, async (t) => {
  const cache = configureLocalAppPaths({ setPath() {} }, repo);
  const root = await fs.mkdtemp(path.join(cache.paths.builderTemp, "embedded-"));
  t.after(() => rmWithRetry(root, { recursive: true, force: true }));
  const system = path.join(process.env.SystemRoot, "System32");
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ASAR: "1" };
  for (const key of Object.keys(env)) {
    if (["path", "npm_execpath", "npm_node_execpath"].includes(key.toLowerCase())) delete env[key];
  }
  env.PATH = [system, path.join(system, "WindowsPowerShell", "v1.0")].join(path.delimiter);
  const child = spawnSync(require("electron"), [path.join(__dirname, "embedded.cjs"), root], {
    cwd: root, env, windowsHide: true, timeout: 120000, encoding: "utf8",
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /electron-node electron-builder/);
  assert.match(child.stdout, /npm-cli\.js/);
  await fs.access(path.join(root, "project", "package-lock.json"));
  await fs.access(path.join(root, "project", "release", "win-unpacked", "resources", "app.asar"));
});
