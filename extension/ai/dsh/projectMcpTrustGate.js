'use strict';

// Layer 4 Two-Factor Project MCP Trust Gate (`SEC-1`).
// Factor 1: VS Code Workspace Trust (`vscode.workspace.isTrusted === true`).
// Factor 2: Explicit user confirmation of normalized project MCP server
//           name, command/URL, arguments, and `configSha256` via daemon
//           `dsh.approveProjectMcp` RPC.

function isZhLocale(vscode) {
  return String(vscode?.env?.language || '').toLowerCase().startsWith('zh');
}

function isMcpConfigPath(fsPath) {
  if (typeof fsPath !== 'string' || !fsPath.trim()) return false;
  const norm = fsPath.replace(/\\/g, '/').toLowerCase();
  return norm.endsWith('/.airtl/mcp.json') || norm.endsWith('/.vscode/mcp.json');
}

function normalizePendingItem(raw, fallbackName = '') {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.approved === true) return null;
  const serverName = String(raw.serverName || raw.name || fallbackName || '').trim();
  const configSha256 = String(raw.configSha256 || raw.sha256 || raw.hash || '').trim();
  if (!serverName || !configSha256) return null;
  const args = Array.isArray(raw.args)
    ? raw.args.map(a => String(a ?? '')).filter(Boolean)
    : [];
  return {
    serverName,
    configSha256,
    transport: String(raw.transport || raw.type || 'stdio'),
    command: String(raw.command || ''),
    args,
    url: String(raw.url || ''),
    sourceFile: String(raw.sourceFile || raw.source || ''),
  };
}

function extractPendingProjectMcps(statusRes) {
  if (!statusRes || typeof statusRes !== 'object') return [];
  const root = (statusRes.result && typeof statusRes.result === 'object')
    ? { ...statusRes, ...statusRes.result }
    : statusRes;
  const candidates =
    root.pendingProjectMcps ??
    root.pending ??
    root.unapprovedProjectMcps ??
    root.unapproved ??
    root.pendingServers ??
    null;

  const out = [];
  const seen = new Set();
  const pushItem = (item, keyHint = '') => {
    const norm = normalizePendingItem(item, keyHint);
    if (!norm) return;
    const dedupe = `${norm.serverName}::${norm.configSha256}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    out.push(norm);
  };

  if (Array.isArray(candidates)) {
    for (const entry of candidates) pushItem(entry);
  } else if (candidates && typeof candidates === 'object') {
    for (const [name, entry] of Object.entries(candidates)) pushItem(entry, name);
  } else if (Array.isArray(root.servers)) {
    for (const entry of root.servers) {
      if (entry && entry.approved === false) pushItem(entry);
    }
  }
  return out;
}

function formatCommandSummary(entry) {
  if (entry.command) {
    return entry.args.length ? `${entry.command} ${entry.args.join(' ')}` : entry.command;
  }
  if (entry.url) return entry.url;
  return entry.transport || 'stdio';
}

function createProjectMcpTrustGate({
  vscode,
  daemonRpc,
  getWorkspaceFolderPath = () => '',
  onConfigUpdated = null,
  output = { appendLine() {} },
} = {}) {
  const disposables = [];
  const declinedInSession = new Set();
  let activePromptChain = Promise.resolve({ ok: true, trusted: false, pending: [], approved: [] });
  let disposed = false;

  const isWorkspaceTrusted = () => Boolean(vscode?.workspace?.isTrusted);

  const runCheckAndPrompt = async ({ interactive = false } = {}) => {
    if (disposed) return { ok: false, disposed: true, pending: [], approved: [] };
    const zh = isZhLocale(vscode);
    const trusted = isWorkspaceTrusted();
    const workspaceFolderPath = String(getWorkspaceFolderPath?.() || '').trim();

    if (!trusted) {
      if (interactive) {
        await vscode?.window?.showWarningMessage?.(
          zh
            ? '当前 VS Code 工作区尚未受信任（Untrusted Workspace），已禁用工程级自定义 MCP 服务。请先授予工作区信任后再审批。'
            : 'This VS Code workspace is untrusted; project MCP servers are disabled. Grant Workspace Trust before approving project MCP servers.',
        );
      }
      return { ok: true, trusted: false, pending: [], approved: [] };
    }

    if (interactive) {
      declinedInSession.clear();
    }

    let statusRes = null;
    try {
      statusRes = await daemonRpc('dsh.approveProjectMcp', {
        action: 'status',
        ...(workspaceFolderPath ? { workspaceFolderPath } : {}),
      });
    } catch (err) {
      output?.appendLine?.(`[dsh:mcp-trust] status probe failed: ${err?.message || err}`);
      if (interactive) {
        await vscode?.window?.showErrorMessage?.(
          zh
            ? `读取工程 MCP 审批状态失败：${err?.message || err}`
            : `Failed to query project MCP approval status: ${err?.message || err}`,
        );
      }
      return { ok: false, trusted: true, pending: [], approved: [], error: err?.message || String(err) };
    }

    const pending = extractPendingProjectMcps(statusRes);
    if (!pending.length) {
      if (interactive) {
        await vscode?.window?.showInformationMessage?.(
          zh
            ? '当前工程没有待审批的自定义 MCP 服务。'
            : 'No unapproved project MCP servers are pending for this workspace.',
        );
      }
      return { ok: true, trusted: true, pending: [], approved: [] };
    }

    const approveLabel = zh ? '批准并启用' : 'Approve MCP Server';
    const ignoreLabel = zh ? '暂不启用' : 'Ignore';
    const approved = [];

    for (const entry of pending) {
      if (disposed) break;
      const declineKey = `${workspaceFolderPath}::${entry.serverName}::${entry.configSha256}`;
      if (!interactive && declinedInSession.has(declineKey)) continue;

      const cmdSummary = formatCommandSummary(entry);
      const shortSha = entry.configSha256.slice(0, 12);
      const promptMsg = zh
        ? `检测到工程级 MCP 服务 "${entry.serverName}"（命令/端点: ${cmdSummary}，配置指纹: ${shortSha}…）。确认信任并允许在当前工程会话中启动吗？`
        : `Project MCP server "${entry.serverName}" requires approval (command/target: ${cmdSummary}, sha256: ${shortSha}…). Allow it for this workspace?`;

      const picked = typeof vscode?.window?.showWarningMessage === 'function'
        ? await vscode.window.showWarningMessage(promptMsg, approveLabel, ignoreLabel)
        : undefined;

      if (picked === approveLabel) {
        try {
          const approveRes = await daemonRpc('dsh.approveProjectMcp', {
            action: 'approve',
            ...(workspaceFolderPath ? { workspaceFolderPath } : {}),
            serverName: entry.serverName,
            configSha256: entry.configSha256,
          });
          if (!approveRes || approveRes.ok !== false) {
            approved.push(entry.serverName);
            declinedInSession.delete(declineKey);
          }
        } catch (err) {
          output?.appendLine?.(`[dsh:mcp-trust] approve failed for ${entry.serverName}: ${err?.message || err}`);
        }
      } else {
        declinedInSession.add(declineKey);
      }
    }

    if (approved.length > 0 && typeof onConfigUpdated === 'function') {
      try { await onConfigUpdated({ approved, reason: 'mcp-approved' }); } catch (_) {}
    }

    return { ok: true, trusted: true, pending, approved };
  };

  const checkAndPrompt = (opts = {}) => {
    activePromptChain = activePromptChain
      .catch(() => {})
      .then(() => runCheckAndPrompt(opts));
    return activePromptChain;
  };

  if (typeof vscode?.workspace?.onDidGrantWorkspaceTrust === 'function') {
    try {
      const sub = vscode.workspace.onDidGrantWorkspaceTrust(() => {
        if (disposed) return;
        Promise.resolve(onConfigUpdated?.({ reason: 'workspace-trust-granted' }))
          .catch(() => {})
          .then(() => checkAndPrompt({ interactive: false }))
          .catch(() => {});
      });
      if (sub) disposables.push(sub);
    } catch (_) { /* ignore unbound mock event emitter */ }
  }

  if (typeof vscode?.workspace?.onDidSaveTextDocument === 'function') {
    try {
      const sub = vscode.workspace.onDidSaveTextDocument(doc => {
        if (disposed) return;
        const savedPath = doc?.uri?.fsPath || '';
        if (!isMcpConfigPath(savedPath)) return;
        declinedInSession.clear();
        Promise.resolve(onConfigUpdated?.({ reason: 'mcp-config-saved', filePath: savedPath }))
          .catch(() => {})
          .then(() => checkAndPrompt({ interactive: false }))
          .catch(() => {});
      });
      if (sub) disposables.push(sub);
    } catch (_) { /* ignore unbound mock event emitter */ }
  }

  return {
    isWorkspaceTrusted,
    checkAndPrompt,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const d of disposables.splice(0)) {
        try { d?.dispose?.(); } catch (_) {}
      }
    },
  };
}

module.exports = {
  createProjectMcpTrustGate,
  extractPendingProjectMcps,
  isMcpConfigPath,
};
