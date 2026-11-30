'use strict';

// Layer 4 Session Track & Foreign/Deferred Binding State Machine.
// Synchronizes ephemeral view-model state with Layer 2 daemon RPCs while
// enforcing:
// - `SEC-3`: zero `mcp.authorizeSession` on foreign-workspace sessions;
// - `F-11`: `cwd` & `archived` filtering so foreign/archived sessions never leak;
// - `F-12` / `G-08`: read-only foreign session browse (`browsingForeignSessionId`)
//   without `airtl-dsh-binding-rejected` yank-back loops;
// - `R2-5`: mid-turn / Architecture-write-lock deferral (`pendingSameWorkspaceSession`)
//   committed automatically as soon as the active turn or lock releases.

const path = require('node:path');
const crypto = require('node:crypto');
const { isWithinDirectory } = require('./session/workspaceScope');
const {
  formatFriendlyAiError: formatFriendlyDshError,
  isSessionBusyError: isVisibleMainBusyError,
} = require('../../core/aiErrors');

function normalizeFolderKey(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return '';
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function folderPathOfItem(item) {
  if (!item || typeof item !== 'object') return '';
  for (const candidate of [
    item.workspaceFolder,
    item.workspaceFolderPath,
    item.workspacePath,
    item.workspaceDir,
    item.cwd,
    item?.header?.cwd,
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  if (typeof item.workspaceId === 'string' && item.workspaceId.trim() && path.isAbsolute(item.workspaceId.trim())) {
    return item.workspaceId.trim();
  }
  return '';
}

function folderKeyOfItem(item) {
  if (!item || typeof item !== 'object') return '';
  for (const keyProp of [item.workspaceFolderKey, item.workspaceRealpathKey]) {
    if (typeof keyProp === 'string' && keyProp.trim()) {
      const raw = keyProp.trim();
      return path.isAbsolute(raw) ? normalizeFolderKey(raw) : raw;
    }
  }
  const rawFolder = folderPathOfItem(item);
  if (rawFolder) {
    return path.isAbsolute(rawFolder) ? normalizeFolderKey(rawFolder) : rawFolder;
  }
  return '';
}

function matchesWorkspaceFolder(activeFolderKey, activeWorkspaceDir, candidatePathOrKey) {
  if (!activeFolderKey) return true;
  if (!candidatePathOrKey) return false;
  if (path.isAbsolute(candidatePathOrKey)) {
    const normCand = normalizeFolderKey(candidatePathOrKey);
    if (normCand === activeFolderKey) return true;
    if (activeWorkspaceDir && isWithinDirectory(activeWorkspaceDir, candidatePathOrKey)) return true;
    return false;
  }
  return candidatePathOrKey === activeFolderKey;
}

function createSessionTrackCoordinator({
  vscode,
  daemonRpc,
  isManaged = () => true,
  isArchLockActive = () => false,
  onForeignStateChanged = null,
  onDeferredSessionCommitted = null,
} = {}) {
  const listeners = new Set();
  const panels = new Map();
  let project = null;
  let bindings = [];
  let selectedSessionId = '';
  let browsingForeignSessionId = '';
  let pendingSameWorkspaceSession = null;
  const knownForeignSessions = new Set();
  const activeTurnTokens = new Set();
  const daemonRunningSessions = new Set();
  const ephemeralTaskSessions = new Set();
  const runningEphemeralSessions = new Set();
  const runningEphemeralTasks = new Map();
  const ephemeralSessionMeta = new Map();
  let panelGen = 0;
  let pendingCommitScheduled = false;
  let pendingCommitInFlight = null;

  const notifyListeners = () => {
    for (const fn of listeners) {
      try { fn(); } catch (_) {}
    }
  };

  const emitForeignChange = () => {
    if (typeof onForeignStateChanged === 'function') {
      try { onForeignStateChanged(Boolean(browsingForeignSessionId), browsingForeignSessionId); } catch (_) {}
    }
  };

  const hostKeyFor = () => {
    const cfg = vscode?.workspace?.getConfiguration?.('vivadoProjectExplorer.ai.dsh');
    const mode = cfg?.get?.('runtimeMode', 'managed') === 'external' ? 'external' : 'managed';
    return mode === 'managed' ? 'managed' : String(cfg?.get?.('url', 'http://127.0.0.1:3080') || 'external');
  };

  const isTurnOrArchLockActive = () =>
    activeTurnTokens.size > 0 || daemonRunningSessions.size > 0 || Boolean(isArchLockActive?.());

  const authorizeVisibleMain = async sessionId => {
    if (!sessionId) return;
    await daemonRpc('mcp.authorizeSession', sessionId).catch(() => {});
  };

  const commitPendingSameWorkspaceSession = async () => {
    if (isTurnOrArchLockActive() || !pendingSameWorkspaceSession) return false;
    const pending = pendingSameWorkspaceSession;
    const currentKey = project?.key || '';
    const currentHostKey = project?.hostKey || hostKeyFor();
    if (pending.projectKey !== currentKey || pending.hostKey !== currentHostKey) {
      pendingSameWorkspaceSession = null;
      return false;
    }
    pendingSameWorkspaceSession = null;

    const workspaceDir = project?.workspaceDir || pending.workspacePath || pending.workspaceId || '';
    await daemonRpc('dsh.selectSession', {
      workspaceFolderKey: currentKey || normalizeFolderKey(workspaceDir),
      sessionId: pending.sessionId,
      workspaceFolder: workspaceDir,
      workspaceFolderPath: workspaceDir,
      incomingWorkspacePath: pending.workspacePath || '',
      incomingDshWorkspaceId: pending.workspaceId || '',
      mode: 'panel-beacon',
      deferPersist: false,
      track: 'visible-main',
    }).catch(() => {});

    if ((project?.key || '') !== currentKey || (project?.hostKey || hostKeyFor()) !== currentHostKey) {
      return false;
    }
    if (isTurnOrArchLockActive()) {
      pendingSameWorkspaceSession = pending;
      return false;
    }

    await authorizeVisibleMain(pending.sessionId);
    if ((project?.key || '') !== currentKey || (project?.hostKey || hostKeyFor()) !== currentHostKey) {
      return false;
    }

    const hadForeign = Boolean(browsingForeignSessionId);
    browsingForeignSessionId = '';
    selectedSessionId = pending.sessionId;
    ephemeralTaskSessions.delete(pending.sessionId);
    runningEphemeralSessions.delete(pending.sessionId);
    ephemeralSessionMeta.delete(pending.sessionId);
    const effectiveWsId = pending.workspaceId || workspaceDir;
    const existingPendingBinding = bindings.find(b => b.sessionId === pending.sessionId);
    if (existingPendingBinding) {
      if (effectiveWsId) existingPendingBinding.workspaceId = effectiveWsId;
      if (pending.workspaceId && !path.isAbsolute(pending.workspaceId)) {
        existingPendingBinding.dshWorkspaceId = pending.workspaceId;
      }
      if (!existingPendingBinding.workspaceFolder && workspaceDir) {
        existingPendingBinding.workspaceFolder = workspaceDir;
      }
      if (!existingPendingBinding.workspaceFolderKey && currentKey) {
        existingPendingBinding.workspaceFolderKey = currentKey;
      }
    } else {
      bindings.push({
        sessionId: pending.sessionId,
        workspaceId: effectiveWsId,
        ...(pending.workspaceId && !path.isAbsolute(pending.workspaceId) ? { dshWorkspaceId: pending.workspaceId } : {}),
        workspaceFolder: workspaceDir,
        workspaceFolderKey: currentKey,
        hostKey: currentHostKey,
        title: pending.sessionId,
      });
    }

    for (const entry of panels.values()) {
      if (entry.projectKey === currentKey && entry.hostKey === currentHostKey) {
        entry.sessionId = pending.sessionId;
        if (pending.workspaceId) entry.workspaceId = pending.workspaceId;
        if (typeof entry.webview?.postMessage === 'function') {
          void Promise.resolve(entry.webview.postMessage({
            type: 'airtl-dsh-binding-ack',
            panelId: entry.panelId,
            generation: entry.generation,
            projectKey: entry.projectKey,
            workspaceId: entry.workspaceId || pending.workspaceId || workspaceDir,
            sessionId: pending.sessionId,
            selected: true,
          })).catch(() => {});
        }
      }
    }

    if (hadForeign) emitForeignChange();
    notifyListeners();
    if (typeof onDeferredSessionCommitted === 'function') {
      try { onDeferredSessionCommitted(pending); } catch (_) {}
    }
    return true;
  };

  const schedulePendingCommit = () => {
    if (pendingCommitScheduled || !pendingSameWorkspaceSession || isTurnOrArchLockActive()) return;
    pendingCommitScheduled = true;
    // Defer via setImmediate so synchronous post-await assertions (such as
    // frozen `ArchitectureDispatcher.dispatch` line 142 `assertSessionBinding`)
    // observe the turn's original session binding on the resolving microtask
    // before the deferred session switch commits on the very next tick.
    const timer = setImmediate(() => {
      pendingCommitScheduled = false;
      if (isTurnOrArchLockActive() || !pendingSameWorkspaceSession) return;
      const op = commitPendingSameWorkspaceSession().finally(() => {
        if (pendingCommitInFlight === op) pendingCommitInFlight = null;
      });
      pendingCommitInFlight = op;
    });
    timer.unref?.();
  };

  return {
    currentProject() {
      return project ? { ...project } : null;
    },
    setProject(nextProject) {
      const hk = hostKeyFor();
      const prevKey = project?.key || '';
      project = nextProject ? { ...nextProject, hostKey: hk } : null;
      if (!project || project.key !== prevKey) {
        selectedSessionId = '';
        const hadForeign = Boolean(browsingForeignSessionId);
        browsingForeignSessionId = '';
        pendingSameWorkspaceSession = null;
        daemonRunningSessions.clear();
        ephemeralTaskSessions.clear();
        runningEphemeralSessions.clear();
        runningEphemeralTasks.clear();
        ephemeralSessionMeta.clear();
        knownForeignSessions.clear();
        bindings = [];
        if (hadForeign) emitForeignChange();
      }
      notifyListeners();
    },
    syncFromDaemon({ sessions = [], daemonBindings = [], archivedSessionIds = [] } = {}) {
      const hk = hostKeyFor();
      const merged = [];
      const seen = new Set();
      const foreignSessions = new Set();
      const archivedSet = new Set(
        (Array.isArray(archivedSessionIds) ? archivedSessionIds : [])
          .filter(id => typeof id === 'string' && id.trim())
          .map(id => id.trim()),
      );
      for (const item of Array.isArray(sessions) ? sessions : []) {
        const sid = String(item?.sessionId || item?.id || '').trim();
        if (sid && item?.archived === true) archivedSet.add(sid);
      }

      let authoritativeSelected = '';
      const activeFolderKey = project?.key || '';
      const activeWorkspaceDir = project?.workspaceDir || '';
      const prevDshWsBySid = new Map();
      for (const prev of bindings) {
        if (!prev?.sessionId) continue;
        const prevDshId = (typeof prev.dshWorkspaceId === 'string' && prev.dshWorkspaceId.trim() && !path.isAbsolute(prev.dshWorkspaceId.trim()))
          ? prev.dshWorkspaceId.trim()
          : ((typeof prev.workspaceId === 'string' && prev.workspaceId.trim() && !path.isAbsolute(prev.workspaceId.trim()))
            ? prev.workspaceId.trim()
            : '');
        if (prevDshId) prevDshWsBySid.set(prev.sessionId, prevDshId);
      }
      const resolveDshWorkspaceId = (item, sid) => {
        if (typeof item?.dshWorkspaceId === 'string' && item.dshWorkspaceId.trim() && !path.isAbsolute(item.dshWorkspaceId.trim())) {
          return item.dshWorkspaceId.trim();
        }
        if (typeof item?.workspaceId === 'string' && item.workspaceId.trim() && !path.isAbsolute(item.workspaceId.trim())) {
          return item.workspaceId.trim();
        }
        return prevDshWsBySid.get(sid) || '';
      };

      for (const item of Array.isArray(daemonBindings) ? daemonBindings : []) {
        if (!item || item.archived === true) continue;
        const sid = String(item.visibleMainSessionId || item.sessionId || item.id || '').trim();
        if (!sid || archivedSet.has(sid)) continue;
        const rawFolder = folderPathOfItem(item);
        const itemFolderKey = folderKeyOfItem(item);
        if (activeFolderKey && (rawFolder || itemFolderKey)) {
          const same = rawFolder && path.isAbsolute(rawFolder)
            ? matchesWorkspaceFolder(activeFolderKey, activeWorkspaceDir, rawFolder)
            : matchesWorkspaceFolder(activeFolderKey, activeWorkspaceDir, itemFolderKey);
          if (!same) {
            foreignSessions.add(sid);
            knownForeignSessions.add(sid);
            continue;
          }
        }
        if (!authoritativeSelected && activeFolderKey && (itemFolderKey === activeFolderKey ||
            (rawFolder && path.isAbsolute(rawFolder) && matchesWorkspaceFolder(activeFolderKey, activeWorkspaceDir, rawFolder)))) {
          authoritativeSelected = sid;
        }
        if (seen.has(sid)) continue;
        seen.add(sid);
        const dshWsId = resolveDshWorkspaceId(item, sid);
        merged.push({
          sessionId: sid,
          workspaceId: dshWsId || item.workspaceFolder || item.workspaceId || activeWorkspaceDir || '',
          ...(dshWsId ? { dshWorkspaceId: dshWsId } : {}),
          workspaceFolder: rawFolder || activeWorkspaceDir || '',
          workspaceFolderKey: itemFolderKey || activeFolderKey,
          hostKey: hk,
          title: item.title || sid,
        });
      }

      for (const item of Array.isArray(sessions) ? sessions : []) {
        if (!item || item.archived === true) continue;
        const sid = String(item.sessionId || item.id || '').trim();
        if (!sid || archivedSet.has(sid) || seen.has(sid) || foreignSessions.has(sid)) continue;
        const rawFolder = folderPathOfItem(item);
        const itemFolderKey = folderKeyOfItem(item);
        if (activeFolderKey && (rawFolder || itemFolderKey)) {
          const same = rawFolder && path.isAbsolute(rawFolder)
            ? matchesWorkspaceFolder(activeFolderKey, activeWorkspaceDir, rawFolder)
            : matchesWorkspaceFolder(activeFolderKey, activeWorkspaceDir, itemFolderKey);
          if (!same) {
            foreignSessions.add(sid);
            knownForeignSessions.add(sid);
            continue;
          }
        }
        seen.add(sid);
        const dshWsId = resolveDshWorkspaceId(item, sid);
        merged.push({
          sessionId: sid,
          workspaceId: dshWsId || item.workspaceFolder || item.cwd || item?.header?.cwd || item.workspaceId || activeWorkspaceDir || '',
          ...(dshWsId ? { dshWorkspaceId: dshWsId } : {}),
          workspaceFolder: rawFolder || activeWorkspaceDir || '',
          workspaceFolderKey: itemFolderKey || activeFolderKey,
          hostKey: hk,
          title: item.title || item?.header?.title || sid,
        });
      }

      bindings = merged;
      if (selectedSessionId && (foreignSessions.has(selectedSessionId) || archivedSet.has(selectedSessionId))) {
        selectedSessionId = '';
      }
      if (!isTurnOrArchLockActive()) {
        if (authoritativeSelected) {
          selectedSessionId = authoritativeSelected;
        } else if (!selectedSessionId) {
          const fallback = activeFolderKey
            ? merged.find(b => !b.workspaceFolderKey || b.workspaceFolderKey === activeFolderKey)
            : merged[0];
          if (fallback) selectedSessionId = fallback.sessionId;
        }
      } else if (!selectedSessionId && authoritativeSelected) {
        selectedSessionId = authoritativeSelected;
      }
      notifyListeners();
    },
    list() {
      return bindings.slice();
    },
    getSelected() {
      const hk = project?.hostKey || hostKeyFor();
      const activeFolderKey = project?.key || '';
      const activeWorkspaceDir = project?.workspaceDir || '';
      const belongsToActiveFolder = b => {
        if (!b) return false;
        if (!activeFolderKey) return true;
        const fk = folderKeyOfItem(b);
        if (!fk) return true;
        return matchesWorkspaceFolder(activeFolderKey, activeWorkspaceDir, fk);
      };
      const exact = selectedSessionId
        ? bindings.find(b => b.sessionId === selectedSessionId && belongsToActiveFolder(b))
        : null;
      if (exact) return { ...exact, hostKey: hk };
      if (selectedSessionId) {
        return { sessionId: selectedSessionId, workspaceId: activeWorkspaceDir, hostKey: hk };
      }
      const activeFallback = bindings.find(belongsToActiveFolder) || null;
      if (activeFallback) return { ...activeFallback, hostKey: hk };
      return null;
    },
    getBrowsingForeignSessionId() {
      return browsingForeignSessionId;
    },
    getPendingSameWorkspaceSession() {
      return pendingSameWorkspaceSession ? { ...pendingSameWorkspaceSession } : null;
    },
    isTurnOrArchLockActive,
    beginTurnLock(label = 'turn') {
      const token = `${label}:${crypto.randomUUID()}`;
      activeTurnTokens.add(token);
      return token;
    },
    endTurnLock(token) {
      if (token) activeTurnTokens.delete(token);
      if (!isTurnOrArchLockActive() && pendingSameWorkspaceSession) {
        schedulePendingCommit();
      }
    },
    notifyArchLockReleased() {
      if (!isTurnOrArchLockActive() && pendingSameWorkspaceSession) {
        schedulePendingCommit();
      }
    },
    isEphemeralTaskSession(sid) {
      const norm = typeof sid === 'string' ? sid.trim() : '';
      return Boolean(norm && ephemeralTaskSessions.has(norm));
    },
    isEphemeralTaskRunning() {
      return runningEphemeralSessions.size > 0;
    },
    noteDaemonTaskState(task) {
      if (!task || typeof task !== 'object') return;
      const sid = typeof task.sessionId === 'string' ? task.sessionId.trim() : '';
      if (task.sessionTrack === 'dedicated-bg' || task.track === 'dedicated-bg') {
        const taskKey = String(task.taskId || task.requestId || task.id || sid || '').trim();
        if (task.status === 'running' || task.status === 'executing') {
          if (sid) {
            ephemeralTaskSessions.add(sid);
            runningEphemeralSessions.add(sid);
          }
          if (taskKey) runningEphemeralTasks.set(taskKey, sid || true);
        } else if (['ended', 'completed', 'failed', 'cancelled', 'rejected'].includes(task.status)) {
          if (sid && sid !== selectedSessionId) ephemeralTaskSessions.add(sid);
          if (taskKey) runningEphemeralTasks.delete(taskKey);
          if (runningEphemeralTasks.size === 0) {
            runningEphemeralSessions.clear();
          } else if (sid) {
            runningEphemeralSessions.delete(sid);
          }
        } else if (sid && sid !== selectedSessionId) {
          ephemeralTaskSessions.add(sid);
        }
        return;
      }
      if (!sid) return;
      if (task.status === 'running' || task.status === 'executing') {
        if (!selectedSessionId || sid === selectedSessionId) {
          daemonRunningSessions.add(sid);
        }
      } else if (['ended', 'completed', 'failed', 'cancelled', 'rejected'].includes(task.status)) {
        if (daemonRunningSessions.delete(sid) && !isTurnOrArchLockActive() && pendingSameWorkspaceSession) {
          schedulePendingCommit();
        }
      }
    },
    flushPendingCommit() {
      return pendingCommitInFlight || Promise.resolve(false);
    },
    async select(sessionId) {
      selectedSessionId = String(sessionId || '').trim();
      pendingSameWorkspaceSession = null;
      const hadForeign = Boolean(browsingForeignSessionId);
      browsingForeignSessionId = '';
      if (selectedSessionId) {
        const activeFolderKey = project?.key || '';
        const activeWorkspaceDir = project?.workspaceDir || '';
        const currentHostKey = project?.hostKey || hostKeyFor();
        const ephMeta = ephemeralSessionMeta.get(selectedSessionId);
        ephemeralTaskSessions.delete(selectedSessionId);
        runningEphemeralSessions.delete(selectedSessionId);
        ephemeralSessionMeta.delete(selectedSessionId);
        if (!bindings.some(b => b.sessionId === selectedSessionId)) {
          let panelWsId = '';
          for (const entry of panels.values()) {
            if (entry.sessionId === selectedSessionId && entry.workspaceId) {
              panelWsId = entry.workspaceId;
              break;
            }
          }
          const folderPeer = bindings.find(b => !activeFolderKey || !b.workspaceFolderKey || b.workspaceFolderKey === activeFolderKey);
          const peerDshWsId = folderPeer?.dshWorkspaceId || (folderPeer?.workspaceId && !path.isAbsolute(folderPeer.workspaceId) ? folderPeer.workspaceId : '');
          const effectiveWsId = ephMeta?.workspaceId || panelWsId || peerDshWsId || ephMeta?.workspacePath || activeWorkspaceDir;
          const dshWsId = (effectiveWsId && !path.isAbsolute(effectiveWsId)) ? effectiveWsId : '';
          if (effectiveWsId || activeFolderKey) {
            bindings.push({
              sessionId: selectedSessionId,
              workspaceId: effectiveWsId,
              ...(dshWsId ? { dshWorkspaceId: dshWsId } : {}),
              workspaceFolder: ephMeta?.workspacePath || activeWorkspaceDir,
              workspaceFolderKey: activeFolderKey,
              hostKey: currentHostKey,
              title: selectedSessionId,
            });
          }
        }
        await daemonRpc('dsh.selectSession', {
          workspaceFolderKey: activeFolderKey,
          sessionId: selectedSessionId,
          workspaceFolder: activeWorkspaceDir,
          workspaceFolderPath: activeWorkspaceDir,
          track: 'visible-main',
        }).catch(() => {});
        await authorizeVisibleMain(selectedSessionId);
      }
      if (hadForeign) emitForeignChange();
      notifyListeners();
      return this.getSelected();
    },
    beginPanel(panelId, webview = null) {
      const current = project || { key: '', hostKey: hostKeyFor() };
      const info = {
        panelId: panelId || crypto.randomBytes(8).toString('hex'),
        generation: ++panelGen,
        projectKey: current.key,
        hostKey: current.hostKey,
        visible: true,
        sessionId: '',
        workspaceId: '',
        webview: webview || null,
      };
      panels.set(info.panelId, info);
      const { webview: _wv, ...publicInfo } = info;
      return publicInfo;
    },
    endPanel(panelId, generation) {
      const entry = panels.get(panelId);
      if (entry && (generation === undefined || entry.generation === generation)) {
        panels.delete(panelId);
      }
    },
    setPanelVisible(panelId, visible) {
      const entry = panels.get(panelId);
      if (!entry) return false;
      const nextVisible = Boolean(visible);
      if (entry.visible === nextVisible) return false;
      entry.visible = nextVisible;
      notifyListeners();
      return true;
    },
    async bindPanelVisibleSession({
      panelId,
      generation,
      projectKey,
      hostKey,
      workspaceId,
      sessionId,
      workspacePath = '',
      acknowledgeOnly = false,
    }) {
      const normalizedWorkspaceId = typeof workspaceId === 'string' ? workspaceId.trim() : '';
      const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
      const normalizedWorkspacePath = typeof workspacePath === 'string' ? workspacePath.trim() : '';
      const isBindingContextValid = () => {
        const currentEntry = panels.get(panelId);
        if (generation !== undefined && (!currentEntry || currentEntry.generation !== generation)) return false;
        if (projectKey !== undefined && (project?.key || '') !== projectKey) return false;
        if (hostKey !== undefined && (project?.hostKey || hostKeyFor()) !== hostKey) return false;
        return true;
      };
      if (!isBindingContextValid() || !normalizedSessionId) return null;

      const initialProjectKey = project?.key || '';
      const initialHostKey = project?.hostKey || hostKeyFor();
      const initialWorkspaceDir = project?.workspaceDir || '';
      const managed = Boolean(acknowledgeOnly || isManaged?.());

      if (managed) {
        const deferNow = isTurnOrArchLockActive();
        const isRunningEphemeral = ephemeralTaskSessions.has(normalizedSessionId) && runningEphemeralSessions.size > 0;
        if (
          isRunningEphemeral &&
          !browsingForeignSessionId &&
          normalizedWorkspaceId &&
          !knownForeignSessions.has(normalizedSessionId)
        ) {
          const currentEntry = panels.get(panelId);
          if (
            currentEntry &&
            currentEntry.sessionId === normalizedSessionId &&
            currentEntry.workspaceId === normalizedWorkspaceId
          ) {
            return {
              workspaceId: normalizedWorkspaceId,
              sessionId: normalizedSessionId,
              selected: false,
              ephemeralTask: true,
            };
          }
        }
        if (
          !deferNow &&
          !isRunningEphemeral &&
          !pendingSameWorkspaceSession &&
          !browsingForeignSessionId &&
          normalizedWorkspaceId &&
          selectedSessionId === normalizedSessionId &&
          !knownForeignSessions.has(normalizedSessionId)
        ) {
          const currentEntry = panels.get(panelId);
          const currentBinding = bindings.find(b => b.sessionId === normalizedSessionId);
          if (
            currentEntry &&
            currentEntry.sessionId === normalizedSessionId &&
            currentEntry.workspaceId === normalizedWorkspaceId &&
            currentBinding &&
            currentBinding.workspaceId === normalizedWorkspaceId
          ) {
            return { workspaceId: normalizedWorkspaceId, sessionId: normalizedSessionId, selected: true };
          }
        }

        const selectRes = await daemonRpc('dsh.selectSession', {
          workspaceFolderKey: initialProjectKey || normalizeFolderKey(normalizedWorkspacePath || normalizedWorkspaceId),
          sessionId: normalizedSessionId,
          workspaceFolder: initialWorkspaceDir || normalizedWorkspacePath || normalizedWorkspaceId,
          workspaceFolderPath: initialWorkspaceDir || normalizedWorkspacePath || normalizedWorkspaceId,
          incomingWorkspacePath: normalizedWorkspacePath,
          incomingDshWorkspaceId: normalizedWorkspaceId,
          mode: 'panel-beacon',
          deferPersist: deferNow || isRunningEphemeral,
          track: 'visible-main',
        }).catch(() => null);

        if (!isBindingContextValid() || (project?.key || '') !== initialProjectKey || (project?.hostKey || hostKeyFor()) !== initialHostKey) {
          return null;
        }

        let classification = selectRes?.classification;
        if (classification !== 'foreign-workspace' && classification !== 'same-workspace') {
          if (initialProjectKey) {
            if (normalizedWorkspacePath && path.isAbsolute(normalizedWorkspacePath)) {
              classification = matchesWorkspaceFolder(initialProjectKey, initialWorkspaceDir, normalizedWorkspacePath)
                ? 'same-workspace'
                : 'foreign-workspace';
            } else if (normalizedWorkspaceId && path.isAbsolute(normalizedWorkspaceId)) {
              classification = matchesWorkspaceFolder(initialProjectKey, initialWorkspaceDir, normalizedWorkspaceId)
                ? 'same-workspace'
                : 'foreign-workspace';
            } else if (knownForeignSessions.has(normalizedSessionId)) {
              classification = 'foreign-workspace';
            } else {
              classification = 'same-workspace';
            }
          } else {
            classification = 'same-workspace';
          }
        }

        const entry = panels.get(panelId);
        if (entry && (generation === undefined || entry.generation === generation)) {
          entry.workspaceId = normalizedWorkspaceId;
          entry.sessionId = normalizedSessionId;
        }

        if (classification === 'foreign-workspace') {
          knownForeignSessions.add(normalizedSessionId);
          const changed = browsingForeignSessionId !== normalizedSessionId;
          browsingForeignSessionId = normalizedSessionId;
          if (changed) {
            emitForeignChange();
            notifyListeners();
          }
          return {
            workspaceId: normalizedWorkspaceId,
            sessionId: normalizedSessionId,
            selected: false,
            browsingForeign: true,
          };
        }

        knownForeignSessions.delete(normalizedSessionId);

        if (ephemeralTaskSessions.has(normalizedSessionId) && runningEphemeralSessions.size > 0) {
          ephemeralSessionMeta.set(normalizedSessionId, {
            workspaceId: normalizedWorkspaceId,
            workspacePath: normalizedWorkspacePath,
          });
          const hadForeign = Boolean(browsingForeignSessionId);
          browsingForeignSessionId = '';
          if (hadForeign) {
            emitForeignChange();
            notifyListeners();
          }
          return {
            workspaceId: normalizedWorkspaceId,
            sessionId: normalizedSessionId,
            selected: false,
            ephemeralTask: true,
          };
        }

        if (deferNow || selectRes?.deferred === true || isTurnOrArchLockActive()) {
          if (selectedSessionId && normalizedSessionId === selectedSessionId) {
            const hadForeign = Boolean(browsingForeignSessionId);
            browsingForeignSessionId = '';
            if (hadForeign) {
              emitForeignChange();
              notifyListeners();
            }
            return { workspaceId: normalizedWorkspaceId, sessionId: normalizedSessionId, selected: true };
          }
          const hadForeign = Boolean(browsingForeignSessionId);
          browsingForeignSessionId = '';
          const prevPendingSid = pendingSameWorkspaceSession?.sessionId || '';
          pendingSameWorkspaceSession = {
            sessionId: normalizedSessionId,
            workspaceId: normalizedWorkspaceId,
            workspacePath: normalizedWorkspacePath,
            projectKey: initialProjectKey,
            hostKey: initialHostKey,
          };
          if (hadForeign) emitForeignChange();
          if (!isTurnOrArchLockActive()) {
            schedulePendingCommit();
          }
          if (hadForeign || prevPendingSid !== normalizedSessionId) {
            notifyListeners();
          }
          return {
            workspaceId: normalizedWorkspaceId,
            sessionId: normalizedSessionId,
            selected: false,
            deferred: true,
          };
        }

        const hadPending = Boolean(pendingSameWorkspaceSession);
        pendingSameWorkspaceSession = null;
        const hadForeign = Boolean(browsingForeignSessionId);
        browsingForeignSessionId = '';
        await authorizeVisibleMain(normalizedSessionId);
        if (!isBindingContextValid() || (project?.key || '') !== initialProjectKey || (project?.hostKey || hostKeyFor()) !== initialHostKey) {
          return null;
        }
        const effectiveWsId = normalizedWorkspaceId || normalizedWorkspacePath || initialWorkspaceDir;
        const effectiveFolder = normalizedWorkspacePath || initialWorkspaceDir;
        let bindingMutated = false;
        const existingBinding = bindings.find(b => b.sessionId === normalizedSessionId);
        if (existingBinding) {
          if (effectiveWsId && existingBinding.workspaceId !== effectiveWsId) {
            existingBinding.workspaceId = effectiveWsId;
            bindingMutated = true;
          }
          if (normalizedWorkspaceId && !path.isAbsolute(normalizedWorkspaceId) && existingBinding.dshWorkspaceId !== normalizedWorkspaceId) {
            existingBinding.dshWorkspaceId = normalizedWorkspaceId;
            bindingMutated = true;
          }
          if (!existingBinding.workspaceFolder && effectiveFolder) {
            existingBinding.workspaceFolder = effectiveFolder;
            bindingMutated = true;
          }
          if (!existingBinding.workspaceFolderKey && initialProjectKey) {
            existingBinding.workspaceFolderKey = initialProjectKey;
            bindingMutated = true;
          }
        } else {
          bindings.push({
            sessionId: normalizedSessionId,
            workspaceId: effectiveWsId,
            ...(normalizedWorkspaceId && !path.isAbsolute(normalizedWorkspaceId) ? { dshWorkspaceId: normalizedWorkspaceId } : {}),
            workspaceFolder: effectiveFolder,
            workspaceFolderKey: initialProjectKey,
            hostKey: initialHostKey,
            title: normalizedSessionId,
          });
          bindingMutated = true;
        }
        const prevSelected = selectedSessionId;
        selectedSessionId = normalizedSessionId;
        ephemeralTaskSessions.delete(normalizedSessionId);
        runningEphemeralSessions.delete(normalizedSessionId);
        ephemeralSessionMeta.delete(normalizedSessionId);
        if (hadForeign) emitForeignChange();
        if (hadForeign || hadPending || bindingMutated || prevSelected !== selectedSessionId) {
          notifyListeners();
        }
        return { workspaceId: normalizedWorkspaceId, sessionId: normalizedSessionId, selected: true };
      }

      // External DSH runtime mode: explicit user-confirmed binding.
      await daemonRpc('dsh.selectSession', {
        workspaceFolderKey: initialProjectKey || normalizeFolderKey(normalizedWorkspacePath || normalizedWorkspaceId),
        sessionId: normalizedSessionId,
        workspaceFolder: initialWorkspaceDir || normalizedWorkspacePath || normalizedWorkspaceId,
        workspaceFolderPath: initialWorkspaceDir || normalizedWorkspacePath || normalizedWorkspaceId,
        track: 'visible-main',
      }).catch(() => {});
      if (!isBindingContextValid() || (project?.key || '') !== initialProjectKey || (project?.hostKey || hostKeyFor()) !== initialHostKey) {
        return null;
      }
      await authorizeVisibleMain(normalizedSessionId);
      if (!isBindingContextValid() || (project?.key || '') !== initialProjectKey || (project?.hostKey || hostKeyFor()) !== initialHostKey) {
        return null;
      }
      const entry = panels.get(panelId);
      if (entry && (generation === undefined || entry.generation === generation)) {
        entry.workspaceId = normalizedWorkspaceId;
        entry.sessionId = normalizedSessionId;
      }
      const hadForeign = Boolean(browsingForeignSessionId);
      browsingForeignSessionId = '';
      let extMutated = false;
      const existingExt = bindings.find(b => b.sessionId === normalizedSessionId);
      if (existingExt) {
        if (normalizedWorkspaceId && existingExt.workspaceId !== normalizedWorkspaceId) {
          existingExt.workspaceId = normalizedWorkspaceId;
          extMutated = true;
        }
        if (normalizedWorkspaceId && !path.isAbsolute(normalizedWorkspaceId)) {
          existingExt.dshWorkspaceId = normalizedWorkspaceId;
        }
      } else {
        bindings.push({
          sessionId: normalizedSessionId,
          workspaceId: normalizedWorkspaceId,
          ...(normalizedWorkspaceId && !path.isAbsolute(normalizedWorkspaceId) ? { dshWorkspaceId: normalizedWorkspaceId } : {}),
          workspaceFolder: normalizedWorkspacePath || initialWorkspaceDir,
          workspaceFolderKey: initialProjectKey,
          hostKey: initialHostKey,
        });
        extMutated = true;
      }
      const prevExtSelected = selectedSessionId;
      selectedSessionId = normalizedSessionId;
      ephemeralTaskSessions.delete(normalizedSessionId);
      runningEphemeralSessions.delete(normalizedSessionId);
      ephemeralSessionMeta.delete(normalizedSessionId);
      if (hadForeign) emitForeignChange();
      if (hadForeign || extMutated || prevExtSelected !== selectedSessionId) {
        notifyListeners();
      }
      return { workspaceId: normalizedWorkspaceId, sessionId: normalizedSessionId, selected: true };
    },
    visibleSessions() {
      const out = [];
      for (const entry of panels.values()) {
        if (entry.visible !== false && entry.sessionId) {
          out.push({ sessionId: entry.sessionId, workspaceId: entry.workspaceId });
        }
      }
      return out;
    },
    subscribe(fn) {
      listeners.add(fn);
      return { dispose: () => listeners.delete(fn) };
    },
  };
}

module.exports = {
  createSessionTrackCoordinator,
  normalizeFolderKey,
  formatFriendlyDshError,
  isVisibleMainBusyError,
  folderKeyOfItem,
};
