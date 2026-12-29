# Airtl for VS Code

Author: Airtl yu<br>
Email: yuairtl@outlook.com<br>
WeChat Official Account: Airtl<br>
X: @yuairtl

Airtl 是面向 RTL/FPGA/FPSoC 开发的 VS Code 插件，覆盖从 **架构设计（Architecture Design）** 到 **RTL 源码浏览、Blockview 时钟/复位域与 CDC 可视化、模块级归属 AI 对话及工程级 SystemVerilog 智能感知** 的核心开发链路，支持直接读取 Verilog / SystemVerilog / VHDL 源码、Tcl 脚本与 Vivado `.xpr` 工程。

建议使用 **Visual Studio Code 1.126.0 或更高版本**，支持 **Windows x64**、**Linux x64** 与 **Linux ARM64**。AI 后端支持接入 **Antigravity / Codex / DSH**。

Airtl is a VS Code extension for RTL/FPGA/FPSoC development covering **Architecture Design**, RTL hierarchy navigation, **Blockview clock/reset domain & CDC visualization**, **module-scoped floating card AI chat**, and project-wide SystemVerilog IntelliSense, reading Verilog / SystemVerilog / VHDL source, Tcl scripts, and Vivado `.xpr` projects directly. Recommended: **Visual Studio Code 1.126.0 or later** on **Windows x64**, **Linux x64**, and **Linux ARM64**. AI workflows support connecting **Antigravity / Codex / DSH**.

## 2.1.2 下载 / Download

- **VS Code Marketplace**：[前往 VS Code 扩展市场安装 Airtl (`yuairtl.airtl`)](https://marketplace.visualstudio.com/items?itemName=yuairtl.airtl)
- **Windows x64 VSIX**：[直接下载 `airtl-2.1.2-win32-x64.vsix`](https://github.com/yuairtl/Airtl/raw/refs/heads/main/airtl-2.1.2-win32-x64.vsix)
- **Linux x64 VSIX**：[直接下载 `airtl-2.1.2-linux-x64.vsix`](https://github.com/yuairtl/Airtl/raw/refs/heads/main/airtl-2.1.2-linux-x64.vsix)
- **Linux ARM64 VSIX**：[直接下载 `airtl-2.1.2-linux-arm64.vsix`](https://github.com/yuairtl/Airtl/raw/refs/heads/main/airtl-2.1.2-linux-arm64.vsix)
- **可选独立 DSH 运行环境包（GitHub Releases `v2.1.2`）**：[前往 Releases (`v2.1.2`) 下载](https://github.com/yuairtl/Airtl/releases/tag/v2.1.2)
  - Windows x64：`AirtlToolchainSetup.exe`（双击一键安装，免管理员权限）
  - Linux x64：`airtl-toolchain-linux-x64.run`（`chmod +x` 后运行，免 root 权限）
- **校验文件**：[`SHA256SUMS.txt`](SHA256SUMS.txt)
- **Verilog / SystemVerilog 扩展规范**：[Verilog/SystemVerilog 扩展与外部 Agent 兼容规范](VERILOG_EXTENSIONS.md) / [Verilog/SystemVerilog Extensions & External Agent Guide](VERILOG_EXTENSIONS.md)

## 当前发布 / Current release (2.1.2 · Windows x64 / Linux x64 / Linux ARM64 · 2026-12-29)

- **Blockview 与架构设计统一左右加权层级布局**：重构左右排布引擎，采用精确强连通分量（SCC）断环与断环后加权左右势场重排；按单边物理总 bit 宽度分段折算权重（16 bit 内线性、超出后逐倍频指数衰减，总线折叠与展开结果严格一致），确保主数据流与末端纯汇聚模块（如 ILA、末端组合逻辑）严格排在驱动源右侧，同时让跨阶段控制中心自然居中于所控数据流。
- **Codex 原生复用与全渠道自动发现**：直接复用本机 Codex 登录与 `~/.codex` 配置（兼容 ChatGPT 账号、系统 Keyring、`auth.json` 与自定义配置，不修改 `~/.codex`）；自动发现 Codex CLI、Windows 官方 Codex 桌面版（MSIX）、macOS Codex.app 及 VS Code `openai.chatgpt-*` 官方插件内置二进制，无损透出动态模型与思考档位；未登录时清晰提示执行 `codex login`。
- **架构设计工作台（Architecture Design）**：支持正向架构规划与**存量 RTL 工程一键反向提取**，提供多级子系统钻取与每层视口记忆、**状态机（FSM）可视化与静态检查**（缺复位态/不可达态/死胡同检测）、时钟/复位域规划以及 AI 架构草案预览审阅。
- **Blockview 时钟/复位域与 CDC 可视化**：按时钟域、复位域一键切换筛选与端口/连线着色，自动标识多时钟域模块，并用不同虚线直观区分**计划 CDC**与**未规划 CDC**；增强 Vivado Block Design 与 IP 边界识别。
- **模块悬浮卡片归属 AI 对话与一键主会话定位**（架构设计 & Blockview 双视图统一）：每个模块悬浮卡片独立沉淀归属当前模块的 AI 讨论与思考摘要（多模块严格隔离互不串台），**点击任意归属消息即可一键定位并高亮跳转到主 Agent 完整会话的对应位置**查看完整上下文。
- **全工程 AI 全量分析优化**：支持共享主会话与独立 `[全量分析]` 会话双模式；自动跳过 Xilinx/AMD 底层原语（如 `SRLC32E`、`BUFG`）聚焦用户 RTL 与 IP 边界；异常/额度不足时即时熔断提示并支持右键一键重试失败项。
- **SystemVerilog 智能感知与 5 套 EDA 主题**：优化 `struct` 成员访问补全（仅提示当前结构体合法成员）；内置 5 套 FPGA/IC EDA 配色主题并支持与 VS Code 工作台主题联动、中/英文界面切换。

### What's new in 2.1.2

Airtl 2.1.2 ships across **Windows x64**, **Linux x64**, and **Linux ARM64**, introducing a **unified weighted left-right rank layout engine across Blockview and Architecture Design**: exact strongly connected component (SCC) cycle breaking combined with post-break weighted left-right potential relaxation and physical total-bit edge weighting (linear up to 16 bits, octave-stepped exponential decay above 16 bits, strictly invariant under bus folding/unfolding) ensures primary dataflow and pure downstream sinks (such as ILA instances and terminal combinational blocks) stay to the right of their drivers while cross-stage control hubs naturally center over the pipeline stages they govern. It builds on **pure native Codex reuse & cross-channel auto-discovery**, **Architecture Design** (forward design + one-click reverse RTL extraction, multi-level subsystem drill-down with viewport memory, FSM visualization & lint, clock/reset domain planning, AI draft review), **Blockview clock/reset domain & CDC visualization**, **module-scoped floating card AI chat** with one-click jump to the main Agent session, Full RTL Analysis improvements, `struct` member completion, and 5 built-in EDA themes with EN/ZH UI switching.

## 界面预览 / Previews

![通过独立的 Block Design Tree 直接切换打开模块 Blockview](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/rtl-to-blockview.gif)

![在 Blockview 中选中网络并高亮其连接路径](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/blockview-net-tracing.gif)

![全工程 AI 全量分析与 Blockview 节点鼠标悬浮讲解](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/ai-rtl-hover-summary.png)

![在 SystemVerilog 代码中 Ctrl+单击变量并跳到声明](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/systemverilog-symbol-navigation.gif)

## 环境要求 / Requirements

- **VS Code**：推荐 **1.126.0 或更高版本**，提供 **Windows x64**、**Linux x64** 与 **Linux ARM64** 三个平台包，安装扩展不需要 GCC/MinGW。
- **AI 引擎（使用 AI 功能时需要）**：支持接入 **Antigravity / Codex / DSH**。如选择独立 DSH 运行环境，可从 [GitHub Releases (`v2.1.2`)](https://github.com/yuairtl/Airtl/releases/tag/v2.1.2) 下载对应平台安装程序执行一次安装即可（与本机 Node/DSH 隔离）。仅使用工程树、Blockview、SystemVerilog 智能感知和架构设计视图时无需配置 AI 引擎。
- **Vivado（运行仿真/综合/实现/生成 Bit 时需要）**：浏览工程、架构设计、查看 Blockview、编辑代码与 AI 代码解析均不要求本机安装 Vivado。
- **原生核心授权**：VSIX 内含编译后的原生核心二进制，不含 C/C++ 源码，按独立授权机制管理。

## 安装与开始 / Install and get started

1. 在 [VS Code 扩展市场](https://marketplace.visualstudio.com/items?itemName=yuairtl.airtl)直接搜索安装 **Airtl**（`yuairtl.airtl`），或在扩展面板点击 `...` → **Install from VSIX...** 选择对应平台的 `airtl-2.1.2-win32-x64.vsix`、`airtl-2.1.2-linux-x64.vsix` 或 `airtl-2.1.2-linux-arm64.vsix`。<br>
   Install **Airtl** (`yuairtl.airtl`) from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=yuairtl.airtl), or open Extensions → `...` → **Install from VSIX...** and select `airtl-2.1.2-win32-x64.vsix`, `airtl-2.1.2-linux-x64.vsix`, or `airtl-2.1.2-linux-arm64.vsix`.
2. 在 VS Code 打开包含 HDL 源码或 Vivado 工程的工作区，在左侧 **Airtl** 侧边栏的 **工程选择** 中指定 `.xpr`、工程 Tcl 或 HDL 顶层文件。<br>
   Open your Vivado project or HDL workspace in VS Code and select an `.xpr`, Tcl script, or HDL top-level source in the Airtl sidebar.
3. 在 **Project Sources** 与 **Block Design Tree** 浏览模块层次并打开 **Blockview**（查看时钟/复位域与 CDC 连线），或打开 **Architecture Design** 进行正向架构规划 / 存量 RTL 反向提取。<br>
   Browse **Project Sources** and **Block Design Tree** to open **Blockview** (clock/reset domains & CDC) or open **Architecture Design** for forward planning and reverse RTL extraction.
4. 在模块悬浮卡片中针对当前模块发起 AI 对话并一键定位主会话完整记录，或运行全工程 AI 全量分析（支持接入 Antigravity / Codex / DSH）。<br>
   Use module floating cards for module-scoped AI chat with one-click jump to the main Agent session, or run Full RTL Analysis (connects Antigravity / Codex / DSH).

完整步骤见 [中文使用指南](使用指南.md) 或 [English User Guide](USER_GUIDE.md)；RTL 标注与外部 AI Agent 兼容规范见 [Verilog/SystemVerilog 扩展与外部 Agent 兼容规范](VERILOG_EXTENSIONS.md)（[Verilog/SystemVerilog Extensions & External Agent Guide](VERILOG_EXTENSIONS.md)）。

## 许可与版本说明 / License and version information

需要联网运行，目前全员免费开放试用。许可边界见 [LICENSE](LICENSE)。

Airtl requires an internet connection and is currently free for everyone to try. See [LICENSE](LICENSE) for licensing terms.

## 联系开发者 / Contact

- 邮箱 / Email：yuairtl@outlook.com
- 微信公众号 / WeChat Official Account：Airtl
- X：@yuairtl
