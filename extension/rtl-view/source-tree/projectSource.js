// Author: Airtl yu
// Contact: yuairtl@outlook.com
'use strict';
// Project policies and scanning live in the native project service.
// JS owns the workspace cache file and exposes the existing extension contract.
const fs = require('fs');
const path = require('path');
const airtl = require('../../core/native-bridge');
const SKIP_DIRS = new Set(airtl.projectSkipDirs);
const disk=(operation,file,fn)=>airtl.diskIoAsync(operation,file,fn);
function cacheFile(root) { return root ? path.join(root, '.vscode', 'vivado-project.json') : null; }
function readCache(root) {
  try { const file = cacheFile(root); return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; }
  catch (_) { return null; }
}
function writeCache(root, value) {
  const file = cacheFile(root);
  if (!file) return;
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8'); }
  catch (_) { /* The workspace cache is optional. */ }
}
const discover = (mode, roots, depth) => airtl.projectDiscover(roots || [], depth, mode || 'xpr');
const discoverAll = (roots, depth) => airtl.projectDiscover(roots || [], depth);
const effectiveRootsFor = (file, roots) => (roots && roots.length)
  ? roots
  : (file ? [path.dirname(path.resolve(file))] : []);
const pickTopSourceFile = (file, roots) => airtl.projectLoad('source', file, Array.isArray(roots) ? roots : []);
const loadProject = (source, roots) => {
  const mode = (source && source.mode) || 'xpr';
  const file = (source && source.path) || '';
  const loadRoots = mode === 'source' ? (Array.isArray(roots) ? roots : []) : effectiveRootsFor(file, roots);
  return airtl.projectLoad(mode, file, loadRoots);
};
const loadProjectAsync = (source, roots) => {
  const mode = (source && source.mode) || 'xpr';
  const file = (source && source.path) || '';
  const loadRoots = mode === 'source' ? (Array.isArray(roots) ? roots : []) : effectiveRootsFor(file, roots);
  return airtl.projectLoadAsync(mode, file, loadRoots);
};
const discoverAllAsync = (roots, depth) => airtl.projectDiscoverAsync(roots || [], depth);
const cachedPathFor = (cache, mode) => airtl.projectCachedPath(cache, mode);
const resolveSync = (mode, roots, depth) => airtl.projectSelect(discover(mode, roots, depth), mode || 'xpr', readCache((roots || [])[0]));
const resolveCachedAny = roots => {
  const cache = readCache((roots || [])[0]);
  return cache ? airtl.projectCached(cache) : null;
};
async function resolveCachedAnyAsync(roots) {
  const file = cacheFile((roots || [])[0]);
  if (!file) return null;
  let cache = null;
  try { cache = JSON.parse(await disk('read-selection', file, () => fs.promises.readFile(file, 'utf8'))); } catch (error) { if (error.code === 'AIRTL_IO_TIMEOUT') throw error; }
  return cache ? airtl.projectCachedAsync(cache) : null;
}
const saveQueues = new Map();
function saveCacheAsync(root, source, isCurrent = () => true) {
  if (!root) return Promise.resolve();
  const previous = saveQueues.get(root) || Promise.resolve();
  const work = previous.catch(() => {}).then(() => writeCacheAsync(root, source, isCurrent));
  saveQueues.set(root, work); return work.finally(() => { if (saveQueues.get(root) === work) saveQueues.delete(root); });
}
async function writeCacheAsync(root, source, isCurrent) {
  if (!isCurrent()) return;
  const file = cacheFile(root); if (!file) return;
  let previous = null;
  try { previous = JSON.parse(await disk('read-selection', file, () => fs.promises.readFile(file, 'utf8'))); } catch (error) { if (error.code === 'AIRTL_IO_TIMEOUT') throw error; }
  const value = await airtl.projectUpdateCacheAsync(previous, source, new Date().toISOString());
  const temporary = file + '.' + process.pid + '.tmp';
  try { await disk('mkdir-selection', file, () => fs.promises.mkdir(path.dirname(file), { recursive: true }));
    await disk('write-selection', temporary, () => fs.promises.writeFile(temporary, JSON.stringify(value, null, 2), 'utf8'));
    if (isCurrent()) await disk('commit-selection', file, () => fs.promises.rename(temporary, file));
  } catch (_) {} finally { try { await disk('cleanup-selection', temporary, () => fs.promises.unlink(temporary)); } catch (_) {} }
}
const saveCache = (root, source) => writeCache(root, airtl.projectUpdateCache(readCache(root), source, new Date().toISOString()));
const walkFind = (roots, depth, predicate) => airtl.projectWalk(roots || [], depth).filter(c => predicate(c.path, path.basename(c.path)));

function inferLang(file, declared) {
  if (typeof declared === 'string' && declared.trim()) return declared.trim().toLowerCase();
  const ext = path.extname(file || '').toLowerCase();
  if (ext === '.vhd' || ext === '.vhdl') return 'vhdl';
  if (ext === '.sv' || ext === '.svh') return 'systemverilog';
  if (ext === '.v' || ext === '.vh') return 'verilog';
  return '';
}

function toDesignInputSpec(proj = {}, source = null) {
  const existing = proj && proj.designInputSpec;
  const originKind = (existing && existing.originKind) || (source && source.mode) || proj.mode || 'xpr';
  const headerDirs = [];
  for (const h of proj.headerFiles || []) {
    const p = typeof h === 'string' ? h : (h && h.path);
    if (p) headerDirs.push(path.dirname(path.resolve(p)));
  }
  const seenInc = new Set();
  const includeDirs = [];
  for (const dir of [...((existing && existing.includeDirs) || []), ...(proj.includeDirs || []), ...headerDirs]) {
    if (!dir) continue;
    const resolved = path.resolve(dir).replace(/\\/g, '/');
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenInc.has(key)) continue;
    seenInc.add(key);
    includeDirs.push(resolved);
  }
  const seenDef = new Set();
  const defines = [];
  for (const def of [...((existing && existing.defines) || []), ...(proj.defines || [])]) {
    if (typeof def !== 'string' || !def.trim() || seenDef.has(def)) continue;
    seenDef.add(def);
    defines.push(def);
  }
  const designFiles = existing && Array.isArray(existing.designFiles)
    ? existing.designFiles
    : [
        ...(proj.srcFiles || []).map(f => {
          const p = typeof f === 'string' ? f : (f && f.path) || '';
          return { path: p, lang: inferLang(p, f && (f.lang || f.language)), lib: (f && (f.lib || f.library || f.logicalLibrary)) || 'work', role: 'user_rtl' };
        }),
        ...(proj.ipFiles || []).map(f => {
          const p = typeof f === 'string' ? f : (f && f.path) || '';
          return { path: p, lang: inferLang(p, f && (f.lang || f.language)), lib: (f && (f.lib || f.library || f.logicalLibrary)) || 'work', role: 'ip_stub' };
        }),
      ].filter(f => f.path);
  const simFiles = existing && Array.isArray(existing.simFiles)
    ? existing.simFiles
    : (proj.simFiles || []).map(f => {
        const p = typeof f === 'string' ? f : (f && f.path) || '';
        return { path: p, lang: inferLang(p, f && (f.lang || f.language)), lib: (f && (f.lib || f.library || f.logicalLibrary)) || 'work' };
      }).filter(f => f.path);
  const defaultBinding = originKind === 'xpr'
    ? { vendor: 'vivado', mode: 'bound', libraryDirs: [], libraryFiles: [] }
    : { vendor: 'none', mode: 'optional', libraryDirs: [], libraryFiles: [] };
  const rawBinding = existing && existing.vendorLibraryBinding;
  const vendorLibraryBinding = rawBinding && typeof rawBinding === 'object'
    ? {
        vendor: typeof rawBinding.vendor === 'string' && rawBinding.vendor.trim() ? rawBinding.vendor.trim() : defaultBinding.vendor,
        mode: typeof rawBinding.mode === 'string' && rawBinding.mode.trim() ? rawBinding.mode.trim() : defaultBinding.mode,
        libraryDirs: Array.isArray(rawBinding.libraryDirs) ? [...rawBinding.libraryDirs] : [],
        libraryFiles: Array.isArray(rawBinding.libraryFiles) ? [...rawBinding.libraryFiles] : [],
      }
    : defaultBinding;
  return {
    originKind,
    designFiles,
    simFiles,
    includeDirs,
    defines,
    top: {
      designTop: (existing && existing.top && existing.top.designTop) || proj.designTop || proj.top || '',
      simTop: (existing && existing.top && existing.top.simTop) || proj.simTop || '',
    },
    constraints: (existing && Array.isArray(existing.constraints))
      ? existing.constraints
      : (proj.xdcFiles || []).map(f => (typeof f === 'string' ? f : f && f.path)).filter(Boolean),
    diagnostics: (existing && Array.isArray(existing.diagnostics))
      ? existing.diagnostics
      : (Array.isArray(proj.diagnostics) ? proj.diagnostics : []),
    vendorLibraryBinding,
  };
}

module.exports = {
  discover, discoverAll, discoverAllAsync, resolveSync, resolveCachedAny, loadProject, loadProjectAsync, pickTopSourceFile,
  readCache, writeCache, cachedPathFor, saveCache, saveCacheAsync, resolveCachedAnyAsync, walkFind, SKIP_DIRS,
  toDesignInputSpec,
  isGeneratedHdlPath: airtl.isGeneratedHdlPath,
  isSimHdlFile: airtl.isSimHdlFile,
  inferSimTop: airtl.inferSimTop,
};
