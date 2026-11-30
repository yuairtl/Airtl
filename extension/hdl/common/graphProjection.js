'use strict';
// extension/hdl/graphProjection.js
//
// Pure mapping from published HDL facts to Block Design display objects.
// It never parses source text, never mutates the fact snapshot, and never
// merges two relationships just because their names or widths coincide.
//
// The projection is deterministic: the same snapshot and root instance always
// produce the same node/pin/edge ids. Layout and routing may later move
// coordinates, but they cannot change semantic ids or relationships.

const { pathKey } = require('../../core/pathKey');

let sharedNativeBridge = null;
function getNativeBridge() {
  if (!sharedNativeBridge) sharedNativeBridge = require('../../core/native-bridge');
  return sharedNativeBridge;
}

const STABLE_ID_CACHE_MAX = 16384;
const CLASSIFY_CACHE_MAX = 8192;
const stableIdCache = new Map();
const classifyCache = new Map();

function memoSet(cache, limit, key, value) {
  if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

function stableIdCacheKey(prefix, parts) {
  let key = String(prefix);
  for (let i = 0; i < parts.length; ++i) {
    const p = parts[i];
    key += '\0' + (p === null || p === undefined ? '' : String(p));
  }
  return key;
}

function stableId(prefix, parts) {
  const normParts = Array.isArray(parts) ? parts : [];
  const key = stableIdCacheKey(prefix, normParts);
  const hit = stableIdCache.get(key);
  if (hit !== undefined) return hit;
  const computed = getNativeBridge().hdlStableId(String(prefix), normParts);
  return memoSet(stableIdCache, STABLE_ID_CACHE_MAX, key, computed);
}

function buildIndex(facts) {
  const byId = new Map();
  const byGroup = new Map();
  for (const [group, items] of Object.entries(facts || {})) {
    if (!Array.isArray(items)) continue;
    byGroup.set(group, items);
    for (const item of items) if (item && item.id && !byId.has(item.id)) byId.set(item.id, item);
  }
  return { byId, byGroup };
}

function isWidthKnown(sym) {
  if (!sym) return false;
  if (sym.widthStatus === 'unknown') return false;
  if (sym.width === null || sym.width === undefined) return false;
  return typeof sym.width === 'number' && Number.isFinite(sym.width) && sym.width >= 0;
}

function extractConnectionSymbols(connection, symbolMap) {
  let symObj = symbolMap;
  if (symbolMap instanceof Map) {
    symObj = {};
    const srcId = connection ? (connection.sourceSymbolId || connection.formalSymbolId) : '';
    const tgtId = connection ? (connection.targetSymbolId || connection.actualSymbolId) : '';
    if (srcId && symbolMap.has(srcId)) symObj[srcId] = symbolMap.get(srcId);
    if (tgtId && symbolMap.has(tgtId)) symObj[tgtId] = symbolMap.get(tgtId);
  }
  return symObj || {};
}

function classifyConnection(connection, assoc, assign, symbolMap) {
  const symObj = extractConnectionSymbols(connection, symbolMap);
  let cacheKey = '';
  try {
    cacheKey = JSON.stringify([connection || null, assoc || null, assign || null, symObj]);
  } catch (_) {
    cacheKey = '';
  }
  if (cacheKey) {
    const hit = classifyCache.get(cacheKey);
    if (hit !== undefined) return hit;
  }
  const classified = getNativeBridge().hdlClassifyConnection(connection, assoc, assign, symObj);
  if (cacheKey) memoSet(classifyCache, CLASSIFY_CACHE_MAX, cacheKey, classified);
  return classified;
}

function normalizePortDirection(port) {
  const raw = typeof port?.mode === 'string' && port.mode.trim()
    ? port.mode.trim().toLowerCase()
    : (typeof port?.direction === 'string' && port.direction.trim() ? port.direction.trim().toLowerCase() : '');
  if (!raw) return 'unknown';
  return raw;
}

function projectFactsToGraph(snapshot, options = {}) {
  // A snapshot is either the graphApplyHdlFacts envelope or a facts object.
  const frontends = snapshot && Array.isArray(snapshot.frontendResults)
    ? snapshot.frontendResults : [{ facts: snapshot && snapshot.facts ? snapshot.facts : snapshot }];
  const merged = {};
  for (const frontend of frontends) {
    const facts = (frontend && frontend.facts) || {};
    for (const group of Object.keys(facts)) {
      if (!Array.isArray(facts[group])) continue;
      for (const fact of facts[group]) {
        if (!merged[group]) merged[group] = [];
        merged[group].push(fact);
      }
    }
  }
  const index = buildIndex(merged);
  const rootInstanceId = options.rootInstanceId || '';
  const reachable = new Set();
  if (rootInstanceId) {
    if (options.onlyDirectChildren) {
      reachable.add(rootInstanceId);
      for (const instance of index.byGroup.get('instances') || []) {
        if (instance.parentId === rootInstanceId && instance.id) reachable.add(instance.id);
      }
    } else {
      const queue = [rootInstanceId];
      while (queue.length) {
        const current = queue.shift();
        if (reachable.has(current)) continue;
        reachable.add(current);
        for (const instance of index.byGroup.get('instances') || []) {
          if (instance.parentId === current && instance.id) queue.push(instance.id);
        }
      }
    }
  }
  const instances = (index.byGroup.get('instances') || []).filter(instance =>
    !rootInstanceId || reachable.has(instance.id));
  const allPorts = index.byGroup.get('ports') || [];
  const portsByDef = new Map();
  const portById = new Map();
  for (const port of allPorts) {
    if (!port) continue;
    if (port.id && !portById.has(port.id)) portById.set(port.id, port);
    if (port.definitionId) {
      let arr = portsByDef.get(port.definitionId);
      if (!arr) { arr = []; portsByDef.set(port.definitionId, arr); }
      arr.push(port);
    }
  }
  const associations = index.byGroup.get('associations') || [];
  const assocByInst = new Map();
  const assocById = new Map();
  const assocByInstFormal = new Map();
  for (const assoc of associations) {
    if (!assoc) continue;
    if (assoc.id && !assocById.has(assoc.id)) assocById.set(assoc.id, assoc);
    if (assoc.instanceId) {
      let arr = assocByInst.get(assoc.instanceId);
      if (!arr) { arr = []; assocByInst.set(assoc.instanceId, arr); }
      arr.push(assoc);
      if (assoc.formalSymbolId) {
        const k = assoc.instanceId + '\0' + assoc.formalSymbolId;
        if (!assocByInstFormal.has(k)) assocByInstFormal.set(k, assoc);
      }
    }
  }
  const assignments = index.byGroup.get('assignments') || [];
  const assignById = new Map();
  for (const as of assignments) {
    if (as && as.id && !assignById.has(as.id)) assignById.set(as.id, as);
  }

  const designUnits = index.byGroup.get('designUnits') || [];
  const crossLangUnitByName = new Map();
  const crossLangUnitByLower = new Map();
  const ambiguousLowerNames = new Set();
  for (const unit of designUnits) {
    if (!unit || !unit.id || !unit.name) continue;
    // Cross-language lookup targets non-VHDL design units (e.g. Slang modules/vendor cells).
    const isSlangOrExternal = String(unit.id).startsWith('unit:') && unit.kind !== 'entity' && unit.kind !== 'architecture';
    if (!isSlangOrExternal) continue;
    const prev = crossLangUnitByName.get(unit.name);
    const hasPorts = portsByDef.has(unit.id);
    if (!prev || (!portsByDef.has(prev.id) && hasPorts)) {
      crossLangUnitByName.set(unit.name, unit);
    }
    const lower = unit.name.toLowerCase();
    if (!ambiguousLowerNames.has(lower)) {
      const prevLow = crossLangUnitByLower.get(lower);
      if (!prevLow) crossLangUnitByLower.set(lower, unit);
      else if (prevLow.name !== unit.name) {
        crossLangUnitByLower.delete(lower);
        ambiguousLowerNames.add(lower);
      } else if (!portsByDef.has(prevLow.id) && hasPorts) {
        crossLangUnitByLower.set(lower, unit);
      }
    }
  }

  const nodes = [];
  const ports = [];
  const nodeByInstance = new Map();
  const pinIdByNodeAndPort = new Map();
  for (const instance of instances) {
    // Port facts belong to the bound entity definition, while instance identity
    // also carries the architecture. Prefer the entity definition when the
    // facts publish it so pins resolve without guessing.
    let definitionId = instance.entityDefinitionId || instance.definitionId || '';
    let crossLangUnit = null;
    if (!definitionId && instance.entityName) {
      const candidate = crossLangUnitByName.get(instance.entityName) ||
        crossLangUnitByLower.get(String(instance.entityName).toLowerCase()) || null;
      if (candidate && (portsByDef.has(candidate.id) || (candidate.source && candidate.source.path))) {
        crossLangUnit = candidate;
        definitionId = candidate.id;
      }
    }
    const portLookupDefId = definitionId || instance.componentDefinitionId || '';
    const nodeId = stableId('node', [instance.id, definitionId]);
    const effectiveSource = (crossLangUnit && crossLangUnit.source && crossLangUnit.source.path)
      ? crossLangUnit.source : (instance.source || null);
    const node = {
      id: nodeId, instanceId: instance.id, definitionId,
      entityName: instance.entityName || '',
      parentId: instance.parentId || '',
      title: instance.instanceName || instance.entityName || '',
      sourceRange: effectiveSource,
      ports: [],
    };
    const formalPorts = portLookupDefId ? (portsByDef.get(portLookupDefId) || []) : [];
    const instAssociations = assocByInst.get(instance.id) || [];
    for (const port of formalPorts) {
      const portId = stableId('pin', [nodeId, port.id]);
      pinIdByNodeAndPort.set(nodeId + '\0' + port.id, portId);
      const assoc = instAssociations.find(a =>
        (a.formalSymbolId && a.formalSymbolId === port.id) ||
        (a.formal && a.formal.toLowerCase() === (port.name || '').toLowerCase()));
      let width = port.width;
      let widthStatus = port.widthStatus || 'unknown';
      if (assoc && assoc.elementMap && typeof assoc.elementMap.count === 'number') {
        width = assoc.elementMap.count;
        widthStatus = 'resolved';
      }
      const direction = normalizePortDirection(port);
      const pin = {
        id: portId, symbolId: port.id, nodeId, instanceId: instance.id,
        side: direction === 'in' ? 'left' : 'right',
        label: port.name || port.label || '',
        direction,
        width: typeof width === 'number' && Number.isFinite(width) ? width : 0,
        widthLabel: width === null || width === undefined ? 'unknown' : String(width),
        widthStatus,
        elementMap: (assoc && assoc.elementMap) || null,
      };
      ports.push(pin);
      node.ports.push(portId);
    }
    let sourceLocation = null;
    if (effectiveSource && effectiveSource.path) {
      const key = pathKey(effectiveSource.path);
      sourceLocation = { path: effectiveSource.path, line: effectiveSource.start &&
        effectiveSource.start.line, character: effectiveSource.start &&
        effectiveSource.start.character, key };
    }
    // A boundary marker: the projection states whether a definition exists.
    if (!definitionId && instance.bindingState !== 'bound') {
      node.unresolved = true;
      node.unresolvedReason = instance.unresolvedReason || 'unresolved boundary';
    }
    node.sourceLocation = sourceLocation;
    nodes.push(node);
    nodeByInstance.set(instance.id, node);
  }
  // Display connections are derived only from connection/association facts.
  // Every fact id is preserved; distinct relationships are never merged.
  const displayConnections = [];
  const symbolMap = new Map();
  for (const s of index.byGroup.get('symbols') || []) if (s && s.id) symbolMap.set(s.id, s);
  for (const p of allPorts) if (p && p.id && !symbolMap.has(p.id)) symbolMap.set(p.id, p);

  for (const connection of index.byGroup.get('connections') || []) {
    if (!connection) continue;
    if (rootInstanceId && !reachable.has(connection.instanceId)) continue;
    const kind = connection.relationshipKind || 'unknown';
    const assoc = assocById.get(connection.id) ||
      (connection.instanceId && connection.formalSymbolId
        ? assocByInstFormal.get(connection.instanceId + '\0' + connection.formalSymbolId)
        : undefined);
    let assign = assignById.get(connection.id);
    if (!assign && Array.isArray(connection.factIds)) {
      for (const fid of connection.factIds) {
        const found = assignById.get(fid);
        if (found) { assign = found; break; }
      }
    }

    const classified = classifyConnection(connection, assoc, assign, symbolMap);

    const sourcePort = connection.formalSymbolId ? portById.get(connection.formalSymbolId) : undefined;
    const targetPort = connection.targetSymbolId ? portById.get(connection.targetSymbolId) : undefined;
    const node = nodeByInstance.get(connection.instanceId);
    const ownerKey = node ? node.id : connection.instanceId;
    const resolvePinId = port => {
      if (!port) return undefined;
      const cached = pinIdByNodeAndPort.get(ownerKey + '\0' + port.id);
      return cached !== undefined ? cached : stableId('pin', [ownerKey, port.id]);
    };
    const edge = {
      id: stableId('rel', [connection.id, kind]),
      factIds: Array.isArray(connection.factIds) && connection.factIds.length
        ? connection.factIds.slice() : [connection.id],
      relationshipKind: kind,
      visualStyle: classified.visualStyle,
      linePattern: classified.linePattern,
      isSlice: classified.isSlice,
      incomplete: classified.incomplete,
      elementMap: classified.elementMap,
      instanceId: connection.instanceId || '',
      sourcePortId: resolvePinId(sourcePort),
      targetPortId: resolvePinId(targetPort),
      sourceSymbolId: connection.sourceSymbolId || '',
      targetSymbolId: connection.targetSymbolId || '',
      label: connection.sourceName || connection.targetName || '',
    };
    displayConnections.push(edge);
  }
  const incompleteScopes = [];
  for (const frontend of frontends) {
    for (const item of (frontend && frontend.incomplete) || []) {
      if (!item) continue;
      incompleteScopes.push({ id: item.scopeId || '', reason: item.reason || '',
        factGroup: item.factGroup || '' });
    }
  }
  return {
    projectGeneration: snapshot && snapshot.projectGeneration !== undefined ? snapshot.projectGeneration : 0,
    graphRevision: snapshot && snapshot.graphRevision !== undefined ? snapshot.graphRevision : 0,
    contextDigest: snapshot && snapshot.contextDigest ? snapshot.contextDigest : '',
    nodes,
    ports,
    displayConnections,
    incompleteScopes,
  };
}

module.exports = { projectFactsToGraph, stableId, pathKey, classifyConnection, isWidthKnown };
