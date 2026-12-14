const fs = require("node:fs/promises");
const path = require("node:path");
const { writeFileAtomic } = require("./files");

const RUNTIME_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const ELECTRON_RELEASES_URL = "https://releases.electronjs.org/releases.json";
const NODE_RELEASES_URL = "https://nodejs.org/dist/index.json";
const APP_RELEASES_URL = "https://github.com/Double-Cloth/html2exe/releases";
const DEFAULT_RUNTIME_VERSION_OPTIONS = {
  electron: [
    { value: "44.12.2", label: "内置运行时" },
    { value: "44.3.0", label: "历史兼容版本" },
    { value: "43.6.0", label: "上一稳定主版本" },
    { value: "42.11.3", label: "维护版本" },
    { value: "41.10.7", label: "历史兼容版本" },
    { value: "40.10.6", label: "历史兼容版本" },
    { value: "39.8.10", label: "历史兼容版本" },
  ],
  chromium: [
    { value: "152.0.7977.169", label: "Electron 44.12.2 内置" },
    { value: "152.0.7977.78", label: "Electron 44.3.0 内置" },
    { value: "150.0.7871.250", label: "Electron 43.6.0 内置" },
    { value: "148.0.7778.280", label: "Electron 42.11.3 内置" },
    { value: "146.0.7680.216", label: "Electron 41.10.7 内置" },
    { value: "144.0.7559.236", label: "Electron 40.10.6 内置" },
    { value: "142.0.7444.265", label: "Electron 39.8.10 内置" },
  ],
  node: [
    { value: "26.8.1", label: "最新 Current" },
    { value: "24.23.0", label: "Electron 44.12.2 内置" },
    { value: "24.21.0", label: "LTS (Krypton)" },
    { value: "24.20.0", label: "Electron 44/43 内置" },
    { value: "24.19.0", label: "Electron 42 内置" },
    { value: "24.18.0", label: "Electron 41 内置" },
    { value: "24.15.0", label: "Electron 40 内置" },
    { value: "22.23.2", label: "Node.js 22 LTS (Jod)" },
    { value: "22.22.1", label: "Electron 39 内置" },
  ],
};

function compareNumericVersionsDescending(left, right) {
  const leftParts = String(left || "").split(".").map(Number);
  const rightParts = String(right || "").split(".").map(Number);
  const length = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < length; index += 1) {
    const difference = (rightParts[index] || 0) - (leftParts[index] || 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

function isStableThreePartVersion(value) {
  return /^\d+\.\d+\.\d+$/.test(String(value || "").trim());
}

function isChromiumVersion(value) {
  return /^\d+\.\d+\.\d+\.\d+$/.test(String(value || "").trim());
}

function cloneDefaultRuntimeVersionOptions() {
  return Object.fromEntries(
    Object.entries(DEFAULT_RUNTIME_VERSION_OPTIONS).map(([key, options]) => [
      key,
      options.map((option) => ({ ...option })),
    ])
  );
}

function createRuntimeVersionOptions(electronReleases, nodeReleases) {
  const latestElectronByMajor = new Map();

  (Array.isArray(electronReleases) ? electronReleases : []).forEach((release) => {
    const version = String(release && release.version ? release.version : "").trim();
    const chromium = String(release && (release.chrome || release.chromium) ? release.chrome || release.chromium : "").trim();
    const node = String(release && release.node ? release.node : "").replace(/^v/, "").trim();
    if (!isStableThreePartVersion(version) || !isChromiumVersion(chromium) || !isStableThreePartVersion(node)) {
      return;
    }

    const major = Number(version.split(".")[0]);
    const existing = latestElectronByMajor.get(major);
    if (!existing || compareNumericVersionsDescending(version, existing.version) < 0) {
      latestElectronByMajor.set(major, { version, chromium, node });
    }
  });

  const electronVersions = Array.from(latestElectronByMajor.values())
    .sort((left, right) => compareNumericVersionsDescending(left.version, right.version))
    .slice(0, 6);
  if (electronVersions.length === 0) {
    throw new Error("Electron 官方发布数据中没有可用的稳定版本。");
  }

  const electron = electronVersions.map((release, index) => ({
    value: release.version,
    label: index === 0 ? "最新稳定版" : index < 3 ? "当前维护版本" : "历史兼容版本",
  }));
  const chromium = electronVersions.map((release) => ({
    value: release.chromium,
    label: `Electron ${release.version} 内置`,
  }));

  const latestNodeByMajor = new Map();
  (Array.isArray(nodeReleases) ? nodeReleases : []).forEach((release) => {
    const version = String(release && release.version ? release.version : "").replace(/^v/, "").trim();
    if (!isStableThreePartVersion(version)) {
      return;
    }

    const major = Number(version.split(".")[0]);
    const existing = latestNodeByMajor.get(major);
    if (!existing || compareNumericVersionsDescending(version, existing.version) < 0) {
      latestNodeByMajor.set(major, {
        version,
        lts: release.lts || false,
      });
    }
  });

  const officialNodeVersions = Array.from(latestNodeByMajor.values()).sort((left, right) =>
    compareNumericVersionsDescending(left.version, right.version)
  );
  const latestNodeRelease = officialNodeVersions[0];
  const latestLtsVersions = officialNodeVersions.filter((release) => release.lts).slice(0, 2);
  if (!latestNodeRelease) {
    throw new Error("Node.js 官方发布数据中没有可用版本。");
  }

  const node = [];
  const nodeValues = new Set();
  const addNodeOption = (value, label) => {
    if (!isStableThreePartVersion(value) || nodeValues.has(value)) {
      return;
    }
    nodeValues.add(value);
    node.push({ value, label });
  };

  const latestNodeCodename =
    typeof latestNodeRelease.lts === "string" ? ` (${latestNodeRelease.lts})` : "";
  addNodeOption(
    latestNodeRelease.version,
    latestNodeRelease.lts ? `最新 LTS${latestNodeCodename}` : "最新 Current"
  );
  latestLtsVersions.forEach((release, index) => {
    const codename = typeof release.lts === "string" ? ` (${release.lts})` : "";
    addNodeOption(
      release.version,
      index === 0 ? `最新 LTS${codename}` : `Node.js ${release.version.split(".")[0]} LTS${codename}`
    );
  });

  const electronMajorsByNode = new Map();
  electronVersions.forEach((release) => {
    const majors = electronMajorsByNode.get(release.node) || [];
    majors.push(release.version.split(".")[0]);
    electronMajorsByNode.set(release.node, majors);
  });
  electronMajorsByNode.forEach((majors, version) => {
    addNodeOption(version, `Electron ${majors.join("/")} 内置`);
  });

  return { electron, chromium, node };
}

function normalizeCachedRuntimeVersionOptions(value) {
  if (!value || typeof value !== "object") {
    return null;
  }

  const options = {};
  for (const key of ["electron", "chromium", "node"]) {
    if (!Array.isArray(value[key]) || value[key].length === 0) {
      return null;
    }
    options[key] = value[key]
      .filter((option) => option && (key === "chromium" ? isChromiumVersion : isStableThreePartVersion)(option.value))
      .map((option) => ({
        value: String(option.value).trim(),
        label: String(option.label || ""),
      }));
    if (options[key].length === 0) {
      return null;
    }
  }
  return options;
}

function getNewAppRelease(release, currentVersion) {
  if (!release || release.draft || release.prerelease || typeof release.tag_name !== "string") {
    return null;
  }

  const tag = release.tag_name.trim();
  const latestVersion = tag.replace(/^v/i, "");
  const current = /^(\d+\.\d+\.\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(currentVersion);
  if (!isStableThreePartVersion(latestVersion) || !current ||
      ![latestVersion, current[1]].every((version) => version.split(".").every((part) => Number.isSafeInteger(Number(part))))) {
    return null;
  }

  const comparison = compareNumericVersionsDescending(latestVersion, current[1]);
  // 同一版本的正式版优先于预发布版，构建元数据不影响版本顺序。
  if (comparison > 0 || (comparison === 0 && !current[2])) {
    return null;
  }
  return { version: latestVersion, url: `${APP_RELEASES_URL}/tag/${encodeURIComponent(tag)}` };
}

function createRuntimeVersionService(cacheFile, fetchJsonWithTimeout) {
  let pending;
  async function readRuntimeVersionOptionsCache() {
    try {
      const parsed = JSON.parse(await fs.readFile(cacheFile, "utf-8"));
      const options = normalizeCachedRuntimeVersionOptions(parsed && parsed.options);
      const updatedAt = Date.parse(parsed && parsed.updatedAt ? parsed.updatedAt : "");
      if (!options || !Number.isFinite(updatedAt) || updatedAt > Date.now()) {
        return null;
      }
      return { options, updatedAt };
    } catch (error) {
      return null;
    }
  }

  async function writeRuntimeVersionOptionsCache(options) {
    await fs.mkdir(path.dirname(cacheFile), { recursive: true });
    const updatedAt = new Date().toISOString();
    await writeFileAtomic(
      cacheFile,
      JSON.stringify({ updatedAt, options }, null, 2)
    );
    return updatedAt;
  }

  async function refresh() {
    const cached = await readRuntimeVersionOptionsCache();
    if (cached && Date.now() - cached.updatedAt < RUNTIME_VERSION_CACHE_TTL_MS) {
      return {
        ...cached.options,
        source: "cache",
        updatedAt: new Date(cached.updatedAt).toISOString(),
      };
    }

    try {
      const releases = await Promise.allSettled([
        fetchJsonWithTimeout(ELECTRON_RELEASES_URL),
        fetchJsonWithTimeout(NODE_RELEASES_URL),
      ]);
      const options = createRuntimeVersionOptions(...releases.map((item) => item.value));
      let updatedAt = new Date().toISOString();
      try {
        updatedAt = await writeRuntimeVersionOptionsCache(options);
      } catch (error) {
        // 缓存写入失败不应阻止使用已经获取到的官方版本数据。
      }
      return { ...options, source: "remote", updatedAt };
    } catch (error) {
      if (cached) {
        return {
          ...cached.options,
          source: "stale-cache",
          updatedAt: new Date(cached.updatedAt).toISOString(),
        };
      }
      return {
        ...cloneDefaultRuntimeVersionOptions(),
        source: "fallback",
        updatedAt: null,
      };
    }
  }

  return function getRuntimeVersionOptions() {
    // 配置页重载与并发 IPC 共享同一次刷新，结束后由磁盘缓存控制有效期。
    pending ??= refresh().finally(() => { pending = null; });
    return pending;
  };
}

module.exports = { createRuntimeVersionService, createRuntimeVersionOptions, getNewAppRelease };
