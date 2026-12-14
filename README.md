# html2exe

基于 Electron 的图形化打包工具，将已有 Electron 项目或纯 HTML 目录封装成桌面应用。支持 Windows、Linux、macOS 目标配置、构建预设、资源规则、配置导入导出、实时日志与取消构建。

## 快速开始

源码运行需要 Node.js（`^22.22.2 || ^24.15.0 || >=26.0.0`）和 npm，首次安装依赖与下载 Electron 需要网络。进入项目根目录后执行以下命令。

```bash
npm ci
npm start
```

选择项目目录并读取项目信息，调整平台、图标和输出设置，再点击「前往输出页面 → 开始打包」。默认输出到所选项目的 `release/`。

纯 HTML 目录无需 `package.json`。已有 Electron 项目需要有效的入口和构建产物。前端项目请先自行编译，再选择生成的静态目录。

**只构建可信项目。** Electron 项目的依赖安装脚本和构建钩子可以在本机运行。导入他人的配置后，先核对项目、输出路径及额外资源来源。

## 系统架构

应用在本机运行。Electron 主进程负责文件、网络和任务调度，无需部署独立服务端或数据库。

```mermaid
flowchart TB
  subgraph desktop["桌面应用"]
    UI["配置页 · 输出页"] <-->|"表单、进度、日志"| Bridge["preload.js · builderApi"]
    Bridge <-->|"受限 IPC"| Main["main.js · 窗口与任务互斥"]
    UI -.-> Rules["config.js · 字段与校验"]
    Main -.-> Rules
    Main <--> Settings["配置存储 · 缓存 · 版本服务"]
    Main -->|"已校验的构建请求"| Build["build.js · 构建编排"]
    Build --> HTML["纯 HTML → 临时 Electron 工程"]
    Build --> App["Electron 项目 → 读取原清单"]
    HTML --> Config["合并配置 · 处理图标和资源"]
    App --> Config
    Config --> Runner["Node 或 Electron · npm · electron-builder"]
    Runner -->|"状态与脱敏日志"| Main
  end
  Settings <--> Disk[("本地 JSON 与缓存")]
  Settings -->|"查询版本"| Releases["Electron / Node.js / GitHub Releases"]
  Runner -->|"按需下载"| Registry["npm 仓库 · 二进制镜像"]
  Runner --> Output["输出目录 · 应用或安装包"]
```

## 常用命令

构建命令用于打包 **html2exe 本身**。打包其他项目请使用图形界面。

| 用途 | 命令 |
| --- | --- |
| 按锁文件安装依赖 | `npm ci` |
| 启动应用 | `npm start` |
| 开发启动（与 start 等价，无热更新） | `npm run dev` |
| 语法、表单字段与工具链版本检查 | `npm run check` |
| 单元和回归测试 | `npm test` |
| Windows x64 实际构建与解压验证 | `npm run prebuild` 后执行 `npm run test:windows` |
| 日志渲染微基准 | `npm run benchmark` |
| 运行单个测试文件 | `node --test test/config.test.js` |
| 准备内置工具链（完整时复用） | `npm run prebuild` |
| 按当前系统构建（Windows 默认为 portable） | `npm run build` |
| Windows x64 自解压 EXE | `npm run build -- --win portable --x64 --publish never` |
| Windows x64 安装包和 ZIP | `npm run build -- --win nsis zip --x64 --publish never` |
| Windows 目录产物，跳过安装包制作 | `npm run build -- --win --x64 --dir --publish never` |
| Linux x64 AppImage | `npm run build -- --linux AppImage --x64 --publish never` |
| macOS ARM64 DMG 和 ZIP | `npm run build -- --mac dmg zip --arm64 --publish never` |
| 自定义输出目录 | `npm run build -- --win portable --x64 -c.directories.output=out --publish never` |
| 检查项目锁文件安全告警 | `npm audit --package-lock-only` |
| 检查内置工具链锁文件安全告警 | `npm audit --prefix scripts/toolchain --package-lock-only` |

`build` 自动执行 `prebuild`，产物默认位于 `dist/`。`--` 后的参数传给 electron-builder，`--publish never` 禁止自动发布。不同平台仍需要对应的宿主系统与构建工具，详见功能文档。

Windows `portable` 将应用解压到同级子目录，完成后需手动启动里面的主程序。再次运行会刷新带有匹配标记的目录。**从旧版迁移时，请把新包放进单独的空目录**，以免与无标记的同名目录冲突。详见[解压和升级说明](doc/guide.md#windows)。

## 文档

- [功能文档](doc/guide.md)介绍项目要求、配置、资源示例、缓存与常见问题。
- [开发文档](doc/development.md)说明代码结构、工具链维护、性能基准、测试与发布验证。
- [项目协作规范](AGENTS.md)和[界面设计规范](DESIGN.md)适用于项目维护。

## 许可证

[MIT](LICENSE)
