'use strict';

/**
 * Architecture AI dispatch over the one Airtl-managed DSH runtime.
 *
 * There is deliberately no ACP client, DSH executable resolution, DSH_HOME
 * override or folder-session index here. Architecture work is submitted as a
 * normal Airtl task to the exact folder-bound Session the visible DSH panel
 * already shows; architecture MCP tools are attached to that same Session by
 * the Airtl session-scoped MCP endpoint. Starting another DSH process or
 * writer for an architecture action is not supported.
 */

const ARCHITECTURE_TOOL_PREFIX = 'architecture_';
const RUNTIME_MODES = new Set(['managed', 'external']);

function dispatchError(code, message, options) {
  const error = new Error(message, options);
  error.code = code;
  return error;
}

function assertSessionBinding(dshRuntime, sessionId) {
  const bindings = dshRuntime?.projectBindings;
  if (!bindings || typeof bindings.getSelected !== 'function')
    throw dispatchError('ARCHITECTURE_DSH_BINDING_UNAVAILABLE', 'Airtl DSH project/session bindings are unavailable; open the Airtl DSH panel for this VS Code folder first.');
  const selected = bindings.getSelected();
  if (!selected || selected.sessionId !== sessionId)
    throw dispatchError('ARCHITECTURE_DSH_SESSION_CHANGED', 'The selected DSH Session changed before the architecture task was submitted. Reopen the DSH panel and retry.');
  return selected;
}

class ArchitectureDispatcher {
  constructor({
    dshRuntime,
    getSelectedAiTool,
    getRuntimeMode = () => 'managed',
    output = { appendLine() {} },
  } = {}) {
    if (!dshRuntime) throw new TypeError('Architecture dispatch requires the Airtl DSH runtime');
    if (typeof getSelectedAiTool !== 'function') throw new TypeError('Architecture dispatch requires the selected AI backend getter');
    if (typeof getRuntimeMode !== 'function') throw new TypeError('Architecture dispatch requires the DSH runtime mode getter');
    if (!dshRuntime.interactions || typeof dshRuntime.interactions.dispatchTaskAndWait !== 'function')
      throw new TypeError('Architecture dispatch requires the Airtl DSH interaction coordinator');
    this.dshRuntime = dshRuntime;
    this.getSelectedAiTool = getSelectedAiTool;
    this.getRuntimeMode = getRuntimeMode;
    this.output = output;
  }

  runtimeMode() {
    const mode = this.getRuntimeMode();
    if (!RUNTIME_MODES.has(mode))
      throw dispatchError('ARCHITECTURE_DSH_RUNTIME_MODE_INVALID', `Unsupported Airtl DSH runtime mode “${String(mode)}”.`);
    return mode;
  }

  preflight() {
    if (this.getSelectedAiTool() !== 'dsh')
      throw dispatchError('ARCHITECTURE_DSH_BACKEND_MISMATCH', 'Architecture AI requires DSH as the selected Airtl backend. OpenCode is selected, so no architecture DSH task was submitted.');
    const mode = this.runtimeMode();
    const adapter = this.dshRuntime.adapter;
    if (!adapter || adapter.state?.status !== 'connected')
      throw dispatchError('ARCHITECTURE_DSH_NOT_CONNECTED', 'Airtl DSH is not connected. Open its panel, bind the Session for this VS Code folder, and retry.');
    if (mode === 'managed') {
      // The managed mode must be talking to Airtl's own Host, never to an
      // implicitly selected external Host that happens to share the URL.
      const identity = this.dshRuntime.managedRuntime?.getIdentity?.();
      if (!identity || !identity.storeId)
        throw dispatchError('ARCHITECTURE_DSH_MANAGED_HOST_UNVERIFIED', 'The connected DSH Host is not verified as Airtl’s managed Host. Reconnect DSH before asking for architecture work, or explicitly select external runtime mode.');
    }
    const selected = this.dshRuntime.projectBindings?.getSelected?.();
    if (!selected || typeof selected.sessionId !== 'string' || !selected.sessionId)
      throw dispatchError('ARCHITECTURE_DSH_NO_SESSION', 'No DSH Session is bound to this VS Code folder. Open the Airtl DSH panel and select its Session first.');
    return { mode, adapter, binding: selected };
  }

  async assertArchitectureToolsAttached(sessionId) {
    const capability = this.dshRuntime.architectureSessionCapability;
    if (typeof capability !== 'function')
      throw dispatchError('ARCHITECTURE_DSH_CAPABILITY_UNAVAILABLE', 'The Airtl DSH runtime does not expose architecture Session capabilities, so architecture tools cannot be verified.');
    let state;
    try { state = await capability(sessionId); }
    catch (error) {
      throw dispatchError('ARCHITECTURE_DSH_CAPABILITY_FAILED', `Airtl could not verify architecture MCP tools for DSH Session ${sessionId}: ${error?.message || error}`, { cause: error });
    }
    if (!state || state.attached !== true || state.sessionId !== sessionId) {
      const hints = {
        'no-visible-dsh-session': 'Open the Airtl DSH panel for this VS Code folder and keep its Session visible, then retry.',
        'more-than-one-visible-dsh-session': 'More than one DSH panel is visible for this folder; close the extra one or select a single target Session.',
        'visible-dsh-session-is-not-the-selected-folder-binding': 'The visible DSH Session is not the selected binding for this folder; select it in the DSH panel.',
        'airtl-mcp-endpoint-not-listening': 'The Airtl Session-scoped MCP endpoint is not listening; reopen DSH for this folder.',
        'architecture-canvas-not-registered': 'The Architecture Design canvas is not registered for this folder; reopen it and retry.',
        'selected-backend-is-not-dsh': 'Select DSH as the Airtl AI backend before asking for architecture work.',
      };
      const hint = hints[state?.reason] || '';
      throw dispatchError('ARCHITECTURE_DSH_TOOLS_NOT_ATTACHED', `Architecture MCP tools are not attached to the visible DSH Session ${sessionId}${state?.reason ? ` (${state.reason})` : '.'}${hint ? ` ${hint}` : ''}`);
    }
    return state;
  }

  async dispatch({
    taskType = 'architecture-design', taskId, prompt, objectId, moduleName, sourceFile,
    timeoutMs = 20 * 60 * 1000, onProgress = () => {},
  } = {}) {
    if (typeof taskId !== 'string' || !taskId.trim()) throw new TypeError('Architecture dispatch requires a taskId');
    if (typeof prompt !== 'string' || !prompt.trim()) throw new TypeError('Architecture dispatch requires a prompt');
    const { mode, binding } = this.preflight();
    const sessionId = binding.sessionId;

    if (typeof this.dshRuntime.ensureFactMcpServer !== 'function')
      throw dispatchError('ARCHITECTURE_DSH_MCP_UNAVAILABLE', 'The Airtl DSH runtime does not expose its Session-scoped MCP server.');
    // The Session-scoped endpoint must be live before the Agent makes its
    // first tool request; this never starts a DSH process.
    await this.dshRuntime.ensureFactMcpServer();
    await this.dshRuntime.verifyWorkspaceRouteOwner?.(sessionId);
    const attached = await this.assertArchitectureToolsAttached(sessionId);
    assertSessionBinding(this.dshRuntime, sessionId);

    const fanoutProgress = update => {
      try { onProgress(update); } catch (error) {
        this.output.appendLine(`[architecture] progress callback failed: ${String(error?.message || error)}`);
      }
    };
    let result;
    try {
      result = await this.dshRuntime.interactions.dispatchTaskAndWait({
        taskType, objectId, moduleName, sourceFile, prompt,
      }, {
        timeoutMs,
        onProgress: update => fanoutProgress({ ...update, sessionId, workspaceId: binding.workspaceId, runtimeMode: mode }),
      });
    } catch (error) {
      fanoutProgress({ phase: 'failed', sessionId, workspaceId: binding.workspaceId, runtimeMode: mode, error: String(error?.message || error) });
      throw error;
    }
    if (!result || result.sessionId !== sessionId)
      throw dispatchError('ARCHITECTURE_DSH_SESSION_MISMATCH', `Architecture task completed in DSH Session ${result?.sessionId || '(missing)'} instead of the visible folder Session ${sessionId}.`, { cause: null });
    // The binding must still be the same one after the turn; a concurrent
    // Session switch invalidates the result rather than importing it into the
    // wrong candidate.
    assertSessionBinding(this.dshRuntime, sessionId);
    fanoutProgress({
      phase: 'finished', sessionId, workspaceId: binding.workspaceId, runtimeMode: mode,
      status: result.task?.status, turnEndSeq: result.task?.turnEndSeq,
    });
    return {
      ...result,
      runtimeMode: mode,
      workspaceId: binding.workspaceId,
      architectureToolNames: attached.toolNames || [],
      transport: 'airtl-dsh-folder-session',
    };
  }
}

function createArchitectureDispatcher(options) {
  return new ArchitectureDispatcher(options);
}

module.exports = { ArchitectureDispatcher, createArchitectureDispatcher, ARCHITECTURE_TOOL_PREFIX, RUNTIME_MODES };
