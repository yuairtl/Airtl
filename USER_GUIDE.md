# Airtl User Guide

This guide explains how to install Airtl 2.0.0, select a project, use Block Design View and Architecture Design, and install the standalone DSH AI runtime toolchain. For Chinese, see [使用指南.md](使用指南.md).

## 1. What Airtl does

- Browse Verilog, SystemVerilog, and VHDL module hierarchies in the VS Code Airtl sidebar, open module definitions/instantiations, and inspect XDC constraints.
- Use **Block Design View** to visualize module scopes, ports, buses, and connections from Vivado BD projects or pure HDL source (no `.bd` file required for plain RTL).
- Use **Architecture Design** to draw and edit module/link architecture diagrams with auto-layout, undo/redo, and source links.
- Run AI-assisted RTL overview and per-module analysis, module explanations, IP port lookup, and Vivado simulation/synthesis/implementation/bitstream workflows through Airtl's isolated DSH runtime toolchain and native MCP tools.

Vivado does not need to be installed or running to browse HDL projects, view Block Design, use SystemVerilog IntelliSense, or run AI RTL code analysis. Local Vivado and a valid license are only required when executing Vivado simulation, synthesis, implementation, or bitstream generation.

## 2. Prerequisites

| Item | When needed | Details |
| --- | --- | --- |
| VS Code | Required | VS Code 1.126.0 or later is recommended. |
| Airtl 2.0.0 VSIX | Required | Separate **Windows x64** (`airtl-2.0.0-win32-x64.vsix`) and **Linux x64** (`airtl-2.0.0-linux-x64.vsix`) packages. GCC/MinGW is not required. |
| Standalone AI Runtime Toolchain | To use AI features | Download `AirtlToolchainSetup.exe` (Windows x64) or `airtl-toolchain-linux-x64.run` (Linux x64) from [GitHub Releases (`v2.0.0`)](https://github.com/yuairtl/Airtl/releases/tag/v2.0.0). Fully isolated from your system Node/DSH. |
| Model Provider | To use AI features | Configure your own model provider/API key inside DSH. Provider charges depend on your chosen model service. |
| Vivado | To run simulation, synthesis, implementation, or bitstream generation | Local Vivado installation with valid device/feature licenses. |
| Airtl Core Authorization | To use native core features | The compiled native binaries require internet access for online trial authorization and are governed by [LICENSE](LICENSE). |

## 3. Install the extension

1. Install **Airtl** directly from the VS Code Marketplace (`yuairtl.airtl`), **or** download `airtl-2.0.0-win32-x64.vsix` / `airtl-2.0.0-linux-x64.vsix` and install via Extensions → `...` → **Install from VSIX...**.
2. Reload VS Code if prompted.

## 4. Install the Standalone AI Runtime Toolchain (Optional, for AI features)

Airtl 2.0.0 keeps the VSIX lightweight (~12–15 MB) by shipping the DSH + Node AI runtime separately under [GitHub Releases](https://github.com/yuairtl/Airtl/releases):

- **Windows x64**: Download and double-click `AirtlToolchainSetup.exe` (no administrator privileges required; default path `%LOCALAPPDATA%\Airtl\toolchain`).
- **Linux x64**: Download `airtl-toolchain-linux-x64.run` and run:
  ```bash
  chmod +x airtl-toolchain-linux-x64.run && ./airtl-toolchain-linux-x64.run
  ```
  (no root privileges required; default path `~/.local/share/airtl/toolchain`).
- No VS Code restart is needed after installation — click **Retry Connect** in the Airtl AI panel to start immediately.

## 5. Open a project and browse Blockview / Architecture

1. Open your Vivado project or HDL workspace folder in VS Code.
2. Open the **Airtl** view from the left Activity Bar and select your project source (`.xpr`, project Tcl, or HDL top-level source).
3. Click a module in **Project Sources** to jump to its instantiation, double-click to open its definition, or right-click → **Open Block Design for Module** to open Blockview.
4. Use the **AI** actions on the project or any module to run full RTL overview + per-module analysis (cached per workspace and linked into Blockview hover cards) or ask questions in the workspace's single persistent DSH session.

## 6. Licensing & Support

Readable extension code and documentation in this repository are licensed under [LICENSE-APACHE-2.0](LICENSE-APACHE-2.0). Compiled native core binaries do not include C/C++ source code and are governed by [LICENSE](LICENSE). Workflow skill placeholders under `ref_skill/` contain placeholder text (`需写入prompts `); provide your own skills or contact Airtl for ready-made skills, environment setup, or offline licensing.

- Email: yuairtl@outlook.com
- WeChat Official Account: Airtl
- X: @yuairtl
