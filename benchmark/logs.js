const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// 每 50 条日志模拟一次屏幕刷新，统计 JS 用时和 DOM 写入次数，不模拟浏览器布局耗时。
const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));
const renderer = new vm.Script(fs.readFileSync(path.join(root, "src", "renderer.js"), "utf8"));
const lines = Array.from({ length: 3000 }, (_, i) => "x".repeat(180) + "#" + i);

function measure() {
  let writes = 0;
  let content = "等待开始...";
  const output = {
    classList: { add() {}, remove() {} },
    get textContent() { return content; },
    set textContent(value) { content = value; writes++; },
    scrollHeight: 100,
  };
  const frames = [];
  const window = {
    builderConfig: require("../src/config"),
    requestAnimationFrame: (fn) => frames.push(fn),
    builderApi: { loadSettings: async () => ({}), onLog() {}, onStatus() {} },
  };
  const document = {
    getElementById: (id) => id === "logOutput" ? output : null,
    querySelectorAll: () => [], addEventListener() {},
  };
  const context = vm.createContext({ window, document, console, setTimeout, clearTimeout });
  renderer.runInContext(context);
  const start = performance.now();
  for (let index = 0; index < lines.length; index++) {
    context.appendLog(lines[index]);
    if ((index + 1) % 50 === 0) frames.splice(0).forEach((fn) => fn());
  }
  const ms = performance.now() - start;
  assert.ok(content.endsWith("#2999\n"));
  assert.equal(content.length, 512 * 1024);
  return { writes, ms };
}

measure();
const samples = Array.from({ length: 5 }, measure).sort((a, b) => a.ms - b.ms);
console.log(JSON.stringify({ node: process.version, lines: lines.length, median: samples[2], samples }));
