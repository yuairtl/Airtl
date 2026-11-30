# Airtl for VS Code

Author: Airtl yu<br>
Email: yuairtl@outlook.com<br>
WeChat Official Account: Airtl<br>
X: @yuairtl

Airtl 是面向 RTL/FPGA/FPSoC 开发的 VS Code 插件，提供模块源码树、Block Design View、架构设计视图（Architecture Design）与基于独立 DSH 运行环境包的 AI 开发工作流。产品目标是逐步整合原理图、PCB、FPGA 与嵌入式软件开发，让用户在同一环境中完成工程浏览、架构设计、开发和调试。

建议使用 **Visual Studio Code 1.126.0 或更高版本**。

Airtl is a VS Code extension for RTL/FPGA/FPSoC development, providing an RTL hierarchy tree, a Block Design View, an Architecture Design canvas, and standalone DSH-powered AI development workflows. Its goal is to bring schematic, PCB, FPGA, and embedded software development together for project browsing, architecture design, development, and debugging in one environment.

## 2.0.0 下载 / Download

- **Windows x64 VSIX**：[直接下载 `airtl-2.0.0-win32-x64.vsix`](https://github.com/yuairtl/Airtl/raw/refs/heads/main/airtl-2.0.0-win32-x64.vsix)
- **Linux x64 VSIX**：[直接下载 `airtl-2.0.0-linux-x64.vsix`](https://github.com/yuairtl/Airtl/raw/refs/heads/main/airtl-2.0.0-linux-x64.vsix)
- **独立 AI 运行环境包（GitHub Releases）**：[前往 Releases 下载](https://github.com/yuairtl/Airtl/releases/tag/v2.0.0)
  - Windows x64：`AirtlToolchainSetup.exe`（双击一键安装，免管理员权限）
  - Linux x64：`airtl-toolchain-linux-x64.run`（`chmod +x` 后运行，免 root 权限）
- **校验文件**：[`SHA256SUMS.txt`](SHA256SUMS.txt)

## 当前发布 / Current release

**2.0.0 · Windows x64 / Linux x64 · 2026-11-30**

- **原生 AI RTL 解析与 DSH 独立运行环境包：**Airtl 2.0.0 全面切换至内置隔离架构的 DSH AI 运行环境包（与用户本机自有 Node / DSH 完全隔离），提供独立安装包一键部署；VSIX 体积精简至 ~12–15 MB。工作区统一复用单会话，并通过 Airtl 原生只读 MCP 事实工具（工程信息、层次结构、端口/信号事实、源码读取）完成全工程总览与模块级 AI 解析，结果自动落盘缓存并与源码树/Blockview 悬停联动。
- **VHDL 支持回归：**新增独立原生 VHDL 解析工作进程（`airtl-vhdl-worker`），支持 Verilog/SystemVerilog 与 VHDL 混合工程的层次解析与 Blockview 视图。
- **架构设计视图（Architecture Design）：**提供独立原生引擎驱动的交互式架构画布，支持模块与连线编辑、自动布局与防重叠路由、详情面板、撤销/重做及源码双向跳转。
- **SystemVerilog 编辑与 Blockview：**内置 `.v/.vh/.sv/.svh` 语法高亮与默认开启的 Slang 工程级智能感知（定义跳转、引用查找、悬停、补全、例化签名、局部重命名）；纯 RTL 源码无需 Vivado `.bd` 文件即可直接打开 Blockview。
- **许可与试用说明：**项目部分代码已开源；公开版本需要联网运行，目前全员免费开放试用。公开版本中的 `ref_skill/` 仅含占位内容，不包含私有工作流技能，需自行填写或联系 Airtl 获取。

### What's new in 2.0.0

Airtl 2.0.0 moves to an isolated standalone DSH AI runtime toolchain (`AirtlToolchainSetup.exe` for Windows x64 and `airtl-toolchain-linux-x64.run` for Linux x64, published under GitHub Releases), keeping the VSIX lightweight (~12–15 MB) and isolated from any system Node/DSH installation. Workspace AI workflows reuse a single persistent session per workspace and expose Airtl's native MCP fact/analysis tools for project overviews, per-module RTL summaries, and cached Blockview hover tooltips. This release also restores native VHDL frontend support, introduces the interactive Architecture Design canvas, and preserves full Verilog/SystemVerilog IntelliSense and pure-RTL Blockview visualization.

Part of the project source code is open source. The public version requires an internet connection and is currently free for everyone to try. Private workflow skills under `ref_skill/` are replaced by placeholders and must be provided by the user. Contact Airtl for workflow skills, AI environment setup, or offline licensing.

## 界面预览 / Previews

![右键工程实例并打开模块 Blockview](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/rtl-to-blockview.gif)

![在 Blockview 中选中网络并高亮其连接路径](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/blockview-net-tracing.gif)

![在 SystemVerilog 代码中 Ctrl+单击变量并跳到声明](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/systemverilog-symbol-navigation.gif)

## 环境要求 / Requirements

- **VS Code**：推荐 **1.126.0 或更高版本**，提供 **Windows x64** 与 **Linux x64** 两个平台 VSIX，安装扩展不需要 GCC/MinGW。
- **独立 AI 运行环境包（使用 AI 功能时需要）**：从 [GitHub Releases (`v2.0.0`)](https://github.com/yuairtl/Airtl/releases/tag/v2.0.0) 下载对应平台安装程序执行一次安装即可（与本机 Node/DSH 隔离），并在 DSH 中配置你自己的模型服务。仅使用工程树、Blockview、SystemVerilog 智能感知和架构设计视图时无需安装。
- **Vivado（运行仿真/综合/实现/生成 Bit 时需要）**：浏览工程、查看 Blockview、编辑代码与 AI 代码解析均不要求本机安装 Vivado。
- **原生核心授权**：VSIX 内含编译后的原生核心二进制，不含 C/C++ 源码，按独立授权机制管理。

## 安装与开始 / Install and get started

1. 在 VS Code 扩展面板点击 `...` → **Install from VSIX...**，选择对应系统的 `airtl-2.0.0-win32-x64.vsix` 或 `airtl-2.0.0-linux-x64.vsix`（也可直接在 VS Code 扩展市场搜索 **Airtl** 安装）。<br>
   In VS Code, open Extensions, select `...` → **Install from VSIX...**, and choose `airtl-2.0.0-win32-x64.vsix` or `airtl-2.0.0-linux-x64.vsix`.
2. 使用 VS Code 打开 Vivado 工程或 HDL 源码目录，在左侧 **Airtl** 独立侧边栏的 **工程选择** 中指定 `.xpr`、工程 Tcl 或 HDL 顶层文件。<br>
   Open your Vivado project or HDL workspace in VS Code and select an `.xpr`, Tcl script, or HDL top-level source in the Airtl sidebar.
3. 如需使用 AI 解析与对话功能，从 [Releases `v2.0.0`](https://github.com/yuairtl/Airtl/releases/tag/v2.0.0) 下载并运行对应系统的独立 AI 运行环境包，安装后无需重启 VS Code，点击面板中的「重新检测并连接」即可启用。<br>
   For AI analysis and workflows, download and run the standalone AI runtime installer from [Releases `v2.0.0`](https://github.com/yuairtl/Airtl/releases/tag/v2.0.0), then click **Retry Connect** without restarting VS Code.

完整步骤见 [中文使用指南](使用指南.md) 或 [English User Guide](USER_GUIDE.md)。

## 许可与版本说明 / License and version information

**部分代码开源**：仓库中的可读源码与文档按 Apache License 2.0 授权，详见 [LICENSE-APACHE-2.0](LICENSE-APACHE-2.0)。整个 VSIX 不应视为统一按 Apache 2.0 授权：编译原生核心不含 C/C++ 源码，需按其独立授权规则使用，详见 [LICENSE](LICENSE)。

Readable source code and documentation in this repository are licensed under Apache License 2.0; see [LICENSE-APACHE-2.0](LICENSE-APACHE-2.0). The VSIX as a whole is not licensed solely under Apache 2.0: the compiled native core does not include its C/C++ source and is governed by Airtl's separate authorization terms; see [LICENSE](LICENSE).

## 联系开发者 / Contact

- 邮箱 / Email：yuairtl@outlook.com
- 微信公众号 / WeChat Official Account：Airtl
- X：@yuairtl
