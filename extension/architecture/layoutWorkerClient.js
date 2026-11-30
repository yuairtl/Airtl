'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

const DEFAULT_LAYOUT_TIMEOUT_MS = 50_000;

function failure(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

// Isolated geometry only: this function never commits the returned result.
function runLayoutWorker(snapshot, {
  signal,
  nativePath,
  workerPath = path.join(__dirname, 'layoutWorker.js'),
  timeoutMs = DEFAULT_LAYOUT_TIMEOUT_MS,
} = {}) {
  if (signal?.aborted) return Promise.reject(failure('LAYOUT_CANCELLED', 'Layout was cancelled'));
  const deadlineMs = Number(timeoutMs);
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    return Promise.reject(failure('INVALID_ARGUMENT', 'Layout worker timeout must be a positive finite number'));
  }
  return new Promise((resolve, reject) => {
    let worker;
    let settled = false;
    let timeout;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
      if (worker) worker.terminate().catch(() => {});
      if (error) reject(error); else resolve(value);
    };
    const cancel = () => finish(failure('LAYOUT_CANCELLED', 'Layout was cancelled'));
    try {
      worker = new Worker(workerPath, { workerData: { snapshot, nativePath } });
      worker.once('message', (envelope) => {
        if (!envelope || typeof envelope.ok !== 'boolean') return finish(failure('LAYOUT_WORKER_FAILED', 'Invalid layout worker response'));
        if (!envelope.ok) return finish(failure(envelope.error?.code || 'LAYOUT_WORKER_FAILED', envelope.error?.message || 'Layout worker failed', envelope.error?.details));
        return finish(null, envelope.result);
      });
      worker.once('error', (error) => finish(failure('LAYOUT_WORKER_FAILED', error.message)));
      worker.once('exit', (code) => finish(failure('LAYOUT_WORKER_FAILED', `Layout worker exited before returning a result (${code})`)));
      timeout = setTimeout(() => finish(failure(
        'LAYOUT_TIMEOUT',
        `Automatic layout exceeded its ${Math.ceil(deadlineMs / 1000)} second limit. The calculation was stopped and no layout changes were committed.`,
        { timeoutMs: deadlineMs },
      )), deadlineMs);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
    } catch (error) {
      finish(failure('LAYOUT_WORKER_FAILED', error.message));
    }
  });
}

module.exports = { DEFAULT_LAYOUT_TIMEOUT_MS, runLayoutWorker };
