'use strict';
// extension/hdl/analysisCoordinator.js
//
// Orchestrates VHDL analysis across editor typing and project elaboration.
//
// Guarantees:
//   * editor typing is debounced and latest-only per document; it analyzes the
//     active document plus minimum dependency context and never triggers graph
//     layout, hierarchy or Block Design refresh;
//   * project elaboration captures one context, dispatches VHDL to the worker
//     (C/C++) and SV to the existing Slang path, validates each result, merges
//     only after revision checks, and publishes through the native fact store;
//   * stale responses are discarded by generation/digest/document version;
//   * when one frontend fails, the other's valid facts still publish and the
//     failed scope stays explicitly incomplete.

const { performance } = require('perf_hooks');
const { pathKey } = require('../../core/pathKey');
const { validateFacts, buildSnapshot, semanticView, slangFrontendResult } = require('../vhdl/vhdlFactAdapter');

class PathKeyMap extends Map {
  _key(k) { return typeof k === 'string' && k ? pathKey(k) : k; }
  get(k) { return super.get(this._key(k)); }
  has(k) { return super.has(this._key(k)); }
  set(k, v) { return super.set(this._key(k), v); }
  delete(k) { return super.delete(this._key(k)); }
}

class HdlAnalysisCoordinator {
  constructor({ client, native, contextFactory, output, getProjectState, isEnabled,
    projectFor, limits = {} } = {}) {
    this.isEnabled = typeof isEnabled === 'function' ? isEnabled : () => true;
    if (!client) throw new TypeError('A VHDL frontend client is required');
    this.client = client;
    this.native = native;              // function returning the native Airtl API
    this.contextFactory = contextFactory; // (project, target) -> captured context
    this.output = output || null;
    this.getProjectState = getProjectState || (() => null);
    this.projectFor = projectFor || (() => null);
    this.ioLimitMs = Number.isFinite(limits.ioLimitMs) ? limits.ioLimitMs : 15000;
    this.totalLimitMs = Number.isFinite(limits.totalLimitMs) ? limits.totalLimitMs : 50000;
    this.editorDebounceMs = Number.isFinite(limits.editorDebounceMs) ? limits.editorDebounceMs : 350;
    this.editorQueue = new PathKeyMap();   // pathKey -> { document, version, timer, token }
    this.editorIndexes = new PathKeyMap(); // pathKey -> semantic view
    this.inFlightOverlays = new Map();     // overlayKey -> Promise<semanticView>
    this.projectToken = 0;
    this.disposed = false;
    this.documentChangeHandlers = [];
    this.documentOverrides = new Map();
    this.editorViewListeners = new Set();
    this.projectPublishedListeners = new Set();
    this.published = null;
  }

  onEditorView(listener) {
    if (typeof listener !== 'function') return { dispose() {} };
    this.editorViewListeners.add(listener);
    return { dispose: () => this.editorViewListeners.delete(listener) };
  }

  onProjectPublished(listener) {
    if (typeof listener !== 'function') return { dispose() {} };
    this.projectPublishedListeners.add(listener);
    return { dispose: () => this.projectPublishedListeners.delete(listener) };
  }

  _emitEditorView(document, view) {
    for (const listener of [...this.editorViewListeners]) {
      try { listener(document, view); } catch (_) {}
    }
  }

  _emitProjectPublished(info) {
    for (const listener of [...this.projectPublishedListeners]) {
      try { listener(info); } catch (_) {}
    }
  }

  async disposeClient() {
    if (this._clientDisposed) return null;
    this._clientDisposed = true;
    return this.client.dispose();
  }

  dispose() {
    this.disposed = true;
    ++this.projectToken;
    for (const entry of this.editorQueue.values()) if (entry.timer) clearTimeout(entry.timer);
    this.editorQueue.clear();
    this.editorIndexes.clear();
    this.inFlightOverlays.clear();
    return this.client.dispose();
  }

  invalidate(paths, reason) {
    if (reason === 'project-switch' || reason === 'library-change') {
      ++this.projectToken;
      this.editorIndexes.clear();
      this.inFlightOverlays.clear();
      for (const entry of this.editorQueue.values()) if (entry.timer) clearTimeout(entry.timer);
      this.editorQueue.clear();
      return;
    }
    // edit: the editor semantic index only. save: dependent facts are dirty but
    // no UI rebuild happens here. close: also cancel any pending debounce timer.
    for (const file of paths || []) {
      if (!file) continue;
      const key = pathKey(file);
      if (reason === 'close') {
        const queued = this.editorQueue.get(key);
        if (queued && queued.timer) clearTimeout(queued.timer);
        this.editorQueue.delete(key);
      }
      this.editorIndexes.delete(key);
    }
  }

  async disposeProject(projectGeneration) {
    ++this.projectToken;
    for (const entry of this.editorQueue.values()) if (entry.timer) clearTimeout(entry.timer);
    this.editorQueue.clear();
    this.editorIndexes.clear();
    this.inFlightOverlays.clear();
    this.published = null;
    void projectGeneration;
    if (this.client && typeof this.client.cancel === 'function') {
      await this.client.cancel('');
    }
  }

  // ── editor analysis ───────────────────────────────────────────────
  async analyzeEditorDocument(document, options = {}) {
    if (this.disposed || !document || document.isClosed) return null;
    if (!this.isEnabled()) {
      return { status: 'unavailable', completeness: 'unavailable',
        reason: 'VHDL analysis is disabled by configuration', declarations: [], references: [],
        diagnostics: [] };
    }
    const file = document.uri.fsPath;
    const fileKey = pathKey(file);
    const version = document.version;
    const project = this.getProjectState() || this.projectFor();
    if (!project || !project.proj) {
      return { status: 'unavailable', completeness: 'unavailable',
        reason: 'no active project context', declarations: [], references: [],
        diagnostics: [] };
    }
    const generation = (project && project.generation) || 1;

    // Saved state: reuse published project facts semantic index if available
    if (!document.isDirty && this.published && this.published.snapshot) {
      const inPublishedContext = (this.published.context?.sourceUnits || []).some(u =>
        (u && u.pathKey ? u.pathKey : (u && u.path ? pathKey(u.path) : '')) === fileKey
      );
      const pubGen = this.published.context && this.published.context.projectGeneration;
      const pubDigest = this.published.context && this.published.context.contextDigest !== undefined
        ? this.published.context.contextDigest
        : (this.published.snapshot ? this.published.snapshot.contextDigest : undefined);
      const pubHandle = this.published.graphHandle;
      const currentHandle = project.graph && project.graph.handle;
      if (inPublishedContext && pubGen === generation && (!pubHandle || !currentHandle || pubHandle === currentHandle)) {
        const cached = this.editorIndexes.get(fileKey);
        if (cached && cached.projectGeneration === pubGen && cached.contextDigest === pubDigest) {
          this._emitEditorView(document, cached);
          return cached;
        }
        try {
          const view = semanticView(this.published.snapshot, file, this.published.context);
          if (view) {
            this.editorIndexes.set(fileKey, view);
            this._emitEditorView(document, view);
            return view;
          }
        } catch (_) {}
      }
    }

    if (!this.client.available()) {
      return { status: 'unavailable', completeness: 'unavailable',
        reason: 'AIRTL_VHDL_FRONTEND_NOT_FOUND', declarations: [], references: [],
        diagnostics: [] };
    }

    const overlayKey = `${project.proj.srcKey || project.proj.name || ''}:${generation}:${fileKey}:${version}`;
    if (this.inFlightOverlays.has(overlayKey)) {
      return await this.inFlightOverlays.get(overlayKey);
    }

    const requestToken = this.projectToken;

    const task = (async () => {
      const context = this.contextFactory(project.proj, 'editor', {
        document, overlay: { path: file, text: document.getText(), editorVersion: version },
        projectGeneration: generation,
      });
      const requestedProjectId = context.projectId;
      const started = performance.now();
      const response = await this.client.analyze({
        projectId: context.projectId,
        projectGeneration: context.projectGeneration,
        contextDigest: context.contextDigest,
        target: 'editor',
        compilationUnits: vhdlUnits(context),
        roots: [],
        overlays: context.overlays,
        options: { includeProcesses: false, includeReferences: true, includeConnections: false },
      });
      if (this.disposed || version !== document.version || document.isClosed) return null;
      if (this.projectToken !== requestToken) return null;
      const current = this.getProjectState() || this.projectFor();
      if (!current || !current.proj) return null;
      if ((current.generation || 1) !== context.projectGeneration) return null;
      const currentProjectId = current.proj.projectId || current.proj.srcKey || current.proj.name || '';
      if (currentProjectId !== requestedProjectId) return null;

      const view = semanticView(response, file, context);
      const elapsed = performance.now() - started;
      if (elapsed > this.totalLimitMs) {
        const error = new Error(`VHDL editor analysis exceeded ${this.totalLimitMs} ms`);
        error.code = 'AIRTL_FRONTEND_TIMEOUT';
        throw error;
      }
      this.editorIndexes.set(fileKey, view);
      this._emitEditorView(document, view);
      return view;
    })();

    this.inFlightOverlays.set(overlayKey, task);
    try {
      return await task;
    } finally {
      if (this.inFlightOverlays.get(overlayKey) === task) {
        this.inFlightOverlays.delete(overlayKey);
      }
    }
  }

  // Debounced, latest-only scheduling for editor updates.
  onDocumentChanged(document) {
    if (this.disposed || !document || !document.uri) return;
    const file = document.uri.fsPath;
    if (!file) return;
    const fileKey = pathKey(file);
    const existing = this.editorQueue.get(fileKey);
    if (existing && existing.timer) clearTimeout(existing.timer);
    const token = (existing && existing.token ? existing.token : 0) + 1;
    const entry = { document, version: document.version, token, timer: null };
    entry.timer = setTimeout(() => {
      this.editorQueue.delete(fileKey);
      this.analyzeEditorDocument(document).catch(error => {
        if (this.output) this.output.appendLine(`[vhdl-editor] ${file}: ${error.message}`);
      });
    }, this.editorDebounceMs);
    this.editorQueue.set(fileKey, entry);
  }

  onDocumentSaved(document) {
    if (!document || !document.uri) return;
    const file = document.uri.fsPath;
    if (!file) return;
    const fileKey = pathKey(file);
    const queued = this.editorQueue.get(fileKey);
    if (queued && queued.timer) clearTimeout(queued.timer);
    this.editorQueue.delete(fileKey);
    this.editorIndexes.delete(fileKey);
  }

  // ── project elaboration / publication ────────────────────────────
  async elaborateProject(context, options = {}) {
    if (this.disposed) return { status: 'failed', reason: 'coordinator disposed' };
    if (!context) return { status: 'failed', reason: 'captured context is required' };
    const project = options.graph ? { graph: options.graph, proj: options.proj }
      : this.getProjectState();
    if (!project || !project.graph) return { status: 'unavailable', reason: 'no active project graph' };
    const graph = project.graph;
    const token = ++this.projectToken;
    const started = performance.now();
    const results = [];
    const failures = [];

    const isCurrent = () => {
      if (token !== this.projectToken || this.disposed) return false;
      if (typeof options.isTokenValid === 'function' && !options.isTokenValid()) return false;
      if (graph.disposed) return false;
      if (!options.graph && this.getProjectState()) {
        const current = this.getProjectState().graph;
        if (current && current.handle !== graph.handle) return false;
      }
      return true;
    };

    const vhdl = vhdlUnits(context);
    if (vhdl.length) {
      if (!this.client.available()) {
        failures.push({ frontend: 'airtl-vhdl-cpp', code: 'AIRTL_VHDL_FRONTEND_NOT_FOUND',
          message: 'VHDL frontend worker is not present' });
        results.push(unavailableVhdlResult('AIRTL_VHDL_FRONTEND_NOT_FOUND'));
      } else {
        try {
          const response = await this.client.elaborate({
            projectId: context.projectId,
            projectGeneration: context.projectGeneration,
            contextDigest: context.contextDigest,
            target: context.target || 'design',
            compilationUnits: vhdl,
            roots: context.roots || [],
            overlays: context.overlays || [],
            options: { includeProcesses: true, includeReferences: true, includeConnections: true },
          });
          if (!isCurrent()) return { status: 'stale' };
          const validated = validateFacts(response, context);
          results.push({
            language: 'vhdl', frontend: response.frontend.name,
            frontendVersion: response.frontend.version, frontendBuild: response.frontend.build,
            status: response.status, hierarchyUsable: response.hierarchyUsable,
            analysisComplete: response.analysisComplete, facts: validated.facts,
            incomplete: response.incomplete, diagnostics: response.diagnostics,
          });
        } catch (error) {
          failures.push({ frontend: 'airtl-vhdl-cpp', code: error.code || 'AIRTL_VHDL_ANALYSIS_PARTIAL',
            message: error.message });
          results.push(partialVhdlFailureResult(error));
        }
      }
    }
    const handleInt = typeof graph.handle === 'number' ? graph.handle
      : Number.isFinite(graph.handle) ? Number(graph.handle) : NaN;

    // SV facts come from the existing Slang publication or live native Slang elaboration.
    // This coordinator never re-parses SV and never changes Slang semantics.
    let slang = options.slangResult;
    // Reject non-elaboration hierarchy tree objects (e.g. gp.hierarchyFor output)
    // that lack definitions/units/instances so SV facts are never silently emptied.
    if (slang && !Array.isArray(slang.definitions) && !Array.isArray(slang.units) && !Array.isArray(slang.instances)) {
      slang = null;
    }
    if (!slang && this.native && typeof this.native === 'function' && Number.isInteger(handleInt) && handleInt > 0) {
      try {
        const nat = this.native();
        if (nat && (typeof nat.graphSlangElaborationAsync === 'function' || typeof nat.graphSlangElaboration === 'function')) {
          const hasSv = (context.sourceUnits || []).some(u => !/\.(vhd|vhdl)$/i.test(u.path)) ||
                        (context.compilationUnits || []).some(u => u.language !== 'vhdl');
          if (hasSv) {
            slang = await callNative(nat, 'graphSlangElaboration', handleInt);
            if (!isCurrent()) return { status: 'stale' };
          }
        }
      } catch (_) {}
    }
    if (slang) results.push(slangFrontendResult(slang));

    if (!isCurrent()) return { status: 'stale' };
    const elapsed = performance.now() - started;
    const snapshot = buildSnapshot(context, results, { graphRevision: 1 });
    let applied;
    try {
      const native = this.native();
      // Native addon bindings require an integer handle; a wrapper object or
      // string would be rejected before any validation runs.
      if (!Number.isInteger(handleInt) || handleInt < 1) {
        throw new Error(`invalid graph handle for HDL facts: ${JSON.stringify(graph.handle)}`);
      }
      await callNative(native, 'graphSetHdlContext', handleInt, {
        projectGeneration: context.projectGeneration,
        contextDigest: context.contextDigest,
        sources: (context.sourceUnits || []).map(unit => unit.path),
      });
      if (!isCurrent()) return { status: 'stale' };
      applied = await callNative(native, 'graphApplyHdlFacts', handleInt, JSON.stringify(snapshot));
      if (!isCurrent()) return { status: 'stale' };
    } catch (error) {
      return { status: 'failed', reason: error.message, failures };
    }
    if (!applied || !applied.accepted) {
      return { status: applied && applied.stale ? 'stale' : 'failed',
        reason: (applied && applied.diagnostics && applied.diagnostics.join('; ')) || 'snapshot rejected',
        failures, elapsedMs: elapsed };
    }
    this.published = { context, snapshot, graphRevision: applied.graphRevision,
      graphHandle: handleInt, projectGeneration: context.projectGeneration,
      incompleteScopes: applied.incompleteScopes, elapsedMs: elapsed };
    this.editorIndexes.clear();
    this._emitProjectPublished(this.published);
    // Root instance identity of the published hierarchy (null when no root
    // fact exists). Callers use it to query the same snapshot.
    const rootInstanceId = (() => {
      for (const result of results) {
        for (const instance of (result.facts && result.facts.instances) || []) {
          if (instance && !instance.parentId) return instance.id;
        }
      }
      return '';
    })();
    return {
      status: results.some(result => result.status === 'failed' || result.status === 'partial')
        ? 'partial' : 'ok',
      graphRevision: applied.graphRevision,
      incompleteScopes: applied.incompleteScopes,
      rootInstanceId,
      failures, elapsedMs: elapsed,
    };
  }
}

function vhdlUnits(context) {
  return (context.compilationUnits || []).filter(unit => unit.language === 'vhdl').map(unit => ({
    id: unit.id,
    logicalLibrary: unit.logicalLibrary,
    librarySearchPaths: unit.librarySearchPaths || [],
    standard: unit.standard || '08',
    files: unit.files.map(file => {
      const unitRecord = (context.sourceUnits || []).find(item => item.path === file);
      return { path: file, revision: unitRecord ? unitRecord.revision : '' };
    }),
  }));
}

function emptyFacts() {
  return { designUnits: [], types: [], symbols: [], references: [], instances: [], ports: [],
    associations: [], expressions: [], assignments: [], processes: [], generates: [],
    dependencies: [], connections: [] };
}

function unavailableVhdlResult(code) {
  return {
    language: 'vhdl', frontend: 'airtl-vhdl-cpp', frontendVersion: '', frontendBuild: '',
    status: 'failed', hierarchyUsable: false, analysisComplete: false,
    facts: emptyFacts(),
    incomplete: [{ scopeId: 'project', factGroup: 'all', reason: code }],
    diagnostics: [{ severity: 'error', code, message: 'VHDL frontend is unavailable' }],
  };
}

function partialVhdlFailureResult(error) {
  const code = error && error.code ? error.code : 'AIRTL_VHDL_ANALYSIS_PARTIAL';
  return {
    language: 'vhdl', frontend: 'airtl-vhdl-cpp', frontendVersion: '', frontendBuild: '',
    status: 'failed', hierarchyUsable: false, analysisComplete: false,
    facts: emptyFacts(),
    incomplete: [{ scopeId: 'project', factGroup: 'all', reason: code }],
    diagnostics: [{ severity: 'error', code, message: error ? error.message : 'VHDL analysis failed' }],
  };
}

async function callNative(nat, method, ...args) {
  const asyncName = method + 'Async';
  if (nat && typeof nat[asyncName] === 'function') return nat[asyncName](...args);
  if (nat && typeof nat[method] === 'function') return nat[method](...args);
  throw new Error(`Native method ${method} is unavailable`);
}

module.exports = { HdlAnalysisCoordinator, vhdlUnits, emptyFacts };
