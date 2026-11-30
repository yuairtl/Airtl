'use strict';

// Airtl-managed paired project operations.
//
// A source project is exactly one XPR plus its same-basename .airtl manager and
// the manager's airtldata scope.  Copy, move and rename must treat those three
// paths as one unit.  This module never guesses a project from directory order:
// callers pass the exact XPR they selected.
//
// The implementation uses a durable, restart-readable transaction journal.  A
// run may terminate at any point; recovery either promotes a complete staged
// target or removes only artifacts this operation created, never treating a
// lone XPR/.airtl as a complete project and never overwriting an unknown target.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { atomicWriteJson, ensureDir, nowIso } = require('./util');

const OPERATION_VERSION = 1;
const OPERATION_DIR = '.operations';
const EXCLUDED_DATA_ENTRIES = new Set(['.runtime', '.local', '.operations']);

function normalizedPath(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
  return normalizedPath(a) === normalizedPath(b);
}

function managerForXpr(xprPath) {
  const absolute = path.resolve(String(xprPath));
  return path.join(path.dirname(absolute), `${path.basename(absolute, path.extname(absolute))}.airtl`);
}

function targetDataDirectory(managerPath) {
  return path.join(path.dirname(path.resolve(managerPath)), 'airtldata', path.basename(managerPath, path.extname(managerPath)));
}

function operationRootFor(managerPath) {
  return path.join(path.dirname(path.resolve(managerPath)), 'airtldata', OPERATION_DIR);
}

function dataDirectoryFromManager(managerPath) {
  const absolute = path.resolve(managerPath);
  const manager = readJson(absolute, null);
  if (manager && typeof manager.dataRoot === 'string' && manager.dataRoot.trim()) {
    return path.isAbsolute(manager.dataRoot) ? path.resolve(manager.dataRoot) : path.resolve(path.dirname(absolute), manager.dataRoot);
  }
  return targetDataDirectory(absolute);
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function fsyncFile(file) {
  let handle;
  try {
    handle = fs.openSync(file, 'r');
    fs.fsyncSync(handle);
  } catch {
    // Directory handles and some filesystems reject fsync.  The data has still
    // been written; the journal records the stage before it is treated as
    // committed.
  } finally {
    if (handle !== undefined) {
      try { fs.closeSync(handle); } catch {}
    }
  }
}

function fsyncDirectory(dir) {
  let handle;
  try {
    handle = fs.openSync(dir, 'r');
    fs.fsyncSync(handle);
  } catch {
    // Not supported on Windows; best effort only.
  } finally {
    if (handle !== undefined) {
      try { fs.closeSync(handle); } catch {}
    }
  }
}

function writeFileDurable(file, data) {
  ensureDir(path.dirname(file));
  const handle = fs.openSync(file, 'w');
  try {
    fs.writeFileSync(handle, data);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

function copyFileDurable(source, target) {
  ensureDir(path.dirname(target));
  const input = fs.openSync(source, 'r');
  const output = fs.openSync(target, 'w');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(input, buffer, 0, buffer.length, null);
      if (!read) break;
      let offset = 0;
      while (offset < read) offset += fs.writeSync(output, buffer, offset, read - offset);
    }
    fs.fsyncSync(output);
  } finally {
    fs.closeSync(input);
    fs.closeSync(output);
  }
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const handle = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(handle, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(handle);
  }
  return hash.digest('hex');
}

function fileMeta(file) {
  const stat = fs.statSync(file);
  return { sha256: sha256File(file), size: stat.size };
}

function treeManifest(root) {
  const entries = [];
  const walk = (dir, relative) => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const nextRelative = relative ? `${relative}/${name}` : name;
      if (excludedDataEntry(nextRelative)) continue;
      const absolute = path.join(dir, name);
      const stat = fs.lstatSync(absolute);
      if (stat.isDirectory()) {
        walk(absolute, nextRelative);
      } else if (stat.isFile()) {
        entries.push({ path: nextRelative, size: stat.size, sha256: sha256File(absolute) });
      } else {
        // Links and unusual entries are not copied silently as regular data.
        const error = new Error(`Unsupported entry in architecture data: ${absolute}`);
        error.code = 'UNSUPPORTED_DATA_ENTRY';
        throw error;
      }
    }
  };
  walk(root, '');
  return entries;
}

function excludedDataEntry(relative) {
  if (!relative) return false;
  const first = relative.split('/')[0];
  if (EXCLUDED_DATA_ENTRIES.has(first)) return true;
  // The checkpoint snapshots are copied so a renamed/copied project keeps its
  // handoff history, but the local Git repository itself is not: it is a
  // machine-local cache and its worktree metadata must not be shared.
  return relative === 'history/checkpoints/.git' || relative.startsWith('history/checkpoints/.git/');
}

function rewriteCheckpointCache(stagedDataDir, targetDataDir) {
  const stagedHistory = path.join(stagedDataDir, 'history', 'checkpoints');
  if (!pathExists(stagedHistory)) return;
  const targetHistory = path.join(targetDataDir, 'history', 'checkpoints');
  const indexFile = path.join(stagedHistory, 'index.json');
  const index = readJson(indexFile, null);
  if (Array.isArray(index)) {
    for (const entry of index) {
      if (!entry || typeof entry !== 'object') continue;
      const checkpointId = String(entry.checkpointId || path.basename(String(entry.directory || '')));
      if (!checkpointId) continue;
      entry.historyDir = targetHistory;
      entry.directory = path.join(targetHistory, 'checkpoints', checkpointId);
    }
    writeFileDurable(indexFile, JSON.stringify(index, null, 2) + '\n');
  }
  const checkpointsDir = path.join(stagedHistory, 'checkpoints');
  let names = [];
  try { names = fs.readdirSync(checkpointsDir); } catch { return; }
  for (const name of names) {
    const metaFile = path.join(checkpointsDir, name, 'meta.json');
    const meta = readJson(metaFile, null);
    if (!meta || typeof meta !== 'object') continue;
    meta.historyDir = targetHistory;
    meta.directory = path.join(targetHistory, 'checkpoints', name);
    writeFileDurable(metaFile, JSON.stringify(meta, null, 2) + '\n');
  }
  fsyncDirectory(stagedHistory);
}

function copyTree(source, target) {
  const walk = (from, to, relative) => {
    ensureDir(to);
    const names = fs.readdirSync(from).sort();
    for (const name of names) {
      const nextRelative = relative ? `${relative}/${name}` : name;
      if (excludedDataEntry(nextRelative)) continue;
      const fromPath = path.join(from, name);
      const toPath = path.join(to, name);
      const stat = fs.lstatSync(fromPath);
      if (stat.isDirectory()) {
        walk(fromPath, toPath, nextRelative);
      } else if (stat.isFile()) {
        copyFileDurable(fromPath, toPath);
      } else {
        const error = new Error(`Unsupported entry in architecture data: ${fromPath}`);
        error.code = 'UNSUPPORTED_DATA_ENTRY';
        throw error;
      }
    }
    fsyncDirectory(to);
  };
  walk(source, target, '');
}

function removeTree(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (error) {
    const wrapped = new Error(`Could not remove transaction artifact ${target}: ${error.message}`);
    wrapped.code = 'CLEANUP_FAILED';
    throw wrapped;
  }
}

function pathExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function normalizeManagerForTarget(manager, targetManagerPath, targetXprPath) {
  const targetData = targetDataDirectory(targetManagerPath);
  manager.dataRoot = path.relative(path.dirname(targetManagerPath), targetData).replace(/\\/g, '/');
  if (manager.sourceEntry) {
    const sourceEntry = String(manager.sourceEntry);
    const targetEntry = path.relative(path.dirname(targetManagerPath), targetXprPath).replace(/\\/g, '/');
    // Only an entry that unambiguously mirrored the old XPR basename is
    // rewritten.  Any other recorded source entry is left as explicit data.
    const sourceBase = path.basename(String(manager.__sourceXpr || ''), path.extname(String(manager.__sourceXpr || '')));
    const entryBase = path.basename(sourceEntry, path.extname(sourceEntry));
    if (sourceBase && entryBase === sourceBase) manager.sourceEntry = targetEntry;
  }
  delete manager.__sourceXpr;
  return manager;
}

function operationError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

function maybeFault(fault, stage) {
  if (!fault) return;
  const stages = Array.isArray(fault) ? fault : (typeof fault === 'string' ? [{ at: fault }] : [fault]);
  const match = stages.find((entry) => entry && entry.at === stage);
  if (!match) return;
  const error = new Error(`Injected project-operation fault at ${stage}`);
  error.code = 'INJECTED_FAULT';
  error.stage = stage;
  throw error;
}

function inspectPair(xprPath) {
  const xpr = path.resolve(String(xprPath));
  const managerPath = managerForXpr(xpr);
  const result = {
    kind: 'xpr',
    xpr,
    manager: managerPath,
    dataDir: null,
    xprExists: pathExists(xpr),
    managerExists: pathExists(managerPath),
    dataExists: false,
    status: 'pair-missing',
    complete: false,
    error: null,
  };
  if (!result.xprExists) {
    result.status = 'xpr-missing';
    result.error = 'The selected XPR does not exist.';
    return result;
  }
  if (!result.managerExists) {
    result.error = `No same-basename architecture manager exists for ${path.basename(xpr)}.`;
    return result;
  }
  try {
    const manager = readJson(managerPath, null);
    if (!manager || manager.magic !== 'AIRTL') {
      result.status = 'manager-corrupt';
      result.error = 'The paired .airtl manager is not an Airtl manager entry.';
      return result;
    }
    result.dataDir = dataDirectoryFromManager(managerPath);
    result.dataExists = pathExists(result.dataDir);
    if (!result.dataExists) {
      result.status = 'data-missing';
      result.error = 'The paired .airtl manager points to a missing airtldata scope.';
      return result;
    }
    if (!pathExists(path.join(result.dataDir, 'frozen.json')) || !pathExists(path.join(result.dataDir, 'diff.json'))) {
      result.status = 'data-incomplete';
      result.error = 'The paired airtldata scope lacks frozen.json/diff.json; it is not a complete project.';
      return result;
    }
    result.status = 'complete';
    result.complete = true;
    return result;
  } catch (error) {
    result.status = 'manager-corrupt';
    result.error = String(error.message || error);
    return result;
  }
}

function inspectWorkspacePairing(workspaceRoot) {
  const root = path.resolve(workspaceRoot);
  let names = [];
  try { names = fs.readdirSync(root); } catch {}
  const xprNames = names.filter((name) => name.toLowerCase().endsWith('.xpr')).sort();
  const managerNames = names.filter((name) => name.toLowerCase().endsWith('.airtl')).sort();
  const projects = xprNames.map((name) => inspectPair(path.join(root, name)));
  const xprBases = new Set(xprNames.map((name) => name.slice(0, -4).toLowerCase()));
  const orphanManagers = managerNames
    .filter((name) => !xprBases.has(name.slice(0, -6).toLowerCase()))
    .map((name) => path.join(root, name));
  return {
    workspaceRoot: root,
    projects,
    orphanManagers,
    ambiguous: projects.length > 1,
  };
}

function planProjectOperation({ kind, sourceXpr, targetXpr } = {}) {
  if (!['copy', 'move', 'rename'].includes(kind)) {
    throw operationError('INVALID_OPERATION', `Unsupported project operation: ${kind}`);
  }
  const source = path.resolve(String(sourceXpr || ''));
  const target = path.resolve(String(targetXpr || ''));
  if (!source.toLowerCase().endsWith('.xpr')) throw operationError('INVALID_XPR', 'The source project must be selected as its exact .xpr path.');
  if (!target.toLowerCase().endsWith('.xpr')) throw operationError('INVALID_XPR', 'The target project must end with .xpr.');
  if (samePath(source, target)) throw operationError('TARGET_CONFLICT', 'The target project is the current project.');

  const sourceManager = managerForXpr(source);
  const sourceData = dataDirectoryFromManager(sourceManager);
  if (!pathExists(source)) throw operationError('SOURCE_MISSING', `The source XPR does not exist: ${source}`);
  if (!pathExists(sourceManager)) {
    throw operationError('PAIR_MISSING', `The source project has no same-basename .airtl manager: ${sourceManager}`);
  }
  const manager = readJson(sourceManager, null);
  if (!manager || manager.magic !== 'AIRTL') {
    throw operationError('MANAGER_CORRUPT', `The source .airtl manager is not readable: ${sourceManager}`);
  }
  if (!pathExists(sourceData)) {
    throw operationError('DATA_MISSING', `The source manager points to a missing airtldata scope: ${sourceData}`);
  }
  if (!pathExists(path.join(sourceData, 'frozen.json')) || !pathExists(path.join(sourceData, 'diff.json'))) {
    throw operationError('DATA_INCOMPLETE', `The source airtldata scope is incomplete: ${sourceData}`);
  }
  try {
    const frozen = readJson(path.join(sourceData, 'frozen.json'), null);
    const diff = readJson(path.join(sourceData, 'diff.json'), null);
    if (!frozen || !diff || !frozen.modules || !diff.changeSets) {
      throw new Error('missing frozen modules or diff change sets');
    }
    if (Number(diff.baseFrozenRevision) !== Number(frozen.frozenRevision)) {
      throw new Error('frozen/diff base revisions do not match');
    }
  } catch (error) {
    throw operationError('DATA_CORRUPT', `The source airtldata scope is corrupt: ${error.message}`);
  }

  const targetManager = managerForXpr(target);
  const targetData = targetDataDirectory(targetManager);
  const conflicts = [target, targetManager, targetData].filter((candidate) => pathExists(candidate));
  if (conflicts.length) {
    throw operationError('TARGET_CONFLICT', `The target already exists; no project file or data scope was overwritten: ${conflicts.join(', ')}`, { conflicts });
  }
  if (samePath(sourceData, targetData) || samePath(sourceManager, targetManager)) {
    throw operationError('TARGET_CONFLICT', 'The target would share the source manager or data scope.');
  }

  const operationId = `op_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const targetDir = path.dirname(target);
  const targetBase = path.basename(target, path.extname(target));
  const roots = [...new Set([operationRootFor(sourceManager), operationRootFor(targetManager)].map((root) => path.resolve(root)))];
  return {
    operationId,
    kind: kind === 'rename' ? 'move' : kind,
    rename: kind === 'rename',
    source: { xpr: source, manager: sourceManager, dataDir: sourceData },
    target: { xpr: target, manager: targetManager, dataDir: targetData },
    temp: {
      xpr: path.join(targetDir, `.${targetBase}.airtl-${operationId}.xpr.tmp`),
      manager: path.join(targetDir, `.${targetBase}.airtl-${operationId}.manager.tmp`),
      data: path.join(targetDir, `.${targetBase}.airtl-${operationId}.data.tmp`),
    },
    roots,
    manager,
  };
}

function stagedManifest(plan) {
  return {
    xpr: fileMeta(plan.temp.xpr),
    manager: fileMeta(plan.temp.manager),
    data: treeManifest(plan.temp.data),
  };
}

function matchesFileMeta(file, meta) {
  try {
    const stat = fs.statSync(file);
    return stat.size === meta.size && sha256File(file) === meta.sha256;
  } catch {
    return false;
  }
}

function verifyTree(root, manifest) {
  try {
    const actual = treeManifest(root);
    if (actual.length !== manifest.length) return false;
    const expected = new Map(manifest.map((entry) => [entry.path, entry]));
    for (const entry of actual) {
      const wanted = expected.get(entry.path);
      if (!wanted || wanted.size !== entry.size || wanted.sha256 !== entry.sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function verifyStaged(plan, journal) {
  if (!journal.staged) return false;
  try {
    if (!matchesFileMeta(plan.temp.xpr, journal.staged.xpr)) return false;
    if (!matchesFileMeta(plan.temp.manager, journal.staged.manager)) return false;
    return verifyTree(plan.temp.data, journal.staged.data);
  } catch {
    return false;
  }
}

function managerMatchesTarget(managerPath, targetDataDir) {
  try {
    const manager = readJson(managerPath, null);
    if (!manager || manager.magic !== 'AIRTL') return false;
    return samePath(dataDirectoryFromManager(managerPath), targetDataDir);
  } catch {
    return false;
  }
}

function verifyPromotable(plan, journal) {
  if (!journal.staged) return false;
  try {
    const dataReady = (pathExists(plan.target.dataDir) && verifyTree(plan.target.dataDir, journal.staged.data))
      || (pathExists(plan.temp.data) && verifyTree(plan.temp.data, journal.staged.data));
    const managerReady = (pathExists(plan.target.manager) && matchesFileMeta(plan.target.manager, journal.staged.manager))
      || (pathExists(plan.temp.manager) && matchesFileMeta(plan.temp.manager, journal.staged.manager));
    const xprReady = (pathExists(plan.target.xpr) && matchesFileMeta(plan.target.xpr, journal.staged.xpr))
      || (pathExists(plan.temp.xpr) && matchesFileMeta(plan.temp.xpr, journal.staged.xpr));
    return dataReady && managerReady && xprReady;
  } catch {
    return false;
  }
}

function verifyTarget(plan, journal) {
  try {
    if (!pathExists(plan.target.xpr) || !pathExists(plan.target.manager) || !pathExists(plan.target.dataDir)) return false;
    if (!pathExists(path.join(plan.target.dataDir, 'frozen.json')) || !pathExists(path.join(plan.target.dataDir, 'diff.json'))) return false;
    if (!managerMatchesTarget(plan.target.manager, plan.target.dataDir)) return false;
    if (journal.staged) {
      if (!matchesFileMeta(plan.target.xpr, journal.staged.xpr)) return false;
      if (!matchesFileMeta(plan.target.manager, journal.staged.manager)) return false;
      if (!verifyTree(plan.target.dataDir, journal.staged.data)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function promote(source, target) {
  if (!pathExists(source)) {
    if (pathExists(target)) return;
    throw operationError('RECOVERY_ARTIFACT_MISSING', `Transaction artifact is missing: ${source}`);
  }
  if (pathExists(target)) {
    // A previous recovery attempt may already have promoted this artifact.
    // Only accept an identical artifact; never delete unknown content.
    if (source.includes('.data.tmp')) {
      // Directory identity is verified by the caller's staged manifest.
      removeTree(source);
      return;
    }
    if (sha256File(source) !== sha256File(target)) {
      throw operationError('TARGET_CONFLICT', `The target changed during recovery and was not overwritten: ${target}`);
    }
    removeTree(source);
    return;
  }
  ensureDir(path.dirname(target));
  fs.renameSync(source, target);
  fsyncDirectory(path.dirname(target));
}

function writeJournal(plan, journal) {
  journal.revision = Number(journal.revision || 0) + 1;
  journal.updatedAt = nowIso();
  const text = JSON.stringify(journal, null, 2) + '\n';
  for (const root of plan.roots) {
    ensureDir(root);
    const file = path.join(root, `${plan.operationId}.json`);
    writeFileDurable(file, text);
    fsyncDirectory(root);
  }
}

function cleanupSource(plan, journal) {
  for (const target of [plan.source.dataDir, plan.source.manager, plan.source.xpr]) {
    if (pathExists(target)) removeTree(target);
  }
  journal.sourceRemovedAt = nowIso();
  writeJournal(plan, journal);
}

function finishCommitted(plan, journal) {
  if (!verifyTarget(plan, journal)) {
    throw operationError('RECOVERY_TARGET_INCOMPLETE', `The committed target is not complete: ${plan.target.manager}`);
  }
  if (plan.kind === 'move') cleanupSource(plan, journal);
  journal.phase = 'complete';
  journal.completedAt = nowIso();
  journal.error = null;
  writeJournal(plan, journal);
  return { operationId: plan.operationId, outcome: 'completed', target: plan.target, journal };
}

function rollback(plan, journal) {
  // The source is untouched until a move reaches its committed phase.  If it is
  // already gone, rolling back would create a data-loss window: report instead
  // of pretending the old state still exists.
  if (plan.kind === 'move') {
    for (const item of [plan.source.xpr, plan.source.manager, plan.source.dataDir]) {
      if (!pathExists(item)) {
        throw operationError('RECOVERY_SOURCE_MISSING', `Cannot roll back because the old source is incomplete: ${item}`);
      }
    }
  }
  for (const temp of [plan.temp.xpr, plan.temp.manager, plan.temp.data]) {
    if (pathExists(temp)) removeTree(temp);
  }
  // Only delete final artifacts that exactly match this operation's staged
  // data.  A concurrently created/unknown target is left alone.
  const canRemoveFinal = (finalPath, stageMeta, isTree) => {
    if (!pathExists(finalPath)) return true;
    if (!journal.staged) return false;
    return isTree ? verifyTree(finalPath, stageMeta) : matchesFileMeta(finalPath, stageMeta);
  };
  if (journal.staged) {
    if (!canRemoveFinal(plan.target.xpr, journal.staged.xpr, false)
      || !canRemoveFinal(plan.target.manager, journal.staged.manager, false)
      || !canRemoveFinal(plan.target.dataDir, journal.staged.data, true)) {
      throw operationError('RECOVERY_CONFLICT', 'A target path contains content this operation did not stage; it was not removed.');
    }
    for (const target of [plan.target.dataDir, plan.target.manager, plan.target.xpr]) {
      if (pathExists(target)) removeTree(target);
    }
  }
  journal.phase = 'rolled-back';
  journal.completedAt = nowIso();
  writeJournal(plan, journal);
  return { operationId: plan.operationId, outcome: 'rolled-back', journal };
}

function recoverJournal(plan, journal) {
  if (journal.phase === 'complete') return { operationId: plan.operationId, outcome: 'already-complete', journal };
  if (journal.phase === 'rolled-back') return { operationId: plan.operationId, outcome: 'already-rolled-back', journal };
  if (journal.phase === 'committed') return finishCommitted(plan, journal);
  if (journal.phase === 'committing') {
    if (verifyTarget(plan, journal)) return finishCommitted(plan, journal);
    if (verifyStaged(plan, journal) || verifyPromotable(plan, journal)) return commitJournal(plan, journal);
    return rollback(plan, journal);
  }
  if (journal.phase === 'staged') {
    if (verifyStaged(plan, journal)) return commitJournal(plan, journal);
    return rollback(plan, journal);
  }
  // prepared: no staging manifest exists; discard temp files and any artifacts
  // that can be proven to be ours.
  return rollback(plan, journal);
}

function promoteData(plan, journal) {
  if (pathExists(plan.target.dataDir)) {
    // A previous attempt may already have renamed the exact staged tree.  An
    // unknown/partial target tree is never removed or overwritten.
    if (!journal.staged || !verifyTree(plan.target.dataDir, journal.staged.data)) {
      throw operationError('TARGET_CONFLICT', `The target data scope changed during recovery: ${plan.target.dataDir}`);
    }
    if (pathExists(plan.temp.data)) removeTree(plan.temp.data);
    return;
  }
  promote(plan.temp.data, plan.target.dataDir);
}

function commitJournal(plan, journal) {
  journal.phase = 'committing';
  writeJournal(plan, journal);
  promoteData(plan, journal);
  promote(plan.temp.manager, plan.target.manager);
  promote(plan.temp.xpr, plan.target.xpr);
  journal.phase = 'committed';
  writeJournal(plan, journal);
  return finishCommitted(plan, journal);
}

function executeProjectOperation({ kind, sourceXpr, targetXpr, fault = null } = {}) {
  const plan = planProjectOperation({ kind, sourceXpr, targetXpr });
  ensureDir(path.dirname(plan.target.xpr));
  const createdDirs = [];
  const ensureCreated = (dir) => {
    const missing = [];
    let current = path.resolve(dir);
    while (!pathExists(current)) {
      missing.push(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    ensureDir(dir);
    for (const item of missing.reverse()) createdDirs.push(item);
  };
  ensureCreated(path.dirname(plan.target.xpr));

  const journal = {
    version: OPERATION_VERSION,
    operationId: plan.operationId,
    kind: plan.kind,
    rename: plan.rename,
    phase: 'prepared',
    revision: 0,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    source: plan.source,
    target: plan.target,
    temp: plan.temp,
    roots: plan.roots,
    createdDirs,
    staged: null,
    error: null,
  };
  writeJournal(plan, journal);
  maybeFault(fault, 'afterJournalPrepare');

  try {
    copyFileDurable(plan.source.xpr, plan.temp.xpr);
    ensureDir(path.dirname(plan.temp.manager));
    const manager = { ...readJson(plan.source.manager, {}), __sourceXpr: plan.source.xpr };
    normalizeManagerForTarget(manager, plan.target.manager, plan.target.xpr);
    writeFileDurable(plan.temp.manager, JSON.stringify(manager, null, 2) + '\n');
    maybeFault(fault, 'duringDataCopy');
    copyTree(plan.source.dataDir, plan.temp.data);
    rewriteCheckpointCache(plan.temp.data, plan.target.dataDir);
    maybeFault(fault, 'afterDataCopy');

    journal.staged = stagedManifest(plan);
    journal.phase = 'staged';
    writeJournal(plan, journal);
    maybeFault(fault, 'afterStage');

    journal.phase = 'committing';
    writeJournal(plan, journal);
    promoteData(plan, journal);
    maybeFault(fault, 'afterDataPromote');
    promote(plan.temp.manager, plan.target.manager);
    maybeFault(fault, 'afterManagerPromote');
    promote(plan.temp.xpr, plan.target.xpr);
    maybeFault(fault, 'afterXprPromote');

    journal.phase = 'committed';
    writeJournal(plan, journal);
    maybeFault(fault, 'afterCommit');
    return finishCommitted(plan, journal);
  } catch (error) {
    // Do not auto-rollback a crash-injected or IO failure here.  Recovery is a
    // separate, restart-safe step so the same code path can be exercised in
    // tests and after a real process exit.
    journal.error = { code: error.code || 'OPERATION_FAILED', message: String(error.message || error), at: nowIso() };
    if (error.code !== 'INJECTED_FAULT') writeJournal(plan, journal);
    throw error;
  }
}

function copyProject(options = {}) {
  return executeProjectOperation({ ...options, kind: 'copy' });
}

function moveProject(options = {}) {
  return executeProjectOperation({ ...options, kind: 'move' });
}

function renameProject({ sourceXpr, newName, fault = null } = {}) {
  const name = String(newName || '').trim();
  if (!name || /[\\/:*?"<>|]/.test(name) || name === '.' || name === '..') {
    throw operationError('INVALID_NAME', 'A plain new project name is required.');
  }
  const source = path.resolve(String(sourceXpr || ''));
  const target = path.join(path.dirname(source), `${name}.xpr`);
  return executeProjectOperation({ sourceXpr: source, targetXpr: target, kind: 'rename', fault });
}

function journalFilesIn(roots) {
  const files = [];
  for (const root of roots) {
    let names = [];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (name.toLowerCase().endsWith('.json')) files.push(path.join(root, name));
    }
  }
  return files;
}

function workspaceRootsToOperationRoots(workspaceRoots) {
  const roots = [];
  for (const workspaceRoot of workspaceRoots) {
    const root = path.resolve(workspaceRoot);
    roots.push(path.join(root, 'airtldata', OPERATION_DIR));
    let names = [];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      const candidate = path.join(root, name);
      try {
        if (!fs.statSync(candidate).isDirectory()) continue;
      } catch { continue; }
      roots.push(path.join(candidate, 'airtldata', OPERATION_DIR));
    }
  }
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

function recoverProjectOperations({ roots = [], workspaceRoots = [], strict = false } = {}) {
  const allRoots = [...new Set([
    ...roots.map((root) => path.resolve(root)),
    ...workspaceRootsToOperationRoots(workspaceRoots),
  ])];
  const journals = new Map();
  for (const file of journalFilesIn(allRoots)) {
    try {
      const journal = readJson(file, null);
      if (!journal || !journal.operationId || !journal.source || !journal.target || !journal.temp) continue;
      const previous = journals.get(journal.operationId);
      if (!previous || Number(journal.revision || 0) > Number(previous.journal.revision || 0)) {
        journals.set(journal.operationId, { journal, file });
      }
    } catch (error) {
      if (strict) throw error;
    }
  }
  const recovered = [];
  const errors = [];
  for (const { journal } of journals.values()) {
    const discoveredRoots = allRoots.filter((root) => journalFilesIn([root]).some((file) => path.basename(file) === `${journal.operationId}.json`));
    const recordedRoots = Array.isArray(journal.roots) ? journal.roots : [];
    const plan = {
      operationId: journal.operationId,
      kind: journal.kind,
      rename: Boolean(journal.rename),
      source: journal.source,
      target: journal.target,
      temp: journal.temp,
      roots: [...new Set([...recordedRoots, ...discoveredRoots])],
    };
    if (!plan.roots.length) plan.roots = allRoots;
    try {
      recovered.push(recoverJournal(plan, journal));
    } catch (error) {
      const record = {
        operationId: journal.operationId,
        outcome: 'error',
        code: error.code || 'RECOVERY_FAILED',
        message: String(error.message || error),
      };
      errors.push(record);
      if (strict) throw error;
    }
  }
  return { recovered, errors, roots: allRoots };
}

module.exports = {
  OPERATION_VERSION,
  OPERATION_DIR,
  managerForXpr,
  targetDataDirectory,
  dataDirectoryFromManager,
  operationRootFor,
  inspectPair,
  inspectWorkspacePairing,
  planProjectOperation,
  copyProject,
  moveProject,
  renameProject,
  recoverProjectOperations,
  verifyTarget,
  samePath,
};
