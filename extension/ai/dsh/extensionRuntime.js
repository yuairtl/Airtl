'use strict';

// Layer 4 Thin Host UI Shell (HostUiShell).
// All DSH process supervision, MCP HTTP server, session routing, prompt policy
// I/O, binding persistence, and AI task orchestration live inside native
// `airtl-daemon` (Layers 0-3). This module strictly forwards VS Code
// commands/events over Ch1/Ch2/Ch3 with ZERO direct runtime-home FS access,
// ZERO `architecture/` imports (DEC-5), and ZERO direct HTTP/WS networking
// outside `panel/` (DEC-4).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nativeBridge = require('../../core/native-bridge/index.js');
const {
  AIRTL_TOOLCHAIN_DOWNLOAD_URL,
  buildToolchainMissingGuide,
  isToolchainMissingError,
} = require('../../core/aiErrors');
const { DshWebPanel } = require('./panel/dshWebPanel');
const { createWebPanelBridge } = require('./panel/webPanelBridge');
const webviewLoopback = require('./panel/webviewLoopback');
const { DshTaskTreeProvider } = require('./session/taskTreeProvider');
const { resolveWorkspaceFolder } = require('./session/workspaceScope');
const { createProjectMcpTrustGate } = require('./projectMcpTrustGate');
const {
  createSessionTrackCoordinator,
  normalizeFolderKey,
  formatFriendlyDshError,
} = require('./sessionTrackCoordinator');

const TOKEN_KEY = 'airtl.dsh.hostToken.v1';
const TOOLCHAIN_MISSING_STATUS_TOOLTIP = 'Airtl AI 运行环境包未安装 — 点击查看安装说明或重新连接 (Click to install/reconnect)';

function getExplicitToolchainDirOverride() {
  const override = typeof process.env.AIRTL_TOOLCHAIN_DIR === 'string'
    ? process.env.AIRTL_TOOLCHAIN_DIR.trim()
    : '';
  if (override && !override.includes('\0') && path.isAbsolute(override)) {
    return path.resolve(override);
  }
  return '';
}

function resolveAirtlToolchainDir() {
  const explicitOverride = getExplicitToolchainDirOverride();
  if (explicitOverride) {
    return explicitOverride;
  }
  const home = typeof os.homedir === 'function' ? os.homedir() : '';
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '');
    return localAppData ? path.join(localAppData, 'Airtl', 'toolchain') : '';
  }
  const xdgData = (typeof process.env.XDG_DATA_HOME === 'string' && path.isAbsolute(process.env.XDG_DATA_HOME.trim()))
    ? process.env.XDG_DATA_HOME.trim()
    : (home ? path.join(home, '.local', 'share') : '');
  return xdgData ? path.join(xdgData, 'airtl', 'toolchain') : '';
}

function resolveSourceAddonPath(context) {
  if (typeof nativeBridge.resolveAddonPath === 'function') {
    const resolved = nativeBridge.resolveAddonPath({ extensionPath: context?.extensionPath || '' });
    if (resolved) return resolved;
  }
  return nativeBridge.__runtimeInfo?.()?.addonPath || '';
}

function extractOrigin(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) return '';
  try { return new URL(urlStr).origin.replace(/\/+$/, ''); }
  catch (_) { return urlStr.replace(/\/+$/, ''); }
}

function dshRuntimeMode(config) {
  return config?.get?.('runtimeMode', 'managed') === 'external' ? 'external' : 'managed';
}

function readBoundProjectContext(vscode, state) {
  const sourcePath = typeof state?.source?.path === 'string' && state.source.path
    ? path.resolve(state.source.path)
    : (typeof state?.proj?.xpr === 'string' && state.proj.xpr ? path.resolve(state.proj.xpr) : '');
  let folder = null;
  try { folder = resolveWorkspaceFolder(vscode, sourcePath); } catch (_) { folder = null; }
  const workspaceDir = folder?.uri?.fsPath || (sourcePath ? path.dirname(sourcePath) : '');
  if (!workspaceDir) return null;
  const normalizedRoot = path.resolve(workspaceDir);
  const key = normalizeFolderKey(normalizedRoot);
  const sourceMode = state?.source?.mode || 'workspace';
  const contextKey = (typeof state?.proj?.srcKey === 'string' && state.proj.srcKey)
    ? state.proj.srcKey
    : (sourcePath ? `${sourceMode}:${sourcePath}` : key);
  return {
    key,
    contextKey,
    workspaceDir: normalizedRoot,
    sourcePath: sourcePath || normalizedRoot,
    sourceMode,
    projectState: state || null,
  };
}

function dshWorkspaceDirectory(vscode, project) {
  const dir = project?.workspaceDir || (project?.sourcePath ? path.dirname(project.sourcePath) : '');
  if (!dir) throw new Error('Open a VS Code workspace folder before starting DSH.');
  const folder = resolveWorkspaceFolder(vscode, project?.sourcePath || dir);
  if (folder?.uri?.fsPath) return path.resolve(folder.uri.fsPath);
  return path.resolve(dir);
}

function daemonRpc(method, ...args) {
  if (typeof nativeBridge.daemonRpcAsync === 'function') {
    return nativeBridge.daemonRpcAsync(method, ...args);
  }
  return Promise.reject(new Error(`Native daemon IPC unavailable for ${method}`));
}

function safePush(kind, payload) {
  try {
    if (typeof nativeBridge.pushState === 'function') {
      return nativeBridge.pushState(kind, payload);
    }
  } catch (_) { /* best-effort Ch2 push */ }
  return false;
}

function notify(vscode, method, message, ...items) {
  const fn = vscode?.window?.[method];
  if (typeof fn !== 'function') return undefined;
  return fn.call(vscode.window, message, ...items);
}

// Thin loopback webview transport backed by daemon `dsh.launchUrl` / `dsh.status`
// and delegated to `panel/webviewLoopback.js` (DEC-4).
function createDaemonTransportAdapter({ output, onStateChange }) {
  const listeners = new Set();
  const state = {
    status: 'disconnected',
    hostUrl: '',
    cookie: '',
    capabilities: [],
    error: null,
    toolchainMissing: false,
    pid: 0,
    storeId: '',
    policyDir: '',
    dshVersion: '',
  };

  const emit = () => {
    for (const fn of listeners) {
      try { fn(state); } catch (_) {}
    }
    try { onStateChange?.(state); } catch (_) {}
  };

  const updateState = patch => {
    if (!patch || typeof patch !== 'object') return state;
    const nested = (patch.status && typeof patch.status === 'object') ? patch.status : null;
    const src = nested ? { ...patch, ...nested } : patch;
    if (typeof src.status === 'string') state.status = src.status;
    else if (src.running === false || src.connected === false || src.gatewayConnected === false || patch.ok === false) state.status = 'disconnected';
    else if (src.running === true || src.alive === true || src.connected === true || src.gatewayConnected === true) state.status = 'connected';
    if (typeof src.baseUrl === 'string' && src.baseUrl) state.hostUrl = src.baseUrl.replace(/\/+$/, '');
    else if (typeof src.hostUrl === 'string' && src.hostUrl) state.hostUrl = src.hostUrl.replace(/\/+$/, '');
    else if (typeof src.url === 'string' && src.url) state.hostUrl = src.url.replace(/\/+$/, '');
    else if (typeof src.launchUrl === 'string' && src.launchUrl) state.hostUrl = extractOrigin(src.launchUrl);
    else if (state.status === 'disconnected' && (src.baseUrl === '' || src.running === false || src.connected === false)) {
      state.hostUrl = '';
      state.cookie = '';
    }
    if (typeof src.browserCookie === 'string' && src.browserCookie) state.cookie = src.browserCookie;
    else if (typeof src.cookie === 'string' && src.cookie) state.cookie = src.cookie;
    if (Array.isArray(src.capabilities)) state.capabilities = src.capabilities.slice();
    if (typeof src.pid === 'number' && src.pid > 0) state.pid = src.pid;
    else if (typeof src.dshPid === 'number' && src.dshPid > 0) state.pid = src.dshPid;
    else if (typeof src.pid === 'number') state.pid = src.pid;
    else if (typeof src.dshPid === 'number') state.pid = src.dshPid;
    if (typeof src.storeId === 'string') state.storeId = src.storeId;
    if (typeof src.policyDir === 'string' && src.policyDir) state.policyDir = src.policyDir;
    if (typeof src.dshVersion === 'string') state.dshVersion = src.dshVersion;
    if (src.error !== undefined || patch.error !== undefined || patch.gatewayError !== undefined) {
      state.error = src.error || patch.error || patch.gatewayError || null;
    }
    if (typeof src.toolchainMissing === 'boolean') {
      state.toolchainMissing = src.toolchainMissing;
    } else if (typeof patch.toolchainMissing === 'boolean') {
      state.toolchainMissing = patch.toolchainMissing;
    } else if (state.status === 'connected') {
      state.toolchainMissing = false;
    } else if (
      src.error !== undefined ||
      patch.error !== undefined ||
      patch.gatewayError !== undefined ||
      typeof src.lastError === 'string' ||
      typeof src.lastErrorCode === 'string'
    ) {
      const candidateErr = state.error || src.lastError || src.lastErrorCode || '';
      if (
        candidateErr &&
        isToolchainMissingError(
          { code: src.lastErrorCode || src.code || '', message: String(candidateErr) },
          { runtimeMode: src.runtimeMode },
        )
      ) {
        state.toolchainMissing = true;
        if (!state.error) state.error = candidateErr;
      } else if (state.error) {
        state.toolchainMissing = false;
      }
    }
    emit();
    return state;
  };

  return {
    state,
    updateState,
    subscribe(fn) {
      listeners.add(fn);
      return { dispose: () => listeners.delete(fn) };
    },
    webviewTransport() {
      if (!state.hostUrl) throw new Error('DSH Host is not connected');
      return { baseUrl: state.hostUrl, cookie: state.cookie || '', cookieHeader: state.cookie || '' };
    },
    async connectWebview() {
      const launch = await daemonRpc('dsh.launchUrl').catch(() => null);
      if (launch && typeof launch === 'object') {
        if (launch.connected === false) {
          updateState({
            baseUrl: '',
            launchUrl: '',
            browserCookie: '',
            cookie: '',
            connected: false,
            status: 'disconnected',
            error: launch.error || 'DSH Host is not connected',
          });
          throw new Error(launch.error || 'DSH Host is not connected');
        }
        const baseUrl = launch.baseUrl || launch.url || extractOrigin(launch.launchUrl) || state.hostUrl;
        const cookie = typeof launch.browserCookie === 'string' && launch.browserCookie
          ? launch.browserCookie
          : (typeof launch.cookie === 'string' && launch.cookie ? launch.cookie : state.cookie);
        updateState({
          baseUrl,
          launchUrl: launch.launchUrl || '',
          browserCookie: cookie,
          cookie,
          status: (launch.connected === true || (launch.connected !== false && Boolean(baseUrl))) ? 'connected' : state.status,
        });
      }
      return this.webviewTransport();
    },
    disconnectWebview() {},
    fetchWebviewIndex() {
      return webviewLoopback.fetchWebviewIndex(state);
    },
    fetchWebviewResource(urlOrPath, init = {}) {
      return webviewLoopback.fetchWebviewResource(state, urlOrPath, init);
    },
    uploadFileBinary(opts) {
      return webviewLoopback.uploadFileBinary(state, opts);
    },
    disconnect() {
      state.status = 'disconnected';
      state.pid = 0;
      state.error = null;
      state.toolchainMissing = false;
      emit();
      // Strictly detach this VS Code window (`dsh.stop`); NEVER terminate the shared resident host!
      void daemonRpc('dsh.stop').catch(err => output.appendLine(`[dsh] stop failed: ${err.message || err}`));
    },
  };
}

function registerDshRuntime({ context, vscode, output, getSelectedAiTool = () => 'dsh', architectureCompat = null } = {}) {
  const out = output || { appendLine() {} };
  const globalStoragePath = context?.globalStorageUri?.fsPath || '';

  const uiActions = {};
  const artifactListeners = new Set();
  let activeProjectState = null;
  let archCompat = architectureCompat || null;
  let dshPanel = null;
  const bgTaskView = {
    taskId: '',
    activeSessionId: '',
    prevSessionId: '',
    label: '',
    pendingCreateSessionId: '',
    loadedActiveSessionOnce: false,
    userDetachedFromTaskId: '',
  };
  const resetBgTaskView = () => {
    bgTaskView.taskId = '';
    bgTaskView.activeSessionId = '';
    bgTaskView.prevSessionId = '';
    bgTaskView.label = '';
    bgTaskView.pendingCreateSessionId = '';
    bgTaskView.loadedActiveSessionOnce = false;
    bgTaskView.userDetachedFromTaskId = '';
  };

  const getRuntimeMode = () => dshRuntimeMode(vscode.workspace?.getConfiguration?.('vivadoProjectExplorer.ai.dsh'));
  const managedMode = () => getRuntimeMode() === 'managed';
  const currentWorkspaceFolderPath = () =>
    projectBindings.currentProject()?.workspaceDir ||
    vscode.workspace?.workspaceFolders?.[0]?.uri?.fsPath ||
    '';

  const statusBar = typeof vscode.window?.createStatusBarItem === 'function'
    ? vscode.window.createStatusBarItem(vscode.StatusBarAlignment?.Right ?? 2, 50)
    : { text: '', tooltip: '', command: '', show() {}, hide() {}, dispose() {} };
  statusBar.command = 'airtl.dsh.statusBarClick';

  const updateStatusBar = st => {
    const isMissing = Boolean(st?.toolchainMissing && st?.status !== 'connected' && st?.status !== 'connecting');
    const label = st?.status === 'connected' ? '$(sparkle) Airtl DSH'
      : st?.status === 'connecting' ? '$(sync~spin) Airtl DSH…'
      : '$(plug) Airtl DSH';
    statusBar.text = label;
    statusBar.tooltip = isMissing
      ? TOOLCHAIN_MISSING_STATUS_TOOLTIP
      : (st?.error
        ? `Airtl DSH (${st.status}): ${st.error}`
        : `Airtl DSH (${st?.status || 'disconnected'}) — Click to open DSH panel`);
    if (getSelectedAiTool() === 'dsh') statusBar.show();
    else statusBar.hide();
  };

  const adapter = createDaemonTransportAdapter({ output: out, onStateChange: updateStatusBar });
  const projectBindings = createSessionTrackCoordinator({
    vscode,
    daemonRpc,
    isManaged: managedMode,
    isArchLockActive: () => Boolean(archCompat?.isDispatchLockActive?.()),
    onForeignStateChanged: () => {
      void dshPanel?.updateContext?.().catch(() => {});
    },
    onDeferredSessionCommitted: () => {
      void dshPanel?.updateContext?.().catch(() => {});
    },
  });

  if (archCompat && typeof archCompat.setOnDispatchLockChange === 'function') {
    archCompat.setOnDispatchLockChange(active => {
      if (!active) projectBindings.notifyArchLockReleased?.();
    });
  }
  if (archCompat && typeof archCompat.setOnToolchainMissing === 'function' && !archCompat.hasToolchainMissingHandler?.()) {
    archCompat.setOnToolchainMissing(err => promptToolchainMissing(err));
  }

  const taskTree = new DshTaskTreeProvider({ vscode, projectBindings });
  const taskMap = new Map();
  const applyTaskSnapshot = list => {
    taskMap.clear();
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item !== 'object') continue;
      const key = String(item.taskId || item.requestId || item.id || '');
      if (!key) continue;
      taskMap.set(key, item);
      projectBindings.noteDaemonTaskState?.(item);
    }
    taskTree.setTasks([...taskMap.values()]);
  };
  const applyTaskDelta = item => {
    if (!item || typeof item !== 'object') return null;
    const key = String(item.taskId || item.requestId || item.id || '');
    if (!key) {
      projectBindings.noteDaemonTaskState?.(item);
      return item;
    }
    let merged = null;
    if (item.deleted === true || item.action === 'remove') {
      taskMap.delete(key);
    } else {
      const prev = taskMap.get(key) || {};
      merged = {
        ...prev,
        ...item,
        taskId: item.taskId || prev.taskId || key,
        updatedAt: item.updatedAt || Date.now(),
      };
      taskMap.set(key, merged);
      projectBindings.noteDaemonTaskState?.(merged);
    }
    taskTree.setTasks([...taskMap.values()]);
    return merged;
  };

  const cancelVisibleSessionTurn = async sessionId => {
    if (archCompat && typeof archCompat.cancelVisibleSessionTurn === 'function') {
      return archCompat.cancelVisibleSessionTurn(sessionId);
    }
    const targetId = sessionId || projectBindings.getSelected()?.sessionId || '';
    if (!targetId) return { cancelled: false, reason: 'no-bound-session' };
    const res = await daemonRpc('dsh.cancelTurn', { sessionId: targetId }).catch(err => ({ ok: false, error: err.message }));
    const cancelled = Boolean(res && res.ok !== false && !res.error);
    return { cancelled, sessionId: targetId, ...res };
  };

  // SEC-3: NEVER call unconditional `mcp.authorizeSession` here! Authorization
  // is strictly gated inside `sessionTrackCoordinator` after same-workspace
  // verification.
  const attachPanel = (webview, panelId, hooks = {}) => createWebPanelBridge({
    webview,
    projectBindings,
    panelId,
    isManaged: managedMode,
    onSessionVisible: info => {
      if (typeof hooks?.onSessionVisible === 'function') {
        hooks.onSessionVisible(info);
      } else {
        dshPanel?.noteVisibleSession?.(info);
      }
      const visSid = typeof info?.sessionId === 'string' ? info.sessionId.trim() : '';
      let contextDirty = info?.browsingForeign !== undefined;
      if (visSid && bgTaskView.activeSessionId) {
        if (visSid === bgTaskView.activeSessionId) {
          bgTaskView.loadedActiveSessionOnce = true;
          if (bgTaskView.userDetachedFromTaskId) {
            bgTaskView.userDetachedFromTaskId = '';
            contextDirty = true;
          }
          if (bgTaskView.pendingCreateSessionId === visSid) {
            bgTaskView.pendingCreateSessionId = '';
            contextDirty = true;
          }
        } else if (
          bgTaskView.loadedActiveSessionOnce &&
          info?.blankHero !== true
        ) {
          if (bgTaskView.taskId && bgTaskView.userDetachedFromTaskId !== bgTaskView.taskId) {
            bgTaskView.userDetachedFromTaskId = bgTaskView.taskId;
            contextDirty = true;
          }
          if (bgTaskView.pendingCreateSessionId) {
            bgTaskView.pendingCreateSessionId = '';
            contextDirty = true;
          }
          if (dshPanel && info?.browsingForeign !== true) {
            dshPanel.requestedSessionId = visSid;
          }
        }
      }
      if (contextDirty) {
        void dshPanel?.updateContext?.({ dedupe: true }).catch(() => {});
      }
    },
    onError: err => out.appendLine(`[dsh:panel] ${err?.message || err}`),
  });

  const buildConfigurePayload = () => {
    const cfg = vscode.workspace?.getConfiguration?.('vivadoProjectExplorer.ai.dsh');
    const workspaceFolderPath = currentWorkspaceFolderPath();
    const sourceAddonPath = resolveSourceAddonPath(context);
    return {
      globalStoragePath,
      workspaceFolderPath,
      extensionPath: context?.extensionPath || '',
      sourceAddonPath,
      runtimeMode: getRuntimeMode(),
      url: cfg?.get?.('url', 'http://127.0.0.1:3080') || 'http://127.0.0.1:3080',
      explicitDshCommand: cfg?.get?.('command', '') || '',
      workspaceTrusted: Boolean(vscode.workspace?.isTrusted),
      locale: String(vscode.env?.language || 'en'),
    };
  };

  // Ch2 Host -> Daemon state push helpers.
  const pushWorkspaceInit = () => {
    const wsFolder = vscode.workspace?.workspaceFolders?.[0]?.uri?.fsPath || '';
    const cfg = vscode.workspace?.getConfiguration?.('vivadoProjectExplorer.ai.dsh');
    const project = projectBindings.currentProject();
    const sourceAddonPath = resolveSourceAddonPath(context);
    return safePush('PushWorkspaceInit', {
      globalStoragePath,
      workspaceFolderPath: project?.workspaceDir || wsFolder,
      extensionPath: context?.extensionPath || '',
      sourceAddonPath,
      projectKey: project?.key || '',
      contextKey: project?.contextKey || project?.key || '',
      sourcePath: project?.sourcePath || '',
      runtimeMode: getRuntimeMode(),
      hostUrl: cfg?.get?.('url', 'http://127.0.0.1:3080') || 'http://127.0.0.1:3080',
      explicitDshCommand: cfg?.get?.('command', '') || '',
      workspaceTrusted: Boolean(vscode.workspace?.isTrusted),
      locale: String(vscode.env?.language || 'en'),
    });
  };

  const pushSecrets = async () => {
    let token = '';
    try { token = (await context?.secrets?.get?.(TOKEN_KEY)) || ''; } catch (_) {}
    return safePush('PushSecrets', { hasExternalToken: Boolean(token), externalToken: token, dshHostToken: token });
  };

  const pushDirtyFiles = (paths, dirty) => {
    const list = Array.isArray(paths) ? paths.filter(Boolean) : (paths ? [paths] : []);
    if (!list.length) return false;
    return safePush('PushDirtyFiles', { paths: list, dirty: Boolean(dirty) });
  };

  const pushVisiblePanels = panels => safePush('PushVisiblePanels', { panels: Array.isArray(panels) ? panels : [] });
  const pushLicense = info => safePush('PushLicense', info || { status: 'active' });

  const trustGate = createProjectMcpTrustGate({
    vscode,
    daemonRpc,
    getWorkspaceFolderPath: currentWorkspaceFolderPath,
    output: out,
    onConfigUpdated: async () => {
      pushWorkspaceInit();
      const cfgPayload = buildConfigurePayload();
      if (cfgPayload.globalStoragePath && cfgPayload.workspaceFolderPath) {
        await daemonRpc('dsh.configure', cfgPayload).catch(err => {
          out.appendLine(`[dsh:mcp-trust] reconfigure failed: ${err?.message || err}`);
        });
      }
    },
  });

  const syncDaemonSnapshot = async () => {
    const [status, sessionsRes, bindingsRes] = await Promise.all([
      daemonRpc('dsh.status').catch(() => null),
      daemonRpc('dsh.sessions').catch(() => null),
      daemonRpc('dsh.bindings').catch(() => null),
    ]);
    if (status) adapter.updateState(status);
    const sessions = Array.isArray(sessionsRes?.result?.items)
      ? sessionsRes.result.items
      : (Array.isArray(sessionsRes?.result)
        ? sessionsRes.result
        : (Array.isArray(sessionsRes?.items)
          ? sessionsRes.items
          : (Array.isArray(sessionsRes) ? sessionsRes : [])));
    const archivedSessionIds = Array.isArray(sessionsRes?.result?.archivedSessionIds)
      ? sessionsRes.result.archivedSessionIds
      : (Array.isArray(sessionsRes?.archivedSessionIds) ? sessionsRes.archivedSessionIds : []);
    const daemonBindings = Array.isArray(bindingsRes?.bindings)
      ? bindingsRes.bindings
      : (Array.isArray(bindingsRes?.items)
        ? bindingsRes.items
        : (Array.isArray(bindingsRes) ? bindingsRes : []));
    projectBindings.syncFromDaemon({ sessions, daemonBindings, archivedSessionIds });
    return adapter.state;
  };

  const buildHostToolchainGuide = () => {
    const customDir = getExplicitToolchainDirOverride();
    return buildToolchainMissingGuide(
      vscode.env?.language,
      customDir ? { toolchainDir: customDir } : {},
    );
  };

  let toolchainPromptInFlight = null;
  const promptToolchainMissing = _err => {
    if (!managedMode()) return Promise.resolve(undefined);
    if (toolchainPromptInFlight) return toolchainPromptInFlight;
    const guide = buildHostToolchainGuide();
    let p;
    p = Promise.resolve(
      notify(
        vscode,
        'showWarningMessage',
        guide.title,
        { modal: true, detail: guide.detail },
        guide.actions.openDownload,
        guide.actions.copyAiPrompt,
        guide.actions.retryConnect,
      ),
    )
      .then(async choice => {
        if (toolchainPromptInFlight === p) toolchainPromptInFlight = null;
        if (choice === guide.actions.openDownload) {
          await Promise.resolve(vscode.env?.clipboard?.writeText?.(guide.downloadUrl)).catch(() => {});
          if (vscode.Uri?.parse) {
            await Promise.resolve(vscode.env?.openExternal?.(vscode.Uri.parse(guide.downloadUrl))).catch(() => {});
          }
        } else if (choice === guide.actions.copyAiPrompt) {
          await Promise.resolve(vscode.env?.clipboard?.writeText?.(guide.aiInstallPrompt)).catch(() => {});
          notify(vscode, 'showInformationMessage', guide.copiedToast);
        } else if (choice === guide.actions.retryConnect) {
          const st = await connect({ interactive: true });
          if (st?.status === 'connected' && !archCompat?.isDispatchLockActive?.()) {
            await openPanelForCurrentProject({ autoSelectLatest: true, forceRefresh: true }).catch(() => {});
          }
        }
        return choice;
      })
      .catch(promptErr => {
        out.appendLine(`[dsh] toolchain prompt action failed: ${promptErr?.message || promptErr}`);
        return undefined;
      })
      .finally(() => {
        if (toolchainPromptInFlight === p) toolchainPromptInFlight = null;
      });
    toolchainPromptInFlight = p;
    return p;
  };

  const hasActiveToolchainSwap = () => {
    if (!managedMode()) return false;
    const tcDir = resolveAirtlToolchainDir();
    if (!tcDir) return false;
    try {
      const entries = fs.readdirSync(tcDir);
      return entries.some(name => /\.(?:staging|old)(?:-|$)/i.test(name));
    } catch (_) {
      return false;
    }
  };

  const waitForToolchainSwapIfActive = async () => {
    if (!managedMode()) return;
    const tcDir = resolveAirtlToolchainDir();
    if (!tcDir) return;
    const shouldSettle = Boolean(process.env.AIRTL_TOOLCHAIN_DIR) || process.env.AIRTL_TEST_MODE !== '1';
    if (shouldSettle && fs.existsSync(tcDir)) {
      await new Promise(r => setTimeout(r, 450));
    }
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && hasActiveToolchainSwap()) {
      if (!dshPanel?.panel) return;
      await new Promise(r => setTimeout(r, 250));
    }
  };

  let connectPromise = null;
  let connectInteractive = false;
  let connectDeferToolchainPrompt = false;
  let openPanelInFlight = null;
  let transportRecoveryInFlight = null;
  const connect = async ({ interactive = false, deferToolchainPrompt = false } = {}) => {
    if (getSelectedAiTool() !== 'dsh') {
      return { status: 'disabled', error: 'Select DSH in vivadoProjectExplorer.ai.tool' };
    }
    if (interactive) {
      connectInteractive = true;
      if (!connectPromise) {
        connectDeferToolchainPrompt = Boolean(deferToolchainPrompt);
      } else if (!deferToolchainPrompt) {
        connectDeferToolchainPrompt = false;
      }
    }
    if (connectPromise) return connectPromise;
    const run = (async () => {
      const prevHostUrl = adapter.state.hostUrl;
      const prevCookie = adapter.state.cookie;
      const prevPid = adapter.state.pid;
      const prevWasToolchainMissing = Boolean(adapter.state.toolchainMissing);
      adapter.updateState({ status: 'connecting', error: null });
      try {
        await nativeBridge.readyAsync?.();
        pushWorkspaceInit();
        await pushSecrets();
        const cfgPayload = buildConfigurePayload();
        const configured = await daemonRpc('dsh.configure', cfgPayload);
        if (configured && configured.ok === false) {
          const cfgErr = new Error(configured.error || 'DSH configure failed');
          if (configured.code || configured.errorCode) cfgErr.code = configured.code || configured.errorCode;
          throw cfgErr;
        }
        const started = await daemonRpc('dsh.start');
        if (!started || started.ok === false || started.gatewayConnected === false) {
          const startErr = new Error(started?.error || started?.gatewayError || 'DSH start failed');
          if (started?.code || started?.errorCode) startErr.code = started.code || started.errorCode;
          throw startErr;
        }
        const startedStatus = (started.status && typeof started.status === 'object') ? started.status : started;
        adapter.updateState({
          ...startedStatus,
          gatewayConnected: started.gatewayConnected,
          status: started.ok !== false ? 'connected' : 'disconnected',
          error: started.error || started.gatewayError || null,
          toolchainMissing: false,
        });
        const launch = await daemonRpc('dsh.launchUrl').catch(() => null);
        if (launch && typeof launch === 'object') {
          if (launch.connected === false) {
            const launchErr = new Error(launch.error || 'DSH Web session endpoint is not ready');
            if (launch.code || launch.errorCode) launchErr.code = launch.code || launch.errorCode;
            throw launchErr;
          }
          adapter.updateState({
            baseUrl: launch.baseUrl || extractOrigin(launch.launchUrl) || adapter.state.hostUrl,
            launchUrl: launch.launchUrl || '',
            browserCookie: launch.browserCookie || launch.cookie || '',
            connected: launch.connected,
            toolchainMissing: false,
          });
        }
        await syncDaemonSnapshot();
        const resolvedSid = launch?.sessionId || started?.sessionId || startedStatus?.sessionId || '';
        if (resolvedSid && !projectBindings.getSelected()?.sessionId) {
          const curProj = projectBindings.currentProject();
          const wsDir = curProj?.workspaceDir || cfgPayload.workspaceFolderPath || '';
          projectBindings.syncFromDaemon({
            sessions: [{
              sessionId: resolvedSid,
              workspaceId: wsDir,
              workspaceFolderKey: curProj?.key || normalizeFolderKey(wsDir),
            }],
            daemonBindings: [],
          });
        }
        const selectedSid = projectBindings.getSelected()?.sessionId || resolvedSid;
        if (selectedSid && !projectBindings.getBrowsingForeignSessionId?.()) {
          await daemonRpc('mcp.authorizeSession', selectedSid).catch(() => {});
        }
        if (cfgPayload.workspaceTrusted) {
          void trustGate.checkAndPrompt({ interactive: false }).catch(() => {});
        }
        const restoredHandled = await dshPanel?.notifyHostConnected?.().catch(() => false);
        const hostEndpointChanged = Boolean(
          prevWasToolchainMissing ||
          (prevHostUrl && adapter.state.hostUrl && prevHostUrl !== adapter.state.hostUrl) ||
          (prevCookie && adapter.state.cookie && prevCookie !== adapter.state.cookie) ||
          (prevPid > 0 && adapter.state.pid > 0 && prevPid !== adapter.state.pid)
        );
        if (
          !restoredHandled &&
          !openPanelInFlight &&
          !transportRecoveryInFlight &&
          dshPanel?.panel &&
          (hostEndpointChanged || !dshPanel.hasLoadedDocument)
        ) {
          const targetSid = projectBindings.getBrowsingForeignSessionId?.()
            || projectBindings.getSelected()?.sessionId
            || selectedSid
            || dshPanel.loadedSessionId
            || null;
          await adapter.connectWebview().catch(() => {});
          await dshPanel.refresh({ sessionId: targetSid }).catch(() => {});
        }
        return adapter.state;
      } catch (err) {
        if (isToolchainMissingError(err, { runtimeMode: getRuntimeMode() })) {
          const rawErrMsg = String(err?.message || err || 'AIRTL_TOOLCHAIN_MISSING');
          out.appendLine(`[dsh] AI runtime toolchain not installed: ${rawErrMsg}`);
          adapter.updateState({
            status: 'disconnected',
            baseUrl: '',
            launchUrl: '',
            browserCookie: '',
            cookie: '',
            pid: 0,
            error: rawErrMsg,
            toolchainMissing: true,
          });
          if (dshPanel?.panel && dshPanel.restoredPendingRefresh) {
            void dshPanel.showToolchainMissing?.(buildHostToolchainGuide(), { reveal: false }).catch(() => {});
          }
          if (connectInteractive && !connectDeferToolchainPrompt) {
            void promptToolchainMissing(err);
          }
          return adapter.state;
        }
        const friendly = formatFriendlyDshError(err, vscode.env?.language);
        adapter.updateState({ status: 'disconnected', error: friendly, toolchainMissing: false });
        if (dshPanel?.panel && dshPanel.restoredPendingRefresh) {
          dshPanel.notifyRestoreBlocked?.(friendly, { showRetry: true });
        }
        if (connectInteractive) {
          notify(vscode, 'showErrorMessage', `Airtl DSH connect failed: ${friendly}`);
        }
        return adapter.state;
      } finally {
        if (connectPromise === run) {
          connectPromise = null;
          connectInteractive = false;
          connectDeferToolchainPrompt = false;
        }
      }
    })();
    connectPromise = run;
    return run;
  };

  // G-01: Single-flight dead resident host auto-recovery wired into `DshWebPanel` /
  // `DshPanelTransport` via callback injection (keeps `panel/` 100% free of `dsh.start`).
  const recoverDeadTransport = (detail = {}) => {
    if (transportRecoveryInFlight) return transportRecoveryInFlight;
    const op = (async () => {
      try {
        const prevHostUrl = adapter.state.hostUrl;
        const prevCookie = adapter.state.cookie;
        await waitForToolchainSwapIfActive();
        if (openPanelInFlight) {
          await openPanelInFlight.catch(() => null);
          if (adapter.state.status === 'connected' && dshPanel?.hasLoadedDocument) return true;
        }
        const attemptOnce = async () => {
          let reconnectedHost = false;
          const st0 = await daemonRpc('dsh.status').catch(() => null);
          let launch = null;
          let liveBaseUrl = '';
          let liveCookie = '';
          if (st0 && st0.running === false) {
            reconnectedHost = true;
            const st = await connect({ interactive: false });
            if (st.status !== 'connected' || !adapter.state.hostUrl) return false;
            liveBaseUrl = adapter.state.hostUrl;
            liveCookie = adapter.state.cookie || '';
          } else {
            launch = await daemonRpc('dsh.launchUrl').catch(() => null);
            liveBaseUrl = launch && launch.connected !== false
              ? (launch.baseUrl || launch.url || extractOrigin(launch.launchUrl) || '')
              : '';
            liveCookie = launch?.browserCookie || launch?.cookie || '';
            if (!liveBaseUrl) {
              reconnectedHost = true;
              const st = await connect({ interactive: false });
              if (st.status !== 'connected' || !adapter.state.hostUrl) return false;
              liveBaseUrl = adapter.state.hostUrl;
              liveCookie = adapter.state.cookie || '';
            } else {
              adapter.updateState({
                baseUrl: liveBaseUrl,
                launchUrl: launch?.launchUrl || '',
                browserCookie: liveCookie,
                cookie: liveCookie,
                connected: true,
                status: 'connected',
                error: null,
                toolchainMissing: false,
              });
            }
          }
          await syncDaemonSnapshot().catch(() => {});
          const targetSid = projectBindings.getBrowsingForeignSessionId?.()
            || projectBindings.getSelected()?.sessionId
            || launch?.sessionId
            || dshPanel?.loadedSessionId
            || null;
          const shouldReloadPanel = Boolean(
            dshPanel?.panel && (
              reconnectedHost ||
              prevHostUrl !== liveBaseUrl ||
              (prevCookie && liveCookie && prevCookie !== liveCookie) ||
              !dshPanel.hasLoadedDocument ||
              detail?.reason === 'ws-401' ||
              detail?.reason === 'ws-conn-dead'
            )
          );
          if (shouldReloadPanel) {
            await adapter.connectWebview().catch(() => {});
            await dshPanel.refresh({ sessionId: targetSid }).catch(() => {});
          }
          return true;
        };
        const firstOk = await attemptOnce();
        if (firstOk) return true;
        if (!adapter.state.toolchainMissing && dshPanel?.panel) {
          await new Promise(r => setTimeout(r, 500));
          await waitForToolchainSwapIfActive();
          return await attemptOnce();
        }
        return false;
      } catch (err) {
        out.appendLine(`[dsh] dead transport recovery failed: ${err?.message || err}`);
        return false;
      } finally {
        if (transportRecoveryInFlight === op) transportRecoveryInFlight = null;
      }
    })();
    transportRecoveryInFlight = op;
    return op;
  };

  // G-10 + R2-6: Single-flight `openPanelInFlight` with 0ms `openPending()` response
  // when disconnected AND pre-open workspace `visibleMain` session guarantee so shared
  // loopback `localStorage` never lands on another project's session!
  const openPanelForCurrentProject = (options = {}) => {
    if (getSelectedAiTool() !== 'dsh') {
      return Promise.resolve(
        notify(vscode, 'showInformationMessage', 'Set vivadoProjectExplorer.ai.tool to "dsh" to open the DSH panel.'),
      );
    }
    const shouldReveal = options.reveal !== false;
    if (openPanelInFlight) {
      if (shouldReveal && dshPanel?.panel) {
        dshPanel.panel.reveal?.(dshPanel.panelInOwnWindow ? undefined : vscode.ViewColumn?.Active, false);
      }
      return openPanelInFlight;
    }
    const op = (async () => {
      let forceRefreshAfterReconnect = Boolean(options.forceRefresh);
      if (adapter.state.status === 'connected') {
        const prevHostUrl = adapter.state.hostUrl;
        const prevPid = adapter.state.pid;
        const liveStatus = await daemonRpc('dsh.status').catch(() => null);
        const deadHost = Boolean(liveStatus && (liveStatus.running === false || liveStatus.connected === false));
        const swappedHost = Boolean(
          !deadHost && liveStatus && (
            (typeof liveStatus.baseUrl === 'string' && liveStatus.baseUrl && prevHostUrl && liveStatus.baseUrl.replace(/\/+$/, '') !== prevHostUrl) ||
            (prevPid > 0 && typeof liveStatus.dshPid === 'number' && liveStatus.dshPid > 0 && liveStatus.dshPid !== prevPid)
          )
        );
        if (deadHost || swappedHost) {
          adapter.updateState({
            status: 'disconnected',
            baseUrl: '',
            launchUrl: '',
            browserCookie: '',
            cookie: '',
            pid: 0,
          });
          forceRefreshAfterReconnect = true;
        }
      }
      let pendingOpenTask = null;
      if (adapter.state.status !== 'connected') {
        if (shouldReveal && dshPanel && (!adapter.state.toolchainMissing || Boolean(dshPanel.panel))) {
          pendingOpenTask = dshPanel.openPending({ reveal: true }).catch(() => null);
        }
        const st = await connect({ interactive: true, deferToolchainPrompt: shouldReveal });
        if (pendingOpenTask) await pendingOpenTask;
        if (st.status !== 'connected') {
          if (st.toolchainMissing) {
            if (shouldReveal && dshPanel) {
              await dshPanel.showToolchainMissing(buildHostToolchainGuide(), { reveal: true }).catch(() => null);
              void promptToolchainMissing(st.error || st);
            } else if (dshPanel?.panel && dshPanel.restoredPendingRefresh) {
              await dshPanel.showToolchainMissing(buildHostToolchainGuide(), { reveal: false }).catch(() => null);
            }
            return st;
          }
          if (dshPanel?.panel && dshPanel.restoredPendingRefresh) {
            dshPanel.notifyRestoreBlocked?.(
              formatFriendlyDshError(st.error || 'DSH Host is not connected', vscode.env?.language),
              { showRetry: true },
            );
          }
          return st;
        }
      }
      const wsFolder = currentWorkspaceFolderPath();
      if (!projectBindings.getSelected()?.sessionId && wsFolder) {
        await syncDaemonSnapshot();
        if (!projectBindings.getSelected()?.sessionId && managedMode()) {
          const launch = await daemonRpc('dsh.launchUrl').catch(() => null);
          if (launch?.sessionId) {
            const curProj = projectBindings.currentProject();
            projectBindings.syncFromDaemon({
              sessions: [{
                sessionId: launch.sessionId,
                workspaceId: curProj?.workspaceDir || wsFolder,
                workspaceFolderKey: curProj?.key || normalizeFolderKey(wsFolder),
              }],
              daemonBindings: [],
            });
            if (!projectBindings.getBrowsingForeignSessionId?.()) {
              await daemonRpc('mcp.authorizeSession', launch.sessionId).catch(() => {});
            }
          }
        }
      }
      return dshPanel.open(forceRefreshAfterReconnect ? { ...options, forceRefresh: true } : options);
    })().finally(() => {
      if (openPanelInFlight === op) openPanelInFlight = null;
    });
    openPanelInFlight = op;
    return op;
  };

  dshPanel = new DshWebPanel({
    context,
    vscode,
    adapter,
    projectBindings,
    attachPanel,
    output: out,
    onRestoredReady: () => openPanelForCurrentProject({ reveal: false }),
    isConnecting: () => adapter.state.status === 'connecting',
    onTransportDead: recoverDeadTransport,
    getContextOverlay: () => {
      const foreignSid = typeof projectBindings.getBrowsingForeignSessionId === 'function'
        ? String(projectBindings.getBrowsingForeignSessionId() || '').trim()
        : '';
      if (foreignSid) {
        return { browsingForeign: true, browsingForeignSessionId: foreignSid };
      }
      const isDetached = Boolean(bgTaskView.taskId && bgTaskView.userDetachedFromTaskId === bgTaskView.taskId);
      if (bgTaskView.activeSessionId && !isDetached) {
        return {
          activeTaskSessionId: bgTaskView.activeSessionId,
          activeTaskLabel: bgTaskView.label || '',
          ...(bgTaskView.pendingCreateSessionId ? { pendingCreateSessionId: bgTaskView.pendingCreateSessionId } : {}),
        };
      }
      return {};
    },
    getPreferredSessionId: () => {
      const isDetached = Boolean(bgTaskView.taskId && bgTaskView.userDetachedFromTaskId === bgTaskView.taskId);
      return !isDetached && bgTaskView.activeSessionId ? bgTaskView.activeSessionId : '';
    },
    canAutoNavigate: () => !projectBindings.getBrowsingForeignSessionId?.(),
  });

  // Ch3 Daemon -> Host async uplink event dispatcher.
  const handleDelegation = async (kind, ev) => {
    const rawId = ev?.delegationId !== undefined ? ev.delegationId : ev?.payload?.delegationId;
    const delegationId = typeof rawId === 'number' ? rawId : Number(rawId || 0);
    const action = ev?.action || ev?.payload?.action || '';
    const payload = (ev?.payload && typeof ev.payload === 'object') ? ev.payload : {};
    try {
      let result;
      if (kind === 'DelegateArchitectureTool') {
        if (!archCompat || typeof archCompat.handleDelegatedTool !== 'function') {
          throw new Error('No Architecture compatibility adapter is registered');
        }
        result = await archCompat.handleDelegatedTool(action, payload);
      } else {
        const uiTarget = (payload.cell && typeof payload.cell === 'object') ? payload.cell : payload;
        const map = {
          openSourceLocation: () => uiActions.openSourceLocation?.(payload, payload.location),
          locateHierarchyNode: () => uiActions.locateHierarchyNode?.(uiTarget),
          openBlockView: () => uiActions.openBlockView?.(uiTarget),
          refreshProjectView: () => uiActions.refreshProjectView?.(payload.projectKey),
          listSceneNets: () => uiActions.listSceneNets?.(payload),
          highlightSceneNet: () => uiActions.highlightSceneNet?.(payload),
          // Compatibility aliases for snake_case callers:
          open_source_location: () => uiActions.openSourceLocation?.(payload, payload.location),
          locate_hierarchy_node: () => uiActions.locateHierarchyNode?.(uiTarget),
          open_block_view: () => uiActions.openBlockView?.(uiTarget),
          refresh_project_view: () => uiActions.refreshProjectView?.(payload.projectKey),
          list_scene_nets: () => uiActions.listSceneNets?.(payload),
          highlight_scene_net: () => uiActions.highlightSceneNet?.(payload),
        };
        const fn = map[action] || uiActions[action];
        if (typeof fn !== 'function') throw new Error(`Unsupported delegated UI action: ${action}`);
        result = await fn(payload);
      }
      await daemonRpc('mcp.delegateReply', delegationId, true, JSON.stringify(result ?? {}), '');
    } catch (err) {
      await daemonRpc('mcp.delegateReply', delegationId, false, '', String(err?.message || err)).catch(() => {});
    }
  };

  let lastEpochPublishPromise = null;
  const publishActiveEpoch = (state = activeProjectState, boundArg = null) => {
    const bound = boundArg || (state ? readBoundProjectContext(vscode, state) : null);
    if (!bound) return Promise.resolve(null);
    const rawManifestPaths = [
      ...(Array.isArray(state?.graph?.paths) ? state.graph.paths : []),
      ...(Array.isArray(state?.graph?.dependencyFiles) ? state.graph.dependencyFiles : []),
      ...(Array.isArray(state?.proj?.headerFiles)
        ? state.proj.headerFiles.map(f => (typeof f === 'string' ? f : f?.path))
        : []),
    ].filter(p => typeof p === 'string' && p.length > 0);
    const seenManifest = new Set();
    const manifestPaths = [];
    for (const p of rawManifestPaths) {
      const normKey = process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p;
      if (seenManifest.has(normKey)) continue;
      seenManifest.add(normKey);
      manifestPaths.push(p);
    }
    // Iron Rule 3 (J3): workspaceFolderKey identifies the VS Code folder,
    // while contextKey identifies the active .xpr/.tcl/source project.
    const contextKey = (typeof state?.proj?.srcKey === 'string' && state.proj.srcKey)
      ? state.proj.srcKey
      : (bound.sourceMode && bound.sourcePath ? `${bound.sourceMode}:${bound.sourcePath}` : bound.key);
    const epochPayload = {
      workspaceFolderKey: bound.key,
      contextKey,
      manifestPaths,
    };
    if (typeof state?.graph?.handle === 'number') {
      epochPayload.graphHandle = state.graph.handle;
    }
    const p = daemonRpc('mcp.publishEpoch', epochPayload).catch(err => {
      out.appendLine(`[dsh:epoch] publishEpoch failed: ${err?.message || err}`);
      return null;
    });
    lastEpochPublishPromise = p;
    return p;
  };

  const unsubDaemonEvents = typeof nativeBridge.onDaemonEvent === 'function'
    ? nativeBridge.onDaemonEvent(ev => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.event === 'DaemonReady') {
        pushWorkspaceInit();
        void pushSecrets();
        pushLicense({ status: 'active' });
        if (activeProjectState) publishActiveEpoch(activeProjectState);
        return;
      }
      if (ev.event === 'EventArtifactUpdated') {
        for (const fn of artifactListeners) {
          try { fn(ev.payload || ev); } catch (_) {}
        }
        return;
      }
      if (ev.event === 'EventTaskTreeChanged') {
        const p = ev.payload;
        let mergedDelta = null;
        if (Array.isArray(p?.tasks)) {
          applyTaskSnapshot(p.tasks);
        } else if (Array.isArray(p)) {
          applyTaskSnapshot(p);
        } else if (p && typeof p === 'object') {
          const delta = (p.task && typeof p.task === 'object')
            ? p.task
            : ((p.delta && typeof p.delta === 'object') ? p.delta : p);
          mergedDelta = applyTaskDelta(delta);
        }
        const activeTask = mergedDelta || (
          (p?.task && typeof p.task === 'object')
            ? p.task
            : (!Array.isArray(p) && p && typeof p === 'object' && !Array.isArray(p.tasks) ? p : null)
        );
        if (!activeTask) return;
        const explicitTrack = activeTask.sessionTrack || activeTask.track || '';
        const isDedicatedBg = explicitTrack === 'dedicated-bg';
        const isTrackedTask = Boolean(isDedicatedBg || activeTask.capabilityId === 'rtl.full_analysis');
        const activeStatus = typeof activeTask.status === 'string' ? activeTask.status : '';
        const activeRunning = activeStatus === 'running' || activeStatus === 'executing';
        const isTerminal = ['completed', 'failed', 'cancelled', 'ended', 'rejected'].includes(activeStatus);
        if (
          Boolean(projectBindings.getBrowsingForeignSessionId?.()) ||
          Boolean(archCompat?.isDispatchLockActive?.())
        ) {
          if (isTrackedTask && isTerminal) {
            resetBgTaskView();
            dshPanel?.setContextOverlay?.(null);
            void dshPanel?.updateContext?.({ dedupe: true }).catch(() => {});
          }
          return;
        }
        const activeSid = typeof activeTask.sessionId === 'string' ? activeTask.sessionId.trim() : '';
        if (isTrackedTask) {
          const taskKey = String(activeTask.taskId || activeTask.requestId || activeTask.id || '').trim();
          if (activeRunning && activeSid) {
            if (taskKey && taskKey !== bgTaskView.taskId) {
              bgTaskView.taskId = taskKey;
              bgTaskView.prevSessionId = '';
              bgTaskView.activeSessionId = '';
              bgTaskView.loadedActiveSessionOnce = false;
              bgTaskView.userDetachedFromTaskId = '';
            }
            if (bgTaskView.activeSessionId && bgTaskView.activeSessionId !== activeSid) {
              bgTaskView.prevSessionId = bgTaskView.activeSessionId;
              bgTaskView.loadedActiveSessionOnce = Boolean(dshPanel?.loadedSessionId === activeSid);
            } else if (dshPanel?.loadedSessionId === activeSid) {
              bgTaskView.loadedActiveSessionOnce = true;
            }
            bgTaskView.activeSessionId = activeSid;
            const total = Number(activeTask.total ?? p?.total ?? 0);
            const completed = Number(activeTask.completed ?? p?.completed ?? 0);
            const rawLabelVal = activeTask.currentLabel ?? activeTask.label ?? p?.currentLabel ?? p?.label ?? '';
            const rawLabel = typeof rawLabelVal === 'string' ? rawLabelVal.trim() : '';
            const stepLabel = total > 0 && Number.isFinite(completed)
              ? completed + '/' + total + (rawLabel ? ' · ' + rawLabel : '')
              : rawLabel;
            bgTaskView.label = stepLabel;
            const isDetached = Boolean(bgTaskView.taskId && bgTaskView.userDetachedFromTaskId === bgTaskView.taskId);
            if (!isDetached) {
              bgTaskView.pendingCreateSessionId = dshPanel?.loadedSessionId === activeSid ? '' : activeSid;
              if (dshPanel?.panel) {
                const alreadyTargeting =
                  dshPanel.requestedSessionId === activeSid &&
                  (dshPanel.loadedSessionId === activeSid || dshPanel._pendingNavTargetId === activeSid);
                if (!alreadyTargeting) {
                  void dshPanel.navigateSession(activeSid).catch(() => {});
                } else {
                  void dshPanel.updateContext({ dedupe: true }).catch(() => {});
                }
              }
            } else {
              bgTaskView.pendingCreateSessionId = '';
            }
          } else if (isTerminal) {
            const wasDetached = Boolean(bgTaskView.taskId && bgTaskView.userDetachedFromTaskId === bgTaskView.taskId);
            const prevActiveSid = bgTaskView.activeSessionId;
            resetBgTaskView();
            dshPanel?.setContextOverlay?.(null);
            const shownSid = activeSid || prevActiveSid || dshPanel?.loadedSessionId || '';
            const alreadySelected = Boolean(shownSid && projectBindings.getSelected()?.sessionId === shownSid);
            if (
              !wasDetached &&
              dshPanel?.panel &&
              shownSid &&
              !alreadySelected &&
              (dshPanel.loadedSessionId === shownSid || dshPanel.requestedSessionId === shownSid) &&
              (activeSid === shownSid || prevActiveSid === shownSid || projectBindings.isEphemeralTaskSession?.(shownSid)) &&
              !projectBindings.isTurnOrArchLockActive?.()
            ) {
              void projectBindings.select(shownSid)
                .then(() => dshPanel.updateContext({ dedupe: true }))
                .catch(() => {});
            } else if (dshPanel?.panel) {
              void dshPanel.updateContext({ dedupe: true }).catch(() => {});
            }
          }
          return;
        }
        if (activeRunning && activeSid && dshPanel?.panel && dshPanel.loadedSessionId !== activeSid && dshPanel.requestedSessionId !== activeSid) {
          void projectBindings.select(activeSid).catch(() => {});
          void dshPanel.navigateSession(activeSid).catch(() => {});
        }
        return;
      }
      if (ev.event === 'EventDshStateChanged') {
        adapter.updateState(ev.payload || {});
        return;
      }
      if (ev.event === 'DelegateUiAction' || ev.event === 'DelegateArchitectureTool') {
        void handleDelegation(ev.event, ev);
      }
    })
    : () => {};

  const setProjectContext = state => {
    const prevKey = projectBindings.currentProject()?.key || '';
    activeProjectState = state || null;
    const bound = readBoundProjectContext(vscode, state);
    if (!bound || bound.key !== prevKey) {
      resetBgTaskView();
    }
    projectBindings.setProject(bound);
    taskTree.setProject(bound);
    pushWorkspaceInit();
    if (bound) {
      publishActiveEpoch(state, bound);
    }
  };

  const refreshTasks = async () => {
    taskTree.refresh();
    const snap = await daemonRpc('ai.getTaskSnapshot').catch(() => null);
    if (Array.isArray(snap?.tasks)) applyTaskSnapshot(snap.tasks);
    else if (Array.isArray(snap)) applyTaskSnapshot(snap);
    return snap;
  };

  // Register WebviewPanelSerializer for `onWebviewPanel:airtl.dsh.web` (Gate 5.1).
  if (typeof vscode.window?.registerWebviewPanelSerializer === 'function') {
    context?.subscriptions?.push?.(
      vscode.window.registerWebviewPanelSerializer('airtl.dsh.web', {
        deserializeWebviewPanel(panel, state) {
          return dshPanel.restore(panel, state);
        },
      })
    );
  }

  // Register all `airtl.dsh.*` commands as thin daemon RPC forwarders (Gate 5.1 + Gate 2.2).
  context?.subscriptions?.push?.(
    statusBar,
    { dispose: () => { unsubDaemonEvents(); trustGate.dispose(); dshPanel.dispose(); taskTree.dispose(); } },
  );
  if (typeof vscode.commands?.registerCommand === 'function') {
    context?.subscriptions?.push?.(
      vscode.commands.registerCommand('airtl.dsh.connect', () => connect({ interactive: true })),
      vscode.commands.registerCommand('airtl.dsh.disconnect', async () => {
        const selected = projectBindings.getSelected();
        if (selected?.sessionId) await daemonRpc('mcp.revokeSession', selected.sessionId).catch(() => {});
        adapter.disconnect();
        return adapter.state;
      }),
      vscode.commands.registerCommand('airtl.dsh.stopHost', async (opts = {}) => {
        const force = Boolean(opts && typeof opts === 'object' && opts.force === true);
        const res = await daemonRpc('dsh.stopHost', { force }).catch(err => ({ ok: false, error: err?.message || String(err) }));
        if (res && res.ok === false) {
          const msg = formatFriendlyDshError(res.error || 'Failed to stop resident DSH host', vscode.env?.language);
          notify(vscode, 'showWarningMessage', msg);
          return res;
        }
        adapter.updateState({ status: 'disconnected', baseUrl: '', cookie: '', pid: 0, error: null });
        const zh = String(vscode.env?.language || '').toLowerCase().startsWith('zh');
        notify(vscode, 'showInformationMessage', zh ? '已停止常驻 Airtl DSH 宿主。' : 'Stopped resident Airtl DSH Host.');
        return res;
      }),
      vscode.commands.registerCommand('airtl.dsh.approveProjectMcp', () =>
        trustGate.checkAndPrompt({ interactive: true })
      ),
      vscode.commands.registerCommand('airtl.dsh.statusBarClick', () => openPanelForCurrentProject({ autoSelectLatest: true })),
      vscode.commands.registerCommand('airtl.dsh.openPanel', () => openPanelForCurrentProject()),
      vscode.commands.registerCommand('airtl.dsh.createProjectSession', () => openPanelForCurrentProject({ forceRefresh: true })),
      vscode.commands.registerCommand('airtl.dsh.openPromptPolicy', async () => {
        const res = await daemonRpc('dsh.updatePromptPolicy', {}, { ensureFiles: true })
          .catch(err => ({ ok: false, error: err?.message || String(err), code: err?.code }));
        if ((res?.error || res?.ok === false) && isToolchainMissingError(res, { runtimeMode: getRuntimeMode() })) {
          adapter.updateState({
            status: 'disconnected',
            baseUrl: '',
            cookie: '',
            pid: 0,
            error: String(res.error || 'AIRTL_TOOLCHAIN_MISSING'),
            toolchainMissing: true,
          });
          return promptToolchainMissing(res);
        }
        const targetDir = res?.policyDir || adapter.state.policyDir || '';
        if (!res?.ok || !targetDir) {
          return notify(vscode, 'showErrorMessage', `Prompt policy unavailable: ${formatFriendlyDshError(res?.error || 'daemon policyDir unavailable', vscode.env?.language)}`);
        }
        adapter.updateState({ policyDir: targetDir });
        for (const name of ['system.md', 'keywords.json', 'message.md']) {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(targetDir, name)));
          if (name === 'system.md') await vscode.window.showTextDocument(doc, vscode.ViewColumn?.One);
        }
        return notify(vscode, 'showInformationMessage', `Airtl prompt policy files opened from ${targetDir}.`);
      }),
      vscode.commands.registerCommand('airtl.dsh.openTaskSession', async item => {
        const id = typeof item === 'string' ? item : item?.taskRequestId;
        const snap = id ? await daemonRpc('ai.getTaskSnapshot', id).catch(() => null) : null;
        const sid = snap?.sessionId || snap?.result?.sessionId || item?.sessionId || '';
        return openPanelForCurrentProject(sid ? { sessionId: sid } : {});
      }),
      vscode.commands.registerCommand('airtl.dsh.refreshTasks', refreshTasks),
      vscode.commands.registerCommand('airtl.dsh.installSessionBinding', async () => {
        const res = await daemonRpc('dsh.restart').catch(err => ({ ok: false, error: err?.message || String(err), code: err?.code }));
        if ((res?.error || res?.ok === false) && isToolchainMissingError(res, { runtimeMode: getRuntimeMode() })) {
          adapter.updateState({ status: 'disconnected', baseUrl: '', cookie: '', pid: 0, error: String(res.error || 'AIRTL_TOOLCHAIN_MISSING'), toolchainMissing: true });
          return promptToolchainMissing(res);
        }
        return notify(vscode, res?.error ? 'showErrorMessage' : 'showInformationMessage',
          res?.error ? `Session binding setup failed: ${formatFriendlyDshError(res.error, vscode.env?.language)}` : 'Airtl DSH session binding verified by native daemon.');
      }),
      vscode.commands.registerCommand('airtl.dsh.installFactTools', async () => {
        const ep = await daemonRpc('mcp.endpoint').catch(err => ({ error: err.message }));
        return notify(vscode, ep?.error ? 'showErrorMessage' : 'showInformationMessage',
          ep?.error ? `Fact MCP tools check failed: ${ep.error}` : `Airtl native Fact MCP ready (${ep?.baseUrl || ep?.url || ep?.endpoint || 'loopback'}).`);
      }),
      vscode.commands.registerCommand('airtl.dsh.repairFactTools', async () => {
        const res = await daemonRpc('dsh.restart').catch(err => ({ ok: false, error: err?.message || String(err), code: err?.code }));
        if ((res?.error || res?.ok === false) && isToolchainMissingError(res, { runtimeMode: getRuntimeMode() })) {
          adapter.updateState({ status: 'disconnected', baseUrl: '', cookie: '', pid: 0, error: String(res.error || 'AIRTL_TOOLCHAIN_MISSING'), toolchainMissing: true });
          return promptToolchainMissing(res);
        }
        return notify(vscode, res?.error ? 'showErrorMessage' : 'showInformationMessage',
          res?.error ? `Fact MCP repair failed: ${formatFriendlyDshError(res.error, vscode.env?.language)}` : 'Airtl DSH Fact MCP endpoint refreshed.');
      }),
      vscode.commands.registerCommand('airtl.dsh.installFpgaRules', async () => {
        const caps = await daemonRpc('ai.listCapabilities').catch(err => ({ error: err.message }));
        return notify(vscode, caps?.error ? 'showErrorMessage' : 'showInformationMessage',
          caps?.error ? `FPGA rules sync failed: ${caps.error}` : 'Airtl FPGA rules are managed automatically by native daemon.');
      }),
      vscode.commands.registerCommand('airtl.dsh.configureToken', async () => {
        if (managedMode()) return notify(vscode, 'showInformationMessage', 'Managed DSH Host authenticates automatically.');
        const token = await vscode.window.showInputBox({ title: 'Configure external DSH Host token', password: true, ignoreFocusOut: true });
        if (!token) return undefined;
        await context.secrets.store(TOKEN_KEY, token);
        await pushSecrets();
        return connect({ interactive: true });
      }),
      vscode.commands.registerCommand('airtl.dsh.selectSession', async () => {
        if (adapter.state.status !== 'connected') {
          const st = await connect({ interactive: true });
          if (st?.status !== 'connected') return undefined;
        } else {
          await syncDaemonSnapshot();
        }
        const items = projectBindings.list();
        if (!items.length) {
          if (adapter.state.toolchainMissing) {
            return promptToolchainMissing(adapter.state.error);
          }
          return notify(vscode, 'showInformationMessage', 'No DSH sessions found for this folder.');
        }
        const picked = await vscode.window.showQuickPick(
          items.map(b => ({ label: b.title || b.sessionId, description: b.sessionId, binding: b })),
          { placeHolder: 'Select the DSH Session for this folder' },
        );
        if (!picked) return undefined;
        await projectBindings.select(picked.binding.sessionId);
        if (dshPanel.panel) await dshPanel.refresh({ sessionId: picked.binding.sessionId });
        return picked.binding;
      }),
      vscode.commands.registerCommand('airtl.dsh.setEditorReference', async () => {
        const editor = vscode.window?.activeTextEditor;
        const filePath = editor?.document?.uri?.fsPath;
        if (!filePath) return notify(vscode, 'showWarningMessage', 'Open a local RTL source file first.');
        const ref = await dshPanel.setReference({
          kind: 'file', path: filePath,
          line: Number.isInteger(editor.selection?.active?.line) ? editor.selection.active.line + 1 : 0,
        });
        return notify(vscode, 'showInformationMessage', `DSH reference set to ${ref.label}.`);
      }),
      vscode.commands.registerCommand('airtl.dsh.setNodeReference', async treeItem => {
        const node = treeItem?.cell || treeItem;
        const filePath = (node?.instanceFile && node?.instanceLine > 0) ? node.instanceFile : node?.file;
        if (!filePath) return notify(vscode, 'showWarningMessage', 'Selected node has no readable source file.');
        const ref = await dshPanel.setReference({
          kind: 'node', path: filePath,
          line: (node?.instanceFile && node?.instanceLine > 0) ? node.instanceLine : node?.line,
          moduleName: node?.module || node?.moduleName || '',
          instanceName: node?.instance || node?.instanceName || '',
        });
        return notify(vscode, 'showInformationMessage', `DSH reference set to ${ref.label}.`);
      }),
      vscode.commands.registerCommand('airtl.dsh.clearReference', async () => {
        const cleared = await dshPanel.clearReference();
        return notify(vscode, 'showInformationMessage', cleared ? 'DSH reference cleared.' : 'No saved DSH reference.');
      }),
      vscode.commands.registerCommand('airtl.dsh.removeQueuedTask', async item => {
        const id = typeof item === 'string' ? item : item?.taskRequestId;
        if (!id) return notify(vscode, 'showInformationMessage', 'Select a queued task to remove.');
        await daemonRpc('ai.cancelTask', id).catch(() => {});
        await refreshTasks();
        return notify(vscode, 'showInformationMessage', `Cancelled task ${id}.`);
      }),
      vscode.commands.registerCommand('airtl.dsh.cancelSessionTurn', async item => {
        const taskId = typeof item === 'object' ? (item?.taskRequestId || '') : '';
        if (taskId) await daemonRpc('ai.cancelTask', taskId).catch(() => {});
        const sessionId = (typeof item === 'string' ? item : item?.sessionId) || projectBindings.getSelected()?.sessionId || '';
        const res = await cancelVisibleSessionTurn(sessionId);
        await refreshTasks();
        return notify(vscode, 'showInformationMessage', res.cancelled ? `Cancelled turn for ${res.sessionId}.` : 'No active DSH turn to cancel.');
      }),
    );
  }

  const cfgSub = vscode.workspace?.onDidChangeConfiguration?.(ev => {
    if (ev?.affectsConfiguration?.('vivadoProjectExplorer.ai')) {
      updateStatusBar(adapter.state);
      pushWorkspaceInit();
    }
  });
  if (cfgSub) context?.subscriptions?.push?.(cfgSub);

  updateStatusBar(adapter.state);
  pushWorkspaceInit();

  const interactions = {
    dispatchTaskAndWait: (task, opts) => {
      if (!archCompat || typeof archCompat.dispatchTaskAndWait !== 'function') {
        return Promise.reject(new Error('No Architecture compatibility adapter is registered'));
      }
      return archCompat.dispatchTaskAndWait(task, opts);
    },
    cancelVisibleSessionTurn,
    removeQueuedTask: taskId => daemonRpc('ai.cancelTask', taskId),
  };

  return {
    adapter,
    managedRuntime: {
      getIdentity: () => (managedMode() && adapter.state.status === 'connected'
        ? { storeId: adapter.state.storeId || 'daemon-managed', pid: adapter.state.pid }
        : null),
    },
    projectBindings,
    beginInteractiveTurn: label => projectBindings.beginTurnLock(label),
    endInteractiveTurn: token => projectBindings.endTurnLock(token),
    getSelectedSessionId: () => projectBindings.getSelected()?.sessionId || '',
    trustGate,
    taskTree,
    interactions,
    dshPanel,
    openPanel: openPanelForCurrentProject,
    navigatePanelSession: (sid, meta) => dshPanel.navigateSession(sid, meta),
    isArchLockActive: () => Boolean(archCompat?.isDispatchLockActive?.()),
    connect,
    promptToolchainMissing,
    ensureConnected: (opts = {}) => connect(opts),
    disconnect: () => adapter.disconnect(),
    stopHost: (opts = {}) => daemonRpc('dsh.stopHost', { force: Boolean(opts?.force) }),
    approveProjectMcp: (opts = {}) => trustGate.checkAndPrompt(opts),
    getRuntimeMode,
    getSelectedAiTool,
    selectedId: () => getSelectedAiTool(),
    startSelected: () => connect({ interactive: false }),
    testConnection: async (_dir, opts = {}) => {
      const st = await connect({ interactive: Boolean(opts?.interactive) });
      return {
        ok: st.status === 'connected',
        backend: 'dsh',
        tool: 'dsh',
        sessionId: projectBindings.getSelected()?.sessionId || '',
        toolchainMissing: Boolean(st.toolchainMissing),
        error: st.error ? formatFriendlyDshError(st.error, vscode.env?.language) : null,
      };
    },
    dispatchTask: async task => {
      const capId = task?.capabilityId || task?.feature || 'manual';
      const defaultPreferVisible = true;
      const preferVisibleSession = typeof task?.preferVisibleSession === 'boolean'
        ? task.preferVisibleSession
        : defaultPreferVisible;
      const separatePhaseSessions = typeof task?.separatePhaseSessions === 'boolean'
        ? task.separatePhaseSessions
        : false;
      const explicitSid = typeof task?.sessionId === 'string' && task.sessionId.trim()
        ? task.sessionId.trim()
        : (preferVisibleSession ? (projectBindings.getSelected()?.sessionId || '') : '');
      const lockToken = preferVisibleSession ? projectBindings.beginTurnLock?.(capId) : null;
      try {
        const res = await daemonRpc('ai.invoke', capId, {
          targetKind: task?.targetKind || 'project',
          nodeRef: task?.objectId || '',
          filePath: task?.sourceFile || '',
          locale: task?.locale || String(vscode.env?.language || 'en'),
          optionsJson: JSON.stringify({
            prompt: task?.prompt || '',
            taskType: task?.taskType || 'manual',
            moduleName: task?.moduleName || '',
            projectDir: task?.projectDir || '',
            preferVisibleSession,
            separatePhaseSessions,
            ...(explicitSid ? { sessionId: explicitSid } : {}),
          }),
        });
        if (res?.ok === false && isToolchainMissingError(res, { runtimeMode: getRuntimeMode() })) {
          const rawErr = String(res.error || 'AIRTL_TOOLCHAIN_MISSING');
          adapter.updateState({ status: 'disconnected', baseUrl: '', cookie: '', pid: 0, error: rawErr, toolchainMissing: true });
          if (task?.interactive !== false) {
            void promptToolchainMissing(res);
          }
        }
        return {
          ok: res?.ok !== false,
          backend: 'dsh',
          tool: 'dsh',
          sessionId: res?.sessionId || res?.result?.sessionId || '',
          status: res?.status || res?.result?.status || 'accepted',
          taskId: res?.taskId || '',
          ...(res?.error ? { error: formatFriendlyDshError(res.error, vscode.env?.language) } : {}),
        };
      } catch (err) {
        if (isToolchainMissingError(err, { runtimeMode: getRuntimeMode() })) {
          adapter.updateState({
            status: 'disconnected',
            baseUrl: '',
            cookie: '',
            pid: 0,
            error: String(err?.message || err),
            toolchainMissing: true,
          });
          if (task?.interactive !== false) {
            void promptToolchainMissing(err);
          }
        }
        throw err;
      } finally {
        if (lockToken) projectBindings.endTurnLock?.(lockToken);
      }
    },
    setUiActions: actions => Object.assign(uiActions, actions || {}),
    setProjectContext,
    ensureProjectEpochPublished: async (fallbackState = null) => {
      if (!activeProjectState && fallbackState) {
        setProjectContext(fallbackState);
      } else if (activeProjectState && !lastEpochPublishPromise) {
        publishActiveEpoch(activeProjectState);
      }
      if (lastEpochPublishPromise) {
        await lastEpochPublishPromise;
      }
    },
    getProjectContext: () => projectBindings.currentProject(),
    getProjectState: () => activeProjectState,
    onArtifactUpdated: fn => {
      if (typeof fn !== 'function') return () => {};
      artifactListeners.add(fn);
      return () => artifactListeners.delete(fn);
    },
    pushDirtyFiles,
    pushVisiblePanels,
    pushLicense,
    attachArchitectureCompat: compat => {
      archCompat = compat || null;
      if (archCompat && typeof archCompat.setOnDispatchLockChange === 'function') {
        archCompat.setOnDispatchLockChange(active => {
          if (!active) projectBindings.notifyArchLockReleased?.();
        });
      }
      if (archCompat && typeof archCompat.setOnToolchainMissing === 'function' && !archCompat.hasToolchainMissingHandler?.()) {
        archCompat.setOnToolchainMissing(err => promptToolchainMissing(err));
      }
    },
    setArchitectureMcpContextProvider: provider => {
      if (archCompat && typeof archCompat.setContextProvider === 'function') {
        archCompat.setContextProvider(provider);
      }
    },
    architectureSessionCapability: sessionId => {
      if (archCompat && typeof archCompat.sessionCapability === 'function') {
        return archCompat.sessionCapability(sessionId);
      }
      return {
        attached: false,
        sessionId: sessionId || '',
        workspaceId: '',
        hostKey: '',
        toolNames: [],
        reason: 'architecture-canvas-not-registered',
      };
    },
    ensureFactMcpServer: () => (archCompat && typeof archCompat.ensureFactMcpServer === 'function'
      ? archCompat.ensureFactMcpServer()
      : daemonRpc('mcp.endpoint')),
    verifyWorkspaceRouteOwner: sessionId => (archCompat && typeof archCompat.verifyWorkspaceRouteOwner === 'function'
      ? archCompat.verifyWorkspaceRouteOwner(sessionId)
      : daemonRpc('mcp.authorizeSession', sessionId).then(() => ({ ok: true, sessionId }))),
    getPromptPolicy: async () => {
      const res = await daemonRpc('dsh.getPromptPolicy', {
        policyDir: adapter.state.policyDir || '',
      });
      if (res && res.policyDir) adapter.updateState({ policyDir: res.policyDir });
      return res;
    },
    updatePromptPolicy: async patch => {
      const res = await daemonRpc('dsh.updatePromptPolicy', patch || {});
      if (res && res.policyDir) adapter.updateState({ policyDir: res.policyDir });
      if (!res || res.ok === false) throw new Error(res?.error || 'Failed to update prompt policy');
      return res;
    },
    notifyStartupScanSettled: ({ hasProject, aiEnabled } = {}) => {
      pushWorkspaceInit();
      if (!hasProject && adapter.state.status !== 'connected' && !adapter.state.toolchainMissing && dshPanel?.panel && dshPanel.restoredPendingRefresh) {
        dshPanel.notifyRestoreBlocked?.('Select an Airtl project source to open DSH.', { showRetry: true });
      }
      if (aiEnabled === false) statusBar.hide();
    },
    dispose: () => {
      // Strictly detach UI resources ONLY; never stop the resident DSH host!
      unsubDaemonEvents();
      trustGate.dispose();
      dshPanel.dispose();
      taskTree.dispose();
      statusBar.dispose();
    },
  };
}

module.exports = {
  registerDshRuntime,
  readBoundProjectContext,
  dshWorkspaceDirectory,
  resolveAirtlToolchainDir,
  TOKEN_KEY,
  AIRTL_TOOLCHAIN_DOWNLOAD_URL,
  TOOLCHAIN_MISSING_STATUS_TOOLTIP,
};
