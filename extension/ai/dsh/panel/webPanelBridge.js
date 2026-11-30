'use strict';

const crypto = require('node:crypto');

const MAX_ID_LENGTH = 512;
const MAX_PATH_LENGTH = 2048;

function validIdentity(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_ID_LENGTH;
}

function createWebPanelBridge({
  webview,
  projectBindings,
  panelId = crypto.randomBytes(16).toString('hex'),
  confirmBinding = async () => true,
  isManaged = () => false,
  onSessionVisible = () => {},
  onError = () => {},
}) {
  if (!webview || typeof webview.onDidReceiveMessage !== 'function' || typeof webview.postMessage !== 'function')
    throw new TypeError('VS Code Webview is required');
  if (!projectBindings || typeof projectBindings.beginPanel !== 'function' || typeof projectBindings.bindPanelVisibleSession !== 'function')
    throw new TypeError('ProjectBindingController is required');

  const panel = projectBindings.beginPanel(panelId, webview);
  let disposed = false;
  const pendingReceipts = new Map();
  const isCurrentPanelProject = () => {
    const activeProject = projectBindings.currentProject();
    return Boolean(activeProject && activeProject.key === panel.projectKey && activeProject.hostKey === panel.hostKey);
  };
  const handleMessage = async message => {
    if (disposed || !message || typeof message !== 'object') return;
    if (message.type === 'airtl-dsh-session-ambiguous') {
      await webview.postMessage({
        type: 'airtl-dsh-binding-ambiguous', panelId: panel.panelId, generation: panel.generation,
        sessionId: validIdentity(message.sessionId) ? message.sessionId : null,
        workspaceCount: Number.isInteger(message.workspaceCount) ? message.workspaceCount : null,
      });
      return;
    }
    if (message.type !== 'airtl-dsh-session-visible') return;

    const workspacePath = typeof message.workspacePath === 'string' && message.workspacePath.length <= MAX_PATH_LENGTH
      ? message.workspacePath.trim()
      : '';
    const identity = {
      workspaceId: message.workspaceId,
      sessionId: message.sessionId,
      ...(workspacePath ? { workspacePath } : {}),
    };
    const receiptKey = `${identity.workspaceId}\u0000${identity.sessionId}\u0000${workspacePath}`;
    const pending = pendingReceipts.get(receiptKey);
    if (pending) return pending;
    let settleReceipt;
    const receiptOperation = new Promise(resolve => { settleReceipt = resolve; });
    pendingReceipts.set(receiptKey, receiptOperation);
    let acknowledgeOnly = false;
    let selected = null;
    try {
      if (!validIdentity(identity.workspaceId) || !validIdentity(identity.sessionId))
        throw new TypeError('DSH Client plugin did not provide an actual workspaceId and sessionId');
      if (typeof confirmBinding !== 'function') throw new TypeError('A Session-to-project confirmation callback is required');
      const currentProject = projectBindings.currentProject();
      if (!currentProject || currentProject.key !== panel.projectKey || currentProject.hostKey !== panel.hostKey)
        throw new Error('VS Code folder or DSH profile changed while the panel was open');
      const existing = projectBindings.list().find(binding => binding.sessionId === identity.sessionId && binding.workspaceId === identity.workspaceId);
      selected = projectBindings.getSelected();
      acknowledgeOnly = Boolean(isManaged());
      const changesTarget = !existing || selected?.sessionId !== identity.sessionId || selected?.workspaceId !== identity.workspaceId;
      if (!acknowledgeOnly && changesTarget) {
        const confirmed = await confirmBinding({ ...panel, ...identity, project: currentProject, selected, existing: existing || null });
        if (disposed) return;
        if (!isCurrentPanelProject())
          throw new Error('VS Code folder or DSH profile changed while the panel was open');
        if (!confirmed) {
          if (disposed) return;
          await webview.postMessage({
            type: 'airtl-dsh-binding-rejected', panelId: panel.panelId, generation: panel.generation,
            reason: 'The DSH Session was not associated with the active VS Code folder because confirmation was declined.',
          });
          return;
        }
      }
      const binding = await projectBindings.bindPanelVisibleSession({
        ...panel,
        ...identity,
        ...(acknowledgeOnly ? { acknowledgeOnly } : {}),
      });
      if (disposed) return;
      if (!isCurrentPanelProject())
        throw new Error('VS Code folder or DSH profile changed while the panel was open');
      if (!binding || !validIdentity(binding.workspaceId) || !validIdentity(binding.sessionId)) return;
      if (disposed) return;
      const { workspaceId: boundWorkspaceId, sessionId: boundSessionId, selected: isSelected, ...bindingMeta } = binding;
      await webview.postMessage({
        type: 'airtl-dsh-binding-ack',
        panelId: panel.panelId,
        generation: panel.generation,
        projectKey: panel.projectKey,
        workspaceId: boundWorkspaceId,
        sessionId: boundSessionId,
        selected: Boolean(isSelected),
        ...bindingMeta,
      });
      if (disposed || !isCurrentPanelProject()) return;
      Promise.resolve(onSessionVisible({
        ...panel,
        workspaceId: boundWorkspaceId,
        sessionId: boundSessionId,
        ...(workspacePath ? { workspacePath } : {}),
        ...bindingMeta,
      })).catch(error => onError(error));
    } catch (error) {
      if (disposed) return;
      const expectedSessionId = isCurrentPanelProject()
        ? (validIdentity(error?.expectedSessionId)
          ? error.expectedSessionId
          : (validIdentity(selected?.sessionId) ? selected.sessionId : ''))
        : '';
      await webview.postMessage({
        type: 'airtl-dsh-binding-rejected',
        panelId: panel.panelId,
        generation: panel.generation,
        reason: String(error?.message || error).slice(0, 300),
        ...(acknowledgeOnly && expectedSessionId ? { expectedSessionId } : {}),
      });
    } finally {
      if (pendingReceipts.get(receiptKey) === receiptOperation) pendingReceipts.delete(receiptKey);
      settleReceipt();
    }
  };
  const listener = webview.onDidReceiveMessage(message => handleMessage(message).catch(onError));

  return {
    panel: { ...panel },
    setVisible(visible) {
      if (disposed) return;
      if (typeof projectBindings.setPanelVisible === 'function') {
        projectBindings.setPanelVisible(panel.panelId, Boolean(visible));
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listener?.dispose?.();
      projectBindings.endPanel(panel.panelId, panel.generation);
    },
  };
}

module.exports = { createWebPanelBridge, validIdentity, MAX_ID_LENGTH };
