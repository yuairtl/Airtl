'use strict';
// extension/hdl/analysisContext.js
//
// Language-neutral, immutable analysis request context.
//
// One captured context is shared by tree extraction, graph refresh and editor
// analysis; no consumer reconstructs its own parameters. The context digest
// hashes only semantic inputs (unit order, file revisions, library mapping,
// standard, root selection, generic expressions, overlays) and never
// timestamps or UI state.
//
// This module deliberately does not modify extension/analysisContext.js:
// SystemVerilog keeps its existing normalize()/forProject() behavior.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCHEMA_VERSION = 1;
const VHDL_EXTENSIONS = new Set(['.vhd', '.vhdl']);
const SV_EXTENSIONS = new Set(['.sv', '.svh']);
const VERILOG_EXTENSIONS = new Set(['.v', '.vh']);

function pathKey(file) {
  const value = path.resolve(file).replace(/\\/g, '/');
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function canonicalPath(file) {
  return path.resolve(file).replace(/\\/g, '/');
}

function sourcePath(value) {
  if (typeof value === 'string') return value;
  if (!value) return '';
  if (typeof value === 'object' && value.path) return value.path;
  // A VS Code Uri has fsPath; never resolve an object as a path.
  if (typeof value === 'object' && typeof value.fsPath === 'string') return value.fsPath;
  if (typeof value === 'object' && value.scheme && typeof value.path === 'string') return value.path;
  return '';
}

function languageFor(file, record = {}) {
  // Project metadata wins over the extension. An explicitly declared language
  // is authoritative; an unknown declaration is an ambiguity, not a guess.
  const rawDeclared = record.language || record.lang;
  const declared = typeof rawDeclared === 'string' ? rawDeclared.toLowerCase() : '';
  if (declared) {
    if (declared === 'vhdl') return { language: 'vhdl', reason: 'project-metadata' };
    if (declared === 'verilog') return { language: 'verilog', reason: 'project-metadata' };
    if (declared === 'systemverilog' || declared === 'sv') return { language: 'systemverilog', reason: 'project-metadata' };
    return { language: null, reason: `unknown declared language '${rawDeclared}'` };
  }
  const extension = path.extname(file).toLowerCase();
  if (VHDL_EXTENSIONS.has(extension)) return { language: 'vhdl', reason: 'extension' };
  if (SV_EXTENSIONS.has(extension)) return { language: 'systemverilog', reason: 'extension' };
  if (VERILOG_EXTENSIONS.has(extension)) return { language: 'verilog', reason: 'extension' };
  return { language: null, reason: `unrecognized HDL extension '${extension || '(none)'}'` };
}

function logicalLibraryFor(record = {}) {
  const declared = record.logicalLibrary || record.library || record.vhdlLibrary || record.lib;
  return typeof declared === 'string' && declared.trim() ? declared.trim() : 'work';
}

function hashFile(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
  catch (_) { return ''; }
}

// Canonical JSON: object keys sorted lexicographically, arrays kept in
// semantic order, absolute slash-separated paths, no insignificant whitespace.
function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item)).join(',') + ']';
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return 'null';
}

function digestContext(context) {
  const identity = {
    schemaVersion: context.schemaVersion,
    target: context.target,
    sourceUnits: context.sourceUnits.map(unit => ({
      // Windows paths compare case-insensitively; the digest uses the folded
      // key while sourceUnits keeps the original spelling for display.
      path: unit.pathKey,
      language: unit.language,
      logicalLibrary: unit.logicalLibrary,
      fileSet: unit.fileSet,
      sourceRole: unit.sourceRole,
      standard: unit.standard,
      revision: unit.revision,
      dependencies: unit.dependencies.map(pathKey),
    })),
    compilationUnits: context.compilationUnits.map(unit => ({
      id: unit.id,
      language: unit.language,
      files: unit.files.map(pathKey),
      logicalLibrary: unit.logicalLibrary,
      librarySearchPaths: unit.librarySearchPaths.map(pathKey),
      standard: unit.standard,
      defines: unit.defines,
      includePaths: unit.includePaths,
    })),
    roots: context.roots,
    // Overlay text is a semantic input: an unsaved buffer changes analysis.
    overlays: context.overlays.map(overlay => ({ path: pathKey(overlay.path), text: overlay.text,
      editorVersion: overlay.editorVersion })),
  };
  return crypto.createHash('sha256').update(canonicalJson(identity), 'utf8').digest('hex');
}

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freezeDeep(item);
    Object.freeze(value);
  }
  return value;
}

function uniqueCanonicalPaths(values) {
  const seen = new Set();
  const out = [];
  for (const item of values || []) {
    const raw = sourcePath(item);
    if (!raw) continue;
    const key = pathKey(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(canonicalPath(raw));
  }
  return out;
}

function uniqueDefines(values) {
  const seen = new Set();
  const out = [];
  for (const item of values || []) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function projectHeaderIncludeDirs(project = {}, fileEntries = []) {
  const dirs = [];
  for (const header of project.headerFiles || []) {
    const file = sourcePath(header);
    if (file) dirs.push(path.dirname(path.resolve(file)));
  }
  for (const entry of fileEntries || []) {
    const file = entry && entry.file ? entry.file : sourcePath(entry);
    const record = (entry && entry.record) || (typeof entry === 'object' ? entry : {});
    const fileType = String(record.fileType || '').toLowerCase();
    if ((file && /\.(?:vh|svh)$/i.test(file)) || fileType === 'verilog header' || record.role === 'header') {
      if (file) dirs.push(path.dirname(path.resolve(file)));
    }
  }
  for (const record of project.fileRecords || []) {
    const file = sourcePath(record);
    const fileType = String((record && record.fileType) || '').toLowerCase();
    if (file && (/\.(?:vh|svh)$/i.test(file) || fileType === 'verilog header' || record.role === 'header')) {
      dirs.push(path.dirname(path.resolve(file)));
    }
  }
  return dirs;
}

function projectFiles(project = {}, target = 'design') {
  const values = [];
  const push = (list, fileSet, role) => {
    for (const value of list || []) {
      const file = sourcePath(value);
      if (!file) continue;
      values.push({ file, fileSet, role, record: typeof value === 'object' ? value : {} });
    }
  };
  const sourceSets = (project.fileSets || []).filter(set => set && set.files);
  for (const set of sourceSets) {
    if (set.type === 'SimulationSrcs' && target !== 'simulation') continue;
    if (set.type === 'ConstraintSrcs') continue;
    push(set.files, set.name || set.type || '', set.type || '');
  }
  push(project.srcFiles, 'DesignSrcs', 'design');
  if (target === 'simulation') push(project.simFiles, 'SimulationSrcs', 'simulation');
  push(project.ipFiles, 'IpFiles', 'ip');
  const spec = project.designInputSpec;
  if (spec) {
    push(spec.designFiles, 'DesignSrcs', 'design');
    if (target === 'simulation') push(spec.simFiles, 'SimulationSrcs', 'simulation');
  }
  if (Array.isArray(project.files)) push(project.files, 'DesignSrcs', 'design');
  // De-duplicate by canonical key, preserving first appearance (semantic order).
  const seen = new Set();
  return values.filter(value => {
    const key = pathKey(value.file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function revisionsFor(files, overlays) {
  const overlayByKey = new Map(overlays.map(overlay => [pathKey(overlay.path), overlay]));
  const revisions = new Map();
  for (const file of files) {
    const key = pathKey(file);
    const overlay = overlayByKey.get(key);
    revisions.set(key, overlay ? `editor:${overlay.editorVersion}` : hashFile(file));
  }
  return revisions;
}

function createHdlAnalysisContext(project = {}, target = 'design', overlays = [], options = {}) {
  const overlayList = (overlays || []).map(overlay => ({
    path: canonicalPath(overlay.path),
    text: String(overlay.text || ''),
    editorVersion: Number.isFinite(overlay.editorVersion) ? overlay.editorVersion : 0,
  }));
  const files = projectFiles(project, target);
  const revisions = revisionsFor(files.map(file => file.file), overlayList);
  const sourceUnits = [];
  const ambiguous = [];
  for (const entry of files) {
    const detected = languageFor(entry.file, entry.record);
    if (!detected.language) {
      ambiguous.push({ path: canonicalPath(entry.file), reason: detected.reason });
      continue;
    }
    sourceUnits.push({
      path: canonicalPath(entry.file),
      pathKey: pathKey(entry.file),
      language: detected.language,
      languageEvidence: detected.reason,
      logicalLibrary: logicalLibraryFor(entry.record),
      fileSet: entry.fileSet,
      sourceRole: entry.role,
      standard: entry.record.standard || (detected.language === 'vhdl' ? '08' : '1800-2017'),
      revision: revisions.get(pathKey(entry.file)) || '',
      dependencies: [],
    });
  }
  // Compilation units keep project order and separate language/route. A
  // VHDL unit is one logical library; SV units keep the project's SV options.
  const compilationUnits = [];
  const vhdlLibs = new Map();
  for (const unit of sourceUnits) {
    if (unit.language !== 'vhdl') continue;
    const existing = vhdlLibs.get(unit.logicalLibrary);
    if (existing) { existing.files.push(unit.path); continue; }
    const entry = { id: `cu-vhdl-${unit.logicalLibrary}`, language: 'vhdl',
      files: [unit.path], logicalLibrary: unit.logicalLibrary, librarySearchPaths: [],
      standard: unit.standard, defines: [], includePaths: [] };
    vhdlLibs.set(unit.logicalLibrary, entry);
    compilationUnits.push(entry);
  }
  const sets = project.fileSets || [];
  const baseType = target === 'simulation' ? 'SimulationSrcs' : 'DesignSrcs';
  const baseSet = sets.find(set => set && set.type === baseType && set.active)
    || sets.find(set => set && set.type === baseType) || {};
  const spec = project.designInputSpec;
  const includeDirs = uniqueCanonicalPaths([
    ...(baseSet.includeDirs || []),
    ...(spec?.includeDirs || []),
    ...(project.includeDirs || []),
    ...projectHeaderIncludeDirs(project, files),
  ]);
  const defines = uniqueDefines([
    ...(baseSet.defines || []),
    ...(spec?.defines || []),
    ...(project.defines || []),
    ...(project.interfaceDefines || []),
  ]);
  const svFiles = sourceUnits.filter(unit => unit.language !== 'vhdl');
  if (svFiles.length) {
    compilationUnits.push({
      id: 'cu-systemverilog', language: 'systemverilog',
      files: svFiles.map(unit => unit.path),
      logicalLibrary: 'work',
      librarySearchPaths: uniqueCanonicalPaths(project.libraryDirs || []),
      standard: options.systemVerilogStandard || project.languageStandard || '1800-2017',
      defines,
      includePaths: includeDirs,
    });
  }
  const designTop = options.topModule
    || (target === 'simulation'
      ? (project.simTop || spec?.top?.simTop || baseSet.top || baseSet.topModule)
      : (project.designTop || spec?.top?.designTop || baseSet.top || baseSet.topModule))
    || (typeof project.top === 'string' ? project.top : project.top?.designTop)
    || '';
  const roots = designTop && designTop !== '0' ? [{
    unitId: designTop.includes('.') ? designTop : `work.${designTop}`,
    architecture: project.designArchitecture || '',
    configuration: '',
    genericActuals: genericActualsFor(project.parameters),
  }] : [];
  // projectId identifies the selected project; srcKey is the source identity.
  const projectId = options.projectId || project.projectId || project.srcKey || project.name || '';
  const base = {
    schemaVersion: SCHEMA_VERSION,
    requestId: options.requestId || ('ctx-' + crypto.randomBytes(8).toString('hex')),
    projectId,
    projectGeneration: Number.isFinite(options.projectGeneration) ? options.projectGeneration : 1,
    target,
    top: designTop,
    includeDirs,
    defines,
    sourceUnits,
    compilationUnits,
    roots,
    overlays: overlayList,
    ambiguous,
    createdAt: 0,
  };
  const context = Object.assign({}, base, { contextDigest: '' });
  context.contextDigest = digestContext(context);
  delete context.createdAt;
  return freezeDeep(context);
}

// project.parameters is a string list (`NAME=value`) or an object.
function genericActualsFor(parameters) {
  if (!parameters) return [];
  if (Array.isArray(parameters)) {
    return parameters.map(item => typeof item === 'string'
      ? { name: item.split('=')[0], expression: item.split('=').slice(1).join('=') }
      : item).filter(item => item && item.name);
  }
  return Object.entries(parameters).map(([name, value]) => ({ name, expression: String(value) }));
}

// Recomputes only file/dependency revisions and the digest after a file change.
// The rest of the captured context (units, libraries, roots, generics) is
// preserved: a save/edit never silently re-reads the project.
function refreshHdlContextRevisions(previous, changedPaths = [], overlays = previous.overlays || []) {
  if (!previous) throw new Error('refreshHdlContextRevisions requires a previous context');
  const changed = new Set((changedPaths || []).map(pathKey));
  const revisions = new Map(previous.sourceUnits.map(unit => [unit.pathKey, unit.revision]));
  const overlayList = (overlays || []).map(overlay => ({
    path: canonicalPath(overlay.path),
    text: String(overlay.text || ''),
    editorVersion: Number.isFinite(overlay.editorVersion) ? overlay.editorVersion : 0,
  }));
  for (const unit of previous.sourceUnits) {
    if (!changed.has(unit.pathKey)) continue;
    const overlay = overlayList.find(item => pathKey(item.path) === unit.pathKey);
    revisions.set(unit.pathKey, overlay ? `editor:${overlay.editorVersion}` : hashFile(unit.path));
  }
  const sourceUnits = previous.sourceUnits.map(unit => ({
    ...unit, revision: revisions.get(unit.pathKey) || unit.revision,
  }));
  const next = {
    ...previous,
    sourceUnits,
    overlays: overlayList,
    contextDigest: '',
  };
  next.contextDigest = digestContext(next);
  return freezeDeep(next);
}

// Editor-only context: the active document plus its minimum dependency set.
// It never triggers hierarchy, graph layout or Block Design refresh.
function editorContext(base, document, options = {}) {
  if (!base || !document) throw new Error('editorContext requires a project context and a document');
  const uri = document.uri && typeof document.uri === 'object' ? document.uri : null;
  const file = uri ? (uri.fsPath || uri.path || '') : sourcePath(document);
  if (!file) throw new Error('editorContext requires a document with a file path');
  const text = typeof document.getText === 'function' ? document.getText() : '';
  const version = Number.isFinite(document.version) ? document.version : 0;
  const overlay = { path: canonicalPath(file), text, editorVersion: version };
  const sourceUnits = base.sourceUnits.map(unit => unit.pathKey === pathKey(file)
    ? { ...unit, revision: `editor:${version}` } : unit);
  const documentPath = canonicalPath(file);
  const units = base.compilationUnits.map(unit => unit.files.some(item => pathKey(item) === pathKey(file))
    ? { ...unit, files: [documentPath] } : unit).filter(unit => unit.files.length);
  const next = {
    ...base,
    sourceUnits,
    compilationUnits: units.length ? units : base.compilationUnits,
    overlays: [overlay],
    contextDigest: '',
  };
  next.contextDigest = digestContext(next);
  return freezeDeep(Object.assign(next, { editor: { path: documentPath, version } }));
}

function languageOfDocument(document) {
  const file = sourcePath(document && (document.uri || document));
  if (!file) return null;
  const detected = languageFor(file, {});
  return detected.language;
}

// Determines whether an editor overlay file belongs exclusively to simulation
// sources (proj.simFiles / SimulationSrcs and NOT proj.srcFiles / DesignSrcs).
function resolveEditorTarget(project, overlayPath) {
  if (!project || !overlayPath) return 'design';
  const targetKey = pathKey(overlayPath);
  const contains = list => Array.isArray(list) && list.some(item => {
    const file = sourcePath(item);
    return file && pathKey(file) === targetKey;
  });
  const sets = Array.isArray(project.fileSets) ? project.fileSets : [];
  const inDesign = contains(project.srcFiles) ||
    sets.some(set => set && set.type === 'DesignSrcs' && contains(set.files)) ||
    contains(project.designInputSpec && project.designInputSpec.designFiles);
  if (inDesign) return 'design';
  const inSimulation = contains(project.simFiles) ||
    sets.some(set => set && set.type === 'SimulationSrcs' && contains(set.files)) ||
    contains(project.designInputSpec && project.designInputSpec.simFiles);
  return inSimulation ? 'simulation' : 'design';
}

module.exports = {
  SCHEMA_VERSION,
  createHdlAnalysisContext,
  refreshHdlContextRevisions,
  editorContext,
  resolveEditorTarget,
  canonicalJson,
  digestContext,
  languageFor,
  languageOfDocument,
  logicalLibraryFor,
  pathKey,
  projectFiles,
  genericActualsFor,
  VHDL_EXTENSIONS,
};
