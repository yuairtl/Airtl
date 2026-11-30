'use strict';
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { performance } = require('perf_hooks');
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
const wire = require('./wire');
const { RequestBudget, PROGRESS_TOTAL_BYTES } = require('./request-budget');
const STATIC_MANIFEST = require('./manifest.json');

const DEFAULT_REQUEST_TIMEOUT_MS = 50000;
const DEFAULT_IO_TIMEOUT_MS = 15000;
const DEFAULT_LONG_TASK_TIMEOUT_MS = 30 * 60 * 1000;
const SYNC_RESP_BUF_BYTES = 2 * 1024 * 1024;
const PROGRESS_SLOT_BYTES = PROGRESS_TOTAL_BYTES; // 4096 B: Lane 0 [0..2047] + Lane 1 [2048..4095]

const CHANNEL_REQ_RESP = 1;
const CHANNEL_STATE_PUSH = 2;
const CHANNEL_ASYNC_UPLINK = 3;
const FRAME_FLAG_FAST_LANE = 8;
const FRAME_FLAG_KEEPALIVE = 16;

const isGraphLoad = method => method === 'graphLoad' || method === 'graphLoadCheckpoint';
const TEST_GRAPH_HANDLE_METHODS = new Set(['_p0DesignStats', '_p0ClearSceneLru', '_testRetainContext']);

function parseLocatorTimeoutMs(args, spec, fallbackMs) {
  if (!spec || typeof spec !== 'object') return fallbackMs;
  try {
    const idx = Number.isInteger(spec.argIndex) ? spec.argIndex : 1;
    const padMs = Number.isFinite(spec.padMs) ? spec.padMs : 0;
    const minMs = Number.isFinite(spec.minTimeoutMs) ? spec.minTimeoutMs : 0;
    const loc = args && args[idx];
    if (loc && typeof loc === 'object') {
      if (Number.isFinite(loc.timeoutMs) && loc.timeoutMs > 0) {
        return Math.max(minMs, Math.trunc(loc.timeoutMs) + padMs);
      }
      const rawOpts = typeof loc.optionsJson === 'string' ? loc.optionsJson : '';
      if (rawOpts) {
        const parsed = JSON.parse(rawOpts);
        if (parsed && Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0) {
          return Math.max(minMs, Math.trunc(parsed.timeoutMs) + padMs);
        }
      }
    }
  } catch (_) {}
  return fallbackMs;
}

function createTraitResolver(customMetadata) {
  const baseRpc = (STATIC_MANIFEST && STATIC_MANIFEST.rpcTraits) || {};
  const customRpc = (customMetadata && customMetadata.rpcTraits) || {};
  const defaults = {
    lane: 'graph',
    fastLane: false,
    nonKilling: false,
    timeoutLabel: 'Task',
    timeoutErrorCode: 'AIRTL_TASK_TIMEOUT',
    ...(baseRpc.defaults || {}),
    ...(customRpc.defaults || {}),
  };
  const concurrentLanes = new Set(
    Array.isArray(customRpc.concurrentLanes)
      ? customRpc.concurrentLanes
      : (Array.isArray(baseRpc.concurrentLanes) ? baseRpc.concurrentLanes : ['control'])
  );
  const asyncWrappers = Array.isArray(customRpc.asyncWrappers)
    ? customRpc.asyncWrappers
    : (Array.isArray(baseRpc.asyncWrappers) ? baseRpc.asyncWrappers : []);
  const prefixes = Object.entries({
    ...(baseRpc.prefixes || {}),
    ...(customRpc.prefixes || {}),
  });
  const methods = {
    ...(baseRpc.methods || {}),
    ...(customRpc.methods || {}),
  };

  const basePush = (STATIC_MANIFEST && STATIC_MANIFEST.statePushTraits) || {};
  const customPush = (customMetadata && customMetadata.statePushTraits) || {};
  const ch2ReplayOrder = Array.isArray(customPush.ch2ReplayOrder)
    ? customPush.ch2ReplayOrder
    : (Array.isArray(basePush.ch2ReplayOrder) ? basePush.ch2ReplayOrder : []);
  const ch2ReplayOrderSet = new Set(ch2ReplayOrder);
  const setAccumulatorPushes = {
    ...(basePush.setAccumulatorPushes || {}),
    ...(customPush.setAccumulatorPushes || {}),
  };

  const cache = new Map();
  function traitOf(method) {
    const cached = cache.get(method);
    if (cached) return cached;
    const exact = Object.prototype.hasOwnProperty.call(methods, method) ? methods[method] : null;
    let prefixTrait = null;
    for (const [prefix, pTrait] of prefixes) {
      if (method.startsWith(prefix)) {
        prefixTrait = pTrait;
        break;
      }
    }
    const resolved = (!exact && !prefixTrait)
      ? defaults
      : { ...defaults, ...(prefixTrait || {}), ...(exact || {}) };
    if (cache.size < 512) cache.set(method, resolved);
    return resolved;
  }

  return {
    defaults,
    concurrentLanes,
    asyncWrappers,
    ch2ReplayOrder,
    ch2ReplayOrderSet,
    setAccumulatorPushes,
    traitOf,
    laneOf: method => traitOf(method).lane || defaults.lane,
    isFastLane: method => Boolean(traitOf(method).fastLane),
    isGraphHandleCall(method) {
      if (isGraphLoad(method)) return false;
      if (method.startsWith('graph') || TEST_GRAPH_HANDLE_METHODS.has(method)) return true;
      return Boolean(traitOf(method).graphHandleArg);
    },
  };
}

let sessionCounter = 0;

function isFile(filePath) {
  try { return !!filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile(); }
  catch (_) { return false; }
}

function resolveInprocAddonPath(loader, options = {}) {
  const candidates = [];
  const extPath = options && typeof options.extensionPath === 'string' && options.extensionPath
    ? path.resolve(options.extensionPath)
    : '';
  const loaderPath = loader ? path.resolve(loader) : '';
  const loaderDir = loaderPath ? path.dirname(loaderPath) : '';
  const normalizedLoader = loaderPath.replace(/\\/g, '/').toLowerCase();
  const normalizedSelf = __dirname.replace(/\\/g, '/').toLowerCase();
  const preferDebug = normalizedLoader.includes('/.debug/') ||
    normalizedLoader.includes('/build/debug/') ||
    normalizedSelf.includes('/.debug/');
  const repoRoot = path.resolve(__dirname, '..', '..', '..');

  const releaseCandidates = [
    extPath ? path.join(extPath, 'core', 'native-bridge', 'build', 'Release', 'airtl-inproc.node') : '',
    path.join(__dirname, 'build', 'Release', 'airtl-inproc.node'),
    loaderDir ? path.join(loaderDir, 'build', 'Release', 'airtl-inproc.node') : '',
    path.join(repoRoot, 'build', 'Release', 'airtl-inproc.node'),
  ].filter(Boolean);
  const debugCandidates = [
    extPath ? path.join(extPath, 'core', 'native-bridge', 'build', 'Debug', 'airtl-inproc.node') : '',
    path.join(__dirname, 'build', 'Debug', 'airtl-inproc.node'),
    loaderDir ? path.join(loaderDir, 'build', 'Debug', 'airtl-inproc.node') : '',
    path.join(repoRoot, 'build', 'Debug', 'airtl-inproc.node'),
  ].filter(Boolean);

  candidates.push(...(preferDebug ? [...debugCandidates, ...releaseCandidates] : [...releaseCandidates, ...debugCandidates]));
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }

  // Support versioned debug inproc addon names (`airtl-inproc_<hash>.node`) under .debug/extension.
  const debugDirs = [
    extPath ? path.join(extPath, 'core', 'native-bridge', 'build', 'Debug') : '',
    path.join(__dirname, 'build', 'Debug'),
    loaderDir ? path.join(loaderDir, 'build', 'Debug') : '',
  ].filter(Boolean);
  for (const dir of debugDirs) {
    try {
      const files = fs.readdirSync(dir)
        .filter(name => /^airtl-inproc(?:_[0-9a-f]+)?\.node$/i.test(name))
        .map(name => path.join(dir, name))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      if (files[0] && isFile(files[0])) return files[0];
    } catch (_) {}
  }
  return '';
}

function resolveDaemonBinary(loader, options = {}) {
  const binName = process.platform === 'win32' ? 'airtl-daemon.exe' : 'airtl-daemon';
  const candidates = [];
  if (options.daemonPath) candidates.push(path.resolve(options.daemonPath));
  if (process.env.AIRTL_DAEMON_PATH) candidates.push(path.resolve(process.env.AIRTL_DAEMON_PATH));

  const loaderPath = loader ? path.resolve(loader) : '';
  const loaderDir = loaderPath ? path.dirname(loaderPath) : '';
  const normalizedLoader = loaderPath.replace(/\\/g, '/').toLowerCase();
  const preferDebug = normalizedLoader.includes('/.debug/') || normalizedLoader.includes('/build/debug/');

  if (loaderPath && path.basename(loaderPath).toLowerCase() === binName) {
    candidates.push(loaderPath);
  }

  // Packaged VSIX and .debug/extension layouts place airtl-daemon(.exe) under
  // core/native-bridge/native/ (or build/{Debug,Release}/).
  candidates.push(path.join(__dirname, 'native', binName));
  if (preferDebug) {
    candidates.push(
      path.join(__dirname, 'build', 'Debug', binName),
      path.join(loaderDir, binName),
      path.join(loaderDir, 'native', binName),
      path.join(loaderDir, 'build', 'Debug', binName),
      path.join(__dirname, '..', '..', '..', 'build', 'Debug', binName),
      path.join(__dirname, 'build', 'Release', binName),
      path.join(__dirname, '..', '..', '..', 'build', 'Release', binName),
    );
  } else {
    candidates.push(
      path.join(__dirname, 'build', 'Release', binName),
      path.join(loaderDir, binName),
      path.join(loaderDir, 'native', binName),
      path.join(loaderDir, 'build', 'Release', binName),
      path.join(__dirname, '..', '..', '..', 'build', 'Release', binName),
      path.join(__dirname, 'build', 'Debug', binName),
      path.join(loaderDir, 'build', 'Debug', binName),
      path.join(__dirname, '..', '..', '..', 'build', 'Debug', binName),
    );
  }

  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  throw new Error(
    `Airtl native daemon binary (${binName}) not found. Checked: ${candidates.slice(0, 6).join(', ')}`
  );
}

// Dedicated worker_threads I/O transport for airtl-daemon(.exe).
// Speaks the 24-byte LE ShmFrameHeader over the authenticated NamedPipe/UDS
// control channel, writes Ch3 AIRTLIO1 progress frames into independent 2 KB
// Lane-0 (offset 0) and Lane-1 (offset 2048) SharedArrayBuffer slots, wakes
// synchronous Atomics.wait callers via Atomics.notify, and multiplexes Ch1
// async replies by requestId without head-of-line blocking.
const IO_WORKER_SOURCE = `'use strict';
const { parentPort, workerData } = require('worker_threads');
const { spawn } = require('child_process');
const net = require('net');

const FRAME_HEADER_BYTES = 24;
const ASYNC_UPLINK_BASE = 0x80000000;
const CH_REQ_RESP = 1;
const CH_ASYNC_UPLINK = 3;
const FRAME_FLAG_FAST_LANE = 8;
const FRAME_FLAG_KEEPALIVE = 16;
const LANE_BYTES = 2048;
const LANE_HEADER_BYTES = 16;
const LANE_PAYLOAD_MAX = LANE_BYTES - LANE_HEADER_BYTES;

const stateCtl = new Int32Array(workerData.stateCtlBuf);
const syncCtl = new Int32Array(workerData.syncCtlBuf);
const syncResp = new Uint8Array(workerData.syncRespBuf);
const asyncNotify = new Int32Array(workerData.asyncNotifyBuf);
const progressLanes = [
  {
    hdr: new Int32Array(workerData.progressSlotBuf, 0, 4),
    data: new Uint8Array(workerData.progressSlotBuf, LANE_HEADER_BYTES, LANE_PAYLOAD_MAX),
  },
  {
    hdr: new Int32Array(workerData.progressSlotBuf, LANE_BYTES, 4),
    data: new Uint8Array(workerData.progressSlotBuf, LANE_BYTES + LANE_HEADER_BYTES, LANE_PAYLOAD_MAX),
  },
];
const syncPort = workerData.syncPort;
const asyncPort = workerData.asyncPort;

let child = null;
let socket = null;
let dead = false;
let ready = false;
let activeSyncId = 0;
let stderrTail = '';
let stdoutBuf = '';
const outboundQueue = [];

// Framed byte accumulator using a compact cursor to avoid quadratic copies.
let rxBuf = Buffer.alloc(0);
let rxOff = 0;

function fnv1a32(buf) {
  let h = 2166136261;
  for (let i = 0; i < buf.length; i++) h = Math.imul(h ^ buf[i], 16777619) >>> 0;
  return h;
}

function encodeFrame(requestId, channel, flags, payloadBytes) {
  const payload = payloadBytes ? Buffer.from(payloadBytes.buffer, payloadBytes.byteOffset, payloadBytes.byteLength) : Buffer.alloc(0);
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
  frame.writeUInt32LE(0, 0);
  frame.writeUInt32LE(payload.length >>> 0, 4);
  frame.writeUInt32LE(requestId >>> 0, 8);
  frame.writeUInt16LE(channel & 0xffff, 12);
  frame.writeUInt16LE(flags & 0xffff, 14);
  frame.writeUInt32LE(payload.length ? fnv1a32(payload) : 0, 16);
  frame.writeUInt32LE(0, 20);
  if (payload.length) payload.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

function writeProgressSlot(payload, flags) {
  if (!payload || payload.length <= 0 || payload.length > LANE_PAYLOAD_MAX) return;
  const laneIdx = (flags & FRAME_FLAG_FAST_LANE) ? 1 : 0;
  const slot = progressLanes[laneIdx];
  const seq = Atomics.load(slot.hdr, 0);
  Atomics.store(slot.hdr, 0, seq + 1);
  slot.data.set(payload, 0);
  Atomics.store(slot.hdr, 1, payload.length);
  Atomics.store(slot.hdr, 2, laneIdx);
  Atomics.store(slot.hdr, 0, seq + 2);
}

function isProgressFrame(payload) {
  return payload.length >= 16 &&
    payload[0] === 0x41 && payload[1] === 0x49 && payload[2] === 0x52 && payload[3] === 0x54 &&
    payload[4] === 0x4c && payload[5] === 0x49 && payload[6] === 0x4f && payload[7] === 0x31;
}

function failAll(reason) {
  if (dead) return;
  dead = true;
  Atomics.store(stateCtl, 2, 0);
  Atomics.store(stateCtl, 0, 2);
  Atomics.notify(stateCtl, 0);
  if (activeSyncId !== 0 || Atomics.load(syncCtl, 0) === 1 || Atomics.load(syncCtl, 0) === 2) {
    activeSyncId = 0;
    Atomics.store(syncCtl, 0, 3);
    Atomics.notify(syncCtl, 0);
  }
  const msg = reason || (stderrTail ? 'airtl-daemon exited: ' + stderrTail.trim() : 'airtl-daemon terminated');
  try {
    asyncPort.postMessage({ type: 'dead', reason: msg });
    Atomics.add(asyncNotify, 0, 1);
    Atomics.notify(asyncNotify, 0);
  } catch (_) {}
  try { parentPort.postMessage({ type: 'dead', reason: msg }); } catch (_) {}
  if (socket) { try { socket.destroy(); } catch (_) {} socket = null; }
  if (child && child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch (_) {}
  }
}

function handleFrame(requestId, channel, flags, payload) {
  if ((flags & FRAME_FLAG_KEEPALIVE) !== 0) {
    parentPort.postMessage({ type: 'event', requestId: requestId >>> 0, flags, payload: new Uint8Array(0) });
    return;
  }
  if (channel === CH_ASYNC_UPLINK || requestId >= ASYNC_UPLINK_BASE) {
    if (isProgressFrame(payload)) {
      writeProgressSlot(payload, flags);
      return;
    }
    const copy = new Uint8Array(payload.length);
    copy.set(payload);
    parentPort.postMessage({ type: 'event', requestId, flags, payload: copy }, [copy.buffer]);
    return;
  }
  if (channel === CH_REQ_RESP && activeSyncId !== 0 && (requestId >>> 0) === (activeSyncId >>> 0)) {
    activeSyncId = 0;
    if (payload.length <= syncResp.length) {
      syncResp.set(payload, 0);
      Atomics.store(syncCtl, 2, payload.length);
    } else {
      const copy = new Uint8Array(payload.length);
      copy.set(payload);
      syncPort.postMessage({ id: requestId >>> 0, flags, payload: copy }, [copy.buffer]);
      Atomics.store(syncCtl, 2, -1);
    }
    Atomics.store(syncCtl, 3, flags);
    Atomics.store(syncCtl, 0, 2);
    Atomics.notify(syncCtl, 0);
    return;
  }
  if (channel === CH_REQ_RESP) {
    const copy = new Uint8Array(payload.length);
    copy.set(payload);
    asyncPort.postMessage({ type: 'response', id: requestId >>> 0, flags, payload: copy }, [copy.buffer]);
    Atomics.add(asyncNotify, 0, 1);
    Atomics.notify(asyncNotify, 0);
  }
}

function onSocketData(chunk) {
  if (rxOff >= rxBuf.length) {
    rxBuf = chunk;
    rxOff = 0;
  } else {
    rxBuf = Buffer.concat([rxOff > 0 ? rxBuf.subarray(rxOff) : rxBuf, chunk]);
    rxOff = 0;
  }
  while (rxBuf.length - rxOff >= FRAME_HEADER_BYTES) {
    const byteLen = rxBuf.readUInt32LE(rxOff + 4);
    const total = FRAME_HEADER_BYTES + byteLen;
    if (rxBuf.length - rxOff < total) break;
    const requestId = rxBuf.readUInt32LE(rxOff + 8);
    const channel = rxBuf.readUInt16LE(rxOff + 12);
    const flags = rxBuf.readUInt16LE(rxOff + 14);
    const payload = rxBuf.subarray(rxOff + FRAME_HEADER_BYTES, rxOff + total);
    rxOff += total;
    handleFrame(requestId, channel, flags, payload);
  }
  if (rxOff > 0) {
    if (rxOff >= rxBuf.length) {
      rxBuf = Buffer.alloc(0);
      rxOff = 0;
    } else if (rxOff > 65536) {
      rxBuf = Buffer.from(rxBuf.subarray(rxOff));
      rxOff = 0;
    }
  }
}

function sendRaw(frame) {
  if (dead) return false;
  if (socket && ready && !socket.destroyed) {
    socket.write(frame);
    return true;
  }
  outboundQueue.push(frame);
  return true;
}

function connectPipe(endpoint) {
  if (dead) return;
  const conn = net.createConnection(endpoint.pipePath);
  socket = conn;
  conn.on('connect', () => {
    if (dead) { conn.destroy(); return; }
    ready = true;
    Atomics.store(stateCtl, 1, (endpoint.pid || (child && child.pid) || 0) | 0);
    Atomics.store(stateCtl, 2, 1);
    Atomics.store(stateCtl, 0, 1);
    Atomics.notify(stateCtl, 0);
    while (outboundQueue.length && !conn.destroyed) conn.write(outboundQueue.shift());
    parentPort.postMessage({ type: 'ready', endpoint });
  });
  conn.on('data', onSocketData);
  conn.on('error', err => failAll('Daemon IPC pipe error: ' + err.message));
  conn.on('close', () => failAll('Daemon IPC pipe closed'));
}

function reapAndExit(signal, killDelayMs, exitDeadlineMs) {
  dead = true;
  if (socket) { try { socket.destroy(); } catch (_) {} socket = null; }
  if (child && child.exitCode === null && child.signalCode === null) {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      process.exit(0);
    };
    child.once('exit', done);
    try { child.kill(signal); } catch (_) { done(); return; }
    if (killDelayMs > 0 && signal !== 'SIGKILL') {
      setTimeout(() => {
        if (!finished && child && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch (_) {}
        }
      }, killDelayMs).unref();
    }
    setTimeout(done, exitDeadlineMs).unref();
    return;
  }
  process.exit(0);
}

parentPort.on('message', msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'sync') {
    if (dead) {
      Atomics.store(syncCtl, 0, 3);
      Atomics.notify(syncCtl, 0);
      return;
    }
    activeSyncId = msg.id >>> 0;
    sendRaw(encodeFrame(msg.id, msg.channel || CH_REQ_RESP, msg.flags || 0, msg.payload));
    return;
  }
  if (msg.type === 'async') {
    if (dead) {
      try {
        asyncPort.postMessage({ type: 'dead', reason: 'Daemon IPC closed before dispatch' });
        Atomics.add(asyncNotify, 0, 1);
        Atomics.notify(asyncNotify, 0);
      } catch (_) {}
      return;
    }
    sendRaw(encodeFrame(msg.id, msg.channel || CH_REQ_RESP, msg.flags || 0, msg.payload));
    return;
  }
  if (msg.type === 'push') {
    if (!dead) sendRaw(encodeFrame(msg.id || 0, msg.channel || 2, msg.flags || 0, msg.payload));
    return;
  }
  if (msg.type === 'kill') {
    reapAndExit('SIGKILL', 0, 180);
    return;
  }
  if (msg.type === 'shutdown') {
    try {
      if (socket && !socket.destroyed && msg.payload) {
        socket.write(encodeFrame(msg.id || 0, CH_REQ_RESP, 0, msg.payload));
      }
    } catch (_) {}
    reapAndExit('SIGTERM', 60, 200);
  }
});

const args = ['--parent-pid', String(workerData.parentPid), '--pool-mb', String(workerData.poolMb || 16)];
const env = { ...process.env };
delete env.VSCODE_INSPECTOR_OPTIONS;
delete env.NODE_OPTIONS;

child = spawn(workerData.daemonPath, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
if (child.pid) Atomics.store(stateCtl, 1, child.pid | 0);
child.on('error', err => failAll('Failed to spawn airtl-daemon: ' + err.message));
child.on('exit', (code, signal) => {
  Atomics.store(stateCtl, 3, code === null ? -1 : (code | 0));
  failAll('airtl-daemon exited (code=' + code + ', signal=' + signal + ')' + (stderrTail ? ': ' + stderrTail.trim() : ''));
});
child.stderr.on('data', chunk => {
  stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
});
child.stdout.on('data', chunk => {
  if (ready || dead) return;
  stdoutBuf += chunk.toString('utf8');
  let nl;
  while ((nl = stdoutBuf.indexOf('\\n')) >= 0) {
    const line = stdoutBuf.slice(0, nl).trim();
    stdoutBuf = stdoutBuf.slice(nl + 1);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.ready && parsed.endpoint && parsed.endpoint.pipePath) {
        connectPipe(parsed.endpoint);
        return;
      }
    } catch (_) {}
  }
});
`;

// Keep the existing synchronous and asynchronous extension contract and native
// graph cache in one persistent native airtl-daemon(.exe) child process.
// Host <-> Daemon IPC uses a worker_threads I/O client speaking the 24-byte
// multiplexed Ch1/Ch2/Ch3 protocol over the authenticated NamedPipe/UDS channel,
// with SharedArrayBuffer + Atomics.wait/notify for legacy synchronous calls and
// independent 2 KB Lane-0 / Lane-1 shared-memory progress slots.
function create(loaderOrOptions = {}, maybeOptions = {}) {
  let loader = '';
  let options = maybeOptions || {};
  if (loaderOrOptions && typeof loaderOrOptions === 'object') {
    options = loaderOrOptions;
    loader = typeof options.loader === 'string' ? path.resolve(options.loader) : '';
  } else {
    loader = loaderOrOptions ? path.resolve(loaderOrOptions) : '';
  }
  const daemonPath = resolveDaemonBinary(loader, options);
  const requestTimeoutMs = options.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;
  const ioTimeoutMs = options.ioTimeoutMs || DEFAULT_IO_TIMEOUT_MS;
  const aiInvokeTimeoutMs = options.aiInvokeTimeoutMs || DEFAULT_LONG_TASK_TIMEOUT_MS;
  const defaultTaskTimeoutMs = aiInvokeTimeoutMs;
  const startupTimeoutMs = options.startupTimeoutMs || 15000;
  const poolMb = options.poolMb || 16;
  const traits = createTraitResolver(options.metadata);
  const { traitOf, laneOf, isFastLane, isGraphHandleCall } = traits;
  const timeoutContexts = {
    requestTimeoutMs,
    ioTimeoutMs,
    aiInvokeTimeoutMs,
    startupTimeoutMs,
  };

  function resolveNonKillingTimeoutMs(trait, args) {
    const baseMs = Number.isFinite(timeoutContexts[trait.timeoutMsKey])
      ? timeoutContexts[trait.timeoutMsKey]
      : requestTimeoutMs;
    if (trait.timeoutFromLocatorJson) {
      return parseLocatorTimeoutMs(args, trait.timeoutFromLocatorJson, baseMs);
    }
    const padMs = Number.isFinite(trait.timeoutPadMs) ? trait.timeoutPadMs : 0;
    const minMs = Number.isFinite(trait.minTimeoutMs) ? trait.minTimeoutMs : 0;
    return Math.max(baseMs + padMs, minMs);
  }

  let worker = null;
  let workerGen = 0;
  let replayedWorkerGen = 0;
  let replayCompletedGen = 0;
  let replayPromise = null;
  let replayPromiseGen = 0;
  let stateCtl = null;
  let syncCtl = null;
  let syncResp = null;
  let asyncNotify = null;
  let progressSlotBuf = null;
  let syncPort = null;
  let asyncPort = null;
  let daemonPid = 0;
  let daemonEndpoint = null;
  let sessionId = null;
  let lastDeadReason = '';

  let stopped = false;
  let failed = false;
  let sequence = 0;
  let nextHandle = 1;
  let metadata = options.metadata || null;
  let bootstrap = null;
  let watchTimer = null;
  let startupTimer = null;
  let cancelStartupWait = null;

  // Durable Channel 2 state pushes and stateful RPCs replayed automatically on daemon start/restart.
  const replayCh2Pushes = new Map(); // kind -> latest payload
  const replayAccumulatorSets = new Map(); // kind -> Set<item>
  const replayRpcState = new Map(); // replayGroup -> bucket

  const handles = new Map();
  const reverse = new Map();

  function translateGraphHandleFields(trait, args) {
    if (!trait || !Array.isArray(args)) return args;
    const fields = Array.isArray(trait.graphHandleFields)
      ? trait.graphHandleFields
      : (typeof trait.graphHandleField === 'string' && trait.graphHandleField ? [trait.graphHandleField] : null);
    if (!fields || fields.length === 0) return args;
    const argIndex = Number.isInteger(trait.graphHandleArgIndex) ? trait.graphHandleArgIndex : 0;
    const obj = args[argIndex];
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return args;

    let clonedObj = null;
    for (const field of fields) {
      if (typeof field !== 'string' || !field) continue;
      if (!Object.prototype.hasOwnProperty.call(obj, field)) continue;
      const rawHandle = obj[field];
      if (rawHandle === undefined || rawHandle === null) continue;
      if (typeof rawHandle !== 'number' || !Number.isFinite(rawHandle)) continue;
      if (rawHandle < 0) continue;
      const entry = handles.get(rawHandle);
      if (entry) {
        if (entry.native !== rawHandle) {
          if (!clonedObj) clonedObj = { ...obj };
          clonedObj[field] = entry.native;
        }
      } else {
        if (trait.graphHandleFieldRequired) {
          throw new Error('Airtl graph handle is stale or already released');
        }
        if (!clonedObj) clonedObj = { ...obj };
        delete clonedObj[field];
      }
    }
    if (!clonedObj) return args;
    const nextArgs = args.slice();
    nextArgs[argIndex] = clonedObj;
    return nextArgs;
  }
  const workflows = new AsyncLocalStorage();
  const daemonEventListeners = new Set();
  const asyncQueue = [];
  const inflight = new Map(); // requestId -> job

  const transportStats = {
    asyncRequests: 0,
    synchronousRequests: 0,
    synchronousDrains: 0,
    cancelledQueuedRequests: 0,
    cancelledRunningRequests: 0,
  };

  const remaining = workflow =>
    workflow ? workflow.limit - (performance.now() - workflow.started - workflow.ioMs) : requestTimeoutMs;

  function currentPid() {
    if (daemonPid > 0) return daemonPid;
    if (stateCtl) {
      const p = Atomics.load(stateCtl, 1);
      if (p > 0) return p;
    }
    return 0;
  }

  function alive() {
    if (!worker || !stateCtl) return false;
    const st = Atomics.load(stateCtl, 0);
    if (st === 2) return false;
    if (st === 1 && Atomics.load(stateCtl, 2) === 0) return false;
    const pid = currentPid();
    if (!pid) return st === 0;
    try {
      process.kill(pid, 0);
      return true;
    } catch (_) {
      return false;
    }
  }

  function updateWorkerRef() {
    if (!worker) return;
    if (inflight.size > 0 || asyncQueue.length > 0 || bootstrap) {
      worker.ref();
      if (asyncPort && typeof asyncPort.ref === 'function') asyncPort.ref();
    } else {
      worker.unref();
      if (asyncPort && typeof asyncPort.unref === 'function') asyncPort.unref();
    }
  }

  function stopWatchdog() {
    if (watchTimer) {
      clearTimeout(watchTimer);
      watchTimer = null;
    }
  }

  function scheduleWatchdog() {
    if (watchTimer || inflight.size === 0) return;
    watchTimer = setTimeout(watchInflightAsync, 25);
    if (typeof watchTimer.unref === 'function') watchTimer.unref();
  }

  function recordReplayRpc(method, args, skipRecord = false, resultValue = undefined) {
    if (skipRecord) return;
    const trait = traitOf(method);
    const group = trait.replayGroup;
    const mode = trait.replayMode;
    if (!group || !mode) return;
    if (trait.replayOnlyWhenOk && resultValue && typeof resultValue === 'object' && resultValue.ok === false) {
      return;
    }

    if (mode === 'clearGroup') {
      replayRpcState.delete(group);
      return;
    }

    if (mode === 'keyedDelete') {
      const keyIdx = Number.isInteger(trait.replayKeyArgIndex) ? trait.replayKeyArgIndex : 0;
      if (args && typeof args[keyIdx] === 'string') {
        const bucket = replayRpcState.get(group);
        if (bucket && bucket.keyedMap) bucket.keyedMap.delete(args[keyIdx]);
      }
      return;
    }

    const entryMeta = {
      phase: trait.replayPhase || 'postPush',
      order: Number.isFinite(trait.replayOrder) ? trait.replayOrder : 100,
      bestEffort: Boolean(trait.replayBestEffort),
      asyncOnly: Boolean(trait.replayAsyncOnly),
      mode,
    };

    if (mode === 'latestCall') {
      replayRpcState.set(group, {
        ...entryMeta,
        single: { method, args: Array.isArray(args) ? args.slice() : [] },
      });
      return;
    }

    if (mode === 'latestObjectArg') {
      const src = args && args[0];
      if (!src || typeof src !== 'object') return;
      let clonedObj;
      if (Array.isArray(trait.replayFields) && trait.replayFields.length > 0) {
        clonedObj = {};
        for (const field of trait.replayFields) {
          const val = src[field];
          clonedObj[field] = Array.isArray(val) ? val.slice() : (val || '');
        }
      } else {
        clonedObj = { ...src };
      }
      replayRpcState.set(group, {
        ...entryMeta,
        single: { method, args: [clonedObj] },
      });
      return;
    }

    if (mode === 'keyedSet') {
      const keyIdx = Number.isInteger(trait.replayKeyArgIndex) ? trait.replayKeyArgIndex : 0;
      const key = args && typeof args[keyIdx] === 'string' ? args[keyIdx] : '';
      if (!key) return;
      let bucket = replayRpcState.get(group);
      if (!bucket || !bucket.keyedMap) {
        bucket = { ...entryMeta, keyedMap: new Map() };
        replayRpcState.set(group, bucket);
      }
      bucket.keyedMap.set(key, { method, args: args.slice() });
      return;
    }

    if (mode === 'latestNonEmptyArgs') {
      if (!Array.isArray(args) || args.length === 0) return;
      replayRpcState.set(group, {
        ...entryMeta,
        single: { method, args: args.slice() },
      });
    }
  }

  function collectReplayRpcs(phase) {
    const buckets = [];
    for (const bucket of replayRpcState.values()) {
      if (bucket.phase === phase) buckets.push(bucket);
    }
    buckets.sort((a, b) => a.order - b.order);
    const calls = [];
    for (const bucket of buckets) {
      if (bucket.single) {
        calls.push({
          method: bucket.single.method,
          args: bucket.single.args,
          bestEffort: bucket.bestEffort,
          asyncOnly: bucket.asyncOnly,
        });
      } else if (bucket.keyedMap) {
        for (const item of bucket.keyedMap.values()) {
          calls.push({
            method: item.method,
            args: item.args,
            bestEffort: bucket.bestEffort,
            asyncOnly: bucket.asyncOnly,
          });
        }
      }
    }
    return calls;
  }

  function sendCh2Frame(kind, payload) {
    if (stopped || !worker || !alive() || failed) return false;
    const id = ++sequence;
    const body = Buffer.from(JSON.stringify({ kind: String(kind || 'PushState'), payload: payload === undefined ? null : payload }), 'utf8');
    const bytes = new Uint8Array(body.length);
    bytes.set(body);
    worker.postMessage({ type: 'push', id, channel: CHANNEL_STATE_PUSH, flags: 0, payload: bytes }, [bytes.buffer]);
    return true;
  }

  function replayCh2PushesNow() {
    for (const kind of traits.ch2ReplayOrder) {
      if (replayCh2Pushes.has(kind)) {
        sendCh2Frame(kind, replayCh2Pushes.get(kind));
      }
    }
    for (const [kind, payload] of replayCh2Pushes.entries()) {
      if (traits.ch2ReplayOrderSet.has(kind) || Object.prototype.hasOwnProperty.call(traits.setAccumulatorPushes, kind)) {
        continue;
      }
      sendCh2Frame(kind, payload);
    }
    for (const [kind, accSpec] of Object.entries(traits.setAccumulatorPushes)) {
      const set = replayAccumulatorSets.get(kind);
      if (set && set.size > 0) {
        const itemsField = accSpec.itemsField || 'items';
        const activeFlagField = accSpec.activeFlagField || 'active';
        sendCh2Frame(kind, { [itemsField]: [...set], [activeFlagField]: true });
      }
    }
  }

  function replayStateSync() {
    if (replayCompletedGen === workerGen) return;
    const gen = workerGen;
    replayedWorkerGen = gen;
    for (const item of collectReplayRpcs('prePush')) {
      if (item.asyncOnly) {
        void dispatch(item.method, item.args, undefined, true, { skipReplayRecord: true }).catch(() => {});
      } else if (item.bestEffort) {
        try {
          const replayArgs = translateGraphHandleFields(traitOf(item.method), item.args);
          exchange(item.method, replayArgs, requestTimeoutMs, true);
        } catch (_) {}
      } else {
        const replayArgs = translateGraphHandleFields(traitOf(item.method), item.args);
        exchange(item.method, replayArgs, requestTimeoutMs, true);
      }
    }
    replayCh2PushesNow();
    for (const item of collectReplayRpcs('postPush')) {
      if (item.asyncOnly) {
        void dispatch(item.method, item.args, undefined, true, { skipReplayRecord: true }).catch(() => {});
      } else if (item.bestEffort) {
        try {
          const replayArgs = translateGraphHandleFields(traitOf(item.method), item.args);
          exchange(item.method, replayArgs, requestTimeoutMs, true);
        } catch (_) {}
      } else {
        const replayArgs = translateGraphHandleFields(traitOf(item.method), item.args);
        exchange(item.method, replayArgs, requestTimeoutMs, true);
      }
    }
    if (workerGen === gen) replayCompletedGen = gen;
  }

  async function replayStateAsync() {
    if (replayCompletedGen === workerGen) return;
    const gen = workerGen;
    if (replayPromise && replayPromiseGen === gen) return replayPromise;
    replayedWorkerGen = gen;
    let run;
    run = (async () => {
      try {
        for (const item of collectReplayRpcs('prePush')) {
          const p = dispatch(item.method, item.args, undefined, true, { skipReplayRecord: true });
          await (item.bestEffort ? p.catch(() => {}) : p);
        }
        replayCh2PushesNow();
        for (const item of collectReplayRpcs('postPush')) {
          const p = dispatch(item.method, item.args, undefined, true, { skipReplayRecord: true });
          await (item.bestEffort ? p.catch(() => {}) : p);
        }
        if (workerGen === gen) replayCompletedGen = gen;
      } catch (err) {
        if (replayedWorkerGen === gen && replayCompletedGen !== gen) replayedWorkerGen = 0;
        throw err;
      }
    })().finally(() => {
      if (replayPromise === run) {
        replayPromise = null;
        replayPromiseGen = 0;
      }
    });
    replayPromise = run;
    replayPromiseGen = gen;
    return run;
  }

  function cleanup(reason, graceful = false, fromProcessExit = false) {
    const pid = currentPid();
    const closed = reason || new Error('Airtl runtime closed or changed');
    closed.code = 'AIRTL_NATIVE_PROCESS_FAILED';
    stopWatchdog();
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (cancelStartupWait) {
      const cancelWait = cancelStartupWait;
      cancelStartupWait = null;
      cancelWait(closed);
    }
    const activeJobs = [...inflight.values()];
    inflight.clear();
    for (const job of activeJobs) {
      if (!job.cancelled) job.reject(closed);
    }
    for (const job of asyncQueue.splice(0)) job.reject(closed);
    if (syncPort) { try { syncPort.close(); } catch (_) {} syncPort = null; }
    if (asyncPort) { try { asyncPort.close(); } catch (_) {} asyncPort = null; }
    if (worker) {
      const w = worker;
      worker = null;
      if (fromProcessExit) {
        try { w.terminate().catch(() => {}); } catch (_) {}
      } else if (graceful) {
        try { w.unref(); } catch (_) {}
        const t = setTimeout(() => { try { w.terminate().catch(() => {}); } catch (_) {} }, 250);
        t.unref?.();
      } else {
        // Ask worker to SIGKILL & reap the child cleanly (prevents Linux zombies)
        // before terminating the worker thread.
        let signaled = false;
        try {
          w.postMessage({ type: 'kill' });
          w.unref();
          signaled = true;
        } catch (_) {}
        if (signaled) {
          const t = setTimeout(() => {
            if (pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
            try { w.terminate().catch(() => {}); } catch (_) {}
          }, 220);
          t.unref?.();
        } else {
          if (pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
          try { w.terminate().catch(() => {}); } catch (_) {}
        }
      }
    } else if (!graceful && pid > 0) {
      try { process.kill(pid, 'SIGKILL'); } catch (_) {}
    }
    if (fromProcessExit && !graceful && pid > 0) {
      try { process.kill(pid, 'SIGKILL'); } catch (_) {}
    }
    daemonPid = 0;
    daemonEndpoint = null;
    sessionId = null;
    stateCtl = null;
    syncCtl = null;
    syncResp = null;
    asyncNotify = null;
    progressSlotBuf = null;
  }

  function failure(reason, details) {
    const error = new Error(
      'Airtl 原生解析进程异常退出或超时，操作已中止。重新读取工程可重试。' + (reason ? ' ' + reason : '')
    );
    error.code = 'AIRTL_NATIVE_PROCESS_FAILED';
    if (details) Object.assign(error, { ...details, message: error.message });
    failed = true;
    handles.clear();
    reverse.clear();
    cleanup(error);
    return error;
  }

  function remoteError(err) {
    const Ctor = err.code === 'ERR_RTL_TYPE' ? TypeError
      : err.code === 'ERR_RTL_RANGE' ? RangeError
        : err.code === 'ERR_RTL_SYNTAX' ? SyntaxError : Error;
    const e = new Ctor(err.message);
    e.code = err.code;
    e.diagnostics = err.diagnostics;
    if (err.stage !== undefined) e.stage = err.stage;
    return e;
  }

  function checkBudget(budget, force = false) {
    if (!budget) return;
    const issue = budget.check(force);
    if (issue) throw failure(issue.message, issue);
  }

  function dispatchDaemonEvent(msg) {
    if ((msg.flags & FRAME_FLAG_KEEPALIVE) !== 0) {
      const job = inflight.get(msg.requestId >>> 0);
      if (job && job.nonKilling && !job.cancelled) {
        job.deadline = Date.now() + (job.taskTimeoutMs || defaultTaskTimeoutMs);
      }
      return;
    }
    if (!daemonEventListeners.size) return;
    let parsed;
    try {
      const text = Buffer.from(msg.payload.buffer, msg.payload.byteOffset, msg.payload.byteLength).toString('utf8');
      parsed = JSON.parse(text);
    } catch (_) {
      parsed = { raw: msg.payload };
    }
    const meta = { requestId: msg.requestId, flags: msg.flags };
    for (const listener of [...daemonEventListeners]) {
      try { listener(parsed, meta); } catch (_) {}
    }
  }

  function spawnIoWorker() {
    const stateCtlBuf = new SharedArrayBuffer(16);
    const syncCtlBuf = new SharedArrayBuffer(16);
    const syncRespBuf = new SharedArrayBuffer(SYNC_RESP_BUF_BYTES);
    const asyncNotifyBuf = new SharedArrayBuffer(8);
    progressSlotBuf = new SharedArrayBuffer(PROGRESS_SLOT_BYTES);

    stateCtl = new Int32Array(stateCtlBuf);
    syncCtl = new Int32Array(syncCtlBuf);
    syncResp = new Uint8Array(syncRespBuf);
    asyncNotify = new Int32Array(asyncNotifyBuf);

    const syncCh = new MessageChannel();
    const asyncCh = new MessageChannel();
    syncPort = syncCh.port1;
    asyncPort = asyncCh.port1;
    if (typeof syncPort.unref === 'function') syncPort.unref();

    lastDeadReason = '';
    daemonPid = 0;
    daemonEndpoint = null;
    ++workerGen;

    worker = new Worker(IO_WORKER_SOURCE, {
      eval: true,
      workerData: {
        daemonPath,
        parentPid: process.pid,
        poolMb,
        stateCtlBuf,
        syncCtlBuf,
        syncRespBuf,
        asyncNotifyBuf,
        progressSlotBuf,
        syncPort: syncCh.port2,
        asyncPort: asyncCh.port2,
      },
      transferList: [syncCh.port2, asyncCh.port2],
    });

    const w = worker;
    const pAsync = asyncPort;
    w.on('message', msg => {
      if (w !== worker || !msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        daemonEndpoint = msg.endpoint || null;
        if (msg.endpoint && msg.endpoint.pid) daemonPid = msg.endpoint.pid;
        if (!sessionId && daemonPid) sessionId = `daemon-${daemonPid}-${++sessionCounter}`;
      } else if (msg.type === 'event') {
        dispatchDaemonEvent(msg);
      } else if (msg.type === 'dead') {
        lastDeadReason = msg.reason || 'airtl-daemon terminated';
      }
    });
    w.on('error', err => {
      if (w !== worker) return;
      lastDeadReason = err ? err.message : 'Worker thread error';
      if (stateCtl) {
        Atomics.store(stateCtl, 0, 2);
        Atomics.notify(stateCtl, 0);
      }
    });
    w.on('exit', code => {
      if (w !== worker) return;
      if (stateCtl && Atomics.load(stateCtl, 0) !== 2) {
        Atomics.store(stateCtl, 0, 2);
        Atomics.notify(stateCtl, 0);
      }
      if (inflight.size > 0 || asyncQueue.length > 0) {
        if (!failed) failure(lastDeadReason || `Daemon I/O worker exited (${code})`);
      }
    });

    pAsync.on('message', msg => {
      if (pAsync !== asyncPort) return;
      handleAsyncMessage(msg);
    });
    updateWorkerRef();
  }

  function decodeResponsePayload(bytes) {
    const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
    return wire.unpack(text);
  }

  function settleInflightJob(msg) {
    if (msg.type === 'dead') {
      if (inflight.size > 0 || asyncQueue.length > 0) {
        failure(msg.reason || 'Async daemon termination');
      } else if (!stopped && !failed) {
        lastDeadReason = msg.reason || 'airtl-daemon terminated';
      }
      updateWorkerRef();
      return;
    }
    const reqId = (msg.id >>> 0);
    const job = inflight.get(reqId);
    if (!job) {
      // Late response for a non-killing timed-out request; safely ignore.
      return;
    }
    inflight.delete(reqId);
    if (inflight.size === 0) stopWatchdog();
    try {
      const result = decodeResponsePayload(msg.payload);
      if ((result.id >>> 0) !== (job.id >>> 0)) throw failure('Async response sequence mismatch');
      if (!job.nonKilling) {
        job.budget.finish(result.runtimeProgress);
        if (job.workflow && Number.isFinite(result.runtimeProgress?.ioMs)) {
          job.workflow.ioMs += result.runtimeProgress.ioMs;
        }
        checkBudget(job.budget, true);
      }
      if (result.error) {
        if (!job.cancelled) job.reject(remoteError(result.error));
      } else {
        let value = result.value;
        recordReplayRpc(job.method, job.rawArgs, job.skipReplayRecord, value);
        if (isGraphLoad(job.method)) {
          let key = reverse.get(value.handle);
          if (!key) {
            key = nextHandle++;
            reverse.set(value.handle, key);
            handles.set(key, { native: value.handle, refs: 0 });
          }
          handles.get(key).refs++;
          value = { ...value, handle: key };
        } else if (job.method === 'graphFree') {
          const entry = handles.get(job.virtual);
          if (entry && --entry.refs === 0) {
            handles.delete(job.virtual);
            reverse.delete(entry.native);
          }
        }
        if (!job.cancelled) job.resolve(value);
      }
      pumpAsyncQueue();
      updateWorkerRef();
    } catch (e) {
      if (!job.cancelled) job.reject(e);
      if (!failed) failure('Invalid async response: ' + e.message);
      updateWorkerRef();
    }
  }

  function handleAsyncMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    settleInflightJob(msg);
  }

  function hasGraphAsyncWork() {
    for (const job of inflight.values()) {
      if (job.lane === 'graph') return true;
    }
    for (const job of asyncQueue) {
      if (job.lane === 'graph') return true;
    }
    return false;
  }

  const NON_KILLING_DRAIN_GRACE_MS = 5000;

  function activeNonKillingGraphJob() {
    for (const job of inflight.values()) {
      if (job.lane === 'graph' && job.nonKilling) return job;
    }
    return null;
  }

  function nonKillingTimeoutError(job, waitingMethod) {
    const trait = job.trait || traitOf(job.method);
    const timeoutCode = trait.timeoutErrorCode || traits.defaults.timeoutErrorCode;
    const timeoutLabel = trait.timeoutLabel || traits.defaults.timeoutLabel;
    const msg = waitingMethod
      ? `Timeout waiting for ${timeoutLabel} task ${job.method} (${job.taskTimeoutMs} ms) before ${waitingMethod}`
      : `${timeoutLabel} task ${job.method} exceeded its ${job.taskTimeoutMs} ms budget without completing`;
    return Object.assign(new Error(msg), {
      code: timeoutCode,
      timeoutKind: 'task',
      method: waitingMethod || job.method,
      blockingMethod: job.method,
      nonKilling: true,
    });
  }

  function drainGraphAsyncSynchronously(method, timeout) {
    const queueStarted = Date.now();
    let queueIo = 0;
    let nonKillingWaitMs = 0;
    let lastLoopMs = queueStarted;
    const observedIo = new Map();
    ++transportStats.synchronousDrains;
    for (const job of inflight.values()) {
      if (job.lane === 'graph' && !job.nonKilling) {
        checkBudget(job.budget, true);
        observedIo.set(job.id, job.budget.metrics.ioMs);
      }
    }
    while (hasGraphAsyncWork()) {
      pumpAsyncQueue();
      if (asyncPort) {
        let drainedAny = false;
        for (;;) {
          const item = receiveMessageOnPort(asyncPort);
          if (!item) break;
          drainedAny = true;
          handleAsyncMessage(item.message);
        }
        if (!drainedAny && hasGraphAsyncWork()) {
          if (!alive()) throw failure('Async child termination');
          for (const job of inflight.values()) {
            if (job.lane === 'graph' && !job.nonKilling) checkBudget(job.budget);
          }
          const curSeq = Atomics.load(asyncNotify, 0);
          Atomics.wait(asyncNotify, 0, curSeq, 15);
          for (;;) {
            const item = receiveMessageOnPort(asyncPort);
            if (!item) break;
            handleAsyncMessage(item.message);
          }
        }
      }
      const nowMs = Date.now();
      const loopDelta = Math.max(0, nowMs - lastLoopMs);
      lastLoopMs = nowMs;
      for (const job of inflight.values()) {
        if (job.lane === 'graph' && job.budget && job.budget.metrics) {
          const io = job.budget.metrics.ioMs;
          queueIo += Math.max(0, io - (observedIo.get(job.id) || 0));
          observedIo.set(job.id, io);
        }
      }
      const nkJob = activeNonKillingGraphJob();
      if (nkJob) {
        nonKillingWaitMs += loopDelta;
        const nkDeadline = nkJob.deadline
          ? (nkJob.deadline + NON_KILLING_DRAIN_GRACE_MS)
          : (queueStarted + queueIo + timeout + NON_KILLING_DRAIN_GRACE_MS);
        if (nowMs >= nkDeadline) {
          inflight.delete(nkJob.id);
          if (!nkJob.cancelled) nkJob.reject(nonKillingTimeoutError(nkJob));
          pumpAsyncQueue();
          updateWorkerRef();
          throw nonKillingTimeoutError(nkJob, method);
        }
      } else if (nowMs - queueStarted - queueIo - nonKillingWaitMs >= timeout) {
        throw failure('Timeout waiting for queued requests before ' + method, { timeoutKind: 'compute', method });
      }
    }
    if (failed) throw failure('Async request failed before synchronous call');
    return { queueStarted, queueIo: queueIo + nonKillingWaitMs };
  }

  function exchange(method, args, timeout = requestTimeoutMs, internal = false) {
    let queueStarted = Date.now();
    let queueIo = 0;
    if (!internal) ++transportStats.synchronousRequests;
    const reqLane = laneOf(method);
    // Only drain GraphLane async work before a synchronous GraphLane call;
    // never stall synchronous calls behind long-running non-killing async tasks.
    if (reqLane === 'graph' && hasGraphAsyncWork()) {
      const drained = drainGraphAsyncSynchronously(method, timeout);
      queueStarted = drained.queueStarted;
      queueIo = drained.queueIo;
    }
    const id = (++sequence) >>> 0;
    const budgetMs = timeout - Math.max(0, Date.now() - queueStarted - queueIo);
    const flags = isFastLane(method) ? FRAME_FLAG_FAST_LANE : 0;
    const progressLane = (flags & FRAME_FLAG_FAST_LANE) ? 1 : 0;
    const budget = new RequestBudget(id, method, progressSlotBuf, budgetMs, ioTimeoutMs, { lane: progressLane });
    const callArgs = method === 'graphLoad' && args.length === 1 ? [args[0], {}] : args;
    const payloadBuf = Buffer.from(wire.pack({ id, method, args: callArgs }), 'utf8');
    const payload = new Uint8Array(payloadBuf.length);
    payload.set(payloadBuf);

    Atomics.store(syncCtl, 1, id | 0);
    Atomics.store(syncCtl, 2, 0);
    Atomics.store(syncCtl, 3, 0);
    Atomics.store(syncCtl, 0, 1);
    worker.postMessage({ type: 'sync', id, channel: CHANNEL_REQ_RESP, flags, payload }, [payload.buffer]);

    for (;;) {
      const st = Atomics.load(syncCtl, 0);
      if (st === 2) {
        const len = Atomics.load(syncCtl, 2);
        let respBytes;
        if (len === -1) {
          // Wait/retry until MessagePort delivers the >2 MB overflow payload
          // (eliminates SAB notify vs MessagePort queue ordering race).
          let overflow = null;
          while (!overflow) {
            const item = syncPort ? receiveMessageOnPort(syncPort) : null;
            if (item && item.message && item.message.payload) {
              if ((item.message.id >>> 0) === (id >>> 0)) {
                overflow = item;
                break;
              }
              continue; // Discard any stale overflow from an earlier aborted call.
            }
            if (Atomics.load(syncCtl, 0) === 3 || !alive()) {
              throw failure(lastDeadReason || 'Child process terminated');
            }
            checkBudget(budget);
            Atomics.wait(syncCtl, 0, 2, 2);
          }
          respBytes = overflow.message.payload;
        } else {
          respBytes = syncResp.subarray(0, len);
        }
        Atomics.store(syncCtl, 0, 0);
        let result;
        try { result = decodeResponsePayload(respBytes); }
        catch (e) { throw failure('Invalid response: ' + e.message); }
        if ((result.id >>> 0) !== (id >>> 0)) throw failure('Response sequence mismatch');
        budget.finish(result.runtimeProgress);
        checkBudget(budget, true);
        if (result.error) throw remoteError(result.error);
        return result.value;
      }
      if (st === 3 || !alive()) throw failure(lastDeadReason || 'Child process terminated');
      checkBudget(budget);
      Atomics.wait(syncCtl, 0, 1, 20);
    }
  }

  function watchInflightAsync() {
    watchTimer = null;
    if (inflight.size === 0) {
      updateWorkerRef();
      return;
    }
    try {
      if (!alive()) {
        failure(lastDeadReason || 'Async child termination');
        updateWorkerRef();
        return;
      }
      const nowMs = Date.now();
      let timedOutAny = false;
      for (const job of [...inflight.values()]) {
        if (job.nonKilling) {
          if (job.deadline && nowMs >= job.deadline) {
            inflight.delete(job.id);
            timedOutAny = true;
            const trait = job.trait || traitOf(job.method);
            const timeoutCode = trait.timeoutErrorCode || traits.defaults.timeoutErrorCode;
            const timeoutLabel = trait.timeoutLabel || traits.defaults.timeoutLabel;
            const timeoutErr = Object.assign(
              new Error(`${timeoutLabel} task ${job.method} exceeded its ${job.taskTimeoutMs} ms budget without completing`),
              { code: timeoutCode, timeoutKind: 'task', method: job.method }
            );
            if (!job.cancelled) job.reject(timeoutErr);
          }
          continue;
        }
        const issue = job.budget.check();
        if (issue) {
          failure(issue.message, issue);
          updateWorkerRef();
          return;
        }
      }
      if (timedOutAny) pumpAsyncQueue();
      if (inflight.size > 0) scheduleWatchdog();
      else updateWorkerRef();
    } catch (e) {
      if (!failed) failure(e.message || 'Async watchdog failure');
      updateWorkerRef();
    }
  }

  function canDispatchNow(job) {
    if (traits.concurrentLanes.has(job.lane)) return true;
    if (job.lane === 'fast') {
      if (job.queueKey === undefined || job.queueKey === null) return true;
      for (const active of inflight.values()) {
        if (active.lane === 'fast' && active.queueKey === job.queueKey) return false;
      }
      return true;
    }
    // GraphLane executes sequentially on daemon; keep at most one graph job in flight
    // so queued scene renders remain cancellable by cancelAsync(queueKey).
    for (const active of inflight.values()) {
      if (active.lane === 'graph') return false;
    }
    return true;
  }

  function dispatchJob(job) {
    try {
      const graphCall = isGraphHandleCall(job.method);
      if (stopped) throw failure('Native runtime unavailable');
      if (failed || !alive()) {
        if (options.defer) throw failure('Native runtime changed before dispatch; reload the project');
        else if (isGraphLoad(job.method) || !graphCall) start();
        else throw failure('Reload the project to restart its parser');
      }
      let virtual;
      let args = job.args;
      if (graphCall) {
        virtual = job.args[0];
        const entry = handles.get(virtual);
        if (!entry) throw new Error('Airtl graph handle is stale or already released');
        args = [entry.native, ...job.args.slice(1)];
      }
      if (job.method === 'graphLoad' && args.length === 1) args = [args[0], {}];
      const trait = job.trait || traitOf(job.method);
      args = translateGraphHandleFields(trait, args);
      const id = (++sequence) >>> 0;
      const nonKilling = Boolean(trait.nonKilling);
      let budget = null;
      let taskTimeoutMs = 0;
      let deadline = 0;
      const flags = trait.fastLane ? FRAME_FLAG_FAST_LANE : 0;
      if (nonKilling) {
        taskTimeoutMs = resolveNonKillingTimeoutMs(trait, args);
        deadline = Date.now() + taskTimeoutMs;
      } else {
        const computeRemaining = remaining(job.workflow);
        if (computeRemaining <= 0) {
          throw failure('Workflow non-I/O budget exhausted before ' + job.method, { timeoutKind: 'compute', method: job.method });
        }
        const progressLane = (flags & FRAME_FLAG_FAST_LANE) ? 1 : 0;
        budget = new RequestBudget(id, job.method, progressSlotBuf, computeRemaining, ioTimeoutMs, { lane: progressLane });
      }
      const payloadBuf = Buffer.from(wire.pack({ id, method: job.method, args }), 'utf8');
      const payload = new Uint8Array(payloadBuf.length);
      payload.set(payloadBuf);

      const activeJob = {
        ...job,
        id,
        trait,
        rawArgs: job.args,
        virtual,
        nonKilling,
        taskTimeoutMs,
        deadline,
        budget,
      };
      inflight.set(id, activeJob);
      if (!job.internal) ++transportStats.asyncRequests;
      updateWorkerRef();
      worker.postMessage({ type: 'async', id, channel: CHANNEL_REQ_RESP, flags, payload }, [payload.buffer]);
      scheduleWatchdog();
    } catch (e) {
      job.reject(e);
    }
  }

  function pumpAsyncQueue() {
    let i = 0;
    while (i < asyncQueue.length) {
      const job = asyncQueue[i];
      if (!canDispatchNow(job)) {
        ++i;
        continue;
      }
      asyncQueue.splice(i, 1);
      dispatchJob(job);
    }
    updateWorkerRef();
  }

  function dispatch(method, args, queueKey, internal = false, extraOpts = {}) {
    const trait = traitOf(method);
    return new Promise((resolve, reject) => {
      asyncQueue.push({
        method,
        args,
        queueKey,
        trait,
        lane: trait.lane || traits.defaults.lane,
        internal,
        skipReplayRecord: Boolean(extraOpts.skipReplayRecord),
        resolve,
        reject,
        workflow: workflows.getStore(),
      });
      pumpAsyncQueue();
    });
  }

  async function readyAsync() {
    if (stopped) throw new Error('Airtl native runtime is disposed');
    if (bootstrap) return bootstrap;
    if (worker && alive() && !failed && stateCtl && Atomics.load(stateCtl, 0) === 1) {
      if (!metadata) metadata = await dispatch('__describe', [], undefined, true);
      await replayStateAsync();
      return;
    }
    bootstrap = (async () => {
      // If a worker is already starting up (e.g. from another path), wait for it
      // instead of killing it; otherwise spawn a fresh daemon worker.
      const needsSpawn = !worker || !stateCtl || failed || Atomics.load(stateCtl, 0) === 2 || !alive();
      if (needsSpawn) {
        handles.clear();
        reverse.clear();
        cleanup();
        if (stopped) throw new Error('Airtl native runtime is disposed');
        failed = false;
        spawnIoWorker();
      }
      const w = worker;
      await new Promise((resolve, reject) => {
        let settled = false;
        const cancelThis = (err) => {
          done(err || new Error('Airtl native runtime closed during startup'));
        };
        const done = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (startupTimer === timer) startupTimer = null;
          if (cancelStartupWait === cancelThis) cancelStartupWait = null;
          if (w) {
            w.removeListener('message', onMsg);
            w.removeListener('error', onError);
            w.removeListener('exit', onExit);
          }
          if (err) reject(err);
          else resolve();
        };
        const onMsg = (msg) => {
          if (w !== worker || !msg || typeof msg !== 'object') return;
          if (msg.type === 'ready') done(null);
          else if (msg.type === 'dead') done(failure(msg.reason || 'Asynchronous daemon startup failed'));
        };
        const onError = (err) => {
          if (w !== worker) return;
          done(failure((err && err.message) || lastDeadReason || 'Asynchronous daemon worker error'));
        };
        const onExit = (code) => {
          if (w !== worker) return;
          done(failure(lastDeadReason || `Asynchronous daemon worker exited (${code})`));
        };
        const timer = setTimeout(() => {
          if (w !== worker) {
            done(new Error('Airtl native runtime changed during startup'));
            return;
          }
          done(failure('Asynchronous runtime startup failed or timed out'));
        }, startupTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        startupTimer = timer;
        cancelStartupWait = cancelThis;
        if (w) {
          w.on('message', onMsg);
          w.on('error', onError);
          w.on('exit', onExit);
        }
        const curState = stateCtl ? Atomics.load(stateCtl, 0) : 2;
        if (curState === 1) done(null);
        else if (curState === 2) done(failure(lastDeadReason || 'Asynchronous daemon startup failed'));
      });
      if (stopped) { cleanup(); throw new Error('Airtl native runtime is disposed'); }
      daemonPid = currentPid();
      if (!sessionId) sessionId = `daemon-${daemonPid}-${++sessionCounter}`;
      metadata = await dispatch('__describe', [], undefined, true);
      await replayStateAsync();
    })();
    updateWorkerRef();
    try {
      return await bootstrap;
    } finally {
      bootstrap = null;
      updateWorkerRef();
    }
  }

  function enqueue(method, args, queueKey) {
    // Preserve queue visibility for cancellation on an already ready daemon.
    // An unconditional Promise hop would hide same-tick queued Scene work.
    if ((!options.defer && (!alive() || replayCompletedGen === workerGen)) ||
        (!bootstrap && worker && alive() && !failed && stateCtl && Atomics.load(stateCtl, 0) === 1 && replayCompletedGen === workerGen)) {
      return dispatch(method, args, queueKey);
    }
    return readyAsync().then(() => dispatch(method, args, queueKey));
  }

  function cancelAsync(queueKey, includeRunning = false) {
    if (queueKey === undefined || queueKey === null) return 0;
    let removed = 0;
    const superseded = () => Object.assign(new Error('Airtl async request superseded'), { code: 'AIRTL_REQUEST_SUPERSEDED' });
    for (let i = asyncQueue.length - 1; i >= 0; --i) {
      const job = asyncQueue[i];
      if (job.queueKey !== queueKey) continue;
      asyncQueue.splice(i, 1);
      job.reject(superseded());
      ++removed;
      ++transportStats.cancelledQueuedRequests;
    }
    if (includeRunning) {
      for (const job of inflight.values()) {
        if (job.queueKey === queueKey && !job.cancelled) {
          // Settle the obsolete caller now while retaining inflight slot ownership
          // until the daemon finishes and replies safely.
          job.cancelled = true;
          job.reject(superseded());
          ++removed;
          ++transportStats.cancelledRunningRequests;
        }
      }
    }
    return removed;
  }

  function start() {
    if (stopped) throw new Error('Airtl native runtime is disposed');
    // Serialize with an already in-flight readyAsync() worker startup: never
    // kill a starting/live worker spawned concurrently by readyAsync().
    const alreadyStarting = Boolean(worker && stateCtl && !failed && Atomics.load(stateCtl, 0) === 0 && alive());
    const alreadyReady = Boolean(worker && stateCtl && !failed && Atomics.load(stateCtl, 0) === 1 && alive());
    if (!alreadyStarting && !alreadyReady) {
      handles.clear();
      reverse.clear();
      cleanup();
      failed = false;
      spawnIoWorker();
    }
    const deadline = Date.now() + startupTimeoutMs;
    while (stateCtl && Atomics.load(stateCtl, 0) === 0) {
      const left = deadline - Date.now();
      if (left <= 0) throw failure('Native daemon startup timed out');
      Atomics.wait(stateCtl, 0, 0, Math.min(left, 50));
    }
    if (!stateCtl || Atomics.load(stateCtl, 0) !== 1) {
      throw failure(lastDeadReason || 'Native daemon failed to start');
    }
    daemonPid = currentPid();
    if (!sessionId) sessionId = `daemon-${daemonPid}-${++sessionCounter}`;
    if (!metadata || !alreadyReady) {
      metadata = exchange('__describe', [], startupTimeoutMs, true);
    }
    replayStateSync();
  }

  function call(method, args) {
    const graphCall = isGraphHandleCall(method);
    if (stopped) throw new Error('Airtl native runtime is disposed');
    if (failed || !alive() || !stateCtl || Atomics.load(stateCtl, 0) !== 1) {
      if (method === 'graphFree') return undefined;
      if (isGraphLoad(method) || !graphCall) start();
      else throw failure('Reload the project to restart its parser');
    } else if (replayCompletedGen !== workerGen) {
      replayStateSync();
    }
    let virtual;
    const rawArgs = args;
    if (graphCall) {
      virtual = args[0];
      const entry = handles.get(virtual);
      if (!entry) {
        if (method === 'graphFree') return undefined;
        throw new Error('Airtl graph handle is stale or already released');
      }
      args = [entry.native, ...args.slice(1)];
    }
    args = translateGraphHandleFields(traitOf(method), args);
    const value = exchange(method, args);
    if (isGraphLoad(method)) {
      let key = reverse.get(value.handle);
      if (!key) {
        key = nextHandle++;
        reverse.set(value.handle, key);
        handles.set(key, { native: value.handle, refs: 0 });
      }
      handles.get(key).refs++;
      return { ...value, handle: key };
    }
    if (method === 'graphFree') {
      const entry = handles.get(virtual);
      if (entry && --entry.refs === 0) {
        handles.delete(virtual);
        reverse.delete(entry.native);
      }
    }
    recordReplayRpc(method, rawArgs, false, value);
    return value;
  }

  // Channel 2 (Host -> Daemon) fire-and-forget state push with automatic replay on restart.
  function pushState(method, payload) {
    const kind = String(method || 'PushState');
    const accSpec = Object.prototype.hasOwnProperty.call(traits.setAccumulatorPushes, kind)
      ? traits.setAccumulatorPushes[kind]
      : null;
    if (accSpec && payload && typeof payload === 'object') {
      const itemsField = accSpec.itemsField || 'items';
      const singleField = accSpec.singleItemField || 'item';
      const activeFlagField = accSpec.activeFlagField || 'active';
      const list = Array.isArray(payload[itemsField])
        ? payload[itemsField].filter(Boolean)
        : (typeof payload[singleField] === 'string' && payload[singleField] ? [payload[singleField]] : []);
      let set = replayAccumulatorSets.get(kind);
      if (!set) {
        set = new Set();
        replayAccumulatorSets.set(kind, set);
      }
      for (const item of list) {
        if (payload[activeFlagField] === false) set.delete(item);
        else set.add(item);
      }
    } else if (!accSpec) {
      replayCh2Pushes.set(kind, payload === undefined ? null : payload);
    }
    return sendCh2Frame(kind, payload);
  }

  // Channel 3 (Daemon -> Host) async uplink event subscription.
  function onDaemonEvent(listener) {
    if (typeof listener !== 'function') throw new TypeError('onDaemonEvent requires a function');
    daemonEventListeners.add(listener);
    return () => { daemonEventListeners.delete(listener); };
  }

  if (!options.defer) start();
  if (!metadata) throw new Error('Deferred native runtime requires its build manifest');

  const api = { ...(metadata.values || {}) };
  for (const method of (metadata.functions || [])) {
    api[method] = (...args) => call(method, args);
  }
  api.isNative = () => true;
  api.nativeError = () => null;
  if (options.defer && options.metadata?.version) {
    api.version = () => options.metadata.version;
  }
  api.readyAsync = readyAsync;
  api.pushState = pushState;
  api.onDaemonEvent = onDaemonEvent;
  api.getDaemonEndpoint = () => daemonEndpoint;
  api.resolveAddonPath = (opts = {}) => resolveInprocAddonPath(loader, opts);
  api.daemonRpcAsync = (method, ...args) => enqueue(String(method), args);
  api.daemonRpc = (method, ...args) => call(String(method), args);
  if (process.env.AIRTL_TEST_MODE === '1') {
    const testModeMethods = [
      '_jvalEcho',
      '_compileScene',
      '_refineScene',
      '_p0DesignStats',
      '_p0ClearSceneLru',
      '_testRetainContext',
      '_testInspectContext',
      '_testPickSimTop',
      '_testCryptoParity',
      '_testSha256Parity',
      '_testCrc32cParity',
      '_testRtlAnalysisVerifyEvidenceFiles',
      '_testRtlAnalysisStableRef',
      '_testRtlAnalysisEnumerate',
      '_testRtlAnalysisReadSource',
      '_testRtlAnalysisBuildManifest',
      '_testRtlAnalysisManifestHash',
      '_testRtlAnalysisReadSlice',
      '_testRtlAnalysisStorePublish',
      '_testRtlAnalysisStorePublishOverview',
      '_testRtlAnalysisStoreGet',
      '_testRtlAnalysisStoreGetOverview',
      '_testRtlAnalysisStoreInvalidateFile',
      '_licenseJudge',
      '_licenseParseDate',
      '_licenseDayDiff',
      '_licenseMac',
      '_licenseSetLayerSamples',
      '_runtimeTestWork',
    ];
    for (const method of testModeMethods) {
      api[method] = (...args) => call(method, args);
      api[method + 'Async'] = (...args) => enqueue(method, args);
    }
  }
  api.__progressSlot = () => progressSlotBuf;
  api.withRequestBudget = (callback, limit = requestTimeoutMs) =>
    workflows.run({ started: performance.now(), ioMs: 0, limit }, callback);
  api.diskIoAsync = async (operation, file, callback) => {
    const workflow = workflows.getStore(), started = performance.now();
    let timer;
    try {
      return await Promise.race([
        callback(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(
            new Error(`Disk I/O did not respond: ${operation} ${file}`),
            { code: 'AIRTL_IO_TIMEOUT', timeoutKind: 'io', operation, path: file }
          )), ioTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (workflow) workflow.ioMs += performance.now() - started;
    }
  };
  api.projectLoadAsync = (...args) => enqueue('projectLoad', args);
  api.svParseTextAsync = (...args) => enqueue('svParseText', args);
  api.svFormatTokensAsync = (...args) => enqueue('svFormatTokens', args);
  api.svParseTextLatestAsync = (queueKey, ...args) => {
    cancelAsync(queueKey);
    return enqueue('svParseText', args, queueKey);
  };
  api.svIndexTextAsync = (...args) => enqueue('svIndexText', args);
  api.svIndexTextLatestAsync = (queueKey, ...args) => {
    cancelAsync(queueKey);
    return enqueue('svIndexText', args, queueKey);
  };
  api.cancelAsync = cancelAsync;
  api.graphLoadAsync = (...args) => enqueue('graphLoad', args);
  api.graphLoadCheckpointAsync = (...args) => enqueue('graphLoadCheckpoint', args);
  api.graphSaveCheckpointAsync = (...args) => enqueue('graphSaveCheckpoint', args);
  for (const method of ['licenseMachineId', 'licenseUseDefault', 'licenseSetLicense']) {
    api[method + 'Async'] = (...args) => enqueue(method, args);
  }
  for (const method of traits.asyncWrappers) {
    api[method + 'Async'] = (...args) => enqueue(method, args);
  }
  api.renderSceneAsync = (...args) => enqueue('renderScene', args);
  api.refineSceneAsync = (...args) => enqueue('refineScene', args);
  api.renderSceneQueuedAsync = (queueKey, ...args) => enqueue('renderScene', args, queueKey);
  api.refineSceneQueuedAsync = (queueKey, ...args) => enqueue('refineScene', args, queueKey);
  api.__runtimeInfo = () => ({
    isolated: true,
    daemon: true,
    pid: currentPid() || null,
    alive: alive(),
    session: sessionId,
    nativePath: (metadata && metadata.nativePath) || daemonPath,
    addonPath: resolveInprocAddonPath(loader),
    failed,
    disposed: stopped,
    queuedRequests: asyncQueue.length,
    runningRequest: inflight.size > 0,
    inflightRequests: inflight.size,
    ...transportStats,
  });
  api.__shutdown = () => {
    stopped = true;
    const w = worker;
    let sent = false;
    if (w && alive()) {
      try {
        const id = ++sequence;
        const body = Buffer.from(wire.pack({ id, method: '__shutdown', args: [] }), 'utf8');
        const bytes = new Uint8Array(body.length);
        bytes.set(body);
        w.postMessage({ type: 'shutdown', id, payload: bytes }, [bytes.buffer]);
        sent = true;
      } catch (_) {}
    }
    cleanup(undefined, sent);
    process.removeListener('exit', exit);
  };
  const exit = () => cleanup(undefined, false, true);
  process.once('exit', exit);
  return api;
}

module.exports = { create, resolveDaemonBinary };
