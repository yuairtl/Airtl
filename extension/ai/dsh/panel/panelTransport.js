'use strict';

const WebSocket = require('../vendor/ws');
const { DIRECT_HTTP_AGENT, DIRECT_HTTPS_AGENT, isLoopbackHostname } = require('./webviewLoopback');

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_HTTP_REQUESTS = 128;
const MAX_HTTP_QUEUE = 512;
const MAX_WEBSOCKETS = 16;

const FORBIDDEN_WEBVIEW_REQUEST_HEADERS = new Set([
  'cookie',
  'host',
  'authorization',
  'proxy-authorization',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'origin',
  'referer',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
]);

function sanitizeWebviewRequestHeaders(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== 'object') return undefined;
  const out = {};
  const entries = typeof rawHeaders.entries === 'function' ? [...rawHeaders.entries()] : Object.entries(rawHeaders);
  for (const [key, value] of entries) {
    if (typeof key !== 'string' || (typeof value !== 'string' && typeof value !== 'number')) continue;
    const lower = key.trim().toLowerCase();
    if (!lower || FORBIDDEN_WEBVIEW_REQUEST_HEADERS.has(lower)) continue;
    out[lower] = String(value);
  }
  return out;
}

function byteLength(value) {
  if (typeof value === 'string') return Buffer.byteLength(value);
  return value?.byteLength || 0;
}

function allowedWebSocketPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return false;
  try {
    const parsed = new URL(value, 'http://127.0.0.1');
    return parsed.origin === 'http://127.0.0.1' && parsed.pathname === '/api/remote.mux' && !parsed.hash;
  } catch (_) { return false; }
}

function isTransportDeadError(error) {
  if (!error) return false;
  const code = String(error.code || error?.cause?.code || '');
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return true;
  const msg = String(error.message || error);
  return /ECONNREFUSED|ECONNRESET/i.test(msg);
}

async function readResponse(response) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_RESPONSE_BYTES) throw new Error('DSH response exceeds size limit');
  if (typeof response.arrayBuffer === 'function') {
    const body = await response.arrayBuffer();
    if (body.byteLength > MAX_RESPONSE_BYTES) throw new Error('DSH response exceeds size limit');
    return body;
  }
  const text = await response.text();
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength > MAX_RESPONSE_BYTES) throw new Error('DSH response exceeds size limit');
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

class DshPanelTransport {
  constructor({
    webview,
    adapter,
    clipboard = null,
    WebSocketImpl = WebSocket,
    onError = () => {},
    onTransportDead = null,
  }) {
    if (!webview || typeof webview.onDidReceiveMessage !== 'function' || typeof webview.postMessage !== 'function')
      throw new TypeError('VS Code Webview is required');
    if (!adapter || typeof adapter.fetchWebviewResource !== 'function') throw new TypeError('DSH runtime adapter is required');
    this.webview = webview;
    this.adapter = adapter;
    this.clipboard = clipboard;
    this.WebSocketImpl = WebSocketImpl;
    this.onError = onError;
    this.onTransportDead = typeof onTransportDead === 'function' ? onTransportDead : null;
    this.requests = new Map();
    this.activeHttpCount = 0;
    this.httpWaitQueue = [];
    this.sockets = new Map();
    this.deadRecoveryInFlight = null;
    this.disposed = false;
    this.listener = webview.onDidReceiveMessage(message => {
      if (!['http', 'http-abort', 'ws-open', 'ws-send', 'ws-close', 'clipboard-read', 'clipboard-write'].includes(message?.type)) return;
      void this.handle(message).catch(onError);
    });
  }

  post(message) {
    if (this.disposed) return;
    Promise.resolve(this.webview.postMessage(message)).catch(this.onError);
  }

  _notifyTransportDead(detail = {}) {
    if (this.disposed || !this.onTransportDead) return Promise.resolve(false);
    if (this.deadRecoveryInFlight) return this.deadRecoveryInFlight;
    const op = Promise.resolve()
      .then(() => this.onTransportDead(detail))
      .then(res => res !== false)
      .catch(err => {
        try { this.onError(err); } catch (_) {}
        return false;
      })
      .finally(() => {
        if (this.deadRecoveryInFlight === op) this.deadRecoveryInFlight = null;
      });
    this.deadRecoveryInFlight = op;
    return op;
  }

  _acquireHttpSlot(controller) {
    if (this.disposed || controller.signal.aborted) {
      return Promise.reject(controller.signal.reason || new Error('DSH panel request cancelled'));
    }
    if (this.activeHttpCount < MAX_HTTP_REQUESTS) {
      this.activeHttpCount += 1;
      return Promise.resolve();
    }
    if (this.httpWaitQueue.length >= MAX_HTTP_QUEUE) {
      return Promise.reject(new Error('Excessive queued DSH Web requests'));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        settled: false,
        grant: () => {
          if (waiter.settled) return false;
          waiter.settled = true;
          try { controller.signal.removeEventListener?.('abort', onAbort); } catch (_) {}
          this.activeHttpCount += 1;
          resolve();
          return true;
        },
        cancel: err => {
          if (waiter.settled) return;
          waiter.settled = true;
          try { controller.signal.removeEventListener?.('abort', onAbort); } catch (_) {}
          const idx = this.httpWaitQueue.indexOf(waiter);
          if (idx >= 0) this.httpWaitQueue.splice(idx, 1);
          reject(err || new Error('DSH panel request cancelled'));
        },
      };
      const onAbort = () => waiter.cancel(controller.signal.reason || new Error('DSH panel request cancelled'));
      if (typeof controller.signal.addEventListener === 'function') {
        controller.signal.addEventListener('abort', onAbort, { once: true });
      }
      this.httpWaitQueue.push(waiter);
    });
  }

  _releaseHttpSlot() {
    this.activeHttpCount = Math.max(0, this.activeHttpCount - 1);
    while (this.httpWaitQueue.length > 0 && this.activeHttpCount < MAX_HTTP_REQUESTS) {
      const next = this.httpWaitQueue.shift();
      if (next && next.grant()) break;
    }
  }

  async handle(message) {
    if (this.disposed || !Number.isSafeInteger(message?.id) || message.id < 1) return;
    try {
      switch (message.type) {
        case 'http': return await this.handleHttp(message);
        case 'http-abort': this.requests.get(message.id)?.abort(new Error('DSH panel request cancelled')); return;
        case 'ws-open': return this.openSocket(message);
        case 'ws-send': {
          const socket = this.sockets.get(message.id);
          if (socket?.readyState === this.WebSocketImpl.OPEN && typeof message.data === 'string' && Buffer.byteLength(message.data) <= MAX_FRAME_BYTES)
            socket.send(message.data);
          return;
        }
        case 'ws-close': this.sockets.get(message.id)?.close(); return;
        case 'clipboard-read':
        case 'clipboard-write': return await this.handleClipboard(message);
      }
    } catch (error) {
      const text = String(error?.message || error).slice(0, 500);
      if (message.type === 'http') this.post({ type: 'http-err', id: message.id, message: text });
      else if (message.type === 'ws-open') this.post({ type: 'ws-open-res', id: message.id, ok: false, message: text });
      else if (message.type === 'clipboard-read' || message.type === 'clipboard-write')
        this.post({ type: 'clipboard-res', id: message.id, ok: false, message: text });
      else this.onError(error);
    }
  }

  async handleHttp(message) {
    const id = message.id;
    if (this.requests.has(id)) throw new Error('Duplicate or excessive DSH Web requests');
    if (typeof message.url !== 'string' || !message.url.startsWith('/') || message.url.startsWith('//')) throw new Error('Invalid DSH Web path');
    const body = message.body;
    if (body != null && typeof body !== 'string' && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body))
      throw new Error('Unsupported DSH Web request body');
    if (byteLength(body) > MAX_RESPONSE_BYTES) throw new Error('DSH Web request exceeds size limit');

    const controller = new AbortController();
    this.requests.set(id, controller);
    let acquiredSlot = false;
    try {
      await this._acquireHttpSlot(controller);
      acquiredSlot = true;

      const doFetchOnce = () => this.adapter.fetchWebviewResource(message.url, {
        method: message.method,
        headers: sanitizeWebviewRequestHeaders(message.headers),
        body,
        signal: controller.signal,
        redirect: 'manual',
      });

      let response;
      try {
        response = await doFetchOnce();
      } catch (err) {
        if (!controller.signal.aborted && !this.disposed && isTransportDeadError(err) && this.onTransportDead) {
          const recovered = await this._notifyTransportDead({ reason: 'http-conn-dead', url: message.url, error: err });
          if (recovered && !this.disposed && !controller.signal.aborted) {
            response = await doFetchOnce();
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }

      if (response.status === 401 && !controller.signal.aborted && !this.disposed && this.onTransportDead) {
        const recovered = await this._notifyTransportDead({ reason: 'http-401', status: 401, url: message.url });
        if (recovered && !this.disposed && !controller.signal.aborted) {
          response = await doFetchOnce();
        }
      }

      const bodyBytes = await readResponse(response);
      const headers = {};
      for (const key of ['content-type', 'content-length', 'cache-control']) {
        const value = response.headers.get(key);
        if (value) headers[key] = value;
      }
      this.post({
        type: 'http-res', id, status: response.status, statusText: response.statusText || '', headers,
        body: [204, 205, 304].includes(response.status) ? null : bodyBytes,
      });
    } catch (error) {
      this.post({ type: 'http-err', id, message: String(error?.message || error).slice(0, 500) });
    } finally {
      if (this.requests.get(id) === controller) this.requests.delete(id);
      if (acquiredSlot) this._releaseHttpSlot();
    }
  }

  openSocket(message) {
    const id = message.id;
    try {
      if (this.sockets.has(id) || this.sockets.size >= MAX_WEBSOCKETS || !allowedWebSocketPath(message.path))
        throw new Error('Invalid DSH event stream request');
      const auth = this.adapter.webviewTransport();
      const { baseUrl, cookieHeader } = auth;
      const cookie = cookieHeader || auth.cookie || '';
      const base = new URL(baseUrl);
      const target = new URL(message.path, base);
      if (target.origin !== base.origin) throw new Error('Invalid DSH event stream request');
      target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
      const useDirectLoopbackAgent = this.WebSocketImpl === WebSocket && isLoopbackHostname(target.hostname);
      const socket = new this.WebSocketImpl(target, {
        headers: { cookie },
        maxPayload: MAX_FRAME_BYTES,
        perMessageDeflate: false,
        ...(useDirectLoopbackAgent
          ? { agent: target.protocol === 'wss:' ? DIRECT_HTTPS_AGENT : DIRECT_HTTP_AGENT }
          : {}),
      });
      this.sockets.set(id, socket);
      socket.on('open', () => this.post({ type: 'ws-open-res', id, ok: true }));
      socket.on('message', data => {
        if (byteLength(data) > MAX_FRAME_BYTES) { socket.close(1009, 'frame too large'); return; }
        this.post({ type: 'ws-frame', id, data: data.toString() });
      });
      socket.on('close', (code, reason) => {
        this.sockets.delete(id);
        this.post({ type: 'ws-close', id, code, reason: reason.toString().slice(0, 120) });
      });
      if (typeof socket.on === 'function') {
        socket.on('unexpected-response', (_req, res) => {
          if (res?.statusCode === 401) {
            void this._notifyTransportDead({ reason: 'ws-401', status: 401 });
          }
          if (socket.readyState !== this.WebSocketImpl.OPEN) {
            this.post({ type: 'ws-open-res', id, ok: false, message: `HTTP ${res?.statusCode || 0}` });
          }
          try { socket.close(); } catch (_) {}
        });
      }
      socket.on('error', err => {
        if (isTransportDeadError(err)) {
          void this._notifyTransportDead({ reason: 'ws-conn-dead', error: err });
        }
        if (socket.readyState !== this.WebSocketImpl.OPEN) this.post({ type: 'ws-open-res', id, ok: false });
      });
    } catch (error) {
      this.post({ type: 'ws-open-res', id, ok: false, message: String(error?.message || error).slice(0, 300) });
    }
  }

  async handleClipboard(message) {
    if (!this.clipboard) {
      this.post({ type: 'clipboard-res', id: message.id, ok: false, message: 'VS Code clipboard is unavailable' });
      return;
    }
    try {
      if (message.type === 'clipboard-read') {
        this.post({ type: 'clipboard-res', id: message.id, ok: true, text: await this.clipboard.readText() });
      } else if (typeof message.text === 'string' && Buffer.byteLength(message.text) <= 1024 * 1024) {
        await this.clipboard.writeText(message.text);
        this.post({ type: 'clipboard-res', id: message.id, ok: true });
      } else {
        this.post({ type: 'clipboard-res', id: message.id, ok: false, message: 'Clipboard text is invalid or too large' });
      }
    } catch (error) {
      this.post({ type: 'clipboard-res', id: message.id, ok: false, message: String(error?.message || error).slice(0, 300) });
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.listener?.dispose?.();
    for (const waiter of this.httpWaitQueue.splice(0)) {
      try { waiter.cancel(new Error('DSH panel closed')); } catch (_) {}
    }
    for (const request of this.requests.values()) request.abort(new Error('DSH panel closed'));
    this.requests.clear();
    for (const socket of this.sockets.values()) socket.close();
    this.sockets.clear();
  }
}

module.exports = {
  DshPanelTransport,
  allowedWebSocketPath,
  readResponse,
  sanitizeWebviewRequestHeaders,
  MAX_FRAME_BYTES,
  MAX_HTTP_REQUESTS,
  MAX_HTTP_QUEUE,
  MAX_WEBSOCKETS,
};
