'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { NativeDesign } = require('./native');
const { runLayoutWorker } = require('./layoutWorkerClient');
const { readDshSession, readDshEvents } = require('./conversation');
const { ensureDir, atomicWriteJson, nowIso, safeFilePart } = require('./util');

/**
 * RPC adapter for the service and workbench.
 *
 * Every write below goes through NativeDesign.  The adapter only maps stable
 * IDs and response envelopes; it never keeps a mutable fallback copy of the
 * design.  Derived projection objects are rebuilt from the native result on
 * each call.
 */

function resolveManagerPath({ managerPath, dir } = {}) {
  if (managerPath) return path.resolve(managerPath);
  if (dir && path.extname(dir).toLowerCase() === '.airtl') return path.resolve(dir);
  if (dir) return path.resolve(dir, 'design.airtl');
  const error = new Error('A .airtl manager path is required');
  error.code = 'INVALID_ARGUMENT';
  throw error;
}

class NativeCheckpoint {
  constructor({ dataRoot, managerPath, gitBin = 'git' }) {
    this.dataRoot = dataRoot;
    this.managerPath = managerPath;
    this.gitBin = gitBin;
    this.historyDir = path.join(dataRoot, 'history', 'checkpoints');
    this.indexFile = path.join(this.historyDir, 'index.json');
  }

  ensureRepo() {
    ensureDir(this.historyDir);
    if (!fs.existsSync(path.join(this.historyDir, '.git'))) {
      this.git(['init', '--quiet']);
      this.git(['config', 'user.name', 'Airtl Architecture']);
      this.git(['config', 'user.email', 'airtl-architecture@local']);
    }
  }

  git(args) {
    return execFileSync(this.gitBin, args, {
      cwd: this.historyDir,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  list() {
    try {
      const value = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      return Array.isArray(value) ? value : [];
    } catch (error) {
      if (error && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  capture({ kind, taskId, revisionId, proposalId = null, reason = '' }) {
    if (!['input', 'output'].includes(kind)) {
      const error = new Error(`Unknown checkpoint kind ${kind}`);
      error.code = 'INVALID_CHECKPOINT_KIND';
      throw error;
    }
    if (!taskId) {
      const error = new Error('A checkpoint requires a taskId');
      error.code = 'TASK_ID_REQUIRED';
      throw error;
    }
    this.ensureRepo();
    const checkpointId = `cp_${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const directory = path.join(this.historyDir, 'checkpoints', safeFilePart(checkpointId));
    ensureDir(directory);
    const dataRoot = path.join(this.dataRoot);
    fs.copyFileSync(this.managerPath, path.join(directory, 'manager.airtl'));
    for (const file of ['frozen.json', 'diff.json']) {
      const source = path.join(dataRoot, file);
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(directory, file));
    }
    const rtlState = path.join(dataRoot, '.runtime', 'rtl-state.json');
    if (fs.existsSync(rtlState)) fs.copyFileSync(rtlState, path.join(directory, 'rtl-state.json'));
    const meta = {
      checkpointId,
      kind,
      taskId,
      revisionId,
      proposalId,
      createdAt: nowIso(),
      reason,
      historyDir: this.historyDir,
      directory,
    };
    atomicWriteJson(path.join(directory, 'meta.json'), meta);
    this.git(['add', '-A']);
    this.git(['commit', '--quiet', '--allow-empty', '-m', `architecture ${kind} checkpoint ${checkpointId}`]);
    const commitOid = this.git(['rev-parse', 'HEAD']);
    meta.commitOid = commitOid;
    const entries = this.list();
    entries.push(meta);
    atomicWriteJson(this.indexFile, entries);
    atomicWriteJson(path.join(directory, 'commit.json'), { checkpointId, commitOid, createdAt: meta.createdAt });
    return meta;
  }

  captureInput({ taskId, revisionId, proposalId = null, reason = 'handoff to AI' }) {
    return this.capture({ kind: 'input', taskId, revisionId, proposalId, reason });
  }

  captureOutput({ taskId, revisionId, proposalId = null, reason = 'AI candidate returned' }) {
    return this.capture({ kind: 'output', taskId, revisionId, proposalId, reason });
  }

  read(checkpointId) {
    const entry = this.list().find((item) => item.checkpointId === checkpointId);
    if (!entry) {
      const error = new Error(`Checkpoint ${checkpointId} not found`);
      error.code = 'CHECKPOINT_MISSING';
      throw error;
    }
    const directory = entry.directory;
    return {
      ...entry,
      meta: JSON.parse(fs.readFileSync(path.join(directory, 'meta.json'), 'utf8')),
      manager: JSON.parse(fs.readFileSync(path.join(directory, 'manager.airtl'), 'utf8')),
      frozen: JSON.parse(fs.readFileSync(path.join(directory, 'frozen.json'), 'utf8')),
      diff: fs.existsSync(path.join(directory, 'diff.json'))
        ? JSON.parse(fs.readFileSync(path.join(directory, 'diff.json'), 'utf8'))
        : null,
    };
  }
}

class NativeArchitectureEngine {
  constructor({ dir, managerPath, title = 'Untitled architecture', readOnly = false } = {}) {
    this.managerPath = resolveManagerPath({ managerPath, dir });
    this.native = new NativeDesign({ managerPath: this.managerPath, title, readOnly });
    this._syncDesign();
    this.checkpoints = new NativeCheckpoint({ dataRoot: this.native.status().dataRoot, managerPath: this.managerPath });
    this.conversation = {
      messagesFor: (params) => this.discussion(params || {}),
    };
  }

  _syncDesign() {
    const status = this.native.status();
    this.design = {
      schemaVersion: 1,
      designId: status.designId,
      headRevisionId: status.revision,
      frozenRevision: status.frozenRevision,
      diffRevision: status.diffRevision,
      rootModuleId: status.rootModuleId,
      managerPath: status.managerPath,
      dataRoot: status.dataRoot,
    };
    this.designDir = path.dirname(this.managerPath);
    return this.design;
  }

  close() {
    this.native.close();
  }

  get nativeAvailable() {
    return true;
  }

  _lock() {
    const lock = this.native.getLock();
    return {
      state: lock.state,
      writable: Boolean(lock.writable),
      holder: lock.holder,
      generation: lock.generation,
      taskId: lock.taskId,
      turnId: lock.turnId,
      readOnly: Boolean(lock.readOnly),
      externalModified: Boolean(lock.externalModified),
      ownerEpoch: lock.ownerEpoch,
      uiLockHeld: Boolean(lock.uiLockHeld),
    };
  }

  getLock() { return this._lock(); }

  overview() {
    const overview = this.native.overview();
    const status = this.native.status();
    const proposals = (overview.proposals || []).map((proposal) => ({
      ...proposal,
      reviewState: proposal.reviewState || 'pending',
      baseRevisionId: proposal.baseRevisionId || `f${overview.frozenRevision}`,
      headRevisionId: proposal.headRevisionId || status.revision,
    }));
    // The native owner is the single source of history depth. Normalise its
    // undoDepth/redoDepth once, at the boundary the workbench consumes, into
    // the `history` shape every overview already promises (the JavaScript
    // owner has always emitted history.actions/history.redo). The webview
    // must not have to know which owner produced the overview.
    const undoDepth = Number(overview.undoDepth) || 0;
    const redoDepth = Number(overview.redoDepth) || 0;
    const history = { actions: undoDepth, redo: redoDepth };
    return {
      ...overview,
      proposals,
      lock: this._lock(),
      design: this._syncDesign(),
      managerPath: status.managerPath,
      dataRoot: status.dataRoot,
      schemaVersion: 1,
      headRevisionId: overview.revision,
      objectCount: overview.objectCount || 0,
      connectionCount: overview.connectionCount || 0,
      counts: {
        proposals: proposals.length,
        undo: undoDepth,
        redo: redoDepth,
      },
      history,
    };
  }

  project(selection = {}) {
    let levelId = selection.levelId || this.design.rootModuleId;
    const proposalIds = Array.isArray(selection.proposalIds) ? selection.proposalIds : [];
    // Bounded pages apply to the single current-layer projection.  Overlay and
    // side-by-side compare two sources and keep the complete view; the
    // workbench only pages the normal current layer.
    const paged = !selection.mode || selection.mode === 'single';
    const request = { ...selection, levelId };
    if (!paged) {
      delete request.limit;
      delete request.cursor;
    }
    let projection;
    try {
      if (selection.mode === 'side-by-side') {
        const leftIds = selection.left ? [selection.left] : [];
        const rightIds = selection.right ? [selection.right] : proposalIds;
        const left = this.native.projectChangeSet({ proposalIds: leftIds, selection: { ...request, mode: 'single', levelId } });
        const right = this.native.projectChangeSet({ proposalIds: rightIds, selection: { ...request, mode: 'single', levelId } });
        projection = right;
        projection.diagram = { mode: 'side-by-side', left: left.diagram, right: right.diagram };
      } else if (proposalIds.length && !selection.base) {
        projection = this.native.projectChangeSet({
          proposalIds,
          selection: request,
        });
      } else if (selection.base) {
        // The formal confirmed view is the exact frozen baseline, not the
        // working state that may contain unconfirmed user or candidate edits.
        projection = this.native.projectChangeSet({ proposalIds: [], selection: request });
      } else {
        // A normal single/overlay view starts from confirmed plus user working
        // changes, but never absorbs another window's candidate revisions.
        projection = this.native.projectChangeSet({
          excludeProposals: true,
          selection: request,
        });
      }
    } catch (error) {
      // An old workspace may remember the legacy "subsystem_root" id.  It is
      // not a native stable id; fall back to the current root and let the
      // projection update the workbench browse state.
      if (error.code !== 'LEVEL_MISSING' || levelId === this.design.rootModuleId) throw error;
      levelId = this.design.rootModuleId;
      projection = this.native.projection({ selection: { ...request, levelId } });
    }
    projection.selection = {
      kinds: Array.isArray(selection.kinds) && selection.kinds.length ? selection.kinds : ['confirmed'],
      levelId,
      proposalIds: Array.isArray(selection.proposalIds) ? selection.proposalIds : [],
      mode: selection.mode || 'single',
      left: selection.left || null,
      right: selection.right || null,
      editTarget: selection.editTarget || { kind: 'confirmed' },
    };
    if (projection.selection.mode === 'overlay') {
      projection.diagram = {
        mode: 'overlay',
        nodes: projection.diagram.nodes.map((node) => ({ ...node, sourceKeys: [node.sourceKey], conflict: false })),
        edges: projection.diagram.edges.map((edge) => ({ ...edge, sourceKeys: [edge.sourceKey], conflict: false })),
      };
    } else if (projection.selection.mode === 'side-by-side') {
      projection.diagram = {
        mode: 'side-by-side',
        left: { ...projection.diagram, mode: 'single' },
        right: { ...projection.diagram, mode: 'single' },
      };
    }
    return projection;
  }

  hierarchy(selection = {}) {
    return this.native.hierarchy(selection.levelId ? selection : { ...selection, levelId: selection.levelId || this.design.rootModuleId });
  }

  detail(objectId, selection = {}) {
    const detail = this.native.detail(objectId);
    detail.selection = selection || {};
    return detail;
  }

  detailConnection(connectionId, selection = {}) {
    const detail = this.native.connectionDetail(connectionId);
    detail.selection = selection || {};
    return detail;
  }

  traceConnection(connectionId) {
    const detail = this.native.connectionDetail(connectionId);
    const decisions = detail.decisions || [];
    const discussions = detail.discussions || [];
    return {
      connection: detail.connection,
      revisionId: detail.sourceRevisions?.confirmed,
      historical: false,
      source: detail.sourceObject,
      target: detail.targetObject,
      decisions,
      evidence: discussions,
      evidenceMissing: decisions.length > 0 && discussions.length === 0,
    };
  }

  diff(left, right) {
    const toNativeRef = (ref) => {
      if (!ref) return { kind: 'confirmed' };
      // A checkpoint is a frozen snapshot captured at that handoff/return
      // boundary.  Compare the exact snapshot, never the current confirmed
      // baseline that merely happens to be loaded now.
      if (ref.checkpointId) {
        const checkpoint = this.checkpoints.read(ref.checkpointId);
        if (!checkpoint || !checkpoint.frozen) {
          const error = new Error(`Checkpoint ${ref.checkpointId} has no frozen snapshot`);
          error.code = 'CHECKPOINT_SNAPSHOT_MISSING';
          throw error;
        }
        return { snapshot: checkpoint.frozen, checkpointId: ref.checkpointId };
      }
      if (ref.snapshot && typeof ref.snapshot === 'object') return { snapshot: ref.snapshot };
      if (ref.proposalId) return { proposalId: ref.proposalId };
      if (ref.changeSetId) return { proposalId: ref.changeSetId };
      if (ref.kind === 'working') return { kind: 'working' };
      if (ref.kind) return { kind: ref.kind };
      if (ref.revisionId) return { kind: 'confirmed' };
      return { kind: 'confirmed' };
    };
    const result = this.native.diff({ left: toNativeRef(left), right: toNativeRef(right) });
    result.tree = result.tree || {};
    return result;
  }

  createProposal({ kind = 'idea', title, origin = 'user', targetModuleId = null } = {}) {
    const created = this.native.createChangeSet({
      proposalId: undefined,
      origin,
      title: title || (kind === 'discussion' ? 'Discussion proposal' : 'User idea'),
      targetModuleId: targetModuleId || this.design.rootModuleId,
    });
    const overview = this.overview();
    const proposal = overview.proposals.find((item) => item.id === created.proposal?.id)
      || overview.proposals.find((item) => item.label === title);
    return { proposal, revisionId: created.revisionId, overview };
  }

  applyOperations(params = {}) {
    const actor = params.actor || 'user';
    const expectedRevision = params.expectedRevision || this.native.status().revision;
    const target = params.target || { kind: 'confirmed' };
    const result = this.native.apply({
      target,
      expectedRevision,
      operations: params.operations || [],
      actor,
      taskId: params.taskId,
      actionLabel: params.actionLabel,
      requestId: params.requestId,
      editToken: params.editToken,
      generation: params.generation,
      autoLayout: false,
    });
    this._syncDesign();
    return { ...result, revisionId: result.revisionId || result.revision };
  }

  layoutLevel(params = {}) {
    const result = this.native.relayoutLevel({
      actor: params.actor || 'user',
      levelId: params.levelId || this.design.rootModuleId,
      target: params.target,
      expectedRevision: params.expectedRevision,
      direction: params.direction,
    });
    this._syncDesign();
    // The native owner is the only authority on whether relayout committed a
    // change set.  A no-op layout returns changed=false and no transaction, so
    // callers must be able to distinguish it from a recorded undoable layout
    // instead of inferring success from the response shape.
    const changed = result.changed === true;
    return {
      ...result,
      changed,
      transactionId: changed ? (result.transactionId || null) : null,
      levelId: params.levelId || this.design.rootModuleId,
      changedObjectIds: [],
    };
  }

  async layoutLevelAsync(params = {}, { signal } = {}) {
    const levelId = params.levelId || this.design.rootModuleId;
    const input = { actor: params.actor || 'user', levelId, target: params.target,
      expectedRevision: params.expectedRevision, direction: params.direction };
    const snapshot = this.native.prepareLayoutSnapshot(input);
    const computed = await runLayoutWorker(snapshot, { signal, nativePath: this.native.nativePath });
    if (signal?.aborted) {
      const error = new Error('Layout was cancelled'); error.code = 'LAYOUT_CANCELLED'; throw error;
    }
    const result = this.native.relayoutLevel({ ...input, expectedRevision: snapshot.revision, computed });
    this._syncDesign();
    return { ...result, changed: result.changed === true,
      transactionId: result.changed === true ? (result.transactionId || null) : null,
      levelId, changedObjectIds: [] };
  }

  undo(params = {}) {
    const result = this.native.undo({ actor: params.actor || 'user' });
    this._syncDesign();
    return result;
  }

  redo(params = {}) {
    const result = this.native.redo({ actor: params.actor || 'user' });
    this._syncDesign();
    return result;
  }

  confirmProposal({ proposalId, objectIds = null, connectionIds = null } = {}) {
    if (!proposalId) {
      const error = new Error('proposalId is required');
      error.code = 'INVALID_ARGUMENT';
      throw error;
    }
    const params = { changeSetIds: [proposalId] };
    // Record-scoped confirmation mirrors the native contract: only the named
    // records enter frozen, the rest stays in diff. Whole-set calls omit both.
    if (Array.isArray(objectIds) || Array.isArray(connectionIds)) {
      params.objectIds = objectIds || [];
      params.connectionIds = connectionIds || [];
    }
    const result = this.native.confirmChanges(params);
    this._syncDesign();
    return result;
  }

  rejectProposal({ proposalId } = {}) {
    const result = this.native.rejectChanges({ proposalId });
    this._syncDesign();
    return result;
  }

  beginHandoff(params = {}) {
    const result = this.native.beginHandoff(params);
    this._syncDesign();
    return { ...result, lock: this._lock() };
  }

  beginEdit(params = {}) {
    const result = this.native.beginEdit(params);
    this._syncDesign();
    return result;
  }

  finishAI(params = {}) {
    const result = this.native.finishEdit(params);
    this._syncDesign();
    if (result.ok === false) {
      const error = new Error(result.message || 'The AI turn has not delivered a receipt');
      error.code = result.code || 'TURN_DELIVERY_MISSING';
      error.details = result;
      throw error;
    }
    let checkpoint = null;
    let checkpointStatus = 'complete';
    let checkpointError = null;
    try {
      checkpoint = this.captureOutputCheckpoint({
        taskId: params.taskId,
        revisionId: result.revision,
        proposalId: params.proposalId || result.changeSetId || null,
      });
    } catch (error) {
      checkpointStatus = 'failed';
      checkpointError = String(error.message || error);
    }
    this._syncDesign();
    return {
      ...result,
      revision: this.design.headRevisionId,
      checkpoint,
      checkpointStatus,
      checkpointError,
      lock: this._lock(),
    };
  }

  finishAIControl(params = {}) {
    const result = this.native.finishAIControl(params);
    this._syncDesign();
    return result;
  }

  releaseToUser(params = {}) {
    const result = this.native.releaseToUser(params);
    this._syncDesign();
    return result;
  }

  takeover(params = {}) {
    const result = this.native.takeover(params);
    this._syncDesign();
    return result;
  }

  addDecision(input, auth = null) {
    const result = this.native.addDecision({
      ...input,
      actor: auth?.actor || input.actor || 'user',
      taskId: input.taskId || auth?.taskId,
      editToken: auth?.editToken || input.editToken,
      generation: auth?.generation ?? input.generation,
    });
    this._syncDesign();
    return result.decision;
  }

  decisionsFor(params = {}) { return this.native.decisions(params); }

  appendDiscussion(message) {
    const result = this.native.appendDiscussion(message);
    this._syncDesign();
    return { added: true, message: result.message };
  }

  importDshSession(file, options = {}) {
    const decoded = readDshSession(file, options);
    const existing = new Set((this.native.discussion({}) || []).map((message) => message.id));
    let added = 0;
    const messages = [];
    for (const message of decoded.messages) {
      if (!existing.has(message.id)) added += 1;
      const stored = this.native.appendDiscussion({
        ...message,
        links: [
          ...(options.links || []),
          ...(options.taskId ? [{ taskId: options.taskId }] : []),
          ...(options.proposalId ? [{ proposalId: options.proposalId }] : []),
        ],
      }).message;
      messages.push(stored);
    }
    if (options.taskId && messages.length) {
      const decisions = this.native.decisions({}) || [];
      const messageIds = messages.map((message) => message.id);
      const decisionIds = [];
      for (const decision of decisions) {
        if (decision.taskId !== options.taskId) continue;
        decisionIds.push(decision.id);
        for (const objectId of decision.objectIds || []) {
          this.native.linkDiscussion({ messageIds, link: { objectId, taskId: options.taskId } });
        }
        for (const connectionId of decision.connectionIds || []) {
          this.native.linkDiscussion({ messageIds, link: { connectionId, taskId: options.taskId } });
        }
      }
      if (decisionIds.length) this.native.markDecisionEvidence({ decisionIds, sessionId: decoded.sessionId });
    }
    this._syncDesign();
    const refreshed = new Map((this.native.discussion({}) || []).map((message) => [message.id, message]));
    const updatedMessages = messages.map((message) => refreshed.get(message.id) || message);
    return {
      sessionId: decoded.sessionId,
      records: decoded.records,
      malformed: decoded.malformed.length,
      added,
      messages: updatedMessages,
    };
  }

  importDshEvents(records, options = {}) {
    const decoded = readDshEvents(records, options);
    const existing = new Set((this.native.discussion({}) || []).map(message => message.id));
    let added = 0;
    const messages = [];
    for (const message of decoded.messages) {
      if (!existing.has(message.id)) added += 1;
      const stored = this.native.appendDiscussion({
        ...message,
        links: [
          ...(options.links || []),
          ...(options.taskId ? [{ taskId: options.taskId }] : []),
          ...(options.proposalId ? [{ proposalId: options.proposalId }] : []),
        ],
      }).message;
      messages.push(stored);
    }
    if (options.taskId && messages.length) {
      const decisions = this.native.decisions({}) || [];
      const messageIds = messages.map(message => message.id);
      const decisionIds = [];
      for (const decision of decisions) {
        if (decision.taskId !== options.taskId) continue;
        decisionIds.push(decision.id);
        for (const objectId of decision.objectIds || [])
          this.native.linkDiscussion({ messageIds, link: { objectId, taskId: options.taskId } });
        for (const connectionId of decision.connectionIds || [])
          this.native.linkDiscussion({ messageIds, link: { connectionId, taskId: options.taskId } });
      }
      if (decisionIds.length) this.native.markDecisionEvidence({ decisionIds, sessionId: decoded.sessionId });
    }
    this._syncDesign();
    const refreshed = new Map((this.native.discussion({}) || []).map(message => [message.id, message]));
    return {
      ...decoded,
      added,
      messages: messages.map(message => refreshed.get(message.id) || message),
    };
  }

  linkDiscussion(messageIds, link) {
    const result = this.native.linkDiscussion({ messageIds, link });
    this._syncDesign();
    return { changed: messageIds.length };
  }

  discussion(params = {}) { return this.native.discussion(params); }

  resolveImplementation(objectId, linkId = null) {
    const result = this.native.rtlLinks({ moduleId: objectId });
    const links = result.links || [];
    const requested = linkId ? links.find((link) => link.linkId === linkId || link.id === linkId) : null;
    if (linkId && !requested) {
      // An explicitly requested link that no longer exists must not silently
      // fall back to a different RTL target.
      return {
        objectId,
        linked: links.length > 0,
        implementation: null,
        sourcePath: null,
        line: 0,
        targets: [],
        rtlLinks: links,
        state: result.state,
        error: 'LINK_MISSING',
        readOnly: true,
      };
    }
    const chosen = requested
      || links.find((link) => link.status === 'resolved')
      || links[0]
      || null;
    const resolution = chosen?.resolution || {};
    const sourcePath = resolution.instanceFile || resolution.file || null;
    const line = Number(resolution.instanceLine || resolution.line || 0);
    const implementation = chosen ? {
      linkId: chosen.linkId || chosen.id,
      nodeId: chosen.targetNodeId,
      targetKind: chosen.targetKind || 'instance',
      status: chosen.status,
      symbol: resolution.name || resolution.definitionName || chosen.targetPath || chosen.targetNodeId,
      sourcePath,
      line,
      definitionFile: resolution.file || null,
      definitionLine: Number(resolution.line || 0),
      readOnly: true,
    } : null;
    return {
      objectId,
      linked: links.length > 0,
      implementation,
      sourcePath,
      line,
      targets: links.map((link) => ({
        linkId: link.linkId || link.id,
        nodeId: link.targetNodeId,
        targetKind: link.targetKind || 'instance',
        role: link.role || 'primary',
        status: link.status || 'pending',
        resolved: Boolean(link.resolved),
        sourcePath: link.resolution?.instanceFile || link.resolution?.file || null,
        line: Number(link.resolution?.instanceLine || link.resolution?.line || 0),
      })),
      rtlLinks: links,
      state: result.state,
      readOnly: true,
    };
  }

  captureInputCheckpoint({ taskId, revisionId, proposalId = null } = {}) {
    const checkpoint = this.checkpoints.captureInput({
      taskId,
      revisionId: revisionId || this.native.status().revision,
      proposalId,
    });
    this.native.recordCheckpoint({ turnId: this.native.getLock().turnId, checkpointId: checkpoint.checkpointId, commitOid: checkpoint.commitOid });
    return checkpoint;
  }

  captureOutputCheckpoint({ taskId, revisionId, proposalId = null } = {}) {
    const checkpoint = this.checkpoints.captureOutput({
      taskId,
      revisionId: revisionId || this.native.status().revision,
      proposalId,
    });
    this.native.recordCheckpoint({ turnId: this.native.getLock().turnId, checkpointId: checkpoint.checkpointId, commitOid: checkpoint.commitOid });
    return checkpoint;
  }

  listCheckpoints() { return this.checkpoints.list(); }

  readCheckpoint(checkpointId) { return this.checkpoints.read(checkpointId); }

  checkpointProjection(checkpointId, selection = {}) {
    const checkpoint = this.checkpoints.read(checkpointId);
    return this.native.projectSnapshot({
      frozen: checkpoint.frozen,
      selection: { ...selection, levelId: selection.levelId || this.design.rootModuleId },
    });
  }

  prepareRestore(checkpointId) {
    const checkpoint = this.checkpoints.read(checkpointId);
    return { checkpointId, frozenRevision: checkpoint.frozen.frozenRevision, manager: checkpoint.manager };
  }

  restoreCheckpointAsProposal(checkpointId) {
    const checkpoint = this.checkpoints.read(checkpointId);
    const result = this.native.restoreSnapshot({ frozen: checkpoint.frozen });
    this._syncDesign();
    return { ...result, checkpointId };
  }

  // ---- native-only acceptance hooks -------------------------------------
  getContext(moduleId, params = {}) { return this.native.context(moduleId, params); }
  beginTurn(params = {}) { return this.beginHandoff(params); }
  stageTurn(params = {}) { return this.applyOperations({ ...params, actor: 'ai' }); }
  finalizeTurn(params = {}) {
    const result = this.native.finalizeTurn(params);
    this._syncDesign();
    return result;
  }
  publishRtlSnapshot(params = {}) {
    const result = this.native.publishRtlSnapshot(params);
    this._syncDesign();
    return result;
  }
  unloadRtlProject(params = {}) { return this.native.unloadRtlProject(params); }
  linkRtl(params = {}) {
    const result = this.native.linkRtl(params);
    this._syncDesign();
    return result;
  }
  unlinkRtl(params = {}) {
    const result = this.native.unlinkRtl(params);
    this._syncDesign();
    return result;
  }
  rtlLinks(params = {}) { return this.native.rtlLinks(params); }
  archLinks(params = {}) { return this.native.archLinks(params); }
  listHistory() { return this.native.history(); }
  restoreHistory(params = {}) { return this.native.restoreHistory(params); }
  barrier() { return this.native.barrier(); }

  getImpact(params = {}) { return this.native.getImpact(params); }
  inspectExternalChange() { return this.native.inspectExternalChange(); }
  recoverExternalChange(params = {}) {
    const result = this.native.recoverExternalChange(params);
    this._syncDesign();
    return result;
  }
  runComplianceCheck(params = {}) {
    return this.native.runComplianceCheck({
      ...params,
      actor: params.actor || 'user',
      scope: params.scope || (params.proposalId
        ? { kind: 'candidate', proposalId: params.proposalId }
        : { kind: 'confirmed' }),
    });
  }
  listComplianceChecks(params = {}) { return this.native.listComplianceChecks(params); }
  getComplianceCheck(checkId) { return this.native.getComplianceCheck({ checkId }); }
  resolveComplianceReview(params = {}) { return this.native.resolveComplianceReview(params); }
  refreshComplianceSources(params = {}) { return this.native.refreshComplianceSources(params); }
}

module.exports = { NativeArchitectureEngine, NativeCheckpoint, resolveManagerPath };
