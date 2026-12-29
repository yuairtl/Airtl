# Airtl User Guide

This guide explains how to install **Airtl 2.1.2**, select a project, use **Architecture Design**, **Blockview** (clock/reset domains & CDC), **module-scoped floating card AI chat**, **Full RTL Analysis**, and configure AI engines (**Antigravity / Codex / DSH**). For Chinese, see [使用指南.md](使用指南.md).

## 1. What Airtl does

- **Architecture Design workbench**: Supports both forward architecture planning and **one-click reverse extraction from existing RTL projects**, multi-level subsystem drill-down with per-level viewport memory, **unified weighted left-to-right dataflow & centered control-hub auto-layout**, **FSM visualization and static lint** (missing reset state, unreachable states, dead-end states), clock/reset domain planning, and AI architecture draft review.
- **Blockview clock/reset domain & CDC visualization**: Renders instances, ports, buses, and net connectivity in a single schematic view using **exact SCC cycle breaking and physical total-bit weighted left-right ranking** (primary dataflow and pure sinks like ILA/terminal comb blocks stay to the right of their drivers, cross-stage control hubs center naturally, and bus folding/unfolding preserves layout order) for Verilog / SystemVerilog / VHDL projects and Vivado Block Design / IP boundaries (plain RTL does not require a `.bd` file). Use the top domain bar to color-code and filter clock/reset domains, identify multi-clock modules, and distinguish **Planned CDC** vs. **Unplanned CDC** with dashed styles.
- **Module-scoped floating card AI chat & one-click main-session locate**: Hover any module in Architecture Design or Blockview to ask questions or review strictly isolated per-module AI discussions and compact thinking summaries right inside the card. **Click any module-attributed message to jump and highlight its exact position in the main Agent session**.
- **Full RTL Analysis & Vivado workflows**: Uses Airtl's native read-only fact tools to generate project overviews and per-module summaries with persistent caching. Supports shared main-session or dedicated `[Full Analysis]` session modes, automatically skips low-level Xilinx/AMD primitives (such as `SRLC32E` and `BUFG`), aborts immediately on quota/provider errors, and provides one-click retry for failed modules, alongside module explanation, IP port lookup, and Vivado simulation/synthesis/implementation/bitstream workflows.
- **SystemVerilog IntelliSense & EDA themes**: Built-in `.v/.vh/.sv/.svh` syntax highlighting and project-wide IntelliSense (go-to-definition, references, hover, context-aware completion including valid `struct` members, instantiation signatures, and local rename), plus 5 built-in FPGA/IC EDA themes with workbench sync and EN/ZH UI switching.

Vivado does not need to be installed or running to browse HDL projects, design architecture, view Blockview, use SystemVerilog IntelliSense, or run AI RTL analysis. Local Vivado and a valid license are only required when executing Vivado simulation, synthesis, implementation, or bitstream generation.

## 2. Prerequisites

| Item | When needed | Details |
| --- | --- | --- |
| VS Code | Required | VS Code 1.126.0 or later is recommended. |
| Airtl 2.1.2 Extension | Required | Available for **Windows x64** (`airtl-2.1.2-win32-x64.vsix`), **Linux x64** (`airtl-2.1.2-linux-x64.vsix`), and **Linux ARM64** (`airtl-2.1.2-linux-arm64.vsix`). GCC/MinGW is not required. |
| AI Engine | To use AI features | Connects **Antigravity / Codex / DSH**. For the optional standalone DSH runtime, download `AirtlToolchainSetup.exe` (Windows x64) or `airtl-toolchain-linux-x64.run` (Linux x64) from [GitHub Releases (`v2.1.2`)](https://github.com/yuairtl/Airtl/releases/tag/v2.1.2) (isolated from your system Node/DSH). |
| Model Provider | To use AI features | Sign in or configure your model provider in your chosen AI engine. Provider charges depend on your chosen model service. |
| Vivado | To run simulation, synthesis, implementation, or bitstream generation | Local Vivado installation with valid device/feature licenses. |
| Airtl Core Authorization | To use native core features | The compiled native binaries require internet access for online trial authorization and are governed by [LICENSE](LICENSE). |

## 3. Install the extension

1. **Option 1 (Recommended)**: Install **Airtl** (`yuairtl.airtl`) directly from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=yuairtl.airtl); VS Code automatically selects the matching platform package (Windows x64, Linux x64, or Linux ARM64).
2. **Option 2 (Offline VSIX)**: Download `airtl-2.1.2-win32-x64.vsix`, `airtl-2.1.2-linux-x64.vsix`, or `airtl-2.1.2-linux-arm64.vsix` from this repository (verify with [`SHA256SUMS.txt`](SHA256SUMS.txt)), then open Extensions → `...` → **Install from VSIX...**.
3. Reload VS Code if prompted.

## 4. Configure an AI engine (Optional)

Airtl 2.1.2 supports connecting **Antigravity / Codex / DSH** (selectable via `airtl.aiEngine` or the AI panel):

- **Codex (native login reuse & cross-channel auto-discovery)**: Directly reuses your local Codex login and `~/.codex` configuration (ChatGPT, OS Keyring, `auth.json`, or custom providers — never modifies `~/.codex`); automatically discovers Codex CLI, official Windows Codex Desktop App (MSIX), macOS Codex.app, and VS Code `openai.chatgpt-*` bundled binaries, exposing dynamic models and reasoning efforts losslessly (prompts `codex login` if unauthenticated).
- **Antigravity**: Uses your local Antigravity installation directly for the main Agent panel, module floating card chats, and Full RTL Analysis.
- **DSH (optional standalone runtime toolchain)**: Download the installer for your platform from [GitHub Releases (`v2.1.2`)](https://github.com/yuairtl/Airtl/releases/tag/v2.1.2) and run it once (verify with [`SHA256SUMS.txt`](SHA256SUMS.txt)):
  - **Windows x64**: Double-click `AirtlToolchainSetup.exe` (no administrator privileges required; default path `%LOCALAPPDATA%\Airtl\toolchain`).
  - **Linux x64**: Run:
    ```bash
    chmod +x airtl-toolchain-linux-x64.run && ./airtl-toolchain-linux-x64.run
    ```
    (no root privileges required; default path `~/.local/share/airtl/toolchain`).
  - No VS Code restart is needed after installation — click **Retry Connect** in the Airtl AI panel to start immediately.

## 5. Typical workflow

1. **Open and select a project**: Open your Vivado project or HDL workspace folder in VS Code, open the **Airtl** view from the left Activity Bar, and select your project source (`.xpr`, project Tcl, or HDL top-level source).
2. **Browse hierarchy & Blockview (Clock/Reset Domains & CDC)**:
   - Click an instance in **Project Sources** to jump to its parent instantiation, or double-click to open its module definition.
   - Click any module in **Block Design Tree** to open **Blockview**; use the top clock/reset domain bar to filter and color-code domains, inspect multi-clock badges, and review Planned vs. Unplanned CDC links.
3. **Architecture Design**:
   - Open the **Architecture Design** workbench to plan modules, ports, buses, and clock/reset domains from scratch, or click reverse extract to derive an architecture skeleton from your existing RTL project.
   - Double-click subsystems to drill down and use breadcrumbs to navigate back (viewport zoom/pan is remembered per level); hover modules to inspect FSM diagrams and static lint warnings.
4. **Module floating card AI chat & main-session locate**:
   - Hover any module in Architecture Design or Blockview to discuss that module inside its isolated floating card and review compact thinking summaries.
   - Click any module-attributed message in the card to jump directly to and highlight that message in the main Agent session.
5. **Full RTL Analysis**:
   - Run Full RTL Analysis in either shared main-session mode or dedicated `[Full Analysis]` session mode; low-level primitives are skipped automatically, results are cached across reloads, and any failed module can be retried with one click from the context menu.

## 6. Verilog / SystemVerilog Extensions, Themes & Language

- For standard `(* airtl_* *)` clock/reset domain and CDC attributes, bus folding, FSM extraction conventions, and copy-paste rules for external AI agents (Claude Code, Codex, Cursor, Antigravity, DSH, etc.), see [Verilog/SystemVerilog Extensions & External Agent Guide](VERILOG_EXTENSIONS.md).
- Choose from 5 built-in Airtl EDA themes in VS Code Color Themes and control workbench syncing via `airtl.ui.syncWorkbenchTheme`.
- Switch UI language via `airtl.uiLanguage` (`auto` / `zh-cn` / `en`), and toggle SystemVerilog IntelliSense via `airtl.systemverilog.intelliSense.enabled`.

## 7. Licensing & Support

Airtl requires an internet connection and is currently free for everyone to try. See [LICENSE](LICENSE) for details.

- Email: yuairtl@outlook.com
- WeChat Official Account: Airtl
- X: @yuairtl
