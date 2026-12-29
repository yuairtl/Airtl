"use strict";
// Document assembly (T4): fetch the DSH frontend dist from the running server
// into a local cache, rewrite index.html so every asset is same-origin
// (vscode-resource, verified facts F9–F11), and inject the transport bridge.
// The module is vscode-free: asWebviewUri is injected so it stays unit-testable
// with plain node:test.
//
// Why local copies (spike-notes F10/F11): the shell bundle uses relative module
// imports ("./vendor-*.js", "./langs/*.js") and the CSS references KaTeX fonts —
// cross-origin module/font loading needs CORS, which the DSH server does not
// send. Serving the tree via webview.asWebviewUri makes everything same-origin.
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.extractRev = extractRev;
exports.rewriteBootPluginUrls = rewriteBootPluginUrls;
exports.rewriteBootPluginPreloads = rewriteBootPluginPreloads;
exports.assembleDocument = assembleDocument;
const crypto = __importStar(require("node:crypto"));
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const zlib = __importStar(require("node:zlib"));
// Asset references changed shape in dsh 0.1.2-rc.1: the dist index carries
// <base href="/"> and references its own assets RELATIVELY ("./assets/...",
// "./manifest.webmanifest", CSS url("./fonts/...")). Older dists used the
// absolute "/assets/..." forms. Every matcher below accepts both.
const ASSET_REF_RE = /(src|href)="((?:\.\/)?\/?assets\/[^"]+)"/g;
const CSS_URL_RE = /url\(\s*["']?([^)"']+)["']?\s*\)/g;
const SHELL_IMPORT_RE = /\.\/((?:vendor|langs)\/[A-Za-z0-9_.-]+\.js)/g;
// Boot manifest injection changed shape between rc.8 (`window.__DSH_BOOT__ =`)
// and 0.1.1-rc.2 (`globalThis["__DSH_BOOT__"] =`). Match either prefix; the
// capture runs to the closing `</script>`.
const BOOT_RE = /(?:window\.__DSH_BOOT__|globalThis\["__DSH_BOOT__"\])\s*=\s*(\{.*?\})<\/script>/s;
const REV_RE = /"rev"\s*:\s*"([^"]+)"/;
// Server statics: manifest + favicon(s) are referenced relative to <base>.
// 0.1.7-rc.1 added a separate dark favicon, hence the optional suffix.
const SERVER_STATIC_RE = /(src|href)="(?:\.\/)?\/?(manifest\.webmanifest|favicon(?:-[a-z]+)?\.svg)"/g;
// DSH boot-manifest preloads: injectBootManifest (dsh-client-modules >= rc.8)
// emits blocking <script src="/plugins/..."> tags for @deepseek-ai/dsh-client-modules
// and @deepseek-ai/dsh-client-runtime before window.__DSH_BOOT__. They are
// classic scripts (cross-origin OK, spike F2/F14) but must be absolute like
// the JSON entries, or the webview resolves them against vscode-webview://
// and the module-system queue never receives the client-modules registration
// ("Failed to load plugins / HTML did not preload .../client.js").
//
// 0.1.7-rc.1 switched these to the <base href="./">-relative form
// ("plugins/??pkg/client.js;rev=…", no leading slash), so the matcher — and
// the boot-graph rewrite below — accept both shapes.
const PLUGIN_REF_RE = /(src|href)="((?:\.\/)?\/?plugins\/[^"]+)"/g;
const LOCK_STALE_MS = 60000;
const LOCK_POLL_MS = 25;
function decodeHtmlAttrAmp(ref) {
    return typeof ref === "string" ? ref.replace(/&amp;/g, "&") : "";
}
function normalizePluginPath(ref) {
    if (typeof ref !== "string")
        return null;
    const clean = decodeHtmlAttrAmp(ref).trim().replace(/^\.\//, "").replace(/^\//, "");
    if (!clean.startsWith("plugins/") || clean.includes(".."))
        return null;
    return clean;
}
function pluginCacheFileName(cleanPluginPath) {
    return `${crypto.createHash("sha256").update(cleanPluginPath).digest("hex").slice(0, 16)}.js`;
}
function collectPluginBundlePaths(indexHtml) {
    const paths = [];
    const seen = new Set();
    const add = (raw) => {
        const clean = normalizePluginPath(raw);
        if (!clean || seen.has(clean))
            return;
        seen.add(clean);
        paths.push(clean);
    };
    for (const m of indexHtml.matchAll(PLUGIN_REF_RE)) {
        add(m[2]);
    }
    const bootMatch = indexHtml.match(BOOT_RE);
    if (bootMatch) {
        try {
            const graph = JSON.parse(bootMatch[1]);
            for (const batch of graph.batches ?? []) {
                add(batch?.url);
            }
        }
        catch { /* ignore malformed boot json */ }
    }
    return paths;
}
function readPluginCacheIndex(rootDir) {
    const idxPath = path.join(rootDir, "plugin-cache", "index.json");
    if (!fs.existsSync(idxPath))
        return null;
    try {
        const parsed = JSON.parse(fs.readFileSync(idxPath, "utf8"));
        if (!parsed || parsed.schema !== 1 || typeof parsed.files !== "object" || parsed.files === null)
            return null;
        return parsed.files;
    }
    catch {
        return null;
    }
}
/**
 * Normalize one plugin reference ("plugins/??pkg/client.js&rev=…",
 * "./plugins/…", "/plugins/…") into the absolute server URL. Returns null for
 * anything else so callers can leave the original text untouched.
 */
function serverPluginUrl(ref, serverBase) {
    const clean = ref.replace(/^\.\//, "").replace(/^\//, "");
    return clean.startsWith("plugins/") ? `${serverBase}/${clean}` : null;
}
/**
 * Normalize an index asset reference ("./assets/x.js", "/assets/x.js",
 * "assets/x.js") to the server asset path "/assets/x.js". Returns null for
 * anything outside /assets or with ".." segments.
 */
function serverAssetPath(ref) {
    const clean = ref.replace(/^\.\//, "");
    if (!clean.startsWith("/"))
        return clean.startsWith("assets/") ? `/${clean}` : null;
    if (!clean.startsWith("/assets/"))
        return null;
    if (clean.split("/").some((seg) => seg === ".." || seg === "."))
        return null;
    return clean;
}
/**
 * Resolve one CSS url() reference against the CSS file's server path
 * ("/assets/x.css" -> dir "/assets"); Vite emits "./fonts/..." relative refs.
 * Returns the server asset path when the target stays inside /assets.
 */
function resolveCssUrlRef(cssServerPath, ref) {
    if (ref.startsWith("data:") || ref.startsWith("http:") || ref.startsWith("https:"))
        return null;
    const dir = cssServerPath.slice(0, cssServerPath.lastIndexOf("/"));
    const abs = ref.startsWith("/") ? ref : `${dir}/${ref}`;
    const parts = [];
    for (const seg of abs.split("/")) {
        if (seg === "" || seg === ".")
            continue;
        if (seg === "..") {
            if (parts.length === 0)
                return null; // escapes above the root
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    if (parts[0] !== "assets")
        return null; // css assets live under /assets
    return `/${parts.join("/")}`;
}
/**
 * Convert a resolved server asset path ("/assets/fonts/ka.woff2") into a
 * stylesheet-relative POSIX URL ("./fonts/ka.woff2") so cached CSS on disk
 * resolves against each window's own webview stylesheet URL without baking a
 * single window's asWebviewUri authority into the shared cache.
 */
function relativeCssAssetUrl(cssServerPath, assetServerPath) {
    const rel = path.posix.relative(path.posix.dirname(cssServerPath), assetServerPath);
    return rel.startsWith(".") ? rel : `./${rel}`;
}
/** Extract the boot manifest rev from index.html ("" when absent). */
function extractRev(html) {
    const m = html.match(REV_RE);
    return m ? m[1] : "";
}
/**
 * Rewrite the boot graph's plugin URLs to absolute server URLs (F14).
 * Since 0.1.2-rc.1 the manifest also carries a `batches` array
 * ({phase, url: "/plugins/??...", ...}) whose urls need the same treatment;
 * 0.1.7-rc.1 makes every plugin URL <base>-relative ("plugins/??..."), so both
 * shapes are normalized here.
 */
function rewriteBootPluginUrls(html, serverBase, pluginUriMap) {
    const m = html.match(BOOT_RE);
    if (!m)
        return html;
    let graph;
    try {
        graph = JSON.parse(m[1]);
    }
    catch {
        return html;
    }
    const absolutize = (url) => {
        if (typeof url !== "string")
            return undefined;
        const plugin = serverPluginUrl(url, serverBase);
        if (plugin)
            return plugin;
        // Preserve the pre-0.1.7 behavior exactly: any other "/"-rooted server path
        // in the graph was prefixed with the server base too. Returning undefined
        // leaves the original value untouched.
        return url.startsWith("/") ? `${serverBase}${url}` : undefined;
    };
    const resolveCachedOrAbs = (url) => {
        if (pluginUriMap && typeof url === "string") {
            const clean = normalizePluginPath(url);
            if (clean && pluginUriMap.has(clean))
                return pluginUriMap.get(clean);
        }
        return absolutize(url);
    };
    for (const entry of graph.entries ?? []) {
        entry.url = resolveCachedOrAbs(entry.url) ?? entry.url;
    }
    for (const batch of graph.batches ?? []) {
        batch.url = resolveCachedOrAbs(batch.url) ?? batch.url;
    }
    const next = JSON.stringify(graph).replaceAll("<", "\\u003c");
    return html.replace(m[1], next);
}
/**
 * Rewrite the boot-manifest preload script tags to local webview URIs when
 * cached (bypassing DSH 0.3+ Sec-Fetch-Site: cross-site 403 fence on /plugins/)
 * or absolute server URLs as fallback.
 */
function rewriteBootPluginPreloads(html, serverBase, pluginUriMap) {
    return html.replace(PLUGIN_REF_RE, (m, attr, url) => {
        if (pluginUriMap) {
            const clean = normalizePluginPath(url);
            if (clean && pluginUriMap.has(clean)) {
                const escaped = String(pluginUriMap.get(clean)).replace(/&/g, "&amp;");
                return `${attr}="${escaped}"`;
            }
        }
        const abs = serverPluginUrl(url, serverBase);
        return abs ? `${attr}="${abs}"` : m;
    });
}
function buildCsp(cspSource) {
    return [
        "default-src 'none'",
        `script-src 'unsafe-inline' 'unsafe-eval' ${cspSource} http://127.0.0.1:* http://localhost:*`,
        `style-src 'unsafe-inline' ${cspSource}`,
        `img-src ${cspSource} data: http://127.0.0.1:*`,
        `font-src ${cspSource} data:`,
        "connect-src 'none'",
        "frame-src 'none'",
        "worker-src 'none'",
    ].join("; ");
}
function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err?.code === "EPERM";
    }
}
async function withDistLock(distRootPath, fn) {
    const lockPath = `${distRootPath}.lock`;
    fs.mkdirSync(path.dirname(distRootPath), { recursive: true });
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    for (;;) {
        try {
            const fd = fs.openSync(lockPath, "wx");
            try {
                fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }));
            }
            finally {
                fs.closeSync(fd);
            }
            break;
        }
        catch (err) {
            if (err?.code !== "EEXIST")
                throw err;
            let stale = false;
            try {
                const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
                if (!isProcessAlive(info?.pid) || (typeof info?.startedAt === "number" && Date.now() - info.startedAt > LOCK_STALE_MS)) {
                    stale = true;
                }
            }
            catch {
                try {
                    const stat = fs.statSync(lockPath);
                    if (Date.now() - stat.mtimeMs > LOCK_STALE_MS)
                        stale = true;
                }
                catch {
                    continue;
                }
            }
            if (stale) {
                try {
                    fs.rmSync(lockPath, { force: true });
                }
                catch { /* cleaned up concurrently */ }
                continue;
            }
            await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
        }
    }
    try {
        return await fn();
    }
    finally {
        try {
            const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
            if (info?.token === token)
                fs.rmSync(lockPath, { force: true });
        }
        catch { /* already removed */ }
    }
}
function copyTreeAtomically(srcDir, destDir) {
    fs.mkdirSync(destDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        if (entry.name === "rev.txt")
            continue;
        const srcPath = path.join(srcDir, entry.name);
        const destPath = path.join(destDir, entry.name);
        if (entry.isDirectory()) {
            copyTreeAtomically(srcPath, destPath);
        }
        else {
            const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            fs.copyFileSync(srcPath, tmpPath);
            try {
                fs.renameSync(tmpPath, destPath);
            }
            catch {
                fs.copyFileSync(tmpPath, destPath);
                fs.rmSync(tmpPath, { force: true });
            }
        }
    }
}
function commitStagingDir(stagingDir, distRootPath, rev) {
    fs.writeFileSync(path.join(stagingDir, "rev.txt"), rev);
    if (!fs.existsSync(distRootPath)) {
        fs.renameSync(stagingDir, distRootPath);
        return;
    }
    const backupDir = `${distRootPath}.old-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let movedOriginal = false;
    try {
        fs.renameSync(distRootPath, backupDir);
        movedOriginal = true;
        fs.renameSync(stagingDir, distRootPath);
        fs.rmSync(backupDir, { recursive: true, force: true });
        return;
    }
    catch {
        if (movedOriginal && !fs.existsSync(distRootPath) && fs.existsSync(backupDir)) {
            try {
                fs.renameSync(backupDir, distRootPath);
            }
            catch { /* fall back to atomic file overlay below */ }
        }
        if (fs.existsSync(backupDir)) {
            try {
                fs.rmSync(backupDir, { recursive: true, force: true });
            }
            catch { /* ignore open directory handle */ }
        }
    }
    copyTreeAtomically(stagingDir, distRootPath);
    const revFile = path.join(distRootPath, "rev.txt");
    const revTmp = `${revFile}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(revTmp, rev);
    try {
        fs.renameSync(revTmp, revFile);
    }
    catch {
        fs.writeFileSync(revFile, rev);
        fs.rmSync(revTmp, { force: true });
    }
}
/**
 * Shared in-flight guard per distRootPath, combined with a cross-process
 * lock file (`${distRootPath}.lock`) and staging directory swap so multiple
 * panels or VS Code Extension Host processes never clobber an active distRootPath.
 */
const distDownloadsInFlight = new Map();
function isCachedDistComplete(rootDir, indexHtml) {
    for (const m of indexHtml.matchAll(ASSET_REF_RE)) {
        const srv = serverAssetPath(m[2]);
        if (!srv)
            continue;
        const assetFile = path.join(rootDir, srv);
        if (!fs.existsSync(assetFile))
            return false;
        if (/\/index-[\w-]+\.js$/.test(srv)) {
            try {
                const text = fs.readFileSync(assetFile, "utf8");
                for (const sm of text.matchAll(SHELL_IMPORT_RE)) {
                    if (!fs.existsSync(path.join(rootDir, "/assets/" + sm[1])))
                        return false;
                }
            }
            catch {
                return false;
            }
        }
    }
    const wantedPlugins = collectPluginBundlePaths(indexHtml);
    if (wantedPlugins.length > 0) {
        const cachedIdx = readPluginCacheIndex(rootDir);
        if (!cachedIdx)
            return false;
        for (const clean of wantedPlugins) {
            if (!Object.prototype.hasOwnProperty.call(cachedIdx, clean))
                return false;
            const fname = cachedIdx[clean];
            if (typeof fname === "string" && fname.length > 0) {
                if (!fs.existsSync(path.join(rootDir, "plugin-cache", fname)))
                    return false;
            }
        }
    }
    return true;
}
/**
 * Fetch + cache the dist tree, then assemble the webview document.
 * Caching key: the boot manifest rev — a DSH upgrade (new rev) triggers a
 * fresh download; an unchanged rev reuses the cached tree.
 */
async function assembleDocument(opts) {
    const { serverBase, distRootPath, asWebviewUri, bridgeClientJs, cspSource, themeDark, chromeHtml, log } = opts;
    const fetchImpl = opts.fetchImpl ?? fetch;
    const cookie = opts.cookie;
    const logf = log ?? (() => { });
    // Every server fetch carries the browser-session cookie when one was minted
    // (dsh 0.1.2+); without it / (and any fenced path) answers 401.
    const doFetch = (url) => fetchImpl(url, cookie ? { headers: { cookie } } : undefined);
    let indexRes;
    const maxAttempts = 6;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            indexRes = await doFetch(serverBase + "/");
            if (indexRes.ok)
                break;
            if (attempt < maxAttempts && (indexRes.status === 404 || indexRes.status === 502 || indexRes.status === 503)) {
                logf(`index fetch returned HTTP ${indexRes.status}; retrying (${attempt}/${maxAttempts})…`);
                await new Promise((r) => setTimeout(r, 200 * attempt));
                continue;
            }
        }
        catch (fetchErr) {
            if (attempt < maxAttempts) {
                logf(`index fetch error (${fetchErr.message || fetchErr}); retrying (${attempt}/${maxAttempts})…`);
                await new Promise((r) => setTimeout(r, 200 * attempt));
                continue;
            }
            throw fetchErr;
        }
        break;
    }
    if (!indexRes || !indexRes.ok)
        throw new Error(`failed to fetch ${serverBase}/ (HTTP ${indexRes?.status || "unknown"})`);
    const indexHtml = await indexRes.text();
    const rev = extractRev(indexHtml);
    const resolvedRoot = path.resolve(distRootPath);
    const revFile = path.join(resolvedRoot, "rev.txt");
    const readCachedRev = () => (fs.existsSync(revFile) ? fs.readFileSync(revFile, "utf8") : null);
    let downloaded = false;
    if (readCachedRev() !== rev || !isCachedDistComplete(resolvedRoot, indexHtml)) {
        let inFlight = distDownloadsInFlight.get(resolvedRoot);
        if (!inFlight) {
            inFlight = withDistLock(resolvedRoot, async () => {
                const cachedUnderLock = readCachedRev();
                if (cachedUnderLock === rev && isCachedDistComplete(resolvedRoot, indexHtml))
                    return false;
                const stagingDir = `${resolvedRoot}.staging-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                logf(`dist rev changed (${cachedUnderLock || "none"} -> ${rev}); re-downloading`);
                fs.mkdirSync(stagingDir, { recursive: true });
                try {
                    await downloadTree(serverBase, stagingDir, indexHtml, doFetch, logf);
                    commitStagingDir(stagingDir, resolvedRoot, rev);
                }
                finally {
                    if (fs.existsSync(stagingDir))
                        fs.rmSync(stagingDir, { recursive: true, force: true });
                }
                return true;
            }).finally(() => {
                if (distDownloadsInFlight.get(resolvedRoot) === inFlight)
                    distDownloadsInFlight.delete(resolvedRoot);
            });
            distDownloadsInFlight.set(resolvedRoot, inFlight);
        }
        // Concurrent callers wait for the shared download instead of racing it.
        downloaded = await inFlight;
    }
    let html = indexHtml;
    // Asset refs (module script, modulepreload, stylesheets): local webview
    // URIs, whether the dist wrote "/assets/x" (pre-0.1.2) or "./assets/x" with
    // <base href="/"> (0.1.2+). The local tree also serves the <base>-relative
    // refs as webview resources.
    html = html.replace(ASSET_REF_RE, (m, attr, ref) => {
        const srv = serverAssetPath(ref);
        if (!srv)
            return m;
        return `${attr}="${asWebviewUri(path.join(distRootPath, srv))}"`;
    });
    html = html.replace(SERVER_STATIC_RE, (_m, attr, name) => `${attr}="${serverBase}/${name}"`);
    const pluginUriMap = new Map();
    const cachedPluginIdx = readPluginCacheIndex(resolvedRoot);
    if (cachedPluginIdx) {
        for (const [clean, fname] of Object.entries(cachedPluginIdx)) {
            if (typeof fname !== "string" || !fname)
                continue;
            const localPath = path.join(distRootPath, "plugin-cache", fname);
            if (fs.existsSync(path.join(resolvedRoot, "plugin-cache", fname))) {
                pluginUriMap.set(clean, asWebviewUri(localPath));
            }
        }
    }
    html = rewriteBootPluginUrls(html, serverBase, pluginUriMap);
    html = rewriteBootPluginPreloads(html, serverBase, pluginUriMap);
    const presetStmt = opts.clearSessionPreset
        ? `try { localStorage.removeItem("dsh.sessions.current"); } catch (e) { if (typeof console !== "undefined") console.error("[dsh] session preset clear failed", e); };`
        : opts.sessionPreset
        ? `try { localStorage.setItem("dsh.sessions.current", ${JSON.stringify(opts.sessionPreset)}); } catch (e) { if (typeof console !== "undefined") console.error("[dsh] session preset failed", e); };`
        : "";
    const bootScript = `<script>window.__DSH_BRIDGE__ = ${JSON.stringify({ serverBase, ...(themeDark !== undefined ? { dark: themeDark } : {}) })};${presetStmt}${bridgeClientJs}<\/script>`;
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${buildCsp(cspSource)}">`;
    // Attribute-tolerant head injection (DSH's <head> may gain attributes later).
    html = html.replace(/<head\b[^>]*>/i, (m) => `${m}${cspMeta}${bootScript}`);
    if (chromeHtml)
        html = html.replace("</body>", `${chromeHtml}</body>`);
    return { html, distRev: rev, downloaded };
}
/**
 * Download the /assets tree into targetRootPath, rewriting CSS url() references
 * (absolute "/assets/..." pre-0.1.2, relative "./fonts/..." since 0.1.2) to
 * stylesheet-relative paths so cached CSS never embeds a single window's
 * webview origin. `fetchOne` already carries the session cookie when one exists.
 */
async function downloadTree(serverBase, targetRootPath, indexHtml, fetchOne, log) {
    const queue = [];
    const seen = new Set();
    for (const m of indexHtml.matchAll(ASSET_REF_RE)) {
        const srv = serverAssetPath(m[2]);
        if (srv)
            queue.push(srv);
    }
    while (queue.length > 0) {
        const url = queue.shift();
        if (seen.has(url))
            continue;
        seen.add(url);
        if (!url.startsWith("/assets/") || url.includes("..")) {
            log(`skip suspicious asset url ${url}`);
            continue;
        }
        const fsPath = path.join(targetRootPath, url);
        fs.mkdirSync(path.dirname(fsPath), { recursive: true });
        const res = await fetchOne(serverBase + url);
        if (!res.ok) {
            log(`skip ${url} (HTTP ${res.status})`);
            continue;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        fs.writeFileSync(fsPath, buf);
        if (url.endsWith(".css")) {
            let text = buf.toString("utf8");
            let rewritten = false;
            text = text.replace(CSS_URL_RE, (m, ref) => {
                const asset = resolveCssUrlRef(url, ref.trim());
                if (!asset)
                    return m; // data:/http: or outside /assets — leave untouched
                queue.push(asset); // ensure the font/image is downloaded too
                const nextUrl = `url(${relativeCssAssetUrl(url, asset)})`;
                if (nextUrl !== m)
                    rewritten = true;
                return nextUrl;
            });
            if (rewritten)
                fs.writeFileSync(fsPath, text);
        }
        else if (/\/index-[\w-]+\.js$/.test(url)) {
            // Shell bundle: its relative imports must exist in the local tree.
            const text = buf.toString("utf8");
            for (const m of text.matchAll(SHELL_IMPORT_RE))
                queue.push("/assets/" + m[1]);
        }
    }
    // Mirror boot plugin preload & batch bundles locally via Extension Host HTTP
    // so VS Code webview loads them same-origin via asWebviewUri, avoiding the
    // DSH 0.3+ Sec-Fetch-Site: cross-site HTTP 403 fence on /plugins/.
    const pluginPaths = collectPluginBundlePaths(indexHtml);
    if (pluginPaths.length > 0) {
        const pluginDir = path.join(targetRootPath, "plugin-cache");
        fs.mkdirSync(pluginDir, { recursive: true });
        const pluginIndex = {};
        for (const clean of pluginPaths) {
            try {
                const res = await fetchOne(`${serverBase}/${clean}`);
                if (!res.ok) {
                    pluginIndex[clean] = "";
                    log(`skip plugin cache /${clean} (HTTP ${res.status})`);
                    continue;
                }
                let buf = Buffer.from(await res.arrayBuffer());
                if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
                    buf = zlib.gunzipSync(buf);
                }
                const fname = pluginCacheFileName(clean);
                fs.writeFileSync(path.join(pluginDir, fname), buf);
                pluginIndex[clean] = fname;
            }
            catch (err) {
                pluginIndex[clean] = "";
                log(`skip plugin cache /${clean} (${err?.message || err})`);
            }
        }
        fs.writeFileSync(path.join(pluginDir, "index.json"), JSON.stringify({ schema: 1, files: pluginIndex }));
    }
}
//# sourceMappingURL=documentAssembly.js.map
