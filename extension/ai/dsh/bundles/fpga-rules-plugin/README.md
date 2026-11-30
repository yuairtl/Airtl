# Airtl DSH FPGA rules

This Host bundle contributes a short, static RTL/FPGA/SoC guidance section to DSH's official system-prompt registry. Because DSH assembles registered sections for every Agent step, the rules remain available across turns and context compaction; they are not sent as a one-time chat message.

The rules defer to Airtl's extracted project facts when those tools or context are available, prohibit invented connectivity, distinguish source evidence from inference, and require explicit user authorization before changing design files. AMD Ross skills are treated as workflow instructions; live Vivado access is available only when the corresponding MCP tools are actually present in the current DSH session. Missing tools or skills must be reported as unavailable rather than simulated.

Install or update through Airtl's **Install FPGA rules in DSH** command. Airtl stages the bundle by content hash, asks before changing the active DSH Host profile, and preserves whether the bundle was enabled. If a replacement fails after the old bundle is removed, Airtl attempts to reinstall the previous source and enabled state.

When DSH reports the profile change as applied, enabled rules are included while it assembles subsequent model requests. When DSH reports `restart-required`, restart the Host before relying on the changed rules. Session history is preserved; changing the bundle does not rewrite previous messages. Rule updates are versioned by both package version and file contents, so edits take effect even if the package version was not bumped.

## User custom rules (`airtl/rules/*.md`)

Users can extend the built-in RTL/FPGA/SoC rules without modifying this bundle by placing UTF-8 Markdown (`*.md`) files in `<DSH_HOME>/airtl/rules/` (resolved from `AIRTL_DSH_HOME` or `DSH_HOME`). Airtl never overwrites `airtl/rules/` during upgrades. On each prompt assembly, the plugin safely reads up to 16 non-empty `*.md` files (64 KiB total) in lexicographical order—skipping dotfiles, directories, and symlinks escaping `airtl/rules/`—and appends them under `## User Custom FPGA / RTL Rules`. Missing or empty `airtl/rules/` directories are ignored silently.
