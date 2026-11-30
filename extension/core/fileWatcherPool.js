'use strict';

const fs = require('fs');
const path = require('path');
const { pathKey } = require('./pathKey');

const DEFAULT_MAX_EXTERNAL_WATCHERS = 8;
const DEFAULT_MAX_TOTAL_WATCHERS = 12;
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_STAT_CONCURRENCY = 8;

function trimTrailingSlash(key) {
  if (!key) return '';
  if (key === '/' || /^[a-z]:\/$/i.test(key)) return key;
  return key.replace(/\/+$/, '');
}

function normalizeDirKey(dir) {
  if (!dir || typeof dir !== 'string') return '';
  return trimTrailingSlash(pathKey(dir));
}

function isSameOrAncestor(ancestorKey, childKey) {
  const a = trimTrailingSlash(ancestorKey);
  const c = trimTrailingSlash(childKey);
  if (!a || !c) return false;
  if (a === c) return true;
  if (a.endsWith('/')) return c.startsWith(a);
  return c.startsWith(a + '/');
}

/**
 * Collapse a list of directory entries into a minimal set of mutually
 * non-overlapping roots (any descendant of a kept directory folds into its
 * ancestor, accumulating its weight).
 *
 * @param {Array<{dir: string, key?: string, weight?: number, isWorkspaceRoot?: boolean}>} entries
 * @returns {Array<{dir: string, key: string, weight: number, isWorkspaceRoot: boolean}>}
 */
function collapseDirectories(entries) {
  const dedup = new Map();
  for (const raw of entries || []) {
    const dir = typeof raw === 'string' ? raw : raw && raw.dir;
    if (!dir) continue;
    const key = (typeof raw === 'object' && raw.key) ? trimTrailingSlash(raw.key) : normalizeDirKey(dir);
    if (!key) continue;
    const weight = (typeof raw === 'object' && Number.isFinite(raw.weight) && raw.weight > 0) ? raw.weight : 1;
    const isWorkspaceRoot = Boolean(typeof raw === 'object' && raw.isWorkspaceRoot);
    const existing = dedup.get(key);
    if (existing) {
      existing.weight += weight;
      existing.isWorkspaceRoot = existing.isWorkspaceRoot || isWorkspaceRoot;
    } else {
      dedup.set(key, { dir: path.resolve(dir), key, weight, isWorkspaceRoot });
    }
  }
  const sorted = [...dedup.values()].sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key));
  const kept = [];
  for (const candidate of sorted) {
    const ancestor = kept.find(item => isSameOrAncestor(item.key, candidate.key));
    if (ancestor) {
      ancestor.weight += candidate.weight;
      ancestor.isWorkspaceRoot = ancestor.isWorkspaceRoot || candidate.isWorkspaceRoot;
    } else {
      kept.push(candidate);
    }
  }
  return kept;
}

async function statSignature(filePath) {
  try {
    const stat = await fs.promises.stat(filePath);
    return `${stat.size}:${Math.floor(stat.mtimeMs)}:${stat.isDirectory() ? 'd' : 'f'}`;
  } catch (error) {
    if (error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return 'missing';
    return 'error';
  }
}

/**
 * Shared bounded filesystem watcher pool.
 *
 * Goals:
 * 1. Share one OS watcher registry across extension disk watchers and HDL
 *    language services so duplicate directories never allocate extra inotify
 *    instances.
 * 2. Collapse workspace subdirectories onto their workspace root and collapse
 *    parent/child external directories into minimal non-overlapping roots.
 * 3. Enforce hard caps (default <= 8 external, <= 12 total) and wrap every
 *    createFileSystemWatcher call in try/catch so Linux default
 *    fs.inotify.max_user_instances=128 is never exhausted.
 * 4. Automatically degrade overflow or EMFILE-failed tracked files to bounded
 *    asynchronous fs.stat mtime polling (timer + window-focus wakeup).
 */
class BoundedFileWatcherPool {
  constructor(vscode, options = {}) {
    this.vscode = vscode || {};
    this.maxExternalWatchers = Number.isInteger(options.maxExternalWatchers) && options.maxExternalWatchers >= 0
      ? options.maxExternalWatchers : DEFAULT_MAX_EXTERNAL_WATCHERS;
    this.maxTotalWatchers = Number.isInteger(options.maxTotalWatchers) && options.maxTotalWatchers >= 0
      ? options.maxTotalWatchers : DEFAULT_MAX_TOTAL_WATCHERS;
    this.pollIntervalMs = Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0
      ? options.pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
    this.statConcurrency = Number.isInteger(options.statConcurrency) && options.statConcurrency > 0
      ? options.statConcurrency : DEFAULT_STAT_CONCURRENCY;
    this.output = options.output || null;
    this.getWorkspaceRoots = typeof options.getWorkspaceRoots === 'function' ? options.getWorkspaceRoots : null;

    this.scopes = new Map();        // scopeId -> { directories, dirKeys, trackedFiles, fileKeys, onChange }
    this.osWatchers = new Map();    // dirKey -> vscode.FileSystemWatcher
    this.watcherMeta = new Map();   // dirKey -> { dir, isWorkspaceRoot }
    this.overflowFiles = new Map(); // fileKey -> { path, scopeIds: Set<string> }
    this.fileStamps = new Map();    // fileKey -> signature string
    this.pollTimer = null;
    this.pollInFlight = null;
    this.baselineGeneration = 0;
    this.baselineReady = Promise.resolve();
    this.failedAttempts = 0;
    this.loggedDegradation = false;
    this.disposed = false;

    this.windowStateSubscription = null;
    if (this.vscode.window && typeof this.vscode.window.onDidChangeWindowState === 'function') {
      try {
        this.windowStateSubscription = this.vscode.window.onDidChangeWindowState(state => {
          if (!this.disposed && state && state.focused && this.overflowFiles.size > 0) {
            void this.pollNow();
          }
        });
      } catch (_) {
        this.windowStateSubscription = null;
      }
    }
  }

  _workspaceRoots() {
    const rawRoots = [];
    if (this.getWorkspaceRoots) {
      try {
        const list = this.getWorkspaceRoots();
        if (Array.isArray(list)) rawRoots.push(...list);
      } catch (_) { /* ignore */ }
    } else {
      const folders = this.vscode.workspace && this.vscode.workspace.workspaceFolders;
      if (Array.isArray(folders)) {
        for (const folder of folders) {
          const fsPath = folder && folder.uri && folder.uri.fsPath;
          if (fsPath) rawRoots.push(fsPath);
        }
      }
    }
    return collapseDirectories(rawRoots.map(dir => ({ dir, isWorkspaceRoot: true })));
  }

  setScope(scopeId, config) {
    if (this.disposed) return;
    if (!config) {
      this.removeScope(scopeId);
      return;
    }
    const directories = [...new Set((config.directories || []).filter(d => typeof d === 'string' && d.trim()))];
    const dirKeys = new Set(directories.map(normalizeDirKey).filter(Boolean));
    const trackedFiles = [];
    const fileKeys = new Set();
    for (const file of config.trackedFiles || []) {
      if (typeof file !== 'string' || !file.trim()) continue;
      const key = pathKey(file);
      if (fileKeys.has(key)) continue;
      fileKeys.add(key);
      trackedFiles.push({ path: path.resolve(file), key });
    }
    this.scopes.set(scopeId, {
      id: scopeId,
      directories,
      dirKeys,
      trackedFiles,
      fileKeys,
      onChange: typeof config.onChange === 'function' ? config.onChange : null,
    });
    this.reconcile();
  }

  removeScope(scopeId) {
    if (!this.scopes.has(scopeId)) return;
    this.scopes.delete(scopeId);
    this.reconcile();
  }

  isDirectoryWatched(directory) {
    const key = normalizeDirKey(directory);
    if (!key) return false;
    for (const watchedKey of this.osWatchers.keys()) {
      if (isSameOrAncestor(watchedKey, key)) return true;
    }
    return false;
  }

  isPathWatched(filePath) {
    if (!filePath) return false;
    const key = pathKey(filePath);
    for (const watchedKey of this.osWatchers.keys()) {
      if (isSameOrAncestor(watchedKey, key)) return true;
    }
    return false;
  }

  areDirectoriesWatched(directories) {
    const list = [...(directories || [])].filter(Boolean);
    if (list.length === 0) return true;
    return list.every(dir => this.isDirectoryWatched(dir));
  }

  stats() {
    let workspaceWatchers = 0;
    let externalWatchers = 0;
    for (const meta of this.watcherMeta.values()) {
      if (meta.isWorkspaceRoot) workspaceWatchers++;
      else externalWatchers++;
    }
    return {
      activeWatchers: this.osWatchers.size,
      workspaceWatchers,
      externalWatchers,
      maxExternalWatchers: this.maxExternalWatchers,
      maxTotalWatchers: this.maxTotalWatchers,
      overflowFileCount: this.overflowFiles.size,
      failedAttempts: this.failedAttempts,
    };
  }

  reconcile() {
    if (this.disposed) return;
    const wsRoots = this._workspaceRoots();
    const candidates = [];

    for (const scope of this.scopes.values()) {
      // Count tracked files per directory to prioritize busiest external dirs
      // when capping external watchers.
      const dirWeights = new Map();
      for (const file of scope.trackedFiles) {
        const dirKey = normalizeDirKey(path.dirname(file.path));
        if (dirKey) dirWeights.set(dirKey, (dirWeights.get(dirKey) || 0) + 1);
      }
      for (const dir of scope.directories) {
        const key = normalizeDirKey(dir);
        if (!key) continue;
        const containingWs = wsRoots.find(root => isSameOrAncestor(root.key, key));
        if (containingWs) {
          candidates.push({
            dir: containingWs.dir,
            key: containingWs.key,
            weight: dirWeights.get(key) || 1,
            isWorkspaceRoot: true,
          });
        } else {
          candidates.push({
            dir: path.resolve(dir),
            key,
            weight: dirWeights.get(key) || 1,
            isWorkspaceRoot: false,
          });
        }
      }
    }

    const collapsed = collapseDirectories(candidates);
    const workspaceCandidates = collapsed
      .filter(entry => entry.isWorkspaceRoot)
      .sort((a, b) => a.key.localeCompare(b.key));
    const externalCandidates = collapsed
      .filter(entry => !entry.isWorkspaceRoot)
      .sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));

    const selected = [];
    for (const entry of workspaceCandidates) {
      if (selected.length >= this.maxTotalWatchers) break;
      selected.push(entry);
    }
    const remainingTotal = Math.max(0, this.maxTotalWatchers - selected.length);
    const externalLimit = Math.min(this.maxExternalWatchers, remainingTotal);
    for (const entry of externalCandidates.slice(0, externalLimit)) {
      selected.push(entry);
    }

    const desiredByKey = new Map(selected.map(entry => [entry.key, entry]));

    // 1. Dispose obsolete OS watchers first to free inotify instances before creating new ones.
    for (const [key, watcher] of [...this.osWatchers.entries()]) {
      if (!desiredByKey.has(key)) {
        try { watcher.dispose(); } catch (_) { /* ignore */ }
        this.osWatchers.delete(key);
        this.watcherMeta.delete(key);
      }
    }

    // 2. Create missing OS watchers within budget with full try/catch safety.
    const workspace = this.vscode && this.vscode.workspace;
    const RelativePattern = this.vscode && this.vscode.RelativePattern;
    if (workspace && typeof workspace.createFileSystemWatcher === 'function' && RelativePattern) {
      for (const entry of selected) {
        if (this.osWatchers.has(entry.key)) {
          this.watcherMeta.set(entry.key, { dir: entry.dir, isWorkspaceRoot: entry.isWorkspaceRoot });
          continue;
        }
        let watcher;
        try {
          watcher = workspace.createFileSystemWatcher(new RelativePattern(entry.dir, '**/*'));
        } catch (error) {
          this.failedAttempts++;
          this._logDegradationOnce(
            `[file-watcher] createFileSystemWatcher failed for "${entry.dir}" (${error && error.code || error && error.message || 'error'}); falling back to stat polling.`
          );
          continue;
        }
        if (!watcher) continue;
        const dispatch = uri => {
          if (this.disposed || !uri || !uri.fsPath) return;
          this._dispatchFileChange(uri.fsPath);
        };
        try {
          if (typeof watcher.onDidChange === 'function') watcher.onDidChange(dispatch);
          if (typeof watcher.onDidCreate === 'function') watcher.onDidCreate(dispatch);
          if (typeof watcher.onDidDelete === 'function') watcher.onDidDelete(dispatch);
        } catch (_) { /* ignore */ }
        this.osWatchers.set(entry.key, watcher);
        this.watcherMeta.set(entry.key, { dir: entry.dir, isWorkspaceRoot: entry.isWorkspaceRoot });
      }
    }

    if (externalCandidates.length > externalLimit) {
      this._logDegradationOnce(
        `[file-watcher] Capped external watchers at ${externalLimit}/${externalCandidates.length} directories; overflow files use throttled stat polling.`
      );
    }

    // 3. Recompute overflow files that need mtime stat polling fallback.
    this._syncOverflowPolling();
  }

  _logDegradationOnce(message) {
    if (this.loggedDegradation || !this.output || typeof this.output.appendLine !== 'function') return;
    this.loggedDegradation = true;
    this.output.appendLine(message);
  }

  _dispatchFileChange(fsPath) {
    const fileKey = pathKey(fsPath);
    for (const scope of this.scopes.values()) {
      if (!scope.onChange) continue;
      let matched = scope.fileKeys.has(fileKey);
      if (!matched) {
        for (const dirKey of scope.dirKeys) {
          if (isSameOrAncestor(dirKey, fileKey)) {
            matched = true;
            break;
          }
        }
      }
      if (matched) {
        try { scope.onChange(fsPath); } catch (_) { /* isolate scope errors */ }
      }
    }
  }

  _syncOverflowPolling() {
    const nextOverflow = new Map();
    for (const scope of this.scopes.values()) {
      if (!scope.onChange || scope.trackedFiles.length === 0) continue;
      for (const file of scope.trackedFiles) {
        if (this.isPathWatched(file.path)) continue;
        let entry = nextOverflow.get(file.key);
        if (!entry) {
          entry = { path: file.path, scopeIds: new Set() };
          nextOverflow.set(file.key, entry);
        }
        entry.scopeIds.add(scope.id);
      }
    }

    this.overflowFiles = nextOverflow;
    for (const key of [...this.fileStamps.keys()]) {
      if (!this.overflowFiles.has(key)) this.fileStamps.delete(key);
    }

    if (this.overflowFiles.size === 0) {
      this._stopPolling();
      return;
    }

    // Capture baseline signatures for newly-added overflow files without firing false changes.
    const unseeded = [];
    for (const [key, entry] of this.overflowFiles.entries()) {
      if (!this.fileStamps.has(key)) unseeded.push([key, entry.path]);
    }
    if (unseeded.length > 0) {
      const gen = ++this.baselineGeneration;
      this.baselineReady = this._seedBaseline(unseeded, gen);
    }

    this._startPolling();
  }

  ready() {
    return this.baselineReady;
  }

  async _seedBaseline(entries, gen) {
    let cursor = 0;
    const workers = Math.min(this.statConcurrency, entries.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (!this.disposed && gen === this.baselineGeneration && cursor < entries.length) {
        const [key, filePath] = entries[cursor++];
        if (!this.overflowFiles.has(key) || this.fileStamps.has(key)) continue;
        const sig = await statSignature(filePath);
        if (!this.disposed && this.overflowFiles.has(key) && !this.fileStamps.has(key)) {
          this.fileStamps.set(key, sig);
        }
      }
    }));
  }

  _startPolling() {
    if (this.disposed || this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.pollNow();
    }, this.pollIntervalMs);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  _stopPolling() {
    if (!this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  async pollNow() {
    if (this.disposed || this.overflowFiles.size === 0) return [];
    if (this.pollInFlight) return this.pollInFlight;

    const run = (async () => {
      const snapshot = [...this.overflowFiles.entries()];
      const changed = [];
      let cursor = 0;
      const workers = Math.min(this.statConcurrency, snapshot.length);
      await Promise.all(Array.from({ length: workers }, async () => {
        while (!this.disposed && cursor < snapshot.length) {
          const [key, entry] = snapshot[cursor++];
          const sig = await statSignature(entry.path);
          if (this.disposed || !this.overflowFiles.has(key)) continue;
          const previous = this.fileStamps.get(key);
          this.fileStamps.set(key, sig);
          if (previous !== undefined && previous !== sig) {
            changed.push(entry);
          }
        }
      }));
      if (this.disposed) return [];
      for (const entry of changed) {
        for (const scopeId of entry.scopeIds) {
          const scope = this.scopes.get(scopeId);
          if (scope && scope.onChange) {
            try { scope.onChange(entry.path); } catch (_) { /* isolate scope errors */ }
          }
        }
      }
      return changed.map(item => item.path);
    })();

    this.pollInFlight = run;
    try {
      return await run;
    } finally {
      if (this.pollInFlight === run) this.pollInFlight = null;
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this._stopPolling();
    if (this.windowStateSubscription && typeof this.windowStateSubscription.dispose === 'function') {
      try { this.windowStateSubscription.dispose(); } catch (_) { /* ignore */ }
    }
    this.windowStateSubscription = null;
    for (const watcher of this.osWatchers.values()) {
      try { watcher.dispose(); } catch (_) { /* ignore */ }
    }
    this.osWatchers.clear();
    this.watcherMeta.clear();
    this.scopes.clear();
    this.overflowFiles.clear();
    this.fileStamps.clear();
  }
}

module.exports = {
  BoundedFileWatcherPool,
  collapseDirectories,
  isSameOrAncestor,
  DEFAULT_MAX_EXTERNAL_WATCHERS,
  DEFAULT_MAX_TOTAL_WATCHERS,
  DEFAULT_POLL_INTERVAL_MS,
};
