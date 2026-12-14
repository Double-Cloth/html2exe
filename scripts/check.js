const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { formFieldIds } = require("../src/config");
const { TOOLCHAIN_DEPENDENCIES, TOOLCHAIN_OVERRIDES } = require("./pack-toolchain");
const pkg = require("../package.json");
const root = path.resolve(__dirname, "..");

const files = ["main.js", "preload.js"];
for (const dir of ["src", "scripts", "test", "benchmark", "integration"]) {
  for (const item of fs.readdirSync(path.join(root, dir), { recursive: true })) {
    if (/\.(c?js)$/.test(item) && !item.split(path.sep).includes("node_modules")) files.push(path.join(dir, item));
  }
}
for (const file of files) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  new vm.Script(source, { filename: file });
}
for (const key of ["electron-builder", "rcedit"]) {
  assert.equal(pkg.devDependencies[key], TOOLCHAIN_DEPENDENCIES[key], key + " 版本不一致");
}
assert.deepEqual(pkg.overrides, TOOLCHAIN_OVERRIDES, "构建器依赖覆盖规则不一致");
const html = fs.readFileSync(path.join(root, "src/index.html"), "utf8");
const fields = [...html.matchAll(/<(?:input|select|textarea)\s+[^>]*?\bid="([^"]+)"/g)].map((match) => match[1]);
assert.deepEqual(fields.sort(), [...formFieldIds].sort(), "表单字段与共享配置不一致");
console.log(`已检查 ${files.length} 个脚本、${fields.length} 个配置字段和工具链版本。`);
