'use strict';

// DEC-4 Permitted Layer 4 Webview UI Loopback Proxy Helper.
// Uses explicit direct `http.Agent` / `https.Agent` (`keepAlive: true`) via
// `http.request` / `https.request` for loopback (`127.0.0.1` / `localhost` / `[::1]`)
// so global `HTTP_PROXY` / `HTTPS_PROXY` (Clash / v2ray) can NEVER hijack
// local DSH Webview asset or API requests into fake 404/502 responses (`G-02`).
// Contains zero AI orchestration or session management logic.

const http = require('node:http');
const https = require('node:https');

const FORBIDDEN_AUTH_HEADERS = new Set(['cookie', 'host', 'authorization', 'proxy-authorization']);

const DIRECT_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 64 });
const DIRECT_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 64 });
const INITIAL_GLOBAL_FETCH = globalThis.fetch;

function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

function shouldUseInjectedTestFetch() {
  if (typeof globalThis.fetch !== 'function' || globalThis.fetch === INITIAL_GLOBAL_FETCH) {
    return false;
  }
  const proxyEnv = String(
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    '',
  ).trim();
  if (proxyEnv && /:(?:1|9)(?:\/|$)/.test(proxyEnv)) {
    return false;
  }
  return true;
}

function buildAuthHeaders(cookie, extra) {
  const headers = {};
  if (extra && typeof extra === 'object') {
    const entries = typeof extra.entries === 'function' ? [...extra.entries()] : Object.entries(extra);
    for (const [key, value] of entries) {
      if (typeof key !== 'string' || value === undefined || value === null) continue;
      if (FORBIDDEN_AUTH_HEADERS.has(key.trim().toLowerCase())) continue;
      headers[key] = value;
    }
  }
  if (cookie) headers.cookie = cookie;
  return headers;
}

function resolveLoopbackUrl(hostUrl, urlOrPath) {
  if (!hostUrl) throw new Error('DSH Host URL is unavailable; connect first');
  let base;
  let resolved;
  try {
    base = new URL(hostUrl);
    resolved = new URL(String(urlOrPath ?? ''), base);
  } catch (_) {
    throw new Error('Invalid DSH loopback URL');
  }
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') ||
      (resolved.protocol !== 'http:' && resolved.protocol !== 'https:')) {
    throw new Error('DSH loopback URL must use http or https protocol');
  }
  if (resolved.origin !== base.origin) {
    throw new Error('Cross-origin DSH loopback request rejected');
  }
  return resolved.toString();
}

function normalizeRequestBodyBuffer(body) {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError('Unsupported loopback request body type');
}

function createFetchCompatibleHeaders(rawHeaders) {
  const normalized = {};
  for (const [key, val] of Object.entries(rawHeaders || {})) {
    if (val === undefined) continue;
    normalized[key.toLowerCase()] = Array.isArray(val) ? val.join(', ') : String(val);
  }
  return {
    get(name) {
      if (typeof name !== 'string') return null;
      const hit = normalized[name.toLowerCase()];
      return hit === undefined ? null : hit;
    },
    has(name) {
      return typeof name === 'string' && Object.prototype.hasOwnProperty.call(normalized, name.toLowerCase());
    },
    entries() {
      return Object.entries(normalized)[Symbol.iterator]();
    },
    [Symbol.iterator]() {
      return Object.entries(normalized)[Symbol.iterator]();
    },
  };
}

function directLoopbackRequest(urlStr, init = {}) {
  const target = new URL(urlStr);
  const isHttps = target.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = isHttps ? DIRECT_HTTPS_AGENT : DIRECT_HTTP_AGENT;
  const method = typeof init.method === 'string' && init.method.trim() ? init.method.trim().toUpperCase() : 'GET';
  const signal = init.signal || null;
  const bodyBuf = normalizeRequestBodyBuffer(init.body);
  const reqHeaders = { ...(init.headers || {}) };
  if (bodyBuf && reqHeaders['content-length'] === undefined && reqHeaders['Content-Length'] === undefined) {
    reqHeaders['content-length'] = String(bodyBuf.byteLength);
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      reject(abortErr);
      return;
    }

    let settled = false;
    let onAbort = null;
    const cleanup = () => {
      if (signal && onAbort) {
        try { signal.removeEventListener?.('abort', onAbort); } catch (_) {}
        onAbort = null;
      }
    };
    const finish = val => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const fail = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = transport.request(target, {
      method,
      headers: reqHeaders,
      agent,
    }, res => {
      const chunks = [];
      res.on('error', fail);
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const status = res.statusCode || 0;
        const headers = createFetchCompatibleHeaders(res.headers);
        finish({
          status,
          statusText: res.statusMessage || '',
          ok: status >= 200 && status < 300,
          headers,
          async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          },
          async text() {
            return buf.toString('utf8');
          },
          async json() {
            return JSON.parse(buf.toString('utf8'));
          },
        });
      });
    });

    if (signal) {
      onAbort = () => {
        const abortErr = signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
        try { req.destroy(abortErr); } catch (_) {}
        fail(abortErr);
      };
      if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    req.on('error', fail);
    if (bodyBuf && bodyBuf.byteLength > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

function executeLoopbackOrRemote(resolvedUrl, init = {}) {
  const parsed = new URL(resolvedUrl);
  if (isLoopbackHostname(parsed.hostname) && !shouldUseInjectedTestFetch()) {
    return directLoopbackRequest(resolvedUrl, init);
  }
  return fetch(resolvedUrl, {
    ...init,
    redirect: 'manual',
  });
}

function fetchWebviewIndex(state) {
  const resolved = resolveLoopbackUrl(state.hostUrl, '/');
  return executeLoopbackOrRemote(resolved, {
    method: 'GET',
    headers: buildAuthHeaders(state.cookie),
  });
}

function fetchWebviewResource(state, urlOrPath, init = {}) {
  const { headers: extraHeaders, redirect: _ignoredRedirect, ...rest } = init || {};
  const resolved = resolveLoopbackUrl(state.hostUrl, urlOrPath);
  return executeLoopbackOrRemote(resolved, {
    ...rest,
    headers: buildAuthHeaders(state.cookie, extraHeaders),
  });
}

function uploadFileBinary(state, { sessionId, name, stream, signal }) {
  const target = new URL(resolveLoopbackUrl(state.hostUrl, '/api/session/uploadFileBinary'));
  target.searchParams.set('sessionId', sessionId);
  target.searchParams.set('name', name);
  const isHttps = target.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = isLoopbackHostname(target.hostname)
    ? (isHttps ? DIRECT_HTTPS_AGENT : DIRECT_HTTP_AGENT)
    : undefined;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    const fail = err => { if (!settled) { settled = true; reject(err); } };
    const req = transport.request(target, {
      method: 'POST',
      headers: buildAuthHeaders(state.cookie, { 'content-type': 'application/octet-stream' }),
      signal,
      ...(agent ? { agent } : {}),
    }, res => {
      const chunks = [];
      res.on('error', fail);
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => finish({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail);
    stream.on('error', err => { try { req.destroy(err); } catch (_) {} fail(err); });
    stream.pipe(req);
  });
}

module.exports = {
  DIRECT_HTTP_AGENT,
  DIRECT_HTTPS_AGENT,
  isLoopbackHostname,
  buildAuthHeaders,
  resolveLoopbackUrl,
  fetchWebviewIndex,
  fetchWebviewResource,
  uploadFileBinary,
};
