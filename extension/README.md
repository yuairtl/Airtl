# Airtl

**Airtl 是面向 RTL/FPGA/FPSoC 开发的 VS Code 插件。** 核心体验是直接从 Verilog/SystemVerilog/VHDL 源码建立模块层次、生成可交互的 Blockview 连接视图，并提供 **全工程 AI 全量解析与界面鼠标悬浮讲解**、**架构设计画布（Architecture Design）** 以及工程级 SystemVerilog 智能感知；也支持直接读取 `.xpr`、工程 Tcl 与约束上下文。

**2.0.0 提供 Windows x64 与 Linux x64 安装包及独立 AI 运行环境包：**
- [Windows x64 VSIX 下载](https://github.com/yuairtl/Airtl/raw/refs/heads/main/airtl-2.0.0-win32-x64.vsix) · [Linux x64 VSIX 下载](https://github.com/yuairtl/Airtl/raw/refs/heads/main/airtl-2.0.0-linux-x64.vsix)
- [AI 运行环境包下载（GitHub Releases：`AirtlToolchainSetup.exe` / `airtl-toolchain-linux-x64.run`）](https://github.com/yuairtl/Airtl/releases)

推荐使用 **Visual Studio Code 1.126.0 或更高版本**。

## 2.0.0 核心升级

- **全工程 AI 全量分析 + UI 鼠标悬浮讲解**：基于独立隔离的 DSH AI 运行环境包与 Airtl 原生只读 MCP 事实工具，在工作区单会话内自动完成全工程总览与逐模块深度解析，结果自动增量缓存并直接联动到 Blockview 与工程树悬浮提示。
- **VHDL 支持回归**：内置独立原生 VHDL 解析工作进程，支持混合语言（Verilog/SystemVerilog + VHDL）工程层次与 Blockview 分析。
- **架构设计视图（Architecture Design）**：提供交互式架构画布，支持模块与连线编辑、自动布局、撤销/重做及源码关联导航。
- **独立侧边栏与轻量化安装包**：VSIX 体积精简至 ~12–14 MB，运行环境包通过独立安装程序一键部署（免管理员/免 root 权限）。

## 1. 全工程 AI 全量分析与界面鼠标悬浮讲解

面向接手陌生 RTL 工程、跨模块梳理数据通路与控制逻辑的场景，Airtl 2.0.0 提供 **全量分析 + 视图内悬浮讲解** 一体化体验：

- **全工程一键全量分析**：通过 Airtl 原生只读 MCP 事实工具（工程结构、模块层次树、端口/信号连接事实与源码证据读取），在当前工作区统一的单个会话中自动完成工程总览及逐个模块实例的深度剖析。
- **UI 界面鼠标悬浮讲解**：分析结果自动持久化到本地缓存（源码未修改时零成本复用），并直接联动到 **Blockview 图形界面与工程树**——将鼠标悬浮在任意模块节点上，即可直接查看该模块的架构职责、关键信号流向与核心设计要点，无需反复翻源码或切换聊天窗口。
- **独立隔离运行环境包**：启用 AI 功能前，只需从 [GitHub Releases](https://github.com/yuairtl/Airtl/releases) 下载对应系统的运行环境包执行一次安装（与本机自有 Node/DSH 完全隔离），并配置你自己的模型服务：
  - **Windows x64**：双击运行 `AirtlToolchainSetup.exe`（免管理员权限）
  - **Linux x64**：终端执行 `chmod +x airtl-toolchain-linux-x64.run && ./airtl-toolchain-linux-x64.run`（免 root 权限）
  - 安装完成后无需重启 VS Code，点击面板中的「重新检测并连接」即可立即启用。

![全工程 AI 全量分析与 Blockview 节点鼠标悬浮讲解](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/ai-rtl-hover-summary.png)

详细配置与操作见 [使用指南](https://github.com/yuairtl/Airtl/blob/main/%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md) / [User Guide](https://github.com/yuairtl/Airtl/blob/main/USER_GUIDE.md)。

## 2. 通过独立 Block Design Tree 直接打开与切换 Blockview

打开 Verilog/SystemVerilog/VHDL 源码、Tcl 脚本或 `.xpr` 工程后，Airtl 会自动解析模块定义、例化、端口和连接关系。左侧 Airtl 侧边栏提供独立的 **Block Design Tree（BD 设计树）**，直接点击树中的任意模块即可切换并打开对应 Blockview；也可以在图形视图中继续进入子模块或返回上一级。

![通过独立的 Block Design Tree 直接切换打开模块 Blockview](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/rtl-to-blockview.gif)

解析出模块层次树后，在 **Project Sources** 中单击任意模块实例即可跳转到父模块中的例化位置，双击即可打开模块定义，沿着“模块层次 → 父级例化 → 源码定义 → Blockview 连接图”连续浏览，不必在大工程里手动搜索文件与实例名。

![从模块层次树实例直接跳转到父级源码例化位置](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/project-instance-navigation.gif)

## 3. 在 Blockview 中追踪端口和网络

Blockview 将当前模块的实例、端口、总线和网络连接绘制在同一视图中。选择端口或网络可高亮相关连接路径；对子模块可继续进入下一层，也可返回父级视图。

![在 Blockview 中选中网络并高亮其连接路径](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/blockview-net-tracing.gif)

图中对象可定位到源码定义或例化位置。对于需要调整的连接，Airtl 通过 VS Code 文档编辑应用改动，支持用 Ctrl+Z 撤销。Blockview 用于帮助阅读和检查结构关系，不代替 Vivado 的综合或实现结果。

## 4. SystemVerilog 编辑器支持

Airtl 自带 `.v/.vh/.sv/.svh` 语法高亮，不依赖其他 Verilog 插件。工程级智能感知默认开启，提供：

- Ctrl+单击跳转到变量、类型、模块、宏和 include 定义。
- 查找引用、悬停信息、文件大纲和文档内同符号高亮。
- 按当前语境补全 SystemVerilog 关键字、宏、类型、参数、信号及例化端口。
- 例化参数和端口签名提示、局部符号重命名与可用的诊断修复建议。
- 根据 Slang 预处理上下文淡化未生效的条件编译代码；工程宏和 include 路径参与编辑器分析。

语法分析和工程级智能感知会随当前编辑内容更新。源码编辑分析与工程网表、布局和 Blockview 刷新分开运行；语义索引更新不会因每次输入而重建整张设计图。可在设置 `airtl.systemverilog.intelliSense.enabled` 中关闭智能感知，减少后台索引开销。

![在 SystemVerilog always_ff 代码中 Ctrl+单击变量并跳到声明](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/systemverilog-symbol-navigation.gif)

![输入关键字前缀后，智能感知列出语言关键字和工程信号](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/systemverilog-completion.gif)

## 开始使用

1. 在 VS Code 打开包含 HDL 源码或 Vivado 工程的工作区。
2. 在 Airtl 的“工程选择”中选择 HDL 顶层源文件、Tcl 脚本或 `.xpr`。
3. 在 **Project Sources** 中单击实例跳转到父级例化位置、双击打开模块定义；在独立的 **Block Design Tree** 中直接点击任意模块切换打开 Blockview。
4. 如需使用全工程 AI 解析与鼠标悬浮讲解，按弹窗引导安装独立运行环境包并配置模型服务即可启用。

## 支持范围和版本说明

Airtl 提供工程静态分析、AI 代码解析与悬浮讲解、源码辅助、架构设计和连接可视化，不替代 Vivado 的综合、仿真与实现。生成 IP 可作为模块边界参与工程视图；加密实现和纯 stub 只提供可获得的声明信息，不会被展开成内部 RTL。AI 分析结果供理解与辅助参考，不作为 Vivado 验证结果。

项目部分代码已开源。公开版本需要联网运行，目前全员免费开放试用；公开版本中的 `ref_skill/` 不包含私有工作流技能内容，使用者需自行填写。如需私有技能、AI 环境配置或离线使用，请联系 Airtl。

## 联系方式

- 作者：Airtl yu
- 邮箱：yuairtl@outlook.com
- 微信公众号：Airtl
- X：@yuairtl
