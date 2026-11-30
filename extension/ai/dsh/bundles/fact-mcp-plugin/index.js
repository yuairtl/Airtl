import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import * as mcpClient from '@deepseek-ai/dsh-mcp-client';
import z from '@deepseek-ai/schemastery';

const require = createRequire(import.meta.url);

async function importInternalBundleModule(relSpec) {
  const localUrl = new URL(relSpec, import.meta.url);
  if (fs.existsSync(localUrl)) {
    return import(localUrl.href);
  }
  const repoFallback = path.resolve(
    process.cwd(),
    'extension',
    'ai',
    'dsh',
    'bundles',
    'fact-mcp-plugin',
    relSpec,
  );
  return import(pathToFileURL(repoFallback).href);
}

const [
  {
    canonicalRealpathKey,
    resolveDshHome,
    resolveEmbeddedDshRoot,
    resolveAgentSessionLineage,
    createDaemonDiscovery,
  },
  { createProjectMcpHost },
  { createHostPathGuard },
] = await Promise.all([
  importInternalBundleModule('./daemonDiscovery.js'),
  importInternalBundleModule('./projectMcpHost.js'),
  importInternalBundleModule('./hostPathGuard.js'),
]);

const name = 'airtl-dsh-session-fact-mcp';
const inject = ['systemPrompt', 'tools'];
const Config = z.object({
  workspaceRouting: z.boolean().default(true),
  baseUrl: z.string(),
  token: z.string(),
});

const ENDPOINT_BASENAME = 'live-daemon-endpoint.json';
const CONTEXT_NAME = 'airtl:bound-project-context';
const RTL_PROTOCOL_SECTION = 'airtl:rtl-analysis-protocol';
const RTL_TASK_CONTEXT = 'airtl:rtl-analysis-task';
// Must match foundation/airtl_contracts.h AIRTL_DSH_GUARD_RTL_ANALYSIS_ALL (0x1Fu).
const RTL_GUARD_MASK = 0x1f;
const TOOLS_RESOLVE_WRAPPED = Symbol.for('airtl.factMcp.toolsResolveWrapped');
const STREAM_HEARTBEAT_INTERVAL_MS = 5000;
const ACTIVE_STEP_SAFETY_TIMEOUT_MS = 15 * 60 * 1000;
const syncScope = new AsyncLocalStorage();

function redactDiagnosticText(input, secrets = []) {
  let text = String(input ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  text = text.replace(/Bearer\s+[^\s"',;}\]]+/gi, 'Bearer [REDACTED]');
  return text.length > 240 ? `${text.slice(0, 240)}...` : text;
}

const discovery = createDaemonDiscovery({ endpointBasename: ENDPOINT_BASENAME });
const hostPathGuard = createHostPathGuard({ resolveEmbeddedDshRoot, resolveDshHome });

function readLiveDaemonEndpoint(agent = null, rootCtx = null) {
  return discovery.readLiveDaemonEndpoint(agent, rootCtx);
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
function loadInprocNative(endpoint) {
  if (_inprocCore) return _inprocCore;
  process.env.AIRTL_DSH_INPROC_ONLY = '1';
  const dshHome = resolveDshHome();
  const embeddedRoot = resolveEmbeddedDshRoot(dshHome);
  const binDirs = [
    embeddedRoot ? path.join(embeddedRoot, 'host', 'bin') : '',
    dshHome ? path.resolve(dshHome, '..', 'bin') : '',
  ].filter(Boolean);
  const directCandidates = [
    endpoint?.nativeInprocPath,
    process.env.AIRTL_INPROC_ADDON_PATH,
    dshHome ? path.resolve(dshHome, '..', 'bin', 'airtl-inproc.node') : '',
    embeddedRoot ? path.join(embeddedRoot, 'host', 'bin', 'airtl-inproc.node') : '',
  ].filter(Boolean);
  const candidates = [...directCandidates, ...findHashedInprocCandidates(binDirs)];
  const tried = new Set();
  for (const p of candidates) {
    if (!p || tried.has(p)) continue;
    tried.add(p);
    if (!fs.existsSync(p)) continue;
    try {
      const mod = require(p);
      if (mod && typeof mod.dshCheckToolGuard === 'function') {
        _inprocCore = mod;
        return _inprocCore;
      }
    } catch (_) {}
  }
  // Never permanently negative-cache null: live-daemon-endpoint.json may not
  // exist yet during early plugin load, so retry on subsequent calls.
  return null;
}

function installStdinEofTerminationHook() {
  if (process.stdin && !process.stdin.isTTY && !globalThis.__airtlStdinTermHooked) {
    globalThis.__airtlStdinTermHooked = true;
    process.stdin.resume();
    process.stdin.unref?.();
    process.stdin.once('end', () => {
      process.emit('SIGTERM');
    });
  }
}

function installNativeSseNormalizer(native) {
  if (native && typeof native.dshSseDemuxerCreate === 'function') {
    globalThis.__airtlSseNative = native;
  }
  const origFetch = globalThis.fetch;
  if (typeof origFetch !== 'function' || origFetch.__airtlSseWrapped) return;
  globalThis.__airtlSseNormInstalled = true;
  const wrappedFetch = async function airtlSseFetch(input, init) {
    const reqUrl = typeof input === 'string' ? input : (typeof input?.url === 'string' ? input.url : '');
    if (reqUrl.includes('/events/')) {
      return origFetch.call(this, input, init);
    }
    const res = await origFetch.call(this, input, init);
    const ct = res?.headers?.get?.('content-type') || '';
    if (!res?.body || !ct.toLowerCase().includes('text/event-stream')) return res;
    const demux = globalThis.__airtlSseNative || loadInprocNative(null);
    const hasDemux = Boolean(demux && typeof demux.dshSseDemuxerCreate === 'function');
    const handle = hasDemux ? demux.dshSseDemuxerCreate() : null;
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (hasDemux && handle !== null) {
        try { demux.dshSseDemuxerDispose(handle); } catch (_) {}
      }
    };
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buf = '';
    try {
      const stream = res.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          try {
            buf += decoder.decode(chunk, { stream: true });
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              if (hasDemux && line.startsWith('data: ') && line.length > 6 && line.trim() !== 'data: [DONE]') {
                try {
                  const obj = JSON.parse(line.slice(6));
                  const out = demux.dshSseDemuxerNormalizeChunk(handle, obj);
                  controller.enqueue(encoder.encode((out?.mutated ? `data: ${JSON.stringify(out.chunk)}` : line) + '\n'));
                  continue;
                } catch (_) {}
              }
              controller.enqueue(encoder.encode(line + '\n'));
            }
          } catch (err) {
            dispose();
            throw err;
          }
        },
        flush(controller) {
          try {
            if (buf) controller.enqueue(encoder.encode(buf));
          } finally {
            dispose();
          }
        },
        cancel() {
          dispose();
        },
      }));
      return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (err) {
      dispose();
      throw err;
    }
  };
  Object.defineProperty(wrappedFetch, '__airtlSseWrapped', {
    value: true,
    enumerable: false,
    configurable: true,
  });
  globalThis.fetch = wrappedFetch;
}

function apply(ctx) {
  installStdinEofTerminationHook();
  const native = loadInprocNative(readLiveDaemonEndpoint(null, ctx));
  installNativeSseNormalizer(native);

  const warnLog = (message, secrets = []) => {
    try {
      ctx.logger?.warn?.(redactDiagnosticText(message, secrets));
    } catch (_) {}
  };

  const activeSteps = new Map(); // sid -> { token, timer }
  const pendingResyncAgents = new Set();

  const isAgentInActiveStep = sid => Boolean(sid && activeSteps.has(sid));
  const endActiveStep = (sid, expectedToken = null) => {
    if (!sid) return;
    const cur = activeSteps.get(sid);
    if (!cur) return;
    if (expectedToken !== null && cur.token !== expectedToken) return;
    if (cur.timer) clearTimeout(cur.timer);
    activeSteps.delete(sid);
  };
  const beginActiveStep = sid => {
    if (!sid) return null;
    endActiveStep(sid);
    const token = Symbol('airtlActiveStep');
    const timer = setTimeout(() => {
      if (activeSteps.get(sid)?.token === token) {
        activeSteps.delete(sid);
        warnLog(`[airtl:fact-mcp] cleared stale active-step guard for agent ${sid} after safety timeout`);
      }
    }, ACTIVE_STEP_SAFETY_TIMEOUT_MS);
    timer.unref?.();
    activeSteps.set(sid, { token, timer });
    return token;
  };

  const mcpHost = createProjectMcpHost({
    mcpClient,
    probeDaemonHealth: (ep, opts) => discovery.probeDaemonHealth(ep, opts),
    isAgentInActiveStep,
    onSweepDefer: sid => {
      if (sid) pendingResyncAgents.add(sid);
    },
    logger: ctx.logger || null,
  });
  mcpHost.startPeriodicSweep();

  const states = new Map();
  const pendingAttach = new Map();
  const pendingSync = new Map();
  const retryTimers = new Map();
  const disposedAgents = new Set();
  const agentEpochs = new Map();
  let pluginDisposed = false;

  const isDisposed = sid => pluginDisposed || disposedAgents.has(sid);
  const clearRetryTimer = sid => {
    const timer = retryTimers.get(sid);
    if (timer) {
      clearTimeout(timer);
      retryTimers.delete(sid);
    }
  };
  const scheduleRetryAttach = agent => {
    const sid = agent?.id;
    if (!sid || !agent?.ctx || isDisposed(sid) || retryTimers.has(sid) || mcpHost.hasReadyAirtlFiber(sid)) return;
    const timer = setTimeout(() => {
      retryTimers.delete(sid);
      if (isDisposed(sid) || mcpHost.hasReadyAirtlFiber(sid)) return;
      if (isAgentInActiveStep(sid)) {
        pendingResyncAgents.add(sid);
        warnLog(`[airtl:fact-mcp] deferred retry attach for agent ${sid} while step is active`);
        return;
      }
      void attach(agent).catch(() => {});
    }, 50);
    timer.unref?.();
    retryTimers.set(sid, timer);
  };

  const ensureToolsResolveHook = toolsSvc => {
    const currentResolve = toolsSvc?.resolve;
    if (!toolsSvc || typeof currentResolve !== 'function') return;
    if (toolsSvc[TOOLS_RESOLVE_WRAPPED] || currentResolve[TOOLS_RESOLVE_WRAPPED]) return;
    const origResolve = currentResolve.bind(toolsSvc);
    const wrapped = async function airtlSyncBeforeToolsResolve(resolveCtx) {
      const targetAgent = resolveCtx?.agent;
      const sid = targetAgent?.id;
      if (sid && !isDisposed(sid)) {
        // Clear any unclosed previous step boundary before performing pre-resolve fiber reconciliation
        // so ALL airtlFiber mount / re-mount / dispose strictly happens BEFORE origResolve().
        endActiveStep(sid);
        await syncAgentBeforeStep(targetAgent).catch(err => {
          warnLog(`[airtl:fact-mcp] pre-resolve sync failed for agent ${sid}: ${err?.message || err}`);
        });
        const stepToken = beginActiveStep(sid);
        try {
          const toolSet = await origResolve(resolveCtx);
          if (toolSet && typeof toolSet === 'object' && typeof toolSet.dispose === 'function') {
            let released = false;
            const release = () => {
              if (released) return;
              released = true;
              endActiveStep(sid, stepToken);
            };
            return Object.freeze({
              ...toolSet,
              ...(typeof toolSet.view === 'function' ? { view: (...args) => toolSet.view(...args) } : {}),
              dispose: () => {
                release();
                return toolSet.dispose();
              },
            });
          }
          return toolSet;
        } catch (err) {
          endActiveStep(sid, stepToken);
          throw err;
        }
      }
      return origResolve(resolveCtx);
    };
    Object.defineProperty(wrapped, TOOLS_RESOLVE_WRAPPED, {
      value: true,
      enumerable: false,
      configurable: true,
    });
    try {
      Object.defineProperty(toolsSvc, TOOLS_RESOLVE_WRAPPED, {
        value: true,
        enumerable: false,
        configurable: true,
      });
    } catch (_) {
      try {
        toolsSvc[TOOLS_RESOLVE_WRAPPED] = true;
      } catch (_2) {}
    }
    toolsSvc.resolve = wrapped;
  };

  const lastStreamHeartbeatAt = new Map();

  const postEvent = (sid, payload, sessionHint = null, agentHint = null) => {
    const st = states.get(sid);
    const ep = st?.lastEndpoint || readLiveDaemonEndpoint(
      agentHint || st?.agent || (sessionHint ? { id: sid, session: sessionHint } : null),
      ctx,
    );
    if (!ep?.mcpBaseUrl || !ep?.bearerToken || typeof globalThis.fetch !== 'function') return;
    const eventPayload = payload && typeof payload === 'object' && !payload.eventType && typeof payload.type === 'string'
      ? { ...payload, eventType: payload.type }
      : payload;
    void Promise.resolve(
      globalThis.fetch(`${ep.mcpBaseUrl.replace(/\/$/, '')}/events/${encodeURIComponent(sid)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ep.bearerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(eventPayload),
      }),
    ).catch(() => {});
  };

  const clearSessionStreamHeartbeat = sid => {
    if (sid) lastStreamHeartbeatAt.delete(sid);
  };

  const autoAuthorizeSession = async (agent, ep, lineage, st) => {
    if (!agent?.id || !ep || typeof globalThis.fetch !== 'function') return false;
    const authEndpointKey = `${ep.mcpBaseUrl}|${ep.bearerToken}|${ep.daemonPid || 0}|${ep.startTicks || 0}`;
    if (st.authorizedEndpointKey === authEndpointKey) return true;
    try {
      const res = await globalThis.fetch(`${ep.mcpBaseUrl.replace(/\/$/, '')}/session/auto-authorize`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ep.bearerToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          sessionId: agent.id,
          rootSessionId: lineage?.rootSessionId || agent.id,
          origin: lineage?.origin || '',
          cwdRealpathKey: lineage?.cwdRealpathKey || '',
        }),
      });
      if (res?.ok) {
        let body = null;
        try { body = await res.json(); } catch (_) {}
        if (body?.ok !== false) {
          st.authorizedEndpointKey = authEndpointKey;
          return true;
        }
        warnLog(
          `[airtl:fact-mcp] auto-authorize rejected for agent ${agent.id} (${ep.mcpBaseUrl}): HTTP ${res.status} ${JSON.stringify(body)}`,
          [ep.bearerToken],
        );
        return false;
      }
      let errBody = '';
      try {
        if (typeof res?.text === 'function') errBody = await res.text();
        else if (typeof res?.json === 'function') errBody = JSON.stringify(await res.json());
      } catch (_) {}
      warnLog(
        `[airtl:fact-mcp] auto-authorize failed for agent ${agent.id} (${ep.mcpBaseUrl}): HTTP ${res?.status ?? 'unknown'} ${errBody}`,
        [ep.bearerToken],
      );
    } catch (err) {
      warnLog(
        `[airtl:fact-mcp] auto-authorize error for agent ${agent.id} (${ep.mcpBaseUrl}): ${err?.message || err}`,
        [ep.bearerToken],
      );
    }
    return false;
  };

  const refreshContext = async (sid, epOverride = null) => {
    if (isDisposed(sid)) return { ok: false, maskChanged: false, status: 0 };
    const st = states.get(sid);
    if (!st || typeof globalThis.fetch !== 'function') return { ok: false, maskChanged: false, status: 0 };
    const ep = epOverride || (await discovery.resolveHealthyEndpointForAgent(st.agent, { rootCtx: ctx })).ep;
    if (!ep) {
      st.lastEndpoint = null;
      return { ok: false, maskChanged: false, offline: true, status: 0 };
    }
    st.lastEndpoint = ep;
    installNativeSseNormalizer(loadInprocNative(ep));
    try {
      const res = await globalThis.fetch(`${ep.mcpBaseUrl.replace(/\/$/, '')}/context/${encodeURIComponent(sid)}`, {
        headers: { Authorization: `Bearer ${ep.bearerToken}`, Accept: 'application/json' },
        cache: 'no-store',
      });
      if (!res.ok || isDisposed(sid) || states.get(sid) !== st) {
        if (!res.ok) {
          let errBody = '';
          try {
            if (typeof res.text === 'function') errBody = await res.text();
          } catch (_) {}
          warnLog(
            `[airtl:fact-mcp] refreshContext failed for agent ${sid} (${ep.mcpBaseUrl}): HTTP ${res.status} ${errBody}`,
            [ep.bearerToken],
          );
        }
        return { ok: false, maskChanged: false, status: res?.status || 0 };
      }
      const body = await res.json();
      if (isDisposed(sid) || states.get(sid) !== st) return { ok: false, maskChanged: false, status: 200 };
      st.authorizedEndpointKey = `${ep.mcpBaseUrl}|${ep.bearerToken}|${ep.daemonPid || 0}|${ep.startTicks || 0}`;
      st.text = `Airtl project context:\n${JSON.stringify(body)}`;
      st.rtlAnalysisActive = body?.rtlAnalysisActive === true;
      st.guardMask = Number.isInteger(body?.dshTurnGuardMask) ? body.dshTurnGuardMask : (st.rtlAnalysisActive ? RTL_GUARD_MASK : 0);
      st.rtlProtocolText = typeof body?.rtlAnalysis?.protocol === 'string' ? body.rtlAnalysis.protocol : '';
      st.rtlTaskText = typeof body?.rtlAnalysis?.taskContext === 'string' ? body.rtlAnalysis.taskContext : '';
      const nextMask = Number.isInteger(body?.mcpToolGroupMask) ? body.mcpToolGroupMask : (st.rtlAnalysisActive ? 5 : 3);
      const maskChanged = st.toolGroupMask !== null && st.toolGroupMask !== nextMask;
      st.toolGroupMask = nextMask;
      return { ok: true, maskChanged, status: 200 };
    } catch (err) {
      warnLog(
        `[airtl:fact-mcp] refreshContext error for agent ${sid} (${ep.mcpBaseUrl}): ${err?.message || err}`,
        [ep.bearerToken],
      );
      return { ok: false, maskChanged: false, status: 0 };
    }
  };

  const upsertNamedEntry = (arr, entryName, text) => {
    if (!Array.isArray(arr)) return;
    const idx = arr.findIndex(item => item && item.name === entryName);
    if (idx >= 0) {
      arr[idx] = { ...arr[idx], text };
    } else if (text) {
      arr.push({ name: entryName, text, interpolate: false });
    }
  };

  // Strictly read-only prompt/context projection: NEVER mutates tools or airtlFiber!
  const syncAssemblyPromptOnly = (assembly, st) => {
    if (!assembly || !st) return;
    upsertNamedEntry(assembly.contexts, CONTEXT_NAME, st.text);
    upsertNamedEntry(assembly.contexts, RTL_TASK_CONTEXT, st.pinnedTask ?? st.rtlTaskText);
    upsertNamedEntry(assembly.sections, RTL_PROTOCOL_SECTION, st.rtlProtocolText);
  };

  const ensureAgentStateAndHooks = (agent, lineage, ep) => {
    let st = states.get(agent.id);
    if (!st?.hooksInstalled) {
      ensureToolsResolveHook(agent.ctx.get?.('tools'));
    }
    if (!st) {
      st = {
        agent,
        cwd: lineage?.cwd || '',
        lastEndpoint: ep || null,
        authorizedEndpointKey: '',
        text: '',
        rtlAnalysisActive: false,
        guardMask: 0,
        toolGroupMask: null,
        rtlProtocolText: '',
        rtlTaskText: '',
        pinnedTask: null,
        hooksInstalled: false,
      };
      states.set(agent.id, st);
    } else {
      st.agent = agent;
      if (lineage?.cwd) st.cwd = lineage.cwd;
      if (ep) st.lastEndpoint = ep;
    }
    if (!st.hooksInstalled) {
      st.hooksInstalled = true;
      const sp = agent.ctx.get?.('systemPrompt');
      sp?.context?.({ name: CONTEXT_NAME, order: 50, required: true, interpolate: false, text: () => st.text });
      sp?.context?.({ name: RTL_TASK_CONTEXT, order: 55, required: true, interpolate: false, text: () => st.pinnedTask ?? st.rtlTaskText });
      sp?.section?.({ name: RTL_PROTOCOL_SECTION, order: 55, interpolate: false, text: () => st.rtlProtocolText });
      agent.ctx.get?.('tools')?.guard?.(exec => {
        const toolName = String(exec?.name || '');
        const toolArgs = exec?.arguments;
        const activeEndpoint = st.lastEndpoint || readLiveDaemonEndpoint(agent, ctx);
        const pathDenied = hostPathGuard.checkToolExecution(toolName, toolArgs, {
          baseCwd: st.cwd,
          endpoint: activeEndpoint,
        });
        if (pathDenied) return pathDenied;
        if (!st.guardMask) return undefined;
        const core = loadInprocNative(activeEndpoint);
        if (!core || typeof core.dshCheckToolGuard !== 'function') {
          return 'Airtl native tool guard is unavailable; blocking tool execution while turn guard is active.';
        }
        const res = core.dshCheckToolGuard(st.guardMask, toolName, toolArgs);
        return res?.denied ? res.reason : undefined;
      });
    }
    return st;
  };

  const attachInner = async (agent, opts = {}, startEpoch = agentEpochs.get(agent?.id) || 0) => {
    if (!agent?.id || !agent?.ctx) return;
    const isStale = () => isDisposed(agent.id) || (agentEpochs.get(agent.id) || 0) !== startEpoch;
    if (isStale()) return;

    // Never mutate airtlFiber while a step is actively running after tools.resolve().
    if (isAgentInActiveStep(agent.id)) {
      pendingResyncAgents.add(agent.id);
      warnLog(`[airtl:fact-mcp] deferred attach for agent ${agent.id} while step is active; marked pendingResync`);
      return;
    }

    const resolved = opts.epOverride
      ? { ep: opts.epOverride, lineage: opts.lineageOverride || resolveAgentSessionLineage(agent, ctx) }
      : await discovery.resolveHealthyEndpointForAgent(agent, { rootCtx: ctx });
    const { ep, lineage } = resolved;
    if (isStale()) return;
    if (isAgentInActiveStep(agent.id)) {
      pendingResyncAgents.add(agent.id);
      warnLog(`[airtl:fact-mcp] deferred attach post-discovery for agent ${agent.id} while step is active; marked pendingResync`);
      return;
    }

    // Install unconditional hostPathGuard + prompt hooks even if no project daemon is open yet!
    const st = ensureAgentStateAndHooks(agent, lineage, ep);

    if (!ep) {
      st.lastEndpoint = null;
      await mcpHost.disposeAgentFibers(agent.id, { reason: 'attach-no-endpoint' });
      return;
    }

    if (!opts.keepFailureCount) {
      mcpHost.resetHealthFailures(ep);
    }
    installNativeSseNormalizer(loadInprocNative(ep));

    // Call Bearer-authenticated POST /session/auto-authorize BEFORE refreshContext and BEFORE mounting mcpClient!
    await autoAuthorizeSession(agent, ep, lineage, st);
    if (isStale() || states.get(agent.id) !== st) return;

    if (st.toolGroupMask === null) {
      await refreshContext(agent.id, ep);
      if (isStale() || states.get(agent.id) !== st) return;
    }

    if (isAgentInActiveStep(agent.id)) {
      pendingResyncAgents.add(agent.id);
      warnLog(`[airtl:fact-mcp] deferred reconcile for agent ${agent.id} while step is active; marked pendingResync`);
      return;
    }

    const { airtlOk } = await mcpHost.reconcileAgentMcpFibers(agent, ep, st, {
      rootCtx: ctx,
      forceResync: Boolean(opts.forceResync),
      isStale: () => isStale() || states.get(agent.id) !== st,
    });
    if (airtlOk) {
      clearRetryTimer(agent.id);
    } else if (!isStale() && states.get(agent.id) === st) {
      scheduleRetryAttach(agent);
    }
  };

  // Non-async outer wrapper so `pendingAttach.set(agent.id, run)` executes
  // synchronously BEFORE the first `await` when called from `agent/created` (R2-4).
  const attach = (agent, opts = {}) => {
    if (!agent?.id || !agent?.ctx || isDisposed(agent.id)) return Promise.resolve();
    const startEpoch = agentEpochs.get(agent.id) || 0;
    const prev = pendingAttach.get(agent.id);
    let run;
    run = (prev ? prev.catch(() => {}) : Promise.resolve())
      .then(() => {
        if (isDisposed(agent.id) || (agentEpochs.get(agent.id) || 0) !== startEpoch) return undefined;
        return attachInner(agent, opts, startEpoch);
      })
      .finally(() => {
        if (pendingAttach.get(agent.id) === run) pendingAttach.delete(agent.id);
      });
    pendingAttach.set(agent.id, run);
    return run;
  };

  // Invoked STRICTLY from `tools.resolve` pre-hook BEFORE `origResolve(...)`.
  const syncAgentBeforeStep = async agent => {
    const sid = agent?.id;
    if (!sid || !agent?.ctx || isDisposed(sid)) return null;
    const activeSet = syncScope.getStore();
    if (activeSet?.has(sid)) {
      return states.get(sid) || null;
    }
    const startEpoch = agentEpochs.get(sid) || 0;
    const existing = pendingSync.get(sid);
    if (existing && existing.epoch === startEpoch) {
      return existing.promise;
    }
    const run = syncScope.run(new Set([...(activeSet || []), sid]), async () => {
      clearRetryTimer(sid);
      const hadPendingResync = pendingResyncAgents.delete(sid);
      if (!states.get(sid)?.hooksInstalled) {
        ensureToolsResolveHook(agent.ctx.get?.('tools'));
      }
      const isStale = () => isDisposed(sid) || (agentEpochs.get(sid) || 0) !== startEpoch;

      // R2-4 barrier: if `agent/created` registered an in-flight `pendingAttach`,
      // await it first, then ALWAYS fall through to `refreshContext` so any grant
      // mask/protocol armed after `session/create` (e.g. `rtl.full_analysis` 0x1f)
      // is observed and resynced before Step-1 executes!
      const inflightAttach = pendingAttach.get(sid);
      if (inflightAttach) {
        await inflightAttach.catch(() => {});
        if (isStale()) return null;
      }

      if (!states.has(sid)) {
        await attach(agent);
        if (isStale()) return null;
      }

      const { ep, lineage } = await discovery.resolveHealthyEndpointForAgent(agent, {
        rootCtx: ctx,
        forceProbe: hadPendingResync,
      });
      if (isStale()) return null;

      let effectiveEp = ep;
      let keptViaHysteresis = false;
      if (!effectiveEp) {
        const existingEp = mcpHost.getAirtlEndpointSnapshot(sid);
        const processStillAlive = Boolean(
          existingEp &&
          discovery.isEndpointProcessAlive(existingEp) &&
          mcpHost.hasReadyAirtlFiber(sid),
        );
        if (processStillAlive && !hadPendingResync) {
          const failures = mcpHost.recordHealthFailure(existingEp);
          if (failures < mcpHost.consecutiveFailuresToOffline) {
            warnLog(
              `[airtl:fact-mcp] transient health probe failure (${failures}/${mcpHost.consecutiveFailuresToOffline}) before tools.resolve for agent ${sid}; keeping live airtlFiber`,
              [existingEp.bearerToken],
            );
            effectiveEp = existingEp;
            keptViaHysteresis = true;
          }
        }
        if (!effectiveEp) {
          await mcpHost.disposeAgentFibers(sid, {
            reason: hadPendingResync ? 'deferred-offline-resync' : 'offline-before-resolve',
          });
          return states.get(sid) || null;
        }
      } else {
        mcpHost.resetHealthFailures(effectiveEp);
      }

      const stForAuth = ensureAgentStateAndHooks(agent, lineage, effectiveEp);
      await autoAuthorizeSession(agent, effectiveEp, lineage, stForAuth);
      if (isStale()) return null;

      let ctxRes = await refreshContext(sid, effectiveEp);
      if (isStale()) return null;
      if (!ctxRes.ok && (ctxRes.status === 401 || ctxRes.status === 403) && stForAuth.authorizedEndpointKey) {
        stForAuth.authorizedEndpointKey = '';
        const reAuthOk = await autoAuthorizeSession(agent, effectiveEp, lineage, stForAuth);
        if (isStale()) return null;
        if (reAuthOk) {
          ctxRes = await refreshContext(sid, effectiveEp);
          if (isStale()) return null;
        }
      }

      const st = states.get(sid);
      if (!st) return null;
      if (!st.rtlAnalysisActive) st.pinnedTask = null;
      else if (!st.pinnedTask && st.rtlTaskText) st.pinnedTask = st.rtlTaskText;
      await attach(agent, {
        forceResync: Boolean(ctxRes.maskChanged || hadPendingResync),
        epOverride: effectiveEp,
        lineageOverride: lineage,
        keepFailureCount: keptViaHysteresis,
      });
      if (isStale() || states.get(sid) !== st) return null;
      return st;
    });
    const entry = { epoch: startEpoch, promise: run };
    pendingSync.set(sid, entry);
    try {
      return await run;
    } finally {
      if (pendingSync.get(sid) === entry) pendingSync.delete(sid);
    }
  };

  ensureToolsResolveHook(ctx.get?.('tools'));
  ctx.on('internal/service', (serviceName, serviceValue) => {
    if (serviceName === 'tools') {
      ensureToolsResolveHook(serviceValue || ctx.get?.('tools'));
    }
  });
  const preExistingAgents = ctx.get?.('agents')?.list?.();
  if (Array.isArray(preExistingAgents)) {
    for (const existingAgent of preExistingAgents) {
      if (existingAgent?.id && !isDisposed(existingAgent.id)) {
        void attach(existingAgent).catch(() => {});
      }
    }
  }
  ctx.on('agent/created', ({ agent } = {}) => {
    if (agent?.id && !pluginDisposed) {
      disposedAgents.delete(agent.id);
      clearRetryTimer(agent.id);
      ensureToolsResolveHook(agent.ctx?.get?.('tools'));
    }
    // Synchronously registers `pendingAttach` BEFORE the first `await`!
    return attach(agent);
  });
  // Strictly read-only prompt/context hooks after tools.resolve():
  // NEVER mount, re-mount, or dispose airtlFiber here!
  ctx.on('system-prompt/assemble', async (assembly, c, next) => {
    const sid = c?.agent?.id;
    if (sid && !isDisposed(sid)) {
      const st = states.get(sid);
      if (assembly && st) syncAssemblyPromptOnly(assembly, st);
    }
    return typeof next === 'function' ? next() : assembly;
  }, { prepend: true });
  ctx.on('agent/pre-step', async (_payload = {}, next) => {
    return typeof next === 'function' ? next() : undefined;
  });
  ctx.on('agent/post-step', (payload = {}, next) => {
    const sid = payload?.agent?.id;
    if (sid) endActiveStep(sid);
    return typeof next === 'function' ? next() : undefined;
  });
  ctx.on('agent/assistant-stream', (payload = {}) => {
    const agent = payload?.agent;
    const frame = payload?.frame;
    const sid = String(agent?.id || agent?.session?.id || '').trim();
    if (!sid || isDisposed(sid)) return;
    if (!frame || frame.type === 'end') return;
    if (frame.type !== undefined && frame.type !== 'start' && frame.type !== 'chunk' && typeof frame.type !== 'string') return;
    const now = Date.now();
    const lastAt = lastStreamHeartbeatAt.get(sid) || 0;
    if (now - lastAt < STREAM_HEARTBEAT_INTERVAL_MS) return;
    const st = states.get(sid);
    const ep = st?.lastEndpoint || readLiveDaemonEndpoint(agent || st?.agent || null, ctx);
    if (!ep?.mcpBaseUrl || !ep?.bearerToken || typeof globalThis.fetch !== 'function') return;
    lastStreamHeartbeatAt.set(sid, now);
    void Promise.resolve(
      globalThis.fetch(`${ep.mcpBaseUrl.replace(/\/$/, '')}/events/${encodeURIComponent(sid)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ep.bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'agent/assistant-stream',
          eventType: 'stream/heartbeat',
          ts: now,
        }),
      }),
    ).catch(() => {});
  });
  ctx.on('session/event', (session, ev) => {
    if (!session?.id) return;
    if (ev?.type === 'step/end' || ev?.type === 'turn/end') {
      endActiveStep(session.id);
    }
    if (ev?.type === 'turn/start' || ev?.type === 'turn/end') {
      const st = states.get(session.id);
      if (st) st.pinnedTask = null;
    }
    if (ev?.type === 'turn/end') {
      clearSessionStreamHeartbeat(session.id);
      postEvent(session.id, { type: 'turn/end', eventType: 'turn/end', seq: ev.seq ?? null, reasonKind: ev.data?.reason?.kind || '' }, session);
    } else if (ev?.type === 'step/start' || ev?.type === 'tool/call' || ev?.type === 'tool/result') {
      postEvent(session.id, { type: ev.type, eventType: ev.type, seq: ev.seq ?? null }, session);
    } else if (ev?.type === 'turn/start') {
      clearSessionStreamHeartbeat(session.id);
      postEvent(session.id, { type: 'turn/start', eventType: 'turn/start', seq: ev.seq ?? null }, session);
    }
  });
  ctx.on('agent/error', ({ agent, error } = {}) => {
    if (agent?.id) {
      endActiveStep(agent.id);
      clearSessionStreamHeartbeat(agent.id);
      const st = states.get(agent.id);
      if (st) st.pinnedTask = null;
      postEvent(agent.id, { type: 'agent/error', eventType: 'agent/error', code: error?.code || '' }, agent.session, agent);
    }
  });
  ctx.on('agent/disposed', ({ agent } = {}) => {
    if (agent?.id) {
      endActiveStep(agent.id);
      pendingResyncAgents.delete(agent.id);
      clearSessionStreamHeartbeat(agent.id);
      disposedAgents.add(agent.id);
      clearRetryTimer(agent.id);
      agentEpochs.set(agent.id, (agentEpochs.get(agent.id) || 0) + 1);
      postEvent(agent.id, { type: 'agent/disposed', eventType: 'agent/disposed' }, agent.session, agent);
      void mcpHost.disposeAgentFibers(agent.id, { clearHistory: true, reason: 'agent-disposed' });
      states.delete(agent.id);
      pendingAttach.delete(agent.id);
      pendingSync.delete(agent.id);
    }
  });
  ctx.effect(() => async () => {
    pluginDisposed = true;
    lastStreamHeartbeatAt.clear();
    for (const entry of activeSteps.values()) {
      if (entry?.timer) clearTimeout(entry.timer);
    }
    activeSteps.clear();
    pendingResyncAgents.clear();
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    states.clear();
    pendingAttach.clear();
    pendingSync.clear();
    await mcpHost.disposeAll();
  }, 'Airtl DSH inproc hook');
}

export {
  Config,
  apply,
  inject,
  name,
  readLiveDaemonEndpoint,
  loadInprocNative,
  canonicalRealpathKey,
  resolveAgentSessionLineage,
};
