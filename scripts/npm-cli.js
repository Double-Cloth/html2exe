const fs = require("node:fs");
const path = require("node:path");

function isCli(file) {
  if (!file || path.basename(file) !== "npm-cli.js") return false;
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function resolveNpmCli(options = {}) {
  const env = options.env || process.env;
  const executable = options.execPath || process.execPath;
  for (const cli of [options.bundledCli, env.npm_execpath]) {
    if (isCli(cli)) return cli;
  }
  const searchDirs = new Set([path.dirname(executable), ...(env.PATH || env.Path || "").split(path.delimiter)]);
  for (const dir of searchDirs) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const relative of ["node_modules/npm/bin/npm-cli.js", "npm/bin/npm-cli.js"]) {
      const cli = path.join(dir, relative);
      if (isCli(cli)) return cli;
    }
    if (process.platform !== "win32") {
      // Unix 的 npm 通常是指向包内 CLI 的符号链接。
      try {
        const cli = fs.realpathSync(path.join(dir, "npm"));
        if (isCli(cli)) return cli;
      } catch { continue; }
    }
  }
  return "";
}

module.exports = { resolveNpmCli };
