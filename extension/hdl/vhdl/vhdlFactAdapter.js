'use strict';
// extension/hdl/vhdlFactAdapter.js
//
// Converts validated worker responses into Airtl-owned, language-neutral
// snapshot facts. It preserves IDs, provenance and completeness exactly as the
// frontend computed them; it never renumbers, renames, or merges identities.
//
// Validation performed here (in addition to the transport checks in
// vhdlFrontendClient):
//   * every fact carries id/kind, and reference targets either exist or are
//     explicitly unresolved;
//   * instance parent links resolve to an published instance;
//   * declared and effective type ids resolve when they claim to;
//   * facts never claim a source outside the captured context.
// A duplicate id with different content is a validation failure; the caller
// keeps the last good snapshot.

const path = require('path');

let sharedNativeBridge = null;
function getNativeBridge() {
  if (!sharedNativeBridge) sharedNativeBridge = require('../../core/native-bridge');
  return sharedNativeBridge;
}

class AdapterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
    Object.assign(this, details);
  }
}

const GROUPS = Object.freeze(['designUnits', 'types', 'symbols', 'references', 'instances',
  'ports', 'associations', 'expressions', 'assignments', 'processes', 'generates',
  'dependencies', 'connections']);

function pathKey(file) {
  const value = path.resolve(file).replace(/\\/g, '/');
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function validateFacts(response, context) {
  const verdict = getNativeBridge().vhdlValidateFacts(response, context || {});
  if (!verdict || !verdict.ok) {
    throw new AdapterError(
      (verdict && verdict.errorCode) || 'AIRTL_FACT_VALIDATION_FAILED',
      (verdict && verdict.errorMessage) || 'VHDL fact validation failed'
    );
  }
  const facts = (response && response.facts) || {};
  const byId = new Map();
  const index = {};
  for (const group of GROUPS) {
    const items = facts[group] === undefined ? [] : facts[group];
    index[group] = new Map();
    for (const fact of items) {
      if (byId.has(fact.id)) continue;
      byId.set(fact.id, fact);
      index[group].set(fact.id, fact);
    }
  }
  return { facts, index, byId };
}

// Wraps a Slang result into the same envelope without changing its meaning.
function slangFrontendResult(slang) {
  const hierarchyUsable = !!slang && slang.status !== 'failed' && slang.hierarchyUsable !== false;
  const designUnits = [];
  const instances = [];
  const ports = [];
  const associations = [];

  // 1. Definitions -> designUnits & definition-level ports (e.g. when top is VHDL)
  const defs = (slang && Array.isArray(slang.definitions)) ? slang.definitions
    : (slang && Array.isArray(slang.units)) ? slang.units : [];
  const seenPortIds = new Set();
  for (const def of defs) {
    if (!def) continue;
    const name = def.name || def.module || '';
    if (!name) continue;
    const defId = def.id || ('unit:' + name);
    const file = (def.location && def.location.file) || def.file || '';
    const line = (def.location && def.location.line) || def.line || 1;
    const col = (def.location && def.location.column) || def.column || 1;
    const sourceLoc = file ? {
      path: file,
      start: { line: Math.max(0, line - 1), character: Math.max(0, col - 1) },
      end: { line: Math.max(0, line - 1), character: Math.max(0, col - 1) },
    } : null;
    designUnits.push({
      id: defId,
      name,
      kind: def.kind || 'module',
      logicalLibrary: 'work',
      source: sourceLoc,
    });
    for (const p of Array.isArray(def.ports) ? def.ports : []) {
      if (!p || !p.name) continue;
      const portId = 'port:' + name + ':' + p.name;
      if (seenPortIds.has(portId)) continue;
      seenPortIds.add(portId);
      const dir = p.direction === 'output' ? 'out'
        : p.direction === 'input' ? 'in'
          : (p.direction === 'inout' || p.direction === 'ref') ? 'inout'
            : (p.mode || 'in');
      const isIface = p.busKind === 'interface';
      const w = typeof p.width === 'number' && p.width > 0 ? p.width : (isIface ? 0 : 1);
      ports.push({
        id: portId,
        name: p.name,
        definitionId: defId,
        unitName: name,
        logicalLibrary: 'work',
        mode: dir,
        width: w,
        widthStatus: typeof p.width === 'number' && (p.width > 0 || isIface) ? 'resolved' : 'unknown',
        typeName: p.type || (isIface ? (p.busType || 'interface') : 'logic'),
        source: sourceLoc,
      });
    }
  }

  // 2. Instances & ports & connections
  const rawInsts = (slang && Array.isArray(slang.instances)) ? slang.instances : [];
  for (const inst of rawInsts) {
    if (!inst) continue;
    const pathStr = inst.path || inst.name || '';
    const id = inst.id || ('inst:' + pathStr);
    const parentId = inst.parentId !== undefined ? inst.parentId
      : (inst.parentPath ? ('inst:' + inst.parentPath) : '');
    const instName = inst.instanceName || inst.name || '';
    const entityName = inst.entityName || inst.module || '';
    const defFile = (inst.definition && inst.definition.file) || (inst.instantiation && inst.instantiation.file) || '';
    const defLine = (inst.definition && inst.definition.line) || (inst.instantiation && inst.instantiation.line) || 1;
    const defCol = (inst.definition && inst.definition.column) || (inst.instantiation && inst.instantiation.column) || 1;
    const definitionId = inst.definitionId || ('unit:' + entityName);

    instances.push({
      id,
      // Preserve the compiler's exact elaborated hierarchy path. Consumers
      // use it to join source-tree nodes to prepared Block View scopes; names
      // and declaration lines alone are not an instance identity.
      path: pathStr,
      parentId,
      instanceName: instName,
      entityName,
      // Keep elaborated overrides on the exact instance fact. This includes
      // distinct values for separate generate-for iterations.
      parameters: Array.isArray(inst.parameters) ? inst.parameters : [],
      definitionId,
      bindingState: inst.bindingState || (inst.status === 'resolved' ? 'bound' : 'unresolved'),
      unresolvedReason: inst.unresolvedReason || (inst.status === 'unresolved' ? 'unresolved SystemVerilog module' : ''),
      source: defFile ? {
        path: defFile,
        start: { line: Math.max(0, defLine - 1), character: Math.max(0, defCol - 1) },
        end: { line: Math.max(0, defLine - 1), character: Math.max(0, defCol - 1) },
      } : null,
    });

    for (const p of inst.ports || []) {
      const portId = 'port:' + entityName + ':' + p.name;
      if (!seenPortIds.has(portId)) {
        seenPortIds.add(portId);
        ports.push({
          id: portId,
          name: p.name,
          definitionId,
          unitName: entityName,
          logicalLibrary: 'work',
          mode: p.direction === 'output' ? 'out' : p.direction === 'input' ? 'in'
            : (p.direction === 'inout' || p.direction === 'ref') ? 'inout' : (p.mode || 'in'),
          width: typeof p.width === 'number' ? p.width : 1,
          widthStatus: typeof p.width === 'number' ? 'resolved' : 'unknown',
          typeName: p.type || 'logic',
          source: defFile ? {
            path: defFile,
            start: { line: Math.max(0, defLine - 1), character: 0 },
            end: { line: Math.max(0, defLine - 1), character: 0 },
          } : null,
        });
      }
    }

    for (const c of inst.connections || []) {
      const formal = c.port;
      const actual = c.expression;
      const assocId = 'assoc:' + id + ':' + formal;
      associations.push({
        id: assocId,
        instanceId: id,
        formal,
        formalSymbolId: 'port:' + entityName + ':' + formal,
        bindingState: c.connected ? 'bound' : 'unresolved',
        actual: { kind: 'name', text: actual },
        elementMap: { kind: 'whole' },
      });
    }
  }

  // Fallback if top-level ports were provided
  for (const p of (slang && Array.isArray(slang.ports)) ? slang.ports : []) {
    if (p && p.id && !ports.some(ep => ep.id === p.id)) ports.push(p);
  }
  for (const a of (slang && Array.isArray(slang.associations)) ? slang.associations : []) {
    if (a && a.id && !associations.some(ea => ea.id === a.id)) associations.push(a);
  }

  return {
    language: 'systemverilog',
    frontend: 'slang',
    frontendVersion: (slang && slang.frontendVersion) || '',
    frontendBuild: (slang && slang.frontendBuild) || '',
    status: hierarchyUsable ? (slang.analysisComplete === false ? 'partial' : 'ok') : 'failed',
    hierarchyUsable,
    analysisComplete: !!(slang && slang.analysisComplete !== false),
    facts: {
      designUnits,
      types: [], symbols: [], references: [],
      instances,
      ports,
      associations,
      expressions: [], assignments: [], processes: [], generates: [], dependencies: [],
    },
    incomplete: (slang && slang.incomplete) || [],
    diagnostics: (slang && slang.diagnostics) || [],
  };
}

// Builds the language-neutral snapshot envelope accepted by
// graphApplyHdlFacts.
function buildSnapshot(context, results, options = {}) {
  if (!context) throw new AdapterError('AIRTL_FACT_VALIDATION_FAILED', 'a captured context is required');
  const frontendResults = [];
  for (const result of results || []) {
    if (!result) continue;
    frontendResults.push({
      language: result.language,
      frontend: result.frontend,
      frontendVersion: result.frontendVersion || '',
      frontendBuild: result.frontendBuild || '',
      status: result.status,
      analysisComplete: !!result.analysisComplete,
      hierarchyUsable: !!result.hierarchyUsable,
      facts: result.facts || {},
      incomplete: result.incomplete || [],
      diagnostics: result.diagnostics || [],
    });
  }
  const sources = (context.sourceUnits || []).map(unit => ({ path: unit.path,
    revision: unit.revision }));
  return {
    schemaVersion: 1,
    projectId: context.projectId,
    projectGeneration: context.projectGeneration,
    graphRevision: Number.isFinite(options.graphRevision) ? options.graphRevision : 1,
    contextDigest: context.contextDigest,
    sourceRevisions: sources,
    frontendResults,
  };
}

// Semantic view for editor providers: only facts relevant to one document.
function semanticView(response, documentPath, context) {
  // A captured project context validates every declared source; without one,
  // the view is restricted to the open document itself.
  const sources = context && context.sourceUnits ? context.sourceUnits
    : [{ path: documentPath }];
  let normalized = response;
  if (response && Array.isArray(response.frontendResults)) {
    const aggregated = {};
    for (const g of GROUPS) aggregated[g] = [];
    for (const fr of response.frontendResults) {
      if (fr && fr.facts) {
        for (const g of GROUPS) {
          if (Array.isArray(fr.facts[g])) aggregated[g].push(...fr.facts[g]);
        }
      }
    }
    normalized = Object.assign({}, response, {
      status: response.status || 'ok',
      facts: aggregated,
      diagnostics: response.frontendResults.flatMap(fr => fr.diagnostics || []),
    });
  }
  const { index } = validateFacts(normalized, { sourceUnits: sources });
  const key = pathKey(documentPath);
  const inDocument = fact => fact && fact.source && fact.source.path &&
    pathKey(fact.source.path) === key;
  return {
    projectGeneration: response.projectGeneration,
    contextDigest: response.contextDigest,
    documentVersion: response.documentVersion === undefined ? -1 : response.documentVersion,
    // Editor views include port/type declarations as well: they are named
    // declarations the providers must locate and hover by source range.
    declarations: [...index.symbols.values(), ...index.types.values(),
      ...(index.ports ? index.ports.values() : [])].filter(inDocument),
    references: [...index.references.values()].filter(inDocument),
    diagnostics: normalized.diagnostics || response.diagnostics || [],
    completeness: normalized.status === 'ok' ? 'complete'
      : normalized.status === 'partial' ? 'partial' : 'unavailable',
    // The provider resolves type ids through index.types (a Map of published
    // type facts); never mutate the validated index.
    index,
  };
}

module.exports = {
  GROUPS, AdapterError, validateFacts, buildSnapshot, semanticView, slangFrontendResult, pathKey,
};
