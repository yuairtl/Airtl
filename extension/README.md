# Airtl

**Airtl 是面向 RTL/FPGA/FPSoC 开发的 VS Code 插件。** 核心体验是直接从 Verilog/SystemVerilog/VHDL 源码生成模块 Blockview：即使没有 Vivado 工程，也可以从源码文件建立模块层次、查看端口和网络连接，并在源码与图形视图之间双向定位；同时提供 **架构设计画布（Architecture Design）** 与 **内置 DSH 原生 MCP AI RTL 分析工作流**。已有 Vivado 工程时，还可直接读取 `.xpr`、工程 Tcl 与约束上下文。

**2.0.0 提供 Windows x64 与 Linux x64 安装包及独立 AI 运行环境包：**
- [Windows x64 VSIX 下载](https://github.com/yuairtl/Airtl/raw/refs/heads/main/airtl-2.0.0-win32-x64.vsix) · [Linux x64 VSIX 下载](https://github.com/yuairtl/Airtl/raw/refs/heads/main/airtl-2.0.0-linux-x64.vsix)
- [AI 运行环境包下载（GitHub Releases：`AirtlToolchainSetup.exe` / `airtl-toolchain-linux-x64.run`）](https://github.com/yuairtl/Airtl/releases)

推荐使用 **Visual Studio Code 1.126.0 或更高版本**。

![右键工程实例并打开模块 Blockview](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/rtl-to-blockview.gif)

## 2.0.0 核心升级

- **RTL AI 深度分析与原生 MCP 工具链**：接入独立隔离的 DSH AI 运行环境包（与本机自有 Node/DSH 完全隔离），单工作区统一复用单会话，通过 Airtl 原生只读 MCP 事实工具（工程结构、层次树、端口与信号事实、源码证据读取）完成工程总览与模块级 AI 解析并持久化缓存。
- **VHDL 支持回归**：内置独立原生 VHDL 解析工作进程，支持混合语言（Verilog/SystemVerilog + VHDL）工程层次与 Blockview 分析。
- **架构设计视图（Architecture Design）**：提供交互式架构画布，支持模块与连线编辑、自动布局、撤销/重做及源码关联导航。
- **独立侧边栏与轻量化安装包**：VSIX 体积精简至 ~12–15 MB，运行环境包通过独立安装程序一键部署（免管理员/免 root 权限）。

## 从纯源码直接打开 Blockview

不需要先准备 Vivado 工程文件。打开 Verilog/SystemVerilog/VHDL 源码后，可将源码作为工程入口，解析模块定义、例化、端口和连接关系，并打开对应 Blockview；可继续进入子模块，也可返回上一级。Vivado 工程是另一种入口：选择 `.xpr` 或指定顶层的 Tcl 脚本后，Airtl 还会整理设计源、仿真源、约束和工程层次。

在 Project Sources 中，单击模块实例会打开它在父模块中的例化位置；双击可跳到模块定义。右键实例并选择 **Open Block Design for Module** 可打开对应 Blockview，也可以从 Block Design Tree 选择模块进入图形视图。这样能沿着“工程层次 → 实例 → 源码定义 → 模块连接图”连续查看，而不必手工在大工程里反复搜索文件和实例名。

![Vivado 工程模式下从工程树实例跳到父级源码例化位置](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/project-instance-navigation.gif)

## 在 Blockview 中追踪端口和网络

Blockview 将当前模块的实例、端口、总线和网络连接绘制在同一视图中。选择端口或网络可高亮相关连接路径；对子模块可继续进入下一层，也可返回父级视图。

![在 Blockview 中选中网络并高亮其连接路径](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/blockview-net-tracing.gif)

图中对象可定位到源码定义或例化位置。对于需要调整的连接，Airtl 通过 VS Code 文档编辑应用改动，支持用 Ctrl+Z 撤销。Blockview 用于帮助阅读和检查结构关系，不代替 Vivado 的综合或实现结果。

## SystemVerilog 编辑器支持

Airtl 自带 `.v/.vh/.sv/.svh` 语法高亮，不依赖其他 Verilog 插件。工程级智能感知默认开启，提供：

- Ctrl+单击跳转到变量、类型、模块、宏和 include 定义。
- 查找引用、悬停信息、文件大纲和文档内同符号高亮。
- 按当前语境补全 SystemVerilog 关键字、宏、类型、参数、信号及例化端口。
- 例化参数和端口签名提示、局部符号重命名与可用的诊断修复建议。
- 根据 Slang 预处理上下文淡化未生效的条件编译代码；工程宏和 include 路径参与编辑器分析。

语法分析和工程级智能感知会随当前编辑内容更新。源码编辑分析与工程网表、布局和 Blockview 刷新分开运行；语义索引更新不会因每次输入而重建整张设计图。可在设置 `airtl.systemverilog.intelliSense.enabled` 中关闭智能感知，减少后台索引开销。

![在 SystemVerilog always_ff 代码中 Ctrl+单击变量并跳到声明](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/systemverilog-symbol-navigation.gif)

![输入关键字前缀后，智能感知列出语言关键字和工程信号](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/systemverilog-completion.gif)

## AI 辅助工作流与独立运行环境包

Airtl 通过独立隔离的 DSH AI 运行环境包连接用户配置的模型服务，并从工程树或 Blockview 发起与当前设计相关的任务，例如：

- 全工程 RTL 总览与模块级 AI 自动解析（结果联动工程树与 Blockview 悬停提示）。
- 让 AI 阅读模块源码并说明模块功能及其在当前工程中的作用。
- 将所选模块子图和源码信息交给 AI，辅助生成或补全 testbench、发起仿真/综合/实现/Bitstream 与 IP 端口查询任务。

启用 AI 功能前，只需从 [GitHub Releases](https://github.com/yuairtl/Airtl/releases) 下载对应系统的运行环境包执行一次安装：
- **Windows x64**：双击运行 `AirtlToolchainSetup.exe`（免管理员权限）
- **Linux x64**：终端执行 `chmod +x airtl-toolchain-linux-x64.run && ./airtl-toolchain-linux-x64.run`（免 root 权限）

详细配置与操作见 [使用指南](https://github.com/yuairtl/Airtl/blob/main/%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md) / [User Guide](https://github.com/yuairtl/Airtl/blob/main/USER_GUIDE.md)。

![从工程树打开模块 AI 讲解任务](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/ai-module-action.gif)

动图展示任务入口；实际 AI 对话需要安装运行环境包并配置用户自己的模型服务。Airtl 不会把 AI 执行结果当作 Vivado 验证结果。

## 开始使用

1. 在 VS Code 打开包含 Vivado 工程或 HDL 源码的工作区。
2. 在 Airtl 的“工程选择”中选择 `.xpr`、Tcl 脚本或 HDL 源文件。
3. 从 Project Sources 浏览源码和实例；单击实例跳到父级例化位置，双击跳到模块定义。右键实例并选择 **Open Block Design for Module** 打开 Blockview。
4. 如需使用 AI 解析与工作流，按弹窗引导安装独立运行环境包并配置模型服务即可启用。

## 支持范围和版本说明

Airtl 提供工程静态分析、源码辅助、架构设计和连接可视化，不替代 Vivado 的综合、仿真与实现。生成 IP 可作为模块边界参与工程视图；加密实现和纯 stub 只提供可获得的声明信息，不会被展开成内部 RTL。

项目部分代码已开源。公开版本需要联网运行，目前全员免费开放试用；公开版本中的 `ref_skill/` 不包含私有工作流技能内容，使用者需自行填写。如需私有技能、AI 环境配置或离线使用，请联系 Airtl。

## 联系方式

- 作者：Airtl yu
- 邮箱：yuairtl@outlook.com
- 微信公众号：Airtl
- X：@yuairtl
