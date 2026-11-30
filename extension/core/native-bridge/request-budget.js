'use strict';
const now = () => Number(process.hrtime.bigint()) / 1e6;

const PROGRESS_TOTAL_BYTES = 4096;
const PROGRESS_LANE_BYTES = 2048;
const PROGRESS_LANE_HEADER_BYTES = 16;
const PROGRESS_LANE_PAYLOAD_MAX = PROGRESS_LANE_BYTES - PROGRESS_LANE_HEADER_BYTES; // 2032

function parseProgressBytes(input) {
  if (!input) return null;
  const bytes = Buffer.isBuffer(input)
    ? input
    : (input instanceof Uint8Array ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
      : Buffer.from(String(input), 'utf8'));
  if (bytes.length < 16 || bytes.subarray(0, 8).toString('ascii') !== 'AIRTLIO1') return null;
  const body = bytes.subarray(16);
  let hash = 2166136261;
  for (let i = 0; i < body.length; i++) hash = Math.imul(hash ^ body[i], 16777619) >>> 0;
  if (bytes.subarray(8, 16).toString('ascii') !== hash.toString(16).padStart(8, '0')) return null;
  try { return JSON.parse(body.toString('utf8')); } catch (_) { return null; }
}

function readProgressFromSharedSlot(sharedBuf, lane = 0) {
  if (!(sharedBuf instanceof SharedArrayBuffer) || sharedBuf.byteLength <= PROGRESS_LANE_HEADER_BYTES) return null;
  const laneIndex = lane === 1 ? 1 : 0;
  const isDualLayout = sharedBuf.byteLength >= PROGRESS_TOTAL_BYTES;
  const slotOffset = isDualLayout ? laneIndex * PROGRESS_LANE_BYTES : 0;
  const slotSize = isDualLayout ? PROGRESS_LANE_BYTES : sharedBuf.byteLength;
  if (slotOffset + PROGRESS_LANE_HEADER_BYTES >= sharedBuf.byteLength) return null;
  const header = new Int32Array(sharedBuf, slotOffset, 4);
  const maxPayload = Math.min(slotSize - PROGRESS_LANE_HEADER_BYTES, sharedBuf.byteLength - slotOffset - PROGRESS_LANE_HEADER_BYTES);
  const data = new Uint8Array(sharedBuf, slotOffset + PROGRESS_LANE_HEADER_BYTES, maxPayload);
  for (let attempt = 0; attempt < 4; attempt++) {
    const s1 = Atomics.load(header, 0);
    if ((s1 & 1) !== 0) continue;
    const len = Atomics.load(header, 1);
    if (len <= 0 || len > maxPayload) return null;
    const copy = data.slice(0, len);
    const s2 = Atomics.load(header, 0);
    if (s1 === s2) return parseProgressBytes(copy);
  }
  return null;
}

function readProgressSource(source, lane = 0) {
  if (!source) return null;
  if (source instanceof SharedArrayBuffer) return readProgressFromSharedSlot(source, lane);
  if (typeof source === 'object' && source.buf instanceof SharedArrayBuffer) {
    return readProgressFromSharedSlot(source.buf, source.lane === 1 ? 1 : lane);
  }
  if (typeof source === 'function') return parseProgressBytes(source());
  if (Buffer.isBuffer(source) || source instanceof Uint8Array) return parseProgressBytes(source);
  return null;
}

class RequestBudget {
  constructor(id, method, source, computeMs, ioMs, options = {}) {
    const lane = options && options.lane === 1 ? 1 : 0;
    Object.assign(this, {
      id,
      method,
      file: source,
      source,
      lane,
      computeMs,
      ioMs,
      started: now(),
      nextRead: 0,
      offset: Infinity,
      status: null,
    });
  }
  finish(status) {
    if (status && status.id === this.id && status.finished && Number.isFinite(status.ioMs) && status.ioMs >= 0 && status.ioMs <= status.elapsedMs + 1) {
      this.status = status;
      this.observed = now();
    }
  }
  check(force = false) {
    const time = now(), elapsed = time - this.started;
    if (force || time >= this.nextRead) {
      this.nextRead = time + 10;
      const status = readProgressSource(this.source, this.lane);
      if (!this.status?.finished && status && status.id === this.id && Number.isFinite(status.ioMs) && Number.isFinite(status.elapsedMs) && status.ioMs >= 0 && status.ioMs <= status.elapsedMs + 1 && (!this.status || status.sequence > this.status.sequence)) {
        this.offset = Math.min(this.offset, Math.max(0, elapsed - status.elapsedMs));
        this.status = status;
        this.observed = time;
      }
    }
    const s = this.status, age = s && !s.finished ? Math.max(0, elapsed - this.offset - s.elapsedMs) : 0;
    const excluded = s ? Math.min(elapsed, s.ioMs + (s.ioOnly && !s.finished ? age : 0)) : 0;
    if (Number.isFinite(this.ioMs)) {
      if (s && s.ioMaxGapMs >= this.ioMs) return { timeoutKind: 'io', method: this.method, path: s.maxPath, operation: s.maxOperation, message: `磁盘 I/O 连续无响应：${s.maxOperation} ${s.maxPath}` };
      if (s && !s.finished && time - this.observed >= this.ioMs) return { timeoutKind: 'progress', method: this.method, message: '原生进度通道连续无响应' };
      if (s && s.ioPending > 0 && !s.finished && s.ioStallMs + age >= this.ioMs) return { timeoutKind: 'io', method: this.method, path: s.path, operation: s.operation, message: `磁盘 I/O 连续无响应：${s.operation} ${s.path}` };
    }
    if (Number.isFinite(this.computeMs) && elapsed - excluded >= this.computeMs) {
      return { timeoutKind: 'compute', method: this.method, message: `非 I/O 处理累计超时：${this.method}`, elapsedMs: elapsed, ioMs: excluded, progress: s };
    }
    this.metrics = { elapsedMs: elapsed, ioMs: excluded, computeMs: elapsed - excluded };
    return null;
  }
}

module.exports = {
  RequestBudget,
  parseProgressBytes,
  readProgressFromSharedSlot,
  PROGRESS_TOTAL_BYTES,
  PROGRESS_LANE_BYTES,
  PROGRESS_LANE_HEADER_BYTES,
  PROGRESS_LANE_PAYLOAD_MAX,
};
