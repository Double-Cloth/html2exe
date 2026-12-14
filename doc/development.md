# 开发文档

项目使用 Electron、CommonJS、原生 HTML/CSS/JavaScript 和 electron-builder，无前端编译步骤。常用启动、测试和自打包命令见 [README](../README.md)，界面字段与使用限制见 [功能文档](guide.md)。

## 环境与目录

源码开发需要 Node.js（`^22.22.2 || ^24.15.0 || >=26.0.0`）和 npm，版本范围由构建器使用的 node-gyp 决定。`npm ci` 按根锁文件安装开发依赖，Electron 可能在第一次实际调用时下载二进制文件。`npm start` 与 `npm run dev` 等价，修改代码后需要重新启动或刷新对应页面。

| 模块 | 边界 |
| --- | --- |
| `main.js`、`preload.js` | 应用生命周期、窗口与 IPC 注册、任务互斥、受限桥接。主进程负责注入 Electron 的 `nativeImage`、缓存路径和网络请求 |
| `src/index.html`、`src/output.html`、`src/renderer.js` | 表单、预设、配置操作、输出状态和日志 |
| `src/controls.js`、`src/styles.css`、`src/assets/` | 控件交互、样式、应用图标。沿用 [DESIGN.md](../DESIGN.md) |
| `src/config.js` | 浏览器和 CommonJS 共用的字段清单、配置归一化、表单与资源规则校验 |
| `src/main/build.js`、`build-config.js` | 编排构建步骤、生成子进程环境、映射并合并构建配置 |
| `src/main/project.js`、`workspace.js`、`icons.js` | 识别项目、提取默认值、准备临时工程、处理图标 |
| `src/main/html-entry.cjs`、`html-after-pack.cjs` | 复制到 HTML 临时工程的独立窗口入口与打包钩子，不能依赖工具源码目录 |
| `src/main/toolchain.js`、`processes.js`、`progress.js` | 定位工具、安装依赖、跟踪子进程、处理日志与进度 |
| `src/main/files.js`、`settings.js`、`cache.js`、`versions.js` | 文件系统约束、配置存储、缓存生命周期和版本服务 |
| `scripts/` | 自打包、工具链准备、子进程入口、Windows 模板和产物检查 |
| `test/`、`integration/`、`benchmark/` | 常规回归、真实 Windows 打包、可重复日志基准，三类任务独立执行 |

`node_modules/`、`vendor/`、`.cache/`、`dist/` 等生成目录不提交。根目录的 `package-lock.json` 与 `scripts/toolchain/package-lock.json` 都应提交。

## 进程职责与 IPC

渲染层只通过 `window.builderApi` 发起操作。`preload.js` 映射 IPC 白名单，主进程的 `registerIpcHandler` 统一校验调用者：必须来自主窗口的主框架，并位于受信任的本地配置页或输出页。

| `builderApi` 方法 | IPC 通道 | 返回值或事件数据 |
| --- | --- | --- |
| `getAppVersion()` | `app:getVersion` | 版本字符串 |
| `getRuntimeVersionOptions()` | `runtime:getVersionOptions` | `electron`、`chromium`、`node` 选项数组及 `source`、`updatedAt` |
| `pickProjectDir()`、`pickOutputDir()`、`pickIconFile(extensions)` | `dialog:pickProject`、`dialog:pickOutput`、`dialog:pickIcon` | 路径字符串，取消返回空串 |
| `loadSettings()`、`saveSettings(patch)` | `settings:load`、`settings:save` | 合并默认值的配置对象、`{success:true}`。读取和保存失败会拒绝 Promise |
| `exportSettings(form)`、`importSettings()` | `settings:export`、`settings:import` | 成功含 `filePath`，导入另含 `settings`、`defaults`，由配置页应用并保存 |
| `resetSettings()` | `settings:reset` | 成功含默认 `settings` |
| `inspectProject(projectDir)` | `project:inspect` | 成功含 `mode`、`defaults`，纯 HTML 另含 `htmlEntry` |
| `runBuild(form)`、`cancelBuild()` | `builder:run`、`builder:cancel` | 构建返回 `{success:true,result}`，取消请求返回受理结果 |
| `clearCache()` | `cache:clear` | 成功含 `cacheRoot`、`removed`、`skipped`、`autoRecovered` 和兼容字段 |
| `onLog(fn)`、`onStatus(fn)` | `builder:log`、`builder:status` | 文本或 `{type,state,text,step?}`，注册时返回解除订阅函数 |

沿用现有协议。带 `success` 的响应在业务失败时通常返回 `{success:false,error}`，取消文件对话框返回 `{success:false,canceled:true}`。发送方不合法、IPC 传输失败或窗口未就绪时还要捕获异常。构建的外层 `success` 表示调用完成，内层 `result` 包含 `success`、`code`、`durationMs`。应先检查 `result.canceled`，取消完成时内部 `code` 为 `-1`。清理成功仍需检查 `skipped`。

界面使用 CSP，禁止外部页面导航、新窗口与 webview。保持 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，不要为增加功能扩大渲染页权限。日志订阅返回取消函数，新增生命周期逻辑时应正确释放监听。

应用更新检查完全在主进程执行：窗口首次 `ready-to-show` 后，复用带 8 秒超时的 JSON 请求访问 GitHub `Double-Cloth/html2exe` 的 `/releases/latest`。每次进程运行只检查一次，按数值比较三段正式版本号，兼容 `v` 前缀；同版本正式版高于当前预发布版，构建元数据不影响顺序。仅发现更高版本时使用原生对话框提示；用户选择前往发布页后，以固定仓库地址和编码后的 tag 构造 URL，通过 `shell.openExternal` 打开，不使用服务端返回的任意链接。网络失败仅记录到控制台，窗口关闭后不再弹窗；不新增 IPC、下载或安装逻辑。

候选版本读取 `releases.electronjs.org/releases.json` 和 `nodejs.org/dist/index.json`。同一进程并发调用共享一次刷新，每个请求超时 8 秒。优先返回 6 小时内的本地缓存，刷新失败时使用有效的历史数据，最后退回内置值。返回来源为 `cache`、`remote`、`stale-cache` 或 `fallback`。

## 配置模型与扩展方式

`src/config.js` 负责配置对象归一化与共享构建校验。已知布尔字段必须是真正的布尔值；其余支持有限数值、字符串与 `null`，归一化后为字符串。配置拒绝嵌套值及原型相关键，文件规则对象通过文本框中的单行 JSON 传递。

配置保存在应用 `userData` 中，通过队列串行更新，先写同目录临时文件，再用 rename 替换，避免并发覆盖和半写入。导出封装格式为：

```json
{
  "format": "html2exe.settings",
  "version": 1,
  "exportedAt": "2026-01-01T00:00:00.000Z",
  "settings": {
    "projectDir": "D:/projects/site",
    "outputDir": "release",
    "targetWindows": true,
    "winTargets": "portable"
  }
}
```

导入也支持直接使用 `settings` 对象；本地文件及导入导出上限均为 1 MiB，支持 UTF-8 BOM。读、写、重置共用一个队列，单次失败不阻塞后续操作。正常保存合并增量，损坏的原文件必须备份后修复或显式重置。格式结构不兼容时应显式调整版本与解析逻辑。

新增配置字段时同步检查：

1. `src/index.html` 的控件、默认值、标签及说明；布局沿用现有样式。
2. `src/renderer.js` 的读取/应用/重置、预设及依赖控件状态。
3. `src/config.js` 的 `formFieldIds`、字段类型与两进程共用校验。
4. `src/main/project.js` 的 `inspectProjectDefaults` 回填和 `src/main/build-config.js` 的 `buildTargetConfig` 映射。窗口字段还涉及 `workspace.js` 与 `html-window.json`。
5. 对应回归测试和功能文档。

`package.json.build` 与界面生成配置按对象递归合并，数组整体替换；未覆盖配置保留。勾选 `asar` 时保留清单中对象形式的详细配置，取消勾选才显式关闭。不要假定留空字段一定删除项目原值，应核对 `buildTargetConfig` 实际生成的覆盖项。

## 图形界面的构建链路

1. 渲染层收集并校验表单，保存配置，经 IPC 请求构建。
2. `runBuild` 在首次异步操作前持有 `activeBuild`，并与 `cacheMaintenance` 互斥。
3. 核对源码及输出目录真实路径，检查宿主工具要求。输出不得覆盖源码或其祖先。
4. Electron 项目直接使用原目录；纯 HTML 项目复制到专属临时工程，生成入口、清单与必要钩子。
5. 解析 Node/Electron 运行时；按需安装项目依赖，合并构建配置、处理选中平台图标。
6. 定位构建器、生成临时配置，检查 portable 模板，通过 runner 启动构建子进程。界面构建固定传入 `--publish never`，不会触发构建器自动发布。
7. 流式回传日志与状态；子进程 `close` 时结算退出状态。
8. 成功、失败、取消统一进入 `finally`，逆序清理本次资源并释放任务锁。

取消只终止本任务拥有的进程树，Windows 使用 `taskkill /PID /T /F`，其他系统处理受管进程组。应用退出时等待取消与收尾。新增安装或打包子进程必须接入会话跟踪与取消检查，不要只在构建器启动后才支持取消。

准备失败但尚未返回的临时工程，由准备函数自行清理；已返回资源加入会话清理栈。不得按路径关键词扫描并结束其他程序，也不得扩大到系统临时目录全量清理。

主进程以 UTF-8 解码 stdout 与 stderr，按行合并分块，对常见 URL 凭据、令牌和认证头作遮蔽。单行未结束时在 64 Ki 个代码单元处分批转发，各流最多返回最近 1,048,576 个 UTF-16 代码单元。界面按帧更新，保留最近 524,288 个代码单元，离页释放订阅。日志脱敏仅作辅助，不能保证识别自定义脚本输出的所有敏感值。错误和完成状态直接通过状态事件及调用结果传递。

## 内置工具链维护

根 `package.json` 定义本项目开发依赖；`scripts/toolchain/package.json` 和独立锁文件定义随应用分发的工具链。目前固定 electron-builder `26.18.0`、npm `11.21.3`、rcedit `4.0.1`。

两份清单的 `overrides` 只作用于 `app-builder-lib` 依赖树，覆盖归档、文件匹配和原生模块构建依赖。升级 `tar` 8 时需要配套使用支持其流式解压接口的 `node-gyp` 13.2.0。预构建复制完整工具链清单，后备构建器安装也使用同一组覆盖规则。规则不写入用户项目。

在 `app-builder-lib` 下直接用 `glob@7` 匹配旧版依赖请求。若再嵌套一层 `rimraf@2.6.3`，Node 22 自带的 npm 10.9.9 在执行 `npm ci` 时会要求锁文件包含旧版 `glob` 及其依赖。

`npm run prebuild` 在 `vendor/toolchain/` 按独立锁文件执行 `npm ci`。版本、锁文件与必需入口均匹配时直接复用。自打包通过 `extraResources` 将其复制到 `resources/embedded/toolchain/node_modules`，`afterPack` 只校验，不再重复复制。

运行时优先使用内置或本地可访问的构建器，其次使用缓存；缺失时通过可用 npm-cli 安装固定版本的 electron-builder 到应用缓存。系统没有 Node 时回退到 Electron，设置 `ELECTRON_RUN_AS_NODE=1`。工具直接以参数数组启动 CLI。为兼容构建器内部再次执行的 `npm list` 与安装脚本，后备运行时还会在会话目录中创建临时的 `node`、`npm` 命令，仅加入当前子进程的 `PATH`，结束后回收。Windows 依赖收集仍需系统 PowerShell。

更新工具链时，先修改两份依赖清单中的对应固定版本，再在根目录更新锁文件并验证：

```bash
npm install --package-lock-only --ignore-scripts
npm install --prefix scripts/toolchain --package-lock-only --ignore-scripts
npm ci
npm ci --prefix scripts/toolchain --dry-run --no-audit --no-fund
npm run prebuild
npm test
npm run check
npm audit --package-lock-only
npm audit --prefix scripts/toolchain --package-lock-only
```

主进程从工具链清单读取后备 builder 版本；两个清单的共享依赖应保持一致。锁文件变化会触发工具链重新安装，无需手动删除整个 `vendor/`。不要移除可选依赖安装，也不要用 `npm audit fix --force` 引入未验证的降级或不兼容覆盖。

2026-12-14 使用上面的两条锁文件审计命令，根项目告警由 22 项降到 0 项，内置工具链由 29 项降到 20 项（2 高、18 中）。剩余告警均来自内置 npm 及其随包分发的依赖，包括 `tar`、`glob` 和 `minimatch`。构建器的覆盖规则无法更新这些副本。待 npm 更新随包依赖后，重新审计并验证无系统 Node/npm 的安装和打包流程。审计结果会随漏洞库变化。

内置 npm 11.21.3 对原生模块构建使用的 `npm_config_target`、`npm_config_runtime`、`npm_config_disturl` 有弃用提示。变更 npm 主版本前应验证安装脚本和原生依赖重编译，避免丢失目标 Electron 版本。

portable 行为集中在 `portable-template.js`：先校验上游模板，再在构建子进程内拦截构建器所用的 `fs-extra.readFile`，替换读取内容。共享的 `portable.nsi` 不落盘修改；`portable-guard.nsh` 校验目标目录与标记，并阻止覆盖其他目录。升级 builder 后必须验证模板兼容性和实际自解压行为。

自解压进度窗口由 `scripts/portable-ui.nsh` 定义，随模板一起在内存中注入，使用 NSIS 自带的现代窗口资源，不增加运行时依赖。配色遵循 `DESIGN.md`，保留目标应用图标，文件详情默认收起；窗口按对话框单位缩减日志区，跟随系统 DPI 缩放。完成提示显示实际解压目录和主程序文件名，仍需用户手动启动应用。

## 自打包与产物

`npm run build` 依次执行 `prebuild` 和 `scripts/build-self.js`，命令参数继续传给 electron-builder。默认 Windows 目标为 `portable`，其他平台使用对应配置或显式参数。

普通 Windows 文件产物先输出到系统临时目录 `html2exe-self-build/<本次构建>`，成功后将顶层产物发布到 `dist/`，包括 ZIP、blockmap、更新清单等，过滤 builder 调试与有效配置文件。发布采用临时文件复制后 rename；发布失败时保留临时产物，并在日志中输出恢复路径。

`--dir`、显式配置/输出目录、混合平台构建使用 electron-builder 原生输出方式。显式输出时跳过默认目录清理。默认 Windows 构建前仅清理允许范围内旧的 `dist/win-unpacked` 与 `dist/win-unpacked.tmp`，并验证目录链接的真实路径；runner 对短暂文件占用导致的 rename 失败重试。

更新应用版本时修改 `package.json` 并同步根锁文件；界面版本运行时通过 IPC 读取。发布前同时核对静态页的版本占位文案。

## 下载与宿主工具

图形界面构建默认使用 npmmirror 的 Electron 与 electron-builder 二进制镜像，继承的环境变量可以覆盖；源码依赖安装和命令行自打包遵循各自 npm / electron-builder 配置。需要为当前 PowerShell 会话显式指定时：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
npm run build -- --win portable --x64 --publish never
```

这两个变量不修改 npm registry，应用的版本候选接口也仍访问官方发布源。不要把机器专用代理或凭证写入仓库。

Windows 上的 FPM 目标需要宿主可用的 `fpm` 或 `CUSTOM_FPM_PATH`。跨平台预设不会自动准备原生编译、签名、公证环境；平台相关改动应在对应系统验证。

## 测试与提交前验证

[GitHub Actions 工作流](../.github/workflows/test.yml) 对推送、拉取请求和手动触发运行 Windows / Node 24、Ubuntu / Node 22、macOS / Node 24 三组检查。仅修改 Markdown、`doc/` 或 `LICENSE` 时跳过自动触发。手动触发还会在 Windows 执行工具链准备、真实构建测试和 `--dir` 自打包。推送和拉取请求只运行常规检查。

```bash
npm run check
npm test
node --test test/build-lifecycle.test.js
git diff --check
```

| 测试文件 | 关注点 |
| --- | --- |
| `services.test.js` | 模块接口、断网降级、并发、文件边界、规则与日志脱敏 |
| `config.test.js` | 字段类型、版本、架构与选项冲突 |
| `build-lifecycle.test.js` | 构建锁、取消、失败收尾与配置并发 |
| `regression.test.js` | 主进程配置、HTML 规则、路径及渲染层回归 |
| `self-build.test.js` | 自打包参数、目录清理与产物发布 |
| `toolchain.test.js` | npm 定位、工具链完整性、node-gyp 头文件下载与解压、模板不落盘与链接边界 |
| `fs-rename-retry.test.js` | Windows rename 重试 |
| `app-updates.test.js` | 更新检测启动时机、版本比较、提示与浏览器跳转、网络失败及窗口关闭 |

单元测试通过后，按改动范围补充实际验证：

- 配置或界面：启动 Electron，检查读取、保存、导入导出、失败提示与按钮恢复；检查常规及最小窗口尺寸和页面控制台。
- HTML 与资源：用独立示例构建，启动生成应用，验证入口、交互、排除文件、附加资源和 asar 开关。
- 工具链与自打包：执行 README 中对应平台构建命令，校验内置文件；在系统 Node/npm 不可见时验证后备运行时。
- portable 与取消：确认自解压目录、手动启动、再次解压行为，检查取消后临时资源释放且依赖模板未改写。
- 平台或签名：在对应系统、架构及证书环境验证，不以 Windows 成功代替其他平台验证。

提交前检查变更范围与文档链接，不提交缓存、测试产物、机器配置或凭证。文档保留功能约定和维护方法；临时排查日志、一次性检查记录由 Git 历史或提交说明保留。

### 实际构建与发布

在 Windows x64 执行 `npm run prebuild` 和 `npm run test:windows`。测试会运行自建示例，使用独立目录验证关闭 asar 时的 HTML 文件、额外资源、同名目录保护和两次解压。另一条测试通过仅含系统工具的 PATH 启动 Electron，验证内置 npm 安装、依赖收集和已有 Electron 工程的 asar 归档。其他系统会跳过这两项。首次运行可能下载 Electron 和 NSIS，预留充足的临时磁盘空间。

发布前按 [README](../README.md) 生成目标平台产物，独立解压测试，检查入口、工具链、版本及签名状态。Windows 自解压版的升级方式见[功能文档](guide.md#windows)。根构建保持 `asar: false`，供外部 CLI 和模板读取程序目录中的脚本，生成项目的 asar 开关独立生效。不要把未签名的验证包当作已签名的发布包。

### 日志性能基准

2026-12-14 在同一 Windows x64 主机对比基线 `c574fe4` 和此次实现。旧版逐条改写整块日志并读布局，新版按帧追加文本、仅在超限时裁去开头。

| 同一输入下的中位数 | 基线 | 重构后 |
| --- | ---: | ---: |
| 模拟 DOM 写入次数，3,000 条 | 3,001 | 60 |
| Node.js 26.13.0，3,000 条 | 324.76 ms | 2.42 ms |
| Edge 159.0.4402.55，真实 DOM，500 条 | 1,604 ms | 6.2 ms |

- `npm run benchmark` 运行 [benchmark/logs.js](../benchmark/logs.js)。每条为 180 个 x 加编号，每 50 条模拟一帧，预热一次取五次中位数，同时断言末行和长度上限。用 `node benchmark/logs.js <旧版源码根目录>` 运行同一脚本比较旧版。
- 浏览器测量使用本地 `src/output.html`，以空实现提供桥接接口，视口 1266 × 804。单次同步调用 500 次 `appendLog`，从首条到下一帧读取 `scrollHeight`，核对最后一行。每轮重新加载页面，预热一次后取三次中位数。
- 微基准不含 IPC、下载或压缩，真实 DOM 测量也不等于完整绘制时间。结果反映高频日志开销，不能外推为整体构建加速比例。
