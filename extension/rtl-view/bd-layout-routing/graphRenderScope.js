'use strict';
// extension/rtl-view/bd-layout-routing/graphRenderScope.js — Cross-frontend prepared Scope entry
//
// Target Architecture:
// 1. Slang/SystemVerilog and C/C++ VHDL are peer frontends producing authoritative facts.
// 2. GraphStore is the unified publication/read boundary.
// 3. Block Design and testbench consumers use the Scope/netlist facts. RTL AI
//    analysis may use only its exact instance/source index; connection facts
//    stay in the Scope and are never forwarded as AI connectivity input.
// 4. Returns the single canonical Airtl-owned Scope DTO:
//      {
//        scope: { module, file, boundary, blocks, nets, complete, unresolved },
//        layout: { pos, bnd, wires, stubs, width, height, ... } | null,
//        busView: boolean,
//        file: string,
//        module: string,
//        unresolved: number | boolean,
//        revision: string | number,
//        complete: boolean,
//        provenance: {
//          language: 'vhdl' | 'systemverilog',
//          source: 'hdl-facts' | 'slang-elaboration',
//          revision: string | number,
//          complete: boolean
//        }
//      }
// 5. Layout is a downstream display projection and cannot alter facts.
// 6. Fail-closed: No forceNative loophole, no fallback to legacy text parser.
//    If facts are missing, throws AIRTL_VHDL_FACTS_UNAVAILABLE.

const vhdlScene = require('../../hdl/vhdl/vhdlScene');

function joinInstancePath(context, fallbackModule) {
  const root = typeof context?.rootModule === 'string' && context.rootModule
    ? context.rootModule : fallbackModule;
  if (!root) return '';
  const segments = Array.isArray(context?.instances) ? context.instances : [];
  return [root, ...segments].filter(Boolean).join('.');
}

// Attach source and hierarchy references to the same pre-layout Scope DTO the
// Block View consumes. These are copied from semantic Scope fields and the
// exact elaboration context; display labels and layout coordinates are never
// used to recover identity.
function attachPreparedSourceIndex(result, options = {}, moduleName = '') {
  const scope = result && result.scope;
  if (!scope || typeof scope !== 'object') return result;
  const ownerPath = joinInstancePath(options.instanceContext, moduleName);
  const ownerSegments = [
    typeof options.instanceContext?.rootModule === 'string' && options.instanceContext.rootModule
      ? options.instanceContext.rootModule : moduleName,
    ...(Array.isArray(options.instanceContext?.instances) ? options.instanceContext.instances : []),
  ].filter(Boolean);
  const ownerKey = JSON.stringify(ownerSegments);
  if (ownerPath) scope.instancePath = ownerPath;
  scope.instancePathSegments = ownerSegments;
  scope.instanceKey = ownerKey;
  if (scope.file) scope.definitionSource = { path: scope.file,
    line: Number.isSafeInteger(scope.line) ? scope.line : null };

  for (const block of Array.isArray(scope.blocks) ? scope.blocks : []) {
    if (!block || typeof block !== 'object') continue;
    const childSegment = typeof block.inst === 'string' ? block.inst : '';
    // Native Slang Scope currently serializes exact direct-child elaboration
    // segments in `inst`; the parent path comes from instanceContext.
    if (!block.instancePath && ownerPath && childSegment)
      block.instancePath = `${ownerPath}.${childSegment}`;
    if (!Array.isArray(block.instancePathSegments) && childSegment)
      block.instancePathSegments = [...ownerSegments, childSegment];
    if (!block.instanceKey && block.instancePathSegments)
      block.instanceKey = JSON.stringify(block.instancePathSegments);
    if (!block.instanceId && block.nodeId) block.instanceId = block.nodeId;
    if (!block.instanceId && result.provenance?.language === 'vhdl' && block.instancePath)
      block.instanceId = block.instancePath;
    if (!block.definitionSource && block.file)
      block.definitionSource = { path: block.file,
        line: Number.isSafeInteger(block.defLine) ? block.defLine : null };
    if (!block.instantiationSource && scope.file)
      block.instantiationSource = { path: scope.file,
        line: Number.isSafeInteger(block.line) ? block.line : null };
  }
  result.sourceIndex = {
    instancePath: ownerPath,
    instancePathSegments: ownerSegments,
    instanceKey: ownerKey,
    projectGeneration: result.projectGeneration ?? null,
    contextDigest: result.contextDigest || '',
    revision: result.revision ?? result.graphRevision ?? null,
    provenance: result.provenance || null,
    definitionSource: scope.definitionSource || null,
    instances: (Array.isArray(scope.blocks) ? scope.blocks : []).filter(block => block?.instancePath)
      .map(block => ({ instanceId: block.instanceId || null, nodeId: block.nodeId || null,
        instancePath: block.instancePath, instancePathSegments: block.instancePathSegments || null,
        instanceKey: block.instanceKey || '', moduleName: block.type || '',
        instanceName: block.inst || '', definitionSource: block.definitionSource || null,
        instantiationSource: block.instantiationSource || null })),
  };
  return result;
}

/**
 * VHDL Scope Adapter: projects published HdlFactStore snapshot into the canonical Scope DTO.
 */
function vhdlScopeAdapter(graph, moduleName, options = {}, deps = {}) {
  const { hdlSnapshotFor, native } = deps;
  const snapshot = typeof hdlSnapshotFor === 'function' ? hdlSnapshotFor(graph) : null;
  if (!snapshot) {
    const unavailable = new Error(
      'VHDL facts are unavailable; refresh the project so the frontend can publish them');
    unavailable.code = 'AIRTL_VHDL_FACTS_UNAVAILABLE';
    throw unavailable;
  }

  const sceneInstId = (options.instanceContext && options.instanceContext.instanceId) ||
    options.rootInstanceId || '';

  let built = null;
  try {
    built = vhdlScene.buildScope(snapshot, {
      ...options,
      rootInstanceId: sceneInstId,
      moduleName,
    });
  } catch (error) {
    if (typeof console !== 'undefined' && console.error) {
      console.error('[hdl-scope] buildScope failed: ' + (error && error.message));
    }
    return null;
  }
  if (!built || !built.root) return null;

  const nat = typeof native === 'function' ? native() : null;
  let layout = null;
  if (nat && typeof nat.layoutScope === 'function') {
    try {
      layout = nat.layoutScope(built.scope);
    } catch (error) {
      if (typeof console !== 'undefined' && console.error) {
        console.error('[hdl-scope] layoutScope failed: ' + (error && error.message));
      }
    }
  }

  const revision = snapshot.graphRevision || 0;
  const frontendResults = Array.isArray(snapshot.frontendResults) ? snapshot.frontendResults : [];
  const frontendComplete = frontendResults.every(result => result && result.analysisComplete !== false && result.status === 'ok');
  const isComplete = frontendComplete && !(built.scope && built.scope.complete === false);

  return attachPreparedSourceIndex({
    scope: built.scope,
    layout: layout || null,
    busView: !!options.busView,
    file: (built.root && built.root.sourceRange && built.root.sourceRange.path) || (built.scope && built.scope.file) || '',
    module: moduleName || (built.root && (built.root.entityName || built.root.title)) || '',
    unresolved: !!(built.root && built.root.unresolved),
    projectGeneration: snapshot.projectGeneration ?? null,
    contextDigest: snapshot.contextDigest || '',
    revision,
    complete: isComplete,
    provenance: {
      language: 'vhdl',
      source: 'hdl-facts',
      frontend: (frontendResults[0] && frontendResults[0].frontend) || 'airtl-vhdl-cpp',
      frontendVersion: (frontendResults[0] && frontendResults[0].frontendVersion) || '',
      frontendBuild: (frontendResults[0] && frontendResults[0].frontendBuild) || '',
      projectGeneration: snapshot.projectGeneration ?? null,
      contextDigest: snapshot.contextDigest || '',
      revision,
      complete: isComplete,
    },
    hdlFacts: true,
  }, options, moduleName);
}

/**
 * SystemVerilog Scope Adapter: retrieves Slang-elaborated scope and formats into the canonical Scope DTO.
 */
function svScopeAdapter(graph, moduleName, options = {}, deps = {}) {
  const { native, inferBlackboxPortDirections: resolveInferBlackbox } = deps;
  const nat = typeof native === 'function' ? native() : null;
  if (!nat) throw new Error('Airtl native library unavailable');

  const busView = !!options.busView;
  const inferBlackboxPortDirections = typeof options.inferBlackboxPortDirections === 'boolean'
    ? options.inferBlackboxPortDirections
    : (typeof resolveInferBlackbox === 'function' ? resolveInferBlackbox(options) !== false : true);
  const pp = options.parentParams;
  const ppObj = (pp && typeof pp === 'object' && !(pp instanceof Map)) ? pp
    : (pp instanceof Map ? Object.fromEntries(pp) : undefined);
  const nativeOptions = Object.assign(
    { busView, inferBlackboxPortDirections },
    ppObj ? { parentParams: ppObj } : {},
  );
  if (options.instanceContext) nativeOptions.instanceContext = options.instanceContext;

  if (typeof nat.graphRenderScope !== 'function') {
    const unavailable = new Error('The native graph scope query API is unavailable; rebuild Airtl before refreshing this project');
    unavailable.code = 'AIRTL_GRAPH_SCOPE_QUERY_UNAVAILABLE';
    throw unavailable;
  }
  const rawResult = nat.graphRenderScope(graph.handle, moduleName, nativeOptions);

  if (!rawResult) return null;

  if (rawResult.scope) {
    if (!rawResult.scope.module) rawResult.scope.module = rawResult.module || moduleName;
    if (!rawResult.scope.file) rawResult.scope.file = rawResult.file || '';
  }

  const revision = rawResult.revision ?? graph.analysisVersion ?? 1;
  const isComplete = !(rawResult.scope && rawResult.scope.complete === false);
  const provenance = rawResult.provenance || {};
  const contextDigest = (graph.compilationContext && graph.compilationContext.contextId) || rawResult.contextDigest || '';
  const projectGeneration = graph.projectGeneration ?? rawResult.projectGeneration ?? null;
  const isSlang = provenance.source === 'slang-elaboration';
  const hasAuthoritativeSlang = Boolean(
    (typeof graph.analysisVersion === 'string' && graph.analysisVersion.length > 0) ||
    (options.instanceContext && typeof options.instanceContext.analysisVersion === 'string' && options.instanceContext.analysisVersion.length > 0)
  );
  if (hasAuthoritativeSlang && !isSlang) {
    const unavailable = new Error(
      `Published Slang semantic facts are unavailable for '${moduleName}'; refusing text-parsing fallback`);
    unavailable.code = 'AIRTL_SLANG_FACTS_UNAVAILABLE';
    throw unavailable;
  }
  const provenanceSource = isSlang
    ? 'slang-elaboration'
    : (typeof provenance.source === 'string' && provenance.source ? provenance.source : 'frontend-unavailable');

  return attachPreparedSourceIndex({
    scope: rawResult.scope,
    layout: rawResult.layout || null,
    busView: !!rawResult.busView,
    inferBlackboxPortDirections,
    file: rawResult.file || '',
    module: rawResult.module || moduleName,
    unresolved: rawResult.unresolved || 0,
    projectGeneration,
    contextDigest,
    analysisVersion: graph.analysisVersion || '',
    revision,
    complete: isComplete,
    provenance: {
      language: provenance.language || 'systemverilog',
      source: provenanceSource,
      projectGeneration,
      contextDigest,
      revision,
      complete: isComplete,
    },
  }, options, moduleName);
}

/**
 * Unified Netlist Query Entry: dispatches based on authoritative fact ownership.
 * Downstream callers (Block Design, Testbench export, AI queries) call this entry.
 */
function createGraphRenderScope(deps = {}) {
  return function graphRenderScope(graph, moduleName, options = {}) {
    if (!graph || graph.disposed) return null;

    const { isVhdlTarget } = deps;
    const isVhdl = typeof isVhdlTarget === 'function' ? isVhdlTarget(graph, moduleName, options) : false;

    // Strict security rule: forceNative must NEVER bypass VHDL facts to retrieve legacy parser data.
    if (isVhdl) {
      return vhdlScopeAdapter(graph, moduleName, options, deps);
    }

    return svScopeAdapter(graph, moduleName, options, deps);
  };
}

module.exports = {
  createGraphRenderScope,
  vhdlScopeAdapter,
  svScopeAdapter,
  attachPreparedSourceIndex,
  joinInstancePath,
};
