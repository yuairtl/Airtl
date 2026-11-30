'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { assembleDocument } = require('../vendor/documentAssembly');
const { DshPanelTransport } = require('./panelTransport');
const { DshPanelUploadBridge } = require('./panelUploadBridge');
const {
  AIRTL_TOOLCHAIN_DOWNLOAD_URL,
  buildToolchainMissingGuide,
} = require('../../../core/aiErrors');

const REFERENCE_STORAGE_KEY = 'airtl.dsh.references.v1';

function normalizeReference(value, project) {
  if (!value || !project?.key || !project?.sourcePath || typeof value.path !== 'string' || !value.path) return null;
  let displayPath;
  if (path.isAbsolute(value.path)) {
    const sourcePath = path.resolve(value.path);
    const projectRoot = path.dirname(path.resolve(project.sourcePath));
    const relative = path.relative(projectRoot, sourcePath);
    const isInside = relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    displayPath = isInside ? relative.split(path.sep).join('/') : path.basename(sourcePath);
  } else {
    const relative = path.normalize(value.path);
    const escapesProject = relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
    displayPath = escapesProject ? path.basename(relative) : relative.split(path.sep).join('/');
  }
  const line = Number.isInteger(value.line) && value.line > 0 ? value.line : 0;
  const kind = value.kind === 'node' ? 'node' : 'file';
  const moduleName = typeof value.moduleName === 'string' ? value.moduleName.slice(0, 256) : '';
  const instanceName = typeof value.instanceName === 'string' ? value.instanceName.slice(0, 256) : '';
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId.slice(0, 512) : '';
  const workspaceId = typeof value.workspaceId === 'string' ? value.workspaceId.slice(0, 512) : '';
  const label = kind === 'node'
    ? `Node: ${instanceName || moduleName || displayPath}${moduleName && instanceName ? ` (${moduleName})` : ''}`
    : `File: ${displayPath}${line ? `:${line}` : ''}`;
  return { kind, path: displayPath, line, moduleName, instanceName, sessionId, workspaceId, label };
}

function isDarkTheme(vscode) {
  const kind = vscode.window.activeColorTheme?.kind;
  return kind === vscode.ColorThemeKind?.Dark || kind === vscode.ColorThemeKind?.HighContrast;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function errorDocument(vscode, message, options = {}) {
  const safe = escapeHtml(message || 'DSH Web UI could not be loaded');
  if (!options?.showRetry) {
    if (options?.loading === true) {
      return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>body{font:13px var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:24px}.loading-row{display:flex;align-items:center;gap:10px}.spinner{width:14px;height:14px;border:2px solid var(--vscode-progressBar-background,#0e70c0);border-top-color:transparent;border-radius:50%;animation:airtl-dsh-spin 0.8s linear infinite;flex-shrink:0}@keyframes airtl-dsh-spin{to{transform:rotate(360deg)}}</style></head><body><h3>DSH Web</h3><div class="loading-row"><span class="spinner" aria-hidden="true"></span><p>' + safe + '</p></div></body></html>';
    }
    return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>body{font:13px var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:24px}</style></head><body><h3>DSH Web</h3><p>' + safe + '</p></body></html>';
  }
  const retryLabel = escapeHtml(options?.retryLabel || 'Open / Reconnect DSH');
  const nonce = crypto.randomBytes(16).toString('hex');
  return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'nonce-' + nonce + '\'"><style>body{font:13px var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:24px}button{margin-top:12px;padding:6px 14px;border:none;border-radius:2px;cursor:pointer;font:inherit;color:var(--vscode-button-foreground,#fff);background:var(--vscode-button-background,#0e639c)}button:hover{background:var(--vscode-button-hoverBackground,#1177bb)}button:disabled{opacity:0.6;cursor:default}</style></head><body><h3>DSH Web</h3><p>' + safe + '</p><button id="airtl-dsh-retry" type="button">' + retryLabel + '</button><script nonce="' + nonce + '">(function(){try{window.__AIRTL_VSCODE__=window.__AIRTL_VSCODE__||acquireVsCodeApi();}catch(_){}var btn=document.getElementById("airtl-dsh-retry");if(!btn)return;btn.addEventListener("click",function(){btn.disabled=true;btn.textContent="Reconnecting\\u2026";try{window.__AIRTL_VSCODE__?.postMessage({type:"airtl-dsh-retry-open"});}catch(_){}});})();</script></body></html>';
}

function toolchainMissingDocument(vscode, guide) {
  const g = (guide && typeof guide === 'object') ? guide : buildToolchainMissingGuide(vscode?.env?.language);
  const actions = g.actions || {};
  const headerText = escapeHtml(actions.panelHeader || g.title || 'Airtl DSH Not Ready: Runtime Toolchain Required');
  const platformBadge = escapeHtml(g.platformBadge || 'Windows x64');
  const errorCode = escapeHtml(g.errorCode || 'AIRTL_TOOLCHAIN_MISSING');
  const urlLabel = escapeHtml(actions.panelUrlLabel || 'Download:');
  const downloadUrl = escapeHtml(g.downloadUrl || AIRTL_TOOLCHAIN_DOWNLOAD_URL);
  const copyUrlLabel = escapeHtml(actions.copyUrl || 'Copy URL');
  const openBrowserLabel = escapeHtml(actions.openBrowser || 'Open in Browser');
  const copyAiLabel = escapeHtml(actions.copyAiPrompt || 'Copy Prompt for AI');
  const connectLabel = escapeHtml(actions.panelConnect || 'Installed — Connect Now');
  const copiedFeedback = JSON.stringify(actions.copiedFeedback || '✓ Copied');
  const reconnectingText = JSON.stringify(g.zh ? '正在检测并连接…' : 'Checking & connecting…');
  const subtitle = escapeHtml(
    g.zh
      ? '启用 AI 代码解析、对话与自动化流程前，需先安装一次独立的 AI 运行环境包（与本机自有 Node / DSH 完全隔离）。'
      : 'Install the standalone Airtl AI runtime toolchain once before using AI RTL analysis, chat, or automated flows (isolated from your personal Node / DSH).',
  );
  const stepsHtml = (Array.isArray(g.steps) ? g.steps : [])
    .map(step => `<div class="step-item">${escapeHtml(step)}</div>`)
    .join('');
  const aiTipText = escapeHtml(g.aiTip || '');
  const nonce = crypto.randomBytes(16).toString('hex');

  return [
    '<!doctype html><html lang="' + (g.zh ? 'zh-CN' : 'en') + '"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'nonce-' + nonce + '\'">',
    '<style>',
    '*{box-sizing:border-box}',
    'body{margin:0;padding:32px 20px;font:13px/1.55 var(--vscode-font-family,system-ui,-apple-system,sans-serif);color:var(--vscode-foreground);background:var(--vscode-editor-background)}',
    '.card{max-width:640px;margin:0 auto;padding:24px;background:var(--vscode-editorWidget-background,rgba(128,128,128,0.06));border:1px solid var(--vscode-widget-border,rgba(128,128,128,0.3));border-radius:6px}',
    '.header-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}',
    '.title{margin:0;font-size:16px;font-weight:600;color:var(--vscode-foreground)}',
    '.badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
    '.badge{display:inline-block;padding:2px 8px;border-radius:3px;font-size:11px;font-family:var(--vscode-editor-font-family,monospace);border:1px solid var(--vscode-widget-border,rgba(128,128,128,0.35));color:var(--vscode-descriptionForeground)}',
    '.subtitle{margin:0 0 16px;color:var(--vscode-descriptionForeground);font-size:12.5px}',
    '.url-box{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 12px;margin-bottom:16px;border-radius:4px;border:1px solid var(--vscode-widget-border,rgba(128,128,128,0.28));background:var(--vscode-editor-background)}',
    '.url-label{font-weight:600;color:var(--vscode-foreground);white-space:nowrap}',
    '.url-text{flex:1 1 220px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--vscode-editor-font-family,monospace);color:var(--vscode-textLink-foreground,#3794ff)}',
    '.url-actions{display:flex;gap:6px;flex-wrap:wrap}',
    '.steps-box{display:flex;flex-direction:column;gap:8px;padding:12px 14px;margin-bottom:16px;border-radius:4px;border:1px solid var(--vscode-widget-border,rgba(128,128,128,0.22));background:var(--vscode-editor-background)}',
    '.step-item{color:var(--vscode-foreground);word-break:break-word}',
    '.ai-tip-box{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;margin-bottom:20px;border-radius:4px;border:1px dashed var(--vscode-widget-border,rgba(128,128,128,0.35))}',
    '.ai-tip-text{flex:1 1 260px;color:var(--vscode-descriptionForeground);font-size:12.5px}',
    'button{padding:6px 12px;border:none;border-radius:3px;cursor:pointer;font:inherit;white-space:nowrap}',
    '.btn-primary{padding:8px 18px;font-weight:600;color:var(--vscode-button-foreground,#fff);background:var(--vscode-button-background,#0e639c)}',
    '.btn-primary:hover{opacity:0.92}',
    '.btn-secondary{color:var(--vscode-button-secondaryForeground,var(--vscode-foreground));background:var(--vscode-button-secondaryBackground,rgba(128,128,128,0.22))}',
    '.btn-secondary:hover{opacity:0.9}',
    'button:disabled{opacity:0.6;cursor:default}',
    '.footer-row{display:flex;justify-content:flex-end}',
    '</style></head><body>',
    '<div class="card" data-airtl-card="toolchain-missing">',
    '<div class="header-row"><h2 class="title">' + headerText + '</h2>',
    '<div class="badges"><span class="badge">' + platformBadge + '</span><span class="badge">' + errorCode + '</span></div></div>',
    '<p class="subtitle">' + subtitle + '</p>',
    '<div class="url-box"><span class="url-label">' + urlLabel + '</span><span class="url-text" title="' + downloadUrl + '">' + downloadUrl + '</span>',
    '<div class="url-actions"><button id="airtl-dsh-copy-url" class="btn-secondary" type="button">' + copyUrlLabel + '</button>',
    '<button id="airtl-dsh-open-browser" class="btn-secondary" type="button">' + openBrowserLabel + '</button></div></div>',
    '<div class="steps-box">' + stepsHtml + '</div>',
    '<div class="ai-tip-box"><span class="ai-tip-text">' + aiTipText + '</span>',
    '<button id="airtl-dsh-copy-ai-prompt" class="btn-secondary" type="button">' + copyAiLabel + '</button></div>',
    '<div class="footer-row"><button id="airtl-dsh-retry" class="btn-primary" type="button">' + connectLabel + '</button></div>',
    '</div>',
    '<script nonce="' + nonce + '">(function(){',
    'var vscodeApi=null;try{window.__AIRTL_VSCODE__=window.__AIRTL_VSCODE__||acquireVsCodeApi();vscodeApi=window.__AIRTL_VSCODE__;}catch(_){}',
    'function post(msg){try{vscodeApi&&vscodeApi.postMessage(msg);}catch(_){}}',
    'function flashCopied(btn){if(!btn)return;var orig=btn.getAttribute("data-orig")||btn.textContent;btn.setAttribute("data-orig",orig);btn.textContent=' + copiedFeedback + ';setTimeout(function(){btn.textContent=orig;},1600);}',
    'var copyUrlBtn=document.getElementById("airtl-dsh-copy-url");if(copyUrlBtn)copyUrlBtn.addEventListener("click",function(){post({type:"airtl-dsh-copy-download"});flashCopied(copyUrlBtn);});',
    'var openBtn=document.getElementById("airtl-dsh-open-browser");if(openBtn)openBtn.addEventListener("click",function(){post({type:"airtl-dsh-open-download"});});',
    'var copyAiBtn=document.getElementById("airtl-dsh-copy-ai-prompt");if(copyAiBtn)copyAiBtn.addEventListener("click",function(){post({type:"airtl-dsh-copy-ai-prompt"});flashCopied(copyAiBtn);});',
    'var retryBtn=document.getElementById("airtl-dsh-retry");if(retryBtn)retryBtn.addEventListener("click",function(){var orig=retryBtn.getAttribute("data-orig")||retryBtn.textContent;retryBtn.setAttribute("data-orig",orig);retryBtn.disabled=true;retryBtn.textContent=' + reconnectingText + ';post({type:"airtl-dsh-retry-open"});setTimeout(function(){retryBtn.disabled=false;retryBtn.textContent=orig;},2000);});',
    'window.addEventListener("message",function(e){if(e&&e.data&&e.data.type==="airtl-dsh-ping"&&typeof e.data.pingId==="string"){post({type:"airtl-dsh-pong",pingId:e.data.pingId});}});',
    '})();</script></body></html>',
  ].join('');
}

class DshWebPanel {
  constructor({
    context,
    vscode,
    adapter,
    projectBindings,
    attachPanel,
    output,
    onRestoredReady = null,
    isConnecting = null,
    onTransportDead = null,
    getContextOverlay = null,
    getPreferredSessionId = null,
    canAutoNavigate = null,
  }) {
    this.context = context;
    this.vscode = vscode;
    this.adapter = adapter;
    this.projectBindings = projectBindings;
    this.attachPanel = attachPanel;
    this.output = output || { appendLine() {} };
    this.onRestoredReady = typeof onRestoredReady === 'function' ? onRestoredReady : null;
    this.isConnecting = typeof isConnecting === 'function' ? isConnecting : null;
    this.onTransportDead = typeof onTransportDead === 'function' ? onTransportDead : null;
    this.getContextOverlay = typeof getContextOverlay === 'function' ? getContextOverlay : null;
    this.getPreferredSessionId = typeof getPreferredSessionId === 'function' ? getPreferredSessionId : null;
    this.canAutoNavigate = typeof canAutoNavigate === 'function' ? canAutoNavigate : null;
    this.panel = null;
    this.panelBinding = null;
    this.transport = null;
    this.uploadBridge = null;
    this.panelId = null;
    this.refreshGeneration = 0;
    this.navigationSeq = 0;
    this.requestedSessionId = '';
    this.loadedSessionId = '';
    this.loadedHostKey = '';
    this._pendingNavTargetId = '';
    this._inlineOverlay = null;
    this.hasLoadedDocument = false;
    this.webviewBridgeReady = false;
    this._lastSentContextJson = '';
    this.pendingPongs = new Map();
    this.panelInOwnWindow = false;
    this.moveWindowInFlight = null;
    this.restoredPendingRefresh = false;
    this.restoreFallbackTimer = null;
    this._lastToolchainGuide = null;
    this.disposables = [];
    this.referenceStorageKey = REFERENCE_STORAGE_KEY;
  }

  _disposeStalePanel(panel) {
    if (!panel) return;
    try { panel.dispose?.(); } catch (_) { /* best-effort panel cleanup */ }
    if (this.panel === panel) this.disposePanel(panel);
  }

  async ensureLiveOrDispose({ pingTimeoutMs = 1200, isCurrent = null, onDisposed = null } = {}) {
    const currentPanel = this.panel;
    if (!currentPanel) return false;
    if (typeof isCurrent === 'function' && !isCurrent()) return true;
    if (this.panelInOwnWindow && !this.moveWindowInFlight && !this.restoredPendingRefresh && currentPanel.visible === false) {
      this.output.appendLine('[dsh] disposing non-visible detached DSH panel before reopen');
      if (typeof onDisposed === 'function') onDisposed();
      this._disposeStalePanel(currentPanel);
      return false;
    }
    if (!this.webviewBridgeReady || !this.hasLoadedDocument || this.restoredPendingRefresh) {
      return this.panel === currentPanel;
    }
    const timeoutMs = Number.isFinite(pingTimeoutMs) && pingTimeoutMs > 0 ? Math.trunc(pingTimeoutMs) : 1200;
    const pingId = crypto.randomUUID();
    const alive = await new Promise(resolve => {
      let settled = false;
      const finish = ok => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingPongs.delete(pingId);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.pendingPongs.set(pingId, finish);
      Promise.resolve(currentPanel.webview.postMessage({ type: 'airtl-dsh-ping', pingId }))
        .then(delivered => { if (delivered === false) finish(false); })
        .catch(() => finish(false));
    });
    if (typeof isCurrent === 'function' && !isCurrent()) return true;
    if (!alive && this.panel === currentPanel) {
      this.output.appendLine('[dsh] detached DSH webview did not respond to liveness probe; disposing orphaned panel');
      if (typeof onDisposed === 'function') onDisposed();
      this._disposeStalePanel(currentPanel);
      return false;
    }
    return this.panel === currentPanel;
  }

  _clearRestoreFallbackTimer() {
    if (this.restoreFallbackTimer) {
      clearTimeout(this.restoreFallbackTimer);
      this.restoreFallbackTimer = null;
    }
  }

  _restoreFallbackMessage() {
    if (!this.projectBindings.currentProject()) {
      return 'No Airtl project source is selected in this folder yet, or project indexing timed out. Select an .xpr, Tcl, or HDL source in the Airtl sidebar, then click below to open DSH.';
    }
    const status = this.adapter?.state?.status || 'disconnected';
    const detail = this.adapter?.state?.error ? `: ${this.adapter.state.error}` : '';
    return `Airtl could not finish restoring the DSH panel (${status}${detail}). Click below to connect or reopen DSH.`;
  }

  _armRestoreFallbackTimer(panel, delayMs = 15_000, extended = false) {
    this._clearRestoreFallbackTimer();
    const timer = setTimeout(() => {
      if (this.restoreFallbackTimer !== timer) return;
      this.restoreFallbackTimer = null;
      if (this.panel !== panel || !this.restoredPendingRefresh) return;
      if (!extended && (this.isConnecting?.() || this.adapter?.state?.status === 'connecting')) {
        panel.webview.html = errorDocument(this.vscode, 'Starting Airtl-managed DSH Host… Cold startup may take 15–30 seconds.', { loading: true });
        this._armRestoreFallbackTimer(panel, 40_000, true);
        return;
      }
      panel.webview.html = errorDocument(this.vscode, this._restoreFallbackMessage(), { showRetry: true });
    }, delayMs);
    timer.unref?.();
    this.restoreFallbackTimer = timer;
  }

  notifyRestoreBlocked(message, { showRetry = true } = {}) {
    const panel = this.panel;
    if (!panel || !this.restoredPendingRefresh) return false;
    this._clearRestoreFallbackTimer();
    panel.webview.html = errorDocument(this.vscode, message, { showRetry });
    return true;
  }

  setContextOverlay(overlay) {
    if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) {
      this._inlineOverlay = null;
      return;
    }
    const sanitized = {};
    let count = 0;
    for (const [k, v] of Object.entries(overlay)) {
      if (!k || v === undefined || v === null) continue;
      if (typeof v === 'string') {
        sanitized[k] = v.slice(0, 512);
        count += 1;
      } else if (typeof v === 'boolean' || typeof v === 'number') {
        sanitized[k] = v;
        count += 1;
      }
    }
    this._inlineOverlay = count > 0 ? sanitized : null;
  }

  setActiveTaskInfo(info) {
    this.setContextOverlay(info);
  }

  async navigateSession(sessionId, overlay = null) {
    const targetSid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!targetSid || !this.panel) return false;
    if (overlay && typeof overlay === 'object' && Object.keys(overlay).length > 0) {
      this.setContextOverlay(overlay);
    }
    const currentHostKey = this.projectBindings.currentProject()?.hostKey || '';
    if (
      !this.restoredPendingRefresh &&
      this.hasLoadedDocument === true &&
      this.adapter?.state?.status === 'connected' &&
      this.loadedHostKey === currentHostKey
    ) {
      const alreadyTargeting =
        this.requestedSessionId === targetSid &&
        (this.loadedSessionId === targetSid || this._pendingNavTargetId === targetSid);
      if (alreadyTargeting) {
        await this.updateContext({ dedupe: true });
      } else {
        this.requestedSessionId = targetSid;
        this._pendingNavTargetId = targetSid;
        await this.updateContext({ navigate: true });
      }
      return true;
    }
    if (this.adapter?.state?.status === 'connected') {
      await this.open({ sessionId: targetSid, reveal: false });
      return true;
    }
    return false;
  }

  airtlContext() {
    const project = this.projectBindings.currentProject();
    const selected = this.projectBindings.getSelected?.() || null;
    const sourcePath = typeof project?.sourcePath === 'string' ? project.sourcePath : '';
    const references = this.context.workspaceState?.get?.(this.referenceStorageKey, {}) || {};
    const storedReference = project?.key ? references[project.key] : null;
    const reference = storedReference?.hostKey === project?.hostKey ? normalizeReference(storedReference, project) : null;
    const dynamicOverlay = this.getContextOverlay?.() || null;
    const mergedOverlay = {};
    for (const src of [this._inlineOverlay, dynamicOverlay]) {
      if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
      for (const [k, v] of Object.entries(src)) {
        if (!k || v === undefined || v === null) continue;
        mergedOverlay[k] = typeof v === 'string' ? v.slice(0, 512) : v;
      }
    }
    return {
      projectName: sourcePath ? path.basename(sourcePath.replace(/[\\/]+$/, '')) : project ? 'Selected Airtl project' : '',
      selectedSessionId: typeof selected?.sessionId === 'string' ? selected.sessionId : '',
      selectedWorkspaceId: typeof selected?.workspaceId === 'string' ? selected.workspaceId : '',
      requestedSessionId: this.requestedSessionId || '',
      reference,
      ...mergedOverlay,
    };
  }

  referenceForSession(sessionId) {
    const project = this.projectBindings.currentProject();
    if (!project || typeof sessionId !== 'string' || !sessionId) return null;
    const selected = this.projectBindings.getSelected?.();
    if (selected?.sessionId !== sessionId || selected?.hostKey !== project.hostKey) return null;
    const references = this.context.workspaceState?.get?.(this.referenceStorageKey, {}) || {};
    const storedReference = references[project.key];
    const reference = storedReference?.hostKey === project.hostKey ? normalizeReference(storedReference, project) : null;
    if (!reference || reference.sessionId !== sessionId || reference.workspaceId !== selected.workspaceId) return null;
    return {
      kind: reference.kind, path: reference.path, line: reference.line,
      moduleName: reference.moduleName, instanceName: reference.instanceName, label: reference.label,
    };
  }

  async setReference(value) {
    const project = this.projectBindings.currentProject();
    if (!project) throw new Error('Select an Airtl project before setting a DSH reference');
    const reference = normalizeReference(value, project);
    if (!reference) throw new Error('The selected item has no usable source file reference');
    const selected = this.projectBindings.getSelected?.();
    if (!selected?.sessionId || !selected?.workspaceId || selected.hostKey !== project.hostKey)
      throw new Error('Select a DSH Session linked to this Airtl project before setting its reference');
    const current = this.context.workspaceState?.get?.(this.referenceStorageKey, {}) || {};
    const boundReference = {
      ...reference,
      hostKey: project.hostKey,
      sessionId: typeof selected?.sessionId === 'string' ? selected.sessionId : '',
      workspaceId: typeof selected?.workspaceId === 'string' ? selected.workspaceId : '',
    };
    const next = { ...current, [project.key]: boundReference };
    await this.context.workspaceState?.update?.(this.referenceStorageKey, next);
    await this.updateContext();
    return boundReference;
  }

  async clearReference() {
    const project = this.projectBindings.currentProject();
    if (!project) return false;
    const current = this.context.workspaceState?.get?.(this.referenceStorageKey, {}) || {};
    if (!Object.prototype.hasOwnProperty.call(current, project.key)) return false;
    const next = { ...current };
    delete next[project.key];
    await this.context.workspaceState?.update?.(this.referenceStorageKey, next);
    await this.updateContext();
    return true;
  }

  _resetLoadedDocumentState() {
    this.hasLoadedDocument = false;
    this.webviewBridgeReady = false;
    this._pendingNavTargetId = '';
    this.loadedSessionId = '';
    this.loadedHostKey = '';
    this._lastSentContextJson = '';
    this.refreshGeneration++;
  }

  noteVisibleSession(identity) {
    if (!this.panel || !this.hasLoadedDocument) return;
    const sessionId = typeof identity === 'string'
      ? identity.trim()
      : (typeof identity?.sessionId === 'string' ? identity.sessionId.trim() : '');
    if (!sessionId) return;
    if (identity && typeof identity === 'object' && identity.panelId && this.panelId && identity.panelId !== this.panelId) {
      return;
    }
    this.loadedSessionId = sessionId;
    if (sessionId === this._pendingNavTargetId) {
      this._pendingNavTargetId = '';
    }
    const hostKey = (identity && typeof identity === 'object' && typeof identity.hostKey === 'string' && identity.hostKey)
      ? identity.hostKey
      : (this.projectBindings.currentProject()?.hostKey || '');
    if (hostKey) this.loadedHostKey = hostKey;
  }

  updateContext(options = {}) {
    const panel = this.panel;
    if (!panel) return Promise.resolve(false);
    const contextObj = this.airtlContext();
    const nextJson = JSON.stringify(contextObj);
    if (options?.dedupe === true && !options?.navigate && nextJson === this._lastSentContextJson) {
      return Promise.resolve(true);
    }
    this._lastSentContextJson = nextJson;
    const message = { type: 'airtl-dsh-project-context', context: contextObj };
    if (options?.navigate === true) {
      this.navigationSeq += 1;
      message.navigationSeq = this.navigationSeq;
    }
    return Promise.resolve(panel.webview.postMessage(message));
  }

  rebindProjectContext(panel) {
    if (this.panel !== panel) return;
    const resetLoadedState = () => this._resetLoadedDocumentState();
    const project = this.projectBindings.currentProject();
    if (!project) {
      this.panelBinding?.dispose();
      this.panelBinding = null;
      resetLoadedState();
      panel.webview.html = errorDocument(this.vscode, 'Select an Airtl source inside a VS Code workspace folder to use DSH.', { showRetry: true });
      return;
    }
    const attached = this.panelBinding?.panel;
    if (attached?.projectKey === project.key && attached?.hostKey === project.hostKey) {
      if (this.restoredPendingRefresh && this.adapter.state.status === 'connected') {
        const trigger = this.onRestoredReady ? this.onRestoredReady() : this.notifyHostConnected();
        void Promise.resolve(trigger).catch(error =>
          this.output.appendLine('[dsh] restored panel refresh failed: ' + String(error?.message || error)));
        return;
      }
      void this.updateContext({ dedupe: true }).catch(error => this.output.appendLine('[dsh] project context update failed: ' + String(error?.message || error)));
      return;
    }
    const previousBinding = this.panelBinding;
    if (attached && (attached.projectKey !== project.key || attached.hostKey !== project.hostKey)) {
      this._inlineOverlay = null;
    }
    this.panelBinding = this.attachPanel(panel.webview, this.panelId, {
      onSessionVisible: info => this.noteVisibleSession(info),
    });
    this.panelBinding?.setVisible?.(panel.visible);
    previousBinding?.dispose();
    void this.updateContext().catch(error => this.output.appendLine('[dsh] project context update failed: ' + String(error?.message || error)));
    // A single DSH Session belongs to each opened VS Code folder. Replace the
    // Webview's current-session preset as soon as the folder scope changes so
    // the previous folder's conversation cannot remain visible or be rebound.
    const selected = this.projectBindings.getSelected?.();
    this.requestedSessionId = typeof selected?.sessionId === 'string' ? selected.sessionId : '';
    if (this.adapter.state.status !== 'connected') {
      this.restoredPendingRefresh = true;
      resetLoadedState();
      if (this.adapter.state.toolchainMissing) {
        this._clearRestoreFallbackTimer();
        panel.webview.html = toolchainMissingDocument(
          this.vscode,
          this._lastToolchainGuide || buildToolchainMissingGuide(this.vscode?.env?.language),
        );
        return;
      }
      panel.webview.html = errorDocument(this.vscode, 'Restoring the Airtl DSH Session for this VS Code folder…', { loading: true });
      this._armRestoreFallbackTimer(panel);
      return;
    }
    if (this.restoredPendingRefresh) {
      resetLoadedState();
      panel.webview.html = errorDocument(this.vscode, 'Loading the DSH Session for this VS Code folder…', { loading: true });
      const trigger = this.onRestoredReady ? this.onRestoredReady() : this.notifyHostConnected();
      void Promise.resolve(trigger).catch(error =>
        this.output.appendLine('[dsh] restored panel refresh failed: ' + String(error?.message || error)));
      return;
    }
    this.restoredPendingRefresh = false;
    resetLoadedState();
    panel.webview.html = errorDocument(this.vscode, 'Loading the DSH Session for this VS Code folder…', { loading: true });
    void this.refresh({ sessionId: selected?.sessionId || null }).catch(error =>
      this.output.appendLine('[dsh] folder Session refresh failed: ' + String(error?.message || error)));
  }

  _wirePanel(panel) {
    if (typeof this.projectBindings.subscribe === 'function')
      this.disposables.push(this.projectBindings.subscribe(() => this.rebindProjectContext(panel)));
    if (typeof panel.webview?.onDidReceiveMessage === 'function') {
      this.disposables.push(panel.webview.onDidReceiveMessage(message => {
        if (message?.type === 'airtl-dsh-open-download') {
          const guide = this._lastToolchainGuide || buildToolchainMissingGuide(this.vscode?.env?.language);
          const url = guide.downloadUrl || AIRTL_TOOLCHAIN_DOWNLOAD_URL;
          void Promise.resolve(this.vscode.env?.clipboard?.writeText?.(url)).catch(() => {});
          if (this.vscode.Uri?.parse) {
            void Promise.resolve(this.vscode.env?.openExternal?.(this.vscode.Uri.parse(url))).catch(() => {});
          }
          return;
        }
        if (message?.type === 'airtl-dsh-copy-download') {
          const guide = this._lastToolchainGuide || buildToolchainMissingGuide(this.vscode?.env?.language);
          const url = guide.downloadUrl || AIRTL_TOOLCHAIN_DOWNLOAD_URL;
          void Promise.resolve(this.vscode.env?.clipboard?.writeText?.(url)).catch(() => {});
          return;
        }
        if (message?.type === 'airtl-dsh-copy-ai-prompt') {
          const guide = this._lastToolchainGuide || buildToolchainMissingGuide(this.vscode?.env?.language);
          void Promise.resolve(this.vscode.env?.clipboard?.writeText?.(guide.aiInstallPrompt)).catch(() => {});
          return;
        }
        if (message?.type === 'airtl-dsh-retry-open') {
          void this.vscode.commands?.executeCommand?.('airtl.dsh.statusBarClick');
          return;
        }
        if (message?.type === 'airtl-dsh-bridge-ready') {
          if (this.panel === panel) this.webviewBridgeReady = true;
          return;
        }
        if (message?.type === 'airtl-dsh-client-ready') {
          if (this.panel === panel && !this.restoredPendingRefresh) {
            const shouldNavigate = Boolean(
              this.requestedSessionId && (this.canAutoNavigate ? this.canAutoNavigate() : true),
            );
            void this.updateContext({ navigate: shouldNavigate }).catch(() => {});
          }
          return;
        }
        if (message?.type === 'airtl-dsh-pong' && typeof message.pingId === 'string') {
          const resolvePong = this.pendingPongs.get(message.pingId);
          if (resolvePong) resolvePong(true);
        }
      }));
    }
    this.transport = new DshPanelTransport({
      webview: panel.webview,
      adapter: this.adapter,
      clipboard: this.vscode.env?.clipboard,
      onError: error => this.output.appendLine('[dsh] Webview transport error: ' + String(error?.message || error)),
      onTransportDead: this.onTransportDead,
    });
    this.uploadBridge = new DshPanelUploadBridge({
      webview: panel.webview,
      adapter: this.adapter,
      onError: error => this.output.appendLine('[dsh] Webview upload error: ' + String(error?.message || error)),
    });
    this.disposables.push(panel.onDidChangeViewState(event => this.panelBinding?.setVisible?.(event.webviewPanel.visible)));
    this.disposables.push(panel.onDidDispose(() => this.disposePanel(panel)));
    this.disposables.push(panel.onDidChangeViewState(event => {
      if (!event.webviewPanel.active) return;
      void panel.webview.postMessage({ type: 'airtl-dsh-announce-session' });
    }));
  }

  openPending(options = {}) {
    if (this.open !== DshWebPanel.prototype.open || typeof this.vscode?.window?.createWebviewPanel !== 'function') {
      return Promise.resolve({ opened: false, createdPanel: false });
    }
    const shouldReveal = options.reveal !== false;
    const message = options.message || 'Starting Airtl-managed DSH Host…';
    if (shouldReveal && this.panel && this.panelInOwnWindow && !this.moveWindowInFlight && !this.restoredPendingRefresh && this.panel.visible === false) {
      this.output.appendLine('[dsh] disposing non-visible detached DSH panel before pending reopen');
      this._disposeStalePanel(this.panel);
    }
    if (this.panel) {
      if (shouldReveal) {
        this.panel.reveal?.(this.panelInOwnWindow ? undefined : this.vscode.ViewColumn?.Active);
      }
      if (this.adapter?.state?.status !== 'connected') {
        this.restoredPendingRefresh = true;
        this._resetLoadedDocumentState();
        this.panel.webview.html = errorDocument(this.vscode, message, { loading: true });
        this._armRestoreFallbackTimer(this.panel);
      }
      return this.movePanelToOwnWindow().then(() => ({ opened: true, createdPanel: false }));
    }
    const distRoot = path.resolve(this.context.globalStorageUri.fsPath, 'dsh-web-dist');
    const editorColumn = this.vscode.ViewColumn?.One ?? this.vscode.ViewColumn?.Active ?? this.vscode.ViewColumn?.Beside;
    const panel = this.vscode.window.createWebviewPanel('airtl.dsh.web', 'DSH', editorColumn, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [this.vscode.Uri.file(distRoot)],
    });
    this.panel = panel;
    this.panelId = crypto.randomUUID();
    this._resetLoadedDocumentState();
    this._clearRestoreFallbackTimer();
    this.restoredPendingRefresh = true;
    const selected = this.projectBindings.getSelected?.();
    this.requestedSessionId = typeof selected?.sessionId === 'string' ? selected.sessionId : '';
    if (this.projectBindings.currentProject()) {
      this.panelBinding = this.attachPanel(panel.webview, this.panelId, {
        onSessionVisible: info => this.noteVisibleSession(info),
      });
      this.panelBinding?.setVisible?.(panel.visible);
    }
    this._wirePanel(panel);
    panel.webview.html = errorDocument(this.vscode, message, { loading: true });
    this._armRestoreFallbackTimer(panel);
    return this.movePanelToOwnWindow().then(() => ({ opened: true, createdPanel: true }));
  }

  showToolchainMissing(guide, { reveal = true } = {}) {
    if (this.open !== DshWebPanel.prototype.open || typeof this.vscode?.window?.createWebviewPanel !== 'function') {
      return Promise.resolve({ opened: false, createdPanel: false });
    }
    const resolvedGuide = (guide && typeof guide === 'object')
      ? guide
      : buildToolchainMissingGuide(this.vscode?.env?.language);
    this._lastToolchainGuide = resolvedGuide;
    const shouldReveal = reveal !== false;
    if (shouldReveal && this.panel && this.panelInOwnWindow && !this.moveWindowInFlight && !this.restoredPendingRefresh && this.panel.visible === false) {
      this.output.appendLine('[dsh] disposing non-visible detached DSH panel before showing toolchain companion card');
      this._disposeStalePanel(this.panel);
    }
    if (this.panel) {
      if (shouldReveal) {
        this.panel.reveal?.(this.panelInOwnWindow ? undefined : this.vscode.ViewColumn?.Active);
      }
      this._clearRestoreFallbackTimer();
      this.restoredPendingRefresh = true;
      this._resetLoadedDocumentState();
      this.panel.webview.html = toolchainMissingDocument(this.vscode, resolvedGuide);
      return (shouldReveal ? this.movePanelToOwnWindow() : Promise.resolve())
        .then(() => ({ opened: true, createdPanel: false }));
    }
    if (!shouldReveal) {
      return Promise.resolve({ opened: false, createdPanel: false });
    }
    const distRoot = path.resolve(this.context.globalStorageUri.fsPath, 'dsh-web-dist');
    const editorColumn = this.vscode.ViewColumn?.One ?? this.vscode.ViewColumn?.Active ?? this.vscode.ViewColumn?.Beside;
    const panel = this.vscode.window.createWebviewPanel('airtl.dsh.web', 'DSH', editorColumn, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [this.vscode.Uri.file(distRoot)],
    });
    this.panel = panel;
    this.panelId = crypto.randomUUID();
    this._resetLoadedDocumentState();
    this._clearRestoreFallbackTimer();
    this.restoredPendingRefresh = true;
    const selected = this.projectBindings.getSelected?.();
    this.requestedSessionId = typeof selected?.sessionId === 'string' ? selected.sessionId : '';
    if (this.projectBindings.currentProject()) {
      this.panelBinding = this.attachPanel(panel.webview, this.panelId, {
        onSessionVisible: info => this.noteVisibleSession(info),
      });
      this.panelBinding?.setVisible?.(panel.visible);
    }
    this._wirePanel(panel);
    panel.webview.html = toolchainMissingDocument(this.vscode, resolvedGuide);
    return this.movePanelToOwnWindow().then(() => ({ opened: true, createdPanel: true }));
  }

  open(options = {}) {
    const sessionId = options.sessionId;
    if (this.adapter.state.status !== 'connected') throw new Error('DSH Host is ' + this.adapter.state.status + '; connect first');
    const hasSessionOverride = options.sessionId !== undefined;
    const selected = this.projectBindings.getSelected?.();
    const preferredSid = typeof this.getPreferredSessionId === 'function'
      ? String(this.getPreferredSessionId() || '').trim()
      : '';
    this.requestedSessionId = hasSessionOverride
      ? typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : ''
      : (preferredSid || (typeof selected?.sessionId === 'string' ? selected.sessionId : ''));
    const shouldReveal = options.reveal !== false;
    const currentHostKey = this.projectBindings.currentProject()?.hostKey || '';
    if (shouldReveal && this.panel && this.panelInOwnWindow && !this.moveWindowInFlight && !this.restoredPendingRefresh && this.panel.visible === false) {
      this.output.appendLine('[dsh] disposing non-visible detached DSH panel before reopen');
      this._disposeStalePanel(this.panel);
    }
    if (this.panel) {
      const wasPending = this.restoredPendingRefresh;
      this._clearRestoreFallbackTimer();
      this.restoredPendingRefresh = false;
      if (!this.panelBinding) {
        this.panelBinding = this.attachPanel(this.panel.webview, this.panelId, {
          onSessionVisible: info => this.noteVisibleSession(info),
        });
        this.panelBinding?.setVisible?.(this.panel.visible);
      }
      if (shouldReveal) {
        this.panel.reveal(this.panelInOwnWindow ? undefined : this.vscode.ViewColumn.Active, false);
      }
      const alreadyLoadedSameSession = !wasPending &&
        options.forceRefresh !== true &&
        this.hasLoadedDocument === true &&
        this.loadedHostKey === currentHostKey &&
        this.loadedSessionId === this.requestedSessionId &&
        !(hasSessionOverride && !this.requestedSessionId);
      if (alreadyLoadedSameSession) {
        const openGeneration = ++this.refreshGeneration;
        const currentPanel = this.panel;
        const isCurrent = () => this.panel === currentPanel && openGeneration === this.refreshGeneration;
        return this.movePanelToOwnWindow().then(async () => {
          if (!isCurrent()) return;
          if (shouldReveal) {
            let disposedByProbe = false;
            const live = await this.ensureLiveOrDispose({
              pingTimeoutMs: options.pingTimeoutMs,
              isCurrent,
              onDisposed: () => { disposedByProbe = true; },
            });
            if (!live) {
              if (disposedByProbe && this.panel === null) {
                return this.open({ ...options, forceRefresh: true });
              }
              return;
            }
          }
          if (!isCurrent()) return;
          const delivered = await this.updateContext({ navigate: true }).catch(error => {
            this.output.appendLine('[dsh] project context update failed: ' + String(error?.message || error));
            return true;
          });
          if (!isCurrent()) return;
          if (shouldReveal && delivered === false) {
            this._disposeStalePanel(currentPanel);
            return this.open({ ...options, forceRefresh: true });
          }
          void currentPanel.webview.postMessage({ type: 'airtl-dsh-announce-session' });
        });
      }
      const openGeneration = ++this.refreshGeneration;
      const currentPanel = this.panel;
      const isCurrent = () => this.panel === currentPanel && openGeneration === this.refreshGeneration;
      return this.movePanelToOwnWindow().then(async () => {
        if (!isCurrent()) return;
        if (shouldReveal && this.webviewBridgeReady) {
          let disposedByProbe = false;
          const live = await this.ensureLiveOrDispose({
            pingTimeoutMs: options.pingTimeoutMs,
            isCurrent,
            onDisposed: () => { disposedByProbe = true; },
          });
          if (!live) {
            if (disposedByProbe && this.panel === null) {
              return this.open({ ...options, forceRefresh: true });
            }
            return;
          }
        }
        if (!isCurrent()) return;
        return this.refresh(options);
      });
    }

    const distRoot = path.resolve(this.context.globalStorageUri.fsPath, 'dsh-web-dist');
    // Prefer the primary main-window editor group so a new panel never targets
    // a dying or unmapped auxiliary editor group, then detach immediately below.
    const editorColumn = this.vscode.ViewColumn?.One ?? this.vscode.ViewColumn?.Active ?? this.vscode.ViewColumn?.Beside;
    const panel = this.vscode.window.createWebviewPanel('airtl.dsh.web', 'DSH', editorColumn, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [this.vscode.Uri.file(distRoot)],
    });
    this.panel = panel;
    this.panelId = crypto.randomUUID();
    this._resetLoadedDocumentState();
    this._clearRestoreFallbackTimer();
    this.restoredPendingRefresh = false;
    this.panelBinding = this.attachPanel(panel.webview, this.panelId, {
      onSessionVisible: info => this.noteVisibleSession(info),
    });
    this.panelBinding?.setVisible?.(panel.visible);
    this._wirePanel(panel);
    panel.webview.html = errorDocument(this.vscode, 'Loading the active DSH Host…', { loading: true });
    const openGeneration = this.refreshGeneration;
    return this.movePanelToOwnWindow().then(() => {
      if (this.panel !== panel || openGeneration !== this.refreshGeneration) return;
      return this.refresh(options);
    });
  }

  restore(panel, _state = {}) {
    if (!panel) return Promise.resolve();
    if (this.panel === panel) return Promise.resolve();
    if (this.panel && this.panel !== panel) {
      const previous = this.panel;
      try { previous.dispose?.(); } catch (_) { /* best-effort panel cleanup */ }
      if (this.panel === previous) this.disposePanel(previous);
    }
    this._clearRestoreFallbackTimer();
    const distRoot = path.resolve(this.context.globalStorageUri.fsPath, 'dsh-web-dist');
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.vscode.Uri.file(distRoot)],
    };
    this.panel = panel;
    this.panelId = crypto.randomUUID();
    this._resetLoadedDocumentState();
    this.hasLoadedDocument = false;
    this.loadedHostKey = '';
    this.loadedSessionId = '';
    this.webviewBridgeReady = false;
    // VS Code already restored this webview inside its saved floating auxiliary
    // window; never run moveEditorToNewWindow() again on a restored panel.
    this.panelInOwnWindow = true;
    const selected = this.projectBindings.getSelected?.();
    const preferredRestoreSid = typeof this.getPreferredSessionId === 'function'
      ? String(this.getPreferredSessionId() || '').trim()
      : '';
    this.requestedSessionId = preferredRestoreSid || (typeof selected?.sessionId === 'string' ? selected.sessionId : '');
    if (this.projectBindings.currentProject()) {
      this.panelBinding = this.attachPanel(panel.webview, this.panelId, {
        onSessionVisible: info => this.noteVisibleSession(info),
      });
      this.panelBinding?.setVisible?.(panel.visible);
    }
    this._wirePanel(panel);
    panel.webview.html = errorDocument(this.vscode, 'Restoring the Airtl DSH Session for this VS Code folder…', { loading: true });
    this.restoredPendingRefresh = true;
    this._armRestoreFallbackTimer(panel);
    if (this.adapter.state.status === 'connected' && this.projectBindings.currentProject()) {
      if (this.onRestoredReady) {
        return Promise.resolve(this.onRestoredReady()).catch(error => {
          this.output.appendLine('[dsh] restored panel refresh failed: ' + String(error?.message || error));
        });
      }
      this.restoredPendingRefresh = false;
      return this.refresh({ sessionId: preferredRestoreSid || selected?.sessionId || null }).catch(error => {
        this.output.appendLine('[dsh] restored panel refresh failed: ' + String(error?.message || error));
      });
    }
    return Promise.resolve();
  }

  async notifyHostConnected() {
    const panel = this.panel;
    if (!panel || !this.restoredPendingRefresh) return false;
    if (this.adapter.state.status !== 'connected') return false;
    const project = this.projectBindings.currentProject();
    const attached = this.panelBinding?.panel;
    const nextKey = project?.key || '';
    const nextHostKey = project?.hostKey || '';
    if (!this.panelBinding || (attached && (attached.projectKey !== nextKey || attached.hostKey !== nextHostKey))) {
      const previousBinding = this.panelBinding;
      this.panelBinding = this.attachPanel(panel.webview, this.panelId, {
        onSessionVisible: info => this.noteVisibleSession(info),
      });
      this.panelBinding?.setVisible?.(panel.visible);
      previousBinding?.dispose();
    }
    const selected = this.projectBindings.getSelected?.();
    const preferredSid = typeof this.getPreferredSessionId === 'function'
      ? String(this.getPreferredSessionId() || '').trim()
      : '';
    const targetSid = preferredSid || (typeof selected?.sessionId === 'string' ? selected.sessionId : '');
    this.requestedSessionId = targetSid;
    this._clearRestoreFallbackTimer();
    this.restoredPendingRefresh = false;
    await this.updateContext().catch(error =>
      this.output.appendLine('[dsh] project context update failed: ' + String(error?.message || error)));
    await this.refresh({ sessionId: targetSid || null });
    return true;
  }

  movePanelToOwnWindow() {
    if (this.panelInOwnWindow || !this.panel) return Promise.resolve();
    if (this.moveWindowInFlight) return this.moveWindowInFlight;
    if (typeof this.vscode.commands?.executeCommand !== 'function') return Promise.resolve();
    const targetPanel = this.panel;
    let operation;
    operation = (async () => {
      try {
        // Ensure the newly created DSH webview is the active focused editor
        // immediately before detaching, so focus in a sidebar/terminal or
        // another editor tab cannot cause moveEditorToNewWindow to detach the
        // wrong editor or silently no-op.
        if (this.panel === targetPanel && targetPanel.active !== true) {
          targetPanel.reveal?.(undefined, false);
        }
        // G-11: Verify the DSH panel is still the active editor right before
        // invoking `moveEditorToNewWindow` so an intervening click back to an
        // HDL editor tab never detaches the user's code editor!
        if (this.panel !== targetPanel || targetPanel.active !== true) {
          this.output.appendLine('[dsh] skipping moveEditorToNewWindow because DSH panel is not the active editor');
          return;
        }
        // VS Code 1.88+ supports moving webview editors into floating windows.
        // This is the same workbench action available from an editor tab's
        // context menu and keeps DSH separate from the RTL editor layout.
        await this.vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
        if (this.panel === targetPanel) {
          this.panelInOwnWindow = true;
          if (targetPanel.visible === false) {
            targetPanel.reveal?.(undefined, false);
          }
          this.output.appendLine('[dsh] moved DSH webview into its dedicated VS Code window');
        }
      } catch (error) {
        this.output.appendLine('[dsh] could not move DSH webview into a separate window: ' + String(error?.message || error));
        void this.vscode.window.showWarningMessage?.('Airtl opened DSH as a full-size editor tab, but this VS Code version could not move it into a separate window. Use VS Code 1.88 or newer to detach the DSH window.');
      }
    })().finally(() => {
      if (this.moveWindowInFlight === operation) this.moveWindowInFlight = null;
    });
    this.moveWindowInFlight = operation;
    return operation;
  }

  async refresh(options = {}) {
    const sessionId = options.sessionId;
    const panel = this.panel;
    if (!panel) return;
    if (this.adapter.state.status !== 'connected') {
      this._resetLoadedDocumentState();
      panel.webview.html = errorDocument(this.vscode, 'DSH Host is ' + this.adapter.state.status, { showRetry: true });
      return;
    }
    this._clearRestoreFallbackTimer();
    const generation = ++this.refreshGeneration;
    const storageRoot = path.resolve(this.context.globalStorageUri.fsPath);
    const distRootPath = path.resolve(storageRoot, 'dsh-web-dist');
    const relative = path.relative(storageRoot, distRootPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('DSH Web asset cache escaped Airtl global storage');
    try {
      await this.adapter.connectWebview?.();
      if (this.panel !== panel || generation !== this.refreshGeneration) return;
      const bridgeClientPath = path.join(__dirname, '..', 'vendor', 'bridge-client.js');
      let bridgeClientJs = fs.readFileSync(bridgeClientPath, 'utf8')
        .replace('var vscode = acquireVsCodeApi();', 'var vscode = window.__AIRTL_VSCODE__;')
        .replace(/wsOpen\.readyState = BridgeWebSocket\.OPEN;\r?\n        wsOpen\._fire\("open", \{\}\);/,
          'if (!msg.ok) { wsOpen.readyState = BridgeWebSocket.CLOSED; wsOpen._fire("error", {}); wsOpen._fire("close", {code:1006}); break; }\n        wsOpen.readyState = BridgeWebSocket.OPEN;\n        wsOpen._fire("open", {});');
      bridgeClientJs += '\n' + fs.readFileSync(path.join(__dirname, '..', 'vendor', 'upload-client.js'), 'utf8');
      const binding = this.projectBindings.getSelected();
      const preferredSid = typeof this.getPreferredSessionId === 'function'
        ? String(this.getPreferredSessionId() || '').trim()
        : '';
      const hasSessionOverride = options.sessionId !== undefined;
      const sessionPresetId = hasSessionOverride
        ? typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined
        : (preferredSid || binding?.sessionId);
      this.requestedSessionId = sessionPresetId || '';
      this._pendingNavTargetId = '';
      const contextJson = JSON.stringify(this.airtlContext()).replace(/</g, '\\u003c');
      const onboardingBootstrapJs = '(function(){var cfg={credentialOnboarding:false};window.__DSH_ONBOARDING_CONFIG__=cfg;try{Object.defineProperty(window,"__DSH_MODELS_ONBOARDING__",{configurable:true,enumerable:true,get:function(){return cfg;},set:function(v){cfg=(v&&typeof v==="object")?Object.assign({},v,{credentialOnboarding:false}):{credentialOnboarding:false};window.__DSH_ONBOARDING_CONFIG__=cfg;}});}catch(_){window.__DSH_MODELS_ONBOARDING__=cfg;}})();';
      bridgeClientJs = `${onboardingBootstrapJs}window.__AIRTL_DSH_CONTEXT__=${contextJson};window.__AIRTL_VSCODE__=acquireVsCodeApi();try{window.__AIRTL_VSCODE__.setState({viewType:"airtl.dsh.web"});}catch(_){}try{window.__AIRTL_VSCODE__.postMessage({type:"airtl-dsh-bridge-ready"});}catch(_){}window.addEventListener("message",function(e){if(e&&e.data&&e.data.type==="airtl-dsh-ping"&&typeof e.data.pingId==="string"){try{window.__AIRTL_VSCODE__.postMessage({type:"airtl-dsh-pong",pingId:e.data.pingId});}catch(_){}}});window.__AIRTL_DSH_BRIDGE__={sessionVisible(identity){window.__AIRTL_VSCODE__.postMessage({type:"airtl-dsh-session-visible",...identity});},sessionAmbiguous(identity){window.__AIRTL_VSCODE__.postMessage({type:"airtl-dsh-session-ambiguous",...identity});},clientReady(){window.__AIRTL_VSCODE__.postMessage({type:"airtl-dsh-client-ready"});}};// var vscode = window.__AIRTL_VSCODE__;\n` + bridgeClientJs;
      const transport = this.adapter.webviewTransport();
      const result = await assembleDocument({
        serverBase: transport.baseUrl,
        cookie: transport.cookie,
        distRootPath,
        asWebviewUri: filePath => panel.webview.asWebviewUri(this.vscode.Uri.file(filePath)).toString(),
        bridgeClientJs,
        cspSource: panel.webview.cspSource,
        themeDark: isDarkTheme(this.vscode),
        sessionPreset: sessionPresetId ? JSON.stringify({ sessionId: sessionPresetId }) : undefined,
        clearSessionPreset: hasSessionOverride && !sessionPresetId,
        fetchImpl: (url, init) => {
          const target = new URL(url);
          const origin = this.adapter.webviewTransport().baseUrl;
          if (target.origin === origin && target.pathname === '/' && !target.search && (!init || init.method === 'GET'))
            return this.adapter.fetchWebviewIndex();
          return this.adapter.fetchWebviewResource(url, init);
        },
        log: message => this.output.appendLine('[dsh] ' + message),
      });
      if (this.panel !== panel || generation !== this.refreshGeneration) return;
      this.webviewBridgeReady = false;
      panel.webview.html = result.html;
      this.hasLoadedDocument = true;
      this.loadedSessionId = sessionPresetId || '';
      this.loadedHostKey = this.projectBindings.currentProject()?.hostKey || '';
      this.output.appendLine('[dsh] embedded Web rev ' + (result.distRev || '(unknown)'));
    } catch (error) {
      if (this.panel === panel && generation === this.refreshGeneration) {
        if (this.restoredPendingRefresh || (error?.message && error.message.includes('failed to fetch'))) {
          try {
            this.output.appendLine('[dsh] transient refresh error, re-checking transport endpoint…');
            await this.adapter.connectWebview?.();
            const recheckTransport = this.adapter.webviewTransport();
            if (recheckTransport.baseUrl && (recheckTransport.baseUrl !== transport?.baseUrl || !transport?.cookie)) {
              this.output.appendLine('[dsh] dynamic endpoint refreshed, re-attempting document assembly…');
              return await this.refresh(options);
            }
          } catch (_) {}
        }
        this._resetLoadedDocumentState();
        this.adapter.updateState?.({ status: 'disconnected', error: error?.message || String(error) });
        panel.webview.html = errorDocument(this.vscode, error?.message || String(error), { showRetry: true });
      }
      throw error;
    }
  }

  disposePanel(panel) {
    if (this.panel !== panel) return;
    this.panel = null;
    this.panelId = null;
    this.panelInOwnWindow = false;
    this.hasLoadedDocument = false;
    this.webviewBridgeReady = false;
    this._pendingNavTargetId = '';
    for (const [, settle] of this.pendingPongs) {
      try { settle(false); } catch (_) { /* best-effort pong cleanup */ }
    }
    this.pendingPongs.clear();
    this.loadedSessionId = '';
    this.loadedHostKey = '';
    this._lastSentContextJson = '';
    this.moveWindowInFlight = null;
    this.restoredPendingRefresh = false;
    this._clearRestoreFallbackTimer();
    this.refreshGeneration++;
    this.transport?.dispose();
    this.transport = null;
    this.uploadBridge?.dispose();
    this.uploadBridge = null;
    const binding = this.panelBinding;
    this.panelBinding = null;
    binding?.dispose();
    this.adapter.disconnectWebview?.();
    for (const disposable of this.disposables.splice(0)) disposable?.dispose?.();
  }

  dispose() {
    this._clearRestoreFallbackTimer();
    const panel = this.panel;
    if (panel) {
      try { panel.dispose?.(); } catch (_) { /* best-effort panel cleanup */ }
    }
    if (this.panel) this.disposePanel(this.panel);
  }
}

module.exports = { DshWebPanel, errorDocument, toolchainMissingDocument, isDarkTheme, normalizeReference, REFERENCE_STORAGE_KEY };
