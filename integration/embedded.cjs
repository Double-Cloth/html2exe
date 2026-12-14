const fs = require("node:fs/promises");
const path = require("node:path");
const { executeBuild } = require("../src/main/build");
const { configureLocalAppPaths } = require("../src/main/cache");
const { inspectProjectDefaults } = require("../src/main/project");

// 在独立的 Electron 子进程运行，不修改测试进程的 PATH 或用户缓存。
async function run(root) {
  const cache = configureLocalAppPaths({ setPath() {} }, root);
  const projectDir = path.join(root, "project");
  await fs.mkdir(projectDir);
  await fs.writeFile(path.join(projectDir, "package.json"), JSON.stringify({
    name: "embedded-demo", version: "1.0.0", author: "Demo", description: "集成测试", main: "main.js",
    build: {
      electronVersion: process.versions.electron, electronDist: path.dirname(process.execPath),
      win: { signAndEditExecutable: false, target: "dir" }, npmRebuild: false,
    },
  }));
  await fs.writeFile(path.join(projectDir, "main.js"), "require('electron').app.quit();");
  const { defaults } = await inspectProjectDefaults(projectDir);
  const session = { cleanups: [], startMs: Date.now() };
  const form = { ...defaults, projectDir, targetWindows: true, arches: "x64" };
  try {
    await executeBuild(form, (line) => process.stdout.write(line), () => {}, session, { cache });
  } finally {
    for (const cleanup of session.cleanups.reverse()) await cleanup();
  }
}

run(process.argv[2]).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
