'use strict';
const { pathKey: key } = require('../../core/pathKey');
const gp = require('../bd-layout-routing/graphProvider');
// Prepared once by the writer. Neither tree performs I/O or invokes the
// compiler while reading these immutable hierarchy projections.
async function prepare(graph, project, hierarchy, assertCurrent, options = {}) {
  project = project || {};
  const checkCurrent = typeof assertCurrent === 'function' ? assertCurrent : () => {};
  // A VHDL-owned graph publishes its hierarchy from HDL facts; the legacy text
  // module map is not authoritative for VHDL entities. When facts exist, both
  // trees read the immutable projection while still allowing SV testbenches in
  // mixed projects to project through Slang/graphProvider.
  if (options.hdlHierarchy) {
    const design = options.hdlHierarchy.root;
    const simulation = [];
    const simTop = project.simTop || project.designInputSpec?.top?.simTop || '';
    for (const top of (simTop ? [simTop] : [])) {
      if (!top) continue;
      if (top === (options.hdlHierarchy.top || (hierarchy && hierarchy.top))) {
        if (design) simulation.push(design);
        continue;
      }
      const svSimDef = graph && graph.moduleDefs instanceof Map ? graph.moduleDefs.get(top) : null;
      if (svSimDef && svSimDef.file && /\.(?:v|sv)$/i.test(svSimDef.file)) {
        const simHier = await gp.hierarchyFor(graph, top);
        checkCurrent();
        if (simHier && simHier.root && simHier.root.kind !== 'undefined') {
          simulation.push(simHier.root);
          continue;
        }
      }
      if (graph && Number.isInteger(graph.handle) && graph.handle > 0) {
        try {
          const nat = gp.native();
          const projSim = typeof nat.graphHdlHierarchyAsync === 'function'
            ? await nat.graphHdlHierarchyAsync(graph.handle, { rootModule: top })
            : (typeof nat.graphHdlHierarchy === 'function' ? nat.graphHdlHierarchy(graph.handle, { rootModule: top }) : null);
          checkCurrent();
          if (projSim && projSim.status === 'ok' && projSim.root && projSim.root.kind !== 'undefined' && (projSim.top || projSim.root.module)) {
            simulation.push(projSim.root);
            continue;
          }
        } catch (_) {}
      }
      simulation.push({ module: top, instance: top, file: '', line: 0, kind: 'undefined',
        unresolvedReason: 'no published HDL facts for simulation top ' + top, children: [] });
    }
    return Object.freeze({ design, simulation: Object.freeze(simulation) });
  }
  if (options.vhdlUnavailable || (options.isPureVhdl && !options.hdlHierarchy)) {
    checkCurrent();
    const reason = options.vhdlReason || 'VHDL facts are unavailable; frontend analysis incomplete or failed';
    const top = project.designTop || project.designInputSpec?.top?.designTop || project.top || (hierarchy && hierarchy.top) || 'top';
    const design = (hierarchy && hierarchy.root && hierarchy.hierarchySource === 'unavailable')
      ? hierarchy.root
      : {
          module: top,
          instance: top,
          file: '',
          line: 0,
          kind: 'undefined',
          status: 'unavailable',
          unresolvedReason: reason,
          children: [],
        };
    const simulation = [];
    const simTop = project.simTop || project.designInputSpec?.top?.simTop || '';
    for (const sTop of (simTop ? [simTop] : [])) {
      if (!sTop) continue;
      simulation.push({
        module: sTop,
        instance: sTop,
        file: '',
        line: 0,
        kind: 'undefined',
        status: 'unavailable',
        unresolvedReason: reason,
        children: [],
      });
    }
    return Object.freeze({ design, simulation: Object.freeze(simulation) });
  }
  const rawDesignFiles = (project.srcFiles && project.srcFiles.length)
    ? project.srcFiles
    : (project.designInputSpec?.designFiles || []).filter(f => !f || f.role !== 'ip_stub');
  const rawSimFiles = (project.simFiles && project.simFiles.length)
    ? project.simFiles
    : (project.designInputSpec?.simFiles || []);
  const designFiles = new Set(rawDesignFiles.map(f => typeof f === 'string' ? f : f && f.path).filter(Boolean).map(key));
  const simFiles = new Set(rawSimFiles.map(f => typeof f === 'string' ? f : f && f.path).filter(Boolean).map(key));
  const definitions = graph && graph.moduleDefs instanceof Map ? [...graph.moduleDefs.values()] : [];
  const referenced = new Set(definitions.filter(d => d && d.file && designFiles.has(key(d.file)))
    .flatMap(d => (d.instances || []).map(i => i.type)));
  const selected = definitions.filter(d => d && d.file && (simFiles.has(key(d.file)) ||
    (designFiles.has(key(d.file)) && !referenced.has(d.name))));
  const configuredSimTop = project.simTop || project.designInputSpec?.top?.simTop || '';
  const names = [...new Set([configuredSimTop, ...selected.map(d => d.name)].filter(Boolean))];
  const simulation = [];
  for (const top of names) {
    const value = (hierarchy && top === hierarchy.top) ? hierarchy : await gp.hierarchyFor(graph, top);
    checkCurrent();
    if (value && value.root) simulation.push(value.root);
  }
  let design = hierarchy ? hierarchy.root : null;
  if (design && !design.module) {
    const fallbackTop = project.designTop || project.designInputSpec?.top?.designTop || project.top || (hierarchy && hierarchy.top) || '';
    if (fallbackTop) design = { ...design, module: fallbackTop, instance: design.instance || fallbackTop };
  }
  return Object.freeze({ design, simulation: Object.freeze(simulation) });
}
module.exports = { prepare, pathKey: key };
