# Airtl Verilog / SystemVerilog 扩展与外部 AI Agent 兼容规范

**适用版本**：Airtl `2.1.0+` ｜ [返回 README](README.md) ｜ [中文使用指南](使用指南.md) ｜ [English User Guide](USER_GUIDE.md)

> **English Summary**: Airtl's Verilog/SystemVerilog extensions are built exclusively on standard **IEEE 1364-2001 / IEEE 1800 attribute instances `(* key = "value" *)`** with non-empty quoted string values. No proprietary keywords or syntax changes are introduced—Vivado, Quartus, Yosys, Verilator, VCS, Xcelium, and Questa safely ignore `(* airtl_* *)` with **zero impact on synthesis, timing, or simulation**. Follow this specification (or paste the [ready-to-use Agent Rules](#7-外部-ai-agent-即贴即用兼容规则) into `AGENTS.md` / `CLAUDE.md` / `.cursorrules`) so any external AI coding agent (Claude Code, Codex, Cursor, Antigravity, DSH, etc.) generates 100% Airtl-compatible RTL with accurate Blockview clock/reset domain coloring, Planned vs. Unplanned CDC classification, bus folding, and automatic FSM extraction.

---

## 目录

1. [设计原则与零侵入保证](#1-设计原则与零侵入保证)
2. [`airtl_*` 属性完整参考表](#2-airtl_-属性完整参考表)
3. [跨时钟域（CDC）识别模式](#3-跨时钟域cdc识别模式)
4. [总线与接口折叠规范](#4-总线与接口折叠规范)
5. [层次划分、命名与 FSM 自动提取规范](#5-层次划分命名与-fsm-自动提取规范)
6. [完整可复制示例](#6-完整可复制示例)
7. [外部 AI Agent 即贴即用兼容规则](#7-外部-ai-agent-即贴即用兼容规则)
8. [常见问题排查与快速自检表](#8-常见问题排查与快速自检表)

---

## 1. 设计原则与零侵入保证

- **100% 符合 IEEE 标准语法**：所有 Airtl 标注均采用 IEEE 1364-2001 / IEEE 1800 标准属性实例（Attribute Instance）写法：`(* key = "value" *)`，且属性值必须为**非空双引号字符串**。
- **不引入任何私有关键字或语法扩展**：不改变任何端口、数据类型、连接或过程块语义。
- **对综合与仿真工具完全透明**：AMD Vivado、Intel/Altera Quartus、Yosys、Verilator、Synopsys VCS、Cadence Xcelium、Siemens Questa / ModelSim 等工具均按标准安全忽略未知的 `(* airtl_* *)` 属性，对综合网表、时序收敛、功耗、面积及仿真行为 **零影响**。
- **单一事实源（Single Source of Truth）**：时钟域、复位域与同步边界直接写在 RTL 端口与模块声明上，随代码版本控制演进，避免图形视图与源码脱节。

---

## 2. `airtl_*` 属性完整参考表

以下属性集合均已按 **Airtl 2.1.0** 完整验证。

### 2.1 端口级属性（Port-Level Attributes）

直接附着在模块的 `input`、`output`、`inout`、`typedef struct packed` 端口以及 SystemVerilog `interface` / `interface.modport` 端口声明之前。

| 属性名 | 别名 | 允许取值 | 说明 |
| :--- | :--- | :--- | :--- |
| `airtl_clk` | `airtl_clock` | `"<local_clk_port>"` \| `"async"` \| `"static"` \| `"combinational"`（别名 `"comb"`） | 声明端口所属时钟域。同步端口**必须**填写**当前模块内**声明的时钟端口名；异步输入填 `"async"`，静态配置填 `"static"`，纯组合信号填 `"combinational"` / `"comb"`。 |
| `airtl_rstn` | — | `"<local_rst_n_port>"` \| `"none"` | 声明端口所属**低有效（active-low）**复位端口（Airtl 自动规范化为 `!` 极性），或 `"none"` 表示无复位。不可与 `airtl_rst` 同时用于同一端口。 |
| `airtl_rst` | `airtl_reset` | `"<local_rst_port>"` \| `"!<local_rst_n_port>"` \| `"~<local_rst_n_port>"` \| `"none"` | 声明端口所属复位端口：直接写端口名表示**高有效（active-high）**，加 `!` 或 `~` 前缀表示**低有效（active-low）**，`"none"` 表示无复位（如数据通路、组合端口或异步输入）。 |
| `airtl_domain` *(可选)* | — | `"async"` \| `"static"` \| `"combinational"`（别名 `"comb"`） | 显式覆盖特殊非同步域分类（通常在 `airtl_clk` 中直接填写即可，需单独强调特殊域时可选使用）。 |
| `airtl_role` *(可选，用于时钟/复位端口)* | — | `"clk"`（别名 `"clock"`）\| `"rst"`（别名 `"reset"`） | 显式标注透传时钟、时钟输出、复位输出或本模块内未被其它端口引用的时钟/复位引脚。**注**：只要某个本地时钟/复位端口已被同模块其它端口的 `airtl_clk` / `airtl_rst(n)` 引用，Airtl 会自动识别其角色，无需重复标注 `airtl_role`。 |
| `airtl_ports` *(仅存量只读兼容，置于时钟端口)* | — | 逗号分隔的通配符列表，如 `"s_rx_*, o_rx_err"` | **存量代码只读兼容用法**（例如 `(* airtl_reset = "!i_rx_rst_n", airtl_ports = "s_rx_*, o_rx_err" *) input logic i_rx_clk`）。详见下方[存量兼容与新代码约束](#23-严格语法校验与新代码约束)。 |

### 2.2 模块头属性（Module-Header Attributes）

**仅允许**附着在 `module <name>` 声明之前，**严禁**写在端口上。

| 属性名 | 允许取值 | 说明 |
| :--- | :--- | :--- |
| `airtl_cdc` | `"async_fifo"` \| `"2ff_sync"` \| `"pulse"` \| `"handshake"` \| `"reset_sync"` \| `"custom"` | 标记独立的跨时钟域（CDC）/ 跨复位域（RDC）同步模块。Blockview 中连接到 `(* airtl_cdc *)` 模块的跨时钟连线会自动归类为 **计划 CDC（Planned CDC，琥珀色虚线）**，而非 **未规划 CDC（Unplanned CDC，红色虚线）**。 |
| `airtl_arch` *(可选)* | `"<defId>"` | 与 `.airtl` 架构图中对应 `ModuleDef` ID 的双向追溯标识。 |

### 2.3 严格语法校验与新代码约束

1. **必须为非空双引号字符串**：只允许 `(* airtl_clk = "i_clk" *)`；禁止空字符串 `""`、裸标识符或整数值。
2. **同一目标禁止重复或冲突的规范键**：
   - 禁止在同一端口同时写 `airtl_rst` 和 `airtl_rstn`；
   - 禁止在同一端口同时写 `airtl_clk` 和 `airtl_clock`（或 `airtl_rst` 与 `airtl_reset`）。
3. **只引用本模块本地端口名**：`airtl_clk`、`airtl_rst`、`airtl_rstn` 引用的必须是**当前模块端口列表内**的端口名，严禁填写父级连线名或层次路径（如 `u_top.clk_100m`）。
4. **逐端口显式全覆盖**：模块中**每一个非时钟、非复位端口**（包括 `typedef struct packed` 端口和 `interface.modport` 端口）均应显式标注 `airtl_clk` 以及 `airtl_rstn` 或 `airtl_rst`。
5. **存量只读兼容 vs. 新生成 RTL 铁律**：
   - Airtl 的只读 Blockview 提取器在解析**存量遗留 RTL** 时兼容 `airtl_ports` 通配符以及历史上的模块头默认域标注；
   - **但对于新编写的 RTL 以及外部 AI Agent 生成的代码**：**必须**逐端口显式标注 `airtl_clk` + `airtl_rstn`/`airtl_rst`，**严禁**在 `module` 头部放置 `airtl_clk`、`airtl_rst`、`airtl_rstn` 或 `airtl_domain`（避免后续新增其它时钟域端口时发生静默误绑定）。

---

## 3. 跨时钟域（CDC）识别模式

Airtl 在 Blockview 与架构视图中识别以下两种标准 CDC 工程模式：

### 模式 A：模块内就地同步（Inline Synchronization）

适用于单 bit 异步输入（如外部中断、按键、异步使能/状态标志）：

1. 在该异步输入端口上标注 `(* airtl_clk = "async", airtl_rst = "none" *)`；
2. 在模块内部使用符合目标平台规范的同步器（例如 AMD/Xilinx 平台采用带 `(* ASYNC_REG = "TRUE" *)` 的两级触发器同步链）将其同步到目标本地时钟域后再参与逻辑运算。

### 模式 B：独立 CDC 同步模块（Standalone CDC Module）

适用于异步 FIFO、多 bit 握手、脉冲同步器、复位同步桥等独立跨时钟域模块：

1. 在 `module` 头部标注 `(* airtl_cdc = "<kind>" *)`，可选类型：`async_fifo`、`2ff_sync`、`pulse`、`handshake`、`reset_sync`、`custom`；
2. 模块内源时钟域端口标注源时钟/复位（如 `i_wr_clk` / `i_wr_rst_n`），目的时钟域端口标注目的时钟/复位（如 `i_rd_clk` / `i_rd_rst_n`）。

满足上述标注后，Blockview 会将接入该模块的跨时钟连线标记为 **计划 CDC（Planned CDC，琥珀色虚线）**；任何未经上述两种模式声明的直接跨时钟连接将被高亮告警为 **未规划 CDC（Unplanned CDC，红色虚线）**。

---

## 4. 总线与接口折叠规范

Airtl 按以下优先级自动将多根信号折叠为清晰的总线端口与总线连线：

### 优先级 1（SystemVerilog 强烈推荐）：原生 `interface` + `modport` 与 `typedef struct packed`

- **双向 / 握手 / 多通道总线**（AXI4、AXI4-Lite、AXI4-Stream、APB、SRAM/FIFO 接口、自定义 `valid/ready` 通道）：使用 IEEE 1800 原生 `interface` + `modport`：
  - 接口名采用 `lower_snake_case_if`（如 `axis_stream_if`、`reg_apb_if`）；
  - 模块端口中主端使用 `m_*`（如 `m_axis_tx`），从端使用 `s_*`（如 `s_axis_rx`）；
  - 在 `interface.modport` 端口前直接附着 `(* airtl_clk = "...", airtl_rstn = "..." *)`。
- **单向结构化数据载荷**（配置寄存器包、描述符、元数据）：在共享 `*_pkg.sv` 中定义 `typedef struct packed`，类型名采用 `lower_snake_case_t`（如 `dma_desc_t`），同样在端口前标注时钟/复位属性。

### 优先级 2（Vivado / Verilog-2001 IP 兼容）：标准 Xilinx `X_INTERFACE_*` 属性

在纯 Verilog-2001 或 Vivado IP 封装模块中，Airtl 原生识别标准 `X_INTERFACE_*` 属性（同时支持 Xilinx 标准 VLNV 与自定义 VLNV）：

- `(* X_INTERFACE_INFO = "<vendor>:<library>:<name>:<version> <bus_name> <logical_port>" *)`
- `(* X_INTERFACE_MODE = "master" | "slave" *)`
- `(* X_INTERFACE_PARAMETER = "XIL_INTERFACENAME <bus_name>, ..." *)`

### 优先级 3（自动兜底）：标准协议命名约定

当未提供 `interface` 或 `X_INTERFACE_*` 属性时，Airtl 会按标准命名约定自动识别并折叠 **AXI4 / AXI4-Lite / AXI4-Stream** 总线信号（如 `s_axi_awvalid`、`m_axis_tdata`、`m_axis_tvalid`、`m_axis_tready` 等）。

---

## 5. 层次划分、命名与 FSM 自动提取规范

### 5.1 纯互联结构容器 vs. 行为级叶子模块

为使 Blockview 层次图与架构反向提取结果清晰无噪点，推荐严格区分两类模块：

- **纯互联结构容器（Structural Container）**：凡是例化了业务子模块的父级模块，保持为纯粹的互连容器：
  - **允许**：业务子模块例化、时钟/复位/同步原语或 CDC 子模块例化、纯布线 `assign`（信号别名、位切片 `a[7:0]`、位拼接 `{a, b}`、复制 `{4{b}}`、常量绑定、结构体成员直连）。
  - **禁止**：在容器内混写 `always` / `always_ff` / `always_comb`、`function`、算术/逻辑运算或三目运算 `? :`；此类逻辑应下沉至独立的行为级叶子模块。
  - *注*：厂商原语（如 `BUFG`、`IBUFDS`、`SRLC32E` 等）与简单同步单元不计入业务子模块，可直接留在叶子模块内。
- **行为级叶子模块（Behavioral Leaf）**：承载寄存器流水、状态机、算术与控制逻辑，不例化其它业务子模块。

### 5.2 命名与端口排列规范

- **统一命名**：模块名、端口名、信号名统一采用 `lower_snake_case`。
- **方向与极性前缀/后缀**：
  - 输入 `i_*`、输出 `o_*`、双向 `io_*`；总线主端 `m_*`、从端 `s_*`；
  - 低有效复位/控制信号以 `_n` 结尾（如 `i_sys_rst_n`）；
  - 寄存器次态/现态信号推荐采用 `_d` / `_q` 后缀（如 `state_d` / `state_q`）。
- **ANSI 端口声明顺序**：`clock` → `reset` → `interface` → `data`。
- **显式命名例化连接**：始终使用 `.port_name(signal_name)` 显式映射端口，**避免**使用 `.*` 通配符隐式连接。

### 5.3 状态机（FSM）自动提取与静态检查（无需任何自定义属性）

Airtl 自动从标准 RTL 语法中提取状态机转移图，并在模块悬浮卡片中直接可视化和静态检查（**无需任何 `airtl_*` 属性**）：

- **状态定义**：使用 `typedef enum`、内联 `enum` 或 `localparam` 定义状态集合；
- **状态寄存与复位**：在 `always_ff`（或 Verilog-2001 `always @(posedge ...)`）中对状态寄存器进行**显式复位赋值**到初始状态；
- **次态转移**：在 `always_comb`（或 `always @(*)`）中使用 `case` / `casez` / `casex` 编写状态转移，并包含完备的 `default:` 分支；
- **内置静态检查（Static Lint）**：自动告警 **缺少复位态（Missing Reset State）**、**不可达状态（Unreachable State）** 与 **死胡同状态（Dead-End State）**，并在父级子系统汇总提示；
- **语义角色自动着色**：Airtl 根据常见状态命名关键词自动归类节点视觉样式：
  - 初始/空闲态：`idle`、`init`、`reset`
  - 等待/握手/忙态：`wait`、`stall`、`busy`、`ack`
  - 完成态：`done`、`finish`、`complete`
  - 异常/错误态：`err`、`fail`、`fault`、`abort`、`timeout`

---

## 6. 完整可复制示例

### 示例 1：单时钟 SystemVerilog 叶子模块（`interface.modport` + `struct` + 异步输入同步 + 标准 FSM）

```systemverilog
package dma_ctrl_pkg;
  typedef struct packed {
    logic [31:0] base_addr;
    logic [15:0] byte_len;
    logic        irq_en;
  } dma_desc_t;
endpackage

interface axis_stream_if #(
  parameter int DATA_W = 32
);
  logic [DATA_W-1:0] tdata;
  logic              tvalid;
  logic              tready;
  logic              tlast;

  modport master (output tdata, tvalid, tlast, input  tready);
  modport slave  (input  tdata, tvalid, tlast, output tready);
endinterface

module dma_frame_ctrl (
  // 1. Clock & Reset
  input  logic                    i_sys_clk,
  input  logic                    i_sys_rst_n,

  // 2. Interfaces
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  axis_stream_if.slave            s_axis_in,
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  axis_stream_if.master           m_axis_out,

  // 3. Data & Control
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  input  dma_ctrl_pkg::dma_desc_t i_cfg,
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  input  logic                    i_start,
  (* airtl_clk = "async",     airtl_rst  = "none" *)
  input  logic                    i_ext_abort,
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  output logic                    o_done,
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  output logic                    o_err
);
  // Pattern A: Inline 2-FF synchronizer for async input
  (* ASYNC_REG = "TRUE" *) logic [1:0] ext_abort_sync_q;

  always_ff @(posedge i_sys_clk or negedge i_sys_rst_n) begin
    if (!i_sys_rst_n) begin
      ext_abort_sync_q <= 2'b00;
    end else begin
      ext_abort_sync_q <= {ext_abort_sync_q[0], i_ext_abort};
    end
  end

  logic ext_abort_sync;
  assign ext_abort_sync = ext_abort_sync_q[1];

  // Standard FSM (auto-extracted & linted by Airtl with zero custom attributes)
  typedef enum logic [1:0] {
    ST_IDLE      = 2'd0,
    ST_WAIT_DATA = 2'd1,
    ST_DONE      = 2'd2,
    ST_ERR       = 2'd3
  } ctrl_state_t;

  ctrl_state_t state_q, state_d;

  always_ff @(posedge i_sys_clk or negedge i_sys_rst_n) begin
    if (!i_sys_rst_n) begin
      state_q <= ST_IDLE;
    end else begin
      state_q <= state_d;
    end
  end

  always_comb begin
    state_d           = state_q;
    s_axis_in.tready  = 1'b0;
    m_axis_out.tdata  = s_axis_in.tdata;
    m_axis_out.tvalid = 1'b0;
    m_axis_out.tlast  = s_axis_in.tlast;
    o_done            = 1'b0;
    o_err             = 1'b0;

    case (state_q)
      ST_IDLE: begin
        if (i_start && (i_cfg.byte_len != 16'd0)) begin
          state_d = ST_WAIT_DATA;
        end
      end

      ST_WAIT_DATA: begin
        s_axis_in.tready  = m_axis_out.tready;
        m_axis_out.tvalid = s_axis_in.tvalid;
        if (ext_abort_sync) begin
          state_d = ST_ERR;
        end else if (s_axis_in.tvalid && m_axis_out.tready && s_axis_in.tlast) begin
          state_d = ST_DONE;
        end
      end

      ST_DONE: begin
        o_done  = 1'b1;
        state_d = ST_IDLE;
      end

      ST_ERR: begin
        o_err   = 1'b1;
        state_d = ST_IDLE;
      end

      default: begin
        state_d = ST_IDLE;
      end
    endcase
  end
endmodule
```

### 示例 2：多时钟独立 CDC 模块（`(* airtl_cdc = "async_fifo" *)`）

```systemverilog
(* airtl_cdc = "async_fifo" *)
module cdc_async_fifo #(
  parameter int DATA_W = 32,
  parameter int ADDR_W = 4
) (
  // Write domain
  input  logic              i_wr_clk,
  input  logic              i_wr_rst_n,
  (* airtl_clk = "i_wr_clk", airtl_rstn = "i_wr_rst_n" *)
  input  logic              i_wr_en,
  (* airtl_clk = "i_wr_clk", airtl_rstn = "i_wr_rst_n" *)
  input  logic [DATA_W-1:0] i_wr_data,
  (* airtl_clk = "i_wr_clk", airtl_rstn = "i_wr_rst_n" *)
  output logic              o_wr_full,

  // Read domain
  input  logic              i_rd_clk,
  input  logic              i_rd_rst_n,
  (* airtl_clk = "i_rd_clk", airtl_rstn = "i_rd_rst_n" *)
  input  logic              i_rd_en,
  (* airtl_clk = "i_rd_clk", airtl_rstn = "i_rd_rst_n" *)
  output logic              o_rd_valid,
  (* airtl_clk = "i_rd_clk", airtl_rstn = "i_rd_rst_n" *)
  output logic [DATA_W-1:0] o_rd_data,
  (* airtl_clk = "i_rd_clk", airtl_rstn = "i_rd_rst_n" *)
  output logic              o_rd_empty
);
  // Gray-code pointer sync & dual-port memory implementation ...
endmodule
```

### 示例 3：纯互联结构容器模块（Structural Container + 可选 `airtl_arch` / `airtl_role`）

```systemverilog
(* airtl_arch = "def_dma_subsys" *)
module dma_subsys_top (
  // Clocks & Resets
  input  logic                    i_wr_clk,
  input  logic                    i_wr_rst_n,
  input  logic                    i_sys_clk,
  input  logic                    i_sys_rst_n,
  (* airtl_role = "clk" *)
  output logic                    o_dbg_clk,

  // Interfaces
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  axis_stream_if.master           m_axis_out,

  // Data & Control
  (* airtl_clk = "i_wr_clk",  airtl_rstn = "i_wr_rst_n" *)
  input  logic                    i_wr_en,
  (* airtl_clk = "i_wr_clk",  airtl_rstn = "i_wr_rst_n" *)
  input  logic [31:0]             i_wr_data,
  (* airtl_clk = "i_wr_clk",  airtl_rstn = "i_wr_rst_n" *)
  output logic                    o_wr_full,
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  input  dma_ctrl_pkg::dma_desc_t i_cfg,
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  input  logic                    i_start,
  (* airtl_clk = "async",     airtl_rst  = "none" *)
  input  logic                    i_ext_abort,
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  output logic                    o_done,
  (* airtl_clk = "i_sys_clk", airtl_rstn = "i_sys_rst_n" *)
  output logic                    o_err
);
  axis_stream_if #(.DATA_W(32)) fifo_to_ctrl_if();
  logic rd_empty;

  // Pure-wiring assign only (no always / arithmetic / ternary)
  assign o_dbg_clk             = i_sys_clk;
  assign fifo_to_ctrl_if.tlast = 1'b0;

  cdc_async_fifo #(
    .DATA_W (32),
    .ADDR_W (4)
  ) u_cdc_fifo (
    .i_wr_clk   (i_wr_clk),
    .i_wr_rst_n (i_wr_rst_n),
    .i_wr_en    (i_wr_en),
    .i_wr_data  (i_wr_data),
    .o_wr_full  (o_wr_full),
    .i_rd_clk   (i_sys_clk),
    .i_rd_rst_n (i_sys_rst_n),
    .i_rd_en    (fifo_to_ctrl_if.tready),
    .o_rd_valid (fifo_to_ctrl_if.tvalid),
    .o_rd_data  (fifo_to_ctrl_if.tdata),
    .o_rd_empty (rd_empty)
  );

  // If combinational inversion/glue is required, place it inside a leaf adapter module.
  dma_frame_ctrl u_frame_ctrl (
    .i_sys_clk   (i_sys_clk),
    .i_sys_rst_n (i_sys_rst_n),
    .s_axis_in   (fifo_to_ctrl_if),
    .m_axis_out  (m_axis_out),
    .i_cfg       (i_cfg),
    .i_start     (i_start),
    .i_ext_abort (i_ext_abort),
    .o_done      (o_done),
    .o_err       (o_err)
  );
endmodule
```

### 示例 4：纯 Verilog-2001 模块（`(* airtl_* *)` + Vivado `X_INTERFACE_INFO` 兼容）

```verilog
module axis_pkt_meter #(
  parameter DATA_W = 32
) (
  (* X_INTERFACE_INFO = "xilinx.com:signal:clock:1.0 i_clk CLK" *)
  (* X_INTERFACE_PARAMETER = "XIL_INTERFACENAME i_clk, ASSOCIATED_BUSIF s_axis, ASSOCIATED_RESET i_rst_n" *)
  input  wire              i_clk,
  (* X_INTERFACE_INFO = "xilinx.com:signal:reset:1.0 i_rst_n RST" *)
  (* X_INTERFACE_PARAMETER = "XIL_INTERFACENAME i_rst_n, POLARITY ACTIVE_LOW" *)
  input  wire              i_rst_n,

  (* X_INTERFACE_MODE = "slave" *)
  (* X_INTERFACE_INFO = "xilinx.com:interface:axis:1.0 s_axis TDATA" *)
  (* airtl_clk = "i_clk", airtl_rstn = "i_rst_n" *)
  input  wire [DATA_W-1:0] s_axis_tdata,
  (* X_INTERFACE_INFO = "xilinx.com:interface:axis:1.0 s_axis TVALID" *)
  (* airtl_clk = "i_clk", airtl_rstn = "i_rst_n" *)
  input  wire              s_axis_tvalid,
  (* X_INTERFACE_INFO = "xilinx.com:interface:axis:1.0 s_axis TREADY" *)
  (* airtl_clk = "i_clk", airtl_rstn = "i_rst_n" *)
  output wire              s_axis_tready,
  (* X_INTERFACE_INFO = "xilinx.com:interface:axis:1.0 s_axis TLAST" *)
  (* airtl_clk = "i_clk", airtl_rstn = "i_rst_n" *)
  input  wire              s_axis_tlast,

  (* airtl_clk = "i_clk", airtl_rstn = "i_rst_n" *)
  output reg  [31:0]       o_pkt_cnt
);
  assign s_axis_tready = 1'b1;

  always @(posedge i_clk or negedge i_rst_n) begin
    if (!i_rst_n) begin
      o_pkt_cnt <= 32'd0;
    end else if (s_axis_tvalid && s_axis_tready && s_axis_tlast) begin
      o_pkt_cnt <= o_pkt_cnt + 32'd1;
    end
  end
endmodule
```

---

## 7. 外部 AI Agent 即贴即用兼容规则

将以下任一规则块直接复制到项目根目录的 `AGENTS.md`、`CLAUDE.md`、`.cursorrules` 或自定义 Agent 系统提示词中，即可让 Claude Code、Codex、Cursor、Antigravity、DSH 等外部 AI Agent 自动生成 100% 兼容 Airtl 的 Verilog / SystemVerilog 代码。

### 中文版规则片段（可直接粘贴）

````markdown
## Airtl Verilog / SystemVerilog 兼容规范

编写或修改任何 `.v` / `.sv` RTL 代码时，必须严格遵守以下 Airtl 兼容约定（仅使用 IEEE 1364 / IEEE 1800 标准 `(* ... *)` 属性，对 Vivado/Quartus/Verilator/VCS/Questa 综合与仿真零影响）：

1. **逐端口显式标注时钟与复位域**：
   - 模块中**每个非时钟、非复位端口**（含 `typedef struct packed` 与 `interface.modport` 端口）必须显式标注 `(* airtl_clk = "<local_clk_port>", airtl_rstn = "<local_rst_n_port>" *)`（低有效复位）或 `(* airtl_clk = "<local_clk_port>", airtl_rst = "<local_rst_port>" *)`（高有效复位，或 `"!<local_rst_n_port>"` / `"none"`）。
   - 特殊端口：`airtl_clk` 可取 `"async"` / `"static"` / `"combinational"`（通常配合 `airtl_rst = "none"`）。
   - **严禁**在 `module` 头部放置 `airtl_clk` / `airtl_rst` / `airtl_rstn` / `airtl_domain`，也不要对新代码使用 `airtl_ports` 通配符；所有属性值必须为非空双引号字符串且只引用本模块本地端口名；同一端口不可同时写 `airtl_rst` 与 `airtl_rstn`。
   - 透传/输出/未被引用的时钟或复位端口可加 `(* airtl_role = "clk" *)` / `(* airtl_role = "rst" *)`。
2. **标准 CDC 模式**：
   - 单 bit 异步输入：端口标 `(* airtl_clk = "async", airtl_rst = "none" *)`，内部使用带 `(* ASYNC_REG = "TRUE" *)` 的 2-FF 同步器。
   - 独立 CDC 模块：`module` 头部标 `(* airtl_cdc = "async_fifo"|"2ff_sync"|"pulse"|"handshake"|"reset_sync"|"custom" *)`，各时钟域端口分别标注各自的本地时钟/复位端口。
3. **总线折叠与层次规范**：
   - SystemVerilog 优先使用 `interface` + `modport`（`lower_snake_case_if`，主端 `m_*`、从端 `s_*`）表达双向/握手总线，使用 `typedef struct packed`（`*_t`）表达单向载荷；Verilog-2001 兼容使用 `X_INTERFACE_INFO` / `X_INTERFACE_MODE`。
   - 例化业务子模块的父级容器保持纯互联（仅子模块例化 + 纯布线 `assign` 别名/切片/拼接/常量，不混写 `always` 或算术/三目运算）；端口按 `clock -> reset -> interface -> data` 排列；例化始终使用显式 `.port(sig)`，禁止 `.*`。
4. **FSM 自动识别**：使用 `typedef enum` / `localparam` + `always_ff` 显式复位到初始态 + `always_comb` `case` 含 `default:` 分支，状态命名优先包含 `idle/init/reset`、`wait/stall/busy/ack`、`done/finish/complete`、`err/fail/fault/abort/timeout`。
````

### English Rules Snippet (Copy-Paste Ready)

````markdown
## Airtl Verilog / SystemVerilog Compatibility Rules

When authoring or editing `.v` / `.sv` RTL, follow these Airtl compatibility rules (pure IEEE 1364 / IEEE 1800 `(* ... *)` attributes; zero impact on Vivado, Quartus, Yosys, Verilator, VCS, Xcelium, or Questa):

1. **Explicit per-port clock & reset annotations**:
   - Annotate **every non-clock, non-reset port** (including `typedef struct packed` and `interface.modport` ports) with `(* airtl_clk = "<local_clk_port>", airtl_rstn = "<local_rst_n_port>" *)` (active-low) or `(* airtl_clk = "<local_clk_port>", airtl_rst = "<local_rst_port>" *)` (active-high, or `"!<local_rst_n_port>"` / `"none"`).
   - Special non-synchronous domains: `airtl_clk = "async" | "static" | "combinational"` (typically paired with `airtl_rst = "none"`).
   - **Never** place `airtl_clk`, `airtl_rst`, `airtl_rstn`, or `airtl_domain` on the `module` header, and do not use legacy `airtl_ports` globs in new RTL. Values must be non-empty double-quoted strings naming ports local to the same module. Never combine `airtl_rst` and `airtl_rstn` on the same port.
   - Optionally tag pass-through, output, or unreferenced clock/reset pins with `(* airtl_role = "clk" *)` or `(* airtl_role = "rst" *)`.
2. **Recognized CDC patterns**:
   - Inline sync: mark unsynchronized inputs `(* airtl_clk = "async", airtl_rst = "none" *)` and synchronize internally (e.g., 2-FF chain with `(* ASYNC_REG = "TRUE" *)`).
   - Standalone CDC module: mark the `module` header `(* airtl_cdc = "async_fifo"|"2ff_sync"|"pulse"|"handshake"|"reset_sync"|"custom" *)` and annotate each port with its own local clock/reset.
3. **Bus folding & clean hierarchy**:
   - In SystemVerilog, prefer native `interface` + `modport` (`lower_snake_case_if`, `m_*` master, `s_*` slave) for handshake/bidirectional buses and `typedef struct packed` (`*_t` in `*_pkg.sv`) for unidirectional payloads; in Verilog-2001, use standard `X_INTERFACE_INFO` / `X_INTERFACE_MODE`.
   - Keep structural parent containers pure interconnect (submodule instances + pure-wiring `assign` aliases/slices/concats/constants only—no `always`, `function`, arithmetic, or ternary ops); put sequential/combinational logic in leaf modules. Order ANSI ports `clock -> reset -> interface -> data`, use `lower_snake_case` (`i_`/`o_`/`io_`, `_n`, `_d`/`_q`), and use explicit named `.port(sig)` connections (never `.*`).
4. **Auto-extracted FSMs (zero custom attributes)**: Use `typedef enum` / `localparam` + explicit reset assignment in `always_ff` + `case` with `default:` in `always_comb`; use standard role names (`idle/init/reset`, `wait/stall/busy/ack`, `done/finish/complete`, `err/fail/fault/abort/timeout`).
````

---

## 8. 常见问题排查与快速自检表

| 现象 | 常见原因 | 解决方法 |
| :--- | :--- | :--- |
| Blockview 中某端口未按时钟域着色（显示未绑定） | 该端口遗漏了 `airtl_clk` / `airtl_rst(n)`，或填写了父级连线名而非本模块本地时钟端口名 | 在该端口前补齐 `(* airtl_clk = "<local_clk_port>", airtl_rstn = "<local_rst_n_port>" *)`，确认端口名与本模块声明完全一致。 |
| 合法的跨时钟连线被标为**红色未规划 CDC**而非**琥珀色计划 CDC** | 同步模块头未标注 `(* airtl_cdc = "..." *)`，或异步输入端未标注 `airtl_clk = "async"` | 独立 CDC 模块在 `module` 头部加 `(* airtl_cdc = "async_fifo" \| "2ff_sync" \| ... *)`；就地同步的异步输入口标 `(* airtl_clk = "async", airtl_rst = "none" *)`。 |
| 透传/输出时钟端口未被识别为时钟域源 | 该时钟引脚未被同模块任何数据端口引用 | 在该引脚声明前添加 `(* airtl_role = "clk" *)`（复位引脚同理加 `(* airtl_role = "rst" *)`）。 |
| 多根相关信号未自动折叠为总线 | 未使用 `interface.modport`、`X_INTERFACE_INFO` 或标准 AXI/AXIS 命名 | SystemVerilog 改用 `interface` + `modport`（或单向 `typedef struct packed`）；Verilog-2001 补充 `X_INTERFACE_INFO` / `X_INTERFACE_MODE`。 |
| 模块悬浮卡片未提取出状态机（FSM）图或报静态检查告警 | 状态寄存器未在 `always_ff` 中显式复位、`case` 缺少 `default:` 分支、或存在不可达/无出边死胡同状态 | 使用 `typedef enum` / `localparam`，确保 `always_ff` 复位到初始状态（如 `ST_IDLE`），`case` 补齐 `default:` 并修复不可达/死胡同转移。 |
| 架构反向提取或 Blockview 出现多余零碎胶水逻辑 | 结构容器模块内混写了 `always`、算术或三目运算，或使用了 `.*` 隐式连接 | 将容器模块保持为纯子模块例化 + 纯布线 `assign`，把组合/时序胶水逻辑下沉到独立叶子模块，并改用显式 `.port(sig)` 连接。 |
