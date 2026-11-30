import fs from 'node:fs';
import path from 'node:path';

const MAX_PARENT_SESSION_HOPS = 16;

function resolveExistingRealpathNative(absPath) {
  try {
    return fs.realpathSync.native(absPath);
  } catch (_) {
    // Walk up to the deepest existing ancestor so symlinks/junctions still
    // canonicalize identically even when a child subdirectory does not exist yet.
    const tailSegments = [];
    let cur = absPath;
    for (let i = 0; i < 64; i += 1) {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      tailSegments.push(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = fs.realpathSync.native(cur);
        tailSegments.reverse();
        return path.join(realAncestor, ...tailSegments);
      } catch (_2) {}
    }
    return absPath;
  }
}

export function canonicalRealpathKey(inputPath) {
  if (typeof inputPath !== 'string') return '';
  const trimmed = inputPath.trim();
  if (!trimmed) return '';
  const abs = path.resolve(trimmed);
  let resolved = resolveExistingRealpathNative(abs).replace(/\\/g, '/');
  if (resolved.length > 1 && !/^[a-zA-Z]:\/$/.test(resolved)) {
    resolved = resolved.replace(/\/+$/, '');
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function resolveDshHome() {
  const raw = process.env.AIRTL_DSH_HOME || process.env.DSH_HOME || '';
  return raw.trim() ? path.resolve(raw.trim()) : '';
}

export function resolveEmbeddedDshRoot(dshHome = resolveDshHome()) {
  const explicitRoot = process.env.AIRTL_EMBEDDED_DSH_ROOT || '';
  if (explicitRoot.trim()) return path.resolve(explicitRoot.trim());
  if (!dshHome) return '';

  // Walk ancestors looking for canonical `embedded-dsh` directory name.
  let cur = dshHome;
  for (let i = 0; i < 8; i += 1) {
    if (path.basename(cur).toLowerCase() === 'embedded-dsh') {
      return cur;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }

  // Resident layout: <embeddedDshRoot>/host/home
  const oneUp = path.dirname(dshHome);
  const twoUp = path.dirname(oneUp);
  if (
    path.basename(dshHome).toLowerCase() === 'home' &&
    path.basename(oneUp).toLowerCase() === 'host' &&
    twoUp &&
    twoUp !== oneUp
  ) {
    return twoUp;
  }
  if (twoUp && twoUp !== oneUp) {
    try {
      if (
        fs.existsSync(path.join(twoUp, 'daemons')) ||
        fs.existsSync(path.join(twoUp, 'registry')) ||
        fs.existsSync(path.join(twoUp, 'host'))
      ) {
        return twoUp;
      }
    } catch (_) {}
  }
  return oneUp;
}

function lookupSessionById(sessionId, agent, rootCtx) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const ctxCandidates = [rootCtx, agent?.ctx?.root, agent?.ctx].filter(Boolean);
  for (const c of ctxCandidates) {
    try {
      const sessionsSvc = c.get?.('sessions');
      if (typeof sessionsSvc?.get === 'function') {
        const found = sessionsSvc.get(sessionId);
        if (found) return found;
      }
      if (sessionsSvc?.byId && typeof sessionsSvc.byId === 'object' && sessionsSvc.byId[sessionId]) {
        return sessionsSvc.byId[sessionId];
      }
    } catch (_) {}
    try {
      const agentsSvc = c.get?.('agents');
      if (typeof agentsSvc?.get === 'function') {
        const foundAgent = agentsSvc.get(sessionId);
        if (foundAgent?.session) return foundAgent.session;
      }
      if (typeof agentsSvc?.list === 'function') {
        const list = agentsSvc.list();
        if (Array.isArray(list)) {
          const hit = list.find(a => a && (a.id === sessionId || a.session?.id === sessionId));
          if (hit?.session) return hit.session;
        }
      }
    } catch (_) {}
  }
  return null;
}

// Strictly reads immutable `agent.session?.header?.cwd` and walks `header.parentSession`
// (bounded <= 16, cycle-safe) when `origin === 'subagent'` (or parentSession is set).
// NEVER reads non-existent `agent.cwd` and NEVER routes by mutable `workingDirectory.get()`.
export function resolveAgentSessionLineage(agent, rootCtx = null) {
  const sessionId = typeof agent?.id === 'string' ? agent.id : '';
  const initialSession = agent?.session;
  if (!initialSession || typeof initialSession !== 'object') {
    return {
      sessionId,
      rootSessionId: sessionId,
      origin: '',
      cwd: '',
      cwdRealpathKey: '',
    };
  }

  const origin = typeof initialSession.header?.origin === 'string' ? initialSession.header.origin : '';
  const visitedObjects = new Set();
  const visitedIds = new Set();

  let cur = initialSession;
  let rootSessionId = (typeof cur.id === 'string' && cur.id) || sessionId;
  let effectiveCwd = typeof cur.header?.cwd === 'string' ? cur.header.cwd.trim() : '';

  for (let hop = 0; hop <= MAX_PARENT_SESSION_HOPS && cur && typeof cur === 'object'; hop += 1) {
    if (visitedObjects.has(cur)) break;
    visitedObjects.add(cur);

    const curId = typeof cur.id === 'string' && cur.id
      ? cur.id
      : (typeof cur.header?.id === 'string' ? cur.header.id : '');
    if (curId) {
      if (visitedIds.has(curId)) break;
      visitedIds.add(curId);
      rootSessionId = curId;
    }

    const headerCwd = typeof cur.header?.cwd === 'string' ? cur.header.cwd.trim() : '';
    if (headerCwd) {
      effectiveCwd = headerCwd;
    }

    if (hop === MAX_PARENT_SESSION_HOPS) break;

    const rawParent = cur.header?.parentSession ?? cur.parentSession ?? cur.header?.parentSessionId ?? null;
    if (!rawParent) break;

    if (typeof rawParent === 'object') {
      cur = rawParent;
      continue;
    }
    if (typeof rawParent === 'string' && rawParent.trim()) {
      const parentId = rawParent.trim();
      if (visitedIds.has(parentId)) break;
      const resolvedParent = lookupSessionById(parentId, agent, rootCtx);
      if (!resolvedParent) {
        rootSessionId = parentId;
        break;
      }
      cur = resolvedParent;
      continue;
    }
    break;
  }

  return {
    sessionId,
    rootSessionId: rootSessionId || sessionId,
    origin,
    cwd: effectiveCwd,
    cwdRealpathKey: effectiveCwd ? canonicalRealpathKey(effectiveCwd) : '',
  };
}

export function matchWorkspacePrefix(workspaceKey, targetCwdKey) {
  if (!workspaceKey || !targetCwdKey) return { matched: false, exact: false, prefixLen: 0 };
  if (workspaceKey === targetCwdKey) {
    return { matched: true, exact: true, prefixLen: workspaceKey.length };
  }
  const prefix = workspaceKey.endsWith('/') ? workspaceKey : `${workspaceKey}/`;
  if (targetCwdKey.startsWith(prefix)) {
    return { matched: true, exact: false, prefixLen: workspaceKey.length };
  }
  return { matched: false, exact: false, prefixLen: 0 };
}

function isPidAliveSync(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return true;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function createDaemonDiscovery({
  endpointBasename = 'live-daemon-endpoint.json',
  healthTtlMs = 1500,
  deadHealthTtlMs = 400,
  healthTimeoutMs = 4000,
} = {}) {
  const fileJsonCache = new Map();
  let bindingsCache = { filePath: '', mtimeMs: -1, size: -1, keys: [] };
  const healthCache = new Map();

  function parseCachedEndpointFile(filePath, isExplicitOverride = false) {
    if (!filePath) return null;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return null;
      const cached = fileJsonCache.get(filePath);
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        cached.isExplicitOverride === isExplicitOverride
      ) {
        return cached.value;
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (
        typeof parsed?.mcpBaseUrl !== 'string' ||
        !parsed.mcpBaseUrl ||
        typeof parsed?.bearerToken !== 'string' ||
        !parsed.bearerToken
      ) {
        fileJsonCache.delete(filePath);
        return null;
      }
      const rawWsKey = typeof parsed.workspaceRealpathKey === 'string' && parsed.workspaceRealpathKey.trim()
        ? parsed.workspaceRealpathKey.trim()
        : '';
      const wsFolder = typeof parsed.workspaceFolder === 'string' && parsed.workspaceFolder.trim()
        ? parsed.workspaceFolder.trim()
        : '';
      const workspaceRealpathKey = rawWsKey
        ? (process.platform === 'win32' ? rawWsKey.replace(/\\/g, '/').toLowerCase() : rawWsKey.replace(/\\/g, '/'))
        : (wsFolder ? canonicalRealpathKey(wsFolder) : '');

      const value = {
        ...parsed,
        workspaceRealpathKey,
        mtimeMs: stat.mtimeMs,
        updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : stat.mtimeMs,
        endpointFile: filePath,
        isExplicitOverride,
      };
      fileJsonCache.set(filePath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        isExplicitOverride,
        value,
      });
      return value;
    } catch (_) {
      fileJsonCache.delete(filePath);
      return null;
    }
  }

  function readRegisteredWorkspaceKeys(embeddedRoot) {
    if (!embeddedRoot) return [];
    const bindingsFile = path.join(embeddedRoot, 'registry', 'workspace-dsh-bindings.json');
    try {
      const stat = fs.statSync(bindingsFile);
      if (!stat.isFile()) return [];
      if (
        bindingsCache.filePath === bindingsFile &&
        bindingsCache.mtimeMs === stat.mtimeMs &&
        bindingsCache.size === stat.size
      ) {
        return bindingsCache.keys;
      }
      const parsed = JSON.parse(fs.readFileSync(bindingsFile, 'utf8'));
      const list = Array.isArray(parsed?.bindings)
        ? parsed.bindings
        : (parsed?.workspaces && typeof parsed.workspaces === 'object' && !Array.isArray(parsed.workspaces)
            ? Object.values(parsed.workspaces)
            : (Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed) ? parsed : [])));
      const keys = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const k = typeof item.workspaceRealpathKey === 'string' && item.workspaceRealpathKey.trim()
          ? (process.platform === 'win32'
              ? item.workspaceRealpathKey.trim().replace(/\\/g, '/').toLowerCase()
              : item.workspaceRealpathKey.trim().replace(/\\/g, '/'))
          : (typeof item.workspaceFolder === 'string' && item.workspaceFolder.trim()
              ? canonicalRealpathKey(item.workspaceFolder)
              : '');
        if (k) keys.push(k);
      }
      bindingsCache = { filePath: bindingsFile, mtimeMs: stat.mtimeMs, size: stat.size, keys };
      return keys;
    } catch (_) {
      return [];
    }
  }

  function scanAllDaemonEndpoints() {
    if (process.env.AIRTL_LIVE_ENDPOINT_FILE) {
      const explicitFile = path.resolve(process.env.AIRTL_LIVE_ENDPOINT_FILE);
      const single = parseCachedEndpointFile(explicitFile, true);
      return { explicit: true, embeddedRoot: resolveEmbeddedDshRoot(), dshHome: resolveDshHome(), endpoints: single ? [single] : [] };
    }

    const dshHome = resolveDshHome();
    const embeddedRoot = resolveEmbeddedDshRoot(dshHome);
    const seenFiles = new Set();
    const endpoints = [];

    if (embeddedRoot) {
      const daemonsDir = path.join(embeddedRoot, 'daemons');
      try {
        const entries = fs.readdirSync(daemonsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const leaseFile = path.join(daemonsDir, entry.name, endpointBasename);
          seenFiles.add(leaseFile);
          const ep = parseCachedEndpointFile(leaseFile, false);
          if (ep) endpoints.push(ep);
        }
      } catch (_) {}
    }

    if (dshHome) {
      const legacyFile = path.join(dshHome, 'airtl', endpointBasename);
      if (!seenFiles.has(legacyFile)) {
        seenFiles.add(legacyFile);
        const legacyEp = parseCachedEndpointFile(legacyFile, false);
        if (legacyEp) endpoints.push(legacyEp);
      }
    }

    for (const cachedKey of [...fileJsonCache.keys()]) {
      if (!seenFiles.has(cachedKey)) fileJsonCache.delete(cachedKey);
    }

    return { explicit: false, embeddedRoot, dshHome, endpoints };
  }

  function rankCandidatesForAgent(agent = null, rootCtx = null) {
    const lineage = resolveAgentSessionLineage(agent, rootCtx);
    const { explicit, embeddedRoot, dshHome, endpoints } = scanAllDaemonEndpoints();
    if (explicit) {
      return { lineage, candidates: endpoints };
    }
    if (endpoints.length === 0) {
      return { lineage, candidates: [] };
    }

    if (lineage.cwdRealpathKey) {
      const registeredKeys = readRegisteredWorkspaceKeys(embeddedRoot);
      const scored = [];
      for (const ep of endpoints) {
        const epKey = ep.workspaceRealpathKey || '';
        if (!epKey) continue;
        const m = matchWorkspacePrefix(epKey, lineage.cwdRealpathKey);
        if (!m.matched) continue;
        if (!m.exact && registeredKeys.length > 0) {
          // Do not match an outer workspace if cwd actually sits inside a deeper registered workspace.
          const crossedNestedWorkspace = registeredKeys.some(otherKey =>
            otherKey.length > epKey.length &&
            matchWorkspacePrefix(epKey, otherKey).matched &&
            matchWorkspacePrefix(otherKey, lineage.cwdRealpathKey).matched
          );
          if (crossedNestedWorkspace) continue;
        }
        scored.push({ ep, exact: m.exact, prefixLen: m.prefixLen });
      }
      scored.sort((a, b) => {
        if (a.exact !== b.exact) return a.exact ? -1 : 1;
        if (a.prefixLen !== b.prefixLen) return b.prefixLen - a.prefixLen;
        const ua = Number(a.ep.updatedAt) || 0;
        const ub = Number(b.ep.updatedAt) || 0;
        if (ua !== ub) return ub - ua;
        return (Number(b.ep.mtimeMs) || 0) - (Number(a.ep.mtimeMs) || 0);
      });
      return { lineage, candidates: scored.map(s => s.ep) };
    }

    // No session cwd (e.g. plugin boot native-addon lookup or synthetic test agent without session).
    const sortedByNewest = [...endpoints].sort((a, b) => {
      const ua = Number(a.updatedAt) || 0;
      const ub = Number(b.updatedAt) || 0;
      if (ua !== ub) return ub - ua;
      return (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0);
    });

    if (dshHome) {
      const legacyFile = path.join(dshHome, 'airtl', endpointBasename);
      const legacyHit = sortedByNewest.find(e => e.endpointFile === legacyFile);
      if (legacyHit) return { lineage, candidates: [legacyHit] };
    }
    if (!agent) {
      return { lineage, candidates: sortedByNewest };
    }
    if (!agent.session && sortedByNewest.length === 1) {
      return { lineage, candidates: sortedByNewest };
    }
    return { lineage, candidates: [] };
  }

  function healthKeyOf(ep) {
    return `${ep.mcpBaseUrl}|${ep.daemonPid || 0}|${ep.startTicks || 0}`;
  }

  async function probeDaemonHealth(ep, { fetchImpl = globalThis.fetch, force = false } = {}) {
    if (!ep || typeof ep.mcpBaseUrl !== 'string' || !ep.mcpBaseUrl) return false;
    if (ep.isExplicitOverride) return true;
    if (ep.endpointFile) {
      try {
        if (!fs.existsSync(ep.endpointFile)) {
          healthCache.delete(healthKeyOf(ep));
          return false;
        }
      } catch (_) {
        return false;
      }
    }
    if (ep.daemonPid && !isPidAliveSync(ep.daemonPid)) {
      healthCache.set(healthKeyOf(ep), {
        ok: false,
        checkedAt: Date.now(),
        mtimeMs: ep.mtimeMs,
        updatedAt: ep.updatedAt,
      });
      return false;
    }
    if (typeof fetchImpl !== 'function') return true;

    const key = healthKeyOf(ep);
    const now = Date.now();
    const cached = healthCache.get(key);
    if (!force && cached) {
      const ttl = cached.ok ? healthTtlMs : deadHealthTtlMs;
      const unchanged = cached.mtimeMs === ep.mtimeMs && cached.updatedAt === ep.updatedAt;
      if (unchanged && now - cached.checkedAt < ttl) {
        return cached.ok;
      }
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => {
          try { controller.abort(); } catch (_) {}
        }, healthTimeoutMs)
      : null;
    timer?.unref?.();
    try {
      const res = await fetchImpl(`${ep.mcpBaseUrl.replace(/\/$/, '')}/healthz`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res?.ok) {
        healthCache.set(key, { ok: false, checkedAt: Date.now(), mtimeMs: ep.mtimeMs, updatedAt: ep.updatedAt });
        return false;
      }
      let body = null;
      try { body = await res.json(); } catch (_) {}
      const pidMatches = !ep.daemonPid || !body?.daemonPid || Number(body.daemonPid) === Number(ep.daemonPid);
      const ticksMatches = !ep.startTicks || !body?.startTicks || String(body.startTicks) === String(ep.startTicks);
      const healthy = Boolean(body?.ok !== false && pidMatches && ticksMatches);
      healthCache.set(key, { ok: healthy, checkedAt: Date.now(), mtimeMs: ep.mtimeMs, updatedAt: ep.updatedAt });
      return healthy;
    } catch (_) {
      healthCache.set(key, { ok: false, checkedAt: Date.now(), mtimeMs: ep.mtimeMs, updatedAt: ep.updatedAt });
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function resolveHealthyEndpointForAgent(agent, { rootCtx = null, fetchImpl = globalThis.fetch, forceProbe = false } = {}) {
    const { lineage, candidates } = rankCandidatesForAgent(agent, rootCtx);
    for (const candidate of candidates) {
      const ok = await probeDaemonHealth(candidate, { fetchImpl, force: forceProbe });
      if (ok) return { ep: candidate, lineage };
    }
    return { ep: null, lineage };
  }

  function readLiveDaemonEndpoint(agent = null, rootCtx = null) {
    const { candidates } = rankCandidatesForAgent(agent, rootCtx);
    for (const candidate of candidates) {
      if (candidate.isExplicitOverride || !candidate.daemonPid || isPidAliveSync(candidate.daemonPid)) {
        return candidate;
      }
    }
    return null;
  }

  function isEndpointProcessAlive(ep) {
    if (!ep || typeof ep.mcpBaseUrl !== 'string' || !ep.mcpBaseUrl) return false;
    if (ep.isExplicitOverride) return true;
    if (ep.endpointFile) {
      try {
        if (!fs.existsSync(ep.endpointFile)) return false;
      } catch (_) {
        return false;
      }
    }
    if (ep.daemonPid && !isPidAliveSync(ep.daemonPid)) return false;
    return true;
  }

  return {
    healthTimeoutMs,
    healthKeyOf,
    isEndpointProcessAlive,
    readLiveDaemonEndpoint,
    resolveHealthyEndpointForAgent,
    probeDaemonHealth,
    rankCandidatesForAgent,
    scanAllDaemonEndpoints,
  };
}
