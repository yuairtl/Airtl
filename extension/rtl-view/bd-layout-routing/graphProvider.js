// Author: Airtl yu

// Contact: yuairtl@outlook.com
// graphProvider.js — 建图/渲染走 C++ 原生库（Airtl）
//
// 扩展与 Airtl 之间的一层薄封装：
//   ① 把 JS 侧的文件清单转成原生路径数组，建图拿 handle
//   ② 把 parentParams 从 Map 转成普通对象
//   ③ 统一 handle 生命周期（loadGraph / freeGraph / invalidateFile）
// 原生库加载失败时直接抛错，不做静默降级。
'use strict';

const path = require('path');
const fs = require('fs');
const AIRTL_ROOT = path.join(__dirname, '..', '..', 'core', 'native-bridge');
const { SceneCache } = require('./sceneCache');
const { applyTextPatch } = require('./media/sceneProtocol');
const analysisContext = require('../../core/analysisContext');
const sceneCaches = new WeakMap();
const sceneRequests = new WeakMap();
let nextRequestOwner = 0;
let displayOwner = null;
function scenes(graph) { if (!sceneCaches.has(graph)) sceneCaches.set(graph, new SceneCache()); return sceneCaches.get(graph); }
function requests(graph) {
  if (!sceneRequests.has(graph)) sceneRequests.set(graph, { queueKey: 'scene:' + ++nextRequestOwner, display: null });
  return sceneRequests.get(graph);
}
function cancelSceneRequests(graph) {
  const owners = graph ? [graph] : [];
  // Tree and BD wrappers can hold separate references to one native snapshot.
  // Cancelling that generation through either wrapper must reach the panel.
  if (displayOwner && (!graph || displayOwner.handle === graph.handle)) {
    if (displayOwner !== graph) owners.push(displayOwner);
    displayOwner = null;
  }
  for (const owner of owners) {
    const state = sceneRequests.get(owner);
    if (!state) continue;
    if (state.display) state.display.cancelled = true;
    if (airtl) {
      airtl.cancelAsync(state.queueKey, true);
      if (state.display) airtl.cancelAsync(state.display.queueKey, true);
    }
    state.display = null;
  }
}
function beginSceneRequest(graph) {
  if (!graph || graph.disposed) throw new Error('Scene graph has been released');
  cancelSceneRequests();
  cancelSceneRequests(graph);
  const request = { graph, epoch: graph.sceneEpoch || 0, queueKey: 'display:' + ++nextRequestOwner, cancelled: false };
  requests(graph).display = request;
  displayOwner = graph;
  return request;
}
function currentRequest(graph, request) {
  return !graph.disposed && (!request || (!request.cancelled && request.graph === graph &&
    request.epoch === (graph.sceneEpoch || 0)));
}
function clearScenes(graph) {
  if (!graph) return;
  cancelSceneRequests(graph);
  const cache = sceneCaches.get(graph); if (cache) cache.clear();
  graph.sceneEpoch = (graph.sceneEpoch || 0) + 1;
}

// 原生库：加载失败不抛，记下来供诊断
let airtl = null, airtlErr = null;
try {
  airtl = require(path.join(AIRTL_ROOT, 'index.js'));
  if (!airtl.isNative()) { airtlErr = new Error('Airtl 退回了 JS 参考实现，原生库没编出来'); airtl = null; }
} catch (e) { airtlErr = e; }

// 取原生库。不在就明确抛——调用方（含 exportToSim 那条路）不该猜发生了什么。
function native() {
  if (!airtl) {
    throw new Error('原生库 Airtl 加载失败：'
      + (airtlErr ? String(airtlErr.message || airtlErr) : '未知原因')
      + '。请重新构建 Airtl（Airtl: npm run build）。');
  }
  return airtl;
}

// 供 activate 时打一行日志：原生库在不在、什么版本。
function describe() {
  return airtl
    ? 'C++ (Airtl ' + airtl.version() + ')'
    : 'C++ (Airtl) 加载失败: ' + String(airtlErr && (airtlErr.message || airtlErr));
}

function slangFrontendPath() {
  const libName = process.platform === 'win32' ? 'airtl_sv_frontend.dll'
    : process.platform === 'darwin' ? 'libairtl_sv_frontend.dylib' : 'libairtl_sv_frontend.so';
  const candidates = [
    path.join(AIRTL_ROOT, 'native', libName),
    path.join(AIRTL_ROOT, '..', '..', '..', 'build', 'slang-frontend', `${process.platform}-${process.arch}`, 'bin', libName),
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) || '';
}

// ── 建图 ────────────────────────────────────────────────────────────
// 返回 { moduleDefs: Map, instTypes: Set, topCandidates: [], handle, free() }
function resolveVendorLibraries(opts = {}, locatedVivado = null) {
  const originKind = typeof opts.originKind === 'string'
    ? opts.originKind.trim().toLowerCase()
    : (typeof opts.vendorLibraryBinding?.originKind === 'string' ? opts.vendorLibraryBinding.originKind.trim().toLowerCase() : '');
  const binding = opts.vendorLibraryBinding && typeof opts.vendorLibraryBinding === 'object'
    ? opts.vendorLibraryBinding
    : null;
  const vendor = binding && typeof binding.vendor === 'string' ? binding.vendor.trim().toLowerCase() : '';
  const hasExplicitVivado = typeof opts.vivadoUnisimDir === 'string' || Array.isArray(opts.vivadoXpmDirs);
  const libDirs = Array.isArray(binding?.libraryDirs) ? binding.libraryDirs.filter(Boolean) : [];
  const libFiles = Array.isArray(binding?.libraryFiles) ? binding.libraryFiles.filter(Boolean) : [];

  if (originKind === 'xpr' || vendor === 'vivado') {
    const loc = locatedVivado || require('../../core/vivadoLocator').libDirs(vivadoSetting(opts));
    return {
      originKind,
      unisimDir: typeof opts.vivadoUnisimDir === 'string' ? opts.vivadoUnisimDir : (loc.unisimDir || ''),
      xpmDirs: Array.isArray(opts.vivadoXpmDirs) ? opts.vivadoXpmDirs : (loc.xpmDirs || []),
      vendorLibrary: { vendor: 'vivado', libraryDirs: libDirs, libraryFiles: libFiles },
    };
  }
  if (originKind === 'tcl' || originKind === 'source' || binding) {
    return {
      originKind,
      unisimDir: typeof opts.vivadoUnisimDir === 'string' ? opts.vivadoUnisimDir : '',
      xpmDirs: Array.isArray(opts.vivadoXpmDirs) ? opts.vivadoXpmDirs : [],
      vendorLibrary: { vendor: vendor || 'none', libraryDirs: libDirs, libraryFiles: libFiles },
    };
  }
  const loc = locatedVivado || (hasExplicitVivado ? {} : require('../../core/vivadoLocator').libDirs(vivadoSetting(opts)));
  return {
    originKind: '',
    unisimDir: typeof opts.vivadoUnisimDir === 'string' ? opts.vivadoUnisimDir : (loc.unisimDir || ''),
    xpmDirs: Array.isArray(opts.vivadoXpmDirs) ? opts.vivadoXpmDirs : (loc.xpmDirs || []),
    vendorLibrary: null,
  };
}
function shouldLocateVivadoLibs(opts = {}) {
  if (typeof opts.vivadoUnisimDir === 'string' && Array.isArray(opts.vivadoXpmDirs)) return false;
  const originKind = typeof opts.originKind === 'string' ? opts.originKind.trim().toLowerCase() : '';
  const vendor = typeof opts.vendorLibraryBinding?.vendor === 'string'
    ? opts.vendorLibraryBinding.vendor.trim().toLowerCase() : '';
  if (originKind === 'xpr' || vendor === 'vivado') return true;
  if (originKind === 'tcl' || originKind === 'source' || opts.vendorLibraryBinding) return false;
  return true;
}
function graphInputs(hdlFiles, opts, libs) {
  opts = opts || {};
  // JS 的 loadProjectGraph 收 {path} 对象数组；原生 graphLoad 收字符串路径数组。
  const paths = [];
  for (const f of hdlFiles) {
    const p = (typeof f === 'string') ? f : f.path;
    if (p) paths.push(p);
  }
  // 【graphLoad 返回的是 {handle, modules}，不是 handle 本身】第一版直接把返回值
  // 当 handle 传给 graphIndex，报 "graphIndex: handle 无效"——看着像 handle 表
  // 没共用，其实是自己把对象当数字传了。
  // VS Code supplies user settings; filesystem discovery is shared by consumers.
  const svFiles = Array.isArray(opts.svFiles) ? opts.svFiles.map(f => typeof f === 'string' ? f : f && f.path).filter(Boolean)
    : paths.filter(p => /\.(?:v|sv)$/i.test(p));
  const compilation = analysisContext.normalize({ files: svFiles, top: opts.topModule,
    includeDirs: opts.includeDirs, defines: opts.defines,
    languageStandard: languageStandardSetting(opts),
    libraryDirs: opts.libraryDirs, libraryFiles: opts.libraryFiles, libraryExtensions: opts.libraryExtensions,
    parameters: opts.parameters, fileSetContexts: opts.fileSetContexts, fileRecords: opts.fileRecords });
  const options = {
    shared: !opts.forceReparse,
    forceReparse:!!opts.forceReparse,
    vivadoUnisimDir: libs.unisimDir || '',
    vivadoXpmDirs: libs.xpmDirs || [],
    svFrontendPath: slangFrontendPath(),
    topModule: typeof opts.topModule === 'string' ? opts.topModule : '',
    svFiles: compilation.files,
    includeDirs: compilation.includeDirs, defines: compilation.defines,
    languageStandard: compilation.languageStandard,
    parameters: compilation.parameters,
    libraryDirs: compilation.libraryDirs, libraryFiles: compilation.libraryFiles, libraryExtensions: compilation.libraryExtensions,
    fileSetContexts: compilation.fileSetContexts, fileRecords: compilation.fileRecords,
  };
  if (libs.originKind) options.originKind = libs.originKind;
  if (libs.vendorLibrary) options.vendorLibrary = libs.vendorLibrary;
  if (typeof opts.projectKey === 'string' && opts.projectKey) options.projectKey = opts.projectKey;
  if (typeof opts.contextKey === 'string' && opts.contextKey) options.contextKey = opts.contextKey;
  return { paths, compilation, options };
}
function vivadoSetting(opts = {}) {
  try { return (opts.vscode || require('vscode')).workspace.getConfiguration('vivadoProjectExplorer').get('vivadoPath') || ''; }
  catch (_) { return ''; }
}
function languageStandardSetting(opts = {}) {
  if (opts.languageStandard) return opts.languageStandard;
  try { return (opts.vscode || require('vscode')).workspace.getConfiguration('airtl.systemverilog').get('standard', '1800-2017'); }
  catch (_) { return '1800-2017'; }
}
function inferBlackboxPortDirectionsSetting(opts = {}) {
  if (typeof opts.inferBlackboxPortDirections === 'boolean') return opts.inferBlackboxPortDirections;
  try {
    const value = (opts.vscode || require('vscode')).workspace.getConfiguration('airtl.blockView').get('inferBlackboxPortDirections', true);
    return value !== false;
  } catch (_) { return true; }
}
function loadGraph(hdlFiles, opts = {}) {
  const nat = native();
  const located = shouldLocateVivadoLibs(opts) ? require('../../core/vivadoLocator').libDirs(vivadoSetting(opts)) : {};
  const input = graphInputs(hdlFiles, opts, resolveVendorLibraries(opts, located));
  const loaded = nat.graphLoad(input.paths, input.options);
  return wrapGraph(loaded, input.paths, opts, nat.graphTopCandidates(loaded.handle), null, input.options, input.compilation);
}
async function loadGraphAsync(hdlFiles, opts = {}) {
  const nat = native();
  const located = shouldLocateVivadoLibs(opts) ? await nat.vivadoLocateAsync(vivadoSetting(opts)) : {};
  const input = graphInputs(hdlFiles, opts, resolveVendorLibraries(opts, located));
  const loaded = opts.checkpoint ? await nat.graphLoadCheckpointAsync(input.paths,input.options,opts.checkpoint.directory,opts.checkpoint.identity)
    : await nat.graphLoadAsync(input.paths, input.options);
  try {
    const candidates = await nat.graphTopCandidatesAsync(loaded.handle);
    const index = await nat.graphIndexAsync(loaded.handle);
    return wrapGraph(loaded, input.paths, opts, candidates, index,input.options,input.compilation);
  } catch (error) { void nat.graphFreeAsync(loaded.handle).catch(() => {}); throw error; }
}
// VHDL projects publish a language-neutral fact snapshot. Block Design
// consumes that snapshot through a pure projection; it never runs the legacy
// text scanner or rewrites facts.
//
// Fact-scene use is opt-in: the VHDL project path marks its wrapper with
// `hdlFacts: true` only after it verified that a snapshot was published. A
// SystemVerilog graph never queries the HDL fact store, so the existing Slang
// scene path and its cancellation accounting stay exactly as they were.
function hasHdlFactConsumers(graph) {
  return !!graph && graph.hdlFacts === true;
}
// A VHDL project must never fall back to the legacy text scene: that scanner
// cannot prove connectivity. The extension marks such graphs explicitly.
function isVhdlProject(graph) {
  return !!graph && graph.vhdlProject === true;
}
function nativeModuleLanguage(graph, moduleName) {
  if (!graph || !moduleName) return '';
  let definition = null;
  try {
    const definitions = graph.moduleDefs;
    if (definitions instanceof Map) definition = definitions.get(moduleName) || null;
    else if (Array.isArray(definitions)) definition = definitions.find(item => item && item.name === moduleName) || null;
    else if (definitions && typeof definitions === 'object') definition = definitions[moduleName] || null;
  } catch (_) {}
  if (!definition && graph.modules && typeof graph.modules === 'object') {
    definition = graph.modules instanceof Map ? graph.modules.get(moduleName) : graph.modules[moduleName];
  }
  const source = definition && (definition.file || definition.path || definition.sourceFile || definition.sourcePath);
  const extension = source ? path.extname(String(source)).toLowerCase() : '';
  if (extension === '.vhd' || extension === '.vhdl') return 'vhdl';
  if (extension === '.sv' || extension === '.svh' || extension === '.v' || extension === '.vh') return 'verilog';
  return '';
}
function isVhdlTarget(graph, moduleName, options = {}) {
  if (!graph || graph.disposed) return false;
  // A resolved module source path carries the language namespace. Prefer it
  // over a name-only hit in another frontend's snapshot, since mixed projects
  // may legally contain equal unit spellings in separate language namespaces.
  const sourceLanguage = nativeModuleLanguage(graph, moduleName);
  if (sourceLanguage === 'vhdl') return true;
  if (sourceLanguage === 'verilog') return false;
  const info = hdlFactsFor(graph);
  const instId = (options.instanceContext && (options.instanceContext.instanceId || (Array.isArray(options.instanceContext.instances) && options.instanceContext.instances.slice(-1)[0]))) ||
    options.rootInstanceId || '';
  if (instId && info) {
    try {
      const insts = airtl.graphReadHdlFacts(graph.handle, { graphRevision: info.graphRevision, kind: 'instances' });
      if (insts && insts.status === 'ok' && Array.isArray(insts.items)) {
        if (insts.items.some(i => i.id === instId || i.instanceName === instId)) return true;
      }
    } catch (_) {}
  }
  if (!info) {
    if (!isVhdlProject(graph)) return false;
    // The legacy graphLoad index also contains text-parsed VHDL definitions.
    // Presence in that index is not proof that Slang owns the module. Route a
    // confirmed Verilog/SV definition to native; otherwise fail closed to the
    // published VHDL-facts requirement instead of reading legacy VHDL facts.
    return nativeModuleLanguage(graph, moduleName) !== 'verilog';
  }
  try {
    const units = airtl.graphReadHdlFacts(graph.handle, { graphRevision: info.graphRevision, kind: 'designUnits' });
    if (units && units.status === 'ok' && Array.isArray(units.items)) {
      if (units.items.some(u => (u.name || '').toLowerCase() === (moduleName || '').toLowerCase())) return true;
    }
    const insts = airtl.graphReadHdlFacts(graph.handle, { graphRevision: info.graphRevision, kind: 'instances' });
    if (insts && insts.status === 'ok' && Array.isArray(insts.items)) {
      if (insts.items.some(i => (i.entityName || '').toLowerCase() === (moduleName || '').toLowerCase() ||
                                (i.instanceName || '').toLowerCase() === (moduleName || '').toLowerCase())) return true;
    }
  } catch (_) {}
  return isVhdlProject(graph);
}
function hdlFactsFor(graph) {
  if (!graph || graph.disposed || !hasHdlFactConsumers(graph)) return null;
  if (typeof airtl.graphHdlSnapshotInfo !== 'function') return null;
  try {
    const info = airtl.graphHdlSnapshotInfo(graph.handle);
    if (!info || !info.graphRevision) return null;
    return info;
  } catch (_) { return null; }
}
function hdlSnapshotFor(graph) {
  if (!graph || graph.disposed) return null;
  const info = hdlFactsFor(graph);
  if (!info) return null;
  return {
    projectGeneration: info.projectGeneration,
    graphRevision: info.graphRevision,
    contextDigest: info.contextDigest,
    frontendResults: [{
      language: 'vhdl', frontend: 'airtl-vhdl-cpp',
      frontendVersion: '', frontendBuild: (info.frontendBuilds && Object.values(info.frontendBuilds)[0]) || '',
      status: info.incompleteScopes && info.incompleteScopes.length ? 'partial' : 'ok',
      analysisComplete: !(info.incompleteScopes && info.incompleteScopes.length),
      hierarchyUsable: true,
      facts: hdlFactsPayload(graph, info.graphRevision),
      incomplete: (info.incompleteScopes || []).map(scopeId => ({ scopeId,
        factGroup: 'all', reason: 'reported by the VHDL frontend' })),
      diagnostics: [],
    }],
  };
}
function projectHdlScope(graph, moduleName, options = {}) {
  if (!graph || graph.disposed) return null;
  const snapshot = hdlSnapshotFor(graph);
  if (!snapshot) return null;
  let built = null;
  try {
    built = require('../../hdl/vhdl/vhdlScene').buildScope(snapshot, {
      rootInstanceId: options.rootInstanceId || '',
      instanceContext: options.instanceContext || null,
      moduleName,
    });
  } catch (error) {
    if (typeof console !== 'undefined' && console.error) {
      console.error('[hdl-scope] buildScope failed: ' + (error && error.message));
    }
    return null;
  }
  if (!built || !built.root) return null;
  const nat = native();
  let layout = null;
  try {
    layout = nat.layoutScope(built.scope);
  } catch (error) {
    if (typeof console !== 'undefined' && console.error) {
      console.error('[hdl-scope] layoutScope failed: ' + (error && error.message));
    }
  }
  return {
    scope: built.scope,
    layout: layout || null,
    busView: !!options.busView,
    file: (built.root && built.root.sourceRange && built.root.sourceRange.path) || (built.scope && built.scope.file) || '',
    module: moduleName || (built.root && (built.root.entityName || built.root.title)) || '',
    unresolved: !!(built.root && built.root.unresolved),
    hdlFacts: true,
  };
}
function estimateSceneTextWidth(text, fontPx = 10) {
  let units = 0;
  for (const ch of String(text || '')) {
    units += ch.codePointAt(0) >= 0x2e80 ? 2 : 1;
  }
  return units * fontPx * 0.6;
}
function polyBoundsFor(polys) {
  return (polys || []).map(poly => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const pt of poly || []) {
      if (pt[0] < x0) x0 = pt[0];
      if (pt[1] < y0) y0 = pt[1];
      if (pt[0] > x1) x1 = pt[0];
      if (pt[1] > y1) y1 = pt[1];
    }
    return Number.isFinite(x0) ? [x0, y0, x1, y1] : [0, 0, 0, 0];
  });
}
function buildSceneGeometryIndex(blocks, pads, nets, padsOnly = false) {
  const cellSize = 128;
  const entries = [], overflow = [], cells = {};
  const add = (kind, a, b, c, x0, y0, x1, y1) => {
    const minX = Math.min(x0, x1), maxX = Math.max(x0, x1);
    const minY = Math.min(y0, y1), maxY = Math.max(y0, y1);
    const id = entries.length;
    entries.push([kind, a, b, c]);
    const gx0 = Math.floor(minX / cellSize), gx1 = Math.floor(maxX / cellSize);
    const gy0 = Math.floor(minY / cellSize), gy1 = Math.floor(maxY / cellSize);
    if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 64) {
      overflow.push(id);
      return;
    }
    for (let gy = gy0; gy <= gy1; ++gy) {
      for (let gx = gx0; gx <= gx1; ++gx) {
        const key = gx + ':' + gy;
        if (!cells[key]) cells[key] = [];
        cells[key].push(id);
      }
    }
  };
  if (padsOnly) {
    for (let i = 0; i < pads.length; ++i) {
      const p = pads[i], x = p.x || 0, y = p.y || 0, w = p.labelWidth || 0;
      const left = p.side === 'L';
      add(2, i, -1, -1, left ? x - w - 10 : x - 18, y - 12, left ? x + 18 : x + w + 10, y + 12);
    }
  } else {
    for (let i = 0; i < blocks.length; ++i) {
      const b = blocks[i], r = b.r || { x: 0, y: 0, w: 0, h: 0 };
      add(0, i, -1, -1, r.x, r.y, r.x + r.w, r.y + r.h);
      const pins = b.pins || [];
      for (let j = 0; j < pins.length; ++j) {
        add(1, i, j, -1, pins[j].x || 0, pins[j].y || 0, pins[j].x || 0, pins[j].y || 0);
      }
    }
    for (let i = 0; i < nets.length; ++i) {
      const n = nets[i], polys = n.polys || [], relPolys = n.relationPolys || [];
      for (let j = 0; j < polys.length; ++j) {
        for (let k = 1; k < polys[j].length; ++k) {
          add(3, i, j, k - 1, polys[j][k - 1][0], polys[j][k - 1][1], polys[j][k][0], polys[j][k][1]);
        }
      }
      for (let j = 0; j < relPolys.length; ++j) {
        for (let k = 1; k < relPolys[j].length; ++k) {
          add(3, i, polys.length + j, k - 1, relPolys[j][k - 1][0], relPolys[j][k - 1][1], relPolys[j][k][0], relPolys[j][k][1]);
        }
      }
    }
  }
  return { cellSize, entries, cells, overflow };
}
// Normalize a fact-projected VHDL scene to match the Layer 4 Scene renderer
// contract without mutating layout geometry, facts, nodeId, or connectivity.
function adaptHdlSceneForRenderer(scene) {
  if (!scene || typeof scene !== 'object') return scene;
  const blocks = (scene.blocks || []).map(b => {
    const pinFontPx = Number.isFinite(b.pinFontPx) ? b.pinFontPx : 10;
    const rawPins = Array.isArray(b.pins) ? b.pins : (Array.isArray(b.ports) ? b.ports : []);
    const pins = rawPins.map(p => (
      Number.isFinite(p.labelWidth) ? p : {
        ...p,
        labelWidth: estimateSceneTextWidth(p.displayLabel || p.label || p.name || '', pinFontPx),
      }
    ));
    return {
      ...b,
      pinFontPx,
      subWidth: Number.isFinite(b.subWidth) ? b.subWidth : estimateSceneTextWidth(b.sub || '', 9),
      pins,
      ...(Array.isArray(b.ports) ? { ports: b.ports } : {}),
    };
  });
  const pads = (scene.pads || []).map(p => (
    Number.isFinite(p.labelWidth) ? p : {
      ...p,
      labelWidth: estimateSceneTextWidth(p.displayLabel || p.label || p.name || '', 10),
    }
  ));
  const nets = (scene.nets || []).map(n => {
    const polys = Array.isArray(n.polys) ? n.polys : [];
    const relationPolys = Array.isArray(n.relationPolys) ? n.relationPolys : [];
    let lx = n.lx, ly = n.ly;
    if (!Number.isFinite(lx) || !Number.isFinite(ly)) {
      const pt = polys[0] && polys[0][Math.floor(polys[0].length / 2)];
      lx = pt ? pt[0] : 0;
      ly = pt ? pt[1] - 3 : 0;
    }
    return {
      ...n,
      displayLabel: n.displayLabel || n.name || n.id || '',
      relationPolys,
      polyBounds: Array.isArray(n.polyBounds) ? n.polyBounds : polyBoundsFor(polys),
      relationPolyBounds: Array.isArray(n.relationPolyBounds) ? n.relationPolyBounds : polyBoundsFor(relationPolys),
      lx,
      ly,
    };
  });
  return {
    ...scene,
    blocks,
    pads,
    nets,
    hitIndex: scene.hitIndex || buildSceneGeometryIndex(blocks, pads, nets, false),
    padIndex: scene.padIndex || buildSceneGeometryIndex(blocks, pads, nets, true),
    textRequests: Array.isArray(scene.textRequests) ? scene.textRequests : [],
    textComplete: scene.textComplete !== undefined ? scene.textComplete : true,
  };
}
function projectHdlScene(graph, moduleName, options = {}) {
  if (!graph || graph.disposed) return null;
  const snapshot = hdlSnapshotFor(graph);
  if (!snapshot) return null;
  let scene = null;
  try {
    scene = require('../../hdl/vhdl/vhdlScene').projectScene(native(), snapshot, {
      rootInstanceId: options.rootInstanceId || '',
      instanceContext: options.instanceContext || null,
      moduleName,
    });
  } catch (error) {
    if (typeof console !== 'undefined' && console.error) {
      console.error('[hdl-scene] projection failed: ' + (error && error.message));
    }
    return null;
  }
  if (!scene) return null;
  return adaptHdlSceneForRenderer(scene);
}
// Fetches one published fact group; results are already immutable in native.
function hdlFactsPayload(graph, revision) {
  const groups = ['designUnits', 'types', 'symbols', 'references', 'instances', 'ports',
    'associations', 'expressions', 'assignments', 'processes', 'generates',
    'dependencies', 'connections'];
  const facts = {};
  for (const group of groups) {
    try {
      const page = airtl.graphReadHdlFacts(graph.handle, { graphRevision: revision, kind: group });
      facts[group] = page && page.status === 'ok' ? page.items : [];
    } catch (_) { facts[group] = []; }
  }
  return facts;
}
function wrapGraph(loaded, paths, opts, candidates, index,inputOptions,compilation) {
  const nat = native();
  const handle = loaded.handle;

  // topCandidates 直接在 C++ 内算（graphTopCandidates），不经 JS。
  // 【原先这里是一趟纯浪费的往返】graphIndex 把 183 个模块的全部例化表
  // 序列化成 118.8 KB 搬到 JS → 包成 Map/Set → 原样搬回 C++ 调
  // buildHierarchyFromDefs → 最后只用 10 个候选顶层（1469 字节）。
  // 实测那趟 4.24 ms，99% 的数据是白搬的。
  const topCandidates = candidates || [];

  // moduleDefs / instTypes 改成【懒加载】。闭包里只有树视图和 BD 面板的
  // 少数分支真需要完整模块表（webviewProvider 里 15 处 .has/.get），
  // 多数调用方只碰 topCandidates。不碰就一次 graphIndex 都不发，
  // 118.8 KB 的回传直接消失。
  let _idx = index || null;
  let moduleDefs = null, instTypes = null;
  let freed = false;
  function idx() {
    if (!_idx) _idx = nat.graphIndex(handle);
    return _idx;
  }

  return {
    handle,
    projectGeneration: opts.projectGeneration ?? null,
    compilationContext: analysisContext.normalize({ ...compilation, ...(loaded.compilationContext || {}) }),
    analysisVersion: loaded.analysisVersion || '',
    modules: loaded.modules,
    checkpointStatus:loaded.checkpointStatus,
    inputDigests:loaded.inputDigests||{},
    inputDigestLimits:loaded.inputDigestLimits||{},
    saveCheckpoint() {
      if(freed||!opts.checkpoint)return Promise.resolve({saved:false,reason:'disabled'});
      return nat.withRequestBudget(()=>nat.graphSaveCheckpointAsync(handle,{...opts.checkpoint,paths,options:inputOptions,dependencies:loaded.dependencyFiles||[]}));
    },
    get disposed() { return freed; },
    paths,
    includeFiles: loaded.includeFiles || [],
    dependencyFiles: loaded.dependencyFiles || loaded.includeFiles || [],
    opts,
    get moduleDefs() { return moduleDefs || (moduleDefs = new Map(idx().moduleDefs)); },
    get instTypes() { return instTypes || (instTypes = new Set(idx().instTypes)); },
    get moduleCount() { return idx().moduleDefs.length; },
    _resetLazyCaches() {
      _idx = null;
      moduleDefs = null;
      instTypes = null;
    },
    topCandidates,
    free() {
      if (freed) return;
      clearScenes(this);
      freed = true;
      return nat.graphFreeAsync(handle).catch(() => {});
    }
  };
}
function normalizeParamsValue(value) {
  if (value instanceof Map) return Object.fromEntries(value);
  return value;
}
function normalizeScopeOptions(options = {}) {
  if (!options || typeof options !== 'object') return {};
  const out = { ...options };
  if (out.parentParams instanceof Map) out.parentParams = Object.fromEntries(out.parentParams);
  const hasTopRootParams = out.rootParams !== undefined;
  const topRootParams = hasTopRootParams ? normalizeParamsValue(out.rootParams) : undefined;
  if (hasTopRootParams) out.rootParams = topRootParams;
  if (out.instanceContext && typeof out.instanceContext === 'object') {
    const ctx = { ...out.instanceContext };
    if (ctx.rootParams instanceof Map) ctx.rootParams = Object.fromEntries(ctx.rootParams);
    else if (ctx.rootParams === undefined && hasTopRootParams) ctx.rootParams = topRootParams;
    out.instanceContext = ctx;
  } else if (hasTopRootParams && out.parentParams === undefined &&
      topRootParams && typeof topRootParams === 'object' && !Array.isArray(topRootParams)) {
    out.parentParams = topRootParams;
  }
  return out;
}
const hierarchyCaches = new WeakMap();
function hierarchyFor(graph, top, rootParams) {
  if (!graph || graph.disposed) return Promise.reject(new Error('Hierarchy graph has been released'));
  const normalizedRootParams = (rootParams && typeof rootParams === 'object')
    ? (rootParams instanceof Map ? Object.fromEntries(rootParams) : { ...rootParams })
    : {};
  const paramEntries = Object.entries(normalizedRootParams).sort(([a], [b]) => a.localeCompare(b));
  const cacheKey = paramEntries.length ? `${top}\0${JSON.stringify(paramEntries)}` : top;
  let entries = hierarchyCaches.get(graph);
  if (!entries) { entries = new Map(); hierarchyCaches.set(graph, entries); }
  if (!entries.has(cacheKey)) {
    const hierOpts = {};
    if (paramEntries.length) hierOpts.rootParams = normalizedRootParams;
    if (typeof graph.opts?.projectKey === 'string' && graph.opts.projectKey) hierOpts.projectKey = graph.opts.projectKey;
    if (typeof graph.opts?.contextKey === 'string' && graph.opts.contextKey) hierOpts.contextKey = graph.opts.contextKey;
    const pending = (Object.keys(hierOpts).length
      ? native().graphHierarchyAsync(graph.handle, top, hierOpts)
      : native().graphHierarchyAsync(graph.handle, top)
    ).then(hierarchy => {
      const bind = (node, instances) => {
        if (!node) return;
        node.scopeContext = { nodeId: node.nodeId, rootModule: top, rootParams: normalizedRootParams, instances, handle: graph.handle,
          ...(node.analysisRef ? { analysisRef: node.analysisRef } : {}),
          ...(hierarchy.analysisVersion ? { analysisVersion: hierarchy.analysisVersion } : {}),
          originInst: node.instanceFile ? { file: node.instanceFile, line: node.instanceLine } : null };
        for (const child of node.children || []) bind(child, [...instances, child.instance]);
      };
      bind(hierarchy.root, []);
      return hierarchy;
    }).catch(error => { entries.delete(cacheKey); throw error; });
    entries.set(cacheKey, pending);
  }
  return entries.get(cacheKey);
}

// ── 渲染：统一网表查询入口 (graphRenderScope) ──────────────────────
// 返回 canonical Scope DTO: { scope, layout, busView, file, module, unresolved, revision, complete, provenance }。
// 语言适配器内聚在 graphRenderScope 模块中；找不到模块时返回 null。
const { createGraphRenderScope } = require('./graphRenderScope');
const rawGraphRenderScope = createGraphRenderScope({
  isVhdlTarget,
  hdlSnapshotFor,
  native,
  inferBlackboxPortDirections: inferBlackboxPortDirectionsSetting,
});
function graphRenderScope(graph, moduleName, opts) {
  return rawGraphRenderScope(graph, moduleName, normalizeScopeOptions(opts));
}

function renderScope(graph, moduleName, opts) {
  return graphRenderScope(graph, moduleName, opts);
}

// 定向失效：只重析被改的那个文件（对应 JS 侧 bg.invalidateFile）
function invalidateFile(graph, file) {
  clearScenes(graph);
  if (graph) {
    hierarchyCaches.delete(graph);
    if (typeof graph._resetLazyCaches === 'function') {
      graph._resetLazyCaches();
    } else {
      if ('_idx' in graph) graph._idx = null;
      if ('moduleDefs' in graph) {
        const desc = Object.getOwnPropertyDescriptor(graph, 'moduleDefs');
        if (desc && desc.writable) graph.moduleDefs = null;
      }
      if ('instTypes' in graph) {
        const desc = Object.getOwnPropertyDescriptor(graph, 'instTypes');
        if (desc && desc.writable) graph.instTypes = null;
      }
    }
  }
  if (graph && graph.handle !== undefined) native().graphInvalidate(graph.handle, [file]);
}

// 工程关闭/切换时调，释放原生 handle
function freeGraph(graph) {
  if (graph && typeof graph.free === 'function') graph.free();
}

async function renderScene(graph, moduleName, options = {}, request) {
  if (!graph || graph.disposed) throw new Error('Scene graph has been released');
  const normalizedOptions = normalizeScopeOptions(options);
  const inferBlackboxPortDirections = inferBlackboxPortDirectionsSetting(normalizedOptions);
  const sceneOptions = { ...normalizedOptions, inferBlackboxPortDirections };
  const targetIsVhdl = isVhdlTarget(graph, moduleName, sceneOptions);
  // A published HDL snapshot owns the VHDL scene: one projection from facts,
  // no legacy text scanner. SystemVerilog projects keep the existing path.
  if (targetIsVhdl && hasHdlFactConsumers(graph)) {
    const sceneInstId = (sceneOptions.instanceContext && sceneOptions.instanceContext.instanceId) ||
      sceneOptions.rootInstanceId || '';
    const hdlScene = projectHdlScene(graph, moduleName, {
      ...sceneOptions,
      rootInstanceId: sceneInstId,
    });
    if (hdlScene) {
      if (!currentRequest(graph, request)) return null;
      const cacheInstId = sceneInstId || hdlScene.rootInstanceId || '';
      const key = scenes(graph).key('hdl:' + (cacheInstId ? cacheInstId + ':' : '') + moduleName,
        { baseSceneId: hdlScene.graphRevision, inferBlackboxPortDirections });
      const runtime = native().__runtimeInfo ? native().__runtimeInfo()
        : { session: 'hdl-' + (hdlScene.graphRevision || 0), alive: true, failed: false };
      const record = Object.assign(scenes(graph).set(key, hdlScene, runtime, graph.handle),
        { graphEpoch: graph.sceneEpoch || 0, source: 'hdl-facts' });
      record.hdlFacts = true;
      return record;
    }
  }
  // A VHDL target with no published snapshot cannot be drawn by the legacy
  // text scanner: that path cannot prove connectivity, so it is unavailable.
  if (targetIsVhdl) {
    const unavailable = new Error(
      'VHDL facts are unavailable; refresh the project so the frontend can publish them');
    unavailable.code = 'AIRTL_VHDL_FACTS_UNAVAILABLE';
    throw unavailable;
  }
  if (!currentRequest(graph, request)) return null;
  const nat = native(), runtime = nat.__runtimeInfo();
  if (!runtime.alive || runtime.failed) { clearScenes(graph); throw new Error('Airtl parser unavailable; reload the project'); }
  const epoch = graph.sceneEpoch || 0;
  const cache = scenes(graph), key = cache.key(moduleName, { ...sceneOptions, session: runtime.session, epoch });
  const cached = cache.get(key);
  if (cached) {
    const context = sceneOptions.instanceContext;
    if (context?.analysisVersion) {
      const current = await nat.graphFactVersionAsync(graph.handle, {rootModule:context.rootModule, rootParams:context.rootParams || {}});
      if (!currentRequest(graph, request) || graph.disposed || (graph.sceneEpoch || 0) !== epoch || nat.__runtimeInfo().session !== runtime.session) return null;
      if (current.version !== context.analysisVersion) {
        const error = new Error('Scene context is stale; refresh the project tree and retry');
        error.code = 'AIRTL_STALE_CONTEXT'; throw error;
      }
    }
    return cached;
  }
  let scene;
  try { scene = await nat.renderSceneQueuedAsync(request ? request.queueKey : requests(graph).queueKey, graph.handle, moduleName, sceneOptions); }
  catch (error) { if (error.code === 'AIRTL_REQUEST_SUPERSEDED') return null; throw error; }
  if (!scene) return null;
  if (!currentRequest(graph, request) || (graph.sceneEpoch || 0) !== epoch || nat.__runtimeInfo().session !== runtime.session) return null;
  return Object.assign(cache.set(key, scene, runtime, graph.handle), { graphEpoch: epoch });
}
async function refineScene(graph, record, widths) {
  // A fact-backed scene has no native text layout to refine; its labels are
  // already sized from the published port facts.
  if (record && (record.hdlFacts || (record.scene && record.scene.hdlFacts))) return record;
  const nat = native(), runtime = nat.__runtimeInfo(), epoch = graph.sceneEpoch || 0;
  if (runtime.session !== record.session || !runtime.alive) throw new Error('Scene runtime expired');
  let patch;
  try { patch = await nat.refineSceneQueuedAsync(requests(graph).queueKey, graph.handle, record.nativeId, widths, true); }
  catch (error) { if (error.code === 'AIRTL_REQUEST_SUPERSEDED') return null; throw error; }
  if (graph.disposed || (graph.sceneEpoch || 0) !== epoch || nat.__runtimeInfo().session !== runtime.session) return null;
  const qualifiedPatch = { ...patch, baseSceneId: record.scene.sceneId, sceneId: runtime.session + '/' + graph.handle + '/' + patch.sceneId };
  const scene = { ...applyTextPatch({ ...record.scene, sceneId: record.nativeId }, patch), navigation: record.navigation };
  return Object.assign(scenes(graph).set(record.key, scene, runtime, graph.handle), { graphEpoch: epoch, patch: qualifiedPatch });
}
function sceneStats(graph) { const c = sceneCaches.get(graph); return c ? { hits:c.hits, misses:c.misses, bytes:c.bytes, entries:c.entries.size } : { hits:0,misses:0,bytes:0,entries:0 }; }

module.exports = {
  describe, loadGraph, loadGraphAsync, hierarchyFor, graphRenderScope, renderScope, renderScene, refineScene, beginSceneRequest, cancelSceneRequests, clearScenes, sceneStats, invalidateFile, freeGraph,
  isVhdlTarget, isVhdlProject,
  // 只走原生路径的调用方用（原生缺失会明确抛错）
  native,
  // 诊断用：原生库到底加载上没有、失败原因
  nativeAvailable: () => !!airtl,
  nativeError: () => (airtlErr ? String(airtlErr.message || airtlErr) : null)
};
