'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { load } = require('./native');

try {
  const addon = workerData.nativePath ? require(workerData.nativePath) : load();
  const envelope = JSON.parse(addon.computeLayoutSnapshot(JSON.stringify(workerData.snapshot)));
  parentPort.postMessage(envelope);
} catch (error) {
  parentPort.postMessage({ ok: false, error: { code: error.code || 'LAYOUT_WORKER_FAILED', message: String(error.message || error) } });
}
