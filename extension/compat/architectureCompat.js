'use strict';

// Top-level isolated compatibility adapter for frozen `extension/architecture/**`
// (DEC-5). Keeps `extension/ai/**` 100% free of any `architecture/` dependency
// while preserving the exact facade expected by untouched
// `extension/architecture/{panel.js,dispatch.js,mcpServer.js}`.

const nativeBridge = require('../core/native-bridge/index.js');
const { isToolchainMissingError } = require('../core/aiErrors');

// Mirrors native `foundation/airtl_contracts.h` tool group bitmask constants:
// `AIRTL_MCP_GROUP_FACTS | AIRTL_MCP_GROUP_UI = 0x03`, `AIRTL_MCP_GROUP_ARCH = 0x08`.
const MCP_TOOL_GROUP_DEFAULT_MAIN = 0x03;
const MCP_TOOL_GROUP_ARCHITECTURE = 0x08;
const MCP_TOOL_GROUP_WITH_ARCHITECTURE = MCP_TOOL_GROUP_DEFAULT_MAIN | MCP_TOOL_GROUP_ARCHITECTURE;

function defaultDaemonRpc(method, ...args) {
  if (typeof nativeBridge.daemonRpcAsync === 'function') {
    return nativeBridge.daemonRpcAsync(method, ...args);
  }
  return Promise.reject(new Error(`Native daemon IPC unavailable for ${method}`));
}

class ArchitectureCompatAdapter {
  constructor({
    adapter,
    projectBindings,
    getRuntimeMode,
    getWorkspaceDir = () => '',
    output = { appendLine() {} },
    daemonRpc = defaultDaemonRpc,
    onDispatchLockChange = null,
    onToolchainMissing = null,
  }) {
    this._adapter = adapter;
    this._bindings = projectBindings;
    this._getRuntimeMode = getRuntimeMode;
    this._getWorkspaceDir = typeof getWorkspaceDir === 'function' ? getWorkspaceDir : () => '';
    this._output = output || { appendLine() {} };
    this._daemonRpc = typeof daemonRpc === 'function' ? daemonRpc : defaultDaemonRpc;
    this._contextProvider = null;
    this._lastRegisteredKey = '';
    this._activeDispatchCount = 0;
    this._onDispatchLockChange = typeof onDispatchLockChange === 'function' ? onDispatchLockChange : null;
    this._onToolchainMissing = typeof onToolchainMissing === 'function' ? onToolchainMissing : null;
  }

  isDispatchLockActive() {
    return this._activeDispatchCount > 0;
  }

  setOnDispatchLockChange(listener) {
    this._onDispatchLockChange = typeof listener === 'function' ? listener : null;
  }

  setOnToolchainMissing(listener) {
    this._onToolchainMissing = typeof listener === 'function' ? listener : null;
  }

  hasToolchainMissingHandler() {
    return typeof this._onToolchainMissing === 'function';
  }

  _resolveScope(payload = {}) {
    const scope = (payload && typeof payload.scope === 'object' && payload.scope) ? { ...payload.scope } : {};
    if (!scope.workspaceDirectory) {
      scope.workspaceDirectory =
        (typeof payload?.workspaceDirectory === 'string' && payload.workspaceDirectory) ||
        this._bindings?.currentProject?.()?.workspaceDir ||
        this._bindings?.getSelected?.()?.workspaceId ||
        this._getWorkspaceDir() ||
        '';
    }
    return scope;
  }

  _loadTools(sessionId, payload = {}) {
    if (!this._contextProvider) return null;
    const scope = this._resolveScope(payload);
    const ctx = this._contextProvider(sessionId, scope);
    if (!ctx) return null;
    const { createArchitectureMcpTools } = require('../architecture/mcpServer');
    const tools = createArchitectureMcpTools(ctx);
    if (!tools || typeof tools.listTools !== 'function' || typeof tools.callTool !== 'function') {
      throw new Error('Architecture MCP tool provider must expose listTools() and callTool()');
    }
    const definitions = tools.listTools();
    return {
      tools,
      definitions: Array.isArray(definitions) ? definitions : [],
      scope,
    };
  }

  async _syncDelegatedTools(definitions) {
    const schemas = (Array.isArray(definitions) ? definitions : [])
      .filter(t => t && typeof t.name === 'string' && t.name)
      .map(t => ({
        name: t.name,
        description: typeof t.description === 'string' ? t.description : '',
        inputSchema: (t.inputSchema && typeof t.inputSchema === 'object')
          ? t.inputSchema
          : { type: 'object', properties: {} },
        readOnly: Boolean(t.annotations?.readOnlyHint),
        destructive: Boolean(t.annotations?.destructiveHint),
        idempotent: Boolean(t.annotations?.idempotentHint),
      }));
    const key = schemas.map(s => s.name).join(',');
    if (key === this._lastRegisteredKey && schemas.length > 0) {
      return { ok: true, count: schemas.length, cached: true };
    }
    const res = await this._daemonRpc('mcp.setDelegatedTools', { tools: schemas });
    this._lastRegisteredKey = key;
    return res;
  }

  setContextProvider(provider) {
    if (provider !== null && typeof provider !== 'function') {
      throw new TypeError('Architecture MCP context provider must be a function or null');
    }
    this._contextProvider = provider;
    this._lastRegisteredKey = '';
    const selected = this._bindings?.getSelected?.();
    if (provider === null) {
      void this._daemonRpc('mcp.setDelegatedTools', { tools: [] }).catch(() => {});
      if (selected?.sessionId) {
        void this._daemonRpc('mcp.authorizeSession', selected.sessionId, MCP_TOOL_GROUP_DEFAULT_MAIN).catch(() => {});
      }
      return;
    }
    if (selected?.sessionId) {
      try {
        const loaded = this._loadTools(selected.sessionId, {});
        if (loaded?.definitions?.length) {
          void this._syncDelegatedTools(loaded.definitions).catch(err => {
            this._output.appendLine(`[arch-compat] delegated tool sync failed: ${err?.message || err}`);
          });
          void this._daemonRpc('mcp.authorizeSession', selected.sessionId, MCP_TOOL_GROUP_WITH_ARCHITECTURE).catch(() => {});
        }
      } catch (_) { /* panel may not be ready yet; will sync on verifyWorkspaceRouteOwner / sessionCapability */ }
    }
  }

  sessionCapability(sessionId) {
    const selected = this._bindings?.getSelected?.();
    const browsingForeignSid = typeof this._bindings?.getBrowsingForeignSessionId === 'function'
      ? String(this._bindings.getBrowsingForeignSessionId() || '').trim()
      : '';
    if (browsingForeignSid) {
      return {
        attached: false,
        sessionId: sessionId || '',
        workspaceId: selected?.workspaceId || '',
        hostKey: selected?.hostKey || '',
        toolNames: [],
        reason: 'visible-dsh-session-is-not-the-selected-folder-binding',
      };
    }
    const sessionMatches = Boolean(sessionId && selected?.sessionId === sessionId && this._adapter.state.status === 'connected');
    let toolNames = [];
    let attached = false;
    let reason = sessionMatches ? 'architecture-canvas-not-registered' : 'session-not-attached';
    if (sessionMatches && this._contextProvider) {
      try {
        const loaded = this._loadTools(sessionId, {});
        if (loaded && loaded.definitions.length > 0) {
          toolNames = loaded.definitions.map(t => t.name).filter(Boolean);
          attached = true;
          reason = 'ready';
          void this._syncDelegatedTools(loaded.definitions).catch(err => {
            this._output.appendLine(`[arch-compat] delegated tool sync failed: ${err?.message || err}`);
          });
          void this._daemonRpc('mcp.authorizeSession', sessionId, MCP_TOOL_GROUP_WITH_ARCHITECTURE).catch(() => {});
        }
      } catch (err) {
        this._output.appendLine(`[arch-compat] capability probe failed: ${err.message || err}`);
      }
    }
    return {
      attached,
      sessionId: sessionId || '',
      workspaceId: selected?.workspaceId || '',
      hostKey: selected?.hostKey || '',
      toolNames,
      reason,
    };
  }

  async handleDelegatedTool(action, payload = {}) {
    if (!this._contextProvider) {
      throw new Error('No active Architecture panel is registered to handle delegated tools');
    }
    const sessionId = payload?.sessionId || this._bindings?.getSelected?.()?.sessionId || '';
    const loaded = this._loadTools(sessionId, payload);
    if (!loaded) throw new Error('Architecture panel is read-only or not bound to the active session');
    const found = loaded.definitions.find(item => item && item.name === action);
    if (!found) {
      throw new Error(`Unknown delegated architecture tool: ${action}`);
    }
    const toolArgs = (payload && typeof payload.args === 'object' && payload.args !== null)
      ? payload.args
      : ((payload && typeof payload.input === 'object' && payload.input !== null)
        ? payload.input
        : (payload && typeof payload === 'object' ? payload : {}));
    return loaded.tools.callTool(action, toolArgs);
  }

  async ensureFactMcpServer() {
    return this._daemonRpc('mcp.endpoint');
  }

  async verifyWorkspaceRouteOwner(sessionId) {
    if (!sessionId) throw new Error('A bound DSH sessionId is required');
    let mask = MCP_TOOL_GROUP_DEFAULT_MAIN;
    if (this._contextProvider) {
      const loaded = this._loadTools(sessionId, {});
      if (loaded?.definitions?.length) {
        await this._syncDelegatedTools(loaded.definitions);
        mask = MCP_TOOL_GROUP_WITH_ARCHITECTURE;
      }
    }
    await this._daemonRpc('mcp.authorizeSession', sessionId, mask);
    return { ok: true, sessionId, toolGroupMask: mask };
  }

  async dispatchTaskAndWait(task, { timeoutMs = 120_000, onProgress } = {}) {
    const selected = this._bindings?.getSelected?.();
    const sessionId = task?.sessionId || selected?.sessionId || '';
    this._activeDispatchCount += 1;
    const lockToken = this._bindings?.beginTurnLock?.('architecture.dispatch');
    try {
      this._onDispatchLockChange?.(true);
    } catch (_) {}
    try {
      if (typeof onProgress === 'function') {
        try { onProgress({ phase: 'submitted', status: 'accepted', sessionId }); } catch (_) {}
      }
      let invoked;
      try {
        invoked = await this._daemonRpc('ai.invoke', task?.capabilityId || 'architecture.dispatch', {
          targetKind: 'architecture',
          nodeRef: task?.objectId || '',
          filePath: task?.sourceFile || '',
          locale: task?.locale || 'en',
          optionsJson: JSON.stringify({
            sessionId,
            prompt: task?.prompt || '',
            taskType: task?.taskType || 'architecture-design',
            taskId: task?.taskId || '',
            moduleName: task?.moduleName || '',
            timeoutMs,
          }),
        });
      } catch (err) {
        if (isToolchainMissingError(err, { runtimeMode: this._getRuntimeMode?.() })) {
          this._adapter?.updateState?.({
            status: 'disconnected',
            baseUrl: '',
            cookie: '',
            pid: 0,
            error: String(err?.message || err),
            toolchainMissing: true,
          });
          try { void this._onToolchainMissing?.(err); } catch (_) {}
        }
        throw err;
      }
      const inner = (invoked && typeof invoked.result === 'object' && invoked.result) ? invoked.result : {};
      const taskId = invoked?.taskId || inner.taskId || invoked?.id || '';
      const rawTask = (inner.task && typeof inner.task === 'object') ? inner.task : null;
      const status = rawTask?.status || inner.status || invoked?.status || (invoked?.ok === false ? 'failed' : 'ended');
      const candidateErr = {
        code: invoked?.code || invoked?.errorCode || inner.code || inner.errorCode || rawTask?.code || '',
        error: invoked?.error || inner.error || rawTask?.error || inner.endReason || rawTask?.endReason || '',
        toolchainMissing: Boolean(invoked?.toolchainMissing || inner.toolchainMissing),
      };
      if (
        (invoked?.ok === false || status === 'failed' || candidateErr.toolchainMissing) &&
        isToolchainMissingError(candidateErr, { runtimeMode: this._getRuntimeMode?.() })
      ) {
        this._adapter?.updateState?.({
          status: 'disconnected',
          baseUrl: '',
          cookie: '',
          pid: 0,
          error: String(candidateErr.error || 'AIRTL_TOOLCHAIN_MISSING'),
          toolchainMissing: true,
        });
        try { void this._onToolchainMissing?.(invoked?.ok === false ? invoked : candidateErr); } catch (_) {}
      }
      const turnEndSeq = Number.isFinite(rawTask?.turnEndSeq)
        ? rawTask.turnEndSeq
        : (Number.isFinite(inner.turnEndSeq) ? inner.turnEndSeq : (Number.isFinite(invoked?.turnEndSeq) ? invoked.turnEndSeq : 0));
      const taskSnapshot = {
        ...(rawTask || {}),
        status,
        turnEndSeq,
        endReason: rawTask?.endReason || inner.endReason || (invoked?.ok === false ? (invoked?.error || '') : ''),
        error: rawTask?.error || inner.error || (invoked?.ok === false ? (invoked?.error || '') : ''),
      };
      const records = Array.isArray(inner.records)
        ? inner.records
        : (Array.isArray(invoked?.records) ? invoked.records : []);
      const beforeCursor = Number.isFinite(inner.beforeCursor)
        ? inner.beforeCursor
        : (Number.isFinite(invoked?.beforeCursor) ? invoked.beforeCursor : 0);
      if (typeof onProgress === 'function') {
        try { onProgress({ phase: 'observed', status: taskSnapshot.status, taskId }); } catch (_) {}
      }
      return {
        sessionId: inner.sessionId || invoked?.sessionId || sessionId,
        taskId,
        task: taskSnapshot,
        records,
        beforeCursor,
      };
    } finally {
      this._activeDispatchCount = Math.max(0, this._activeDispatchCount - 1);
      this._bindings?.endTurnLock?.(lockToken);
      if (!this.isDispatchLockActive()) {
        this._bindings?.notifyArchLockReleased?.();
      }
      try {
        this._onDispatchLockChange?.(this.isDispatchLockActive());
      } catch (_) {}
    }
  }

  async cancelVisibleSessionTurn(sessionId) {
    const targetId = sessionId || this._bindings?.getSelected?.()?.sessionId || '';
    if (!targetId) return { cancelled: false, reason: 'no-bound-session' };
    const res = await this._daemonRpc('dsh.cancelTurn', { sessionId: targetId }).catch(err => ({ ok: false, error: err.message }));
    const cancelled = Boolean(res && res.ok !== false && !res.error);
    return { cancelled, sessionId: targetId, ...res };
  }
}

module.exports = {
  ArchitectureCompatAdapter,
  MCP_TOOL_GROUP_DEFAULT_MAIN,
  MCP_TOOL_GROUP_ARCHITECTURE,
  MCP_TOOL_GROUP_WITH_ARCHITECTURE,
};
