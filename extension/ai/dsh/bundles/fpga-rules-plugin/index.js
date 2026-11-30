import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const pluginDir = path.dirname(fileURLToPath(import.meta.url));
const name = 'airtl-fpga-design-rules';
const inject = ['systemPrompt'];
const MAX_USER_RULE_FILES = 16;
const MAX_USER_RULE_TOTAL_BYTES = 64 * 1024;
const USER_RULES_HEADING = '## User Custom FPGA / RTL Rules';
const REPO_RULES_HEADING = '## Repository FPGA / RTL Rules';
const MAX_PARENT_SESSION_HOPS = 16;

const _textFileCache = new Map();
const _jsonEndpointCache = new Map();
const _rulesDirCache = new Map();
const _healthCache = new Map();
let _bindingsCache = { filePath: '', mtimeMs: -1, size: -1, keys: [] };

const ENDPOINT_BASENAME = 'live-daemon-endpoint.json';
const HEALTH_TTL_MS = 1500;
const DEAD_HEALTH_TTL_MS = 400;
const HEALTH_TIMEOUT_MS = 800;

function resolveDshHome() {
  const raw = process.env.AIRTL_DSH_HOME || process.env.DSH_HOME || '';
  return raw.trim() ? path.resolve(raw.trim()) : '';
}

function resolveEmbeddedDshRoot(dshHome = resolveDshHome()) {
  const explicitRoot = process.env.AIRTL_EMBEDDED_DSH_ROOT || '';
  if (explicitRoot.trim()) return path.resolve(explicitRoot.trim());
  if (!dshHome) return '';
  let cur = dshHome;
  for (let i = 0; i < 8; i += 1) {
    if (path.basename(cur).toLowerCase() === 'embedded-dsh') return cur;
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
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

function canonicalRealpathKey(inputPath) {
  if (typeof inputPath !== 'string') return '';
  const trimmed = inputPath.trim();
  if (!trimmed) return '';
  const abs = path.resolve(trimmed);
  let resolved = abs;
  try {
    resolved = fs.realpathSync.native(abs);
  } catch (_) {
    const tail = [];
    let cur = abs;
    for (let i = 0; i < 64; i += 1) {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      tail.push(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync.native(cur);
        tail.reverse();
        resolved = path.join(realParent, ...tail);
        break;
      } catch (_2) {}
    }
  }
  let norm = resolved.replace(/\\/g, '/');
  if (norm.length > 1 && !/^[a-zA-Z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, '');
  }
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function readCachedText(file, fallback = '') {
  if (!file) return fallback;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return fallback;
    const cached = _textFileCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.content;
    }
    const content = fs.readFileSync(file, 'utf8');
    _textFileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, content });
    return content;
  } catch (_) {
    _textFileCache.delete(file);
    return fallback;
  }
}

function isPathInsideDir(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return Boolean(
    rel &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith('../') &&
    !path.isAbsolute(rel)
  );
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

function parseCachedEndpointFile(filePath, isExplicitOverride = false) {
  if (!filePath) return null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const cached = _jsonEndpointCache.get(filePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.isExplicitOverride === isExplicitOverride
    ) {
      return cached.value;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      _jsonEndpointCache.delete(filePath);
      return null;
    }
    const rawKey = typeof parsed.workspaceRealpathKey === 'string' && parsed.workspaceRealpathKey.trim()
      ? parsed.workspaceRealpathKey.trim()
      : '';
    const wsFolder = typeof parsed.workspaceFolder === 'string' && parsed.workspaceFolder.trim()
      ? parsed.workspaceFolder.trim()
      : '';
    const workspaceRealpathKey = rawKey
      ? (process.platform === 'win32' ? rawKey.replace(/\\/g, '/').toLowerCase() : rawKey.replace(/\\/g, '/'))
      : (wsFolder ? canonicalRealpathKey(wsFolder) : '');
    const value = {
      ...parsed,
      workspaceRealpathKey,
      mtimeMs: stat.mtimeMs,
      updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : stat.mtimeMs,
      endpointFile: filePath,
      isExplicitOverride,
    };
    _jsonEndpointCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, isExplicitOverride, value });
    return value;
  } catch (_) {
    _jsonEndpointCache.delete(filePath);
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
      _bindingsCache.filePath === bindingsFile &&
      _bindingsCache.mtimeMs === stat.mtimeMs &&
      _bindingsCache.size === stat.size
    ) {
      return _bindingsCache.keys;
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
    _bindingsCache = { filePath: bindingsFile, mtimeMs: stat.mtimeMs, size: stat.size, keys };
    return keys;
  } catch (_) {
    return [];
  }
}

function lookupSessionById(sessionId, agent, rootCtx) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  for (const c of [rootCtx, agent?.ctx?.root, agent?.ctx].filter(Boolean)) {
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

function resolveAgentCwdKey(agent, rootCtx) {
  const initialSession = agent?.session;
  if (!initialSession || typeof initialSession !== 'object') return '';
  const visitedObj = new Set();
  const visitedIds = new Set();
  let cur = initialSession;
  let effectiveCwd = typeof cur.header?.cwd === 'string' ? cur.header.cwd.trim() : '';

  for (let hop = 0; hop <= MAX_PARENT_SESSION_HOPS && cur && typeof cur === 'object'; hop += 1) {
    if (visitedObj.has(cur)) break;
    visitedObj.add(cur);
    const cid = typeof cur.id === 'string' && cur.id
      ? cur.id
      : (typeof cur.header?.id === 'string' ? cur.header.id : '');
    if (cid) {
      if (visitedIds.has(cid)) break;
      visitedIds.add(cid);
    }
    const hCwd = typeof cur.header?.cwd === 'string' ? cur.header.cwd.trim() : '';
    if (hCwd) effectiveCwd = hCwd;
    if (hop === MAX_PARENT_SESSION_HOPS) break;

    const rawParent = cur.header?.parentSession ?? cur.parentSession ?? cur.header?.parentSessionId ?? null;
    if (!rawParent) break;
    if (typeof rawParent === 'object') {
      cur = rawParent;
      continue;
    }
    if (typeof rawParent === 'string' && rawParent.trim()) {
      const pid = rawParent.trim();
      if (visitedIds.has(pid)) break;
      const resolvedParent = lookupSessionById(pid, agent, rootCtx);
      if (!resolvedParent) break;
      cur = resolvedParent;
      continue;
    }
    break;
  }
  return effectiveCwd ? canonicalRealpathKey(effectiveCwd) : '';
}

function matchWorkspacePrefix(wsKey, cwdKey) {
  if (!wsKey || !cwdKey) return { matched: false, exact: false, prefixLen: 0 };
  if (wsKey === cwdKey) return { matched: true, exact: true, prefixLen: wsKey.length };
  const prefix = wsKey.endsWith('/') ? wsKey : `${wsKey}/`;
  if (cwdKey.startsWith(prefix)) return { matched: true, exact: false, prefixLen: wsKey.length };
  return { matched: false, exact: false, prefixLen: 0 };
}

function healthKeyOf(ep) {
  return `${ep.mcpBaseUrl || ep.endpointFile || ''}|${ep.daemonPid || 0}|${ep.startTicks || 0}`;
}

function isHealthMarkedDead(ep) {
  const cached = _healthCache.get(healthKeyOf(ep));
  if (!cached || cached.ok) return false;
  if (cached.mtimeMs !== ep.mtimeMs || cached.updatedAt !== ep.updatedAt) return false;
  return Date.now() - cached.checkedAt < DEAD_HEALTH_TTL_MS;
}

async function probeDaemonHealth(ep, { fetchImpl = globalThis.fetch, force = false } = {}) {
  if (!ep) return false;
  if (ep.isExplicitOverride) return true;
  if (ep.endpointFile) {
    try {
      if (!fs.existsSync(ep.endpointFile)) {
        _healthCache.delete(healthKeyOf(ep));
        return false;
      }
    } catch (_) {
      return false;
    }
  }
  if (ep.daemonPid && !isPidAliveSync(ep.daemonPid)) {
    _healthCache.set(healthKeyOf(ep), {
      ok: false,
      checkedAt: Date.now(),
      mtimeMs: ep.mtimeMs,
      updatedAt: ep.updatedAt,
    });
    return false;
  }
  if (typeof ep.mcpBaseUrl !== 'string' || !ep.mcpBaseUrl || typeof fetchImpl !== 'function') {
    return true;
  }

  const key = healthKeyOf(ep);
  const now = Date.now();
  const cached = _healthCache.get(key);
  if (!force && cached) {
    const ttl = cached.ok ? HEALTH_TTL_MS : DEAD_HEALTH_TTL_MS;
    const unchanged = cached.mtimeMs === ep.mtimeMs && cached.updatedAt === ep.updatedAt;
    if (unchanged && now - cached.checkedAt < ttl) {
      return cached.ok;
    }
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => {
        try { controller.abort(); } catch (_) {}
      }, HEALTH_TIMEOUT_MS)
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
      _healthCache.set(key, { ok: false, checkedAt: Date.now(), mtimeMs: ep.mtimeMs, updatedAt: ep.updatedAt });
      return false;
    }
    let body = null;
    try { body = await res.json(); } catch (_) {}
    const pidMatches = !ep.daemonPid || !body?.daemonPid || Number(body.daemonPid) === Number(ep.daemonPid);
    const ticksMatches = !ep.startTicks || !body?.startTicks || String(body.startTicks) === String(ep.startTicks);
    const healthy = Boolean(body?.ok !== false && pidMatches && ticksMatches);
    _healthCache.set(key, { ok: healthy, checkedAt: Date.now(), mtimeMs: ep.mtimeMs, updatedAt: ep.updatedAt });
    return healthy;
  } catch (_) {
    _healthCache.set(key, { ok: false, checkedAt: Date.now(), mtimeMs: ep.mtimeMs, updatedAt: ep.updatedAt });
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function scanAllDaemonEndpoints(fallbackDshHome = '') {
  if (process.env.AIRTL_LIVE_ENDPOINT_FILE) {
    const explicitFile = path.resolve(process.env.AIRTL_LIVE_ENDPOINT_FILE);
    const single = parseCachedEndpointFile(explicitFile, true);
    const dshHome = resolveDshHome() || fallbackDshHome;
    return {
      explicit: true,
      embeddedRoot: resolveEmbeddedDshRoot(dshHome),
      dshHome,
      endpoints: single ? [single] : [],
    };
  }

  const dshHome = resolveDshHome() || fallbackDshHome;
  const embeddedRoot = resolveEmbeddedDshRoot(dshHome);
  const seenFiles = new Set();
  const endpoints = [];

  if (embeddedRoot) {
    const daemonsDir = path.join(embeddedRoot, 'daemons');
    try {
      for (const entry of fs.readdirSync(daemonsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const leaseFile = path.join(daemonsDir, entry.name, ENDPOINT_BASENAME);
        seenFiles.add(leaseFile);
        const ep = parseCachedEndpointFile(leaseFile, false);
        if (ep) endpoints.push(ep);
      }
    } catch (_) {}
  }

  if (dshHome) {
    const legacyFile = path.join(dshHome, 'airtl', ENDPOINT_BASENAME);
    if (!seenFiles.has(legacyFile)) {
      seenFiles.add(legacyFile);
      const legacyEp = parseCachedEndpointFile(legacyFile, false);
      if (legacyEp) endpoints.push(legacyEp);
    }
  }

  for (const cachedKey of [..._jsonEndpointCache.keys()]) {
    if (!seenFiles.has(cachedKey)) _jsonEndpointCache.delete(cachedKey);
  }

  return { explicit: false, embeddedRoot, dshHome, endpoints };
}

function rankCandidatesForAgent(agent = null, rootCtx = null, fallbackDshHome = '') {
  const { explicit, embeddedRoot, dshHome, endpoints } = scanAllDaemonEndpoints(fallbackDshHome);
  if (explicit) return endpoints;
  if (endpoints.length === 0) return [];

  const cwdKey = agent ? resolveAgentCwdKey(agent, rootCtx) : '';
  if (cwdKey) {
    const registeredKeys = readRegisteredWorkspaceKeys(embeddedRoot);
    const scored = [];
    for (const ep of endpoints) {
      const epKey = ep.workspaceRealpathKey || '';
      if (!epKey) continue;
      const m = matchWorkspacePrefix(epKey, cwdKey);
      if (!m.matched) continue;
      if (!m.exact && registeredKeys.length > 0) {
        const crossedNestedWorkspace = registeredKeys.some(otherKey =>
          otherKey.length > epKey.length &&
          matchWorkspacePrefix(epKey, otherKey).matched &&
          matchWorkspacePrefix(otherKey, cwdKey).matched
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
    return scored.map(s => s.ep);
  }

  const sortedByNewest = [...endpoints].sort((a, b) => {
    const ua = Number(a.updatedAt) || 0;
    const ub = Number(b.updatedAt) || 0;
    if (ua !== ub) return ub - ua;
    return (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0);
  });

  if (dshHome) {
    const legacyFile = path.join(dshHome, 'airtl', ENDPOINT_BASENAME);
    const legacyHit = sortedByNewest.find(e => e.endpointFile === legacyFile);
    if (legacyHit) return [legacyHit];
  }
  if (!agent) return sortedByNewest;
  if (!agent.session && sortedByNewest.length === 1) return sortedByNewest;
  return [];
}

async function resolveHealthyEndpointForAgent(
  agent,
  { rootCtx = null, fallbackDshHome = '', fetchImpl = globalThis.fetch, forceProbe = false } = {},
) {
  const candidates = rankCandidatesForAgent(agent, rootCtx, fallbackDshHome);
  for (const candidate of candidates) {
    const ok = await probeDaemonHealth(candidate, { fetchImpl, force: forceProbe });
    if (ok) return candidate;
  }
  return null;
}

function resolveMatchingEndpoint(agent = null, rootCtx = null, fallbackDshHome = '') {
  const candidates = rankCandidatesForAgent(agent, rootCtx, fallbackDshHome);
  for (const candidate of candidates) {
    if (
      candidate.isExplicitOverride ||
      ((!candidate.daemonPid || isPidAliveSync(candidate.daemonPid)) && !isHealthMarkedDead(candidate))
    ) {
      return candidate;
    }
  }
  return null;
}

function resolveEndpointNativePath() {
  const ep = resolveMatchingEndpoint(null, null);
  return typeof ep?.nativeInprocPath === 'string' ? ep.nativeInprocPath : '';
}

function findHashedInprocCandidates(binDirs) {
  const hits = [];
  for (const dir of binDirs) {
    if (!dir) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^airtl-inproc(?:-[0-9a-f]+)?\.node$/i.test(entry.name)) continue;
        const full = path.join(dir, entry.name);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch (_) {}
        hits.push({ full, mtimeMs });
      }
    } catch (_) {}
  }
  hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hits.map(h => h.full);
}

let _inprocCore = null;
function loadInprocNative(endpoint = null) {
  if (_inprocCore) return _inprocCore;
  process.env.AIRTL_DSH_INPROC_ONLY = '1';
  const dshHome = resolveDshHome();
  const embeddedRoot = resolveEmbeddedDshRoot(dshHome);
  const binDirs = [
    embeddedRoot ? path.join(embeddedRoot, 'host', 'bin') : '',
    dshHome ? path.resolve(dshHome, '..', 'bin') : '',
  ].filter(Boolean);
  const directCandidates = [
    typeof endpoint?.nativeInprocPath === 'string' ? endpoint.nativeInprocPath : '',
    resolveEndpointNativePath(),
    process.env.AIRTL_INPROC_ADDON_PATH,
    dshHome ? path.resolve(dshHome, '..', 'bin', 'airtl-inproc.node') : '',
    embeddedRoot ? path.join(embeddedRoot, 'host', 'bin', 'airtl-inproc.node') : '',
    path.resolve(pluginDir, '..', '..', '..', '..', '..', 'build', 'Release', 'airtl-inproc.node'),
    path.resolve(pluginDir, '..', '..', '..', '..', 'core', 'native-bridge', 'build', 'Release', 'airtl-inproc.node'),
    path.resolve(pluginDir, '..', '..', '..', '..', '..', 'build', 'Debug', 'airtl-inproc.node'),
    path.resolve(pluginDir, '..', '..', '..', '..', 'build', 'Release', 'airtl-inproc.node'),
    path.resolve(pluginDir, '..', '..', '..', 'core', 'native-bridge', 'build', 'Release', 'airtl-inproc.node'),
  ].filter(Boolean);
  const candidates = [...directCandidates, ...findHashedInprocCandidates(binDirs)];
  const tried = new Set();
  for (const p of candidates) {
    if (!p || tried.has(p)) continue;
    tried.add(p);
    if (!fs.existsSync(p)) continue;
    try {
      const mod = require(p);
      if (mod && typeof mod.dshLoadUserFpgaRules === 'function') {
        _inprocCore = mod;
        return _inprocCore;
      }
    } catch (_) {}
  }
  // Never permanently negative-cache null: live-daemon-endpoint.json may be
  // written after early plugin import, so retry on subsequent calls.
  return null;
}

function computeRulesDirSignature(resolvedDir) {
  try {
    const dirStat = fs.statSync(resolvedDir);
    if (!dirStat.isDirectory()) return null;
    const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    const parts = [`d:${dirStat.mtimeMs}`];
    const mdNames = entries
      .filter(e => e.isFile() && !e.name.startsWith('.') && e.name.toLowerCase().endsWith('.md'))
      .map(e => e.name)
      .sort();
    for (let i = 0; i < mdNames.length && i < MAX_USER_RULE_FILES; i += 1) {
      try {
        const st = fs.statSync(path.join(resolvedDir, mdNames[i]));
        parts.push(`${mdNames[i]}:${st.mtimeMs}:${st.size}`);
      } catch (_) {}
    }
    return parts.join('|');
  } catch (_) {
    return null;
  }
}

function loadCachedExplicitRulesDir(explicitDir, endpoint = null) {
  if (typeof explicitDir !== 'string' || !explicitDir.trim()) return '';
  const resolvedDir = path.resolve(explicitDir.trim());
  const sig = computeRulesDirSignature(resolvedDir);
  if (!sig) {
    _rulesDirCache.delete(resolvedDir);
    return '';
  }
  const cached = _rulesDirCache.get(resolvedDir);
  if (cached && cached.sig === sig) {
    return cached.text;
  }
  const core = loadInprocNative(endpoint);
  if (!core || typeof core.dshLoadUserFpgaRules !== 'function') return '';
  // Always invoke 2-arg `core.dshLoadUserFpgaRules(dir, true)` for explicit rule dirs!
  const loaded = core.dshLoadUserFpgaRules(resolvedDir, true);
  _rulesDirCache.set(resolvedDir, { sig, text: loaded });
  return loaded;
}

function loadUserRules(explicitRulesDir = '', fallbackDshHome = '', endpoint = null) {
  const explicit = typeof explicitRulesDir === 'string' ? explicitRulesDir.trim() : '';
  if (explicit) {
    return loadCachedExplicitRulesDir(explicit, endpoint);
  }
  const dshHome = resolveDshHome() || fallbackDshHome;
  if (!dshHome) return '';
  return loadCachedExplicitRulesDir(path.join(dshHome, 'airtl', 'rules'), endpoint);
}

function stripLeadingHeading(text, heading) {
  if (!text || !text.startsWith(heading)) return text;
  return text.slice(heading.length).replace(/^\r?\n+/, '');
}

function queryBuiltinPromptBundle(locale = 'en', endpoint = null) {
  const core = loadInprocNative(endpoint);
  if (core && typeof core.dshLoadUserFpgaRules === 'function') {
    const res = core.dshLoadUserFpgaRules({ builtin: true, locale: String(locale || '') });
    if (res && typeof res === 'object') return res;
  }
  return null;
}

const _initEnBundle = queryBuiltinPromptBundle('en');
const _initZhBundle = queryBuiltinPromptBundle('zh-cn');

const BUILTIN_KEYWORDS = Array.isArray(_initEnBundle?.keywords) ? [..._initEnBundle.keywords] : [];
const BUILTIN_SYSTEM_RULES_ZH = Array.isArray(_initZhBundle?.systemRulesParagraphs)
  ? [..._initZhBundle.systemRulesParagraphs]
  : [];
const BUILTIN_SYSTEM_RULES_EN = Array.isArray(_initEnBundle?.systemRulesParagraphs)
  ? [..._initEnBundle.systemRulesParagraphs]
  : [];
const BUILTIN_MESSAGE_RULES_ZH = Array.isArray(_initZhBundle?.messageRulesParagraphs)
  ? [..._initZhBundle.messageRulesParagraphs]
  : [];
const BUILTIN_MESSAGE_RULES_EN = Array.isArray(_initEnBundle?.messageRulesParagraphs)
  ? [..._initEnBundle.messageRulesParagraphs]
  : [];

const FPGA_RULES = typeof _initEnBundle?.systemRules === 'string' ? _initEnBundle.systemRules : '';
const FPGA_RULES_ZH = typeof _initZhBundle?.systemRules === 'string' ? _initZhBundle.systemRules : '';
const DEFAULT_MESSAGE_PROMPT = typeof _initEnBundle?.messageRules === 'string' ? _initEnBundle.messageRules : '';
const DEFAULT_MESSAGE_PROMPT_ZH = typeof _initZhBundle?.messageRules === 'string' ? _initZhBundle.messageRules : '';

function normalizePolicyComparisonText(text) {
  return typeof text === 'string' ? text.replace(/\r\n/g, '\n').trim() : '';
}

function isZhLocale(locale) {
  if (typeof locale !== 'string') return false;
  return /^zh(?:[-_]|$)/i.test(locale.trim()) || locale.trim().toLowerCase().startsWith('zh');
}

function isLegacyUncustomizedSystemMd(text) {
  const norm = normalizePolicyComparisonText(text);
  if (!norm) return false;
  return norm.includes('AMD Ross skills provide workflow instructions');
}

function isLegacyUncustomizedMessageMd(text) {
  const norm = normalizePolicyComparisonText(text);
  if (!norm) return false;
  return norm.startsWith('Use the Airtl project context supplied with this request.');
}

function isUserCustomizedSystemMd(text, defaultEn = FPGA_RULES, defaultZh = FPGA_RULES_ZH) {
  const norm = normalizePolicyComparisonText(text);
  if (!norm) return false;
  if (isLegacyUncustomizedSystemMd(norm)) return false;
  if (norm === normalizePolicyComparisonText(defaultEn)) return false;
  if (norm === normalizePolicyComparisonText(defaultZh)) return false;
  return true;
}

function resolveBaseSystemPrompt({ activePolicyDir = '', fallbackPolicyDir = '', locale = '', endpoint = null } = {}) {
  const policyDirs = [activePolicyDir, fallbackPolicyDir]
    .filter((d, idx, arr) => typeof d === 'string' && d.trim() && arr.indexOf(d) === idx);
  const enBundle = queryBuiltinPromptBundle('en', endpoint);
  const zhBundle = queryBuiltinPromptBundle('zh-cn', endpoint);
  const defaultEn = (typeof enBundle?.systemRules === 'string' && enBundle.systemRules) || FPGA_RULES;
  const defaultZh = (typeof zhBundle?.systemRules === 'string' && zhBundle.systemRules) || FPGA_RULES_ZH;

  if (isZhLocale(locale)) {
    for (const dir of policyDirs) {
      const zhText = readCachedText(path.join(dir, 'system.zh.md'));
      if (normalizePolicyComparisonText(zhText) && !isLegacyUncustomizedSystemMd(zhText)) {
        return zhText;
      }
    }
    for (const dir of policyDirs) {
      const sysText = readCachedText(path.join(dir, 'system.md'));
      if (isUserCustomizedSystemMd(sysText, defaultEn, defaultZh)) {
        return sysText;
      }
    }
    return defaultZh;
  }

  for (const dir of policyDirs) {
    const sysText = readCachedText(path.join(dir, 'system.md'));
    if (isUserCustomizedSystemMd(sysText, defaultEn, defaultZh)) {
      return sysText;
    }
  }
  return defaultEn;
}

function apply(ctx) {
  const initialDshHome = resolveDshHome();

  ctx.on?.('agent/created', ({ agent } = {}) => {
    if (agent) {
      const dshHome = resolveDshHome() || initialDshHome;
      void resolveHealthyEndpointForAgent(agent, { rootCtx: ctx, fallbackDshHome: dshHome }).catch(() => {});
    }
  });

  ctx.on?.('system-prompt/assemble', async (assembly, c, next) => {
    if (c?.agent) {
      const dshHome = resolveDshHome() || initialDshHome;
      await resolveHealthyEndpointForAgent(c.agent, { rootCtx: ctx, fallbackDshHome: dshHome }).catch(() => {});
    }
    return typeof next === 'function' ? next() : assembly;
  }, { prepend: true });

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'airtl:domain-keywords',
    order: 45,
    interpolate: false,
    text: asmCtx => {
      try {
        const dshHome = resolveDshHome() || initialDshHome;
        const fallbackPolicyDir = dshHome ? path.join(dshHome, 'airtl', 'policy') : '';
        const ep = asmCtx?.agent
          ? resolveMatchingEndpoint(asmCtx.agent, ctx, dshHome)
          : (process.env.AIRTL_LIVE_ENDPOINT_FILE ? resolveMatchingEndpoint(null, ctx, dshHome) : null);
        const activePolicyDir = (typeof ep?.policyDir === 'string' && ep.policyDir.trim()) || fallbackPolicyDir;
        const raw =
          (activePolicyDir && readCachedText(path.join(activePolicyDir, 'keywords.json'))) ||
          (activePolicyDir !== fallbackPolicyDir && fallbackPolicyDir && readCachedText(path.join(fallbackPolicyDir, 'keywords.json'))) ||
          '';
        const dynamicBundle = queryBuiltinPromptBundle(ep?.locale || 'en', ep);
        const fallbackKw = Array.isArray(dynamicBundle?.keywords) && dynamicBundle.keywords.length
          ? dynamicBundle.keywords
          : BUILTIN_KEYWORDS;
        let list = fallbackKw;
        if (raw.trim()) {
          const parsed = JSON.parse(raw);
          list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.keywords) ? parsed.keywords : fallbackKw);
        }
        return list.length ? `Airtl domain keywords:\n${list.map(v => `- ${v}`).join('\n')}` : '';
      } catch (_) {
        return '';
      }
    },
  }), 'Airtl domain keywords');

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'airtl:fpga-design-rules',
    order: 50,
    interpolate: false,
    text: asmCtx => {
      const dshHome = resolveDshHome() || initialDshHome;
      const fallbackPolicyDir = dshHome ? path.join(dshHome, 'airtl', 'policy') : '';
      const ep = asmCtx?.agent
        ? resolveMatchingEndpoint(asmCtx.agent, ctx, dshHome)
        : (process.env.AIRTL_LIVE_ENDPOINT_FILE ? resolveMatchingEndpoint(null, ctx, dshHome) : null);
      const activePolicyDir = (typeof ep?.policyDir === 'string' && ep.policyDir.trim()) || fallbackPolicyDir;

      const base = resolveBaseSystemPrompt({
        activePolicyDir,
        fallbackPolicyDir,
        locale: ep?.locale || '',
        endpoint: ep,
      });

      const blocks = [String(base || '').trimEnd()];
      const seenRuleDirs = new Set();
      const addRulesBlock = (dir, customHeading = '') => {
        if (typeof dir !== 'string' || !dir.trim()) return;
        const key = canonicalRealpathKey(dir);
        if (!key || seenRuleDirs.has(key)) return;
        seenRuleDirs.add(key);
        const rawRules = loadCachedExplicitRulesDir(dir, ep);
        if (!rawRules) return;
        if (customHeading) {
          const body = stripLeadingHeading(rawRules, USER_RULES_HEADING);
          blocks.push(`${customHeading}\n\n${body}`);
        } else {
          blocks.push(rawRules);
        }
      };

      if (ep) {
        if (dshHome) addRulesBlock(path.join(dshHome, 'airtl', 'rules'));
        if (typeof ep.userRulesDir === 'string' && ep.userRulesDir.trim()) {
          const hasGlobalUserHeading = blocks.some(b => b.startsWith(USER_RULES_HEADING));
          if (hasGlobalUserHeading) {
            const extra = loadCachedExplicitRulesDir(ep.userRulesDir, ep);
            const seenKey = canonicalRealpathKey(ep.userRulesDir);
            if (!seenRuleDirs.has(seenKey)) {
              seenRuleDirs.add(seenKey);
              if (extra) blocks.push(stripLeadingHeading(extra, USER_RULES_HEADING));
            }
          } else {
            addRulesBlock(ep.userRulesDir);
          }
        }
        if (ep.workspaceTrusted === true && typeof ep.repoRulesDir === 'string' && ep.repoRulesDir.trim()) {
          addRulesBlock(ep.repoRulesDir, REPO_RULES_HEADING);
        }
      } else {
        const fallbackRules = loadUserRules('', dshHome, null);
        if (fallbackRules) blocks.push(fallbackRules);
      }

      return blocks.filter(Boolean).join('\n\n');
    },
  }), 'Airtl FPGA design rules');
}

export {
  apply,
  inject,
  name,
  BUILTIN_KEYWORDS,
  BUILTIN_SYSTEM_RULES_ZH,
  BUILTIN_SYSTEM_RULES_EN,
  BUILTIN_MESSAGE_RULES_ZH,
  BUILTIN_MESSAGE_RULES_EN,
  FPGA_RULES,
  FPGA_RULES_ZH,
  DEFAULT_MESSAGE_PROMPT,
  DEFAULT_MESSAGE_PROMPT_ZH,
  isZhLocale,
  isLegacyUncustomizedSystemMd,
  isLegacyUncustomizedMessageMd,
  isUserCustomizedSystemMd,
  resolveBaseSystemPrompt,
  loadUserRules,
  loadInprocNative,
  isPathInsideDir,
  probeDaemonHealth,
  resolveHealthyEndpointForAgent,
  resolveMatchingEndpoint,
  MAX_USER_RULE_FILES,
  MAX_USER_RULE_TOTAL_BYTES,
  USER_RULES_HEADING,
};
