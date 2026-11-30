'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { NativeArchitectureEngine } = require('./nativeEngine');
const { SourceTreeBridge } = require('./sourceTreeBridge');
const { ensureDir, atomicWriteJson, readJson, nowIso } = require('./util');

const SERVICE_FILE = 'service.json';

// Only the one service instance that opened the native engine may mutate the
// design.  Adopted windows get a read-only client token so they can navigate
// and read the same projection without becoming a second writer or a second
// source-tree owner.
const MUTATING_METHODS = new Set([
  'create_proposal', 'apply_operations', 'layout_level', 'relayout_all',
  'undo', 'redo', 'confirm_proposal', 'confirm_changes', 'reject_proposal',
  'begin_handoff', 'begin_turn', 'begin_edit', 'stage_turn', 'finalize_turn',
  'finish_ai', 'finish_ai_control', 'release_to_user', 'takeover',
  'capture_input_checkpoint', 'capture_output_checkpoint',
  'add_decision', 'append_discussion', 'import_dsh_session', 'import_dsh_events', 'link_discussion',
  'publish_rtl_snapshot', 'link_rtl', 'unlink_rtl', 'link_source_node',
  'restore_checkpoint', 'restore_history', 'barrier',
  'run_compliance_check', 'resolve_compliance_review', 'refresh_compliance_sources',
  'refresh_compliance_status', 'recover_external_change',
]);

function serviceFile(designDir) {
  return path.join(designDir, '.local', 'runtime', SERVICE_FILE);
}

function bearer(req) {
  const value = String(req.headers.authorization || '');
  return value.startsWith('Bearer ') ? value.slice(7) : '';
}

async function tryAdopt({ file, host, designDir }) {
  const existing = readJson(file, null);
  if (!existing || !existing.port || !existing.token) return null;
  try {
    const health = await fetch(`http://${host}:${existing.port}/health`, {
      headers: { authorization: `Bearer ${existing.token}` },
    });
    if (!health.ok) return null;
    const response = await fetch(`http://${host}:${existing.port}/clients`, {
      method: 'POST',
      headers: { authorization: `Bearer ${existing.token}` },
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (!body || !body.ok || !body.token) return null;
    return {
      adopted: true,
      mode: 'read-only',
      readOnly: true,
      designDir,
      port: existing.port,
      token: body.token,
      ownerToken: existing.token,
      pid: existing.pid,
      ownerPid: existing.pid,
      url: `http://${host}:${existing.port}`,
      engine: null,
      bridge: null,
      sourceBridge: null,
      close: async () => {},
    };
  } catch {
    return null;
  }
}

function engineClient(engine) {
  return {
    publishRtlSnapshot: (params) => engine.publishRtlSnapshot(params),
    unloadRtlProject: (params) => engine.unloadRtlProject(params),
    linkRtl: (params) => engine.linkRtl(params),
    unlinkRtl: (params) => engine.unlinkRtl(params),
    rtlLinks: (params) => engine.rtlLinks(params),
    archLinks: (params) => engine.archLinks(params),
  };
}

function rpcClient(url, token) {
  return {
    publishRtlSnapshot: (params) => rpc(url, token, 'publish_rtl_snapshot', params),
    unloadRtlProject: (params) => rpc(url, token, 'unload_rtl_project', params),
    linkRtl: (params) => rpc(url, token, 'link_rtl', params),
    unlinkRtl: (params) => rpc(url, token, 'unlink_rtl', params),
    rtlLinks: (params) => rpc(url, token, 'get_rtl_links', params),
    archLinks: (params) => rpc(url, token, 'arch_links', params),
  };
}

async function attachSourceTree(service, sourceOwner, sourceProjectId) {
  if (!sourceOwner) return null;
  const client = service.engine ? engineClient(service.engine) : rpcClient(service.url, service.token);
  const bridge = new SourceTreeBridge({ client, owner: sourceOwner, sourceProjectId });
  service.bridge = bridge;
  await bridge.attach();
  return bridge;
}

function createDispatch(engine, bridge = null) {
  return {
    get_overview: () => engine.overview(),
    get_hierarchy: (params) => {
      const selection = { ...(params?.selection || params || {}) };
      if (params?.limit !== undefined) selection.limit = params.limit;
      if (params?.cursor !== undefined) selection.cursor = params.cursor;
      return engine.hierarchy(selection);
    },
    get_lock: () => engine.getLock(),
    get_projection: (params) => engine.project(params?.selection || params),
    get_context: (params) => engine.getContext(params.moduleId || params.levelId, params),
    get_detail: (params) => engine.detail(params.objectId, params.selection),
    get_connection_detail: (params) => engine.detailConnection(params.connectionId, params.selection),
    get_diff: (params) => engine.diff(params.left, params.right),
    trace_connections: (params) => engine.traceConnection(params.connectionId),
    get_decisions: (params) => engine.decisionsFor(params || {}),
    get_discussion: (params) => engine.discussion(params || {}),
    get_checkpoints: () => engine.listCheckpoints(),
    read_checkpoint: (params) => engine.readCheckpoint(params.checkpointId),
    checkpoint_projection: (params) => engine.checkpointProjection(params.checkpointId, params.selection || {}),
    prepare_restore: (params) => engine.prepareRestore(params.checkpointId),
    restore_checkpoint: (params) => engine.restoreCheckpointAsProposal(params.checkpointId),
    resolve_implementation: (params) => engine.resolveImplementation(params.objectId, params.linkId || null),
    create_proposal: (params) => engine.createProposal(params),
    apply_operations: (params) => engine.applyOperations(params),
    layout_level: (params, options) => engine.layoutLevelAsync(params, options),
    relayout_all: (params) => engine.layoutLevel(params || {}),
    undo: (params) => engine.undo(params || {}),
    redo: (params) => engine.redo(params || {}),
    confirm_proposal: (params) => engine.confirmProposal(params),
    confirm_changes: (params) => engine.confirmProposal({
      proposalId: (params.changeSetIds || [])[0],
      objectIds: Array.isArray(params.objectIds) ? params.objectIds : null,
      connectionIds: Array.isArray(params.connectionIds) ? params.connectionIds : null,
    }),
    reject_proposal: (params) => engine.rejectProposal(params),
    begin_handoff: (params) => engine.beginHandoff(params),
    begin_turn: (params) => engine.beginTurn(params),
    begin_edit: (params) => engine.beginEdit(params),
    stage_turn: (params) => engine.stageTurn(params),
    finalize_turn: (params) => engine.finalizeTurn(params),
    finish_ai: (params) => engine.finishAI(params),
    finish_ai_control: (params) => engine.finishAIControl(params),
    release_to_user: (params) => engine.releaseToUser(params || {}),
    takeover: (params) => engine.takeover(params || {}),
    capture_input_checkpoint: (params) => engine.captureInputCheckpoint(params),
    capture_output_checkpoint: (params) => engine.captureOutputCheckpoint(params),
    add_decision: (params) => engine.addDecision(params, {
      actor: params.actor || 'user',
      editToken: params.editToken,
      generation: params.generation,
      taskId: params.taskId,
    }),
    append_discussion: (params) => engine.appendDiscussion(params),
    import_dsh_session: (params) => engine.importDshSession(params.file, params.options || {}),
    import_dsh_events: (params) => engine.importDshEvents(params.records, params.options || {}),
    link_discussion: (params) => engine.linkDiscussion(params.messageIds, params.link),
    publish_rtl_snapshot: (params) => {
      if (bridge && bridge.attached && params.origin !== 'airtl-source-tree') {
        const error = new Error('A prepared source-tree owner is attached; manual snapshots are not accepted in production');
        error.code = 'SOURCE_TREE_OWNED';
        throw error;
      }
      return engine.publishRtlSnapshot(params);
    },
    link_rtl: (params) => bridge ? bridge.linkModuleNode(params) : engine.linkRtl(params),
    unlink_rtl: (params) => bridge ? bridge.unlink(params.linkId) : engine.unlinkRtl(params),
    get_rtl_links: (params) => params?.nodeId && bridge ? bridge.listForNode(params.nodeId) : engine.rtlLinks(params),
    arch_links: (params) => bridge ? bridge.listForNode(params.nodeId) : engine.archLinks(params),
    link_source_node: (params) => bridge ? bridge.linkModuleNode(params) : engine.linkRtl(params),
    get_source_tree_state: () => bridge ? bridge.status() : { attached: false, state: 'no-source-owner' },
    get_source_tree_links: (params) => bridge ? bridge.moduleLinks(params.moduleId) : engine.rtlLinks(params),
    get_source_tree_nodes: (params) => bridge ? bridge.listNodes(params) : {
      nodes: [],
      state: 'no-source-owner',
      page: { limit: 0, total: 0, returned: 0, remaining: 0, complete: true, nextCursor: null },
    },
    get_source_node: (params) => bridge ? bridge.getNode(params.nodeId) : Promise.reject(Object.assign(
      new Error('No source-tree owner is attached to this design service'),
      { code: 'SOURCE_TREE_UNAVAILABLE' },
    )),
    list_history: () => engine.listHistory(),
    restore_history: (params) => engine.restoreHistory(params),
    barrier: () => engine.barrier(),
    get_change_sets: () => engine.native.changeSets(),
    get_impact: (params) => engine.getImpact(params || {}),
    get_impact_journal: () => engine.getImpact({}),
    get_missing_references: (params) => engine.getImpact(params || {}),
    inspect_external_change: () => engine.inspectExternalChange(),
    recover_external_change: (params) => engine.recoverExternalChange(params || {}),
    run_compliance_check: (params) => engine.runComplianceCheck(params || {}),
    list_compliance_checks: (params) => engine.listComplianceChecks(params || {}),
    get_compliance_check: (params) => engine.getComplianceCheck(params.checkId),
    resolve_compliance_review: (params) => engine.resolveComplianceReview(params || {}),
    refresh_compliance_sources: (params) => engine.refreshComplianceSources(params || {}),
    refresh_compliance_status: () => engine.listComplianceChecks({}),
    get_native_status: () => engine.native.status(),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        reject(Object.assign(new Error('Request body too large'), { code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startArchitectureService({ dir, managerPath, title = 'Untitled architecture', idFactory, host = '127.0.0.1', port = 0, adopt = true, sourceOwner = null, sourceProjectId = null } = {}) {
  if (!dir) throw new Error('startArchitectureService requires a design data directory');
  if (!managerPath) throw new Error('startArchitectureService requires the .airtl manager path');
  const designDir = path.resolve(dir);
  ensureDir(path.join(designDir, '.local', 'runtime'));
  const file = serviceFile(designDir);
  if (adopt) {
    const adopted = await tryAdopt({ file, host, designDir });
    if (adopted) return adopted;
  }

  let engine;
  try {
    engine = new NativeArchitectureEngine({ dir: designDir, managerPath, title });
  } catch (error) {
    // Two windows may first-open the same paired design together.  The OS
    // operation lock lets exactly one become the owner; the loser waits for the
    // winner's service metadata and connects as a read-only client.
    if (adopt && error && error.code === 'UI_OPERATION_LOCKED') {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const adopted = await tryAdopt({ file, host, designDir });
        if (adopted) return adopted;
      }
    }
    throw error;
  }
  const token = crypto.randomBytes(24).toString('hex');
  const clients = new Map();
  clients.set(token, { mode: 'owner', pid: process.pid, createdAt: nowIso() });
  const service = { engine, token, url: null, bridge: null };
  try {
    await attachSourceTree(service, sourceOwner, sourceProjectId);
  } catch (error) {
    try { engine.close(); } catch {}
    throw error;
  }
  const bridge = service.bridge;
  const dispatch = createDispatch(engine, bridge);
  const server = http.createServer(async (req, res) => {
    const send = (status, value) => {
      const body = JSON.stringify(value);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    const presented = bearer(req);
    const client = clients.get(presented);
    if (req.method === 'GET' && req.url === '/health') {
      if (!client) return send(401, { error: 'unauthorized' });
      return send(200, {
        ok: true,
        designId: engine.design.designId,
        pid: process.pid,
        mode: client.mode,
        startedAt: server.__startedAt,
      });
    }
    if (req.method === 'POST' && req.url === '/clients') {
      // Only the owner token may register an additional window.  The returned
      // token is always read-only: a second window must not become a second
      // writer or a second source-tree owner.
      if (!client || client.mode !== 'owner') return send(401, { error: 'owner token required' });
      const clientToken = crypto.randomBytes(24).toString('hex');
      clients.set(clientToken, { mode: 'read-only', pid: 0, createdAt: nowIso() });
      return send(200, {
        ok: true,
        token: clientToken,
        mode: 'read-only',
        ownerPid: process.pid,
        designId: engine.design.designId,
        port: server.address().port,
      });
    }
    if (req.method !== 'POST' || req.url !== '/rpc') return send(404, { error: 'not found' });
    if (!client) return send(401, { error: 'unauthorized' });
    try {
      const body = JSON.parse(await readBody(req));
      const method = body.method;
      if (!dispatch[method]) return send(404, { error: `unknown method ${method}` });
      if (client.mode === 'read-only' && MUTATING_METHODS.has(method)) {
        return send(403, {
          ok: false,
          error: {
            code: 'READ_ONLY_CLIENT',
            message: `This window is a read-only client of the design owner; ${method} is not allowed`,
          },
        });
      }
      const layoutAbort = method === 'layout_level' ? new AbortController() : null;
      const cancelLayout = () => { if (!res.writableEnded) layoutAbort?.abort(); };
      if (layoutAbort) res.once('close', cancelLayout);
      let result;
      try { result = await dispatch[method](body.params || {}, { signal: layoutAbort?.signal }); }
      finally { if (layoutAbort) res.off('close', cancelLayout); }
      return send(200, { ok: true, result });
    } catch (error) {
      return send(400, {
        ok: false,
        error: {
          code: error.code || 'SERVICE_ERROR',
          message: String(error.message || error),
          details: error.details || undefined,
        },
      });
    }
  });
  server.__startedAt = nowIso();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
  } catch (error) {
    if (bridge) await bridge.stop({ unload: true });
    try { engine.close(); } catch {}
    throw error;
  }
  const actualPort = server.address().port;
  const metadata = {
    schemaVersion: 1,
    designDir,
    managerPath: engine.managerPath,
    designId: engine.design.designId,
    host,
    port: actualPort,
    token,
    pid: process.pid,
    startedAt: server.__startedAt,
  };
  atomicWriteJson(file, metadata);
  let closing = null;
  const started = {
    adopted: false,
    mode: 'owner',
    readOnly: false,
    designDir,
    designId: engine.design.designId,
    port: actualPort,
    token,
    pid: process.pid,
    ownerPid: process.pid,
    url: `http://${host}:${actualPort}`,
    engine,
    bridge,
    sourceBridge: bridge,
    close: async () => {
      if (closing) return closing;
      closing = (async () => {
        if (bridge) await bridge.stop({ unload: true });
        clients.clear();
        const closed = new Promise((resolve) => server.close(resolve));
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        await closed;
        try { engine.close(); } catch {}
        const current = readJson(file, null);
        if (current && current.pid === process.pid && current.port === actualPort) {
          try { fs.unlinkSync(file); } catch {}
        }
      })();
      return closing;
    },
  };
  return started;
}

async function rpc(url, token, method, params = {}) {
  const response = await fetch(`${url}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ method, params }),
  });
  const body = await response.json();
  if (!response.ok || !body.ok) {
    const error = new Error(body.error?.message || `RPC ${method} failed`);
    error.code = body.error?.code || 'RPC_FAILED';
    error.details = body.error?.details;
    throw error;
  }
  return body.result;
}

module.exports = { startArchitectureService, rpc, serviceFile, createDispatch, MUTATING_METHODS };
