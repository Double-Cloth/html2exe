const fs = require("node:fs/promises");
const fssync = require("node:fs");
const path = require("node:path");
const { pathExists } = require("./files");

function defaultIcon(ext) {
  const file = "icon." + ext;
  const candidates = [
    path.join(__dirname, "../assets/images", file),
    path.join(__dirname, "../../assets/images", file),
  ];
  if (process.resourcesPath) {
    for (const root of ["app.asar.unpacked", "app", ""]) {
      candidates.push(path.join(process.resourcesPath, root, "src/assets/images", file));
    }
  }
  return candidates.find((candidate) => fssync.existsSync(candidate)) || "";
}

const defaults = {
  winIcon: defaultIcon("ico"),
  linuxIcon: defaultIcon("png"),
  macIcon: defaultIcon("icns"),
};

function sanitizeIconInput(iconPath) {
  const raw = String(iconPath || "").trim();
  if (!raw) {
    return "";
  }

  // 兼容手工粘贴时带引号的路径，例如 "D:\\icons\\app.ico"。
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1).trim();
  }

  return raw;
}

function resolveIconPathAgainstProject(iconPath, projectDir) {
  const cleaned = sanitizeIconInput(iconPath);
  if (!cleaned) {
    return "";
  }

  if (path.isAbsolute(cleaned)) {
    return cleaned;
  }

  if (projectDir) {
    return path.resolve(projectDir, cleaned);
  }

  return path.resolve(cleaned);
}

function isPngBuffer(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  );
}

function validateWindowsIcoBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error("ICO 文件过小或内容不完整。");
  }

  const reserved = buffer.readUInt16LE(0);
  const type = buffer.readUInt16LE(2);
  const count = buffer.readUInt16LE(4);
  if (reserved !== 0 || type !== 1 || count < 1) {
    throw new Error("ICO 文件头无效。");
  }

  const directoryEnd = 6 + count * 16;
  if (directoryEnd > buffer.length) {
    throw new Error("ICO 图像目录不完整。");
  }

  for (let index = 0; index < count; index += 1) {
    const entryOffset = 6 + index * 16;
    const imageSize = buffer.readUInt32LE(entryOffset + 8);
    const imageOffset = buffer.readUInt32LE(entryOffset + 12);
    if (imageSize < 1 || imageOffset < directoryEnd || imageOffset + imageSize > buffer.length) {
      throw new Error(`ICO 第 ${index + 1} 个图像条目无效。`);
    }
  }

  return count;
}

function createWindowsIcoBuffer(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("没有可写入 ICO 的 PNG 图像帧。");
  }

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);

  const entries = [];
  const images = [];
  let imageOffset = 6 + frames.length * 16;

  frames.forEach((frame, index) => {
    const size = Number(frame && frame.size);
    const png = frame && frame.png;
    if (!Number.isInteger(size) || size < 1 || size > 256 || !isPngBuffer(png)) {
      throw new Error(`第 ${index + 1} 个 ICO 图像帧无效。`);
    }

    const pngWidth = png.readUInt32BE(16);
    const pngHeight = png.readUInt32BE(20);
    if (pngWidth !== size || pngHeight !== size) {
      throw new Error(`第 ${index + 1} 个 ICO 图像帧尺寸应为 ${size}x${size}，实际为 ${pngWidth}x${pngHeight}。`);
    }

    const entry = Buffer.alloc(16);
    entry.writeUInt8(size === 256 ? 0 : size, 0);
    entry.writeUInt8(size === 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(imageOffset, 12);
    entries.push(entry);
    images.push(png);
    imageOffset += png.length;
  });

  const icoBuffer = Buffer.concat([header, ...entries, ...images]);
  validateWindowsIcoBuffer(icoBuffer);
  return icoBuffer;
}

function convertPngBufferToWindowsIco(buffer, nativeImage) {
  if (!isPngBuffer(buffer)) {
    throw new Error("文件内容不是有效的 PNG 图像。");
  }
  if (!nativeImage || typeof nativeImage.createFromBuffer !== "function") {
    throw new Error("当前 Electron 运行时不支持 PNG 图标转换，请改用有效的 .ico 文件。");
  }

  if (buffer.readUInt32BE(16) * buffer.readUInt32BE(20) > 4096 * 4096) {
    throw new Error("图像像素过多，请缩小至 4096 × 4096 以内。");
  }
  const sourceImage = nativeImage.createFromBuffer(buffer);
  if (!sourceImage || typeof sourceImage.isEmpty !== "function" || sourceImage.isEmpty()) {
    throw new Error("Electron 无法读取该 PNG 图像。");
  }

  const iconSizes = [16, 24, 32, 48, 64, 128, 256];
  const frames = iconSizes.map((size) => {
    const resized = sourceImage.resize({ width: size, height: size, quality: "best" });
    const png = resized.toPNG();
    return { size, png };
  });
  return createWindowsIcoBuffer(frames);
}

async function materializeIconPathForBuilder(iconPath, platformKey, projectDir = "", onLog = () => {}, { nativeImage, assetsDir } = {}) {
  const raw = sanitizeIconInput(iconPath);
  if (!raw) {
    return "";
  }

  const resolvedRaw = resolveIconPathAgainstProject(raw, projectDir);

  if (!(await pathExists(resolvedRaw))) {
    if (platformKey === "win") {
      throw new Error(`Windows 图标路径不存在，已停止构建以避免主程序回退为默认图标: ${resolvedRaw}`);
    }

    const defaultIcon = platformKey === "mac" ? defaults.macIcon : defaults.linuxIcon;
    if (defaultIcon) {
      onLog(
        `警告: ${platformKey} 图标路径不存在 (${resolvedRaw})，已回退到默认图标: ${defaultIcon}\n`
      );
      return defaultIcon;
    }

    onLog(`警告: ${platformKey} 图标路径不存在 (${resolvedRaw})，且默认图标也不可用，已跳过图标配置。\n`);
    return "";
  }

  const normalized = resolvedRaw.replace(/\\/g, "/").toLowerCase();
  let materializedPath = resolvedRaw;

  if (normalized.includes("/app.asar/")) {
    const ext = path.extname(resolvedRaw) || ".png";
    const iconCacheDir = assetsDir;
    try {
      await fs.mkdir(iconCacheDir, { recursive: true });

      const targetPath = path.join(iconCacheDir, `icon-${platformKey}${ext}`);
      await fs.copyFile(resolvedRaw, targetPath);
      onLog(`检测到 asar 内图标路径，已落地为临时文件: ${targetPath}\n`);
      materializedPath = targetPath;
    } catch (error) {
      const detail = error && error.message ? error.message : String(error || "未知错误");
      onLog(`警告: 无法从 asar 中提取 ${platformKey} 图标，已自动禁用该平台图标配置: ${detail}\n`);
      return "";
    }
  }

  if (platformKey === "win") {
    const ext = path.extname(materializedPath).toLowerCase();
    if ((await fs.stat(materializedPath)).size > 32 * 1024 * 1024) throw new Error("Windows 图标过大，请使用 32 MB 以内的图标。");
    const buffer = await fs.readFile(materializedPath);

    if (ext === ".ico") {
      try {
        const frameCount = validateWindowsIcoBuffer(buffer);
        onLog(`Windows ICO 校验通过（${frameCount} 个图像帧）: ${materializedPath}\n`);
      } catch (error) {
        throw new Error(`Windows 图标文件无效 (${materializedPath}): ${error.message}`);
      }
    } else if (isPngBuffer(buffer)) {
      try {
        const icoBuffer = convertPngBufferToWindowsIco(buffer, nativeImage);
        const iconCacheDir = assetsDir;
        await fs.mkdir(iconCacheDir, { recursive: true });
        const icoPath = path.join(iconCacheDir, "icon-win.ico");
        await fs.writeFile(icoPath, icoBuffer);
        onLog(`Windows 图标已转换为包含多尺寸帧的 ICO: ${icoPath}\n`);
        return icoPath;
      } catch (error) {
        throw new Error(`Windows PNG 图标转换失败 (${materializedPath}): ${error.message}`);
      }
    } else {
      throw new Error(`Windows 图标仅支持有效的 ICO 或 PNG 文件: ${materializedPath}`);
    }
  }

  return materializedPath;
}

async function materializeBuildIconsForExternalTools(config, projectDir, onLog = () => {}, platforms = ["win", "linux", "mac"], options) {
  for (const platform of platforms) {
    const target = config[platform];
    if (!target?.icon) continue;
    const icon = await materializeIconPathForBuilder(target.icon, platform, projectDir, onLog, options);
    if (!icon) {
      delete target.icon;
      continue;
    }
    target.icon = icon;
    onLog(`${platform} 图标最终路径: ${icon}\n`);
    if (platform === "win" && config.nsis) {
      for (const key of ["installerIcon", "uninstallerIcon", "installerHeaderIcon"]) config.nsis[key] ??= icon;
    }
  }
}

module.exports = {
  defaults, resolveIconPathAgainstProject, createWindowsIcoBuffer, validateWindowsIcoBuffer,
  materializeIconPathForBuilder, materializeBuildIconsForExternalTools,
};
