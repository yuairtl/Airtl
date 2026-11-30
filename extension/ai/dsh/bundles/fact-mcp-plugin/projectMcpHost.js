const AIRTL_SERVER_NAME = 'airtl';
const DEFAULT_CUSTOM_STARTUP_TIMEOUT_MS = 5000;

function readFiberState(mcpClient, fiber) {
  if (!fiber || typeof mcpClient?.connectionStatusOf !== 'function') return undefined;
  try {
    return mcpClient.connectionStatusOf(fiber)?.current?.()?.state;
  } catch (_) {
    return undefined;
  }
}

function isFiberRecordHealthy(mcpClient, rec) {
  if (!rec || rec.ready === false || !rec.fiber) return false;
  const state = readFiberState(mcpClient, rec.fiber);
  return state !== 'failed' && state !== 'closed';
}

function collectToolNamesFromService(toolsSvc) {
  const names = new Set();
  if (!toolsSvc) return names;
  try {
    if (typeof toolsSvc.wireSchemas === 'function') {
      const wired = toolsSvc.wireSchemas();
      for (const s of wired?.schemas || []) {
        if (typeof s?.name === 'string') names.add(s.name);
      }
    }
  } catch (_) {}
  try {
    if (typeof toolsSvc.schemas === 'function') {
      const list = toolsSvc.schemas();
      if (Array.isArray(list)) {
        for (const s of list) {
          if (typeof s?.name === 'string') names.add(s.name);
        }
      }
    }
  } catch (_) {}
  try {
    if (typeof toolsSvc.view === 'function') {
      const v = toolsSvc.view();
      if (v?.visible && typeof v.visible.keys === 'function') {
        for (const k of v.visible.keys()) {
          if (typeof k === 'string') names.add(k);
        }
      }
    }
  } catch (_) {}
  return names;
}

function hasGlobalMcpToolCollision(serverName, agent, rootCtx, alreadyMountedByUs) {
  if (alreadyMountedByUs) return false;
  const prefix = `mcp__${serverName}__`;
  const candidateRoots = [rootCtx, agent?.ctx?.root].filter(Boolean);
  for (const r of candidateRoots) {
    const toolsSvc = r.get?.('tools');
    for (const toolName of collectToolNamesFromService(toolsSvc)) {
      if (toolName.startsWith(prefix)) return true;
    }
  }
  return false;
}

function awaitWithBoundedTimeout(promiseLike, timeoutMs) {
  if (!promiseLike || typeof promiseLike.then !== 'function') {
    return Promise.resolve(true);
  }
  return new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    Promise.resolve(promiseLike).then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}

function redactTokens(input, secrets = []) {
  let text = String(input ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  text = text.replace(/Bearer\s+[^\s"',;}\]]+/gi, 'Bearer [REDACTED]');
  return text.length > 240 ? `${text.slice(0, 240)}...` : text;
}

function daemonKeyOf(ep) {
  if (!ep || typeof ep.mcpBaseUrl !== 'string') return '';
  return `${ep.mcpBaseUrl}|${ep.daemonPid || 0}|${ep.startTicks || 0}`;
}

export function createProjectMcpHost({
  mcpClient,
  probeDaemonHealth,
  sweepIntervalMs = 5000,
  consecutiveFailuresToOffline = 3,
  isAgentInActiveStep = null,
  onSweepDefer = null,
  logger = null,
} = {}) {
  const failureThreshold = Math.max(1, Number.isInteger(consecutiveFailuresToOffline) ? consecutiveFailuresToOffline : 3);
  // Map<agentId, Map<serverName, fiberRecord>>
  const agentFibers = new Map();
  // Map<daemonKey, number> consecutive health-probe failure counter (reset to 0 on any healthy probe)
  const consecutiveHealthFailures = new Map();
  let sweepTimer = null;
  let sweepInFlight = false;
  let hostDisposed = false;

  function warnLog(message, secrets = []) {
    try {
      logger?.warn?.(redactTokens(message, secrets));
    } catch (_) {}
  }

  function getOrCreateServerMap(agentId) {
    let m = agentFibers.get(agentId);
    if (!m) {
      m = new Map();
      agentFibers.set(agentId, m);
    }
    return m;
  }

  function hasReadyAirtlFiber(agentId) {
    const rec = agentFibers.get(agentId)?.get(AIRTL_SERVER_NAME);
    return isFiberRecordHealthy(mcpClient, rec);
  }

  function getAirtlEndpointSnapshot(agentId) {
    return agentFibers.get(agentId)?.get(AIRTL_SERVER_NAME)?.endpointSnapshot || null;
  }

  function resetHealthFailures(ep) {
    const key = daemonKeyOf(ep);
    if (key) consecutiveHealthFailures.delete(key);
  }

  function recordHealthFailure(ep) {
    const key = daemonKeyOf(ep);
    if (!key) return failureThreshold;
    const next = (consecutiveHealthFailures.get(key) || 0) + 1;
    consecutiveHealthFailures.set(key, next);
    return next;
  }

  function getConsecutiveHealthFailures(ep) {
    const key = daemonKeyOf(ep);
    return key ? (consecutiveHealthFailures.get(key) || 0) : 0;
  }

  async function disposeServerRecord(agentId, serverName, expectedRec = null, reason = '') {
    const serverMap = agentFibers.get(agentId);
    const cur = serverMap?.get(serverName);
    if (!cur || (expectedRec && cur !== expectedRec)) return;
    serverMap.delete(serverName);
    if (serverMap.size === 0) agentFibers.delete(agentId);
    if (serverName === AIRTL_SERVER_NAME) {
      warnLog(
        `[airtl:fact-mcp] disposing airtlFiber for agent ${agentId} (${cur.mcpBaseUrl || 'unknown'})${reason ? ` reason=${reason}` : ''}`,
        [cur.bearerToken],
      );
    }
    try {
      await cur.fiber?.dispose?.();
    } catch (_) {}
  }

  async function disposeAgentFibers(agentId, { clearHistory: _clearHistory = false, reason = '' } = {}) {
    const serverMap = agentFibers.get(agentId);
    agentFibers.delete(agentId);
    if (!serverMap || serverMap.size === 0) return;
    const airtlRec = serverMap.get(AIRTL_SERVER_NAME);
    if (airtlRec) {
      warnLog(
        `[airtl:fact-mcp] disposing agent fibers for ${agentId} (${airtlRec.mcpBaseUrl || 'unknown'})${reason ? ` reason=${reason}` : ''}`,
        [airtlRec.bearerToken],
      );
    }
    const records = [...serverMap.values()];
    serverMap.clear();
    await Promise.allSettled(records.map(rec => rec?.fiber?.dispose?.()));
  }

  async function reconcileAgentMcpFibers(
    agent,
    ep,
    st,
    { rootCtx = null, forceResync = false, isStale = () => false } = {},
  ) {
    const agentId = agent?.id;
    if (!agentId || !agent?.ctx) return { airtlOk: false };
    if (!ep) {
      await disposeAgentFibers(agentId, { reason: 'no-endpoint' });
      return { airtlOk: false };
    }

    const serverMap = getOrCreateServerMap(agentId);

    // 1. Reconcile primary built-in `airtl` streamable-http MCP fiber
    const existingAirtl = serverMap.get(AIRTL_SERVER_NAME);
    const airtlHealthy = isFiberRecordHealthy(mcpClient, existingAirtl);
    const sameAirtlEndpoint = Boolean(
      airtlHealthy &&
      !forceResync &&
      existingAirtl.mcpBaseUrl === ep.mcpBaseUrl &&
      existingAirtl.bearerToken === ep.bearerToken &&
      (!ep.daemonPid || !existingAirtl.daemonPid || Number(existingAirtl.daemonPid) === Number(ep.daemonPid)) &&
      (!ep.startTicks || !existingAirtl.startTicks || String(existingAirtl.startTicks) === String(ep.startTicks)) &&
      (st.toolGroupMask === null || existingAirtl.toolGroupMask === st.toolGroupMask)
    );

    let airtlOk = sameAirtlEndpoint;
    if (sameAirtlEndpoint) {
      existingAirtl.mtimeMs = ep.mtimeMs;
      existingAirtl.endpointSnapshot = ep;
      resetHealthFailures(ep);
    } else {
      if (existingAirtl) {
        const disposeReason = forceResync
          ? 'force-resync'
          : (!airtlHealthy ? 'unhealthy-fiber' : 'endpoint-or-mask-changed');
        await disposeServerRecord(agentId, AIRTL_SERVER_NAME, existingAirtl, disposeReason);
        if (isStale()) return { airtlOk: false };
      }

      let airtlFiber = null;
      try {
        airtlFiber = agent.ctx.plugin(mcpClient, {
          transport: 'streamable-http',
          serverName: AIRTL_SERVER_NAME,
          url: `${ep.mcpBaseUrl.replace(/\/$/, '')}/mcp/${encodeURIComponent(agentId)}`,
          headers: { Authorization: `Bearer ${ep.bearerToken}` },
          toolCallTimeoutMs: 90000,
          failOnStartupError: true,
          reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 10000, maxAttempts: 100000 },
        });
      } catch (err) {
        warnLog(
          `[airtl:fact-mcp] failed to mount airtlFiber for agent ${agentId} (${ep.mcpBaseUrl}): ${err?.message || err}`,
          [ep.bearerToken],
        );
        return { airtlOk: false };
      }

      if (!airtlFiber) {
        warnLog(`[airtl:fact-mcp] agent.ctx.plugin returned empty airtlFiber for agent ${agentId} (${ep.mcpBaseUrl})`, [ep.bearerToken]);
        return { airtlOk: false };
      }

      if (isStale()) {
        try { await airtlFiber?.dispose?.(); } catch (_) {}
        return { airtlOk: false };
      }

      const airtlRec = {
        serverName: AIRTL_SERVER_NAME,
        fiber: airtlFiber,
        mcpBaseUrl: ep.mcpBaseUrl,
        bearerToken: ep.bearerToken,
        daemonPid: ep.daemonPid || 0,
        startTicks: ep.startTicks || 0,
        toolGroupMask: st.toolGroupMask,
        mtimeMs: ep.mtimeMs,
        endpointSnapshot: ep,
        ready: false,
      };
      getOrCreateServerMap(agentId).set(AIRTL_SERVER_NAME, airtlRec);

      try {
        await Promise.resolve(airtlFiber?.await?.());
        airtlOk = true;
        airtlRec.ready = true;
        resetHealthFailures(ep);
        warnLog(
          `[airtl:fact-mcp] mounted airtlFiber for agent ${agentId} -> ${ep.mcpBaseUrl} (mask=${st.toolGroupMask})`,
          [ep.bearerToken],
        );
      } catch (err) {
        warnLog(
          `[airtl:fact-mcp] airtlFiber startup failed for agent ${agentId} (${ep.mcpBaseUrl}): ${err?.message || err}; cleaning up for next tools.resolve retry`,
          [ep.bearerToken],
        );
        await disposeServerRecord(agentId, AIRTL_SERVER_NAME, airtlRec, 'startup-failed');
      }

      if (isStale()) {
        await disposeServerRecord(agentId, AIRTL_SERVER_NAME, airtlRec, 'stale-after-mount');
        return { airtlOk: false };
      }
    }

    // 2. Reconcile approved project-level custom MCP servers (`approvedProjectMcpServers`)
    const desiredCustom = new Map();
    const allowCustomMcps = Boolean(
      !st.rtlAnalysisActive &&
      ep.workspaceTrusted !== false &&
      ep.approvedProjectMcpServers &&
      typeof ep.approvedProjectMcpServers === 'object' &&
      !Array.isArray(ep.approvedProjectMcpServers)
    );

    if (allowCustomMcps) {
      const curMap = getOrCreateServerMap(agentId);
      for (const [rawName, rawCfg] of Object.entries(ep.approvedProjectMcpServers)) {
        const serverName = typeof rawName === 'string' ? rawName.trim() : '';
        if (!serverName || serverName.toLowerCase() === AIRTL_SERVER_NAME) continue;
        if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) continue;
        if (hasGlobalMcpToolCollision(serverName, agent, rootCtx, curMap.has(serverName))) continue;
        const startupTimeoutMs = Number.isInteger(rawCfg.startupTimeoutMs) && rawCfg.startupTimeoutMs > 0
          ? Math.min(rawCfg.startupTimeoutMs, DEFAULT_CUSTOM_STARTUP_TIMEOUT_MS)
          : DEFAULT_CUSTOM_STARTUP_TIMEOUT_MS;
        const pluginOpts = {
          ...rawCfg,
          serverName,
          failOnStartupError: false,
          startupTimeoutMs,
        };
        const configKey = JSON.stringify({
          pluginOpts,
          mcpBaseUrl: ep.mcpBaseUrl,
          daemonPid: ep.daemonPid || 0,
          startTicks: ep.startTicks || 0,
        });
        desiredCustom.set(serverName, { pluginOpts, configKey, startupTimeoutMs });
      }
    }

    const activeMap = agentFibers.get(agentId);
    if (activeMap) {
      for (const [srvName, rec] of [...activeMap.entries()]) {
        if (srvName === AIRTL_SERVER_NAME) continue;
        const wanted = desiredCustom.get(srvName);
        if (!wanted || !isFiberRecordHealthy(mcpClient, rec) || rec.configKey !== wanted.configKey) {
          await disposeServerRecord(agentId, srvName, rec);
          if (isStale()) return { airtlOk };
        }
      }
    }

    for (const [srvName, { pluginOpts, configKey, startupTimeoutMs }] of desiredCustom.entries()) {
      if (isStale()) return { airtlOk };
      const curMap = getOrCreateServerMap(agentId);
      if (curMap.has(srvName)) continue;

      let customFiber = null;
      try {
        customFiber = agent.ctx.plugin(mcpClient, pluginOpts);
      } catch (_) {
        continue;
      }
      if (!customFiber) continue;
      if (isStale()) {
        try { await customFiber?.dispose?.(); } catch (_) {}
        return { airtlOk };
      }

      const customRec = {
        serverName: srvName,
        fiber: customFiber,
        configKey,
        mcpBaseUrl: ep.mcpBaseUrl,
        daemonPid: ep.daemonPid || 0,
        startTicks: ep.startTicks || 0,
        endpointSnapshot: ep,
        ready: false,
      };
      curMap.set(srvName, customRec);

      const started = await awaitWithBoundedTimeout(customFiber?.await?.(), startupTimeoutMs + 500);
      if (started && !isStale()) {
        customRec.ready = true;
      } else {
        await disposeServerRecord(agentId, srvName, customRec);
      }
    }

    return { airtlOk };
  }

  async function sweepOfflineDaemonFibers() {
    if (hostDisposed || sweepInFlight || agentFibers.size === 0 || typeof probeDaemonHealth !== 'function') return;
    sweepInFlight = true;
    try {
      const daemonGroups = new Map();
      for (const [agentId, serverMap] of agentFibers.entries()) {
        for (const rec of serverMap.values()) {
          const ep = rec?.endpointSnapshot;
          if (!ep || ep.isExplicitOverride) continue;
          const dKey = daemonKeyOf(ep);
          if (!dKey) continue;
          let group = daemonGroups.get(dKey);
          if (!group) {
            group = { dKey, ep, agentIds: new Set() };
            daemonGroups.set(dKey, group);
          }
          group.agentIds.add(agentId);
        }
      }
      for (const { dKey, ep, agentIds } of daemonGroups.values()) {
        if (hostDisposed) break;
        const alive = await probeDaemonHealth(ep, { force: true });
        if (alive) {
          consecutiveHealthFailures.delete(dKey);
          continue;
        }
        const failures = (consecutiveHealthFailures.get(dKey) || 0) + 1;
        consecutiveHealthFailures.set(dKey, failures);
        warnLog(
          `[airtl:fact-mcp] health sweep probe failed (${failures}/${failureThreshold}) for ${ep.mcpBaseUrl} (pid=${ep.daemonPid || 0})`,
          [ep.bearerToken],
        );
        if (failures < failureThreshold) {
          continue;
        }
        const toDispose = [];
        for (const aid of agentIds) {
          const inStep = Boolean(typeof isAgentInActiveStep === 'function' && isAgentInActiveStep(aid));
          if (inStep) {
            warnLog(
              `[airtl:fact-mcp] deferring airtlFiber teardown for agent ${aid} while step is active (consecutiveHealthFailures=${failures}); marking pendingResync`,
              [ep.bearerToken],
            );
            try { onSweepDefer?.(aid, ep, failures); } catch (_) {}
          } else {
            toDispose.push(aid);
          }
        }
        if (toDispose.length > 0) {
          await Promise.allSettled(
            toDispose.map(aid => disposeAgentFibers(aid, { reason: `offline-after-${failures}-health-failures` })),
          );
        }
        if (toDispose.length === agentIds.size) {
          consecutiveHealthFailures.delete(dKey);
        }
      }
    } finally {
      sweepInFlight = false;
    }
  }

  function startPeriodicSweep() {
    if (sweepTimer || hostDisposed || !(sweepIntervalMs > 0)) return;
    sweepTimer = setInterval(() => {
      void sweepOfflineDaemonFibers().catch(() => {});
    }, sweepIntervalMs);
    sweepTimer.unref?.();
  }

  async function disposeAll() {
    hostDisposed = true;
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    consecutiveHealthFailures.clear();
    const allAgentIds = [...agentFibers.keys()];
    await Promise.allSettled(allAgentIds.map(aid => disposeAgentFibers(aid, { clearHistory: true, reason: 'plugin-dispose' })));
  }

  return {
    sweepIntervalMs,
    consecutiveFailuresToOffline: failureThreshold,
    reconcileAgentMcpFibers,
    hasReadyAirtlFiber,
    getAirtlEndpointSnapshot,
    resetHealthFailures,
    recordHealthFailure,
    getConsecutiveHealthFailures,
    disposeAgentFibers,
    sweepOfflineDaemonFibers,
    startPeriodicSweep,
    disposeAll,
  };
}
