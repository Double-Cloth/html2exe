const STEP_KEYS = {
  PREPARE: "prepare",
  TEMP_PROJECT: "temp-project",
  INSTALL: "install",
  PACKAGE: "package",
  ARTIFACT: "artifact",
  COMPLETE: "complete",
};

function updateStep(onStatus, step, state, text) {
  onStatus({ type: "step", step, state, text: text || "" });
}

function updateOverall(onStatus, state, text) {
  onStatus({ type: "overall", state, text: text || "" });
}

function handleBuilderChunk(line, stepMarks, onStatus) {
  const lower = String(line || "").toLowerCase();

  if ((lower.includes("installing dependencies") || lower.includes("installing native dependencies")) && !stepMarks.installStarted) {
    stepMarks.installStarted = true;
    updateStep(onStatus, STEP_KEYS.INSTALL, "running", "安装依赖中");
  }
  if (
    lower.includes("completed installing native dependencies") &&
    !stepMarks.installCompleted
  ) {
    stepMarks.installCompleted = true;
    updateStep(onStatus, STEP_KEYS.INSTALL, "done", "依赖安装完成");
  }

  if (lower.includes("packaging") && !stepMarks.packageStarted) {
    stepMarks.packageStarted = true;
    updateStep(onStatus, STEP_KEYS.PACKAGE, "running", "应用封装中");
  }

  if (
    (lower.includes("building") || lower.includes("artifact") || lower.includes("nsis")) &&
    !stepMarks.artifactStarted
  ) {
    stepMarks.artifactStarted = true;
    updateStep(onStatus, STEP_KEYS.ARTIFACT, "running", "生成安装包中");
  }
}

module.exports = { STEP_KEYS, updateOverall, updateStep, handleBuilderChunk };
