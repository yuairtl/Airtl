# Airtl DSH Client session binding plugin

This small DSH Client plugin reports the actual Session shown in a session-scoped Conversation slot. It resolves `workspaceId` from the official workspace snapshot's `sessionIds` membership and reports nothing when the membership is missing or ambiguous.

It also adds a **Sessions** control to the Conversation header. In Airtl's narrow editor panel, this opens DSH's own workspace/session sidebar through the public `ctx.layout.toggleSidebar()` action. The chat, composer, attachments, tool cards, approvals, model controls, and settings remain DSH-owned UI.

The plugin sends a receipt only when the Airtl Webview bridge exists. A standalone DSH Web page continues to work without it. The VS Code host must validate the receipt against its current project and panel generation before storing a binding.

The package ships inside Airtl. The user explicitly starts profile installation through **Airtl: Install Airtl Session Binding into DSH**; Airtl first validates the package with DSH's Plugin Manager and asks before adding it to the active DSH profile. Extension activation does not change the DSH profile. The host half has no React dependency; the browser half is emitted in DSH's `__ModuleLoader__` bundle format.

Staged copies are immutable and keyed by package version plus a SHA-256 digest of the allowlisted package files. If an Airtl update changes this plugin, the setup command asks before replacing the old DSH bundle, preserves whether it was enabled, and attempts to restore the old source if installation of the new bundle fails. A DSH response that requires a Host restart is reported as such.
