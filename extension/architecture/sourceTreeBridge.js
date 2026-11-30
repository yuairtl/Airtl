'use strict';

const path = require('path');
const crypto = require('crypto');

/**
 * Source-tree <-> architecture link coordinator.
 *
 * The Airtl project/source tree is owned by designSession.  This bridge never
 * parses source files and never builds a parallel RTL model: it consumes the
 * graph handle, hierarchy objects and (when supplied) the native node
 * publication that the owner has already prepared.  Those exact hierarchy
 * objects receive a non-enumerable managed link handle whose reads go back to
 * the one native implementationLinks record.
 *
 * A detached handle deliberately reports no links.  The native record is kept
 * (with target-missing/project-unloaded/target-mismatch/ambiguous state) so the
 * architecture side can explain what happened, but a removed source object can
 * never dereference a live half of the relation.
 */

const INSTANCE_HANDLE = 'architectureLinks';
const DEFINITION_HANDLE = 'architectureDefinition';

function archError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function pathKey(file) {
  if (!file) return '';
  const resolved = path.resolve(String(file)).replace(/\\/g, '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function definitionKey(name, file, line) {
  return `${String(name || '')}\u0000${pathKey(file)}\u0000${Number(line) || 0}`;
}

function indexDefinitions(publication) {
  const index = new Map();
  for (const definition of publication?.definitions || []) {
    if (!definition || !definition.id) continue;
    const location = definition.location || {};
    const key = definitionKey(definition.name, location.file, location.line);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(definition);
  }
  return index;
}

function readPreparedPublication(state) {
  if (state?.nodePublication) return state.nodePublication;
  if (state?.sourceNodes) return state.sourceNodes;
  const graph = state?.graph;
  if (!graph || graph.disposed || graph.handle === undefined) return null;
  try {
    // Read the already prepared native publication for the owner's handle.
    // This is a cached fact read, never a graphLoad/source reparse.
    const gp = require('../rtl-view/bd-layout-routing/graphProvider');
    return gp.native().graphReadNodes(graph.handle, state.topModule || state.hierarchy?.top || '');
  } catch {
    return null;
  }
}

function stableProjectId(key) {
  // Persist a stable project ID, never the owner's raw filesystem location.
  return 'src_' + sha256(key).slice(0, 24);
}

function deriveSourceProjectId(state) {
  if (!state) return null;
  if (typeof state.sourceProjectId === 'string' && state.sourceProjectId) return state.sourceProjectId;
  if (typeof state.projectId === 'string' && state.projectId) return state.projectId;
  if (state.proj && typeof state.proj.srcKey === 'string' && state.proj.srcKey) return stableProjectId(state.proj.srcKey);
  if (typeof state.source === 'string' && state.source) return stableProjectId(state.source);
  if (state.source && state.source.mode && state.source.path) return stableProjectId(`${state.source.mode}:${state.source.path}`);
  if (state.proj && state.proj.xpr) return stableProjectId(`xpr:${state.proj.xpr}`);
  return null;
}

function deriveCompilationContextId(state) {
  if (!state) return null;
  if (typeof state.compilationContextId === 'string' && state.compilationContextId) return state.compilationContextId;
  const context = state.graph?.compilationContext || state.compilationContext;
  if (typeof context === 'string' && context) return context;
  if (context && typeof context === 'object') {
    if (typeof context.contextId === 'string' && context.contextId) return context.contextId;
    try {
      return 'ctx_' + sha256(JSON.stringify(context)).slice(0, 32);
    } catch {
      return null;
    }
  }
  return null;
}

function identityFields(node) {
  const identity = {};
  for (const key of ['nodeId', 'id', 'kind', 'name', 'definitionName', 'path', 'instancePath', 'parentId', 'file', 'line', 'column']) {
    if (node[key] !== undefined) identity[key] = node[key];
  }
  return identity;
}

function identityHash(node) {
  return sha256(JSON.stringify(identityFields(node)));
}

function normalizedKind(kind) {
  return kind === 'definition' ? 'definition' : 'instance';
}

function definitionDescriptor(definition, generation) {
  const location = definition.location || {};
  const line = Number(location.line) || 0;
  return {
    nodeId: String(definition.id),
    kind: 'definition',
    name: definition.name || '',
    definitionName: definition.name || '',
    // Persisted targetPath is a stable locator, not a filesystem address.
    path: `definition:${definition.name || ''}#L${line}`,
    instancePath: '',
    parentId: null,
    file: location.file || null,
    line,
    column: Number(location.column) || 0,
    generation,
  };
}

/**
 * Build the native snapshot from the owner's prepared hierarchy/publication.
 * Returns the exact descriptor set that both sides use for identity checks.
 */
function buildPreparedTreeSnapshot(state, { generation = 1 } = {}) {
  const hierarchy = state?.hierarchy || state?.tree || null;
  const root = hierarchy?.root || state?.root || null;
  if (!root) {
    return {
      nodes: [], nodesById: new Map(), instanceEntries: [], definitionEntries: [],
      duplicateIds: new Set(), unmappedCount: 0, topModule: '', hierarchySource: null,
      unavailable: 'hierarchy-unavailable',
    };
  }
  const publication = readPreparedPublication(state);
  const definitionsByKey = indexDefinitions(publication);
  const nodes = [];
  const nodesById = new Map();
  const duplicateIds = new Set();
  const instanceEntries = [];
  const definitionEntries = [];
  const definitionDescriptors = new Map();
  const visited = new Set();
  let unmappedCount = 0;

  const addNode = (descriptor) => {
    if (nodesById.has(descriptor.nodeId)) duplicateIds.add(descriptor.nodeId);
    else nodesById.set(descriptor.nodeId, descriptor);
    nodes.push(descriptor);
  };

  const walk = (sourceNode, parentId) => {
    if (!sourceNode) return;
    if (!sourceNode.nodeId) {
      // The legacy hierarchy has no stable node identity.  Never invent one.
      unmappedCount += 1;
      for (const child of sourceNode.children || []) walk(child, null);
      return;
    }
    const nodeId = String(sourceNode.nodeId);
    if (visited.has(nodeId)) {
      duplicateIds.add(nodeId);
      return;
    }
    visited.add(nodeId);
    const nodePath = sourceNode.path || '';
    const definitionFile = sourceNode.file || null;
    const definitionLine = Number(sourceNode.line) || 0;
    const matches = definitionsByKey.get(definitionKey(sourceNode.module, definitionFile, definitionLine)) || [];
    const definition = matches.length === 1 ? matches[0] : null;
    const descriptor = {
      nodeId,
      kind: 'instance',
      name: sourceNode.instance || sourceNode.module || nodeId,
      definitionName: sourceNode.module || '',
      path: nodePath,
      instancePath: nodePath,
      parentId: parentId || null,
      file: definitionFile || sourceNode.instanceFile || null,
      line: definitionLine,
      instanceFile: sourceNode.instanceFile || null,
      instanceLine: Number(sourceNode.instanceLine) || 0,
      generation,
    };
    addNode(descriptor);
    let definitionEntry = null;
    if (definition) {
      let definitionNode = definitionDescriptors.get(String(definition.id));
      if (!definitionNode) {
        definitionNode = definitionDescriptor(definition, generation);
        definitionDescriptors.set(String(definition.id), definitionNode);
        addNode(definitionNode);
        definitionEntries.push({ definition, descriptor: definitionNode });
      }
      descriptor.definitionNodeId = String(definition.id);
      definitionEntry = definition;
    }
    instanceEntries.push({ node: sourceNode, descriptor, definition, definitionDescriptor: definition ? definitionDescriptors.get(String(definition.id)) : null });
    for (const child of sourceNode.children || []) walk(child, nodeId);
  };

  walk(root, null);
  return {
    nodes,
    nodesById,
    instanceEntries,
    definitionEntries,
    duplicateIds,
    unmappedCount,
    topModule: hierarchy?.top || root.module || '',
    hierarchySource: hierarchy?.hierarchySource || null,
    definitionsAvailable: Boolean(publication),
    unavailable: null,
  };
}

function sameSnapshot(link, snapshot) {
  return Boolean(snapshot)
    && link?.sourceProjectId === snapshot.sourceProjectId
    && link?.compilationContextId === snapshot.compilationContextId;
}

function listStatus(links) {
  if (!links.length) return 'empty';
  const states = new Set(links.map((link) => link.status || (link.resolved ? 'resolved' : 'pending')));
  if (states.has('resolved')) return 'resolved';
  for (const state of ['ambiguous', 'target-mismatch', 'target-missing', 'project-unloaded', 'pending']) {
    if (states.has(state)) return state;
  }
  return links[0].status || 'pending';
}

class SourceNodeLinkHandle {
  constructor(bridge, descriptor, sourceNode, property) {
    this._bridge = bridge;
    this._descriptor = descriptor;
    this._sourceNode = sourceNode;
    this._property = property;
    this._identity = identityHash(descriptor);
    this._detached = null;
  }

  get nodeId() { return this._descriptor.nodeId; }
  get kind() { return normalizedKind(this._descriptor.kind); }
  get detached() { return this._detached; }

  async list() {
    if (this._detached) {
      return { nodeId: this.nodeId, kind: this.kind, state: this._detached, links: [], detached: true };
    }
    return this._bridge._list(this);
  }

  async link(moduleId, options = {}) {
    return this._bridge.linkNode(moduleId, this, options);
  }

  async unlink(linkId) {
    return this._bridge.unlink(linkId);
  }

  _detach(reason) {
    this._detached = reason;
  }
}

class SourceTreeBridge {
  constructor({ client, owner = null, sourceProjectId = null, onError = null } = {}) {
    if (!client) throw archError('INVALID_ARGUMENT', 'SourceTreeBridge requires a native client');
    this.client = client;
    this.owner = owner;
    this.explicitSourceProjectId = sourceProjectId;
    this.onError = typeof onError === 'function' ? onError : null;
    this.subscription = null;
    this.queue = Promise.resolve();
    this.generation = 0;
    this.snapshot = null;
    this.attachedHandles = [];
    this.handlesByNodeId = new Map();
    this.definitionHandlesByNodeId = new Map();
    this.lastError = null;
    this.lastReason = null;
    this.state = 'detached';
    this.publishedAt = null;
  }

  get attached() { return Boolean(this.subscription); }

  _enqueue(operation) {
    const run = this.queue.catch(() => {}).then(operation);
    this.queue = run.catch(() => {});
    return run;
  }

  _recordError(error) {
    this.lastError = error ? { code: error.code || 'SOURCE_TREE_ERROR', message: String(error.message || error) } : null;
    if (error && this.onError) {
      try { this.onError(error); } catch {}
    }
  }

  async attach() {
    if (!this.owner || typeof this.owner.subscribe !== 'function') {
      throw archError('SOURCE_OWNER_MISSING', 'The current Airtl project/source-tree owner is unavailable');
    }
    if (this.subscription) return this.status();
    this.subscription = this.owner.subscribe((state, reason) => this._enqueue(() =>
      this.refresh(state, reason || 'owner-publish').catch((error) => {
        this._recordError(error);
        return this.status();
      })));
    const current = typeof this.owner.read === 'function' ? this.owner.read() : null;
    if (current) {
      await this._enqueue(() => this.refresh(current, 'attach').catch((error) => {
        this._recordError(error);
        return this.status();
      }));
    } else this.state = 'waiting-for-source-tree';
    return this.status();
  }

  async stop({ unload = true } = {}) {
    if (this.subscription) {
      this.subscription.dispose();
      this.subscription = null;
    }
    await this._enqueue(async () => {
      if (unload) return this._unload('service-closed');
      this._detachHandles('service-closed');
      this.snapshot = null;
      this.state = 'detached';
      return this.status();
    });
    return this.status();
  }

  async _unload(reason) {
    if (this.snapshot) {
      try {
        await this.client.unloadRtlProject({
          sourceProjectId: this.snapshot.sourceProjectId,
          compilationContextId: this.snapshot.compilationContextId,
        });
      } catch (error) {
        this._recordError(error);
      }
    }
    this._detachHandles(reason);
    this.snapshot = null;
    this.state = reason;
    return this.status();
  }

  _detachHandles(reason, incoming = null, duplicateIds = null) {
    for (const attached of this.attachedHandles) {
      let finalReason = reason;
      if (incoming) {
        const descriptor = incoming.get(attached.handle.nodeId);
        if (!descriptor || normalizedKind(descriptor.kind) !== attached.handle.kind) finalReason = 'target-missing';
        else if (duplicateIds && duplicateIds.has(attached.handle.nodeId)) finalReason = 'ambiguous';
        else if (identityHash(descriptor) !== attached.handle._identity) finalReason = 'target-mismatch';
        else finalReason = 'source-tree-refreshed';
      }
      attached.handle._detach(finalReason);
      if (attached.node && attached.property && attached.node[attached.property] === attached.handle) {
        try { delete attached.node[attached.property]; } catch {}
      }
    }
    this.attachedHandles = [];
    this.handlesByNodeId.clear();
    this.definitionHandlesByNodeId.clear();
  }

  _attachHandle(node, property, handle) {
    if (!node) return;
    try {
      Object.defineProperty(node, property, { configurable: true, enumerable: false, writable: false, value: handle });
    } catch {
      // A frozen source wrapper can still be queried through bridge.listForNode.
    }
    this.attachedHandles.push({ node, property, handle });
  }

  _attachHandles(snapshot) {
    for (const entry of snapshot.instanceEntries) {
      const handle = new SourceNodeLinkHandle(this, entry.descriptor, entry.node, INSTANCE_HANDLE);
      this._attachHandle(entry.node, INSTANCE_HANDLE, handle);
      this.handlesByNodeId.set(entry.descriptor.nodeId, handle);
      if (entry.definitionDescriptor) {
        const definitionHandle = new SourceNodeLinkHandle(this, entry.definitionDescriptor, entry.node, DEFINITION_HANDLE);
        this._attachHandle(entry.node, DEFINITION_HANDLE, definitionHandle);
        this.definitionHandlesByNodeId.set(entry.definitionDescriptor.nodeId, definitionHandle);
      }
    }
  }

  async refresh(state, reason = 'refresh') {
    this.lastReason = reason;
    if (!state) return this._unload('project-unloaded');
    const sourceProjectId = this.explicitSourceProjectId || deriveSourceProjectId(state);
    const compilationContextId = deriveCompilationContextId(state);
    if (!sourceProjectId || !compilationContextId) {
      this._recordError(archError('SOURCE_IDENTITY_UNAVAILABLE', 'The current project/source tree has no stable project or compilation-context identity'));
      return this._unload('source-unavailable');
    }

    let prepared;
    try {
      prepared = buildPreparedTreeSnapshot(state, { generation: this.generation + 1 });
    } catch (error) {
      this._recordError(error);
      return this._unload('source-tree-unavailable');
    }
    if (prepared.unavailable || (!prepared.instanceEntries.length && prepared.unmappedCount > 0)) {
      this._recordError(archError('RTL_NODE_IDS_MISSING', 'The prepared source tree has no stable node IDs'));
      return this._unload('source-tree-unavailable');
    }

    const key = `${sourceProjectId}@${compilationContextId}`;
    const projectChanged = Boolean(this.snapshot && this.snapshot.key !== key);
    if (projectChanged) {
      try {
        await this.client.unloadRtlProject({
          sourceProjectId: this.snapshot.sourceProjectId,
          compilationContextId: this.snapshot.compilationContextId,
        });
      } catch (error) {
        this._recordError(error);
      }
    }

    const generation = this.generation + 1;
    for (const node of prepared.nodes) node.generation = generation;
    try {
      await this.client.publishRtlSnapshot({
        sourceProjectId,
        compilationContextId,
        generation,
        topModule: prepared.topModule,
        hierarchySource: prepared.hierarchySource,
        nodes: prepared.nodes,
        origin: 'airtl-source-tree',
      });
    } catch (error) {
      this._recordError(error);
      return this._unload('snapshot-publish-failed');
    }

    this.generation = generation;
    this._detachHandles(projectChanged ? 'project-unloaded' : 'source-tree-refreshed',
      projectChanged ? null : prepared.nodesById, projectChanged ? null : prepared.duplicateIds);
    this.snapshot = {
      key,
      sourceProjectId,
      compilationContextId,
      generation,
      topModule: prepared.topModule,
      hierarchySource: prepared.hierarchySource,
      publishedAt: new Date().toISOString(),
      nodesById: prepared.nodesById,
      duplicateIds: prepared.duplicateIds,
      nodeCount: prepared.nodes.length,
      instanceCount: prepared.instanceEntries.length,
      definitionCount: prepared.definitionEntries.length,
      definitionsAvailable: prepared.definitionsAvailable,
    };
    this._attachHandles(prepared);
    this.state = prepared.duplicateIds.size ? 'ambiguous' : 'published';
    this.publishedAt = this.snapshot.publishedAt;
    this.lastError = null;
    return this.status();
  }

  _currentDescriptor(handle) {
    const descriptor = this.snapshot?.nodesById.get(handle.nodeId);
    if (!descriptor || normalizedKind(descriptor.kind) !== handle.kind) {
      handle._detach('target-missing');
      return null;
    }
    if (identityHash(descriptor) !== handle._identity) {
      handle._detach('target-mismatch');
      return null;
    }
    return descriptor;
  }

  async _list(handle) {
    const descriptor = this._currentDescriptor(handle);
    if (!descriptor) {
      return { nodeId: handle.nodeId, kind: handle.kind, state: handle.detached || 'target-missing', links: [], detached: true };
    }
    const result = await this.client.archLinks({ nodeId: handle.nodeId });
    const links = (result.links || []).filter((link) =>
      sameSnapshot(link, this.snapshot)
      && link.targetNodeId === handle.nodeId
      && normalizedKind(link.targetKind) === handle.kind);
    return {
      ...result,
      nodeId: handle.nodeId,
      kind: handle.kind,
      links,
      state: listStatus(links),
      detached: false,
    };
  }

  async listForNode(nodeOrId) {
    if (nodeOrId instanceof SourceNodeLinkHandle) return nodeOrId.list();
    const nodeId = typeof nodeOrId === 'string' ? nodeOrId : nodeOrId?.nodeId;
    if (!nodeId) throw archError('INVALID_ARGUMENT', 'nodeId or a managed source node handle is required');
    const handle = this.handlesByNodeId.get(String(nodeId)) || this.definitionHandlesByNodeId.get(String(nodeId));
    if (handle) return handle.list();
    const descriptor = this.snapshot?.nodesById.get(String(nodeId));
    if (descriptor) return new SourceNodeLinkHandle(this, descriptor, null, null).list();
    return { nodeId: String(nodeId), state: 'target-missing', links: [], detached: true };
  }

  async moduleLinks(moduleId) {
    return this.client.rtlLinks({ moduleId });
  }

  _nodeView(descriptor) {
    return {
      nodeId: descriptor.nodeId,
      kind: normalizedKind(descriptor.kind),
      name: descriptor.name || descriptor.definitionName || descriptor.nodeId,
      definitionName: descriptor.definitionName || '',
      path: descriptor.path || descriptor.instancePath || '',
      instancePath: descriptor.instancePath || descriptor.path || '',
      parentId: descriptor.parentId || null,
      file: descriptor.instanceFile || descriptor.file || null,
      line: Number(descriptor.instanceLine) || Number(descriptor.line) || 0,
      definitionFile: descriptor.file || null,
      definitionLine: Number(descriptor.line) || 0,
      generation: descriptor.generation || this.snapshot?.generation || 0,
      hasDefinition: Boolean(descriptor.definitionNodeId),
    };
  }

  _requireSnapshot() {
    if (!this.snapshot) {
      throw archError('SOURCE_TREE_UNAVAILABLE', `No prepared source tree is published (${this.state})`);
    }
    return this.snapshot;
  }

  async listNodes({ limit = 50, cursor = null, query = '', kind = null } = {}) {
    const snapshot = this._requireSnapshot();
    const pageSize = Number(limit);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
      throw archError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 200');
    }
    const filter = String(query || '').trim().toLowerCase();
    const wantedKind = kind ? normalizedKind(kind) : null;
    let offset = 0;
    if (cursor) {
      let decoded;
      try {
        decoded = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
      } catch {
        throw archError('SOURCE_TREE_CURSOR_INVALID', 'The source-tree paging cursor is invalid');
      }
      if (!decoded || decoded.v !== 1
        || decoded.sourceProjectId !== snapshot.sourceProjectId
        || decoded.compilationContextId !== snapshot.compilationContextId
        || decoded.generation !== snapshot.generation
        || decoded.query !== filter
        || decoded.kind !== (wantedKind || '')
        || !Number.isInteger(decoded.offset) || decoded.offset < 0) {
        throw archError('SOURCE_TREE_CURSOR_STALE', 'The source tree changed or the cursor belongs to another query; reopen the list');
      }
      offset = decoded.offset;
    }
    const all = [];
    for (const descriptor of snapshot.nodesById.values()) {
      const view = this._nodeView(descriptor);
      if (wantedKind && view.kind !== wantedKind) continue;
      if (filter) {
        const haystack = `${view.nodeId}\u0000${view.name}\u0000${view.definitionName}\u0000${view.path}`.toLowerCase();
        if (!haystack.includes(filter)) continue;
      }
      all.push(view);
    }
    if (offset > all.length) {
      throw archError('SOURCE_TREE_CURSOR_STALE', 'The source-tree cursor points past the current nodes; reopen the list');
    }
    const nodes = all.slice(offset, offset + pageSize);
    const complete = offset + nodes.length >= all.length;
    const nextCursor = complete ? null : Buffer.from(JSON.stringify({
      v: 1,
      sourceProjectId: snapshot.sourceProjectId,
      compilationContextId: snapshot.compilationContextId,
      generation: snapshot.generation,
      query: filter,
      kind: wantedKind || '',
      offset: offset + nodes.length,
    }), 'utf8').toString('base64url');
    return {
      nodes,
      state: this.state,
      page: {
        limit: pageSize,
        sourceProjectId: snapshot.sourceProjectId,
        compilationContextId: snapshot.compilationContextId,
        generation: snapshot.generation,
        total: all.length,
        returned: nodes.length,
        remaining: all.length - offset - nodes.length,
        complete,
        nextCursor,
      },
    };
  }

  async getNode(nodeId) {
    const snapshot = this._requireSnapshot();
    const descriptor = snapshot.nodesById.get(String(nodeId));
    if (!descriptor) {
      throw archError('RTL_TARGET_MISSING', `Source node ${nodeId} is not part of the current source tree`, {
        nodeId: String(nodeId),
        sourceProjectId: snapshot.sourceProjectId,
        compilationContextId: snapshot.compilationContextId,
        generation: snapshot.generation,
      });
    }
    const links = await this.client.archLinks({ nodeId: descriptor.nodeId });
    return {
      ...this._nodeView(descriptor),
      sourceProjectId: snapshot.sourceProjectId,
      compilationContextId: snapshot.compilationContextId,
      links: links.links || [],
    };
  }

  _linkDescriptor(moduleId, descriptor, options = {}) {
    const role = options.role || (normalizedKind(descriptor.kind) === 'definition' ? 'definition' : 'primary');
    return (async () => {
      const existing = await this.client.rtlLinks({ moduleId });
      const duplicate = (existing.links || []).find((link) =>
        sameSnapshot(link, this.snapshot)
        && link.targetNodeId === descriptor.nodeId
        && normalizedKind(link.targetKind) === normalizedKind(descriptor.kind)
        && (link.role || 'primary') === role);
      if (duplicate) return { ...existing, link: duplicate, existing: true };
      return this.client.linkRtl({
        moduleId,
        sourceProjectId: this.snapshot.sourceProjectId,
        compilationContextId: this.snapshot.compilationContextId,
        targetNodeId: descriptor.nodeId,
        targetKind: normalizedKind(descriptor.kind),
        role,
        responsibility: options.responsibility,
        actor: options.actor || 'user',
        taskId: options.taskId,
        reviewState: options.reviewState || 'pending',
      });
    })();
  }

  async linkNode(moduleId, handle, options = {}) {
    if (!(handle instanceof SourceNodeLinkHandle)) throw archError('INVALID_ARGUMENT', 'A managed source node handle is required');
    return this._enqueue(async () => {
      const descriptor = this._currentDescriptor(handle);
      if (!descriptor) throw archError('RTL_TARGET_MISSING', `Source node ${handle.nodeId} is no longer part of the current source tree`);
      if (!this.snapshot) throw archError('SOURCE_TREE_UNAVAILABLE', 'No prepared source tree is published');
      return this._linkDescriptor(moduleId, descriptor, options);
    });
  }

  async linkModuleNode(params = {}) {
    return this._enqueue(async () => {
      const nodeId = params.targetNodeId || params.nodeId;
      if (!nodeId) {
        // Never fall back to module/instance names or paths in production.
        throw archError('RTL_NODE_ID_REQUIRED', 'A real unique source node ID is required; locator-name guessing is disabled');
      }
      const descriptor = this.snapshot?.nodesById.get(String(nodeId));
      if (!descriptor) {
        if (params.allowUnresolved) {
          const sourceProjectId = params.sourceProjectId || this.snapshot?.sourceProjectId;
          const compilationContextId = params.compilationContextId || this.snapshot?.compilationContextId;
          if (!sourceProjectId || !compilationContextId) {
            throw archError('SOURCE_TREE_UNAVAILABLE', 'Unresolved links need the current source project and compilation context');
          }
          return this.client.linkRtl({
            ...params,
            sourceProjectId,
            compilationContextId,
            targetNodeId: String(nodeId),
            targetKind: params.targetKind || 'instance',
            allowUnresolved: true,
          });
        }
        throw archError('RTL_TARGET_MISSING', `Source node ${nodeId} is not part of the current source tree`);
      }
      if (params.targetKind && normalizedKind(params.targetKind) !== normalizedKind(descriptor.kind)) {
        throw archError('RTL_TARGET_MISMATCH', `Source node ${nodeId} is not a ${params.targetKind}`);
      }
      return this._linkDescriptor(params.moduleId, descriptor, params);
    });
  }

  async unlink(linkId) {
    if (!linkId) throw archError('INVALID_ARGUMENT', 'linkId is required');
    return this._enqueue(() => this.client.unlinkRtl({ linkId }));
  }

  status() {
    const snapshot = this.snapshot;
    return {
      attached: this.attached,
      state: this.state,
      owner: Boolean(this.owner),
      sourceProjectId: snapshot?.sourceProjectId || null,
      compilationContextId: snapshot?.compilationContextId || null,
      generation: snapshot?.generation || 0,
      topModule: snapshot?.topModule || '',
      hierarchySource: snapshot?.hierarchySource || null,
      nodeCount: snapshot?.nodeCount || 0,
      instanceCount: snapshot?.instanceCount || 0,
      definitionCount: snapshot?.definitionCount || 0,
      definitionsAvailable: Boolean(snapshot?.definitionsAvailable),
      duplicateCount: snapshot?.duplicateIds?.size || 0,
      publishedAt: snapshot?.publishedAt || null,
      lastReason: this.lastReason,
      lastError: this.lastError,
    };
  }
}

module.exports = {
  SourceTreeBridge,
  SourceNodeLinkHandle,
  buildPreparedTreeSnapshot,
  deriveSourceProjectId,
  deriveCompilationContextId,
  identityHash,
  INSTANCE_HANDLE,
  DEFINITION_HANDLE,
};
