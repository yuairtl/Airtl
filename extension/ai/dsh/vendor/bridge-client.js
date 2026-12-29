// Transport bridge — webview side (T5/T6/T7).
// Runs inside the webview document, BEFORE the DSH shell bundle. It shims
// fetch / WebSocket / navigator.clipboard so that every same-origin request
// (the DSH frontend resolves its API base to location.origin) is relayed
// through postMessage to the extension host, which performs the real call
// against the local dsh server (Node requests pass the /api trust fence).
//
// Protocol (webview -> host): http / http-abort / ws-open / ws-send / ws-close
//                            / clipboard-write / clipboard-read
//          (host -> webview): http-res / http-err / ws-open-res / ws-frame
//                            / ws-close / clipboard-res / server-status
(function () {
  "use strict";
  var bridge = window.__DSH_BRIDGE__ || { serverBase: "" };
  var vscode = acquireVsCodeApi();
  var nextId = 1;

  // ------------------------------------------------- loopback seam (settings)
  // DSH only creates its settings controller on a loopback page
  // (dsh-client-connection/lib/client.js:6344):
  //   isLoopback = transport?.ownsHost === true || pageLocation === void 0
  //                || isLoopbackHostname(pageLocation.hostname)
  // and derives settings persistence from the same flag
  // (dsh-client-ui-settings/lib/client.js:1345):
  //   persistence = isLoopback ? "host" : "memory"
  // An embedded page never has a loopback origin (vscode-webview://…), so
  // Settings reported "settings are unavailable in this browser" and every
  // preference stayed in memory. `__DSH_TRANSPORT__` is read-only in DSH
  // (never pre-populated) and its only use here is `ownsHost`: declaring the
  // embedding shell as the host owner — the server IS loopback, only the page
  // origin is not. Its fetch/openStream are left undefined on purpose, so
  // createWebConnectionRpc falls back to the page's (shimmed) fetch and the
  // WebSocket stream mux — the normal browser path. Non-destructive: a
  // transport already provided by a host wins.
  if (!window.__DSH_TRANSPORT__) window.__DSH_TRANSPORT__ = { ownsHost: true };
  var pendingHttp = new Map(); // id -> { resolve, reject }
  var pendingClipboard = new Map(); // id -> { resolve, reject }
  var sockets = []; // BridgeWebSocket registry by _id

  function post(msg) {
    vscode.postMessage(msg);
  }

  function isSameOrigin(urlStr) {
    try {
      return new URL(urlStr, location.href).origin === location.origin;
    } catch (_e) {
      return false;
    }
  }

  // fetch() inputs can be a string, a URL object (what the DSH client passes),
  // or a Request — normalize to a URL string. URL objects expose `.href`,
  // NOT `.url`; reading `.url` yields undefined and resolves to "/undefined".
  function toUrlString(input) {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    if (input && typeof input.url === "string") return input.url;
    return String(input);
  }

  // -------------------------------------- prefers-color-scheme shim (R7 fix)
  // The embedded page's client connection sees a non-loopback page origin
  // (vscode-webview://), so its settings scope runs in "memory" mode and
  // never adopts ui-theme.preference — the theme stays on "system", which
  // resolves through matchMedia("(prefers-color-scheme: dark)"). Shimming
  // that query to follow the VS Code theme makes the boot script AND the
  // ThemeRuntime resolve dark/light correctly.
  var realMatchMedia = (window.matchMedia || function () {
    return { matches: false, media: "", addEventListener: function () {}, removeEventListener: function () {}, addListener: function () {}, removeListener: function () {} };
  }).bind(window);
  var DARK_QUERY = "(prefers-color-scheme: dark)";
  var darkOverride; // undefined = real media; boolean = forced by VS Code theme
  var mediaListeners = new Set();
  window.matchMedia = function (query) {
    if (query !== DARK_QUERY) return realMatchMedia(query);
    return {
      get matches() {
        return darkOverride === undefined ? realMatchMedia(DARK_QUERY).matches : darkOverride;
      },
      media: DARK_QUERY,
      addEventListener: function (type, fn) { if (type === "change") mediaListeners.add(fn); },
      removeEventListener: function (type, fn) { if (type === "change") mediaListeners.delete(fn); },
      addListener: function (fn) { mediaListeners.add(fn); },
      removeListener: function (fn) { mediaListeners.delete(fn); },
    };
  };
  if (bridge.dark !== undefined) darkOverride = !!bridge.dark;

  function isServerBaseUrl(urlStr) {
    if (!bridge.serverBase) return false;
    try {
      return new URL(urlStr, location.href).origin === new URL(bridge.serverBase).origin;
    } catch (_e) {
      return false;
    }
  }

  function extractPluginPath(urlStr) {
    if (typeof urlStr !== "string" || !urlStr) return null;
    try {
      var parsed = new URL(urlStr, location.href);
      var sameOrServer = parsed.origin === location.origin || isServerBaseUrl(urlStr);
      if (sameOrServer && parsed.pathname.indexOf("/plugins/") === 0) {
        return parsed.pathname + parsed.search;
      }
    } catch (_e) {
      /* ignore malformed URLs */
    }
    return null;
  }

  // ------------------------------------------------------------------ fetch
  var nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var urlStr = toUrlString(input);
    if (!isSameOrigin(urlStr) && !isServerBaseUrl(urlStr)) return nativeFetch(input, init);

    var url = new URL(urlStr, location.href);
    var method = (init && init.method) || (input && input.method) || "GET";
    var headers = init && init.headers ? normalizeHeaders(init.headers) : undefined;
    var body = init && init.body != null ? normalizeBody(init.body) : undefined;
    var signal = init && init.signal;
    var id = nextId++;

    return new Promise(function (resolve, reject) {
      var onAbort = function () {
        if (pendingHttp.delete(id)) {
          post({ type: "http-abort", id: id });
          reject(new DOMException("Aborted", "AbortError"));
        }
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      pendingHttp.set(id, { resolve: resolve, reject: reject });
      post({
        type: "http",
        id: id,
        method: method,
        url: url.pathname + url.search,
        headers: headers,
        body: body,
      });
    });
  };

  function normalizeHeaders(headers) {
    if (headers instanceof Headers) return Object.fromEntries(headers.entries());
    if (Array.isArray(headers)) return Object.fromEntries(headers);
    return headers;
  }

  // The DSH RPC carrier always posts JSON strings; binary bodies (downloads)
  // are the response side. Blob/FormData fall back to no body for MVP.
  function normalizeBody(body) {
    if (typeof body === "string" || body instanceof ArrayBuffer) return body;
    if (ArrayBuffer.isView(body)) return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
    return null;
  }

  // ------------------------------------------------------------------- ws
  function BridgeWebSocket(url) {
    this.url = url;
    this.readyState = BridgeWebSocket.CONNECTING;
    this._id = nextId++;
    this._listeners = { open: [], message: [], close: [], error: [] };
    sockets.push(this);
    var parsed = new URL(url);
    post({ type: "ws-open", id: this._id, path: parsed.pathname + parsed.search });
  }
  BridgeWebSocket.CONNECTING = 0;
  BridgeWebSocket.OPEN = 1;
  BridgeWebSocket.CLOSING = 2;
  BridgeWebSocket.CLOSED = 3;
  BridgeWebSocket.prototype.addEventListener = function (type, fn) {
    if (this._listeners[type]) this._listeners[type].push(fn);
  };
  BridgeWebSocket.prototype.removeEventListener = function (type, fn) {
    if (!this._listeners[type]) return;
    this._listeners[type] = this._listeners[type].filter(function (f) { return f !== fn; });
  };
  BridgeWebSocket.prototype._fire = function (type, event) {
    this._listeners[type].forEach(function (fn) { fn(event); });
  };
  BridgeWebSocket.prototype.close = function () {
    if (this.readyState === BridgeWebSocket.CLOSED || this.readyState === BridgeWebSocket.CLOSING) return;
    this.readyState = BridgeWebSocket.CLOSING;
    post({ type: "ws-close", id: this._id });
  };
  BridgeWebSocket.prototype.send = function (data) {
    post({ type: "ws-send", id: this._id, data: String(data) });
  };
  function findSocket(id) {
    for (var i = 0; i < sockets.length; i++) if (sockets[i]._id === id) return sockets[i];
    return undefined;
  }
  window.WebSocket = BridgeWebSocket;

  // --------------------------------------- dynamic /plugins/ <script> relay
  // DSH 0.3+ enforces a Sec-Fetch-Site: cross-site HTTP 403 fence on /plugins/.
  // Boot batches are cached locally via asWebviewUri; any on-demand lazy chunk
  // or HMR <script src=".../plugins/..."> inserted at runtime is fetched over
  // the Extension Host HTTP bridge (no Sec-Fetch-Site) and executed inline.
  function relayPluginScript(parent, insertFn, el) {
    var pluginPath = el && el.tagName === "SCRIPT" ? extractPluginPath(el.getAttribute("src") || el.src) : null;
    if (!pluginPath) return false;
    window.fetch(new URL(pluginPath, location.origin).href).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.text();
    }).then(function (code) {
      el.removeAttribute("src");
      el.textContent = code + "\n//# sourceURL=" + pluginPath;
      insertFn(parent, el);
      try {
        el.dispatchEvent(new Event("load"));
      } catch (_e) {}
    }).catch(function () {
      try {
        el.dispatchEvent(new Event("error"));
      } catch (_e) {}
    });
    return true;
  }

  try {
    var origAppendChild = Node.prototype.appendChild;
    Node.prototype.appendChild = function (node) {
      if (relayPluginScript(this, function (p, n) { origAppendChild.call(p, n); }, node)) return node;
      return origAppendChild.call(this, node);
    };
    var origInsertBefore = Node.prototype.insertBefore;
    Node.prototype.insertBefore = function (node, ref) {
      if (relayPluginScript(this, function (p, n) { origInsertBefore.call(p, n, ref); }, node)) return node;
      return origInsertBefore.call(this, node, ref);
    };
    if (typeof Element !== "undefined" && Element.prototype.append) {
      var origAppend = Element.prototype.append;
      Element.prototype.append = function () {
        var remaining = [];
        for (var i = 0; i < arguments.length; i++) {
          var arg = arguments[i];
          if (!relayPluginScript(this, function (p, n) { origAppendChild.call(p, n); }, arg)) {
            remaining.push(arg);
          }
        }
        if (remaining.length > 0) origAppend.apply(this, remaining);
      };
    }
  } catch (_e) {
    console.error("[dsh-bridge] dynamic plugin script relay failed", _e);
  }

  // ------------------------------------------------------------- clipboard
  try {
    var clipboardShim = {
      writeText: function (text) {
        return new Promise(function (resolve, reject) {
          var id = nextId++;
          pendingClipboard.set(id, { resolve: resolve, reject: reject });
          post({ type: "clipboard-write", id: id, text: String(text) });
        });
      },
      readText: function () {
        return new Promise(function (resolve, reject) {
          var id = nextId++;
          pendingClipboard.set(id, { resolve: resolve, reject: reject });
          post({ type: "clipboard-read", id: id });
        });
      },
    };
    Object.defineProperty(navigator, "clipboard", { value: clipboardShim, configurable: true });
  } catch (_e) {
    console.error("[dsh-bridge] clipboard shim failed", _e);
  }

  // ---------------------------------------------------------- host -> page
  window.addEventListener("message", function (event) {
    var msg = event.data;
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "http-res": {
        var hp = pendingHttp.get(msg.id);
        if (!hp) break;
        pendingHttp.delete(msg.id);
        hp.resolve(
          new Response(msg.body != null ? msg.body : null, {
            status: msg.status,
            statusText: msg.statusText,
            headers: msg.headers,
          })
        );
        break;
      }
      case "http-err": {
        var he = pendingHttp.get(msg.id);
        if (!he) break;
        pendingHttp.delete(msg.id);
        he.reject(new Error(msg.message));
        break;
      }
      case "ws-open-res": {
        var wsOpen = findSocket(msg.id);
        if (!wsOpen) break;
        wsOpen.readyState = BridgeWebSocket.OPEN;
        wsOpen._fire("open", {});
        break;
      }
      case "ws-frame": {
        var wsFrame = findSocket(msg.id);
        if (!wsFrame) break;
        wsFrame._fire("message", { data: msg.data });
        break;
      }
      case "ws-close": {
        var wsClose = findSocket(msg.id);
        if (!wsClose) break;
        wsClose.readyState = BridgeWebSocket.CLOSED;
        wsClose._fire("close", { code: msg.code, reason: msg.reason });
        var wsIdx = sockets.indexOf(wsClose);
        if (wsIdx !== -1) sockets.splice(wsIdx, 1);
        break;
      }
      case "clipboard-res": {
        var cp = pendingClipboard.get(msg.id);
        if (!cp) break;
        pendingClipboard.delete(msg.id);
        if (msg.ok) cp.resolve(msg.text !== undefined ? msg.text : undefined);
        else cp.reject(new Error(msg.message || "clipboard operation failed"));
        break;
      }
      case "theme-preference": {
        darkOverride = !!msg.dark;
        mediaListeners.forEach(function (fn) {
          try {
            fn({ matches: darkOverride, media: DARK_QUERY });
          } catch (_e) {
            /* listener isolation */
          }
        });
        break;
      }
      default:
        break;
    }
  });
})();
