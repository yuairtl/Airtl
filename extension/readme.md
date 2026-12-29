# Airtl

**Airtl 是面向 RTL/FPGA/FPSoC 开发的 VS Code 插件。** 覆盖从 **架构设计（Architecture Design）** 到 **RTL 源码浏览、Blockview 时钟/复位域与 CDC 可视化、模块级归属 AI 对话及工程级 SystemVerilog 智能感知** 的核心开发链路，支持直接读取 Verilog / SystemVerilog / VHDL 源码、Tcl 脚本与 Vivado `.xpr` 工程。

- 推荐环境：**Visual Studio Code 1.126.0 或更高版本**，支持 **Windows x64**、**Linux x64** 与 **Linux ARM64**。
- AI 后端支持接入 **Antigravity / Codex / DSH**（如使用独立 DSH 运行环境，可前往 [GitHub Releases](https://github.com/yuairtl/Airtl/releases/tag/v2.1.2) 下载 `AirtlToolchainSetup.exe` / `airtl-toolchain-linux-x64.run`）。

## 2.1.2 核心更新

- **Blockview & 架构设计统一左右层级权重排布**：引入总单 bit 倍频指数衰减计权、迭代 Tarjan SCC 精确断环与断环后左右势能迭代调列算法；严格保持主数据流从左到右单调排布，自动将多级控制中心居中排布，彻底修复 ILA / 输出组合逻辑等后级汇聚模块被误判到最左第 0 列的问题，并保证切换总线折叠视图时列位稳定。
- **Codex 原生登录复用与全渠道发现**：直接复用本机 Codex 登录与 `~/.codex` 配置（兼容 ChatGPT 账号、系统 Keyring 与自定义配置）；自动发现 Codex CLI、Windows 官方 Codex 桌面版、macOS Codex.app 及 VS Code 官方插件内置二进制，无损透出动态模型与思考档位；未登录时提示 `codex login`。
- **架构设计工作台（Architecture Design）**：支持正向架构规划与**存量 RTL 工程一键反向提取**，提供多级子系统钻取与每层视口记忆、**状态机（FSM）可视化与静态检查**、时钟/复位域建模以及 AI 架构草案预览审阅。
- **Blockview 时钟域 / 复位域与 CDC 可视化**：支持按时钟域、复位域一键切换筛选与端口/连线着色，自动标识多时钟域模块，并用虚线直观区分**计划 CDC**与**未规划 CDC**；增强 Vivado Block Design 与 IP 边界识别。
- **模块悬浮卡片归属 AI 对话与主会话定位**（架构设计 & Blockview 双视图统一）：每个模块悬浮卡片独立沉淀归属当前模块的 AI 对话与思考摘要（多模块互不串台），**点击任意归属消息即可一键定位并高亮跳转到主 Agent 完整会话的对应位置**查看完整记录。
- **全工程 AI 全量分析优化**：支持共享主会话与独立 `[全量分析]` 会话双模式；自动跳过 Xilinx/AMD 底层原语（如 `SRLC32E`、`BUFG`）聚焦用户 RTL 与 IP 边界；异常时即时熔断提示并支持右键一键重试失败项。
- **SystemVerilog 智能感知与 5 套 EDA 主题**：优化 `struct` 成员访问补全（仅提示当前结构体合法成员）；内置 5 套 FPGA/IC EDA 配色主题并支持与 VS Code 工作台主题联动、中/英文界面切换。

## 1. 架构设计工作台（Architecture Design）

面向芯片与 FPGA 顶层及子系统规划阶段，Airtl 提供可交互的 **架构设计画布**：

- **正向规划 + 存量 RTL 反向提取**：既可从零创建模块、端口、总线与高层连接进行正向架构设计，也可直接从当前打开的存量 RTL 工程一键反向提取架构骨架，并保持与源码的双向跳转导航。
- **多级子系统层次钻取**：支持将模块转为可钻取子系统，双击进入任意层级、面包屑返回上级，每一层级独立记忆缩放与平移视口状态，配合自动布局与撤销/重做快速整理大图。
- **控制状态机（FSM）可视化与静态检查**：支持从 RTL 提取或协同设计模块状态机，在模块悬浮卡片内直接预览可缩放的状态机 SVG 图，点击放大查看完整状态转移表；自动检测缺少复位态、不可达态、死胡同等风险并在父级子系统汇总告警。
- **架构级时钟/复位域与同步边界规划**：可在架构阶段显式定义时钟域、复位域、端口域归属与跨时钟域同步桥接模块，提前梳理跨域边界。
- **AI 架构草案审阅**：在画布中通过草案预览审核拆分模块、补全连线、设计状态机、生成 RTL 等改动，确认后一键应用。

## 2. Blockview 时钟域 / 复位域可视化与连接追踪

Blockview 将当前模块的实例、端口、总线、网络连接与域信息绘制在同一原理图视图中：

- **时钟域与复位域一键切换着色**：顶部域工具栏自动列出当前视图的全部时钟域与复位域，按域为端口和连线自动着色；点击任意时钟或复位标签即可高亮过滤对应域路径，多时钟域模块底部清晰标注所属域徽章。
- **计划 CDC 与未规划 CDC 显式区分**：在连线与图例中以不同虚线样式区分**计划 CDC**与**未规划 CDC**，同时区分 **AIRTL 静态代码提取** 与 **AI 分析提取** 来源，帮助快速定位跨时钟域风险。
- **Vivado Block Design 与混合工程支持**：支持 Verilog / SystemVerilog / VHDL 混合工程及 Vivado BD / IP 边界的时钟域与连接识别，支持总线视图切换与网路路径高亮追踪。
- **源码双向定位与可控编辑**：图中端口、网络与实例均可直达源码定义或例化位置；连接调整通过 VS Code 文档编辑应用，支持 `Ctrl+Z` 撤销。

![在 Blockview 中选中网络并高亮其连接路径](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/blockview-net-tracing.gif)

## 3. 模块卡片归属 AI 对话与全工程全量分析

面向接手陌生 RTL 工程或边看图边推演设计的场景，Airtl 打通了 **模块悬浮卡片归属对话 → 主 Agent 完整会话 → 全工程全量分析** 的闭环：

- **卡片内展示当前模块思考与讨论**：在架构设计画布与 Blockview 中悬停任意模块，除查看职责与信号流向外，还可直接在卡片内发起或回看**归属当前模块的 AI 聊天消息**；卡片以 Markdown 紧凑摘要展示当前模块的思考过程与结论，不遮挡原理图，不同模块对话严格隔离互不串台。
- **一键定位主会话完整记录**：需要细看上下文、推理过程或工具调用细节时，**点击卡片内任意一条归属消息，即可一键定位并高亮跳转到主 Agent 完整会话中的对应位置**；主会话统一汇总工程内所有模块发起的对话。
- **全工程一键全量分析**：通过 Airtl 原生只读事实工具读取工程结构、层次与源码证据，自动完成工程总览与逐模块剖析并持久化缓存（源码未改时零成本复用），自动跳过底层原语，失败项支持右键一键重试。
- **AI 引擎接入**：支持接入 **Antigravity / Codex / DSH**。

![全工程 AI 全量分析与 Blockview 节点鼠标悬浮讲解](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/ai-rtl-hover-summary.png)

详细配置与操作见 [使用指南](https://github.com/yuairtl/Airtl/blob/main/%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md) / [User Guide](https://github.com/yuairtl/Airtl/blob/main/USER_GUIDE.md) / [Verilog/SystemVerilog 扩展规范](https://github.com/yuairtl/Airtl/blob/main/VERILOG_EXTENSIONS.md)。

## 4. 独立 Block Design Tree 与源码层次导航

左侧侧栏提供独立的 **Block Design Tree（BD 设计树）**，点击树中任意模块即可切换打开对应 Blockview，并可在图形视图中继续钻入子模块或返回上一级。

![通过独立的 Block Design Tree 直接切换打开模块 Blockview](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/rtl-to-blockview.gif)

在 **Project Sources** 中单击任意模块实例即可跳转到父模块例化位置，双击打开模块定义，沿着“模块层次 → 父级例化 → 源码定义 → Blockview 连接图”连续浏览。

![从模块层次树实例直接跳转到父级源码例化位置](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/project-instance-navigation.gif)

## 5. SystemVerilog 编辑器支持与 EDA 主题

Airtl 自带 `.v/.vh/.sv/.svh` 语法高亮，不依赖其他 Verilog 插件。工程级智能感知默认开启，提供：

- `Ctrl+单击` 跳转到变量、类型、模块、宏和 include 定义；查找引用、悬停信息、文件大纲与同符号高亮。
- 按当前语境补全 SystemVerilog 关键字、宏、类型、`struct` 成员、参数、信号及例化端口。
- 例化参数与端口签名提示、局部符号重命名、诊断修复建议及未生效条件编译代码淡化。
- 内置 5 套 FPGA / IC EDA 配色主题（Vivado 经典浅蓝、Vivado 蓝白工程、双栖精密工作台、Verdi 纯炭黑仪器、OrCAD 暖米纸），支持工作台主题联动及全界面中/英文切换。

可在设置 `airtl.systemverilog.intelliSense.enabled` 中关闭智能感知以减少后台索引开销。

![在 SystemVerilog always_ff 代码中 Ctrl+单击变量并跳到声明](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/systemverilog-symbol-navigation.gif)

![输入关键字前缀后，智能感知列出语言关键字和工程信号](https://raw.githubusercontent.com/yuairtl/Airtl/main/extension/media/systemverilog-completion.gif)

## 开始使用

1. 在 VS Code 打开包含 HDL 源码或 Vivado 工程的工作区。
2. 在 Airtl 的“工程选择”中选取 HDL 顶层源文件、Tcl 脚本或 `.xpr`。
3. 在 **Project Sources** 中单击实例跳父级例化、双击开定义；在 **Block Design Tree** 中打开 Blockview 查看时钟/复位域与 CDC 连线，或打开 **Architecture Design** 进行正向架构规划 / 存量 RTL 反向提取。
4. 在模块悬浮卡片中针对当前模块提问并一键定位主会话完整记录，或运行全工程 AI 全量分析（支持接入 Antigravity / Codex / DSH）。

## 支持范围和版本说明

Airtl 提供架构设计、工程静态分析、时钟/复位域与连接可视化、AI 代码解析与模块级对话及源码智能感知，不替代 Vivado 的综合、仿真与实现。生成 IP 可作为模块边界参与工程视图；加密实现和纯 stub 仅提供可获得的声明信息，不会展开内部 RTL。AI 分析结果供理解与辅助参考，不作为 Vivado 验证结论。

需要联网运行，目前全员免费开放试用。

## 联系方式

- 作者：Airtl yu
- 邮箱：yuairtl@outlook.com
- 微信公众号：Airtl
- X：@yuairtl
