'use strict';

const { PassThrough } = require('node:stream');

const MAX_CHUNK_BYTES = 64 * 1024;
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
const MAX_ACTIVE_UPLOADS = 4;

class DshPanelUploadBridge {
  constructor({ webview, adapter, onError = () => {} }) {
    if (!webview || typeof webview.onDidReceiveMessage !== 'function' || typeof webview.postMessage !== 'function')
      throw new TypeError('VS Code Webview is required');
    if (!adapter || typeof adapter.uploadFileBinary !== 'function' || typeof adapter.webviewTransport !== 'function')
      throw new TypeError('DSH runtime adapter is required');
    this.webview = webview;
    this.adapter = adapter;
    this.onError = onError;
    this.active = new Map();
    this.disposed = false;
    this.listener = webview.onDidReceiveMessage(message => {
      if (typeof message?.type !== 'string' || !message.type.startsWith('dsh-upload-')) return;
      void this.handle(message).catch(onError);
    });
  }

  post(id, type, extra = {}) {
    if (this.disposed) return;
    Promise.resolve(this.webview.postMessage({ type, id, ...extra })).catch(this.onError);
  }

  async handle(message) {
    if (typeof message.id !== 'string' || !/^upload-[A-Za-z0-9-]{1,120}$/.test(message.id)) return;
    if (message.type === 'dsh-upload-open') return this.open(message);
    const item = this.active.get(message.id);
    if (!item) return;
    if (message.type === 'dsh-upload-abort') return this.abort(message.id, new Error('DSH attachment upload cancelled'));
    if (message.type === 'dsh-upload-end') {
      if (!item.ended && !item.writing && Number.isSafeInteger(message.seq) && message.seq === item.next) {
        item.ended = true;
        item.stream.end();
      } else this.abort(message.id, new Error('Invalid DSH upload end sequence'));
      return;
    }
    if (message.type !== 'dsh-upload-chunk') return;
    if (item.ended || item.writing || !Number.isSafeInteger(message.seq) || message.seq !== item.next ||
        typeof message.data !== 'string' || message.data.length > Math.ceil(MAX_CHUNK_BYTES / 3) * 4 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(message.data)) {
      this.abort(message.id, new Error('Invalid DSH upload chunk'));
      return;
    }
    const bytes = Buffer.from(message.data, 'base64');
    if (!bytes.length || bytes.length > MAX_CHUNK_BYTES || (item.bytes += bytes.length) > MAX_UPLOAD_BYTES) {
      this.abort(message.id, new Error('DSH upload exceeds the allowed size'));
      return;
    }
    item.writing = true;
    item.stream.write(bytes, error => {
      item.writing = false;
      if (error) return this.abort(message.id, error);
      this.post(message.id, 'dsh-upload-ack', { seq: item.next++ });
    });
  }

  async open(message) {
    if (this.disposed || this.active.has(message.id) || this.active.size >= MAX_ACTIVE_UPLOADS ||
        typeof message.path !== 'string' || message.path.length > 4096) {
      this.post(message.id, 'dsh-upload-error', { error: 'Invalid or excessive DSH upload request' });
      return;
    }
    let target;
    try {
      const { baseUrl } = this.adapter.webviewTransport();
      if (typeof message.path !== 'string' || !message.path.startsWith('/') ||
          message.path.startsWith('//') || message.path.startsWith('/\\')) {
        throw new Error('Upload route refused');
      }
      const base = new URL(baseUrl);
      target = new URL(message.path, base);
      if (target.origin !== base.origin || target.pathname !== '/api/session/uploadFileBinary' || target.hash ||
          !target.searchParams.get('sessionId') || !target.searchParams.get('name')) throw new Error('Upload route refused');
      const stream = new PassThrough({ highWaterMark: MAX_CHUNK_BYTES });
      const abort = new AbortController();
      const item = { stream, abort, next: 0, bytes: 0, writing: false, ended: false };
      this.active.set(message.id, item);
      const transfer = this.adapter.uploadFileBinary({
        sessionId: target.searchParams.get('sessionId'),
        name: target.searchParams.get('name'),
        stream,
        signal: abort.signal,
      });
      this.post(message.id, 'dsh-upload-ready');
      const result = await transfer;
      if (!this.active.has(message.id)) return;
      if (typeof result?.body !== 'string' || Buffer.byteLength(result.body) > 1024 * 1024)
        throw new Error('DSH upload response is invalid or too large');
      this.post(message.id, 'dsh-upload-result', { status: result.status, body: result.body });
      this.active.delete(message.id);
      stream.destroy();
    } catch (error) {
      this.abort(message.id, error, true);
      this.post(message.id, 'dsh-upload-error', { error: String(error?.message || error).slice(0, 500) });
    }
  }

  abort(id, error, silent = false) {
    const item = this.active.get(id);
    if (!item) return;
    this.active.delete(id);
    item.abort.abort(error);
    item.stream.destroy(error);
    if (!silent) this.post(id, 'dsh-upload-error', { error: String(error?.message || error).slice(0, 500) });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.listener?.dispose?.();
    for (const id of this.active.keys()) this.abort(id, new Error('DSH panel closed'), true);
    this.active.clear();
  }
}

module.exports = { DshPanelUploadBridge, MAX_CHUNK_BYTES, MAX_UPLOAD_BYTES, MAX_ACTIVE_UPLOADS };
