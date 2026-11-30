'use strict';
// extension/hdl/vhdlScene.js
//
// Block Design scene for VHDL projects, derived exclusively from published HDL
// facts plus Airtl's existing LayoutScope geometry.
//
// Fact use:
//   * nodes and pins come from published instance/port facts;
//   * nets group endpoints by the resolved actual symbol identity (never by
//     name or width): a port map contributes its formal pin and the actual
//     symbol, a signal assignment its target and source symbols;
//   * slice / bit-range mappings (e.g. s(7 downto 4), s(3 downto 0)) maintain
//     distinct nets with elementMap metadata and dashed linePattern, avoiding
//     lossy net aggregation;
//   * full-width matching connections are rendered with solid linePattern;
//   * connections with unknown or mismatched widths are explicitly marked
//     with incomplete: true and linePattern: 'unknown' (never defaulting to solid);
//   * incomplete scopes become scene diagnostics.
//
// Layout use: the native LayoutScope engine computes coordinates and routes
// from the scope we build. Coordinates are presentation only; they cannot alter
// semantic ids or relationships.

const path = require('path');
const { projectFactsToGraph, stableId, classifyConnection } = require('../common/graphProjection');

const PIN_TOP = 24, PIN_DY = 14, BOX_W = 150, BOX_H = 62;

function pathKey(file) {
  const value = path.resolve(file).replace(/\\/g, '/');
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function widthOf(port) {
  if (!port) return 0;
  const fromLabel = Number.parseInt(port.widthLabel, 10);
  if (Number.isFinite(fromLabel) && fromLabel > 0) return fromLabel;
  const fromWidth = Number(port.width);
  return Number.isFinite(fromWidth) && fromWidth > 0 ? Math.trunc(fromWidth) : 0;
}
function labelOf(name, width) { return width > 1 ? `${name}[${width}]` : name; }
function truncate(value, limit) {
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
}

function extractInstances(facts) {
  if (!facts) return [];
  if (Array.isArray(facts.frontendResults)) {
    return facts.frontendResults.flatMap(fr => (fr && fr.facts && fr.facts.instances) || []);
  }
  if (Array.isArray(facts.instances)) return facts.instances;
  if (facts.facts && Array.isArray(facts.facts.instances)) return facts.facts.instances;
  return [];
}

function extractAssociations(facts) {
  if (!facts) return [];
  if (Array.isArray(facts.frontendResults)) {
    return facts.frontendResults.flatMap(fr => (fr && fr.facts && fr.facts.associations) || []);
  }
  if (Array.isArray(facts.associations)) return facts.associations;
  if (facts.facts && Array.isArray(facts.facts.associations)) return facts.facts.associations;
  return [];
}

function extractAssignments(facts) {
  if (!facts) return [];
  if (Array.isArray(facts.frontendResults)) {
    return facts.frontendResults.flatMap(fr => (fr && fr.facts && fr.facts.assignments) || []);
  }
  if (Array.isArray(facts.assignments)) return facts.assignments;
  if (facts.facts && Array.isArray(facts.facts.assignments)) return facts.facts.assignments;
  return [];
}

function extractSymbols(facts) {
  if (!facts) return [];
  if (Array.isArray(facts.frontendResults)) {
    return facts.frontendResults.flatMap(fr => (fr && fr.facts && fr.facts.symbols) || []);
  }
  if (Array.isArray(facts.symbols)) return facts.symbols;
  if (facts.facts && Array.isArray(facts.facts.symbols)) return facts.facts.symbols;
  return [];
}

function extractPorts(facts) {
  if (!facts) return [];
  if (Array.isArray(facts.frontendResults)) {
    return facts.frontendResults.flatMap(fr => (fr && fr.facts && fr.facts.ports) || []);
  }
  if (Array.isArray(facts.ports)) return facts.ports;
  if (facts.facts && Array.isArray(facts.facts.ports)) return facts.facts.ports;
  return [];
}

function resolveRootInstance(facts, options = {}) {
  if (options.rootInstanceId) return options.rootInstanceId;
  const instances = extractInstances(facts);
  if (!instances.length) return '';
  if (options.instanceContext && Array.isArray(options.instanceContext.instances)) {
    const rootName = options.instanceContext.rootModule || '';
    let cur = instances.find(i => (!i.parentId && (!rootName || i.entityName === rootName || i.instanceName === rootName))) ||
              instances.find(i => !i.parentId) || instances[0];
    for (const instName of options.instanceContext.instances) {
      if (!instName) continue;
      const candidates = instances.filter(i => i.parentId === (cur ? cur.id : '') && i.instanceName === instName);
      if (candidates.length === 1) {
        cur = candidates[0];
      } else if (candidates.length > 1) {
        throw new Error('Ambiguous instance in context: ' + instName);
      } else {
        throw new Error('Instance context changed; reopen its parent: ' + instName);
      }
    }
    return cur ? cur.id : '';
  }
  if (options.moduleName) {
    const candidates = instances.filter(i => i.entityName === options.moduleName || i.instanceName === options.moduleName);
    const topCand = candidates.find(i => !i.parentId);
    if (topCand) return topCand.id;
    if (candidates.length === 1) return candidates[0].id;
    if (candidates.length > 1) {
      throw new Error(`Ambiguous module '${options.moduleName}' across instances: ${candidates.map(c => c.instanceName || c.id).join(', ')}`);
    }
  }
  const top = instances.find(i => !i.parentId);
  return top ? top.id : (instances[0] ? instances[0].id : '');
}

function isRootNode(node, rootInstanceId) {
  return rootInstanceId ? node.instanceId === rootInstanceId : !node.parentId;
}

// Builds the language-neutral layout input. `netKey` is the resolved actual
// symbol id; two endpoints join a net only when that identity is identical.
function buildScope(facts, options = {}) {
  const rootInstanceId = resolveRootInstance(facts, options);
  const projection = projectFactsToGraph(facts, { ...options, rootInstanceId, onlyDirectChildren: true });
  const root = projection.nodes.find(node => isRootNode(node, rootInstanceId)) || null;
  const nodes = projection.nodes.filter(node => node !== root && (!root || node.parentId === root.instanceId));
  const ports = projection.ports || [];
  const nodeByInstance = new Map(projection.nodes.map(n => [n.instanceId, n]));
  const associations = extractAssociations(facts);
  const assignments = extractAssignments(facts);
  const symbolMap = new Map();
  for (const s of extractSymbols(facts)) if (s && s.id) symbolMap.set(s.id, s);
  for (const p of extractPorts(facts)) if (p && p.id && !symbolMap.has(p.id)) symbolMap.set(p.id, p);

  // Airtl LayoutScope gets a flat pin list per block, in port order.
  const blocks = nodes.map(node => {
    const nodePorts = ports.filter(port => port.nodeId === node.id);
    const ordered = [...nodePorts.filter(port => port.direction === 'in'),
      ...nodePorts.filter(port => port.direction !== 'in')];
    const blockKey = node.title || node.instanceId || node.id;
    return {
      key: blockKey,
      nodeId: node.id,
      ...(node.ownerNodeId ? { ownerNodeId: node.ownerNodeId } : {}),
      type: node.entityName || 'unit',
      inst: node.title || node.instanceId,
      file: node.sourceRange ? node.sourceRange.path : '',
      defLine: node.sourceRange && node.sourceRange.start ? node.sourceRange.start.line + 1 : 0,
      line: node.sourceRange && node.sourceRange.start ? node.sourceRange.start.line + 1 : 0,
      unresolved: !!node.unresolved,
      unresolvedReason: node.unresolvedReason || '',
      instancePath: node.instanceId,
      constPins: [],
      ports: ordered.map(port => {
        const dir = port.direction || 'unknown';
        return {
          name: port.label,
          dir,
          dirSource: dir !== 'unknown' ? 'frontend' : 'unknown',
          width: widthOf(port),
          symbolId: port.symbolId,
          pinId: port.id,
        };
      }),
    };
  });
  // Boundary pads: the root's own interface ports.
  const boundary = [];
  if (root) {
    for (const port of ports.filter(port => port.nodeId === root.id)) {
      const dir = port.direction || 'unknown';
      boundary.push({ name: port.label, dir,
        dirSource: dir !== 'unknown' ? 'frontend' : 'unknown',
        width: widthOf(port), symbolId: port.symbolId });
    }
  }
  // Nets are grouped by resolved symbol identity (or distinct slice mapping).
  // Slices to the same signal maintain their own distinct net and elementMap.
  const netMap = new Map();
  const ensureNet = (key, netId, meta = {}) => {
    if (!key) return null;
    let net = netMap.get(key);
    if (!net) {
      const isUnknown = meta.linePattern === 'unknown' || meta.incomplete || meta.style === 'unknown';
      net = {
        id: netId || ('sig:' + key),
        name: '',
        style: meta.style || (isUnknown ? 'unknown' : 'normal'),
        linePattern: meta.linePattern ? meta.linePattern : (isUnknown ? 'unknown' : (meta.bitSelect ? 'dashed' : 'solid')),
        lineWeight: 'normal',
        colorRole: 'normal',
        relationshipKind: meta.relationshipKind || 'unknown',
        bitSelect: !!meta.bitSelect,
        incomplete: !!meta.incomplete || isUnknown,
        elementMap: meta.elementMap || null,
        width: (meta.elementMap && typeof meta.elementMap.count === 'number') ? meta.elementMap.count : 0,
        factIds: [],
        pins: [],
      };
      netMap.set(key, net);
    } else {
      if (meta.elementMap && !net.elementMap) net.elementMap = meta.elementMap;
      if (meta.elementMap && typeof meta.elementMap.count === 'number' && (!net.width || net.width === 0)) {
        net.width = meta.elementMap.count;
      }
      if (meta.bitSelect) net.bitSelect = true;
      if (meta.incomplete) net.incomplete = true;
      if (meta.linePattern === 'unknown') net.linePattern = 'unknown';
    }
    return net;
  };
  const pushPin = (net, pin) => {
    if (!net) return;
    for (const existing of net.pins)
      if (existing.blk === pin.blk && existing.port === pin.port && existing.bnd === pin.bnd) return;
    net.pins.push(pin);
  };
  for (const connection of facts && facts.frontendResults
    ? Object.values(facts.frontendResults).flatMap(item => (item.facts && item.facts.connections) || [])
    : (Array.isArray(facts && facts.connections) ? facts.connections
      : (facts && facts.facts && facts.facts.connections) || [])) {
    if (!connection) continue;
    const targetNode = connection.instanceId ? nodeByInstance.get(connection.instanceId) : null;
    if (connection.instanceId && !targetNode) continue;
    // A port-map attached to `root` itself belongs to root's parent scope, not root's interior.
    if (connection.actualSymbolId && root && targetNode === root) continue;

    const assoc = associations.find(a =>
      a.id === connection.id ||
      (connection.formalSymbolId && a.instanceId === connection.instanceId && a.formalSymbolId === connection.formalSymbolId));
    const assign = assignments.find(as =>
      as.id === connection.id ||
      (Array.isArray(connection.factIds) && connection.factIds.includes(as.id)));

    const classified = classifyConnection(connection, assoc, assign, symbolMap);

    if (connection.actualSymbolId) {
      const sliceKey = classified.isSlice ? (assoc ? assoc.id : connection.id) : '';
      const netKey = classified.isSlice ? (connection.actualSymbolId + ':slice:' + sliceKey) : connection.actualSymbolId;
      const netId = 'sig:' + netKey;
      const net = ensureNet(netKey, netId, classified);

      const formalName = (assoc && assoc.formal) || connection.formalName || '';
      const formal = targetNode
        ? (ports.find(port => port.symbolId === connection.formalSymbolId &&
            port.nodeId === targetNode.id &&
            port.nodeId !== (root && root.id)) ||
           (formalName
             ? ports.find(port => port.nodeId === targetNode.id &&
                 port.nodeId !== (root && root.id) &&
                 String(port.label || '').toLowerCase() === formalName.toLowerCase())
             : undefined))
        : undefined;
      if (formal) {
        const block = blocks.find(candidate => candidate.nodeId === formal.nodeId || candidate.key === formal.nodeId);
        if (block) pushPin(net, { blk: block.key, port: formal.label });
        if (net && (!net.width || net.width === 0)) {
          const w = widthOf(formal);
          if (w > 0) net.width = w;
        }
      }
      const boundaryPort = boundary.find(entry => entry.symbolId === connection.actualSymbolId);
      if (boundaryPort) {
        pushPin(net, { bnd: boundaryPort.name });
        if (net && (!net.width || net.width === 0)) {
          const w = widthOf(boundaryPort);
          if (w > 0) net.width = w;
        }
      }

      if (net && !net.name) {
        const sym = symbolMap.get(connection.actualSymbolId);
        net.name = (sym && sym.name) || (formal && formal.label) || '';
      }
      if (net) net.factIds.push(connection.id);
      if (net && (connection.actualName || connection.sourceName)) {
        net.name = connection.actualName || connection.sourceName;
      }
    } else if (connection.targetSymbolId) {
      const sliceKey = classified.isSlice ? (assign ? assign.id : connection.id) : '';
      const netKey = classified.isSlice ? (connection.targetSymbolId + ':slice:' + sliceKey) : connection.targetSymbolId;
      const netId = 'sig:' + netKey;
      const net = ensureNet(netKey, netId, classified);

      if (net) {
        const target = targetNode
          ? ports.find(port => port.symbolId === connection.targetSymbolId &&
              port.nodeId === targetNode.id &&
              port.nodeId !== (root && root.id))
          : undefined;
        if (target) {
          const block = blocks.find(candidate => candidate.nodeId === target.nodeId || candidate.key === target.nodeId);
          if (block) pushPin(net, { blk: block.key, port: target.label });
          if (!net.width || net.width === 0) {
            const w = widthOf(target);
            if (w > 0) net.width = w;
          }
        }
        const boundaryPort = boundary.find(entry => entry.symbolId === connection.targetSymbolId);
        if (boundaryPort) {
          pushPin(net, { bnd: boundaryPort.name });
          if (!net.width || net.width === 0) {
            const w = widthOf(boundaryPort);
            if (w > 0) net.width = w;
          }
        }
        if (connection.targetName) net.name = connection.targetName;
        if (!net.name) {
          const sym = symbolMap.get(connection.targetSymbolId);
          if (sym && sym.name) net.name = sym.name;
        }
        net.factIds.push(connection.id);
      }
      // The source symbol joins the same net only through the published
      // connection; a source without a published edge is not attached.
      if (connection.sourceSymbolId) {
        const source = targetNode
          ? ports.find(port => port.symbolId === connection.sourceSymbolId &&
              port.nodeId === targetNode.id &&
              port.nodeId !== (root && root.id))
          : undefined;
        if (source) {
          const block = blocks.find(candidate => candidate.nodeId === source.nodeId || candidate.key === source.nodeId);
          if (block) pushPin(net, { blk: block.key, port: source.label });
          if (net && (!net.width || net.width === 0)) {
            const w = widthOf(source);
            if (w > 0) net.width = w;
          }
        }
        const boundaryPort = boundary.find(entry => entry.symbolId === connection.sourceSymbolId);
        if (boundaryPort) {
          pushPin(net, { bnd: boundaryPort.name });
          if (net && (!net.width || net.width === 0)) {
            const w = widthOf(boundaryPort);
            if (w > 0) net.width = w;
          }
        }
      }
    }
  }
  // Nets with fewer than one endpoint are kept only when the fact group says
  // they exist; an empty pin list is honest incompleteness.
  const nets = [...netMap.values()].filter(net => net.pins.length || net.factIds.length);
  for (const net of nets) {
    if (!net.name) net.name = net.id;
  }
  return {
    scope: { module: root ? root.entityName : '', file: root && root.sourceRange
      ? root.sourceRange.path : '', boundary, blocks, nets,
      complete: !(projection && projection.incompleteScopes && projection.incompleteScopes.length) },
    projection, root, boundary,
  };
}

function lookupEntry(collection, key) {
  if (!collection || key === undefined || key === null) return undefined;
  if (collection instanceof Map) return collection.get(key);
  return collection[key];
}

function collectionToPlainObject(collection) {
  if (!collection) return {};
  if (collection instanceof Map) {
    const out = {};
    for (const [k, v] of collection.entries()) out[k] = v;
    return out;
  }
  return collection;
}

// Assembles a Block Design scene from fact-derived scope + native layout.
// `layout` is Airtl's LayoutScope result (pos/bnd/wires/stubs/width/height).
function assembleScene(built, layout, options = {}) {
  const { scope, projection, root } = built;
  const blocks = [], pads = [], nets = [], positions = {};
  for (const block of scope.blocks) {
    const position = lookupEntry(layout && layout.pos, block.key) || null;
    const r = position ? { x: position.x, y: position.y, w: position.w, h: position.h }
      : { x: 0, y: 0, w: BOX_W, h: BOX_H };
    positions[block.key] = r;
    const pins = [];
    let row = 0;
    for (const direction of ['in', 'out']) {
      let pinRow = 0;
      for (const port of block.ports) {
        if ((port.dir === 'in') !== (direction === 'in')) continue;
        pins.push({
          name: port.name, dir: port.dir,
          dirSource: port.dirSource || (port.dir && port.dir !== 'unknown' ? 'frontend' : 'unknown'),
          width: port.width,
          label: port.name, displayLabel: labelOf(port.name, port.width),
          symbolId: port.symbolId,
          x: direction === 'in' ? r.x : r.x + r.w,
          y: r.y + PIN_TOP + pinRow * PIN_DY,
          side: direction === 'in' ? 'L' : 'R',
        });
        ++pinRow;
      }
      row = Math.max(row, pinRow);
    }
    blocks.push({
      key: block.key, type: block.type, inst: block.inst,
      ...(block.nodeId ? { nodeId: block.nodeId } : {}),
      ...(block.ownerNodeId ? { ownerNodeId: block.ownerNodeId } : {}),
      title: truncate(block.inst, 26), sub: truncate(block.type, 28),
      expandable: false, morePins: 0, isHdl: true,
      unresolved: block.unresolved, unresolvedReason: block.unresolvedReason,
      file: block.file, defLine: block.defLine, instancePath: block.instancePath,
      ports: pins, r,
    });
  }
  for (const entry of scope.boundary) {
    const position = lookupEntry(layout && layout.bnd, entry.name) || null;
    pads.push({
      name: entry.name, dir: entry.dir,
      dirSource: entry.dirSource || (entry.dir && entry.dir !== 'unknown' ? 'frontend' : 'unknown'),
      width: entry.width, symbolId: entry.symbolId,
      x: position ? position.x : 0, y: position ? position.y : 0,
      side: position ? position.side : (entry.dir === 'in' ? 'L' : 'R'),
      aligned: !!(position && position.aligned),
      label: entry.name, displayLabel: labelOf(entry.name, entry.width),
    });
  }
  for (const net of scope.nets) {
    const wire = lookupEntry(layout && layout.wires, net.id) || null;
    nets.push({
      id: net.id, name: net.name, style: net.style, linePattern: net.linePattern,
      lineWeight: net.lineWeight, colorRole: net.colorRole,
      relationshipKind: net.relationshipKind, factIds: net.factIds.slice(),
      pins: net.pins.slice(),
      bitSelect: !!net.bitSelect,
      incomplete: !!net.incomplete,
      elementMap: net.elementMap || null,
      polys: wire && wire.polys ? wire.polys : [],
      junctions: wire && wire.junctions ? wire.junctions : [],
    });
  }
  const width = layout && layout.width ? layout.width : 900;
  const height = layout && layout.height ? layout.height : 280;
  const scene = {
    schemaVersion: 1,
    // Stable scene identity for the cache; derived from the published revision
    // and root instance identity, not from time or UI state.
    sceneId: 'hdl:' + projection.graphRevision + ':' + (root ? root.instanceId : (scope.module || 'root')),
    module: scope.module,
    rootInstanceId: root ? root.instanceId : '',
    file: scope.file,
    busView: false,
    hdlFacts: true,
    width, height,
    geometry: { pinTop: PIN_TOP, pinDy: PIN_DY, busPinHeight: 8 },
    graphRevision: projection.graphRevision,
    contextDigest: projection.contextDigest || '',
    connectivity: { netByPort: [], netsByPort: [], netKey: [], netMeta: {}, groups: {} },
    blocks, pads, nets,
    stubs: layout && layout.stubs ? layout.stubs : [],
    navigation: {},
    diagnostics: (projection.incompleteScopes || []).map(item => ({
      severity: 'warning', code: 'AIRTL_VHDL_ANALYSIS_PARTIAL',
      message: item.reason || 'VHDL analysis is incomplete', scopeId: item.id,
    })),
    layout: { pos: positions, bnd: collectionToPlainObject(layout && layout.bnd),
      wires: collectionToPlainObject(layout && layout.wires),
      width, height, pinTop: PIN_TOP, pinDy: PIN_DY },
  };
  // Connectivity bookkeeping mirrors the published endpoints, not UI guesses.
  const netsByPortMap = new Map();
  for (const net of nets) {
    for (const pin of net.pins) {
      const key = pin.blk ? `${pin.blk}\u0000${pin.port}` : pin.bnd;
      scene.connectivity.netByPort.push([key, net.id]);
      let list = netsByPortMap.get(key);
      if (!list) { list = []; netsByPortMap.set(key, list); }
      if (!list.includes(net.id)) list.push(net.id);
      scene.connectivity.netKey.push([key, net.name]);
    }
    scene.connectivity.netMeta[net.id] = { name: net.name, groupId: net.id,
      relationshipKind: net.relationshipKind };
    scene.connectivity.groups[net.id] = {
      nets: [net.id],
      pins: net.pins.filter(pin => pin.blk).map(pin => `${pin.blk}\u0000${pin.port}`),
      pads: net.pins.filter(pin => pin.bnd).map(pin => pin.bnd),
    };
  }
  scene.connectivity.netsByPort = [...netsByPortMap.entries()];
  for (const block of blocks) {
    scene.navigation[block.key] = {
      definition: block.file ? { file: block.file, line: block.defLine } : null,
      instantiation: null,
      enterScope: {
        module: block.type,
        params: null,
        originInst: block.inst,
        instanceId: block.instancePath,
      },
    };
  }
  return scene;
}

// projectScene(native, snapshot, options) -> scene or null.
// `native` supplies layoutScope only; there is no fallback layout engine.
function projectScene(native, snapshot, options = {}) {
  if (!native || typeof native.layoutScope !== 'function') {
    throw new Error('Airtl native layoutScope is required for a fact-backed VHDL scene');
  }
  const built = buildScope(snapshot, options);
  if (!built.root) return null;
  const layout = native.layoutScope(built.scope);
  if (!layout || !layout.pos) return null;
  return assembleScene(built, layout, options);
}

module.exports = { projectScene, buildScope, assembleScene, widthOf, labelOf, extractAssignments, extractSymbols, extractPorts };
