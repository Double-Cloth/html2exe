const { formFieldIds } = window.builderConfig;

const dom = Object.fromEntries([
  "goOutputPageBtn", "goConfigPageBtn", "buildBtn", "cancelBuildBtn", "saveConfigBtn", "importConfigBtn",
  "exportConfigBtn", "resetConfigBtn", "clearCacheBtn", "loadProjectDefaultsBtn", "appVersion", "runtimeVersionsHint",
  "clearLogBtn", "pickProjectBtn", "pickOutputBtn", "pickWinIconBtn", "pickLinuxIconBtn", "pickMacIconBtn",
  "buildPreset", "applyPresetBtn", "presetHint", "chooseHostPlatformBtn", "chooseAllPlatformsBtn",
  "targetWindows", "targetLinux", "targetMac", "winTargets", "linuxTargets", "macTargets", "winPortable",
  "logOutput", "overallStatus", "buildSteps", "actionFeedback",
].map((id) => [id, document.getElementById(id)]));

function replaceRuntimeVersionOptions(datalistId, options) {
  const datalist = document.getElementById(datalistId);
  if (!datalist || !Array.isArray(options) || options.length === 0) {
    return false;
  }

  datalist.innerHTML = "";
  options.forEach((item) => {
    if (!item || typeof item.value !== "string" || !item.value.trim()) {
      return;
    }
    const option = document.createElement("option");
    option.value = item.value.trim();
    option.label = typeof item.label === "string" ? item.label : "";
    datalist.appendChild(option);
  });
  return true;
}

function applyRuntimeVersionOptions(payload) {
  if (!payload || typeof payload !== "object") {
    return false;
  }

  const updated = [
    replaceRuntimeVersionOptions("electronVersionOptions", payload.electron),
    replaceRuntimeVersionOptions("chromiumVersionOptions", payload.chromium),
    replaceRuntimeVersionOptions("nodeVersionOptions", payload.node),
  ].some(Boolean);

  if (dom.runtimeVersionsHint) {
    const updatedAt = payload.updatedAt ? new Date(payload.updatedAt).toLocaleString("zh-CN") : "";
    if (payload.source === "remote") {
      dom.runtimeVersionsHint.textContent = `版本候选已从官方源自动更新${updatedAt ? `（${updatedAt}）` : ""}。`;
    } else if (payload.source === "cache") {
      dom.runtimeVersionsHint.textContent = `版本候选来自自动更新缓存${updatedAt ? `（${updatedAt}）` : ""}。`;
    } else if (payload.source === "stale-cache") {
      dom.runtimeVersionsHint.textContent = `当前无法连接官方源，已使用最近缓存${updatedAt ? `（${updatedAt}）` : ""}。`;
    } else {
      dom.runtimeVersionsHint.textContent = "当前无法连接官方源，已使用内置版本候选。";
    }
  }
  return updated;
}

async function refreshRuntimeVersionOptions() {
  if (typeof window.builderApi.getRuntimeVersionOptions !== "function") {
    return;
  }
  const options = await window.builderApi.getRuntimeVersionOptions();
  applyRuntimeVersionOptions(options);
}

const releaseValues = {
  compression: "normal", arches: "x64", asar: true, npmRebuild: true,
  targetWindows: true, targetLinux: false, targetMac: false,
  winTargets: "nsis", winPortable: false, linuxTargets: "AppImage", macTargets: "dmg",
};

const BUILD_PRESETS = {
  release: {
    label: "发布推荐", hint: "平衡构建速度、兼容性与产物质量，适合多数正式发布场景。",
    values: releaseValues,
  },
  quick: {
    label: "快速验证", hint: "优先缩短打包耗时，适合开发测试和冒烟验证。",
    values: { ...releaseValues, compression: "store", npmRebuild: false, winTargets: "portable", winPortable: true },
  },
  compact: {
    label: "体积优先", hint: "尽量减小包体积，适合对分发大小敏感的场景。",
    values: { ...releaseValues, compression: "maximum" },
  },
  cross: {
    label: "跨平台分发", hint: "一次生成多平台目标，适合内部测试与统一验收。",
    values: {
      ...releaseValues, arches: "x64, arm64", targetLinux: true, targetMac: true,
      winTargets: "nsis, zip", linuxTargets: "AppImage, deb", macTargets: "dmg, zip",
    },
  },
};

let isBuilding = false;
let actionFeedbackTimer = null;

const logLimit = 512 * 1024;
const logClock = new Intl.DateTimeFormat("zh-CN", { hour12: false, timeStyle: "medium" });
let queuedLog = "";
let logScheduled = false;
let logKind = "";
let logLength = 0;

function flushLog() {
  logScheduled = false;
  const output = dom.logOutput;
  if (!output || !queuedLog) return;
  const follow = !logLength || output.scrollHeight - output.clientHeight - output.scrollTop < 24;
  if (!logLength) output.textContent = queuedLog;
  else if (output.append) {
    output.append(queuedLog);
    let excess = logLength + queuedLog.length - logLimit;
    while (excess > 0) {
      const node = output.firstChild;
      if (node.length > excess) {
        node.deleteData(0, excess);
        break;
      }
      excess -= node.length;
      node.remove();
    }
  } else {
    output.textContent = (output.textContent + queuedLog).slice(-logLimit);
  }
  logLength = Math.min(logLimit, logLength + queuedLog.length);
  queuedLog = "";
  if (logKind) {
    output.classList.toggle("status-error", logKind === "error");
    output.classList.toggle("status-ok", logKind === "ok");
    logKind = "";
  }
  if (follow) output.scrollTop = output.scrollHeight;
}

function clearLog() {
  queuedLog = "";
  logKind = "";
  logLength = 0;
  dom.logOutput.textContent = "等待开始...";
  dom.logOutput.classList.remove("status-error", "status-ok");
  setActionFeedback("日志已清空。", "success", 1400);
}

const stepDefaults = {
  prepare: "等待开始",
  "temp-project": "按需执行",
  install: "等待开始",
  package: "等待开始",
  artifact: "等待开始",
  complete: "等待开始",
};

const motionPreference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
const interfaceAnimations = new Map();

function animateInterface(element, keyframes, duration = 220) {
  if (!element?.animate) return;
  interfaceAnimations.get(element)?.cancel();
  interfaceAnimations.delete(element);
  if (motionPreference?.matches || document.hidden) return;
  const animation = element.animate(keyframes, {
    duration,
    easing: "cubic-bezier(0.16, 1, 0.3, 1)",
  });
  interfaceAnimations.set(element, animation);
  const release = () => {
    if (interfaceAnimations.get(element) === animation) interfaceAnimations.delete(element);
  };
  animation.onfinish = release;
  animation.oncancel = release;
}

function cancelInterfaceAnimations() {
  interfaceAnimations.forEach((animation) => animation.cancel());
  interfaceAnimations.clear();
}

motionPreference?.addEventListener("change", cancelInterfaceAnimations);

function setActionFeedback(text, level = "pending", autoClearMs = 0) {
  if (!dom.actionFeedback) {
    return;
  }

  if (actionFeedbackTimer) {
    clearTimeout(actionFeedbackTimer);
    actionFeedbackTimer = null;
  }

  dom.actionFeedback.classList.remove("pending", "success", "error");
  if (["pending", "success", "error"].includes(level)) {
    dom.actionFeedback.classList.add(level);
  }
  const changed = dom.actionFeedback.textContent !== text;
  dom.actionFeedback.textContent = text;
  if (changed) animateInterface(dom.actionFeedback, [{ opacity: 0.4 }, { opacity: 1 }], 180);

  // 错误信息保留到下一次操作，避免用户尚未看清就被自动清除。
  if (autoClearMs > 0 && level !== "error") {
    actionFeedbackTimer = setTimeout(() => {
      dom.actionFeedback.classList.remove("pending", "success", "error");
      dom.actionFeedback.textContent = "";
      actionFeedbackTimer = null;
    }, autoClearMs);
  }
}

function setButtonBusy(button, busy, busyText, idleText) {
  if (!button) {
    return;
  }
  if (!("idleHtml" in button.dataset)) {
    button.dataset.idleHtml = button.innerHTML;
    button.dataset.idleText = idleText || button.textContent;
  }
  if (busy) {
    button.classList.add("is-busy");
    button.disabled = true;
    button.textContent = busyText;
    return;
  }

  button.classList.remove("is-busy");
  button.disabled = false;
  if (button.dataset.idleHtml) {
    button.innerHTML = button.dataset.idleHtml;
  } else {
    button.textContent = button.dataset.idleText;
  }
}

function appendLog(line, kind = "normal") {
  if (!dom.logOutput) return;
  const text = String(line ?? "");
  queuedLog = (queuedLog + `[${logClock.format()}] ${text}${text.endsWith("\n") ? "" : "\n"}`).slice(-logLimit);
  if (kind !== "normal") logKind = kind;
  // 隐藏窗口暂停动画帧时，待刷新的内容仍受同一上限约束。
  if (logScheduled) return;
  logScheduled = true;
  if (window.requestAnimationFrame) window.requestAnimationFrame(flushLog);
  else flushLog();
}

function setOverallStatus(state, text) {
  if (!dom.overallStatus) {
    return;
  }
  const changed = dom.overallStatus.className !== `overall-status ${state}`;
  dom.overallStatus.className = `overall-status ${state}`;
  dom.overallStatus.textContent = text;
  if (changed) animateInterface(dom.overallStatus, [{ opacity: 0.4 }, { opacity: 1 }], 180);
}

function resetProgressView() {
  setOverallStatus("idle", "待命");
  if (!dom.buildSteps) {
    return;
  }
  dom.buildSteps.querySelectorAll(".step-item").forEach((item) => {
    item.classList.remove("running", "done", "failed");
    const stepKey = item.dataset.step;
    const detail = item.querySelector(".detail");
    if (detail) {
      detail.textContent = stepDefaults[stepKey] || "等待开始";
    }
  });
}

function updateStepView(step, state, text) {
  if (!dom.buildSteps) {
    return;
  }
  const row = dom.buildSteps.querySelector(`.step-item[data-step="${step}"]`);
  if (!row) {
    return;
  }

  row.classList.remove("running", "done", "failed");
  if (state === "running") {
    row.classList.add("running");
  } else if (state === "done") {
    row.classList.add("done");
  } else if (state === "failed") {
    row.classList.add("failed");
  }

  const detail = row.querySelector(".detail");
  if (detail && text) {
    detail.textContent = text;
  }
}

function applyStatusPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return;
  }

  if (payload.type === "overall") {
    const map = {
      running: "构建进行中",
      success: "构建成功",
      failed: "构建失败",
      canceled: "构建已取消",
      idle: "待命",
    };
    if (payload.state === "failed" || payload.state === "canceled") {
      dom.buildSteps?.querySelectorAll(".step-item.running").forEach((item) => {
        updateStepView(item.dataset.step, "failed", payload.state === "canceled" ? "已取消" : "已中止");
      });
    }
    setOverallStatus(payload.state || "idle", payload.text || map[payload.state] || "待命");
    return;
  }

  if (payload.type === "step") {
    updateStepView(payload.step, payload.state, payload.text);
  }
}

function gatherFormState() {
  const payload = {};
  for (const id of formFieldIds) {
    const el = document.getElementById(id);
    if (!el) {
      continue;
    }
    if (el.type === "checkbox") {
      payload[id] = el.checked;
    } else {
      payload[id] = el.value.trim();
    }
  }
  return payload;
}

function applyStateToForm(state) {
  if (!state || typeof state !== "object") {
    return;
  }
  for (const id of formFieldIds) {
    const el = document.getElementById(id);
    if (!el || !(id in state)) {
      continue;
    }
    if (el.type === "checkbox") {
      el.checked = Boolean(state[id]);
    } else {
      setFieldValue(el, state[id]);
    }
  }

  syncTargetDependentControls();
  setPresetHint((state && state.buildPreset) || "release");
}

function setFieldValue(el, value) {
  const text = String(value ?? "");
  // 导入配置或读取清单时，保留下拉框尚未列出的合法组合。
  if (el.tagName === "SELECT" && !Array.from(el.options).some((option) => option.value === text)) {
    const option = document.createElement("option");
    option.value = text;
    option.textContent = text || "使用项目默认值";
    el.appendChild(option);
  }
  el.value = text;
}

function resetFormToDefaults(overrides = {}) {
  for (const id of formFieldIds) {
    const el = document.getElementById(id);
    if (!el) {
      continue;
    }

    if (el.type === "checkbox") {
      el.checked = Boolean(el.defaultChecked);
    } else {
      el.value = el.tagName === "SELECT"
        ? (Array.from(el.options).find((option) => option.defaultSelected) || el.options[0])?.value || ""
        : el.defaultValue ?? "";
    }
  }

  applyBuildPreset("release", "initial");
  applyStateToForm(overrides);
}

function applyDefaultsToForm(defaults) {
  if (!defaults || typeof defaults !== "object") {
    return;
  }

  const configFieldSet = new Set(formFieldIds);

  Object.entries(defaults).forEach(([key, value]) => {
    if (!configFieldSet.has(key)) {
      return;
    }
    const el = document.getElementById(key);
    if (!el) {
      return;
    }

    if (el.type === "checkbox") {
      if (typeof value === "boolean") {
        el.checked = value;
      }
      return;
    }

    const current = el.value.trim();
    if (!current && value) {
      setFieldValue(el, value);
    }
  });

  syncTargetDependentControls();
}

function getCurrentHostTargetKey() {
  const platform = (navigator.platform || "").toLowerCase();
  if (platform.includes("mac")) {
    return "targetMac";
  }
  if (platform.includes("linux")) {
    return "targetLinux";
  }
  return "targetWindows";
}

function setPresetHint(presetKey) {
  if (!dom.presetHint) {
    return;
  }
  const preset = Object.hasOwn(BUILD_PRESETS, presetKey) ? BUILD_PRESETS[presetKey] : BUILD_PRESETS.release;
  dom.presetHint.textContent = preset.hint;
}

function syncTargetDependentControls() {
  const targetRows = [
    {
      checkedEl: dom.targetWindows,
      controls: [
        { el: dom.winTargets, disableWhenUnchecked: false },
        { el: dom.winPortable, disableWhenUnchecked: true },
      ],
    },
    {
      checkedEl: dom.targetLinux,
      controls: [{ el: dom.linuxTargets, disableWhenUnchecked: false }],
    },
    {
      checkedEl: dom.targetMac,
      controls: [{ el: dom.macTargets, disableWhenUnchecked: false }],
    },
  ];

  targetRows.forEach(({ checkedEl, controls }) => {
    if (!checkedEl) {
      return;
    }
    const enabled = checkedEl.checked;
    controls.forEach(({ el, disableWhenUnchecked }) => {
      if (!el) {
        return;
      }
      el.disabled = Boolean(disableWhenUnchecked && !enabled);
      el.classList.toggle("disabled-by-target", !enabled);
    });
  });
  window.customFormControls?.sync();
}

function applyBuildPreset(presetKey, source = "manual") {
  const preset = Object.hasOwn(BUILD_PRESETS, presetKey) ? BUILD_PRESETS[presetKey] : BUILD_PRESETS.release;
  const values = preset.values;

  Object.entries(values).forEach(([id, value]) => {
    const el = document.getElementById(id);
    if (!el) {
      return;
    }
    if (el.type === "checkbox") {
      el.checked = Boolean(value);
      return;
    }
    setFieldValue(el, value);
  });

  if (dom.buildPreset) {
    dom.buildPreset.value = presetKey;
  }
  syncTargetDependentControls();
  setPresetHint(presetKey);

  if (source === "manual") {
    setActionFeedback(`已应用「${preset.label}」参数预设。`, "success", 2200);
    appendLog(`已应用构建预设: ${preset.label}`, "ok");
  }
}

function validateBeforeBuild(payload) {
  try {
    return window.builderConfig.validateBuildForm(window.builderConfig.normalizeSettingsRecord(payload));
  } catch (error) { return error.message; }
}

let canCancel = false;
let projectRequest = 0;
let buildRequest = 0;

function setBuildBusy(busy, cancelable = false) {
  isBuilding = busy;
  canCancel = cancelable;
  if (dom.cancelBuildBtn) dom.cancelBuildBtn.disabled = !cancelable;
  if (dom.buildBtn) dom.buildBtn.disabled = busy;
  if (dom.goConfigPageBtn) dom.goConfigPageBtn.disabled = busy;
}

async function pickDirectory(targetInputId, picker) {
  const dir = await picker();
  if (!dir) {
    return;
  }
  const input = document.getElementById(targetInputId);
  input.value = dir;
  return dir;
}

async function loadProjectDefaults() {
  const request = ++projectRequest;
  const projectInput = document.getElementById("projectDir");
  const projectDir = projectInput ? projectInput.value.trim() : "";
  if (!projectDir) {
    setActionFeedback("读取项目信息前，请先选择项目目录。", "error", 2200);
    appendLog("请先选择项目目录，再读取项目信息。", "error");
    return;
  }

  setButtonBusy(dom.loadProjectDefaultsBtn, true, "读取中...", "读取项目信息");
  setActionFeedback("正在读取目标项目默认配置...", "pending");
  try {
    const result = await window.builderApi.inspectProject(projectDir);
    if (request !== projectRequest) return;
    if (projectInput.value.trim() !== projectDir) {
      setActionFeedback("目录已更改，请重新读取项目信息。", "pending");
      return;
    }
    if (!result?.success) {
      setActionFeedback(result?.error || "读取项目信息失败。", "error", 2600);
      appendLog(result?.error || "读取项目配置失败。", "error");
      return;
    }

    applyDefaultsToForm(result.defaults);
    if (result.mode === "html-only") {
      setActionFeedback("已识别为纯 HTML 项目，将自动补全 Electron 打包结构。", "success", 2600);
      appendLog(
        `目录中检测到 HTML 入口 (${result.htmlEntry})，将按纯 HTML 自动补全方式打包。`,
        "ok"
      );
    } else {
      setActionFeedback("项目默认配置已读取并填充。", "success", 2200);
      appendLog("已按项目 package.json / build 自动填充空白字段。", "ok");
    }
  } finally {
    if (request === projectRequest) setButtonBusy(dom.loadProjectDefaultsBtn, false);
  }
}

async function pickIcon(targetInputId, allowedExt) {
  const icon = await window.builderApi.pickIconFile(allowedExt);
  if (!icon) {
    return;
  }
  const target = document.getElementById(targetInputId);
  if (target) {
    target.value = icon;
  }
}

async function saveConfig() {
  const payload = gatherFormState();
  setButtonBusy(dom.saveConfigBtn, true, "保存中...", "保存配置");
  setActionFeedback("正在保存配置...", "pending");
  try {
    const result = await window.builderApi.saveSettings(payload);
    if (!result?.success) throw new Error(result?.error || "保存配置失败。");
    setActionFeedback("配置已保存。", "success", 1800);
    appendLog("配置已保存。", "ok");
  } finally {
    setButtonBusy(dom.saveConfigBtn, false);
  }
}

async function exportConfig() {
  setButtonBusy(dom.exportConfigBtn, true, "导出中...", "导出配置");
  setActionFeedback("正在导出当前配置...", "pending");
  try {
    const result = await window.builderApi.exportSettings(gatherFormState());
    if (result?.canceled) {
      setActionFeedback("已取消导出。", "pending", 1500);
      return;
    }
    if (!result?.success) {
      const message = result?.error || "导出配置失败。";
      setActionFeedback(message, "error", 2800);
      appendLog(message, "error");
      return;
    }

    setActionFeedback("配置已导出。", "success", 2000);
    appendLog(`配置已导出到: ${result.filePath}`, "ok");
  } finally {
    setButtonBusy(dom.exportConfigBtn, false);
  }
}

async function importConfig() {
  setButtonBusy(dom.importConfigBtn, true, "导入中...", "导入配置");
  setActionFeedback("正在选择并读取配置文件...", "pending");
  try {
    const result = await window.builderApi.importSettings();
    if (result?.canceled) {
      setActionFeedback("已取消导入。", "pending", 1500);
      return;
    }
    if (!result?.success) {
      const message = result?.error || "导入配置失败。";
      setActionFeedback(message, "error", 3000);
      appendLog(message, "error");
      return;
    }

    const previous = gatherFormState();
    try {
      resetFormToDefaults({ ...result.defaults, ...result.settings });
      const saveResult = await window.builderApi.saveSettings(gatherFormState());
      if (!saveResult?.success) throw new Error(saveResult?.error || "保存到本地失败。");
    } catch (error) {
      applyStateToForm(previous);
      throw error;
    }

    setActionFeedback("配置已导入并应用。", "success", 2200);
    appendLog(`配置已从文件导入: ${result.filePath}`, "ok");
  } finally {
    setButtonBusy(dom.importConfigBtn, false);
  }
}

async function resetConfig() {
  const confirmed = window.confirm("确定要重置全部配置吗？当前未导出的设置将无法恢复。");
  if (!confirmed) {
    return;
  }

  setButtonBusy(dom.resetConfigBtn, true, "重置中...", "重置配置");
  setActionFeedback("正在重置配置...", "pending");
  try {
    const result = await window.builderApi.resetSettings();
    if (!result?.success) {
      const message = result?.error || "重置配置失败。";
      setActionFeedback(message, "error", 2800);
      appendLog(message, "error");
      return;
    }

    resetFormToDefaults(result.settings);
    setActionFeedback("配置已恢复为默认值。", "success", 2200);
    appendLog("配置已重置为默认值。", "ok");
  } finally {
    setButtonBusy(dom.resetConfigBtn, false);
  }
}

async function saveRuntimeOverridesSnapshot() {
  const result = await window.builderApi.saveSettings(gatherFormState());
  if (!result?.success) throw new Error(result?.error || "运行时配置自动保存失败。");
}

async function clearRuntimeOverridesIfNeeded(payload) {
  if (!payload || !payload.clearRuntimeOverridesAfterBuild) {
    return;
  }

  const saveResult = await window.builderApi.saveSettings({
    electronVersion: "", chromiumVersion: "", nodeVersion: "",
  });
  if (saveResult?.success) {
    appendLog("已按开关设置自动清空高级版本字段。", "ok");
  } else {
    appendLog("自动清空高级版本字段失败，请手动检查配置。", "error");
  }
}

async function runBuild() {
  if (isBuilding) {
    setActionFeedback("已有打包任务在运行，请稍后或先取消。", "error", 2200);
    appendLog("已有任务在运行，请先取消或等待完成。", "error");
    return;
  }

  // 在首次异步读取之前锁定按钮，避免快速连击启动多个 IPC 请求。
  buildRequest++;
  setBuildBusy(true);
  let payload;
  let buildAttempted = false;
  try {
    payload = await window.builderApi.loadSettings();
    resetProgressView();
    const invalidMessage = validateBeforeBuild(payload);
    if (invalidMessage) {
      setOverallStatus("failed", "配置有误");
      updateStepView("prepare", "failed", invalidMessage);
      setActionFeedback(invalidMessage, "error", 2800);
      appendLog(invalidMessage, "error");
      return;
    }

    setActionFeedback("已开始打包，请关注下方构建进度与日志。", "pending");
    setButtonBusy(dom.buildBtn, true, "打包中...", "开始打包");
    appendLog("准备开始打包...\n");
    setOverallStatus("running", "构建进行中");
    setBuildBusy(true, true);
    buildAttempted = true;
    const result = await window.builderApi.runBuild(payload);
    if (result?.success && result?.result?.success) {
      const sec = Math.round((result.result.durationMs || 0) / 1000);
      setActionFeedback(`打包完成，用时 ${sec} 秒。`, "success", 3200);
      appendLog(`打包完成，用时 ${sec} 秒。`, "ok");
      setOverallStatus("success", "构建成功");
    } else if (result?.result?.canceled) {
      setActionFeedback("打包已取消。", "error", 2800);
      appendLog("打包已取消。", "error");
      setOverallStatus("canceled", "构建已取消");
    } else {
      setActionFeedback(result?.error || "打包失败。", "error", 3200);
      appendLog(result?.error || "打包失败。", "error");
      setOverallStatus("failed", "构建失败");
    }
  } catch (error) {
    setActionFeedback(`打包异常: ${error.message}`, "error", 3200);
    appendLog(`打包异常: ${error.message}`, "error");
    setOverallStatus("failed", "构建失败");
  } finally {
    buildRequest++;
    setBuildBusy(true);
    try {
      if (buildAttempted) await clearRuntimeOverridesIfNeeded(payload);
    } catch (error) {
      appendLog(`自动清空高级版本字段异常: ${error.message}`, "error");
    }
    setButtonBusy(dom.buildBtn, false);
    setButtonBusy(dom.cancelBuildBtn, false);
    setBuildBusy(false);
  }
}

async function cancelBuild() {
  if (!canCancel) return;
  const request = buildRequest;
  setBuildBusy(true);
  setButtonBusy(dom.cancelBuildBtn, true, "取消中...", "取消构建");
  setActionFeedback("正在发送取消请求...", "pending");
  try {
    const result = await window.builderApi.cancelBuild();
    if (request !== buildRequest || !isBuilding) return;
    if (!result?.success) throw new Error(result?.error || "取消失败。");
    setActionFeedback("已发送取消请求，等待进程退出。", "pending");
  } catch (error) {
    if (request === buildRequest && isBuilding) {
      setBuildBusy(true, true);
      reportError("取消失败", error);
    }
  } finally {
    if (request === buildRequest) {
      setButtonBusy(dom.cancelBuildBtn, false);
      if (dom.cancelBuildBtn) dom.cancelBuildBtn.disabled = !canCancel;
    }
  }
}

async function clearCache() {
  setButtonBusy(dom.clearCacheBtn, true, "清理中...", "清理缓存");
  setActionFeedback("正在清理本地缓存目录...", "pending");
  try {
    const result = await window.builderApi.clearCache();
    if (result?.success) {
      const skippedList = Array.isArray(result.skipped) ? result.skipped : [];
      const message = skippedList.length
        ? `已清理 ${result.removed} 个目录，跳过 ${skippedList.length} 项。请关闭占用文件的程序后重试。首项为 ${skippedList[0].path}`
        : "缓存清理完成。";
      setActionFeedback(message, skippedList.length ? "error" : "success", 2200);
    } else {
      setActionFeedback(result?.error || "清理缓存失败。", "error", 2600);
      appendLog(result?.error || "清理缓存失败。", "error");
    }
  } finally {
    setButtonBusy(dom.clearCacheBtn, false);
  }
}

function reportError(action, error) {
  const message = `${action}: ${error.message}`;
  setActionFeedback(message, "error");
  appendLog(message, "error");
}

function bindAction(button, action, failure) {
  button?.addEventListener("click", async () => {
    try { await action(); }
    catch (error) { reportError(failure, error); }
  });
}

function bindOutputActions() {
  const unsubscribe = [
    window.builderApi.onLog((line) => appendLog(line)),
    window.builderApi.onStatus(applyStatusPayload),
  ];
  window.addEventListener?.("pagehide", () => {
    unsubscribe.forEach((off) => off());
    clearTimeout(actionFeedbackTimer);
  }, { once: true });
  bindAction(dom.buildBtn, runBuild, "打包失败");
  bindAction(dom.cancelBuildBtn, cancelBuild, "取消失败");
  bindAction(dom.clearLogBtn, clearLog, "清空日志失败");
  bindAction(dom.goConfigPageBtn, () => { window.location.href = "./index.html"; }, "返回失败");
  resetProgressView();
}

function bindConfigActions() {
  bindAction(dom.pickProjectBtn, async () => {
    if (await pickDirectory("projectDir", window.builderApi.pickProjectDir)) await loadProjectDefaults();
  }, "选择或读取项目失败");
  bindAction(dom.pickOutputBtn, () => pickDirectory("outputDir", window.builderApi.pickOutputDir), "选择目录失败");
  for (const [button, field, extensions] of [
    [dom.pickWinIconBtn, "winIcon", ["ico", "png"]],
    [dom.pickLinuxIconBtn, "linuxIcon", ["png", "svg"]],
    [dom.pickMacIconBtn, "macIcon", ["icns", "png"]],
  ]) bindAction(button, () => pickIcon(field, extensions), "选择图标失败");

  bindAction(dom.applyPresetBtn, () => applyBuildPreset(dom.buildPreset.value), "应用预设失败");
  dom.buildPreset?.addEventListener("change", () => setPresetHint(dom.buildPreset.value));
  for (const id of ["electronVersion", "chromiumVersion", "nodeVersion", "clearRuntimeOverridesAfterBuild"]) {
    const el = document.getElementById(id);
    el?.addEventListener(el.type === "checkbox" ? "change" : "blur", () => {
      saveRuntimeOverridesSnapshot().catch((error) => reportError("运行时配置自动保存失败", error));
    });
  }

  const targets = [
    [dom.targetWindows, dom.winTargets], [dom.targetLinux, dom.linuxTargets], [dom.targetMac, dom.macTargets],
  ];
  for (const [checkbox, select] of targets) {
    checkbox?.addEventListener("change", syncTargetDependentControls);
    select?.addEventListener("change", () => {
      checkbox.checked = true;
      syncTargetDependentControls();
    });
  }
  function choosePlatforms(all) {
    const host = getCurrentHostTargetKey();
    for (const [checkbox] of targets) checkbox.checked = all || checkbox.id === host;
    syncTargetDependentControls();
    setActionFeedback(all ? "已切换为全平台构建。" : "已切换为仅当前系统平台。", "success", 2000);
  }
  bindAction(dom.chooseHostPlatformBtn, () => choosePlatforms(false), "切换平台失败");
  bindAction(dom.chooseAllPlatformsBtn, () => choosePlatforms(true), "切换平台失败");
  bindAction(dom.loadProjectDefaultsBtn, loadProjectDefaults, "读取项目信息失败");
  const actions = [
    [dom.saveConfigBtn, saveConfig, "保存失败"], [dom.importConfigBtn, importConfig, "导入失败"],
    [dom.exportConfigBtn, exportConfig, "导出失败"], [dom.resetConfigBtn, resetConfig, "重置失败"],
    [dom.clearCacheBtn, clearCache, "清理缓存失败"],
    [dom.goOutputPageBtn, async () => {
      await saveConfig();
      window.location.href = "./output.html";
    }, "自动保存失败"],
  ];
  for (const [button, action, failure] of actions) {
    bindAction(button, async () => {
      actions.forEach(([item]) => { if (item) item.disabled = true; });
      try { await action(); }
      finally { actions.forEach(([item]) => { if (item) item.disabled = false; }); }
    }, failure);
  }
}

async function init() {
  if (dom.appVersion) {
    window.builderApi.getAppVersion().then((version) => {
      dom.appVersion.textContent = `v${String(version || "").trim() || "未知"}`;
    }).catch(() => { dom.appVersion.textContent = "v未知"; });
  }
  if (dom.logOutput) {
    bindOutputActions();
    return;
  }
  if (!document.getElementById("tab-basic")) return;
  refreshRuntimeVersionOptions().catch(() => {
    if (dom.runtimeVersionsHint) dom.runtimeVersionsHint.textContent = "版本自动更新暂不可用，已保留内置候选。";
  });
  // 初始读取结束前禁止编辑，避免迟到的配置覆盖输入。配置损坏时仍可重置。
  document.body.inert = true;
  try {
    const saved = await window.builderApi.loadSettings();
    if (!saved?.compression) applyBuildPreset(saved?.buildPreset || "release", "initial");
    applyStateToForm(saved);
    setActionFeedback("准备就绪。", "success", 1500);
  } finally {
    document.body.inert = false;
    bindConfigActions();
  }
}

init().catch((error) => {
  setActionFeedback(`初始化失败: ${error.message}`, "error");
  appendLog(`初始化失败: ${error.message}`, "error");
});


// 分区切换仅更新界面，保留各配置字段的当前值。
function initTabs() {
  const navItems = Array.from(document.querySelectorAll(".nav-item[data-tab]"));
  const pageTitle = document.getElementById("pageTitle");
  const workspaceScroll = document.getElementById("workspaceScroll");
  const navMenu = navItems[0]?.parentElement;
  let selectedTab = null;
  let indicator;
  if (navMenu) {
    indicator = document.createElement("span");
    indicator.className = "nav-indicator";
    indicator.setAttribute("aria-hidden", "true");
    navMenu.prepend(indicator);
    navMenu.classList.add("has-motion-indicator");
  }

  function moveIndicator(button, animate = false) {
    if (!indicator) return;
    // 使用上一次动画当前画面的位置，快速连续切换时仍能自然衔接。
    const previous = indicator.getBoundingClientRect();
    const target = button.getBoundingClientRect();
    const menu = navMenu.getBoundingClientRect();
    indicator.style.left = `${target.left - menu.left}px`;
    indicator.style.top = `${target.top - menu.top}px`;
    indicator.style.width = `${target.width}px`;
    indicator.style.height = `${target.height}px`;
    if (animate && previous.width && previous.height) {
      animateInterface(indicator, [
        { transform: `translate(${previous.left - target.left}px, ${previous.top - target.top}px) scale(${previous.width / target.width}, ${previous.height / target.height})` },
        { transform: "none" },
      ], 280);
    } else {
      interfaceAnimations.get(indicator)?.cancel();
    }
  }

  function activateTab(button) {
    if (selectedTab === button) return;
    const previousIndex = navItems.indexOf(selectedTab);
    navItems.forEach((item) => {
      const active = item === button;
      const panel = document.getElementById(`tab-${item.dataset.tab}`);
      item.classList.toggle("active", active);
      item.setAttribute("aria-selected", String(active));
      item.tabIndex = active ? 0 : -1;
      if (panel) {
        panel.classList.toggle("active", active);
        panel.hidden = !active;
      }
    });
    if (pageTitle) pageTitle.textContent = button.textContent.trim();
    if (workspaceScroll) workspaceScroll.scrollTop = 0;
    moveIndicator(button, Boolean(selectedTab));
    if (selectedTab) {
      const direction = navItems.indexOf(button) > previousIndex ? 1 : -1;
      animateInterface(document.getElementById(`tab-${button.dataset.tab}`), [
        { opacity: 0.6, transform: `translateY(${direction * 8}px)` },
        { opacity: 1, transform: "none" },
      ]);
      animateInterface(pageTitle?.parentElement, [{ opacity: 0.5 }, { opacity: 1 }], 180);
      const previousPanel = document.getElementById(`tab-${selectedTab.dataset.tab}`);
      interfaceAnimations.get(previousPanel)?.cancel();
    }
    selectedTab = button;
  }

  navItems.forEach((button, index) => {
    const panel = document.getElementById(`tab-${button.dataset.tab}`);
    button.id = `nav-${button.dataset.tab}`;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", `tab-${button.dataset.tab}`);
    if (panel) {
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", button.id);
      panel.tabIndex = 0;
    }
    button.addEventListener("click", () => activateTab(button));
    button.addEventListener("keydown", (event) => {
      let nextIndex;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") nextIndex = (index + 1) % navItems.length;
      if (event.key === "ArrowUp" || event.key === "ArrowLeft") nextIndex = (index - 1 + navItems.length) % navItems.length;
      if (event.key === "Home") nextIndex = 0;
      if (event.key === "End") nextIndex = navItems.length - 1;
      if (nextIndex === undefined) return;
      event.preventDefault();
      activateTab(navItems[nextIndex]);
      navItems[nextIndex].focus();
    });
  });
  if (navItems.length > 0) activateTab(navItems[0]);
  if (navMenu && window.ResizeObserver) {
    new ResizeObserver(() => { if (selectedTab) moveIndicator(selectedTab); }).observe(navMenu);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.addEventListener("visibilitychange", () => {
    document.documentElement.dataset.pageHidden = String(document.hidden);
    if (document.hidden) cancelInterfaceAnimations();
  });
  if (document.querySelector('.nav-item[data-tab]')) {
    initTabs();
  }
});
