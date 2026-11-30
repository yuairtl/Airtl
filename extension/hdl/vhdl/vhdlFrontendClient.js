'use strict';
// extension/hdl/vhdl/vhdlFrontendClient.js
//
// Thin Layer 4 IPC client for the Airtl C/C++ VHDL frontend.
//
// Process supervision, --stdio JSONL framing, worker lifecycle, timeout
// restart, and protocol validation all execute in Layer 0 C++ inside
// airtl-daemon (source-tree/vhdl/vhdl_worker_client.cpp). This module NEVER
// spawns child processes from JS; it delegates exclusively over
// core/native-bridge (vhdlWorker*Async RPCs).

const fs = require('fs');
const path = require('path');

const PROTOCOL_VERSION = 1;
const DEFAULT_TIMEOUT_MS = Number(process.env.AIRTL_VHDL_TIMEOUT_MS || 50000);
const STARTUP_TIMEOUT_MS = Number(process.env.AIRTL_VHDL_STARTUP_MS || 15000);

let nextClientId = 0;

class VhdlFrontendError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'VhdlFrontendError';
    this.code = code;
    Object.assign(this, details);
  }
}

function defaultBinaryPath(root) {
  const platform = `${process.platform}-${process.arch}`;
  const name = process.platform === 'win32' ? 'airtl-vhdl-worker.exe' : 'airtl-vhdl-worker';
  const extensionRoot = path.resolve(__dirname, '..', '..');
  const repoRoot = path.resolve(extensionRoot, '..');
  const candidates = [
    path.join(root, 'build', 'vhdl-frontend', platform, 'bin', name),
    path.join(root, 'native', 'vhdl-frontend', name),
    path.join(root, 'extension', 'native', 'vhdl-frontend', name),
    path.join(extensionRoot, 'native', 'vhdl-frontend', name),
    path.join(repoRoot, 'build', 'vhdl-frontend', platform, 'bin', name),
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) || '';
}

function validateResponse(response, request, revisionIndex) {
  // Pure response validation helper (transport correlation is also enforced in Layer 0 C++).
  if (!response || typeof response !== 'object') {
    throw new VhdlFrontendError('AIRTL_FRONTEND_PROTOCOL_MISMATCH', 'frontend response is not an object');
  }
  if (response.kind !== undefined && response.kind !== 'response') {
    throw new VhdlFrontendError('AIRTL_FRONTEND_PROTOCOL_MISMATCH', 'frontend response kind is invalid');
  }
  if (response.protocolVersion !== PROTOCOL_VERSION) {
    throw new VhdlFrontendError('AIRTL_FRONTEND_PROTOCOL_MISMATCH',
      `frontend protocol ${response.protocolVersion} does not match ${PROTOCOL_VERSION}`);
  }
  if (response.requestId !== request.requestId) {
    throw new VhdlFrontendError('AIRTL_FRONTEND_PROTOCOL_MISMATCH',
      `frontend response requestId ${response.requestId} does not match ${request.requestId}`);
  }
  if (Number(response.projectGeneration) !== Number(request.projectGeneration)) {
    throw new VhdlFrontendError('AIRTL_ANALYSIS_STALE',
      `frontend response generation ${response.projectGeneration} is stale`);
  }
  if (response.contextDigest !== request.contextDigest) {
    throw new VhdlFrontendError('AIRTL_ANALYSIS_STALE', 'frontend response context digest is stale');
  }
  if (!['ok', 'partial', 'failed', 'cancelled'].includes(response.status)) {
    throw new VhdlFrontendError('AIRTL_FRONTEND_PROTOCOL_MISMATCH',
      `frontend response status '${response.status}' is unknown`);
  }
  if (!response.frontend || typeof response.frontend !== 'object') {
    throw new VhdlFrontendError('AIRTL_FRONTEND_PROTOCOL_MISMATCH',
      'frontend response is missing its frontend identity');
  }
  if (!response.facts || typeof response.facts !== 'object') {
    throw new VhdlFrontendError('AIRTL_FRONTEND_PROTOCOL_MISMATCH', 'frontend response is missing facts');
  }
  for (const group of ['designUnits', 'types', 'symbols', 'references', 'instances', 'ports',
    'associations', 'expressions', 'assignments', 'processes', 'generates', 'dependencies']) {
    if (!Array.isArray(response.facts[group])) {
      throw new VhdlFrontendError('AIRTL_FRONTEND_PROTOCOL_MISMATCH',
        `frontend response fact group '${group}' is missing or not an array`);
    }
  }
  if (revisionIndex && revisionIndex.size) {
    const paths = new Map();
    for (const unit of request.compilationUnits || []) for (const raw of unit.files) {
      const file = typeof raw === 'string' ? raw : (raw && raw.path);
      if (!file) continue;
      const resolved = path.resolve(file).replace(/\\/g, '/');
      paths.set(resolved.toLowerCase(), resolved);
    }
    const check = value => {
      if (!value || typeof value !== 'object') return;
      if (value.source && typeof value.source.path === 'string' && value.source.path) {
        const key = path.resolve(value.source.path).replace(/\\/g, '/').toLowerCase();
        if (!paths.has(key)) {
          throw new VhdlFrontendError('AIRTL_FACT_VALIDATION_FAILED',
            `fact source '${value.source.path}' is not in the captured request context`);
        }
        const expected = revisionIndex.get(key);
        if (expected !== undefined) {
          const revision = value.source.revision;
          if (revision !== undefined && revision !== expected) {
            throw new VhdlFrontendError('AIRTL_ANALYSIS_STALE',
              `fact revision for '${value.source.path}' is stale`);
          }
        }
      }
      for (const item of Object.values(value)) check(item);
    };
    for (const group of Object.values(response.facts)) for (const fact of group) check(fact);
  }
  return response;
}

function defaultNativeBridge() {
  return require('../../core/native-bridge');
}

function errorFromResult(res, fallbackCode, fallbackMessage, extra = {}) {
  const code = (res && typeof res.errorCode === 'string' && res.errorCode) || fallbackCode;
  const message = (res && typeof res.errorMessage === 'string' && res.errorMessage) || fallbackMessage;
  const details = { ...extra };
  if (res && res.exitCode !== undefined) details.exitCode = res.exitCode;
  if (res && res.stderr) details.stderr = res.stderr;
  if (res && res.requestId) details.requestId = res.requestId;
  if (res && res.operation) details.operation = res.operation;
  return new VhdlFrontendError(code, message, details);
}

class VhdlFrontendClient {
  constructor(options = {}) {
    this.root = options.root || path.resolve(__dirname, '..', '..', '..');
    this.binary = options.binary || options.binaryPath || defaultBinaryPath(this.root);
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.startupTimeoutMs = Number.isFinite(options.startupTimeoutMs)
      ? options.startupTimeoutMs : STARTUP_TIMEOUT_MS;
    this.output = options.output || null;
    this.clientId = options.clientId || (`vhdl-client-${process.pid}-${++nextClientId}`);
    this._native = options.native || null;
    this._configuredSession = null;
    this._configuring = null;
    this.starting = null;
    this.hello = null;
    this.sequence = 0;
    this.pending = null;
    this.queue = [];
    this.stderr = [];
    this.restarts = 0;
    this.disposed = false;
  }

  _bridge() {
    if (!this._native) this._native = defaultNativeBridge();
    return this._native;
  }

  _currentSession(nat) {
    try {
      const info = typeof nat.__runtimeInfo === 'function' ? nat.__runtimeInfo() : null;
      return info && info.session ? info.session : '__default__';
    } catch (_) {
      return '__default__';
    }
  }

  _recordStderr(text) {
    if (!text) return;
    const str = String(text);
    this.stderr.push(str);
    if (this.stderr.length > 32) this.stderr.shift();
    if (this.output) this.output.appendLine('[vhdl-frontend] ' + str.trim());
  }

  available() {
    return !!this.binary && fs.existsSync(this.binary);
  }

  async status() {
    const nat = this._bridge();
    if (typeof nat.readyAsync === 'function') await nat.readyAsync();
    const st = await nat.vhdlWorkerStatusAsync(this.clientId);
    if (st && Number.isFinite(st.restarts)) this.restarts = Math.max(this.restarts, st.restarts);
    if (st && Number.isFinite(st.sequence)) this.sequence = Math.max(this.sequence, st.sequence);
    return st;
  }

  async _ensureConfigured() {
    const nat = this._bridge();
    if (typeof nat.readyAsync === 'function') await nat.readyAsync();
    const session = this._currentSession(nat);
    if (this._configuredSession === session) return;
    if (this._configuring) return this._configuring;
    const task = (async () => {
      const status = await nat.vhdlWorkerConfigureAsync({
        clientId: this.clientId,
        root: this.root,
        binary: this.binary,
        timeoutMs: this.timeoutMs,
        startupTimeoutMs: this.startupTimeoutMs,
      });
      this._configuredSession = this._currentSession(nat);
      if (status && Number.isFinite(status.restarts)) {
        this.restarts = Math.max(this.restarts, status.restarts);
      }
      if (status && Number.isFinite(status.sequence)) {
        this.sequence = status.sequence;
      }
    })().finally(() => {
      if (this._configuring === task) this._configuring = null;
    });
    this._configuring = task;
    return task;
  }

  start() {
    if (this.disposed) {
      return Promise.reject(new VhdlFrontendError('AIRTL_FRONTEND_NOT_FOUND',
        'frontend client is disposed'));
    }
    if (!this.available()) {
      return Promise.reject(new VhdlFrontendError('AIRTL_VHDL_FRONTEND_NOT_FOUND',
        `Airtl VHDL frontend worker is not present: ${this.binary || '(no candidate path)'}`));
    }
    const nat = this._bridge();
    if (this.hello && this._configuredSession === this._currentSession(nat)) {
      return Promise.resolve(this.hello);
    }
    if (this.starting) return this.starting;
    const starting = (async () => {
      await this._ensureConfigured();
      const res = await nat.vhdlWorkerStartAsync(this.clientId);
      if (res && Number.isFinite(res.restarts)) this.restarts = Math.max(this.restarts, res.restarts);
      if (res && Number.isFinite(res.sequence)) this.sequence = Math.max(this.sequence, res.sequence);
      if (res && res.stderr) this._recordStderr(res.stderr);
      if (!res || !res.ok) {
        throw errorFromResult(res, 'AIRTL_FRONTEND_CRASHED', 'VHDL frontend startup failed');
      }
      this.hello = res.hello || res.response;
      return this.hello;
    })().finally(() => {
      if (this.starting === starting) this.starting = null;
    });
    this.starting = starting;
    return starting;
  }

  capabilities() {
    return this.start().then(hello => this.capabilitiesFromHello(hello));
  }

  capabilitiesFromHello(hello) {
    return Object.freeze({
      protocolVersion: hello.protocolVersion,
      frontend: hello.frontend,
      frontendVersion: hello.frontendVersion,
      frontendBuild: hello.frontendBuild,
      standards: (hello.capabilities && hello.capabilities.standards) || [],
      operations: (hello.capabilities && hello.capabilities.operations) || [],
      factGroups: (hello.capabilities && hello.capabilities.factGroups) || [],
      limits: (hello.capabilities && hello.capabilities.limits) || {},
    });
  }

  request(envelope) {
    if (this.disposed) {
      return Promise.reject(new VhdlFrontendError('AIRTL_FRONTEND_CRASHED', 'VHDL frontend client disposed'));
    }
    if (!this.available()) {
      return Promise.reject(new VhdlFrontendError('AIRTL_VHDL_FRONTEND_NOT_FOUND',
        'Airtl VHDL frontend worker is not present; VHDL facts are unavailable'));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ envelope, resolve, reject });
      this.pump();
    });
  }

  pump() {
    if (this.pending || !this.queue.length || this.disposed) return;
    const job = this.queue.shift();
    const nat = this._bridge();
    const operation = job.envelope && job.envelope.operation ? String(job.envelope.operation) : '';
    const readyNow = Boolean(this.hello && this._configuredSession === this._currentSession(nat));

    let settled = false;
    const settleResolve = value => {
      if (settled) return;
      settled = true;
      job.resolve(value);
    };
    const settleReject = error => {
      if (settled) return;
      settled = true;
      job.reject(error);
    };

    const pendingEntry = {
      requestId: readyNow ? ('req-' + (++this.sequence)) : '',
      operation,
      promise: null,
      job,
      cancelled: false,
      cancelling: false,
      rpcDone: false,
      rejectPending: settleReject,
    };
    this.pending = pendingEntry;

    const sendRpc = () => {
      const capabilities = this.capabilitiesFromHello(this.hello);
      if (!capabilities.operations.includes(operation)) {
        throw new VhdlFrontendError('AIRTL_VHDL_VERSION_UNSUPPORTED',
          `frontend does not implement operation '${operation}'`);
      }
      if (!pendingEntry.requestId) {
        pendingEntry.requestId = 'req-' + (++this.sequence);
      }
      return nat.vhdlWorkerRequestAsync(job.envelope, this.clientId);
    };

    const run = async () => {
      let rpcPromise;
      if (readyNow) {
        // Dispatch immediately on the current tick so pending.requestId is
        // visible and the IPC request enters the daemon before any same-tick cancel().
        rpcPromise = sendRpc();
      } else {
        await this.start();
        if (this.disposed) {
          throw new VhdlFrontendError('AIRTL_FRONTEND_CRASHED', 'VHDL frontend client disposed');
        }
        if (pendingEntry.cancelled) {
          throw new VhdlFrontendError('AIRTL_ANALYSIS_CANCELLED',
            'VHDL analysis was cancelled because its project context is no longer current',
            { requestId: pendingEntry.requestId, operation });
        }
        rpcPromise = sendRpc();
      }
      const res = await rpcPromise;
      pendingEntry.rpcDone = true;
      if (res && Number.isFinite(res.restarts)) this.restarts = Math.max(this.restarts, res.restarts);
      if (res && Number.isFinite(res.sequence)) this.sequence = Math.max(this.sequence, res.sequence);
      if (res && res.stderr) this._recordStderr(res.stderr);
      if (pendingEntry.cancelled) return;
      if (!res || !res.ok) {
        if (res && (res.errorCode === 'AIRTL_FRONTEND_CRASHED' || res.errorCode === 'AIRTL_FRONTEND_TIMEOUT')) {
          this.hello = null;
        }
        throw errorFromResult(res, 'AIRTL_FRONTEND_CRASHED', 'VHDL frontend request failed', {
          requestId: pendingEntry.requestId,
          operation,
        });
      }
      settleResolve(res.response);
    };

    pendingEntry.promise = run().catch(error => {
      pendingEntry.rpcDone = true;
      if (pendingEntry.cancelled) return;
      if (error instanceof VhdlFrontendError) {
        settleReject(error);
      } else {
        this.hello = null;
        settleReject(new VhdlFrontendError('AIRTL_FRONTEND_CRASHED',
          error && error.message ? error.message : String(error),
          { requestId: pendingEntry.requestId, operation }));
      }
    }).finally(() => {
      if (pendingEntry.cancelling) return;
      if (this.pending === pendingEntry) this.pending = null;
      this.pump();
    });
  }

  analyze(envelope) {
    return this.request(Object.assign({}, envelope, { operation: 'analyze' }));
  }

  elaborate(envelope) {
    return this.request(Object.assign({}, envelope, { operation: 'elaborate' }));
  }

  async analyzeAndApply(handle, options = {}) {
    if (this.disposed) {
      throw new VhdlFrontendError('AIRTL_FRONTEND_CRASHED', 'VHDL frontend client disposed');
    }
    await this._ensureConfigured();
    const nat = this._bridge();
    return nat.vhdlWorkerAnalyzeAndApplyAsync(handle, options, this.clientId);
  }

  async cancel(requestId) {
    const pending = this.pending;
    if (!pending || pending.cancelling || (requestId && pending.requestId !== requestId)) return false;
    pending.cancelled = true;
    pending.cancelling = true;
    const prevRestarts = this.restarts;
    const targetId = requestId ? String(requestId) : '';
    const nat = this._bridge();
    let cancelledOnDaemon = false;
    let daemonRestarts = 0;

    try {
      const deadline = Date.now() + 200;
      for (;;) {
        const res = await nat.vhdlWorkerCancelAsync(targetId, this.clientId);
        if (res && Number.isFinite(res.restarts)) {
          daemonRestarts = Math.max(daemonRestarts, res.restarts);
        }
        if (res && res.cancelled) {
          cancelledOnDaemon = true;
          break;
        }
        if (pending.rpcDone || Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      if (!cancelledOnDaemon && !pending.rpcDone) {
        const st = await nat.vhdlWorkerRestartAsync(this.clientId);
        if (st && Number.isFinite(st.restarts)) {
          daemonRestarts = Math.max(daemonRestarts, st.restarts);
        }
        this.hello = null;
        this.restarts = Math.max(prevRestarts + 1, daemonRestarts);
      } else if (cancelledOnDaemon) {
        this.hello = null;
        this.restarts = Math.max(prevRestarts + 1, daemonRestarts);
      } else if (daemonRestarts > 0) {
        this.restarts = Math.max(this.restarts, daemonRestarts);
      }
    } catch (_) {
      // Fall through: still settle the cancelled caller cleanly.
      if (!pending.rpcDone) {
        this.hello = null;
        this.restarts = Math.max(prevRestarts + 1, daemonRestarts);
      }
    } finally {
      pending.cancelling = false;
      const error = new VhdlFrontendError('AIRTL_ANALYSIS_CANCELLED',
        'VHDL analysis was cancelled because its project context is no longer current',
        { requestId: pending.requestId, operation: pending.operation });
      if (typeof pending.rejectPending === 'function') pending.rejectPending(error);
      if (this.pending === pending) this.pending = null;
      this.pump();
    }
    return true;
  }

  restart() {
    this.hello = null;
    this.restarts += 1;
    const nat = this._bridge();
    if (this._configuredSession && typeof nat.vhdlWorkerRestartAsync === 'function') {
      return nat.vhdlWorkerRestartAsync(this.clientId).then(st => {
        if (st && Number.isFinite(st.restarts)) {
          this.restarts = Math.max(this.restarts, st.restarts);
        }
      }).catch(() => {});
    }
    return Promise.resolve();
  }

  async dispose() {
    this.disposed = true;
    const pending = this.pending;
    this.pending = null;
    this.hello = null;
    const error = new VhdlFrontendError('AIRTL_FRONTEND_CRASHED', 'VHDL frontend client disposed');
    if (pending) {
      pending.cancelled = true;
      if (typeof pending.rejectPending === 'function') pending.rejectPending(error);
    }
    for (const job of this.queue.splice(0)) job.reject(error);
    if (this._configuredSession) {
      const nat = this._bridge();
      if (typeof nat.vhdlWorkerDisposeAsync === 'function') {
        await nat.vhdlWorkerDisposeAsync(this.clientId).catch(() => {});
      }
      this._configuredSession = null;
    }
  }
}

module.exports = {
  VhdlFrontendClient, VhdlFrontendError, PROTOCOL_VERSION, defaultBinaryPath, validateResponse,
};
