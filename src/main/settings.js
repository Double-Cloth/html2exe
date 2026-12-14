const fs = require("node:fs/promises");
const path = require("node:path");
const { normalizeSettingsRecord } = require("../config");
const { writeFileAtomic } = require("./files");

const SETTINGS_FILE_NAME = "builder-settings.json";
const SETTINGS_EXPORT_FORMAT = "html2exe.settings";
const SETTINGS_EXPORT_VERSION = 1;
const SETTINGS_IMPORT_MAX_BYTES = 1024 * 1024;

function checkSize(bytes) {
  if (bytes > SETTINGS_IMPORT_MAX_BYTES) throw new Error("配置文件过大，最大支持 1 MB。");
}

async function readConfigFile(file) {
  const handle = await fs.open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("请选择配置文件。");
    checkSize(stat.size);
    const content = await handle.readFile("utf8");
    checkSize(Buffer.byteLength(content));
    return content.replace(/^\uFEFF/, "");
  } finally {
    await handle.close();
  }
}

function createSettingsExport(settings) {
  return {
    format: SETTINGS_EXPORT_FORMAT,
    version: SETTINGS_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    settings: normalizeSettingsRecord(settings),
  };
}

function parseSettingsExport(content) {
  checkSize(Buffer.byteLength(content));

  let parsed;
  try {
    parsed = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error("配置文件不是有效的 JSON。");
  }

  if (parsed && parsed.format === SETTINGS_EXPORT_FORMAT) {
    if (parsed.version !== SETTINGS_EXPORT_VERSION) {
      throw new Error(`不支持的配置文件版本：${parsed.version ?? "未知"}。`);
    }
    return normalizeSettingsRecord(parsed.settings);
  }

  return normalizeSettingsRecord(parsed);
}

async function exportSettings(file, settings) {
  const content = JSON.stringify(createSettingsExport(settings), null, 2);
  checkSize(Buffer.byteLength(content));
  await writeFileAtomic(file, content);
}

function createSettingsStore(userData) {
  const file = path.join(userData, SETTINGS_FILE_NAME);
  let queue = Promise.resolve();

  async function read() {
    try {
      return normalizeSettingsRecord(JSON.parse(await readConfigFile(file)));
    } catch (error) {
      if (error.code === "ENOENT") return {};
      throw new Error(`无法读取本地配置，请备份后修复或重置 ${file}（${error.message}）`, { cause: error });
    }
  }

  function enqueue(operation) {
    const result = queue.then(operation);
    // 单次失败返回给调用者，后续任务仍可执行，包括显式重置损坏的配置。
    queue = result.catch(() => {});
    return result;
  }

  return {
    load: () => enqueue(read),
    reset: () => enqueue(() => fs.rm(file, { force: true })),
    save: (patch) => enqueue(async () => {
      const settings = { ...await read(), ...normalizeSettingsRecord(patch) };
      const content = JSON.stringify(settings, null, 2);
      checkSize(Buffer.byteLength(content));
      await fs.mkdir(userData, { recursive: true });
      await writeFileAtomic(file, content);
    }),
  };
}

module.exports = { createSettingsStore, exportSettings, readConfigFile, parseSettingsExport, createSettingsExport };
