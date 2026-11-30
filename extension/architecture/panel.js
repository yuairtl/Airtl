'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { startArchitectureService, rpc, serviceFile, MUTATING_METHODS } = require('./service');
const {
  copyProject: copyProjectOperation,
  moveProject: moveProjectOperation,
  renameProject: renameProjectOperation,
  operationRootFor,
  inspectWorkspacePairing,
  recoverProjectOperations,
} = require('./projectOperations');
const { ensureDir, atomicWriteJson } = require('./util');
const { sameDirectory } = require('../ai/dsh/session/workspaceScope');
const { createArchitectureDispatcher } = require('./dispatch');

const PROJECT_STATE_KEY = 'airtl.architecture.selectedProject';
const PROJECTION_PAGE_SIZE = 100;
const ARCHITECTURE_CLIPBOARD_KIND = 'airtl.architecture.module-clipboard/1';
const ARCHITECTURE_CLIPBOARD_MAX_OBJECTS = 200;
const ARCHITECTURE_CLIPBOARD_MAX_LINKS = ARCHITECTURE_CLIPBOARD_MAX_OBJECTS * 4;
const ARCHITECTURE_CLIPBOARD_MAX_BYTES = 1024 * 1024;

const DEFAULT_SELECTION = {
  kinds: ['confirmed'],
  levelId: null,
  proposalIds: [],
  mode: 'single',
  left: null,
  right: null,
  editTarget: { kind: 'confirmed' },
};

const DEFAULT_OBJECT_SELECTION = {
  objectIds: [],
  connectionIds: [],
  objectId: null,
  connectionId: null,
};

function normalizedFile(file) {
  const resolved = path.resolve(String(file || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeClipboardSnapshot(value) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== 'object' || value.kind !== ARCHITECTURE_CLIPBOARD_KIND
    || !Array.isArray(value.objects) || value.objects.length < 1
    || value.objects.length > ARCHITECTURE_CLIPBOARD_MAX_OBJECTS
    || !Array.isArray(value.links) || value.links.length > ARCHITECTURE_CLIPBOARD_MAX_LINKS
    || !Number.isFinite(Number(value.copiedAt)) || Number(value.copiedAt) <= 0) return null;
  try {
    const encoded = JSON.stringify(value);
    if (Buffer.byteLength(encoded, 'utf8') > ARCHITECTURE_CLIPBOARD_MAX_BYTES) return null;
    return JSON.parse(encoded);
  } catch {
    return null;
  }
}

function managerForXpr(xprPath) {
  const absolute = path.resolve(String(xprPath));
  return path.join(path.dirname(absolute), `${path.basename(absolute, path.extname(absolute))}.airtl`);
}

function projectForManager(managerPath) {
  const absolute = path.resolve(String(managerPath));
  const base = path.basename(absolute, path.extname(absolute));
  const xpr = path.join(path.dirname(absolute), `${base}.xpr`);
  return {
    kind: fs.existsSync(xpr) ? 'xpr' : 'design',
    name: base,
    manager: absolute,
    xpr: fs.existsSync(xpr) ? xpr : null,
    identity: normalizedFile(fs.existsSync(xpr) ? xpr : absolute),
    paired: fs.existsSync(absolute),
  };
}

function listXprProjects(workspaceRoot) {
  let names = [];
  try {
    names = fs.readdirSync(workspaceRoot)
      .filter((name) => name.toLowerCase().endsWith('.xpr'))
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  } catch {}
  return names.map((name) => {
    const xpr = path.join(workspaceRoot, name);
    const manager = managerForXpr(xpr);
    const base = path.basename(name, path.extname(name));
    return {
      kind: 'xpr',
      name: base,
      xpr,
      manager,
      identity: normalizedFile(xpr),
      paired: fs.existsSync(manager),
    };
  });
}

function listManagers(workspaceRoot) {
  let names = [];
  try {
    names = fs.readdirSync(workspaceRoot)
      .filter((name) => name.toLowerCase().endsWith('.airtl'))
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  } catch {}
  return names.map((name) => {
    const manager = path.join(workspaceRoot, name);
    return {
      kind: 'design',
      name: path.basename(name, path.extname(name)),
      xpr: null,
      manager,
      identity: normalizedFile(manager),
      paired: true,
    };
  });
}

function projectSelection(project) {
  return {
    kind: project.kind,
    name: project.name,
    xpr: project.xpr || null,
    manager: project.manager,
    identity: project.identity,
    selectedAt: new Date().toISOString(),
  };
}

function selectionError(message, candidates, reason) {
  const error = new Error(message);
  error.code = 'PROJECT_SELECTION_REQUIRED';
  error.details = { reason, candidates: candidates.map((candidate) => ({ ...candidate })) };
  return error;
}

function stateFor(vscode, options = {}) {
  return options.workspaceState || vscode?.workspace?.workspaceState || null;
}

function resolveManagerPath(workspaceRoot, vscode, options = {}) {
  const configuration = vscode.workspace.getConfiguration('airtl.architecture');
  const configuredFile = configuration.get('projectFile');
  if (configuredFile && String(configuredFile).trim()) {
    return path.isAbsolute(configuredFile) ? configuredFile : path.join(workspaceRoot, configuredFile);
  }
  const configuredDir = configuration.get('designDir');
  if (configuredDir && String(configuredDir).trim() && String(configuredDir).toLowerCase().endsWith('.airtl')) {
    return path.isAbsolute(configuredDir) ? configuredDir : path.join(workspaceRoot, configuredDir);
  }

  const projects = listXprProjects(workspaceRoot);
  const managers = listManagers(workspaceRoot);
  const stored = options.selection || stateFor(vscode, options)?.get(PROJECT_STATE_KEY, null) || null;

  // Restore an exact XPR identity.  A path is only a locator; the identity is
  // the normalized XPR path in this workspace, and a missing/stale identity is
  // never silently replaced by directory order.
  if (stored && (stored.identity || stored.xpr || stored.manager)) {
    const storedIdentity = stored.identity || (stored.xpr ? normalizedFile(stored.xpr) : '');
    const exact = projects.find((project) => project.identity === storedIdentity || (stored.xpr && project.identity === normalizedFile(stored.xpr)));
    if (exact) return exact.manager;
    if (!stored.xpr && stored.manager && managers.some((entry) => normalizedFile(entry.manager) === normalizedFile(stored.manager))) {
      return path.resolve(stored.manager);
    }
    if (projects.length === 1) return projects[0].manager;
    if (projects.length > 1) {
      throw selectionError('The saved source project is no longer present. Select one of the workspace XPR projects.', projects, 'stored-selection-missing');
    }
  }

  if (projects.length === 1) return projects[0].manager;
  if (projects.length > 1) {
    throw selectionError('This workspace contains multiple XPR projects. Select the source project explicitly; the extension will not choose by directory order.', projects, 'multiple-xpr');
  }

  // No XPR: a single explicit .airtl is unambiguous.  Multiple .airtl files
  // without a source project also require an explicit selection.
  if (managers.length === 1) return managers[0].manager;
  if (managers.length > 1) {
    throw selectionError('This workspace contains multiple architecture files. Select the design explicitly.', managers, 'multiple-airtl');
  }
  const base = path.basename(workspaceRoot) || 'architecture';
  return path.join(workspaceRoot, `${base}.airtl`);
}

function inspectProjectSelection(workspaceRoot, vscode, options = {}) {
  try {
    const manager = resolveManagerPath(workspaceRoot, vscode, options);
    return { manager, project: projectForManager(manager), ambiguous: false, candidates: [] };
  } catch (error) {
    if (error.code !== 'PROJECT_SELECTION_REQUIRED') throw error;
    return {
      manager: null,
      project: null,
      ambiguous: true,
      error: { code: error.code, message: error.message, reason: error.details?.reason },
      candidates: error.details?.candidates || listXprProjects(workspaceRoot),
    };
  }
}

async function pickProject(vscode, workspaceRoot, candidates) {
  const items = (candidates.length ? candidates : [...listXprProjects(workspaceRoot), ...listManagers(workspaceRoot)]).map((candidate) => ({
    label: candidate.name,
    description: candidate.kind === 'xpr' ? candidate.xpr : candidate.manager,
    detail: candidate.kind === 'xpr'
      ? (candidate.paired ? `paired ${path.basename(candidate.manager)}` : `will create ${path.basename(candidate.manager)}`)
      : 'architecture design without XPR',
    project: candidate,
  }));
  if (!items.length) return null;
  if (typeof vscode.window.showQuickPick !== 'function') {
    throw selectionError('A source project must be selected before opening the architecture workbench.', candidates, 'selection-ui-unavailable');
  }
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Select the source project (XPR) for the architecture workbench',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  return picked?.project || null;
}

function dataDirectoryFor(managerPath) {
  try {
    const manager = JSON.parse(fs.readFileSync(managerPath, 'utf8'));
    if (manager && typeof manager.dataRoot === 'string' && manager.dataRoot.trim()) {
      return path.isAbsolute(manager.dataRoot) ? manager.dataRoot : path.join(path.dirname(managerPath), manager.dataRoot);
    }
  } catch {}
  return path.join(path.dirname(managerPath), 'airtldata', path.basename(managerPath, path.extname(managerPath)));
}

function designDirectory(workspaceRoot, vscode, options = {}) {
  return dataDirectoryFor(resolveManagerPath(workspaceRoot, vscode, options));
}

function mergeByIdentity(baseItems, nextItems, key) {
  const merged = [];
  const indexById = new Map();
  for (const item of [...(Array.isArray(baseItems) ? baseItems : []), ...(Array.isArray(nextItems) ? nextItems : [])]) {
    if (!item) continue;
    const id = item[key];
    if (id != null && indexById.has(id)) {
      merged[indexById.get(id)] = item;
      continue;
    }
    if (id != null) indexById.set(id, merged.length);
    merged.push(item);
  }
  return merged;
}

function mergeProjectionPages(base, page) {
  if (!base || !base.diagram || !page) return page;
  return {
    ...base,
    ...page,
    tree: mergeByIdentity(base.tree, page.tree, 'objectId'),
    boundaryPorts: mergeByIdentity(base.boundaryPorts, page.boundaryPorts, 'id'),
    diagram: {
      ...(page.diagram || {}),
      nodes: mergeByIdentity(base.diagram?.nodes, page.diagram?.nodes, 'key'),
      edges: mergeByIdentity(base.diagram?.edges, page.diagram?.edges, 'key'),
    },
    page: page.page || base.page,
  };
}

class ArchitecturePanel {
  static current = null;

  static async createOrShow({ vscode, context, workspaceRoot, output, dshRuntime = null }) {
    if (ArchitecturePanel.current) {
      if (dshRuntime && !ArchitecturePanel.current.dshRuntime) ArchitecturePanel.current.dshRuntime = dshRuntime;
      ArchitecturePanel.current.panel.reveal();
      return ArchitecturePanel.current;
    }
    let managerPath = null;
    try {
      managerPath = resolveManagerPath(workspaceRoot, vscode, { workspaceState: context.workspaceState });
    } catch (error) {
      if (error.code !== 'PROJECT_SELECTION_REQUIRED') throw error;
      const picked = await pickProject(vscode, workspaceRoot, error.details?.candidates || []);
      if (!picked) return null;
      await context.workspaceState.update(PROJECT_STATE_KEY, projectSelection(picked));
      managerPath = picked.manager;
    }
    const instance = new ArchitecturePanel({ vscode, context, workspaceRoot, output, managerPath, dshRuntime });
    ArchitecturePanel.current = instance;
    return instance;
  }

  constructor({ vscode, context, workspaceRoot, output, managerPath = null, dshRuntime = null }) {
    this.vscode = vscode;
    this.context = context;
    this.workspaceRoot = workspaceRoot;
    this.output = output;
    this.dshRuntime = dshRuntime;
    this.managerPath = managerPath || resolveManagerPath(workspaceRoot, vscode, { workspaceState: context.workspaceState });
    this.project = projectForManager(this.managerPath);
    this.designDir = dataDirectoryFor(this.managerPath);
    ensureDir(this.designDir);
    this.selection = { ...DEFAULT_SELECTION, ...(context.workspaceState.get('airtl.architecture.selection', DEFAULT_SELECTION) || {}) };
    this.selected = { ...DEFAULT_OBJECT_SELECTION, ...(context.workspaceState.get('airtl.architecture.selected', DEFAULT_OBJECT_SELECTION) || {}) };
    this.viewportStore = context.workspaceState.get('airtl.architecture.viewports', {}) || {};
    this.projection = null;
    this.projectionPage = null;
    this.projectionPageSize = PROJECTION_PAGE_SIZE;
    this.hierarchy = null;
    this.loadingPage = false;
    this.overview = null;
    this.service = null;
    this.ready = false;
    this.clipboardSnapshot = null;
    this.runningTask = null;
    // Architecture AI is dispatched through the one Airtl-managed DSH runtime
    // and the exact visible folder Session. This adapter never spawns a DSH
    // process; it only submits an Airtl task and waits for its turn.
    this.aiDispatcher = dshRuntime ? createArchitectureDispatcher({
      dshRuntime,
      getSelectedAiTool: () => {
        // The DSH runtime already owns the authoritative AI-backend selector;
        // fall back to the shared bridge only when a runtime does not expose it.
        if (typeof dshRuntime.getSelectedAiTool === 'function') return dshRuntime.getSelectedAiTool();
        try { return require('../ai/backends/aiBridge').getSelectedTool(vscode); }
        catch (_) { return 'dsh'; }
      },
      getRuntimeMode: () => dshRuntime.getRuntimeMode?.() || 'managed',
      output,
    }) : null;
    this.readOnlyClient = false;
    this.recovering = null;
    // Stale detail reads can still be in flight when a delete commits; remember
    // just-deleted IDs so a late "does not exist" read is not shown as an error.
    this.deletedObjectIds = new Set();
    this.deletedConnectionIds = new Set();

    this.panel = vscode.window.createWebviewPanel(
      'airtl.architecture',
      'Architecture Design',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(path.join(__dirname, 'media'))],
      },
    );
    this.panel.webview.html = this.html(this.panel.webview, 'Loading architecture service…');
    this.panel.onDidDispose(() => {
      ArchitecturePanel.current = null;
      if (this.service) {
        // A non-adopted service also releases its engine; an adopted service
        // only detaches this host's source-tree subscription.
        void this.service.close().catch(() => {});
      }
    }, null, context.subscriptions);
    this.panel.webview.onDidReceiveMessage((message) => {
      void this.onMessage(message);
    }, null, context.subscriptions);
    this.bootstrapPromise = this.bootstrap();
  }

  html(webview, body) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const media = (file) => webview.asWebviewUri(this.vscode.Uri.file(path.join(__dirname, 'media', file))).toString();
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Architecture Design</title></head>
<body style="font:13px var(--vscode-font-family);padding:16px;color:var(--vscode-editor-foreground);background:var(--vscode-editor-background)">
<div id="boot">${body}</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  setTimeout(() => vscode.postMessage({ type: 'ready' }), 50);
</script>
</body></html>`;
  }

  async bootstrap() {
    try {
      this.service = await startArchitectureService({
        dir: this.designDir,
        managerPath: this.managerPath,
        title: this.workspaceRoot ? path.basename(this.workspaceRoot) + ' architecture' : 'Architecture',
        adopt: true,
        // The project/source tree owner is the only source of prepared RTL
        // nodes.  The service subscribes to its publications so a refresh,
        // unload or design close invalidates links through one coordinator.
        sourceOwner: require('../core/designSession'),
      });
      this.readOnlyClient = Boolean(this.service.readOnly);
      this.sourceBridge = this.service.bridge || null;
      if (this.sourceBridge && this.output) {
        const source = this.sourceBridge.status();
        this.output.appendLine(`[architecture] source-tree bridge ${source.attached ? 'attached' : 'inactive'}: ${source.state}`
          + (source.sourceProjectId ? ` project=${source.sourceProjectId} generation=${source.generation} nodes=${source.nodeCount}` : ' (waiting for project/source tree)')
          + (source.lastError ? ` error=${source.lastError.code}:${source.lastError.message}` : ''));
      }
      this.panel.webview.html = this.fullHtml();
      if (this.output) {
        this.output.appendLine(`[architecture] webview assets architecture.js=${this.assetVersion('architecture.js')} canvas-x6.js=${this.assetVersion('canvas-x6.js')} x6.bundle.js=${this.assetVersion('x6.bundle.js')}`);
      }
      // The full page sends 'ready' itself; wait for it rather than posting early.
      this.ready = true;
      if (this.output) {
        this.output.appendLine(`[architecture] service ${this.service.adopted ? 'adopted read-only' : 'started as owner'} at ${this.service.url}; design=${this.designDir}; project=${this.project?.xpr || this.managerPath}`);
      }
    } catch (error) {
      this.panel.webview.html = this.html(this.panel.webview, `Architecture service failed: ${escapeHtml(error.message)}`);
      if (this.output) this.output.appendLine(`[architecture] service failed: ${String(error.stack || error)}`);
    }
  }

  assetVersion(file) {
    try {
      const stat = fs.statSync(path.join(__dirname, 'media', file));
      return `${Math.round(stat.mtimeMs).toString(36)}-${stat.size.toString(36)}`;
    } catch {
      return 'missing';
    }
  }

  fullHtml() {
    const webview = this.panel.webview;
    const nonce = crypto.randomBytes(16).toString('hex');
    const media = (file) => {
      const uri = webview.asWebviewUri(this.vscode.Uri.file(path.join(__dirname, 'media', file))).toString();
      // Cache-bust changed webview assets: Extension Development Host reloads
      // otherwise may keep serving the previous canvas/architecture scripts.
      return `${uri}?v=${this.assetVersion(file)}`;
    };
    const template = fs.readFileSync(path.join(__dirname, 'media', 'architecture.html'), 'utf8');
    return template
      .replace(/\{\{cspSource\}\}/g, webview.cspSource)
      .replace(/\{\{nonce\}\}/g, nonce)
      .replace(/\{\{x6CssUri\}\}/g, media('x6.css'))
      .replace(/\{\{cssUri\}\}/g, media('architecture.css'))
      .replace(/\{\{x6Uri\}\}/g, media('x6.bundle.js'))
      .replace(/\{\{canvasUri\}\}/g, media('canvas-x6.js'))
      .replace(/\{\{scriptUri\}\}/g, media('architecture.js'));
  }

  post(type, payload) {
    if (!this.panel || !this.ready) return;
    void this.panel.webview.postMessage({ type, ...(payload || {}) });
  }

  async reconnectService() {
    const service = await startArchitectureService({
      dir: this.designDir,
      managerPath: this.managerPath,
      title: this.workspaceRoot ? path.basename(this.workspaceRoot) + ' architecture' : 'Architecture',
      adopt: true,
      sourceOwner: require('../core/designSession'),
    });
    this.service = service;
    this.readOnlyClient = Boolean(service.readOnly);
    this.sourceBridge = service.bridge || null;
    if (this.output) {
      this.output.appendLine(`[architecture] service reconnected ${service.adopted ? 'read-only' : 'as owner'} at ${service.url}; design=${this.designDir}`);
    }
    return service;
  }

  async call(method, params = {}) {
    if (!this.service) throw new Error('Architecture service is not ready');
    if (this.readOnlyClient && MUTATING_METHODS.has(method)) {
      const error = new Error(`This window is a read-only client of the design owner; ${method} is not allowed`);
      error.code = 'READ_ONLY_CLIENT';
      throw error;
    }
    let result;
    try {
      result = await rpc(this.service.url, this.service.token, method, params);
    } catch (error) {
      const text = String(error && (error.message || error));
      if (!/fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|socket hang up/i.test(text)) throw error;
      if (!this.recovering) {
        this.recovering = this.reconnectService().finally(() => { this.recovering = null; });
      }
      await this.recovering;
      result = await rpc(this.service.url, this.service.token, method, params);
    }
    if (this.readOnlyClient && method === 'get_lock') {
      return { ...result, writable: false, readOnly: true, readOnlyClient: true, state: 'READ_ONLY_CLIENT' };
    }
    return result;
  }

  viewports() {
    const designKey = this.designDir || 'default';
    return this.viewportStore[designKey] || {};
  }

  async persistViewport(levelId, viewport) {
    if (!levelId || !viewport) return;
    const designKey = this.designDir || 'default';
    this.viewportStore = {
      ...this.viewportStore,
      [designKey]: { ...(this.viewportStore[designKey] || {}), [levelId]: viewport },
    };
    await this.context.workspaceState.update('airtl.architecture.viewports', this.viewportStore);
  }

  projectState() {
    return {
      project: this.project,
      managerPath: this.managerPath,
      designDir: this.designDir,
      sourceProjectSelection: this.project?.xpr ? projectSelection(this.project) : null,
      readOnlyClient: this.readOnlyClient,
      // The DSH session stays bound to the VS Code folder, never to an XPR or
      // module.  Switching projects changes only this architecture context.
      dshSessionKey: this.workspaceRoot,
    };
  }

  async switchProject(xprPath) {
    const manager = managerForXpr(xprPath);
    if (normalizedFile(manager) === normalizedFile(this.managerPath)) return this.projectState();
    if (this.runningTask) {
      throw Object.assign(new Error('Finish or cancel the running AI task before switching source projects'), { code: 'PROJECT_SWITCH_BUSY' });
    }
    const previous = this.service;
    this.service = null;
    if (previous) {
      try { await previous.close(); } catch {}
    }
    this.managerPath = manager;
    this.project = projectForManager(manager);
    this.designDir = dataDirectoryFor(manager);
    ensureDir(this.designDir);
    this.selection = { ...DEFAULT_SELECTION };
    this.selected = { ...DEFAULT_OBJECT_SELECTION };
    this.projection = null;
    this.projectionPage = null;
    this.hierarchy = null;
    this.overview = null;
    this.readOnlyClient = false;
    this.ready = false;
    await this.context.workspaceState.update(PROJECT_STATE_KEY, projectSelection(this.project));
    await this.bootstrap();
    if (this.ready) await this.sendBootstrap();
    return this.projectState();
  }

  async closeServiceForProjectOperation() {
    if (this.runningTask) {
      throw Object.assign(new Error('Finish or cancel the running AI task before changing the project files'), { code: 'PROJECT_OPERATION_BUSY' });
    }
    const previous = this.service;
    this.service = null;
    this.ready = false;
    if (previous) {
      try { await previous.close(); } catch {}
    }
    return previous;
  }

  async activateProjectPath(xprPath) {
    const resolved = path.resolve(String(xprPath));
    this.managerPath = managerForXpr(resolved);
    this.project = projectForManager(this.managerPath);
    this.designDir = dataDirectoryFor(this.managerPath);
    ensureDir(this.designDir);
    this.selection = { ...DEFAULT_SELECTION };
    this.selected = { ...DEFAULT_OBJECT_SELECTION };
    this.projection = null;
    this.projectionPage = null;
    this.hierarchy = null;
    this.overview = null;
    this.readOnlyClient = false;
    await this.context.workspaceState.update(PROJECT_STATE_KEY, projectSelection(this.project));
    await this.bootstrap();
    if (this.ready) await this.sendBootstrap();
    return this.projectState();
  }

  async reopenAfterFailedProjectOperation(managerPath, targetXpr = null) {
    if (!managerPath) return;
    let reopenManager = managerPath;
    const pairLooksComplete = (manager) => {
      try {
        const dataDir = dataDirectoryFor(manager);
        return fs.existsSync(manager)
          && fs.existsSync(path.join(dataDir, 'frozen.json'))
          && fs.existsSync(path.join(dataDir, 'diff.json'));
      } catch {
        return false;
      }
    };
    if (targetXpr) {
      // A failure may have left a staged/partial target.  Recover it now so the
      // user does not have to restart the extension to retry the same target.
      const targetManager = managerForXpr(targetXpr);
      try {
        recoverProjectOperations({
          roots: [operationRootFor(managerPath), operationRootFor(targetManager)],
        });
      } catch (error) {
        if (this.output) this.output.appendLine(`[architecture] project operation recovery after failure: ${String(error.message || error)}`);
      }
      // Recovery may complete the new state and remove the old source (move).
      // Never point the panel at a deleted source after that decision.
      if (pairLooksComplete(targetManager) && !pairLooksComplete(managerPath)) reopenManager = targetManager;
    }
    try {
      this.managerPath = reopenManager;
      this.project = projectForManager(reopenManager);
      this.designDir = dataDirectoryFor(reopenManager);
      this.ready = false;
      await this.bootstrap();
      if (this.ready) await this.sendBootstrap();
      if (reopenManager !== managerPath) await this.context.workspaceState.update(PROJECT_STATE_KEY, projectSelection(this.project));
    } catch (error) {
      if (this.output) this.output.appendLine(`[architecture] project reopen failed: ${String(error.stack || error)}`);
    }
  }

  async copyProject(targetXprPath) {
    const sourceXpr = this.project?.xpr;
    if (!sourceXpr) {
      throw Object.assign(new Error('Copy/save-as requires an XPR-paired project'), { code: 'PROJECT_HAS_NO_XPR' });
    }
    const target = path.resolve(String(targetXprPath || ''));
    const previousManager = this.managerPath;
    await this.closeServiceForProjectOperation();
    let result;
    try {
      result = copyProjectOperation({ sourceXpr, targetXpr: target });
    } catch (error) {
      await this.reopenAfterFailedProjectOperation(previousManager, target);
      throw error;
    }
    const project = await this.activateProjectPath(target);
    this.post('status', { text: `Copied ${path.basename(sourceXpr)} with its .airtl manager and airtldata scope to ${target}.` });
    return { ...result, project, openedXpr: target };
  }

  async moveProject(targetXprPath) {
    const sourceXpr = this.project?.xpr;
    if (!sourceXpr) {
      throw Object.assign(new Error('Move requires an XPR-paired project'), { code: 'PROJECT_HAS_NO_XPR' });
    }
    const target = path.resolve(String(targetXprPath || ''));
    const previousManager = this.managerPath;
    await this.closeServiceForProjectOperation();
    let result;
    try {
      result = moveProjectOperation({ sourceXpr, targetXpr: target });
    } catch (error) {
      await this.reopenAfterFailedProjectOperation(previousManager, target);
      throw error;
    }
    const project = await this.activateProjectPath(target);
    this.post('status', { text: `Moved the paired XPR, .airtl manager and airtldata scope to ${target}.` });
    return { ...result, project, openedXpr: target };
  }

  async renameProject(newName) {
    const sourceXpr = this.project?.xpr;
    if (!sourceXpr) {
      throw Object.assign(new Error('Rename requires an XPR-paired project'), { code: 'PROJECT_HAS_NO_XPR' });
    }
    const previousManager = this.managerPath;
    const intendedTarget = path.join(path.dirname(sourceXpr), `${String(newName || '').trim()}.xpr`);
    await this.closeServiceForProjectOperation();
    let result;
    let target = null;
    try {
      result = renameProjectOperation({ sourceXpr, newName });
      target = result.target.xpr;
    } catch (error) {
      await this.reopenAfterFailedProjectOperation(previousManager, intendedTarget);
      throw error;
    }
    const project = await this.activateProjectPath(target);
    this.post('status', { text: `Renamed the pair to ${path.basename(target)}.` });
    return { ...result, project, openedXpr: target };
  }

  async loadProjectionThrough(previousLoaded = 0) {
    const first = await this.call('get_projection', {
      selection: { ...this.selection, limit: this.projectionPageSize, cursor: null },
    });
    let merged = first;
    let page = first.page || null;
    let guard = 0;
    try {
      while (previousLoaded > (page?.loadedTotal || 0) && page?.nextCursor && guard++ < 256) {
        const next = await this.call('get_projection', {
          selection: { ...this.selection, limit: this.projectionPageSize, cursor: page.nextCursor },
        });
        merged = mergeProjectionPages(merged, next);
        page = next.page || page;
      }
    } catch (error) {
      if (error.code !== 'CURSOR_STALE' && error.code !== 'CURSOR_INVALID') throw error;
      this.post('status', {
        text: 'The layer changed while more items were loading; showing the first page again.',
        kind: 'warn',
      });
      return first;
    }
    return merged;
  }

  async refresh({ detailObjectId = null, resetPaging = false, awaitDetails = true } = {}) {
    const previousLoaded = resetPaging ? 0 : (this.projectionPage?.loadedTotal || 0);
    let [projection, overview, lock, checkpoints, hierarchy] = await Promise.all([
      this.loadProjectionThrough(previousLoaded),
      this.call('get_overview'),
      this.call('get_lock'),
      this.call('get_checkpoints'),
      this.call('get_hierarchy', {
        selection: { ...this.selection, limit: this.projectionPageSize },
      }).catch(() => null),
    ]);
    this.projection = projection;
    this.projectionPage = projection.page || null;
    this.overview = overview;
    this.hierarchy = hierarchy;
    // An Undo (or a refresh) can bring a previously deleted ID back; drop the
    // tombstone so its detail can be read again.
    const liveObjects = new Set((projection.tree || []).map((item) => item.objectId));
    const diagram = projection.diagram;
    const liveConnections = new Set((diagram?.mode === 'side-by-side'
      ? [...(diagram.left?.edges || []), ...(diagram.right?.edges || [])]
      : (diagram?.edges || [])).map((edge) => edge.connectionId));
    for (const id of [...this.deletedObjectIds]) if (liveObjects.has(id)) this.deletedObjectIds.delete(id);
    for (const id of [...this.deletedConnectionIds]) if (liveConnections.has(id)) this.deletedConnectionIds.delete(id);
    const activeProposals = (overview.proposals || []).filter((proposal) => proposal.reviewState !== 'accepted' && proposal.reviewState !== 'rejected');
    const activeById = new Map(activeProposals.map((proposal) => [proposal.id, proposal]));
    const validProposalIds = (this.selection.proposalIds || []).filter((id) => activeById.has(id));
    const currentTargetId = this.selection.editTarget?.proposalId;
    const targetIsStale = Boolean(currentTargetId && !activeById.has(currentTargetId));
    const proposalIdsAreStale = validProposalIds.length !== (this.selection.proposalIds || []).length;
    if (targetIsStale || proposalIdsAreStale) {
      const availableKinds = new Set(activeProposals.map((proposal) => proposal.kind));
      const kinds = [...new Set((this.selection.kinds || []).filter((kind) => kind === 'confirmed' || availableKinds.has(kind)))];
      for (const id of validProposalIds) {
        const proposal = activeById.get(id);
        if (proposal?.kind && !kinds.includes(proposal.kind)) kinds.push(proposal.kind);
      }
      if (!kinds.length) kinds.push('confirmed');
      this.selection = {
        ...this.selection,
        kinds,
        proposalIds: validProposalIds,
        ...(targetIsStale ? { editTarget: { kind: 'confirmed' } } : {}),
      };
      await this.context.workspaceState.update('airtl.architecture.selection', this.selection);
      [projection, hierarchy] = await Promise.all([
        this.loadProjectionThrough(0),
        this.call('get_hierarchy', { selection: { ...this.selection, limit: this.projectionPageSize } }).catch(() => null),
      ]);
      this.projection = projection;
      this.projectionPage = projection.page || null;
      this.hierarchy = hierarchy;
    }
    if (!this.selection.levelId || this.selection.levelId !== projection.selection.levelId) {
      this.selection = { ...this.selection, levelId: projection.selection.levelId };
      await this.context.workspaceState.update('airtl.architecture.selection', this.selection);
    }
    this.selected = pruneSelected(this.selected, projection);
    await this.context.workspaceState.update('airtl.architecture.selected', this.selected);
    this.post('projection', {
      projection,
      overview,
      selection: this.selection,
      selected: this.selected,
      lock,
      viewports: this.viewports(),
      hierarchy,
      project: this.projectState(),
      keepSelection: true,
    });
    this.post('checkpoints', { checkpoints });
    const visibleObjectIds = new Set((projection.tree || []).map((item) => item.objectId));
    const fallbackObjectId = detailObjectId && visibleObjectIds.has(detailObjectId) ? detailObjectId : null;
    if (detailsWanted(fallbackObjectId, this.selected)) {
      const detailLoad = this.selected.connectionId && !this.selected.objectId
        ? this.showConnectionDetail(this.selected.connectionId)
        : this.showDetail(this.selected.objectId || fallbackObjectId);
      // A layout result must be framed as soon as the new projection is sent.
      // Details are independent and may still be loading; they must not hold the
      // canvas on its old viewport or leave Auto Layout looking unfinished.
      if (awaitDetails) await detailLoad;
    }
  }

  async loadMoreProjection(requestedCursor = null) {
    const cursor = requestedCursor || this.projectionPage?.nextCursor || this.projection?.page?.nextCursor;
    if (this.loadingPage || !cursor || this.projectionPage?.complete) return null;
    this.loadingPage = true;
    try {
      const page = await this.call('get_projection', {
        selection: { ...this.selection, limit: this.projectionPageSize, cursor },
      });
      this.projection = mergeProjectionPages(this.projection, page);
      this.projectionPage = page.page || this.projection.page || null;
      this.post('projectionPage', {
        projection: page,
        page: this.projectionPage,
        overview: this.overview,
        lock: await this.call('get_lock'),
      });
      return page;
    } catch (error) {
      if (error.code === 'CURSOR_STALE' || error.code === 'CURSOR_INVALID') {
        this.post('status', {
          text: 'The layer changed while loading; restarting from the first page so no unread page is treated as the whole design.',
          kind: 'warn',
        });
        await this.refresh({ resetPaging: true });
        return null;
      }
      this.post('projectionPageError', { message: String(error.message || error), cursor });
      return null;
    } finally {
      this.loadingPage = false;
    }
  }

  async showDetail(objectId, token) {
    if (!objectId) return;
    try {
      const detail = await this.call('get_detail', { objectId, selection: this.selection });
      this.selectedObjectId = objectId;
      this.post('detail', { detail, token });
    } catch (error) {
      if (this.deletedObjectIds.has(objectId) || isMissingEntityError(error)) return;
      this.post('error', { message: String(error.message || error) });
    }
  }

  async showConnectionDetail(connectionId, token) {
    if (!connectionId) return;
    try {
      const detail = await this.call('get_connection_detail', { connectionId, selection: this.selection });
      this.post('connectionDetail', { detail, token });
      this.selectedConnectionId = connectionId;
    } catch (error) {
      if (this.deletedConnectionIds.has(connectionId) || isMissingEntityError(error)) return;
      this.post('error', { message: String(error.message || error) });
    }
  }

  async sendBootstrap() {
    if (!this.ready) return;
    await this.refresh();
    const lock = await this.call('get_lock');
    const checkpoints = await this.call('get_checkpoints');
    this.post('bootstrap', {
      overview: this.overview,
      projection: this.projection,
      selection: this.selection,
      selected: this.selected,
      viewports: this.viewports(),
      hierarchy: this.hierarchy,
      lock,
      checkpoints,
      project: this.projectState(),
      ...(this.clipboardSnapshot ? { clipboardSnapshot: this.clipboardSnapshot } : {}),
    });
  }

  async ensureCandidateProposal() {
    if (this.selection.editTarget?.proposalId) return this.selection.editTarget.proposalId;
    const created = await this.call('create_proposal', {
      kind: 'discussion',
      title: `AI candidate ${new Date().toISOString().slice(11, 19)}`,
      origin: 'ai',
    });
    this.selection = {
      ...this.selection,
      kinds: [...new Set([...this.selection.kinds, 'discussion'])],
      proposalIds: [created.proposal.id],
      editTarget: { kind: 'proposal', proposalId: created.proposal.id },
    };
    return created.proposal.id;
  }

  // Explicit user takeover must also stop the still-running DSH turn that owns
  // the same visible Session. Cancellation is session-wide in DSH, so this is
  // only attempted when the bound Session is the unique visible one; a failure
  // is reported but never blocks the authoritative local lease release.
  async cancelDshTurnForTakeover() {
    if (!this.dshRuntime?.interactions || typeof this.dshRuntime.interactions.cancelVisibleSessionTurn !== 'function') return { cancelled: false, reason: 'no-dsh-runtime' };
    if (this.dshRuntime.adapter?.state?.status !== 'connected') return { cancelled: false, reason: 'dsh-not-connected' };
    const selected = this.dshRuntime.projectBindings?.getSelected?.();
    if (!selected?.sessionId) return { cancelled: false, reason: 'no-bound-session' };
    try {
      const result = await this.dshRuntime.interactions.cancelVisibleSessionTurn(selected.sessionId);
      this.post('status', { text: `Airtl asked the visible DSH folder Session ${selected.sessionId} to cancel its Agent turn.` });
      return { cancelled: true, ...result };
    } catch (error) {
      this.post('status', { text: `The AI write lock was released locally; DSH turn cancellation was not applied: ${error?.message || error}` });
      return { cancelled: false, reason: String(error?.message || error) };
    }
  }

  async runAI(prompt, context = {}) {
    if (this.runningTask) {
      this.post('status', { text: 'An AI task is already running.' });
      return;
    }
    const lock = await this.call('get_lock');
    if (!lock.writable) {
      this.post('error', { message: `Design is ${lock.state}; finish or take over the current AI task first.` });
      return;
    }
    const proposalId = await this.ensureCandidateProposal();
    const overview = await this.call('get_overview');
    const proposal = overview.proposals.find((item) => item.id === proposalId);
    const objectId = context.objectIds?.[0] || null;
    const connectionId = context.connectionIds?.[0] || null;
    const taskId = `arch-task-${Date.now().toString(36)}`;
    try {
      await this.call('begin_handoff', { taskId, proposalId });
      await this.call('capture_input_checkpoint', { taskId, proposalId });
      this.post('lock', { lock: await this.call('get_lock') });
      this.runningTask = taskId;
      this.post('status', { text: 'AI task started; input checkpoint frozen.' });
      const current = this.projection?.sources?.find((source) => source.key === proposalId);
      const taskPrompt = [
        "You are Airtl's architecture-design agent. Work only through the architecture MCP tools provided by Airtl in this DSH Session.",
        `Task ID: ${taskId}`,
        `Proposal ID: ${proposalId}`,
        `Candidate revision: ${proposal?.headRevisionId || ''}`,
        `Current selected level: ${context.levelId || this.selection.levelId} (${context.levelName || ''})`,
        `Selected object: ${objectId || '(none)'}`,
        `Selected connection: ${connectionId || '(none)'}`,
        `User-selected edit target: ${context.editTarget?.proposalId || 'confirmed'} (AI writes still go to a candidate)`,
        `Base revision supplied by the workbench: ${context.expectedRevision || proposal?.baseRevisionId || ''}`,
        'Selection, level and base revision are the design context. Use the architecture MCP reads for current facts; do not infer rationale from screenshots or labels.',
        `User request: ${prompt}`,
        'Required workflow: call architecture_begin_edit with the Task ID; call architecture_get_context for the current module;',
        'apply semantic operations with the returned editToken and generation; record any durable design decision with architecture_add_decision (taskId, editToken, generation, related objectIds/connectionIds);',
        'then call architecture_finalize_turn with structured deliveries for the current module, affected direct children and connections; finally call architecture_finish_edit.',
        'Do not confirm the candidate; do not edit files, run shell commands, or invent discussion evidence.',
        'If the request is analysis-only, call architecture_finalize_turn with a no-change delivery and a reference to the existing records, then call architecture_finish_edit.',
      ].join('\n');
      if (!this.aiDispatcher)
        throw new Error('Airtl DSH runtime is not available in this Architecture window. Open the DSH panel for this VS Code folder first.');
      if (!this.service || this.service.readOnly)
        throw new Error('The architecture service is read-only; reopen the owning architecture window before asking DSH to edit.');
      // preflight()/dispatch() resolve the live visible Session and attach
      // architecture MCP tools to it; they never start another DSH process.
      const result = await this.aiDispatcher.dispatch({
        taskType: 'architecture-design',
        taskId,
        objectId: objectId || connectionId || `architecture-${path.basename(this.designDir)}`,
        moduleName: objectId || connectionId || 'architecture',
        sourceFile: this.managerPath,
        prompt: taskPrompt,
        timeoutMs: 20 * 60 * 1000,
        onProgress: update => {
          if (update.phase === 'submitted')
            this.post('status', { text: `DSH accepted the architecture task in folder Session ${update.sessionId} (${update.status}).` });
          else if (update.phase === 'observed')
            this.post('status', { text: `DSH architecture task ${update.status} in folder Session ${update.sessionId}.` });
          else if (update.phase === 'waiting' && update.status === 'input-required')
            this.post('status', { text: `DSH Session ${update.sessionId} is waiting for user confirmation before continuing architecture work.` });
          else if (update.phase === 'waiting' && update.status === 'connection-lost')
            this.post('status', { text: `Reconnecting to DSH Host while waiting for architecture task in Session ${update.sessionId}...` });
        },
      });
      this.post('status', { text: `Architecture AI used the visible Airtl DSH folder Session ${result.sessionId} (${result.runtimeMode} runtime).` });
      this.post('status', { text: `Session-scoped architecture tools: ${result.architectureToolNames.length}.` });
      if (result.task.status !== 'ended')
        throw new Error(`DSH architecture task ${result.task.status}: ${result.task.endReason || result.task.error || 'the Agent turn did not complete successfully'}`);
      const imported = await this.call('import_dsh_events', {
        records: result.records,
        options: {
          sessionId: result.sessionId,
          beforeSeq: result.beforeCursor || 0,
          throughSeq: result.task.turnEndSeq,
          taskId,
          proposalId,
        },
      });
      this.post('status', { text: `Captured ${imported.added} DSH conversation event(s) from the Airtl folder Session ${result.sessionId}.` });
      if (imported.messages?.length) {
        const latest = await this.call('get_overview');
        const candidate = latest.proposals.find((item) => item.id === proposalId);
        const changed = candidate
          ? await this.call('get_diff', { left: { revisionId: candidate.baseRevisionId }, right: { proposalId } })
          : { entries: [] };
        const links = [];
        for (const entry of changed.entries || []) {
          if (entry.objectId) links.push({ objectId: entry.objectId, taskId, sessionId: result.sessionId });
          if (entry.connectionId) links.push({ connectionId: entry.connectionId, taskId, sessionId: result.sessionId });
        }
        if (!links.length && objectId) links.push({ objectId, taskId, sessionId: result.sessionId });
        for (const link of links) {
          for (const message of imported.messages) {
            await this.call('link_discussion', { messageIds: [message.id], link }).catch(() => undefined);
          }
        }
      }
      const after = await this.call('get_lock');
      if (after.state === 'AI_EDITING' || after.state === 'HANDOFF_IN') {
        await this.call('finish_ai_control', { taskId, proposalId });
        await this.call('release_to_user', { reason: 'AI task finished (control plane)' });
      } else if (after.state === 'HANDOFF_OUT') {
        await this.call('release_to_user', { reason: 'AI task finished' });
      }
      this.post('status', { text: 'AI finished in the Airtl DSH folder Session; candidate is pending confirmation.' });
      await this.refresh();
      const detailId = this.selectedObjectId || this.projection?.tree?.[0]?.objectId;
      if (detailId) await this.showDetail(detailId);
    } catch (error) {
      if (!error.deliveryUnknown) {
        try {
          const after = await this.call('get_lock');
          if (after.state === 'AI_EDITING' || after.state === 'HANDOFF_IN') {
            await this.call('finish_ai_control', { taskId, proposalId }).catch(() => {});
            await this.call('release_to_user', { reason: 'AI task failed' }).catch(() => {});
          }
        } catch {}
      }
      // Recovery can succeed after a preflight/connection error (for example,
      // when the DSH Host is unavailable). Send the authoritative lock and
      // projection back to the webview so it does not remain visually locked.
      try {
        this.post('lock', { lock: await this.call('get_lock') });
        await this.refresh();
      } catch {}
      this.post('error', { message: error.deliveryUnknown
        ? `DSH task delivery is uncertain (${error.requestId || 'request unknown'}). The AI write lock remains held because the same Session may still be working. Check DSH, then take over explicitly if needed. ${error.message}`
        : `AI task failed: ${error.message}` });
    } finally {
      this.runningTask = null;
      this.post('aiFinished', {});
    }
  }

  async openSourceLocation(file, line = 1) {
    if (!file) throw new Error('The selected RTL node has no readable source location in the current source project');
    const document = await this.vscode.workspace.openTextDocument(this.vscode.Uri.file(file));
    const editor = await this.vscode.window.showTextDocument(document, { preview: true });
    const position = new this.vscode.Position(Math.max(0, Number(line || 1) - 1), 0);
    editor.selection = new this.vscode.Selection(position, position);
    editor.revealRange(new this.vscode.Range(position, position), this.vscode.TextEditorRevealType.InCenter);
    return { file, line };
  }

  async requestSourceNodes(objectId, options = {}) {
    const result = await this.call('get_source_tree_nodes', {
      limit: options.limit || 50,
      cursor: options.cursor || null,
      query: options.query || '',
      kind: options.kind || null,
    });
    const moduleLinks = objectId ? await this.call('resolve_implementation', { objectId }) : null;
    this.post('sourceNodes', {
      objectId,
      ...result,
      moduleLinks: moduleLinks?.rtlLinks || [],
    });
    return result;
  }

  async linkSourceNode(objectId, nodeId, targetKind = null, options = {}) {
    if (!objectId || !nodeId) throw new Error('Both an architecture module and a real source node ID are required');
    const result = await this.call('link_source_node', {
      moduleId: objectId,
      targetNodeId: nodeId,
      targetKind: targetKind || undefined,
      role: options.role || 'primary',
      responsibility: options.responsibility || '',
      actor: 'user',
    });
    await this.refresh({ detailObjectId: objectId });
    await this.showDetail(objectId);
    this.post('status', {
      text: `Linked RTL node ${nodeId} as a candidate change (not confirmed).`,
      kind: 'info',
    });
    return result;
  }

  async openLinkedSource(objectId, linkId = null) {
    const result = await this.call('resolve_implementation', { objectId, linkId });
    if (!result.sourcePath) {
      if (result.error === 'LINK_MISSING') {
        this.vscode.window.showInformationMessage('The selected RTL link no longer exists; refresh the module before opening it.');
      } else {
        this.vscode.window.showInformationMessage(result.linked
          ? 'The RTL link exists but its target is not loaded; select the source project or reopen it.'
          : 'No RTL node is linked to this module.');
      }
      return result;
    }
    await this.openSourceLocation(result.sourcePath, result.line);
    this.post('status', { text: `Opened RTL target ${result.implementation?.nodeId || ''} at ${result.sourcePath}:${result.line}` });
    return result;
  }

  async revealLinkedModuleFromSourceNode(nodeId) {
    if (!nodeId) throw new Error('A stable RTL source node ID is required');
    const source = await this.call('get_source_node', { nodeId });
    const links = (source.links || []).filter((link) =>
      link && link.targetNodeId === nodeId && link.moduleId
      && !['ambiguous', 'target-mismatch', 'target-missing', 'project-unloaded'].includes(link.status));
    const moduleIds = [...new Set(links.map((link) => String(link.moduleId)))];
    if (!moduleIds.length) {
      this.vscode.window.showInformationMessage('This RTL node has no current architecture module link.');
      return { found: false, nodeId };
    }

    const overview = await this.call('get_overview');
    const targets = [];
    for (const moduleId of moduleIds) {
      let detail;
      try {
        detail = await this.call('get_detail', { objectId: moduleId, selection: this.selection });
      } catch (error) {
        if (error.code === 'OBJECT_MISSING' || error.code === 'MODULE_MISSING') continue;
        throw error;
      }
      const object = detail.primary || detail.sources?.confirmed;
      if (!object?.id) continue;
      const levelId = object.parentId || overview.rootModuleId;
      if (!levelId) continue;
      const hierarchy = await this.call('get_hierarchy', {
        selection: { ...this.selection, levelId, limit: 200 },
      });
      const child = (hierarchy.children || []).find((entry) => entry.objectId === moduleId);
      if (!child) continue;
      targets.push({ object, levelId, label: object.name || moduleId });
    }
    const uniqueTargets = [...new Map(targets.map((target) => [target.object.id, target])).values()];
    if (!uniqueTargets.length) {
      this.vscode.window.showInformationMessage('The RTL link exists, but its architecture module is not available in the current design history.');
      return { found: false, nodeId, linked: true };
    }
    let target = uniqueTargets[0];
    if (uniqueTargets.length > 1 && typeof this.vscode.window.showQuickPick === 'function') {
      const picked = await this.vscode.window.showQuickPick(uniqueTargets.map((item) => ({ label: item.label, target: item })), {
        placeHolder: 'Choose the linked architecture module',
      });
      if (!picked) return { found: false, canceled: true, nodeId };
      target = picked.target;
    }

    this.selection = {
      ...this.selection,
      levelId: target.levelId,
    };
    this.selected = normalizeSelected({ objectId: target.object.id });
    await this.context.workspaceState.update('airtl.architecture.selection', this.selection);
    await this.context.workspaceState.update('airtl.architecture.selected', this.selected);
    this.panel.reveal();
    await this.refresh({ detailObjectId: target.object.id, resetPaging: true });
    this.post('status', { text: `Located architecture module ${target.object.name || target.object.id} from RTL node ${nodeId}.` });
    return { found: true, nodeId, objectId: target.object.id, levelId: target.levelId };
  }

  async unlinkSourceLink(linkId) {
    if (!linkId) throw new Error('linkId is required');
    await this.call('unlink_rtl', { linkId, actor: 'user' });
      await this.refresh({ detailObjectId: this.selected.objectId });
    if (this.selected.objectId) await this.showDetail(this.selected.objectId);
    this.post('status', { text: `Removed RTL link ${linkId} from the candidate diff.` });
  }

  async onMessage(message) {
    try {
      switch (message.type) {
        case 'ready':
          await this.bootstrapPromise;
          await this.sendBootstrap();
          break;
        case 'clipboardSnapshot':
          this.clipboardSnapshot = normalizeClipboardSnapshot(message.clipboard);
          break;
        case 'setSelection':
          this.selection = { ...this.selection, ...(message.selection || {}) };
          await this.context.workspaceState.update('airtl.architecture.selection', this.selection);
          await this.refresh({ detailObjectId: this.selected.objectId, resetPaging: true });
          break;
        case 'selectSelection': {
          this.selected = normalizeSelected(message.selection);
          await this.context.workspaceState.update('airtl.architecture.selected', this.selected);
          this.selection = { ...this.selection, levelId: message.levelId || this.selection.levelId, editTarget: message.editTarget || this.selection.editTarget };
          await this.context.workspaceState.update('airtl.architecture.selection', this.selection);
          if (this.selected.objectId) await this.showDetail(this.selected.objectId, message.token);
          else if (this.selected.connectionId) await this.showConnectionDetail(this.selected.connectionId, message.token);
          break;
        }
        case 'selectObject':
          this.selected = normalizeSelected({ ...this.selected, ...(message.selection || {}), objectId: message.objectId, connectionId: null, connectionIds: [] });
          await this.context.workspaceState.update('airtl.architecture.selected', this.selected);
          await this.showDetail(message.objectId, message.token);
          break;
        case 'selectConnection':
          this.selected = normalizeSelected({ ...this.selected, ...(message.selection || {}), connectionId: message.connectionId, objectId: null, objectIds: [] });
          await this.context.workspaceState.update('airtl.architecture.selected', this.selected);
          await this.showConnectionDetail(message.connectionId, message.token);
          break;
        case 'hoverObject': {
          const detail = await this.call('get_detail', { objectId: message.objectId, selection: this.selection });
          this.post('hoverDetail', { detail, position: message.position, token: message.token, kind: 'object' });
          break;
        }
        case 'hoverConnection': {
          const detail = await this.call('get_connection_detail', { connectionId: message.connectionId, selection: this.selection });
          this.post('hoverDetail', { detail, position: message.position, token: message.token, kind: 'connection' });
          break;
        }
        case 'viewport':
          await this.persistViewport(message.levelId, message.viewport);
          break;
        case 'drillDown':
          if (this.output) this.output.appendLine(`[architecture] webview drillDown objectId=${message.objectId} from=${this.selection.levelId}`);
          this.selection = { ...this.selection, levelId: message.objectId };
          this.selected = { ...DEFAULT_OBJECT_SELECTION };
          await this.context.workspaceState.update('airtl.architecture.selection', this.selection);
          await this.refresh({ resetPaging: true });
          break;
        case 'back':
          this.selection = { ...this.selection, levelId: message.levelId };
          this.selected = { ...DEFAULT_OBJECT_SELECTION };
          await this.context.workspaceState.update('airtl.architecture.selection', this.selection);
          await this.refresh({ resetPaging: true });
          break;
        case 'loadMoreProjection':
          await this.loadMoreProjection(message.cursor || null);
          break;
        case 'moveObjects':
          await this.applyUserOperations((message.moves || []).map((move) => ({
            op: 'moveObject', id: move.objectId, x: move.x, y: move.y, width: move.width, height: move.height,
          })), 'move objects', message.expectedRevision);
          break;
        case 'editLabel':
          await this.applyUserOperations([{ op: 'setText', id: message.objectId, field: 'name', value: message.value }], 'edit label', message.expectedRevision);
          break;
        case 'editDescription':
          await this.applyUserOperations([{ op: 'setText', id: message.objectId, field: 'description', value: message.value }], 'edit description', message.expectedRevision);
          break;
        case 'createObject':
          await this.createObject(message);
          break;
        case 'createConnection':
          await this.applyUserOperations([{
            op: 'createConnection',
            source: message.source,
            target: message.target,
            kind: 'association',
            label: '',
            arrow: message.arrow || 'target',
            sourceEndpoint: message.sourceEndpoint,
            targetEndpoint: message.targetEndpoint,
          }], 'connect objects', message.expectedRevision);
          break;
        case 'reconnectConnection':
          await this.applyUserOperations([{
            op: 'reconnectConnection',
            id: message.connectionId,
            source: message.source,
            target: message.target,
            sourceEndpoint: message.sourceEndpoint,
            targetEndpoint: message.targetEndpoint,
          }], 'reconnect endpoint', message.expectedRevision);
          break;
        case 'setConnectionRoute':
          await this.applyUserOperations([{
            op: 'setConnectionRoute',
            id: message.connectionId,
            route: { mode: message.mode || (message.points?.length ? 'manual' : 'auto'), points: message.points || [] },
          }], 'adjust route', message.expectedRevision);
          break;
        case 'updateConnection':
          await this.applyUserOperations([{
            op: 'updateConnection',
            id: message.id,
            ...(message.patch || {}),
          }], 'edit connection', message.expectedRevision);
          break;
        case 'applyUserOperations':
          await this.applyUserOperations(message.operations || [], message.actionLabel || 'design edit', message.expectedRevision);
          break;
        case 'layoutLevel':
          await this.layoutLevel(message);
          break;
        case 'undo':
          {
            await this.call('undo', { actor: 'user' });
            await this.refresh({ detailObjectId: this.selected.objectId });
            this.post('status', {
              text: 'Undo complete. The last change was reverted.',
            });
          }
          break;
        case 'redo':
          {
            await this.call('redo', { actor: 'user' });
            await this.refresh({ detailObjectId: this.selected.objectId });
            this.post('status', {
              text: 'Redo complete. The last undone change was restored.',
            });
          }
          break;
        case 'newProposal': {
          const created = await this.call('create_proposal', { kind: message.kind, title: message.kind === 'idea' ? 'User idea' : 'Discussion proposal', origin: 'user' });
          this.selection = {
            ...this.selection,
            kinds: [...new Set([...this.selection.kinds, message.kind])],
            proposalIds: [created.proposal.id],
            editTarget: { kind: 'proposal', proposalId: created.proposal.id },
          };
          await this.refresh();
          break;
        }
        case 'confirmProposal': {
          const recordScoped = Array.isArray(message.objectIds) || Array.isArray(message.connectionIds);
          const params = { proposalId: message.proposalId, actor: 'user' };
          if (recordScoped) {
            params.objectIds = Array.isArray(message.objectIds) ? message.objectIds : [];
            params.connectionIds = Array.isArray(message.connectionIds) ? message.connectionIds : [];
          }
          let confirmed;
          if (recordScoped) {
            try {
              confirmed = await this.call('confirm_proposal', params);
            } catch (error) {
              // A failed record confirmation must keep the candidate context and
              // the user's checkboxes, and must not be reported as success.
              this.post('candidateConfirmFailed', {
                proposalId: message.proposalId,
                message: String(error.message || error),
                code: error.code || 'CONFIRM_FAILED',
              });
              break;
            }
            const remaining = confirmed?.remainingRecords || {};
            const remainingObjects = Array.isArray(remaining.objectIds) ? remaining.objectIds : [];
            const remainingConnections = Array.isArray(remaining.connectionIds) ? remaining.connectionIds : [];
            const stillPending = remainingObjects.length + remainingConnections.length > 0;
            if (stillPending) {
              // Posted before candidateConfirmed so the workbench can report the
              // exact confirmed/remaining counts as the final status text.
              this.post('status', { text: 'Checked records moved to confirmed architecture; remaining records stay in this candidate.' });
            }
            this.post('candidateConfirmed', {
              proposalId: message.proposalId,
              confirmedObjectIds: Array.isArray(message.objectIds) ? message.objectIds : [],
              confirmedConnectionIds: Array.isArray(message.connectionIds) ? message.connectionIds : [],
              remainingObjectIds: remainingObjects,
              remainingConnectionIds: remainingConnections,
              frozenRevision: confirmed?.frozenRevision,
            });
            // The candidate keeps its remaining records; stay on it so the user
            // can review what is still unconfirmed.
            if (stillPending) {
              await this.refresh();
            } else {
              this.selection = { ...this.selection, editTarget: { kind: 'confirmed' }, proposalIds: [] };
              await this.refresh();
            }
            break;
          }
          confirmed = await this.call('confirm_proposal', params);
          this.selection = { ...this.selection, editTarget: { kind: 'confirmed' }, proposalIds: [] };
          await this.refresh();
          break;
        }
        case 'rejectProposal':
          await this.call('reject_proposal', { proposalId: message.proposalId, actor: 'user' });
          await this.refresh();
          break;
        case 'openDiff':
          await this.openDiff(message);
          break;
        case 'diffCheckpoint': {
          await this.emitDiff({
            left: { checkpointId: message.checkpointId },
            right: { kind: 'confirmed' },
            leftLabel: `Checkpoint ${message.checkpointId.slice(-8)}`,
            rightLabel: 'Current confirmed',
            selection: message.selection || this.selection,
          });
          break;
        }
        case 'restoreCheckpoint': {
          const restored = await this.call('restore_checkpoint', { checkpointId: message.checkpointId });
          const proposalId = restored?.proposal?.id || restored?.changeSetId || restored?.proposalId;
          if (!proposalId) throw new Error('Checkpoint restore did not return a discussion proposal ID.');
          this.selection = {
            ...this.selection,
            kinds: [...new Set([...this.selection.kinds, 'discussion'])],
            proposalIds: [proposalId],
            editTarget: { kind: 'proposal', proposalId },
          };
          await this.context.workspaceState.update('airtl.architecture.selection', this.selection);
          await this.refresh();
          this.post('status', { text: 'Checkpoint restored as a discussion proposal. It is not confirmed.' });
          break;
        }
        case 'openImplementation':
          await this.openLinkedSource(message.objectId, message.linkId || null);
          break;
        case 'listSourceNodes':
          await this.requestSourceNodes(message.objectId, message);
          this.post('status', { text: 'Discovered source-tree nodes for the current source project; select a stable node ID to link.' });
          break;
        case 'linkSourceNode':
          await this.linkSourceNode(message.objectId, message.nodeId, message.targetKind || null, message);
          break;
        case 'openSourceNode': {
          const node = await this.call('get_source_node', { nodeId: message.nodeId });
          await this.openSourceLocation(node.file, node.line);
          break;
        }
        case 'unlinkSourceLink':
          await this.unlinkSourceLink(message.linkId);
          break;
        case 'linkActiveSource':
          // Legacy implementation names are not converted into RTL links.  The
          // source-tree picker uses the current source project's stable node
          // IDs and writes only through the existing candidate-diff path.
          await this.requestSourceNodes(message.objectId, { limit: 50 });
          this.post('status', { text: 'Select an RTL node from the current source tree; name-based linking is disabled.' });
          break;
        case 'takeover':
          // Explicit user takeover remains authoritative. It revokes the AI
          // lease and, when a DSH turn for this Session is still running, asks
          // the same visible Session to cancel that turn. It never starts a
          // second Host or a competing writer.
          await this.call('takeover', { reason: message.reason || 'user takeover' });
          await this.refresh();
          await this.cancelDshTurnForTakeover();
          this.post('status', { text: 'User owns the write lock again. AI tokens issued earlier are stale.' });
          break;
        case 'askAI':
          await this.runAI(message.prompt, message.context || {});
          break;
        case 'getImpact': {
          const impact = await this.call('get_impact', message.impactId || message.changeSetId
            ? { impactId: message.impactId, changeSetId: message.changeSetId }
            : {});
          this.post('impact', impact);
          break;
        }
        case 'listComplianceChecks': {
          const checks = await this.call('list_compliance_checks', message.moduleId || message.status
            ? { moduleId: message.moduleId, status: message.status }
            : {});
          this.post('compliance', checks);
          break;
        }
        case 'runComplianceCheck': {
          const check = await this.call('run_compliance_check', message.check || {});
          this.post('compliance', check);
          break;
        }
        case 'resolveComplianceReview': {
          const check = await this.call('resolve_compliance_review', { checkId: message.checkId, action: message.action, note: message.note });
          this.post('compliance', { check });
          break;
        }
        case 'inspectExternalChange':
          this.post('externalChange', await this.call('inspect_external_change', {}));
          break;
        case 'requestExternalRecovery': {
          const choice = message.choice === 'old' || message.choice === 'new' ? message.choice : null;
          if (!choice) throw new Error('Choose either the exact saved version or the exact replacement pair.');
          const action = choice === 'old' ? 'Restore saved version' : 'Load replacement version';
          const description = choice === 'old'
            ? 'Restore this session’s exact saved version? The replacement bytes will be preserved in recovery storage.'
            : 'Load the exact replacement pair? Airtl will first preserve this session’s unsaved state in recovery storage.';
          const confirmed = await this.vscode.window.showWarningMessage(
            description,
            { modal: true, detail: 'Airtl verifies the saved and current hashes before changing the active design.' },
            action,
          );
          if (confirmed !== action) {
            this.post('status', { text: 'External replacement recovery cancelled; no files were changed.' });
            break;
          }
          const recovered = await this.call('recover_external_change', {
            choice,
            expectedOldHash: message.expectedOldHash,
            expectedNewHash: message.expectedNewHash,
          });
          this.post('externalChange', recovered);
          await this.refresh({ resetPaging: true });
          break;
        }
        default:
          break;
      }
    } catch (error) {
      this.post('error', { message: String(error.message || error) });
      // A rejected/stale/failed gesture must never leave the engine mirror
      // showing a connection that the design model does not have. Re-read the
      // authoritative projection and keep browsing state where possible.
      if (this.service) {
        try { await this.refresh(); } catch {}
      }
    }
  }

  expectedRevisionForTarget() {
    const target = this.selection.editTarget || { kind: 'confirmed' };
    const source = this.projection?.sources?.find((item) => target.proposalId ? item.key === target.proposalId : item.kind === 'confirmed');
    return source?.revisionId || this.projection?.sources?.[0]?.revisionId;
  }

  async applyUserOperations(operations, actionLabel, expectedRevision) {
    if (!operations.length) return;
    const deletedObjects = operations.filter((operation) => operation.op === 'deleteObject').map((operation) => operation.id);
    const deletedConnections = operations.filter((operation) => operation.op === 'deleteConnection').map((operation) => operation.id);
    // Mark before the call: a detail read already in flight may fail after the
    // delete commits, and must not surface as a red "does not exist" error.
    for (const id of deletedObjects) this.deletedObjectIds.add(id);
    for (const id of deletedConnections) this.deletedConnectionIds.add(id);
    const target = this.selection.editTarget?.proposalId
      ? { proposalId: this.selection.editTarget.proposalId }
      : { kind: 'confirmed' };
    let applied;
    try {
      applied = await this.call('apply_operations', {
        target,
        expectedRevision: expectedRevision || this.expectedRevisionForTarget(),
        operations,
        actor: 'user',
        actionLabel,
        // Direct manipulation supplies explicit coordinates and manual routes;
        // automatic layout is a separate, explicit transaction.
        autoLayout: false,
        requestId: `user-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      });
    } catch (error) {
      for (const id of deletedObjects) this.deletedObjectIds.delete(id);
      for (const id of deletedConnections) this.deletedConnectionIds.delete(id);
      throw error;
    }
    if (deletedObjects.length) {
      const removed = new Set(deletedObjects);
      const objectIds = this.selected.objectIds.filter((id) => !removed.has(id));
      this.selected = {
        ...this.selected,
        objectIds,
        objectId: removed.has(this.selected.objectId) ? (objectIds[0] || null) : this.selected.objectId,
      };
      if (!this.selected.objectId) this.selectedObjectId = null;
    }
    if (deletedConnections.length) {
      const removed = new Set(deletedConnections);
      const connectionIds = this.selected.connectionIds.filter((id) => !removed.has(id));
      this.selected = {
        ...this.selected,
        connectionIds,
        connectionId: removed.has(this.selected.connectionId) ? (connectionIds[0] || null) : this.selected.connectionId,
      };
      if (!this.selected.connectionId) this.selectedConnectionId = null;
    }
    if (applied?.impact) this.post('impact', { impact: applied.impact, transactionId: applied.transactionId || applied.changeSetId });
    await this.refresh({ detailObjectId: this.selected.objectId });
    return applied;
  }

  async layoutLevel(message) {
    if (this.layoutInFlight) return;
    this.layoutInFlight = true;
    const levelId = message.levelId || this.selection.levelId;
    this.post('layoutProgress', { active: true, levelId });
    try {
      const applied = await this.call('layout_level', {
        target: message.target || this.selection.editTarget || { kind: 'confirmed' },
        expectedRevision: message.expectedRevision || this.expectedRevisionForTarget(),
        levelId,
        direction: message.direction,
        actor: 'user',
        actionLabel: 'auto layout level',
      });
      await this.refresh({ detailObjectId: this.selected.objectId, awaitDetails: false });
      // A changed layout rewrote every position in this level, so the previous
      // viewport no longer frames the diagram. Ask the webview to re-fit instead
      // of leaving the user at a stale (often unreadable) zoom. The re-fit is
      // also safe for a no-op: it never invents a transaction.
      this.post('layoutApplied', { levelId, routingWarnings: Array.isArray(applied?.routingWarnings) ? applied.routingWarnings : [] });
      const routingWarnings = Array.isArray(applied?.routingWarnings) ? applied.routingWarnings : [];
      if (routingWarnings.length) {
        const examples = routingWarnings.slice(0, 5).map((item) => {
          const nodes = Array.isArray(item.collidingNodeIds) && item.collidingNodeIds.length
            ? `: ${item.collidingNodeIds.join(', ')}` : '';
          return `${item.id || '?'} (${item.status || 'unknown'}${nodes})`;
        }).join(', ');
        this.post('status', {
          kind: 'warn',
          text: `Layout completed; ${routingWarnings.length} connection(s) require route review: ${examples}${routingWarnings.length > 5 ? ', …' : ''}. Manual routes remain unchanged.`,
        });
        return;
      }
      // The native owner reports whether it actually committed a change set. Only
      // a changed layout is undoable; otherwise the geometry was already current
      // and History legitimately stays unchanged.
      if (applied && applied.changed === true) {
        this.post('status', {
          text: `Layout updated as one undoable transaction (${applied.transactionId || 'recorded'}); relationships were not changed.`,
        });
      } else {
        this.post('status', {
          text: 'Layout was already current; no new undoable transaction was created. Relationships were not changed.',
        });
      }
    } finally {
      this.layoutInFlight = false;
      this.post('layoutProgress', { active: false, levelId });
    }
  }

  async createObject(message) {
    const level = this.projectionPage?.counts?.children ?? this.projection?.tree?.length ?? 0;
    // A container shape is an explicit declaration that this node owns its own
    // child design. It is stored data, not a name/type preset, and it is what
    // lets a deliberately created empty container be opened.
    const childDesign = message.childDesign === true || message.shape === 'subsystem';
    const type = message.objectType || (message.shape === 'subsystem' ? 'subsystem' : 'component');
    const shape = message.shape || (type === 'subsystem' ? 'subsystem' : 'rectangle');
    const labels = { subsystem: 'Subsystem', ellipse: 'Ellipse', text: 'Text', rectangle: 'Rectangle' };
    const name = message.name || `${labels[shape] || 'Module'} ${level + 1}`;
    const applied = await this.applyUserOperations([{
      op: 'createObject',
      id: message.id || undefined,
      parentId: message.parentLevel || this.selection.levelId,
      type,
      name,
      shape,
      childDesign,
      description: message.description,
      requirement: message.requirement,
      constraints: Array.isArray(message.constraints) ? message.constraints : undefined,
      x: Number.isFinite(message.x) ? message.x : undefined,
      y: Number.isFinite(message.y) ? message.y : undefined,
      width: Number.isFinite(message.width) ? message.width : undefined,
      height: Number.isFinite(message.height) ? message.height : undefined,
    }], `create ${type}`, message.expectedRevision);
    // The new shape must be selected so it can be moved, resized, renamed or
    // deleted immediately without hunting for it on the canvas. `changedObjectIds`
    // also lists affected parents (e.g. the level the shape was created in) and
    // their order is not guaranteed, so the created record is the authoritative
    // identity and the changed list is only a fallback.
    const objectId = applied?.createdObjectIds?.[0] || applied?.changedObjectIds?.[0] || null;
    if (objectId) this.post('createdObject', { objectId, levelId: message.parentLevel || this.selection.levelId, name, shape });
  }

  async projectionForDiffRef(ref, selection) {
    if (!ref) ref = { kind: 'confirmed' };
    if (ref.checkpointId) {
      return this.call('checkpoint_projection', { checkpointId: ref.checkpointId, selection });
    }
    if (ref.proposalId) {
      const overview = await this.call('get_overview');
      const proposal = overview.proposals.find((item) => item.id === ref.proposalId);
      if (!proposal) throw new Error(`Proposal ${ref.proposalId} does not exist`);
      return this.call('get_projection', {
        selection: { ...selection, mode: 'single', kinds: [proposal.kind], proposalIds: [proposal.id] },
      });
    }
    if (ref.revisionId) {
      return this.call('get_projection', {
        selection: { ...selection, mode: 'single', kinds: ['confirmed'], proposalIds: [], base: true },
      });
    }
    return this.call('get_projection', { selection: { ...selection, mode: 'single', kinds: ['confirmed'], proposalIds: [], base: true } });
  }

  // A diff message carries its normalized refs so the webview can prove that
  // the record list it shows really belongs to the candidate currently selected.
  // Without this identity a list from candidate A can survive into candidate B
  // and confirm stale ids.
  normalizeDiffRef(ref) {
    if (!ref || typeof ref !== 'object') return { kind: 'confirmed' };
    if (ref.proposalId) return { proposalId: ref.proposalId };
    if (ref.checkpointId) return { checkpointId: ref.checkpointId };
    if (ref.revisionId) return { revisionId: ref.revisionId };
    return { kind: 'confirmed' };
  }

  async emitDiff({ left, right, leftLabel, rightLabel, selection }) {
    const selectionValue = selection || this.selection;
    const leftRef = this.normalizeDiffRef(left);
    const rightRef = this.normalizeDiffRef(right);
    const [diff, leftProjection, rightProjection] = await Promise.all([
      this.call('get_diff', { left, right }),
      this.projectionForDiffRef(left, selectionValue),
      this.projectionForDiffRef(right, selectionValue),
    ]);
    this.post('diff', {
      diff,
      leftProjection: leftProjection.diagram,
      rightProjection: rightProjection.diagram,
      leftLabel: leftLabel || 'Left',
      rightLabel: rightLabel || 'Right',
      leftRef,
      rightRef,
      rightProposalId: rightRef.proposalId || null,
    });
  }

  async openDiff(message) {
    await this.emitDiff({
      left: message.left,
      right: message.right,
      leftLabel: message.leftLabel,
      rightLabel: message.rightLabel,
      selection: message.selection || this.selection,
    });
  }
}

function normalizeSelected(selection) {
  const value = selection || {};
  const objectIds = [...new Set([...(Array.isArray(value.objectIds) ? value.objectIds : []), value.objectId].filter(Boolean))];
  const connectionIds = [...new Set([...(Array.isArray(value.connectionIds) ? value.connectionIds : []), value.connectionId].filter(Boolean))];
  return {
    objectIds,
    connectionIds,
    objectId: value.objectId || objectIds[0] || null,
    connectionId: value.connectionId || connectionIds[0] || null,
  };
}

function isMissingEntityError(error) {
  if (!error) return false;
  if (['OBJECT_MISSING', 'CONNECTION_MISSING', 'NOT_FOUND'].includes(error.code)) return true;
  return /does not exist|not found/i.test(String(error.message || ''));
}

function detailsWanted(detailObjectId, selected) {
  return Boolean(detailObjectId || selected?.objectId || selected?.connectionId);
}

function pruneSelected(selected, projection) {
  const value = normalizeSelected(selected);
  const objectIds = new Set((projection?.tree || []).map((item) => item.objectId));
  const diagram = projection?.diagram;
  const edges = diagram?.mode === 'side-by-side'
    ? [...(diagram.left?.edges || []), ...(diagram.right?.edges || [])]
    : diagram?.edges || [];
  const connectionIds = new Set(edges.map((edge) => edge.connectionId));
  const keptObjects = value.objectIds.filter((id) => objectIds.has(id));
  const keptConnections = value.connectionIds.filter((id) => connectionIds.has(id));
  return {
    objectIds: keptObjects,
    connectionIds: keptConnections,
    objectId: keptObjects.includes(value.objectId) ? value.objectId : keptObjects[0] || null,
    connectionId: keptConnections.includes(value.connectionId) ? value.connectionId : keptConnections[0] || null,
  };
}

function localizeForVscode(vscode, chinese, english) {
  if (vscode?.env && typeof vscode.env.language === 'string') {
    return /^zh(?:-|$)/i.test(vscode.env.language) ? chinese : (english || chinese);
  }
  try {
    return require('../core/l10n').t(chinese, english);
  } catch {
    return english || chinese;
  }
}

class ArchitectureSidebarProvider {
  constructor({ vscode, workspaceRoot, context = null, workflowProvider = null, dshTaskTree = null }) {
    this.vscode = vscode;
    this.workspaceRoot = workspaceRoot;
    this.context = context;
    this.workflowProvider = workflowProvider;
    this.dshTaskTree = dshTaskTree;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this._disposables = [];
    if (typeof workflowProvider?.onDidChangeTreeData === 'function') {
      const sub = workflowProvider.onDidChangeTreeData(() => this.refresh());
      if (sub && typeof sub.dispose === 'function') this._disposables.push(sub);
    }
    if (typeof dshTaskTree?.onDidChangeTreeData === 'function') {
      const sub = dshTaskTree.onDidChangeTreeData(() => this.refresh());
      if (sub && typeof sub.dispose === 'function') this._disposables.push(sub);
    }
  }

  _isComposite() {
    return Boolean(this.workflowProvider || this.dshTaskTree);
  }

  _t(chinese, english) {
    return localizeForVscode(this.vscode, chinese, english);
  }

  refresh() {
    this._onDidChangeTreeData.fire();
  }

  dispose() {
    for (const disposable of this._disposables.splice(0)) disposable?.dispose?.();
    this._onDidChangeTreeData?.dispose?.();
  }

  getTreeItem(element) {
    if (!element) return element;
    if (element.id === 'aiAssist.group.architecture' || element.id === 'aiAssist.group.dshTasks') return element;
    if (element.id === 'analyzeRtl' || element.contextValue === 'workflowItem.analyzeRtl') {
      return typeof this.workflowProvider?.getTreeItem === 'function' ? this.workflowProvider.getTreeItem(element) : element;
    }
    if (element.command?.command?.startsWith('airtl.architecture.')
      || (typeof element.contextValue === 'string' && element.contextValue.startsWith('aiAssistArchitecture.'))) {
      return element;
    }
    return typeof this.dshTaskTree?.getTreeItem === 'function' ? this.dshTaskTree.getTreeItem(element) : element;
  }

  _buildArchitectureItems({ localized = false } = {}) {
    const TreeItem = this.vscode.TreeItem;
    const ThemeIcon = this.vscode.ThemeIcon;
    const noneState = this.vscode.TreeItemCollapsibleState?.None ?? 0;
    const tr = (zh, en) => (localized ? this._t(zh, en) : en);
    if (!this.workspaceRoot) {
      const empty = new TreeItem(
        tr('先打开工作区文件夹以使用架构设计', 'Open a workspace folder before using Architecture Design'),
        noneState,
      );
      empty.contextValue = 'aiAssistArchitecture.noWorkspace';
      empty.command = { command: 'airtl.architecture.open', title: tr('打开架构设计', 'Open Architecture Design') };
      if (ThemeIcon) empty.iconPath = new ThemeIcon('info');
      return [empty];
    }
    const inspection = inspectProjectSelection(this.workspaceRoot, this.vscode, {
      workspaceState: this.context?.workspaceState,
    });
    const project = new TreeItem(
      inspection.project
        ? tr(`工程：${inspection.project.name}`, `Project: ${inspection.project.name}`)
        : tr('选择源工程', 'Select source project'),
      noneState,
    );
    project.description = inspection.ambiguous
      ? tr(`${inspection.candidates.length} 个 XPR 工程 — 请选择一个`, `${inspection.candidates.length} XPR project(s) — choose one`)
      : (inspection.project?.xpr ? path.basename(inspection.project.xpr) : path.basename(inspection.manager || 'architecture'));
    project.tooltip = inspection.ambiguous
      ? tr('存在多个 XPR 工程，扩展不会按目录顺序自动选择。', 'Multiple XPR projects are present. The extension will not choose by directory order.')
      : tr(`架构上下文：${inspection.manager || ''}`, `Architecture context: ${inspection.manager || ''}`);
    project.command = { command: 'airtl.architecture.selectProject', title: tr('选择源工程', 'Select Source Project') };
    if (ThemeIcon) project.iconPath = new ThemeIcon('project');
    const open = new TreeItem(tr('打开架构设计', 'Open Architecture Design'), noneState);
    open.description = tr('画布工作台', 'Canvas workbench');
    open.tooltip = tr('打开画布优先的 Airtl 架构设计工作台', 'Open the canvas-first Airtl architecture workbench');
    open.command = { command: 'airtl.architecture.open', title: tr('打开架构设计', 'Open Architecture Design') };
    if (ThemeIcon) open.iconPath = new ThemeIcon('layout');
    const reveal = new TreeItem(tr('定位设计文件', 'Reveal design files'), noneState);
    reveal.description = 'manifest · model · views';
    reveal.command = { command: 'airtl.architecture.revealFiles', title: tr('定位架构设计文件', 'Reveal Architecture Design Files') };
    if (ThemeIcon) reveal.iconPath = new ThemeIcon('folder-opened');
    return [project, open, reveal];
  }

  getChildren(element) {
    // Standalone architecture mode preserves the flat 3-leaf command list;
    // composite AI Assistance mode renders AI Analyze All RTL + Architecture
    // Design group + DSH Tasks subsystem without recursive self-enumeration.
    if (!this._isComposite()) {
      if (element) return [];
      return this._buildArchitectureItems({ localized: false });
    }
    if (!element) {
      const TreeItem = this.vscode.TreeItem;
      const ThemeIcon = this.vscode.ThemeIcon;
      const expandedState = this.vscode.TreeItemCollapsibleState?.Expanded ?? 2;
      const roots = [];
      if (typeof this.workflowProvider?.getAnalyzeRtlNode === 'function') {
        const analyzeNode = this.workflowProvider.getAnalyzeRtlNode();
        if (analyzeNode) roots.push(analyzeNode);
      }
      const archGroup = new TreeItem(this._t('架构设计', 'Architecture Design'), expandedState);
      archGroup.id = 'aiAssist.group.architecture';
      archGroup.contextValue = 'aiAssistGroup.architecture';
      if (ThemeIcon) archGroup.iconPath = new ThemeIcon('layers');
      roots.push(archGroup);
      if (this.dshTaskTree) {
        const dshGroup = new TreeItem(this._t('DSH 任务', 'DSH Tasks'), expandedState);
        dshGroup.id = 'aiAssist.group.dshTasks';
        dshGroup.contextValue = 'aiAssistGroup.dshTasks';
        if (ThemeIcon) dshGroup.iconPath = new ThemeIcon('tasklist');
        roots.push(dshGroup);
      }
      return roots;
    }
    if (element.id === 'aiAssist.group.architecture') {
      return this._buildArchitectureItems({ localized: true });
    }
    if (element.id === 'aiAssist.group.dshTasks') {
      return typeof this.dshTaskTree?.getChildren === 'function'
        ? this.dshTaskTree.getChildren()
        : [];
    }
    return [];
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function chooseTargetXpr(vscode, sourceXpr, mode) {
  const defaultPath = path.join(path.dirname(sourceXpr), `${path.basename(sourceXpr, path.extname(sourceXpr))}-${mode === 'copy' ? 'copy' : 'moved'}.xpr`);
  if (typeof vscode.window.showSaveDialog === 'function') {
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(defaultPath),
      saveLabel: mode === 'copy' ? 'Copy Paired Project' : 'Move Paired Project',
      filters: { 'Vivado project': ['xpr'] },
    });
    if (!uri || !uri.fsPath) return null;
    return uri.fsPath.toLowerCase().endsWith('.xpr') ? uri.fsPath : `${uri.fsPath}.xpr`;
  }
  if (typeof vscode.window.showInputBox === 'function') {
    const value = await vscode.window.showInputBox({
      prompt: 'Target XPR path (XPR, same-basename .airtl and airtldata are moved together)',
      value: defaultPath,
    });
    if (!value) return null;
    const resolved = path.isAbsolute(value) ? value : path.resolve(path.dirname(sourceXpr), value);
    return resolved.toLowerCase().endsWith('.xpr') ? resolved : `${resolved}.xpr`;
  }
  return null;
}

async function chooseNewProjectName(vscode, sourceXpr) {
  if (typeof vscode.window.showInputBox !== 'function') return null;
  const current = path.basename(sourceXpr, path.extname(sourceXpr));
  const value = await vscode.window.showInputBox({
    prompt: 'New XPR base name (the .airtl manager and airtldata scope follow)',
    value: `${current}-renamed`,
    validateInput: (input) => (/^[^\\/:*?"<>|]+$/.test(String(input || '').trim()) ? null : 'Enter a plain file name.'),
  });
  return value ? String(value).trim() : null;
}

function registerArchitecture({ context, vscode, output, workspaceRoot, dshRuntime = null, workflowProvider = null }) {
  const dshTaskTree = dshRuntime?.taskTree || null;
  if (!workspaceRoot) {
    context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.open', () => {
      vscode.window.showWarningMessage('Open a workspace folder before using Architecture Design.');
    }));
    if ((workflowProvider || dshTaskTree)
      && typeof vscode.window.registerTreeDataProvider === 'function'
      && vscode.EventEmitter && vscode.TreeItem) {
      const provider = new ArchitectureSidebarProvider({
        vscode,
        workspaceRoot: null,
        context,
        workflowProvider,
        dshTaskTree,
      });
      context.subscriptions.push(provider, vscode.window.registerTreeDataProvider('airtl.architecture.entry', provider));
    }
    return;
  }
  let provider = null;
  if (dshRuntime?.setArchitectureMcpContextProvider) {
    dshRuntime.setArchitectureMcpContextProvider((sessionId, scope = {}) => {
      const panel = ArchitecturePanel.current;
      if (!panel || panel.dshRuntime !== dshRuntime || !panel.ready || !panel.service || panel.service.readOnly ||
          panel.workspaceRoot !== workspaceRoot || !scope.workspaceDirectory ||
          !sameDirectory(panel.workspaceRoot, scope.workspaceDirectory) ||
          dshRuntime.projectBindings.getSelected()?.sessionId !== sessionId) return null;
      return { designDir: panel.designDir, serviceToken: panel.service.token };
    });
    context.subscriptions.push({ dispose: () => dshRuntime.setArchitectureMcpContextProvider(null) });
  }
  try {
    const recovery = recoverProjectOperations({ workspaceRoots: [workspaceRoot] });
    if (output) {
      for (const item of recovery.recovered) output.appendLine(`[architecture] project operation ${item.operationId}: ${item.outcome}`);
      for (const item of recovery.errors) output.appendLine(`[architecture] project operation ${item.operationId} recovery failed: ${item.code}: ${item.message}`);
    }
  } catch (error) {
    if (output) output.appendLine(`[architecture] project operation recovery error: ${String(error.stack || error)}`);
  }
  const open = () => ArchitecturePanel.createOrShow({ vscode, context, workspaceRoot, output, dshRuntime }).catch((error) => {
    vscode.window.showErrorMessage(`Architecture workbench: ${error.message || error}`);
  });
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.open', open));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.revealFiles', async () => {
    const inspection = inspectProjectSelection(workspaceRoot, vscode, { workspaceState: context.workspaceState });
    if (!inspection.manager) {
      vscode.window.showWarningMessage(inspection.error?.message || 'Select a source project first.');
      return;
    }
    const uri = vscode.Uri.file(dataDirectoryFor(inspection.manager));
    await vscode.commands.executeCommand('revealFileInOS', uri);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.selectProject', async () => {
    const projects = [...listXprProjects(workspaceRoot), ...listManagers(workspaceRoot)];
    const picked = await pickProject(vscode, workspaceRoot, projects);
    if (!picked) return;
    await context.workspaceState.update(PROJECT_STATE_KEY, projectSelection(picked));
    if (ArchitecturePanel.current) {
      await ArchitecturePanel.current.switchProject(picked.xpr || picked.manager);
    }
    if (provider) provider.refresh();
    vscode.window.showInformationMessage(`Architecture source project: ${picked.name}`);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.copyProject', async () => {
    const panel = ArchitecturePanel.current;
    if (!panel || !panel.project?.xpr) {
      vscode.window.showWarningMessage('Open an XPR-paired architecture project before copying it.');
      return;
    }
    const target = await chooseTargetXpr(vscode, panel.project.xpr, 'copy');
    if (!target) return;
    try {
      await panel.copyProject(target);
      vscode.window.showInformationMessage(`Copied the paired project to ${target}.`);
    } catch (error) {
      vscode.window.showErrorMessage(`Project copy failed: ${error.message || error}`);
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.moveProject', async () => {
    const panel = ArchitecturePanel.current;
    if (!panel || !panel.project?.xpr) {
      vscode.window.showWarningMessage('Open an XPR-paired architecture project before moving it.');
      return;
    }
    const target = await chooseTargetXpr(vscode, panel.project.xpr, 'move');
    if (!target) return;
    try {
      await panel.moveProject(target);
      vscode.window.showInformationMessage(`Moved the paired project to ${target}.`);
    } catch (error) {
      vscode.window.showErrorMessage(`Project move failed: ${error.message || error}`);
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.renameProject', async () => {
    const panel = ArchitecturePanel.current;
    if (!panel || !panel.project?.xpr) {
      vscode.window.showWarningMessage('Open an XPR-paired architecture project before renaming it.');
      return;
    }
    const name = await chooseNewProjectName(vscode, panel.project.xpr);
    if (!name) return;
    try {
      await panel.renameProject(name);
      vscode.window.showInformationMessage(`Renamed the paired project to ${name}.xpr.`);
    } catch (error) {
      vscode.window.showErrorMessage(`Project rename failed: ${error.message || error}`);
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.showProjectPairing', () => {
    const inspection = inspectWorkspacePairing(workspaceRoot);
    const broken = inspection.projects.filter((project) => !project.complete).length;
    const parts = [`${inspection.projects.length} XPR project(s), ${broken} incomplete pair(s)`];
    if (inspection.orphanManagers.length) parts.push(`${inspection.orphanManagers.length} .airtl manager(s) without a same-name XPR`);
    vscode.window.showInformationMessage(parts.join('; '));
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.openLinkedSource', async () => {
    const panel = ArchitecturePanel.current;
    const objectId = panel?.selected?.objectId;
    if (!panel || !objectId) {
      vscode.window.showInformationMessage('Select an architecture module before opening its RTL link.');
      return;
    }
    await panel.openLinkedSource(objectId);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.selectSourceNode', async () => {
    const panel = ArchitecturePanel.current;
    const objectId = panel?.selected?.objectId;
    if (!panel || !objectId) {
      vscode.window.showInformationMessage('Select an architecture module before searching the source tree.');
      return;
    }
    await panel.requestSourceNodes(objectId);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.revealLinkedModule', async (treeItem) => {
    const node = treeItem?.cell || treeItem;
    if (!node?.nodeId) {
      vscode.window.showInformationMessage('The selected RTL tree row has no stable source node ID.');
      return;
    }
    const panel = ArchitecturePanel.current || await open();
    if (!panel) return;
    await panel.bootstrapPromise;
    if (!panel.service) {
      vscode.window.showInformationMessage('Architecture Design is not ready for source-link lookup.');
      return;
    }
    await panel.revealLinkedModuleFromSourceNode(String(node.nodeId));
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.architecture.showProjectStatus', () => {
    const inspection = inspectProjectSelection(workspaceRoot, vscode, { workspaceState: context.workspaceState });
    const message = inspection.ambiguous
      ? `${inspection.candidates.length} XPR projects are present; select one explicitly.`
      : `Architecture project: ${inspection.project?.name || 'none'} (${inspection.manager || 'no manager'})`;
    vscode.window.showInformationMessage(message);
  }));
  if (typeof vscode.window.registerTreeDataProvider === 'function' && vscode.EventEmitter && vscode.TreeItem) {
    provider = new ArchitectureSidebarProvider({
      vscode,
      workspaceRoot,
      context,
      workflowProvider,
      dshTaskTree,
    });
    context.subscriptions.push(provider, vscode.window.registerTreeDataProvider('airtl.architecture.entry', provider));
  }
}

module.exports = {
  ArchitecturePanel,
  registerArchitecture,
  designDirectory,
  resolveManagerPath,
  dataDirectoryFor,
  DEFAULT_SELECTION,
  ArchitectureSidebarProvider,
  PROJECT_STATE_KEY,
  listXprProjects,
  listManagers,
  managerForXpr,
  projectForManager,
  projectSelection,
  inspectProjectSelection,
  inspectWorkspacePairing,
  pickProject,
};
