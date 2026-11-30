// Author: Airtl yu

// Contact: yuairtl@outlook.com
// main.js — Block Design 单模块作用域视图（Vivado 风格）
// 视觉：浅色画布、浅蓝块、pin 方块贴块缘、标签在块内、边界端口在左右轨、正交折线布线。
// 交互：双击块进入下级 / 面包屑返回 / 单击勾选 / 缩放平移。
'use strict';

const tr = key => (window.airtlText && window.airtlText[key]) || key;

const cv = document.getElementById('cv');
const cvOverlay = document.getElementById('cvOverlay');
const statusEl = document.getElementById('status');
const pathEl = document.getElementById('path');
const btnBack = document.getElementById('btnBack');
const btnBus = document.getElementById('btnBus');
const btnExport = document.getElementById('btnExport');
const analysisCard = document.getElementById('analysisCard');
const ctx = cv.getContext('2d');
const overlayCtx = (cvOverlay && typeof cvOverlay.getContext === 'function') ? cvOverlay.getContext('2d') : null;

// Geometry and display labels are delivered by the native Scene contract.
const C = {
  hl: '#1a6fe8', semanticHl: '#9a4fc0', dim: '#9aa9c0',
  bg: '#ffffff',
  boxFill: '#e8f2fb', boxLine: '#4a90c4', boxSel: '#2fbf71',
  regFill: '#e6f4ea', regLine: '#3aa76d',   // reg 缓冲块（区别于例化块）
  title: '#1f3b57', sub: '#6b7f92', pinText: '#243a4d',
  pin: '#2c6ea5',
  net: '#234f7c', netBitsel: '#7a5ab8', warn: '#e07b00',
  bnd: '#2c6ea5', bndText: '#1f3b57', rail: '#d0dce8'
};

let scene = null;
let busViewEnabled = true;
let trail = [];
let checked = new Set();
let mode = 'idle', panStart = null;
let lastClick = { key: null, t: 0, x: 0, y: 0 };
let focusNetId = null;   // 点击接口高亮所属网络（主网 ID）
let focusNetIds = [];    // 多驱动端口点击时高亮的全部独立网络 ID 集合
let focusName = '';      // 高亮网络的名称（状态栏用）
let focusSignalRef = ''; // 同一聚合网络中各端口可以连接不同的位选
let focusBlockKey = null;   // BD 树单击定位：聚焦的块 key（UI 内位置高亮 + 居中）
let hoverNetId = null;   // 悬停连线 → 显示该网名称（网名默认隐藏）
let hoverSignalName = ''; // 原生层交付的端口位选优先于聚合网名
let hoverPortTipKey = null;  // 悬停带位组装或黑盒推断溯源的引脚 key
let hoverPortTipLines = null; // 悬停引脚的位组装/溯源多行浮层
let hoverPortTipSummary = '';
let hoverConstKey = null;// 悬停 const 块 → 显示该例化各常量引脚的例化语句（内容由 UI 交付层给）
let hoverBusPinKey = null; // 悬停总线粗端口 → 罗列成员信号及是否连通
let hoverBusLines = null;  // 上面的成员清单（预处理层给好的文本行）
let hoverBusSummary = '';
let hoverStreamKey = null; // 悬停 STREAM 块 → 显示变换摘要
let hoverStreamSummary = '';
let hoverExprKey = null; // 悬停表达式块 → 显示 Slang 操作数转换事实
let hoverAnalysisKey = null, hoverAnalysis = null, hoverAnalysisStatus = 'missing', hoverAnalysisVersion = 0;
let analysisRequestId = 0;
let nextAnalysisCacheVersion = 0;
let analysisCardRenderKey = '';
const ANALYSIS_CARD_OFFSET_X = 14;
const ANALYSIS_CARD_OFFSET_Y = 12;
const ANALYSIS_CARD_FOLLOW_TAU_MS = 140;
const ANALYSIS_CARD_BRAKE_DIST = 32;
const ANALYSIS_CARD_CORRIDOR_GRACE_MS = 150;
const ANALYSIS_CARD_CORRIDOR_MAX_DIST = 48;
const ANALYSIS_HOVER_DEBOUNCE_MS = 100;
const ANALYSIS_LOADING_RENDER_DELAY_MS = 90;
let analysisCardPos = null;
let analysisCardTarget = null;
let analysisCardDims = null;
let analysisCardPositionedKey = null;
let analysisCardPointerInside = false;
let pathPointerInside = false;
let analysisCardFollowRaf = 0;
let analysisCardLastFrameTs = 0;
let analysisCardHideTimer = null;
let analysisHoverDebounceTimer = null;
let analysisLoadingRenderTimer = null;
let lastPointerViewport = null;
let cvRectCache = null;
const sceneAnalysisCache = new Map();
let hoverScr = null;     // 悬停时的鼠标屏幕坐标（tooltip 定位）
let view = { scale: 1, tx: 0, ty: 0 };
let viewFitPending = false, pendingFocusInst = null;
let lastFocusedSceneId = null;
let dpr = 1;

// At overview zoom, world-space strokes and labels can become sub-pixel and
// antialias into faint duplicate-looking outlines. Keep schematic geometry
// legible in screen space and defer text until it has a readable pixel height.
const MIN_SCREEN_STROKE_PX = 0.55;
const MIN_SCREEN_HIGHLIGHT_PX = 1.3;
const MIN_SCREEN_TEXT_PX = 6;
function worldStrokeWidth(width, highlighted = false, minScreenPx = null) {
  const targetPx = minScreenPx ?? (highlighted ? MIN_SCREEN_HIGHLIGHT_PX : MIN_SCREEN_STROKE_PX);
  return Math.max(width, targetPx / Math.max(view.scale, 0.001));
}
function worldDashPattern(pattern, minSegmentScreenPx = 1) {
  if (!pattern || !pattern.length) return [];
  const minWorld = minSegmentScreenPx / Math.max(view.scale, 0.001);
  return pattern.map(segment => Math.max(segment, minWorld));
}
function worldTextVisible(fontPx = 10) {
  return fontPx * view.scale >= MIN_SCREEN_TEXT_PX;
}

function api() {
  if (!api._v) { try { const bridge = acquireVsCodeApi(); api._v = { postMessage: message => bridge.postMessage(scene ? { sceneId: scene.sceneId, ...message } : message) }; } catch (e) { } }
  return api._v;
}

// ---------- 消息 ----------
window.addEventListener('message', e => {
  const m = e.data;
  if (!m || !m.type) return;
  try {
    if (m.type === 'clear') {
      scene=null;window.__bdscene=null;checked=new Set();lastFocusedSceneId=null;
      sceneAnalysisCache.clear();++analysisRequestId;
      hoverBusSummary='';hoverStreamSummary='';hoverPortTipKey=null;hoverPortTipLines=null;hoverPortTipSummary='';analysisCardRenderKey='';
      hideAnalysisCardNow();
      ctx.clearRect(0,0,cv.width,cv.height);
      if (overlayCtx && cvOverlay) overlayCtx.clearRect(0,0,cvOverlay.width,cvOverlay.height);
      statusEl.textContent=m.message||'';
    } else if (m.type === 'render') {
      const preserve = !!(m.preserveView && scene && scene.module === m.scene.module && scene.instancePath === m.scene.instancePath);
      const sceneChanged = !scene || !m.scene || m.scene.sceneId !== scene.sceneId || !m.preserveView;
      if (sceneChanged && !preserve) {
        sceneAnalysisCache.clear();
        ++analysisRequestId;
        cancelAnalysisHoverDebounce();
        cancelAnalysisLoadingRender();
      }
      acceptScene(m, preserve);
      checked = new Set(m.selected || []);
      busViewEnabled = !!m.busView;
      trail = m.trail || [];
      updateChrome();
      let resized = false;
      if (m.focusInst) focusBlock(m.focusInst);
      else if (!preserve) resized = fitToView();
      if (sceneChanged && !preserve && hoverAnalysisKey) {
        hoverAnalysis = null; hoverAnalysisStatus = 'loading'; hoverAnalysisVersion = 0;
        requestAnalysisForHover(hoverAnalysisKey, { immediate: true });
        renderAnalysisCard();
      }
      if (resized) {
        visibleCache = null;
        paintBaseSync();
        paintOverlaySync();
      } else {
        draw();
      }
      updateStatus();
    } else if (m.type === 'viewRevealed') {
      if (!scene || m.sceneId !== scene.sceneId) return;
      viewFitPending = true;
      pendingFocusInst = m.focusInst || null;
      const resized = resize();
      restorePendingView();
      if (resized) {
        visibleCache = null;
        paintBaseSync();
        paintOverlaySync();
      } else {
        draw();
      }
      updateStatus();
    } else if (m.type === 'sceneTextPatch') {
      if (!scene || m.patch.baseSceneId !== scene.sceneId) return;
      acceptScene({scene:window.airtlSceneProtocol.applyTextPatch(window.__bdscene,m.patch)},true);
      if (lastFocusedSceneId === m.patch.baseSceneId) {
        lastFocusedSceneId = m.patch.sceneId;
      }
      if (hoverAnalysisKey && hoverAnalysisStatus === 'loading') {
        requestAnalysisForHover(hoverAnalysisKey, { immediate: true });
      }
      draw();
    } else if (m.type === 'focusBlock') {
      if (m.inst) focusBlock({ inst: m.inst, type: m.blockType });
    } else if (m.type === 'focusNet') {
      if (!scene || m.sceneId !== scene.sceneId || typeof m.netId !== 'string' || !scene.netMeta.has(m.netId)) return;
      setFocusNet(m.netId, typeof m.signalName === 'string' ? m.signalName : (scene.netMeta.get(m.netId).name || m.netId), false);
    } else if (m.type === 'analysis.result') {
      if (!scene || typeof m.objectId !== 'string' || typeof m.analysisRef !== 'string') return;
      const target = resolveAnalysisTarget(m.objectId);
      if (!target || target.analysisRef !== m.analysisRef || m.requestId !== analysisRequestId) return;
      const nextStatus = m.status || 'missing';
      const nextResult = m.result || null;
      const nextVersion = ++nextAnalysisCacheVersion;
      sceneAnalysisCache.set(m.analysisRef, { status: nextStatus, result: nextResult, version: nextVersion });
      if (m.objectId !== hoverAnalysisKey) return;
      cancelAnalysisLoadingRender();
      hoverAnalysisStatus = nextStatus;
      hoverAnalysis = nextResult;
      hoverAnalysisVersion = nextVersion;
      renderAnalysisCard();
      updateHoverStatusText();
      drawOverlay();
    } else if (m.type === 'analysis.batchResult') {
      if (!scene || !Array.isArray(m.items)) return;
      const activeTarget = hoverAnalysisKey ? resolveAnalysisTarget(hoverAnalysisKey) : null;
      let updatedActive = false;
      for (const entry of m.items) {
        if (!entry || typeof entry.analysisRef !== 'string' || !entry.analysisRef || !entry.result) continue;
        const belongsToScene = (scene.analysisRef === entry.analysisRef) ||
          (scene.blocks && scene.blocks.some(b => b && b.analysisRef === entry.analysisRef));
        if (!belongsToScene) continue;
        const nextStatus = entry.status || 'fresh';
        const nextVersion = ++nextAnalysisCacheVersion;
        sceneAnalysisCache.set(entry.analysisRef, { status: nextStatus, result: entry.result, version: nextVersion });
        if (activeTarget && activeTarget.analysisRef === entry.analysisRef) {
          cancelAnalysisLoadingRender();
          ++analysisRequestId;
          hoverAnalysisStatus = nextStatus;
          hoverAnalysis = entry.result;
          hoverAnalysisVersion = nextVersion;
          updatedActive = true;
        }
      }
      if (updatedActive) {
        renderAnalysisCard();
        updateHoverStatusText();
        drawOverlay();
      }
    } else if (m.type === 'analysisUpdated') {
      if (!scene || (m.sceneId && m.sceneId !== scene.sceneId)) return;
      if (m.analysisRef) {
        if (typeof m.analysisRef !== 'string') return;
        sceneAnalysisCache.delete(m.analysisRef);
        const activeTarget = resolveAnalysisTarget(hoverAnalysisKey);
        if (activeTarget && activeTarget.analysisRef === m.analysisRef) {
          hoverAnalysisStatus = 'loading'; hoverAnalysis = null; hoverAnalysisVersion = 0;
          requestAnalysisForHover(hoverAnalysisKey, { immediate: true });
          renderAnalysisCard();
          updateHoverStatusText();
        }
      } else {
        sceneAnalysisCache.clear();
        ++analysisRequestId;
        if (hoverAnalysisKey && resolveAnalysisTarget(hoverAnalysisKey)) {
          hoverAnalysisStatus = 'loading'; hoverAnalysis = null; hoverAnalysisVersion = 0;
          requestAnalysisForHover(hoverAnalysisKey, { immediate: true });
          renderAnalysisCard();
          updateHoverStatusText();
        }
      }
    } else if (m.type === 'analysisInvalidated') {
      if (!scene || (m.sceneId && m.sceneId !== scene.sceneId)) return;
      sceneAnalysisCache.clear();
      ++analysisRequestId;
      if (hoverAnalysisKey && resolveAnalysisTarget(hoverAnalysisKey)) {
        hoverAnalysisStatus = 'loading'; hoverAnalysis = null; hoverAnalysisVersion = 0;
        requestAnalysisForHover(hoverAnalysisKey, { immediate: true });
        renderAnalysisCard();
        updateHoverStatusText();
      }
    } else if (m.type === 'error') {
      statusEl.textContent = tr('错误: ') + m.message;
    } else if (m.type === 'navigationStatus') {
      if (scene && m.sceneId === scene.sceneId) statusEl.textContent = m.message;
    }
  } catch (err) {
    statusEl.textContent = tr('渲染异常: ') + err.message;
    console.error('[bd] render error:', err);
  }
});

// ---------- 场景预编译 ----------

// Hydrate references once; all geometry and design relations come from C++.
const textCache = new Map();
function measureTextCached(text) {
  const key = ctx.font + '\n' + text;
  if (!textCache.has(key)) {
    if (textCache.size > 40000) textCache.clear();
    textCache.set(key, ctx.measureText(text));
  }
  return textCache.get(key);
}
function resolveAnalysisTarget(objectId, targetScene = scene) {
  if (!targetScene || !objectId) return null;
  if (objectId === '@scope') {
    if (typeof targetScene.analysisRef !== 'string' || !targetScene.analysisRef) return null;
    return {
      key: '@scope',
      analysisRef: targetScene.analysisRef,
      analysisPath: targetScene.analysisPath || targetScene.module || '',
      inst: targetScene.module || '',
      type: '',
      title: targetScene.module || '',
      sub: '',
    };
  }
  const block = targetScene.byKey ? targetScene.byKey.get(objectId) : null;
  if (!block || typeof block.analysisRef !== 'string' || !block.analysisRef) return null;
  return block;
}

function acceptScene(m, preserve = false) {
  const receiveBegin = performance.now();
  const raw = m.scene;
  if (!raw || raw.schemaVersion !== 1) throw Error('Unsupported Scene schema');
  const previousHoverRef = hoverAnalysisKey ? resolveAnalysisTarget(hoverAnalysisKey, scene)?.analysisRef : null;
  const conn = raw.connectivity || {};
  const netsByPort = new Map();
  if (Array.isArray(conn.netsByPort)) {
    for (const entry of conn.netsByPort) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && Array.isArray(entry[1])) {
        netsByPort.set(entry[0], entry[1].filter(id => typeof id === 'string' && id));
      }
    }
  } else if (conn.netsByPort && typeof conn.netsByPort === 'object') {
    for (const [k, v] of Object.entries(conn.netsByPort)) {
      if (Array.isArray(v)) netsByPort.set(k, v.filter(id => typeof id === 'string' && id));
    }
  }
  const portBitAssembly = new Map();
  if (conn.portBitAssembly && typeof conn.portBitAssembly === 'object') {
    for (const [k, v] of Object.entries(conn.portBitAssembly)) {
      if (v && typeof v === 'object') portBitAssembly.set(k, v);
    }
  }
  scene = { ...raw,
    byKey: new Map(raw.blocks.map(b => [b.key, b])),
    netKey: new Map(conn.netKey || []),
    netByPort: new Map(conn.netByPort || []),
    netsByPort,
    portBitAssembly,
    netMeta: new Map(Object.entries(conn.netMeta || {})),
  };
  if (hoverAnalysisKey && resolveAnalysisTarget(hoverAnalysisKey, scene)?.analysisRef !== previousHoverRef) {
    analysisCardRenderKey = '';
    hideAnalysisCardNow();
  }
  pinMaps = new Map(raw.blocks.map(b => [b.key, new Map((b.pins || b.ports || []).map(p => [p.name, p]))]));
  if (!preserve) {
    focusNetId = null; focusNetIds = []; focusName = ''; focusSignalRef = ''; focusBlockKey = null;
    hoverNetId = null; hoverSignalName = ''; hoverPortTipKey = null; hoverPortTipLines = null; hoverPortTipSummary = '';
    hoverConstKey = null; hoverBusPinKey = null; hoverBusLines = null; hoverBusSummary = ''; hoverStreamKey = null; hoverStreamSummary = ''; hoverExprKey = null;
    analysisCardRenderKey = '';
    hideAnalysisCardNow();
    activeHighlight = { nets: new Set(), pins: new Set(), pads: new Set() };
  }
  visibleCache = null;
  window.__bdscene = raw; window.__bdview = view; window.__bddraw = draw;
  window.__bdstats = renderStats;
  renderStats.receiveMs = performance.now() - receiveBegin;
  if (raw.textRequests && raw.textRequests.length) {
    const id = raw.sceneId;
    Promise.resolve(document.fonts && document.fonts.ready).then(() => {
      if (!scene || scene.sceneId !== id) return;
      const widths = {};
      for (const r of raw.textRequests) { ctx.font = r.font; widths[r.key] = measureTextCached(r.text).width; }
      const a = api(); if (a) a.postMessage({ type: 'sceneTextMetrics', sceneId: id, widths });
    });
  }
}
let pinMaps = new Map(), activeHighlight = { nets: new Set(), pins: new Set(), pads: new Set() };
let visibleCache = null, statsTimer = null;
let frameRafId = 0, dirtyBase = false, dirtyOverlay = false, pendingPointerEvent = null;
const renderStats = { paints: 0, basePaints: 0, overlayPaints: 0, lastPaintMs: 0, receiveMs: 0, candidateCount: 0, visibleWires: 0, frameSamples: [] };
function scheduleStatsReport() {
  clearTimeout(statsTimer);
  statsTimer = setTimeout(() => {
    const a = api();
    if (a && scene) a.postMessage({ type: 'sceneStats', stats: { ...renderStats, textComplete: scene.textComplete, nets: scene.nets.length } });
  }, 250);
}
function paintBaseSync() {
  const begin = performance.now();
  paintBase();
  renderStats.lastPaintMs = performance.now() - begin;
  ++renderStats.paints;
  ++renderStats.basePaints;
  renderStats.frameSamples.push(renderStats.lastPaintMs);
  if (renderStats.frameSamples.length > 120) renderStats.frameSamples.shift();
  dirtyBase = false;
  scheduleStatsReport();
}
function paintOverlaySync() {
  paintOverlay();
  ++renderStats.overlayPaints;
  dirtyOverlay = false;
}
function runScheduledFrame() {
  frameRafId = 0;
  if (pendingPointerEvent) {
    const latest = pendingPointerEvent;
    pendingPointerEvent = null;
    pointerMove(latest, true);
  }
  if (dirtyBase) {
    paintBaseSync();
  }
  if (dirtyOverlay) {
    paintOverlaySync();
  }
}
function requestFrame({ base = false, overlay = false } = {}) {
  if (base) dirtyBase = true;
  if (overlay) dirtyOverlay = true;
  if (frameRafId) return;
  frameRafId = requestAnimationFrame(runScheduledFrame);
}
function draw() { requestFrame({ base: true, overlay: true }); }
function drawOverlay() { requestFrame({ overlay: true }); }
function paint() { paintBase(); paintOverlay(); }
function candidates(x0, y0, x1, y1, kind) {
  if (!scene) return [];
  const result=[];
  const wantHit = kind === undefined || kind !== 2;
  const wantPad = kind === undefined || kind === 2;
  const indexes = [];
  if (wantHit && scene.hitIndex) indexes.push(scene.hitIndex);
  if (wantPad && scene.padIndex) indexes.push(scene.padIndex);
  for (const ix of indexes) {
  const size = ix.cellSize, ids = new Set(ix.overflow);
  const gx0 = Math.floor(x0 / size), gx1 = Math.floor(x1 / size), gy0 = Math.floor(y0 / size), gy1 = Math.floor(y1 / size);
  if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > ix.entries.length * 2) {
    for (let i = 0; i < ix.entries.length; ++i) ids.add(i);
  } else {
    for (let y = gy0; y <= gy1; ++y) for (let x = gx0; x <= gx1; ++x) {
      const cell = ix.cells[x + ':' + y]; if (cell) for (const id of cell) ids.add(id);
    }
  }
  for(const id of [...ids].filter(id => kind === undefined || ix.entries[id][0] === kind).sort((a,b) => a-b)) result.push(ix.entries[id]);
  }
  if (wantHit && !scene.hitIndex) {
    if (kind === undefined || kind === 0 || kind === 1) {
      for (let i = 0; i < (scene.blocks || []).length; ++i) {
        const b = scene.blocks[i], r = b && b.r;
        if (r && r.x + r.w >= x0 && r.x <= x1 && r.y + r.h >= y0 && r.y <= y1) {
          if (kind === undefined || kind === 0) result.push([0, i, -1, -1]);
          if (kind === undefined || kind === 1) {
            const pins = b.pins || b.ports || [];
            for (let j = 0; j < pins.length; ++j) result.push([1, i, j, -1]);
          }
        }
      }
    }
    if (kind === undefined || kind === 3) {
      for (let i = 0; i < (scene.nets || []).length; ++i) {
        const n = scene.nets[i];
        const polys = n.polys || [];
        for (let j = 0; j < polys.length; ++j) {
          for (let k = 1; k < polys[j].length; ++k) result.push([3, i, j, k - 1]);
        }
        const relPolys = n.relationPolys || [];
        for (let j = 0; j < relPolys.length; ++j) {
          for (let k = 1; k < relPolys[j].length; ++k) result.push([3, i, polys.length + j, k - 1]);
        }
      }
    }
  }
  if (wantPad && !scene.padIndex) {
    for (let i = 0; i < (scene.pads || []).length; ++i) result.push([2, i, -1, -1]);
  }
  renderStats.candidateCount = result.length;
  return result;
}
function visibleObjects(x0, y0, x1, y1) {
  const key = [x0,y0,x1,y1].join(','); if (visibleCache && visibleCache.key === key) return visibleCache;
  const blocks = new Set(), pads = new Set(), nets = new Set(), pins = new Map();
  for (const e of candidates(x0-20, y0-20, x1+20, y1+20)) {
    if (e[0] === 0) blocks.add(e[1]);
    else if (e[0] === 1) { if (!pins.has(e[1])) pins.set(e[1], new Set()); pins.get(e[1]).add(e[2]); }
    else if (e[0] === 2) pads.add(e[1]); else if (e[0] === 3) nets.add(e[1]);
  }
  visibleCache = { key, blocks: [...blocks].sort((a,b)=>a-b), pads: [...pads].sort((a,b)=>a-b), nets: [...nets].sort((a,b)=>a-b), pins };
  renderStats.visibleWires = nets.size; return visibleCache;
}
function navigate(objectId, action) { const a = api(); if (a && scene) a.postMessage({ type: 'navigate', objectId, action }); }

function fitToView() {
  const resized = resize();
  if (!scene) return resized;
  // A background webview can receive the new project scene while VS Code has
  // collapsed its canvas to 0×0. Defer fitting until the tab becomes visible;
  // otherwise the 0.02 minimum scale is kept after the canvas grows again.
  if (cv.clientWidth <= 0 || cv.clientHeight <= 0) {
    viewFitPending = true;
    pendingFocusInst = null;
    return resized;
  }
  viewFitPending = false;
  pendingFocusInst = null;
  const sx = cv.clientWidth / Math.max(scene.width, 1);
  const sy = cv.clientHeight / Math.max(scene.height, 1);
  const fitScale = Math.min(sx, sy) * 0.92;
  // A port-only scope with hundreds of boundary pads has no useful overview:
  // fitting its full height makes every label disappear. Start at a readable
  // scale and let the user pan through the long list instead.
  const longBoundaryList = scene.pads && scene.pads.length >= 128
    && (!scene.blocks || scene.blocks.length === 0);
  view.scale = Math.max(0.02, longBoundaryList ? Math.max(fitScale, 0.8) : fitScale);
  view.tx = (cv.clientWidth - scene.width * view.scale) / 2;
  view.ty = (cv.clientHeight - scene.height * view.scale) / 2;
  lastFocusedSceneId = scene.sceneId;
  return resized;
}

function getCanvasRect() {
  if (!cvRectCache) {
    cvRectCache = cv && typeof cv.getBoundingClientRect === 'function'
      ? cv.getBoundingClientRect()
      : { left: 0, top: 0, width: cv.clientWidth || 0, height: cv.clientHeight || 0 };
  }
  return cvRectCache;
}
function resize() {
  cvRectCache = null;
  dpr = window.devicePixelRatio || 1;
  const targetW = Math.round((cv.clientWidth || 0) * dpr);
  const targetH = Math.round((cv.clientHeight || 0) * dpr);
  let changed = false;
  if (cv.width !== targetW || cv.height !== targetH) {
    cv.width = targetW;
    cv.height = targetH;
    changed = true;
  }
  if (cvOverlay && (cvOverlay.width !== targetW || cvOverlay.height !== targetH)) {
    cvOverlay.width = targetW;
    cvOverlay.height = targetH;
    changed = true;
  }
  return changed;
}
function restorePendingView() {
  if (!viewFitPending || !scene || cv.clientWidth <= 0 || cv.clientHeight <= 0) return false;
  const focus = pendingFocusInst;
  pendingFocusInst = null;
  fitToView();
  if (focus) focusBlock(focus);
  return true;
}
function onViewportResize() {
  const resized = resize();
  const restored = restorePendingView();
  analysisCardDims = null;
  if (resized || restored) {
    // Synchronously repaint both canvas layers inside the same frame as the
    // backing-store resize so no cleared white frame is ever presented.
    visibleCache = null;
    paintBaseSync();
    paintOverlaySync();
  }
}
window.addEventListener('resize', onViewportResize);
window.addEventListener('focus', () => {
  const resized = resize();
  if (!scene) return;
  if (analysisCardPointerInside && !resized) {
    if (cv.clientWidth > 0 && cv.clientHeight > 0) lastFocusedSceneId = scene.sceneId;
    return;
  }
  let viewChanged = false;
  if (viewFitPending) viewChanged = restorePendingView();
  else if (lastFocusedSceneId !== scene.sceneId) {
    const focus = pendingFocusInst;
    fitToView();
    if (focus) focusBlock(focus);
    viewChanged = true;
  }
  if (!viewFitPending && cv.clientWidth > 0 && cv.clientHeight > 0) {
    lastFocusedSceneId = scene.sceneId;
  }
  if (resized) {
    visibleCache = null;
    paintBaseSync();
    paintOverlaySync();
  } else if (viewChanged) {
    draw();
  }
});
if (typeof ResizeObserver === 'function') {
  const canvasResizeObserver = new ResizeObserver(onViewportResize);
  canvasResizeObserver.observe(cv);
}

// ---------- 绘制：底图层 (#cv) 与交互浮层 (#cvOverlay) 动静分离 ----------
function paintBase() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, cv.clientWidth, cv.clientHeight);
  if (!scene) return;
  ctx.save();
  ctx.translate(view.tx, view.ty);
  ctx.scale(view.scale, view.scale);

  const vx0 = -view.tx / view.scale, vy0 = -view.ty / view.scale;
  const vx1 = vx0 + cv.clientWidth / view.scale, vy1 = vy0 + cv.clientHeight / view.scale;

  // nets：正交折线（focusNetId 高亮该网及全部同名网，其余变淡）
  ctx.font = '9px Consolas';
  const _focus = focusNetId;
  const hlPins = activeHighlight.pins, semanticPins = activeHighlight.semanticPins || new Set(), hlPads = activeHighlight.pads;
  const visible = visibleObjects(vx0, vy0, vx1, vy1);
  for (const netIndex of visible.nets) {
    const n = scene.nets[netIndex], netHighlighted = activeHighlight.nets.has(n.id);
    const line = window.airtlWireStyle.net(n);
    const colorRole = line.colorRole;
    let strokeStyle = colorRole === 'warning' || colorRole === 'constant' ? C.warn
      : colorRole === 'bitsel' ? C.netBitsel : C.net;
    const dash = line.dash;
    if (netHighlighted) {
      strokeStyle = activeHighlight.semanticNets && activeHighlight.semanticNets.has(n.id) ? C.semanticHl : C.hl;
    }
    else if (focusNetId) { strokeStyle = C.dim; }
    ctx.strokeStyle = strokeStyle; ctx.setLineDash(worldDashPattern(dash));
    ctx.lineWidth = worldStrokeWidth(netHighlighted ? 4.5 : line.width, netHighlighted,
      line.weight === 'bus' && !netHighlighted ? 0.85 : null);
    // 分叉点：只画后端标注的真 T 分叉（枝落点在干线跨度内部）；
    // 干线端点 / L 拐角不再画方块（用户反馈：简单转折不该有点）
    for (const j of (n.junctions || [])) {
      if (j[0] < vx0 || j[0] > vx1 || j[1] < vy0 || j[1] > vy1) continue;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fillRect(j[0] - 2, j[1] - 2, 4, 4);
    }
    for (let pi = 0; pi < n.polys.length; pi++) {
      const poly = n.polys[pi];
      // 视口裁剪（折线包围盒，直接下标取值避免 O(P^2) 查找）
      const bounds = n.polyBounds && n.polyBounds[pi];
      if (bounds && (bounds[2] < vx0 || bounds[0] > vx1 || bounds[3] < vy0 || bounds[1] > vy1)) continue;
      ctx.beginPath();
      ctx.moveTo(poly[0][0], poly[0][1]);
      for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i][0], poly[i][1]);
      ctx.stroke();
    }
    if (Array.isArray(n.relationPolys)) {
      for (let i = 0; i < n.relationPolys.length; i++) {
        const poly = n.relationPolys[i];
        const relation = window.airtlWireStyle.relation(n, i);
        ctx.strokeStyle = netHighlighted ? strokeStyle
          : focusNetId ? C.dim : relation.kind === 'conversion' ? C.warn
            : relation.kind === 'bitsel' ? C.netBitsel : C.net;
        ctx.setLineDash(worldDashPattern(relation.pattern === 'dashed' ? [4, 3] : []));
        ctx.lineWidth = worldStrokeWidth(netHighlighted ? 4.5 : 1.2, netHighlighted);
        const bounds = n.relationPolyBounds && n.relationPolyBounds[i];
        if (bounds && (bounds[2] < vx0 || bounds[0] > vx1 || bounds[3] < vy0 || bounds[1] > vy1)) continue;
        if (!poly || poly.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(poly[0][0], poly[0][1]);
        for (let j = 1; j < poly.length; j++) ctx.lineTo(poly[j][0], poly[j][1]);
        ctx.stroke();
      }
    }
    ctx.setLineDash([]);
    // 网名标签：默认隐藏；点击高亮（_hl）的网在锚点显示。悬停的网名在 draw() 末尾
    // 以跟随鼠标的 tooltip 呈现（屏幕坐标）。
    if (n.name && worldTextVisible(9) && netHighlighted) {
      ctx.fillStyle = C.hl;
      ctx.fillText(n.displayLabel || n.name, (n.lx || 0) + 2, (n.ly || 0) - 2);
    }
    // 内部 wire 名不再显示（用户裁定：只显示输入/输出端口名，即轨道 pad 上的顶层端口
    // 名标签）。此处原为 bndEnds 处的网名标签（=父模块内部 wire 名），与 pad 端口名重复
    // 且常被截断成无法分辨的灰字。
  }

  // 单 pin net stub：短线 + 空心圆（问题2：输出信号没有连线 → 标示内部驱动/负载未展开）
  for (const s of (scene.stubs || [])) {
    if (s.y < vy0 - 10 || s.y > vy1 + 10) continue;
    const dx = s.side === 'L' ? 18 : -18;
    ctx.strokeStyle = C.net;
    ctx.lineWidth = worldStrokeWidth(1.2);
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    ctx.lineTo(s.x + dx, s.y);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(s.x + dx + (s.side === 'L' ? 4 : -4), s.y, 3, 0, Math.PI * 2);
    ctx.stroke();
  }

  // boundary pads（外缘端口）+ 方向标识
  // 方向没分清修复：输入 = 空心箭头 ▷（指向设计内），输出 = 实心箭头 ▶（指向设计外），
  // inout = 空心+实心双箭头；不添加 RTL 中不存在的端口组标题。
  const drawDirArrow = (x, y, filled) => {   // 8px 右向三角（数据流方向：左→右）
    ctx.beginPath();
    ctx.moveTo(x, y - 4);
    ctx.lineTo(x + 8, y);
    ctx.lineTo(x, y + 4);
    ctx.closePath();
    if (filled) ctx.fill();
    else { ctx.lineWidth = worldStrokeWidth(1); ctx.stroke(); }
  };
  for (const padIndex of visible.pads) {
    const p = scene.pads[padIndex];
    if (p.y < vy0 - 10 || p.y > vy1 + 10) continue;   // 所有端口常显（hide 仅分类指示）
    const padHl = hlPads.has(p.name);
    if (!padHl && _focus) ctx.globalAlpha = 0.35;   // 聚焦时未连接端口变淡，突出高亮网络
    ctx.fillStyle = padHl ? C.hl : C.bnd;
    if (p.bus) ctx.fillRect(p.x - 4, p.y - scene.geometry.busPinHeight / 2, 8, scene.geometry.busPinHeight);
    else ctx.fillRect(p.x - 4, p.y - 3, 8, 6);
    // 方向箭头：in 空心（pad 右侧，流入设计）/ out 实心（pad 左侧，流出设计）/ inout 双箭头
    if (p.dir === 'in') {
      ctx.strokeStyle = padHl ? C.hl : C.bnd;
      drawDirArrow(p.x + 7, p.y, false);
    } else if (p.dir === 'out') {
      drawDirArrow(p.x - 15, p.y, true);
    } else if (p.dir === 'inout') {
      ctx.strokeStyle = padHl ? C.hl : C.bnd;
      drawDirArrow(p.x - 15, p.y, false);
      drawDirArrow(p.x + 7, p.y, true);
    } else {   // unknown：灰色 ? ——方向未定不猜，不伪装成双向/输出样式
      ctx.fillStyle = '#9aa8b5';
      ctx.font = 'bold 10px Consolas';
      ctx.fillText('?', p.x - 12, p.y + 3.5);
    }
    if (worldTextVisible(10)) {
      ctx.fillStyle = padHl ? C.hl : C.bndText;
      ctx.font = (p.bus ? 'bold ' : '') + '10px Consolas';
      const label = p.displayLabel;
      // 完整总览时标签可能低于可读像素高度；放大后再显示，避免密集端口变成灰影。
      if (p.side === 'L') {
        const w = Number.isFinite(p.labelWidth) ? p.labelWidth : measureTextCached(label).width;
        ctx.fillText(label, p.x - 8 - w, p.y + 3.5);
      } else {
        ctx.fillText(label, p.x + 8, p.y + 3.5);
      }
    }
    // 常量驱动的边界端口：画「接常数」标签（与块 constPins 同款），BUG2 修复——
    // 一眼看清常量驱动的输出端口是「接常数」而非漏画线。
    if (p.constValue && worldTextVisible(8)) {
      const val = String(p.constValue);
      ctx.font = '8px Consolas';
      const tw = measureTextCached(val).width;
      ctx.strokeStyle = C.warn;
      ctx.fillStyle = C.warn;
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      if (p.side === 'L') {
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - 16, p.y);
        ctx.stroke();
        ctx.strokeRect(p.x - 22 - tw, p.y - 6, tw + 6, 12);
        ctx.fillText(val, p.x - 19 - tw, p.y + 3);
      } else {
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x + 16, p.y);
        ctx.stroke();
        ctx.strokeRect(p.x + 16, p.y - 6, tw + 6, 12);
        ctx.fillText(val, p.x + 19, p.y + 3);
      }
    }
    ctx.globalAlpha = 1;
  }

  // blocks（Vivado 风：浅蓝填充 + 标题栏分隔线 + 块内 pin 标签）
  for (const blockIndex of visible.blocks) {
    const b = scene.blocks[blockIndex];
    const r = b.r;
    if (r.x + r.w < vx0 || r.x > vx1 || r.y + r.h < vy0 || r.y > vy1) continue;
    const isChecked = checked.has(b.key);
    ctx.fillStyle = b.isReg ? C.regFill : C.boxFill;
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = isChecked ? C.boxSel : (b.isReg ? C.regLine : C.boxLine);
    ctx.lineWidth = worldStrokeWidth(isChecked ? 2 : 1.2, isChecked);
    ctx.strokeRect(r.x, r.y, r.w, r.h);
    // 标题栏
    if (worldTextVisible(11)) {
      ctx.fillStyle = C.title;
      ctx.font = 'bold 11px Consolas';
      ctx.fillText(b.title, r.x + 8, r.y + 15);
    }
    // 底部：被例化的模块名（type，灰色小字，居中；与顶部例化名区分）
    if (b.sub && worldTextVisible(9)) {
      ctx.fillStyle = C.sub;
      ctx.font = '9px Consolas';
      const tw = Number.isFinite(b.subWidth) ? b.subWidth : measureTextCached(b.sub).width;
      ctx.fillText(b.sub, r.x + (r.w - tw) / 2, r.y + r.h - 6);
    }
    if (b.expandable && worldTextVisible(9)) {
      ctx.fillStyle = C.boxLine;
      ctx.font = '9px Consolas';
      ctx.fillText('»', r.x + r.w - 12, r.y + 15);
    }
    if (b.isReg && worldTextVisible(9)) {
      ctx.fillStyle = C.regLine;
      ctx.font = '9px Consolas';
      ctx.fillText('R', r.x + r.w - 12, r.y + 15);
    }
    ctx.strokeStyle = C.boxLine;
    ctx.lineWidth = worldStrokeWidth(0.8);
    ctx.beginPath();
    ctx.moveTo(r.x, r.y + scene.geometry.pinTop - 4);
    ctx.lineTo(r.x + r.w, r.y + scene.geometry.pinTop - 4);
    ctx.stroke();
    // pins：方块贴缘 + 标签在块内（bus pin 保留行间隙；字号为该块自适应值；
    //       所有端口常显——hide 仅分类指示，不据此隐藏）
    const blockPins = b.pins || b.ports || [];
    for (const pinIndex of (visible.pins.get(blockIndex) || [])) {
      const p = blockPins[pinIndex];
      if (!p) continue;
      // 高亮连接到高亮网络的pin
      const pinHl = hlPins.has(b.key + '\u0000' + p.name);
      ctx.fillStyle = pinHl ? (semanticPins.has(b.key + '\u0000' + p.name) ? C.semanticHl : C.hl) : C.pin;
      if (p.bus) ctx.fillRect(p.x - 3.5, p.y - scene.geometry.busPinHeight / 2, 7, scene.geometry.busPinHeight);
      else ctx.fillRect(p.x - 3.5, p.y - 3.5, 7, 7);
      // 方向箭头（没分清修复）：输入 pin 空心 ▷（块外左侧，指向块内）；
      // 输出 pin 实心 ▶（块外右侧，指向块外）——与边界 pad 的空心/实心语义一致
      if (view.scale > 0.25) {
        ctx.strokeStyle = pinHl ? (semanticPins.has(b.key + '\u0000' + p.name) ? C.semanticHl : C.hl) : C.pin;
        if (p.dir === 'in') drawDirArrow(p.side === 'L' ? p.x - 12 : p.x + 4, p.y, false);
        else if (p.dir === 'out' || p.dir === 'buffer') drawDirArrow(p.side === 'R' ? p.x + 4 : p.x - 12, p.y, true);
        else if (p.dir === 'inout') { drawDirArrow(p.x - 8, p.y, false); drawDirArrow(p.x + 6, p.y, true); }
        else if (worldTextVisible(10)) {   // unknown：仅在标记有可读尺寸时显示 ?
          ctx.fillStyle = '#9aa8b5';
          ctx.font = 'bold 10px Consolas';
          ctx.fillText('?', p.side === 'L' ? p.x - 10 : p.x + 5, p.y + 3.5);
        }
      }
      if (worldTextVisible(b.pinFontPx || 10)) {
        ctx.fillStyle = pinHl ? (semanticPins.has(b.key + '\u0000' + p.name) ? C.semanticHl : C.hl) : (p.dir === 'unknown' ? '#8494a4' : C.pinText);
        ctx.font = (p.bus ? 'bold ' : '') + (b.pinFontPx || 10) + 'px Consolas';
        const label = p.displayLabel;
        if (p.side === 'L') ctx.fillText(label, p.x + 8, p.y + 3.5);
        else {
          const w = Number.isFinite(p.labelWidth) ? p.labelWidth : measureTextCached(label).width;
          ctx.fillText(label, p.x - 8 - w, p.y + 3.5);
        }
      }
      // 常量标记：
      //   ① 单常量驱动的端口 → 值直接画在端口旁（预处理层在该端口上带 constValue，
      //      与边界 pad 的 constValue 标注同款：短线 + 橙色值框）。不造 const 块。
      //   ② 多常量 / 「常量+信号」混合 → 由预处理层合成块外 const 块 + style='const' 虚线网连入，
      //      块的画法就是下面通用的块绘制，故此处不再需要专门的"端口打值"分支。
      //   边界端口的常量值（boundary[].constValue）同样走 pad 标注。
      if (p.constValue && worldTextVisible(8)) {
        const val = String(p.constValue);
        ctx.font = '8px Consolas';
        const tw = measureTextCached(val).width;
        ctx.strokeStyle = C.warn;
        ctx.fillStyle = C.warn;
        ctx.lineWidth = 1;
        ctx.setLineDash([]);
        if (p.side === 'L') {
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x - 14, p.y);
          ctx.stroke();
          ctx.strokeRect(p.x - 20 - tw, p.y - 6, tw + 6, 12);
          ctx.fillText(val, p.x - 17 - tw, p.y + 3);
        } else {
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x + 14, p.y);
          ctx.stroke();
          ctx.strokeRect(p.x + 14, p.y - 6, tw + 6, 12);
          ctx.fillText(val, p.x + 17, p.y + 3);
        }
      }
    }
    // 端口折叠提示（§11 未做5 MAX_BLOCK_PINS）：单块端口超限时底部显示 "+N more"
    if (b.morePins > 0 && worldTextVisible(9)) {
      ctx.fillStyle = C.pinText;
      ctx.font = '9px Consolas';
      ctx.fillText('+' + b.morePins + ' more', r.x + 8, r.y + r.h - 5);
    }
    // BD 树单击定位：聚焦块画一圈高亮描边（在块外，不被 pin/标题覆盖）
    if (b.key === focusBlockKey) {
      ctx.strokeStyle = C.hl;
      ctx.lineWidth = worldStrokeWidth(3, true);
      ctx.strokeRect(r.x - 4, r.y - 4, r.w + 8, r.h + 8);
    }
  }
  ctx.restore();
}

function paintOverlay() {
  const octx = overlayCtx || ctx;
  if (!octx) return;
  if (overlayCtx) {
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.clearRect(0, 0, cv.clientWidth, cv.clientHeight);
  }
  if (!scene) return;

  // 悬停多驱动位组装 / 黑盒推断溯源引脚 tooltip（多行，白底描边）
  if (hoverPortTipLines && hoverPortTipLines.length && hoverScr && scene) {
    const head = hoverPortTipLines[0], body = hoverPortTipLines.slice(1);
    octx.font = 'bold 11px Consolas';
    ctx.font = 'bold 11px Consolas';
    const hw = measureTextCached(head).width;
    octx.font = '10px Consolas';
    ctx.font = '10px Consolas';
    let maxw = hw;
    for (const L of body) maxw = Math.max(maxw, measureTextCached(L).width);
    const bw = maxw + 18;
    const lh = 14;
    const bh = body.length ? (8 + 16 + body.length * lh + 6) : 22;
    let tx = hoverScr.x + 14, ty = hoverScr.y - (body.length ? 12 : 26);
    if (tx + bw > cv.clientWidth) tx = Math.max(4, hoverScr.x - bw - 12);
    if (ty + bh > cv.clientHeight) ty = Math.max(4, hoverScr.y - bh - 12);
    if (ty < 4) ty = 4;
    octx.fillStyle = 'rgba(255,255,255,0.97)';
    octx.strokeStyle = C.boxLine;
    octx.lineWidth = 1;
    octx.fillRect(tx, ty, bw, bh);
    octx.strokeRect(tx, ty, bw, bh);
    octx.fillStyle = C.title;
    octx.font = 'bold 11px Consolas';
    octx.fillText(head, tx + 8, ty + (body.length ? 16 : 15));
    if (body.length) {
      octx.font = '10px Consolas';
      let y = ty + 8 + 16;
      for (const L of body) {
        octx.fillStyle = L.trimStart().startsWith('const:') || L.includes(' = ') ? C.warn : C.pinText;
        octx.fillText(L, tx + 8, y + 10);
        y += lh;
      }
    }
  } else if (hoverSignalName && hoverScr && scene) {
    // 悬停网名 tooltip：跟随鼠标（屏幕坐标），白底描边保证压线可读
    const nm = hoverSignalName;
    if (nm) {
      const t = trunc(nm, 44);
      octx.font = '11px Consolas';
      ctx.font = '11px Consolas';
      const tw = measureTextCached(t).width;
      let tx = hoverScr.x + 14, ty = hoverScr.y - 26;
      if (tx + tw + 16 > cv.clientWidth) tx = hoverScr.x - tw - 20;
      octx.fillStyle = 'rgba(255,255,255,0.96)';
      octx.strokeStyle = C.boxLine;
      octx.lineWidth = 1;
      octx.fillRect(tx, ty, tw + 12, 20);
      octx.strokeRect(tx, ty, tw + 12, 20);
      octx.fillStyle = C.title;
      octx.fillText(t, tx + 6, ty + 14);
    }
  }

  // 悬停 const 块 tooltip：显示【该常量块对应引脚】的例化语句（多行，白底描边）
  // 内容由 UI 交付层合成（block.tip = {header, lines}），前端只负责画 —— 本层不做任何解析/合成。
  if (hoverConstKey && hoverScr && scene) {
    const b = scene.byKey.get(hoverConstKey);
    const tip = b && b.tip;
    if (tip && Array.isArray(tip.lines)) {
      const lines = tip.lines;
      ctx.font = 'bold 11px Consolas';
      const hw = tip.header ? measureTextCached(tip.header).width : 0;
      ctx.font = '10px Consolas';
      let maxw = hw;
      for (const L of lines) maxw = Math.max(maxw, measureTextCached(L).width);
      const bw = maxw + 16;
      const lh = 14;
      const bh = 8 + (tip.header ? 16 : 0) + lines.length * lh + 6;
      let tx = hoverScr.x + 16, ty = hoverScr.y + 12;
      if (tx + bw > cv.clientWidth) tx = Math.max(4, hoverScr.x - bw - 12);
      if (ty + bh > cv.clientHeight) ty = Math.max(4, hoverScr.y - bh - 12);
      octx.fillStyle = 'rgba(255,255,255,0.97)';
      octx.strokeStyle = C.warn;                 // 橙色描边：与 const 语义一致
      octx.lineWidth = 1;
      octx.fillRect(tx, ty, bw, bh);
      octx.strokeRect(tx, ty, bw, bh);
      let y = ty + 6;
      if (tip.header) {
        octx.fillStyle = C.title;
        octx.font = 'bold 11px Consolas';
        octx.fillText(tip.header, tx + 8, y + 11);
        y += 16;
      }
      octx.fillStyle = C.warn;
      octx.font = '10px Consolas';
      for (const L of lines) { octx.fillText(L, tx + 8, y + 10); y += lh; }
    }
  }

  // 悬停总线粗端口 tooltip：罗列成员信号 + 是否真实连通（多行，蓝底描边）。
  // 行内容由预处理层给（busPinTip），前端只画——不在 UI 层判定连通性。
  if (hoverBusLines && hoverScr && scene) {
    const lines = hoverBusLines;
    const head = lines[0], body = lines.slice(1);
    ctx.font = 'bold 11px Consolas';
    const hw = measureTextCached(head).width;
    ctx.font = '10px Consolas';
    let maxw = hw;
    for (const L of body) maxw = Math.max(maxw, measureTextCached(L).width);
    const bw = maxw + 18;
    const lh = 14;
    const bh = 8 + 16 + body.length * lh + 6;
    let tx = hoverScr.x + 16, ty = hoverScr.y + 12;
    if (tx + bw > cv.clientWidth) tx = Math.max(4, hoverScr.x - bw - 12);
    if (ty + bh > cv.clientHeight) ty = Math.max(4, hoverScr.y - bh - 12);
    octx.fillStyle = 'rgba(255,255,255,0.97)';
    octx.strokeStyle = C.hl;                     // 蓝色描边：与总线语义一致
    octx.lineWidth = 1;
    octx.fillRect(tx, ty, bw, bh);
    octx.strokeRect(tx, ty, bw, bh);
    octx.fillStyle = C.title;
    octx.font = 'bold 11px Consolas';
    octx.fillText(head, tx + 9, ty + 18);
    octx.font = '10px Consolas';
    let y = ty + 8 + 16;
    for (const L of body) {
      octx.fillStyle = L.charAt(0) === '✗' ? C.warn : C.pinText;   // 未连通的成员用橙色
      octx.fillText(L, tx + 9, y + 10);
      y += lh;
    }
  }
}

function stopAnalysisCardFollow() {
  if (analysisCardFollowRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(analysisCardFollowRaf);
  }
  analysisCardFollowRaf = 0;
  analysisCardLastFrameTs = 0;
}

function cancelAnalysisHoverDebounce() {
  if (analysisHoverDebounceTimer) {
    clearTimeout(analysisHoverDebounceTimer);
    analysisHoverDebounceTimer = null;
  }
}

function cancelAnalysisLoadingRender() {
  if (analysisLoadingRenderTimer) {
    clearTimeout(analysisLoadingRenderTimer);
    analysisLoadingRenderTimer = null;
  }
}

function scheduleLoadingAnalysisCard({ reposition = 'clamp' } = {}) {
  cancelAnalysisLoadingRender();
  const targetKey = hoverAnalysisKey;
  const targetSceneId = scene ? scene.sceneId : null;
  analysisLoadingRenderTimer = setTimeout(() => {
    analysisLoadingRenderTimer = null;
    if (!scene || scene.sceneId !== targetSceneId) return;
    if (hoverAnalysisKey !== targetKey || hoverAnalysisStatus !== 'loading') return;
    renderAnalysisCard({ reposition });
  }, ANALYSIS_LOADING_RENDER_DELAY_MS);
}

function clearAnalysisCardTimers() {
  stopAnalysisCardFollow();
  cancelAnalysisHoverDebounce();
  cancelAnalysisLoadingRender();
  if (analysisCardHideTimer) { clearTimeout(analysisCardHideTimer); analysisCardHideTimer = null; }
}

function hideAnalysisCardNow() {
  clearAnalysisCardTimers();
  hoverAnalysisKey = null;
  hoverAnalysis = null;
  hoverAnalysisStatus = 'missing';
  hoverAnalysisVersion = 0;
  analysisCardPos = null;
  analysisCardTarget = null;
  analysisCardDims = null;
  analysisCardPositionedKey = null;
  analysisCardPointerInside = false;
  pathPointerInside = false;
  if (analysisCard) {
    analysisCard.style.display = 'none';
  }
}

function getAnalysisCardDims(force = false) {
  if (!analysisCard) return { width: 0, height: 0 };
  if (force || !analysisCardDims) {
    const r = typeof analysisCard.getBoundingClientRect === 'function'
      ? analysisCard.getBoundingClientRect()
      : { width: 0, height: 0 };
    analysisCardDims = { width: r.width || 0, height: r.height || 0 };
  }
  return analysisCardDims;
}

function getAnalysisCardBounds() {
  if (!analysisCard || analysisCard.style.display !== 'block') return null;
  const dims = getAnalysisCardDims(false);
  const left = analysisCardPos ? analysisCardPos.left : 0;
  const top = analysisCardPos ? analysisCardPos.top : 0;
  return { left, top, right: left + dims.width, bottom: top + dims.height, width: dims.width, height: dims.height };
}

function distanceToCardBox(px, py, box) {
  const dx = px < box.left ? box.left - px : (px > box.right ? px - box.right : 0);
  const dy = py < box.top ? box.top - py : (py > box.bottom ? py - box.bottom : 0);
  return Math.hypot(dx, dy);
}

function isApproachingCard(prevPt, currPt) {
  const box = getAnalysisCardBounds();
  if (!box || !prevPt || !currPt) return false;
  const currDist = distanceToCardBox(currPt.x, currPt.y, box);
  if (currDist > ANALYSIS_CARD_BRAKE_DIST) return false;
  if (currDist === 0) return true;
  const prevDist = distanceToCardBox(prevPt.x, prevPt.y, box);
  return currDist < prevDist - 0.5;
}

function isInCardApproachCorridor(prevPt, currPt) {
  const box = getAnalysisCardBounds();
  if (!box || !prevPt || !currPt) return false;
  const currDist = distanceToCardBox(currPt.x, currPt.y, box);
  if (currDist > ANALYSIS_CARD_CORRIDOR_MAX_DIST) return false;
  if (currDist === 0) return true;
  const prevDist = distanceToCardBox(prevPt.x, prevPt.y, box);
  return currDist < prevDist - 0.5;
}

function computeAnalysisCardTarget(scrX, scrY) {
  const rect = getCanvasRect();
  const pointerX = rect.left + scrX;
  const pointerY = rect.top + scrY;
  const dims = getAnalysisCardDims(false);
  const viewportW = window.innerWidth || cv.clientWidth || 1000;
  const viewportH = window.innerHeight || cv.clientHeight || 800;
  const maxLeft = Math.max(4, viewportW - dims.width - 8);
  const maxTop = Math.max(4, viewportH - dims.height - 8);

  let left = pointerX + ANALYSIS_CARD_OFFSET_X;
  if (left + dims.width + 8 > viewportW) {
    const flippedLeft = pointerX - dims.width - ANALYSIS_CARD_OFFSET_X;
    const leftSpace = pointerX - ANALYSIS_CARD_OFFSET_X - 4;
    const rightSpace = viewportW - 8 - left;
    if (flippedLeft >= 4 || leftSpace >= rightSpace) {
      left = flippedLeft;
    }
  }

  let top = pointerY + ANALYSIS_CARD_OFFSET_Y;
  if (top + dims.height + 8 > viewportH) {
    const flippedTop = pointerY - dims.height - ANALYSIS_CARD_OFFSET_Y;
    const topSpace = pointerY - ANALYSIS_CARD_OFFSET_Y - 4;
    const bottomSpace = viewportH - 8 - top;
    if (flippedTop >= 4 || topSpace >= bottomSpace) {
      top = flippedTop;
    }
  }

  return {
    left: Math.max(4, Math.min(left, maxLeft)),
    top: Math.max(4, Math.min(top, maxTop)),
  };
}

function applyAnalysisCardPos(left, top) {
  if (!analysisCard) return;
  const rx = Math.round(left);
  const ry = Math.round(top);
  if (analysisCardPos && analysisCardPos.left === rx && analysisCardPos.top === ry) return;
  analysisCard.style.transform = `translate3d(${rx}px, ${ry}px, 0)`;
  analysisCardPos = { left: rx, top: ry };
}

function placeAnalysisCardAt(scrX, scrY) {
  if (!analysisCard) return;
  stopAnalysisCardFollow();
  getAnalysisCardDims(true);
  const next = computeAnalysisCardTarget(scrX, scrY);
  applyAnalysisCardPos(next.left, next.top);
  analysisCardTarget = { ...next };
  analysisCardPositionedKey = hoverAnalysisKey;
}

function placeAnalysisCardUnderPath() {
  if (!analysisCard || !pathEl) return;
  stopAnalysisCardFollow();
  const rect = pathEl.getBoundingClientRect();
  const dims = getAnalysisCardDims(true);
  const viewportW = window.innerWidth || cv.clientWidth || 1000;
  const viewportH = window.innerHeight || cv.clientHeight || 800;
  const maxLeft = Math.max(8, viewportW - dims.width - 8);
  const maxTop = Math.max(4, viewportH - dims.height - 8);
  const left = Math.max(8, Math.min(Math.round(rect.left || 0), maxLeft));
  const top = Math.max(4, Math.min(Math.round((rect.bottom || 0) + 6), maxTop));
  applyAnalysisCardPos(left, top);
  analysisCardTarget = { left, top };
  analysisCardPositionedKey = '@scope';
}

function clampAnalysisCardIntoViewport(forceMeasure = false) {
  if (!analysisCard || analysisCard.style.display !== 'block' || !analysisCardPos) return;
  const dims = getAnalysisCardDims(forceMeasure);
  const minLeft = hoverAnalysisKey === '@scope' ? 8 : 4;
  const maxLeft = Math.max(minLeft, (window.innerWidth || cv.clientWidth || 1000) - dims.width - 8);
  const maxTop = Math.max(4, (window.innerHeight || cv.clientHeight || 800) - dims.height - 8);
  const left = Math.max(minLeft, Math.min(analysisCardPos.left, maxLeft));
  const top = Math.max(4, Math.min(analysisCardPos.top, maxTop));
  if (left !== analysisCardPos.left || top !== analysisCardPos.top) {
    applyAnalysisCardPos(left, top);
    if (analysisCardTarget) {
      analysisCardTarget = {
        left: Math.max(minLeft, Math.min(analysisCardTarget.left, maxLeft)),
        top: Math.max(4, Math.min(analysisCardTarget.top, maxTop)),
      };
    }
  }
}

function stepAnalysisCardFollow(ts) {
  analysisCardFollowRaf = 0;
  if (analysisCardPointerInside || !hoverAnalysisKey || !analysisCardPos || !analysisCardTarget) return;
  if (!analysisCard || analysisCard.style.display !== 'block') return;
  const now = typeof ts === 'number' && Number.isFinite(ts) ? ts : performance.now();
  const dt = analysisCardLastFrameTs ? Math.min(64, Math.max(4, now - analysisCardLastFrameTs)) : 16;
  analysisCardLastFrameTs = now;
  const alpha = 1 - Math.exp(-dt / ANALYSIS_CARD_FOLLOW_TAU_MS);
  const dx = analysisCardTarget.left - analysisCardPos.left;
  const dy = analysisCardTarget.top - analysisCardPos.top;
  if (Math.hypot(dx, dy) < 0.5) {
    applyAnalysisCardPos(analysisCardTarget.left, analysisCardTarget.top);
    analysisCardLastFrameTs = 0;
    return;
  }
  applyAnalysisCardPos(analysisCardPos.left + dx * alpha, analysisCardPos.top + dy * alpha);
  analysisCardFollowRaf = requestAnimationFrame(stepAnalysisCardFollow);
}

function analysisCardCrossesPointer(prevPos, nextTarget, scrX, scrY) {
  const rect = getCanvasRect();
  const dims = getAnalysisCardDims(false);
  const px = rect.left + scrX;
  const py = rect.top + scrY;
  const prevLeftOf = prevPos.left + dims.width <= px;
  const prevRightOf = prevPos.left >= px;
  const nextLeftOf = nextTarget.left + dims.width <= px;
  const nextRightOf = nextTarget.left >= px;
  const prevAbove = prevPos.top + dims.height <= py;
  const prevBelow = prevPos.top >= py;
  const nextAbove = nextTarget.top + dims.height <= py;
  const nextBelow = nextTarget.top >= py;
  return (prevLeftOf && nextRightOf) || (prevRightOf && nextLeftOf) ||
         (prevAbove && nextBelow) || (prevBelow && nextAbove);
}

function updateAnalysisCardFollowTarget(scrX, scrY) {
  if (!analysisCard || analysisCard.style.display !== 'block' || analysisCardPointerInside) return;
  analysisCardTarget = computeAnalysisCardTarget(scrX, scrY);
  if (!analysisCardPos || analysisCardCrossesPointer(analysisCardPos, analysisCardTarget, scrX, scrY)) {
    stopAnalysisCardFollow();
    applyAnalysisCardPos(analysisCardTarget.left, analysisCardTarget.top);
    return;
  }
  if (!analysisCardFollowRaf) {
    analysisCardLastFrameTs = 0;
    analysisCardFollowRaf = requestAnimationFrame(stepAnalysisCardFollow);
  }
}

function resetCanvasCursorIfIdle() {
  if (cv && mode !== 'panning' && cv.style.cursor !== 'default') {
    cv.style.cursor = 'default';
  }
}

function scheduleAnalysisCardCorridorHide() {
  if (analysisCardHideTimer) return;
  analysisCardHideTimer = setTimeout(() => {
    analysisCardHideTimer = null;
    if (analysisCardPointerInside) return;
    const hadHover = !!hoverAnalysisKey;
    hideAnalysisCardNow();
    resetCanvasCursorIfIdle();
    if (hadHover) {
      updateHoverStatusText();
      drawOverlay();
    }
  }, ANALYSIS_CARD_CORRIDOR_GRACE_MS);
}

function renderAnalysisCard({ reposition = 'clamp' } = {}) {
  if (!analysisCard) return;
  const target = resolveAnalysisTarget(hoverAnalysisKey);
  const isScopeTarget = hoverAnalysisKey === '@scope';
  if (!target || (!isScopeTarget && !hoverScr) || !scene) {
    clearAnalysisCardTimers();
    analysisCardPos = null;
    analysisCardPositionedKey = null;
    analysisCard.style.display = 'none';
    return;
  }
  const renderKey = `${scene.sceneId}|${hoverAnalysisKey}|${hoverAnalysisStatus}|${hoverAnalysisVersion}`;
  if (renderKey !== analysisCardRenderKey) {
    const appendText = (parent, tag, value, className) => {
      const el = document.createElement(tag);
      if (className) el.className = className;
      el.textContent = String(value ?? '');
      parent.appendChild(el);
      return el;
    };
    const attachDetailsClamp = detailsEl => {
      if (detailsEl && typeof detailsEl.addEventListener === 'function') {
        detailsEl.addEventListener('toggle', () => clampAnalysisCardIntoViewport(true));
      }
    };
    analysisCard.replaceChildren();
    const titleLabel = target.type
      ? `${target.analysisPath || target.inst || target.key} · ${target.type}`
      : (target.analysisPath && target.title && target.analysisPath !== target.title
        ? `${target.analysisPath} · ${target.title}`
        : (target.analysisPath || target.title || target.inst || target.key));
    appendText(analysisCard, 'div', titleLabel, 'analysis-title');
    if (!hoverAnalysis) {
      appendText(analysisCard, 'p', hoverAnalysisStatus === 'stale' ? tr('分析已过期，请重新运行 AI 全量解析')
        : hoverAnalysisStatus === 'loading' ? tr('正在读取已保存的模块分析…')
          : tr('此模块尚无已保存的分析结果；请运行 AI 全量解析。'));
    } else {
      if (hoverAnalysisStatus === 'stale') appendText(analysisCard, 'p', tr('此结果对应旧源码或旧网表事实，需重新运行分析。'), 'analysis-warning');
      if (hoverAnalysisStatus === 'partial') appendText(analysisCard, 'p', tr('部分结果：源码或解析事实不完整。'), 'analysis-warning');
      if (hoverAnalysis.summary) appendText(analysisCard, 'p', hoverAnalysis.summary, 'analysis-summary');
      // Consume canonical Layer 0 object schemas ({ title, text, evidenceIds } for details;
      // { text, evidenceIds } for relations and limitations) without UI-side guesswork.
      const details = Array.isArray(hoverAnalysis.details) ? hoverAnalysis.details : [];
      if (details.length) {
        const section = document.createElement('details');
        attachDetailsClamp(section);
        appendText(section, 'summary', tr('详细功能'));
        for (const item of details) {
          if (!item || typeof item !== 'object') continue;
          appendText(section, 'strong', item.title || tr('说明'));
          appendText(section, 'p', item.text || '');
        }
        analysisCard.appendChild(section);
      }
      const relations = Array.isArray(hoverAnalysis.relations) ? hoverAnalysis.relations : [];
      if (relations.length) {
        const section = document.createElement('details');
        attachDetailsClamp(section);
        appendText(section, 'summary', `${tr('连接关系')} (${relations.length})`);
        for (const item of relations) {
          if (!item || typeof item !== 'object') continue;
          appendText(section, 'p', item.text || '');
        }
        analysisCard.appendChild(section);
      }
      const limitations = Array.isArray(hoverAnalysis.limitations) ? hoverAnalysis.limitations : [];
      if (limitations.length) {
        const section = document.createElement('details');
        attachDetailsClamp(section);
        appendText(section, 'summary', `${tr('限制')} (${limitations.length})`);
        for (const item of limitations) {
          if (!item || typeof item !== 'object') continue;
          appendText(section, 'p', item.text || '');
        }
        analysisCard.appendChild(section);
      }
    }
    analysisCardRenderKey = renderKey;
    analysisCardDims = null;
  }
  const wasHidden = analysisCard.style.display !== 'block';
  analysisCard.style.display = 'block';
  if (isScopeTarget) {
    if (wasHidden || reposition === 'immediate' || analysisCardPositionedKey !== '@scope' || !analysisCardPos) {
      placeAnalysisCardUnderPath();
    } else {
      clampAnalysisCardIntoViewport(analysisCardDims === null);
    }
  } else if (wasHidden || reposition === 'immediate' || analysisCardPositionedKey !== hoverAnalysisKey || !analysisCardPos) {
    placeAnalysisCardAt(hoverScr.x, hoverScr.y);
  } else if (!analysisCardPointerInside && hoverScr && analysisCardDims === null) {
    const dims = getAnalysisCardDims(true);
    const viewportW = window.innerWidth || cv.clientWidth || 1000;
    const viewportH = window.innerHeight || cv.clientHeight || 800;
    const rect = getCanvasRect();
    const px = rect.left + hoverScr.x;
    const py = rect.top + hoverScr.y;
    const overflows = analysisCardPos.left + dims.width + 8 > viewportW ||
      analysisCardPos.top + dims.height + 8 > viewportH;
    const coversPointer = px >= analysisCardPos.left && px <= analysisCardPos.left + dims.width &&
      py >= analysisCardPos.top && py <= analysisCardPos.top + dims.height;
    if (overflows || coversPointer) {
      placeAnalysisCardAt(hoverScr.x, hoverScr.y);
    } else {
      clampAnalysisCardIntoViewport(false);
    }
  } else {
    clampAnalysisCardIntoViewport(analysisCardDims === null);
  }
}

function trunc(s, n) { s = String(s); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

// ---------- 命中 ----------
function toWorld(px, py) { return { x: (px - view.tx) / view.scale, y: (py - view.ty) / view.scale }; }
function blockAt(wx, wy) {
  for (const e of candidates(wx,wy,wx,wy,0)) {
    const b=scene.blocks[e[1]],r=b.r;
    if(wx>=r.x&&wx<=r.x+r.w&&wy>=r.y&&wy<=r.y+r.h)return b;
  }
  return null;
}
function pinAt(wx, wy) {
  const th = 6 / view.scale;
  for (const e of candidates(wx-th,wy-th,wx+th,wy+th,1)) {
    const b=scene.blocks[e[1]], pins = b.pins || b.ports || [], p=pins[e[2]];
    if (p && Math.abs(wx-p.x)<=th && Math.abs(wy-p.y)<=th) return { blockKey:b.key,port:p.name,pin:p };
  }
  return null;
}
function padAt(wx, wy) {
  const th = 8 / view.scale;
  for (const e of candidates(wx-th,wy-th,wx+th,wy+th,2)) {
    const p=scene.pads[e[1]];if(Math.abs(wx-p.x)<=th&&Math.abs(wy-p.y)<=th)return p;
  }
  return null;
}

function distToSegSq(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  if (dx === 0 && dy === 0) return (px - x1) ** 2 + (py - y1) ** 2;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return (px - (x1 + t * dx)) ** 2 + (py - (y1 + t * dy)) ** 2;
}
function wireAt(wx, wy) {
  if (!scene) return null;
  const th=Math.max(4,6/view.scale);let best=null,bestD=th*th;
  for(const e of candidates(wx-th,wy-th,wx+th,wy+th,3)) {
    const n=scene.nets[e[1]],poly=e[2]<n.polys.length?n.polys[e[2]]:n.relationPolys[e[2]-n.polys.length],p=poly[e[3]],q=poly[e[3]+1];
    const d=distToSegSq(wx,wy,p[0],p[1],q[0],q[1]);if(d<=bestD){bestD=d;best=n.id;}
  }
  return best;
}

function netSignalOf(blockKey, port) {
  if (!scene) return null;
  return scene.netKey.get(blockKey + '\u0000' + port) || null;
}

function netIdsForPort(portKey) {
  if (!scene || !portKey) return [];
  const multi = scene.netsByPort && scene.netsByPort.get(portKey);
  const rawIds = (Array.isArray(multi) && multi.length)
    ? multi
    : (() => {
        const single = scene.netByPort && scene.netByPort.get(portKey);
        return single ? [single] : [];
      })();
  const resolved = [];
  const seen = new Set();
  for (let nid of rawIds) {
    if (!nid) continue;
    if (scene.absorbedToBus) nid = scene.absorbedToBus.get(nid) || nid;
    if (!seen.has(nid)) { seen.add(nid); resolved.push(nid); }
  }
  return resolved;
}

function isZhLocale() {
  if (typeof document !== 'undefined' && document.documentElement && typeof document.documentElement.lang === 'string' && document.documentElement.lang) {
    return /^zh/i.test(document.documentElement.lang);
  }
  return false;
}

function inferredDirTag(pinObj) {
  if (!pinObj || typeof pinObj.dirSource !== 'string' || !pinObj.dirSource.startsWith('blackbox-')) return '';
  return isZhLocale() ? '[无源码推断]' : '[inferred]';
}

function getPortBitAssembly(blockKey, portName, pinObj) {
  if (pinObj && pinObj.portBitAssembly && typeof pinObj.portBitAssembly === 'object') {
    return pinObj.portBitAssembly;
  }
  if (scene && scene.portBitAssembly && portName) {
    const key = blockKey ? (blockKey + '\u0000' + portName) : portName;
    return scene.portBitAssembly.get(key) || null;
  }
  return null;
}

function formatPortAssemblyLines(pinObj, assembly, baseLabel) {
  const tag = inferredDirTag(pinObj);
  const headerBase = baseLabel || (pinObj && (pinObj.displayLabel || pinObj.name)) || '';
  const widthSuffix = assembly && assembly.targetWidth && !headerBase.includes('[') ? `[${assembly.targetWidth - 1}:0]` : '';
  const header = [headerBase + widthSuffix, tag].filter(Boolean).join(' ');
  const lines = [header];
  if (assembly) {
    if (assembly.constLabel) {
      lines.push(`const: ${assembly.constLabel}`);
    }
    if (Array.isArray(assembly.constSegments) && assembly.constSegments.length) {
      for (const seg of assembly.constSegments) {
        const range = seg.msb === seg.lsb ? `[${seg.msb}]` : `[${seg.msb}:${seg.lsb}]`;
        lines.push(`  ${range} = ${seg.value}`);
      }
    }
    if (Array.isArray(assembly.signalDrivers) && assembly.signalDrivers.length) {
      for (const drv of assembly.signalDrivers) {
        const sig = drv.signal || drv.netId || '';
        if (Array.isArray(drv.sliceMappings) && drv.sliceMappings.length) {
          const slices = drv.sliceMappings.map(m => {
            const dst = m.dstMsb === m.dstLsb ? `[${m.dstMsb}]` : `[${m.dstMsb}:${m.dstLsb}]`;
            return `${dst} <- ${m.srcSelector || sig}`;
          }).join(', ');
          lines.push(`  ${sig}: ${slices}`);
        } else {
          lines.push(`  ${sig}`);
        }
      }
    }
  }
  return lines;
}

function formatPortAssemblySummary(pinObj, assembly, baseLabel) {
  const tag = inferredDirTag(pinObj);
  const parts = [];
  if (baseLabel) parts.push(baseLabel);
  if (tag) parts.push(tag);
  if (assembly) {
    if (assembly.constLabel) parts.push(`const=${assembly.constLabel}`);
    if (Array.isArray(assembly.signalDrivers) && assembly.signalDrivers.length) {
      parts.push(assembly.signalDrivers.map(d => d.signal || d.netId).filter(Boolean).join(' + '));
    }
  }
  return parts.join(' ');
}

// 总线粗端口的成员摘要（点开总线的入口）。成员清单与「是否真实连通」全部由预处理层标好，
// 这里只罗列——两端信号集不一致时（master 有 tuser / slave 没有），未连通的成员会明确列出，
// 用户由此看出"总线上有根信号没接"，而不是整根线静默消失。
function busPinSummary(p) {
  const ms = p.busMembers || [];
  const tag = inferredDirTag(p);
  const head = (p.label || p.name) + '  [' + (p.busType || 'bus') + ']' + (tag ? ' ' + tag : '') + '  '
    + ms.length + tr(' 成员 / ') + (p.busConnected != null ? p.busConnected : ms.length) + tr(' 连通');
  const list = ms.map(m => (m.constValue ? '=' : m.connected ? '✓' : '✗')
    + (m.logical || m.port) + (m.constValue ? '(' + m.constValue + ')' : '')).join('  ');
  return head + (list ? '：' + list : '');
}
// 总线粗端口悬停时鼠标旁的浮层（与悬停连线同一套 tooltip 机制）。
function busPinTip(p) {
  const ms = p.busMembers || [];
  const tag = inferredDirTag(p);
  const lines = [[(p.label || p.name) + '  [' + (p.busType || 'bus') + ']', tag].filter(Boolean).join(' ')];
  for (const m of ms) {
    lines.push((m.constValue ? '= ' : m.connected ? '✓ ' : '✗ ') + (m.logical || m.port)
      + (m.width && m.width > 1 ? ' [' + m.width + ']' : '')
      + (m.constValue ? ' = ' + m.constValue : m.connected ? '' : tr('（无对端）')));
  }
  return lines;
}

function streamSummary(block) {
  if (!block || block.type !== 'STREAM') return '';
  if (block.dependencyStatus === 'partial')
    return `STREAM partial: ${block.streamPartialReason || 'mapping incomplete'}; known dependencies retained`;
  if (block.streamTransform === 'reverseChunks') {
    const tail = block.streamTailBits ? `; MSB tail ${block.streamTailBits} bits` : '';
    return `STREAM reverse chunks: slice ${block.streamSliceSize} bits, ${block.streamChunkCount} chunks${tail}; bit order within chunks preserved`;
  }
  return `STREAM identity order: ${block.streamBitWidth} bits`;
}

function streamPinMappingSummary(block, pin) {
  const mapping = window.airtlSceneProtocol.describeStreamOperandMapping(block, pin, 6);
  if (!mapping) return '';
  const ranges = mapping.ranges.map(range => {
    const source = range.sourceStart + range.width - 1;
    const target = range.targetStart + range.width - 1;
    return mapping.role === 'targetFromValue'
      ? `value [${target}:${range.targetStart}] → target [${source}:${range.sourceStart}]`
      : `operand [${source}:${range.sourceStart}] → result [${target}:${range.targetStart}]`;
  });
  if (mapping.truncated) ranges.push(`… ${mapping.rangeCount - mapping.ranges.length} more ranges`);
  return ranges.join('; ');
}

function expressionConversionSummary(block) {
  const conversions = block && block.operandConversions;
  const summaries = Array.isArray(conversions) ? conversions.map(item => {
    const subject = item.signalRef || item.sourceKind || 'expression';
    const widths = item.sourceWidth && item.destinationWidth
      ? ` ${item.sourceWidth}→${item.destinationWidth} bit` : '';
    const signed = typeof item.sourceSigned === 'boolean' && typeof item.destinationSigned === 'boolean'
      ? ` signed ${item.sourceSigned}→${item.destinationSigned}` : '';
    const states = typeof item.sourceFourState === 'boolean' && typeof item.destinationFourState === 'boolean'
      ? ` fourState ${item.sourceFourState}→${item.destinationFourState}` : '';
    return `${subject}${widths} (${item.operation}${signed}${states})`;
  }) : [];
  if (block && block.resizeMode && block.resizeInputWidth && block.resizeOutputWidth) {
    let summary = `function output ${block.resizeInputWidth}→${block.resizeOutputWidth} bit (${block.resizeMode})`;
    if (block.resizeDroppedInputWidth) summary += `; ${block.resizeDroppedInputWidth} high input bit(s) dropped`;
    summaries.push(summary);
  }
  return summaries.length ? 'Slang conversions: ' + summaries.join('; ') : '';
}

// 高亮焦点网络（含单网或多驱动端口挂载的全部独立驱动网）。再次点击同一选择 → 取消高亮。
function setFocusNet(nidOrList, sigName, toggle = true) {
  const idList = Array.isArray(nidOrList)
    ? nidOrList.filter(id => typeof id === 'string' && id)
    : (typeof nidOrList === 'string' && nidOrList ? [nidOrList] : []);
  const primaryId = idList[0] || null;
  const sameSelection = toggle &&
    primaryId !== null &&
    focusNetId === primaryId &&
    focusSignalRef === sigName &&
    focusNetIds.length === idList.length &&
    focusNetIds.every((id, idx) => id === idList[idx]);
  focusNetIds = sameSelection ? [] : idList;
  focusNetId = focusNetIds[0] || null;
  focusSignalRef = focusNetId ? sigName : '';
  focusName = focusNetId ? (tr('高亮网络: ') + sigName) : '';
  const physical = { nets: new Set(), pins: new Set(), pads: new Set() };
  for (const id of focusNetIds) {
    const meta = scene && scene.netMeta ? scene.netMeta.get(id) : null;
    const group = meta && scene.connectivity && scene.connectivity.groups ? scene.connectivity.groups[meta.groupId] : null;
    if (group) {
      for (const n of (group.nets || [])) physical.nets.add(n);
      for (const p of (group.pins || [])) physical.pins.add(p);
      for (const pad of (group.pads || [])) physical.pads.add(pad);
    } else {
      physical.nets.add(id);
    }
  }
  activeHighlight = window.airtlSceneProtocol.expandStreamDataflowHighlight(scene, physical);
  window.__bdhighlight = activeHighlight;
  draw();
  statusEl.textContent = focusNetId
    ? focusName + (activeHighlight.semanticNets.size ? ' | STREAM dataflow highlighted in purple; nets remain distinct' : '')
    : tr('已取消高亮');
}

// BD 树单击定位：把指定实例块居中并高亮（不改变勾选/导出状态）。
// f: { inst, type } —— 先按实例名精确匹配；generate 展开后实例名被改写时，退而按类型匹配
// （同类型唯一则直接定位，多个则取前缀匹配者），避免「定位失败」。
function focusBlock(f) {
  if (!scene || !f) { statusEl.textContent = tr('尚未加载 Block Design'); return; }
  const inst = f.inst, type = f.type;
  let b = scene.blocks.find(bl => bl.inst === inst);
  if (!b && type) {
    const cand = scene.blocks.filter(bl => bl.type === type);
    if (cand.length === 1) b = cand[0];
    else if (cand.length > 1) b = cand.find(bl => (bl.inst || '').startsWith(inst)) || cand[0];
  }
  if (!b) { statusEl.textContent = tr('定位失败：当前视图无实例块 ') + (inst || ''); return; }
  if (cv.clientWidth <= 0 || cv.clientHeight <= 0) {
    viewFitPending = true;
    pendingFocusInst = f;
    return;
  }
  viewFitPending = false;
  pendingFocusInst = null;
  focusBlockKey = b.key;
  const r = b.r;
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
  const s = Math.max(view.scale, 0.5);   // 保证被定位块足够清晰（已放大时不强行缩放）
  view.scale = s;
  view.tx = cv.clientWidth / 2 - cx * s;
  view.ty = cv.clientHeight / 2 - cy * s;
  lastFocusedSceneId = scene.sceneId;
  draw();
  statusEl.textContent = tr('定位: ') + b.inst + '  (' + b.type + ')';
}

// ---------- 交互 ----------
cv.addEventListener('mousedown', e => {
  // 仅左键参与单击/双击/勾选/平移。BUG 修复：mousedown 对所有按键都触发，
  // 原先右键 mousedown 也进入本 handler —— 左键单击块后 400ms 内右键同一块（想弹菜单）
  // 会被 lastClick 双击判定误判为"双击"，直接跳进下级模块/源码。右键行为全权交给 contextmenu。
  if (e.button !== 0) return;
  hideAnalysisCardNow();
  const w = toWorld(e.offsetX, e.offsetY);
  const pin = pinAt(w.x, w.y);
  const pad = padAt(w.x, w.y);
  if (pin) {
    const portKey = pin.blockKey + '\u0000' + pin.port;
    const nids = netIdsForPort(portKey);
    const sig = netSignalOf(pin.blockKey, pin.port) ||
      (nids.length > 1
        ? nids.map(id => (scene.netMeta.get(id)?.name || id)).join(', ')
        : (nids[0] ? (scene.netMeta.get(nids[0])?.name || nids[0]) : null));
    if (nids.length > 0 && sig) {
      // 单击已连 pin → 高亮该接口所属的网络（多驱动端口时高亮全部独立驱动网；再点取消）
      setFocusNet(nids.length > 1 ? nids : nids[0], sig);
      // 总线粗端口：高亮之余把成员清单打进状态栏（点开总线的入口）。
      // 成员是否真实连通由预处理层标好（connected），前端只罗列，不判定。
      if (pin.pin && pin.pin.bus && pin.pin.busMembers && pin.pin.busMembers.length)
        statusEl.textContent = busPinSummary(pin.pin);
      return;
    }
    // 单常量驱动的端口没有网（值已写在端口旁）→ 说明是常量输入，不是悬空
    const constVal = pin.constValue || (pin.pin && pin.pin.constValue);
    statusEl.textContent = constVal
      ? tr('该 pin 由常量 ') + constVal + tr(' 驱动（无网可高亮）')
      : tr('该端口未连接');
    // 总线端口即便没有网（全部成员都无对端）也要能点开看成员
    if (pin.pin && pin.pin.bus && pin.pin.busMembers && pin.pin.busMembers.length)
      statusEl.textContent = busPinSummary(pin.pin);
    return;
  }
  if (pad) {
    const nids = netIdsForPort(pad.name);
    const sig = scene.netKey.get(pad.name) ||
      (nids.length > 1
        ? nids.map(id => (scene.netMeta.get(id)?.name || id)).join(', ')
        : (nids[0] ? (scene.netMeta.get(nids[0])?.name || nids[0]) : ''));
    if (nids.length > 0) { setFocusNet(nids.length > 1 ? nids : nids[0], sig); return; }
    statusEl.textContent = tr('该端口未连接');
    return;
  }
  // 点击连线 → 高亮该网络（及全部同名网、连接的引脚）
  const wid = wireAt(w.x, w.y);
  if (wid) {
    const meta = scene.netMeta.get(wid);
    setFocusNet(wid, meta ? meta.name : '');
    return;
  }
  const b = blockAt(w.x, w.y);
  if (b) {
    const r = b.r;
    const onCheckbox = w.x >= r.x + 4 && w.x <= r.x + 18 && w.y >= r.y + 3 && w.y <= r.y + 17;
    const ctrl = e.ctrlKey || e.metaKey;
    const now = Date.now();
    // 双击打开只在【无 ctrl】时判断（ctrl 复选不触发双击，否则 Ctrl 连点会误开模块）
    const isDouble = !ctrl && lastClick.key === b.key && now - lastClick.t < 400 &&
      (w.x - lastClick.x) ** 2 + (w.y - lastClick.y) ** 2 < 100;
    if (onCheckbox || !isDouble) {
      // 单击块任意区域（含勾选框）→ 选中/取消
      if (ctrl) {
        // Ctrl 复选：toggle 该块，不影响其它
        if (checked.has(b.key)) checked.delete(b.key); else checked.add(b.key);
      } else if (checked.has(b.key) && checked.size > 1) {
        // 已多选时单击其中一块：保持多选不变（不重置为单选）
        // ——否则用户 Ctrl 多选后单击任一已选块，多选被清掉
      } else {
        // 单击未选块（或单选状态下）：单选（只选这个）
        checked = new Set([b.key]);
      }
      draw(); updateStatus();
      const a = api();
      if (a) a.postMessage({ type: 'selectionChanged', ids: [...checked] });
      if (!isDouble) lastClick = { key: b.key, t: now, x: w.x, y: w.y };
      return;
    }
    // 双击（无 ctrl，且不是勾选框）→ 打开模块
    if (b.isConst) {
      // 常量源伪块：没有源码也没有子模块，提示说明即可（不打开空文件）
      const a = api();
      if (a) a.postMessage({ type: 'notice', message: '"' + b.inst + '" ' + tr('是常量源（const），没有源码定义，也没有内部模块。') });
    } else {
      // Native navigation decides: enter a readable module, open its definition,
      // or locate the instantiation of a primitive / unavailable black box.
      navigate(b.key, 'open');
    }
    lastClick = { key: null, t: 0, x: 0, y: 0 };
  } else {
    // 点击空白：无 ctrl 且有选中 → 取消选择；否则平移
    if (!e.ctrlKey && checked.size) {
      checked = new Set();
      draw(); updateStatus();
      const a = api();
      if (a) a.postMessage({ type: 'selectionChanged', ids: [] });
      return;
    }
    mode = 'panning';
    panStart = { px: e.offsetX, py: e.offsetY, tx: view.tx, ty: view.ty };
    cv.style.cursor = 'move';
  }
});
window.addEventListener('mousemove', e => {
  if (e.target !== cv) return;
  pendingPointerEvent = { offsetX: e.offsetX, offsetY: e.offsetY };
  if (!frameRafId) frameRafId = requestAnimationFrame(runScheduledFrame);
});
function pointerMove(e, inFrame = false) {
  const scheduleBase = () => { if (inFrame) { dirtyBase = true; dirtyOverlay = true; } else draw(); };
  const scheduleOverlay = () => { if (inFrame) { dirtyOverlay = true; } else drawOverlay(); };
  if (mode === 'panning') {
    view.tx = panStart.tx + (e.offsetX - panStart.px);
    view.ty = panStart.ty + (e.offsetY - panStart.py);
    scheduleBase();
    return;
  }
  // 悬停仅重绘轻量浮层 (#cvOverlay)，底图 (#cv) 在普通鼠标移动时 0 重绘。
  if (scene) {
    const cvRect = getCanvasRect();
    const currVp = { x: cvRect.left + e.offsetX, y: cvRect.top + e.offsetY };
    const prevVp = lastPointerViewport;
    lastPointerViewport = currVp;
    if (analysisCardPointerInside || pathPointerInside) return;
    const w = toWorld(e.offsetX, e.offsetY);
    const wid = wireAt(w.x, w.y);
    const hb = blockAt(w.x, w.y);
    const ckey = (hb && hb.tip) ? hb.key : null;
    const bp = pinAt(w.x, w.y);
    const hpad = !bp ? padAt(w.x, w.y) : null;
    const bpin = (bp && bp.pin && bp.pin.bus && bp.pin.busMembers && bp.pin.busMembers.length) ? bp.pin : null;
    const bkey = bpin ? bp.blockKey + '\u0000' + bp.port : null;
    const skey = hb && hb.type === 'STREAM' ? hb.key : null;
    const ekey = hb && ((Array.isArray(hb.operandConversions) && hb.operandConversions.length) || hb.resizeMode) ? hb.key : null;
    const akey = hb && typeof hb.analysisRef === 'string' && hb.analysisRef ? hb.key : null;
    const meta = wid ? scene.netMeta.get(wid) : null;
    const pinObj = bp ? bp.pin : hpad;
    const pinAssembly = !bpin
      ? (bp ? getPortBitAssembly(bp.blockKey, bp.port, bp.pin)
        : (hpad && !hpad.bus ? getPortBitAssembly(null, hpad.name, hpad) : null))
      : null;
    const pinInferredTag = inferredDirTag(pinObj);
    const rawSignalName = (bp && !bpin && bp.pin.signalRef) || (meta && (meta.displayName || meta.name)) || '';
    const hasPortTip = Boolean(!bpin && (pinAssembly || pinInferredTag));
    const ptipKey = hasPortTip
      ? (bp ? `${bp.blockKey}\u0000${bp.port}` : (hpad ? `pad:${hpad.name}` : null))
      : null;
    const signalName = hasPortTip ? '' : rawSignalName;
    hoverScr = { x: e.offsetX, y: e.offsetY };
    let analysisChanged = false;
    if (akey) {
      if (analysisCardHideTimer) { clearTimeout(analysisCardHideTimer); analysisCardHideTimer = null; }
      if (akey !== hoverAnalysisKey) {
        analysisChanged = true;
        stopAnalysisCardFollow();
        hoverAnalysisKey = akey;
        const cached = sceneAnalysisCache.get(hb.analysisRef);
        if (cached) {
          cancelAnalysisHoverDebounce();
          cancelAnalysisLoadingRender();
          ++analysisRequestId;
          hoverAnalysis = cached.result;
          hoverAnalysisStatus = cached.status;
          hoverAnalysisVersion = cached.version;
          renderAnalysisCard({ reposition: 'immediate' });
        } else {
          hoverAnalysis = null;
          hoverAnalysisStatus = 'loading';
          hoverAnalysisVersion = 0;
          requestAnalysisForHover(akey, { immediate: true });
          scheduleLoadingAnalysisCard({ reposition: 'immediate' });
        }
      } else if (prevVp && isApproachingCard(prevVp, currVp)) {
        // Cursor is intentionally moving toward the card within brake range:
        // stop chasing so the cursor effortlessly enters the card.
        stopAnalysisCardFollow();
      } else {
        // Continuously trail behind the cursor with gentle exponential lag.
        updateAnalysisCardFollowTarget(e.offsetX, e.offsetY);
      }
    } else if (hoverAnalysisKey === '@scope') {
      if (!pathPointerInside && !analysisCardPointerInside) {
        analysisChanged = true;
        hideAnalysisCardNow();
      }
    } else if (hoverAnalysisKey) {
      stopAnalysisCardFollow();
      if (prevVp && isInCardApproachCorridor(prevVp, currVp)) {
        scheduleAnalysisCardCorridorHide();
      } else {
        analysisChanged = true;
        hideAnalysisCardNow();
      }
    }
    const nextCursor = (signalName || ptipKey || ckey || bkey || akey) ? 'pointer' : 'default';
    if (cv.style.cursor !== nextCursor) cv.style.cursor = nextCursor;
    if (wid !== hoverNetId || signalName !== hoverSignalName || ptipKey !== hoverPortTipKey || ckey !== hoverConstKey || bkey !== hoverBusPinKey || skey !== hoverStreamKey || ekey !== hoverExprKey || analysisChanged) {
      hoverNetId = wid;
      hoverSignalName = signalName;
      hoverPortTipKey = ptipKey;
      hoverPortTipLines = hasPortTip
        ? formatPortAssemblyLines(pinObj, pinAssembly, rawSignalName || (bp ? bp.port : (hpad ? hpad.name : '')))
        : null;
      hoverPortTipSummary = hasPortTip
        ? formatPortAssemblySummary(pinObj, pinAssembly, rawSignalName || (bp ? bp.port : (hpad ? hpad.name : '')))
        : '';
      hoverConstKey = ckey;
      hoverBusPinKey = bkey;
      hoverStreamKey = skey;
      hoverExprKey = ekey;
      hoverBusLines = bpin ? busPinTip(bpin) : null;
      hoverBusSummary = bpin ? busPinSummary(bpin) : '';
      hoverStreamSummary = skey ? [streamSummary(hb), streamPinMappingSummary(hb, bp && bp.pin), 'click a data pin to trace semantic dataflow (NETs stay separate)'].filter(Boolean).join('; ') : '';
      updateHoverStatusText();
      scheduleOverlay();
    } else if (signalName || ptipKey || ckey || bkey) {
      scheduleOverlay();   // 仅更新交互浮层 tooltip 跟随鼠标移动，底图 0 重绘
    }
  }
}
function hoverAnalysisStatusText() {
  if (!hoverAnalysisKey) return '';
  if (hoverAnalysisStatus === 'loading') return tr('正在加载模块分析');
  if (hoverAnalysisStatus === 'stale') {
    const staleText = tr('分析已过期，请重新运行 AI 全量解析');
    return hoverAnalysis?.summary ? `${staleText} (${hoverAnalysis.summary})` : staleText;
  }
  if (!hoverAnalysis) return tr('此模块尚无已保存的分析结果；请运行 AI 全量解析。');
  return hoverAnalysis.summary || tr('已保存模块分析');
}
function updateHoverStatusText() {
  if (!statusEl) return;
  const constBlock = hoverConstKey && scene ? scene.byKey.get(hoverConstKey) : null;
  const exprBlock = hoverExprKey && scene ? scene.byKey.get(hoverExprKey) : null;
  statusEl.textContent = [
    focusName,
    hoverPortTipSummary ? tr('悬停: ') + hoverPortTipSummary : (hoverSignalName ? tr('悬停: ') + hoverSignalName : ''),
    hoverConstKey ? tr('常量 ') + (constBlock?.inst || '') : '',
    hoverBusSummary,
    hoverStreamSummary,
    exprBlock ? expressionConversionSummary(exprBlock) : '',
    hoverAnalysisStatusText(),
  ].filter(Boolean).join('  |  ') || tr('就绪');
}
function requestAnalysisForHover(objectId, { immediate = false } = {}) {
  cancelAnalysisHoverDebounce();
  const target = resolveAnalysisTarget(objectId);
  if (!target) return;
  const requestId = ++analysisRequestId;
  const targetSceneId = scene ? scene.sceneId : null;
  const dispatch = () => {
    analysisHoverDebounceTimer = null;
    if (!scene || scene.sceneId !== targetSceneId) return;
    if (hoverAnalysisKey !== objectId || requestId !== analysisRequestId) return;
    const currentTarget = resolveAnalysisTarget(objectId);
    if (!currentTarget || currentTarget.analysisRef !== target.analysisRef) return;
    const a = api();
    if (a) a.postMessage({ type: 'analysis.get', sceneId: scene.sceneId, objectId: currentTarget.key, analysisRef: currentTarget.analysisRef, requestId });
  };
  if (immediate) {
    dispatch();
  } else {
    analysisHoverDebounceTimer = setTimeout(dispatch, ANALYSIS_HOVER_DEBOUNCE_MS);
  }
}
pathEl?.addEventListener('mouseenter', () => {
  if (!scene || typeof scene.analysisRef !== 'string' || !scene.analysisRef) return;
  pathPointerInside = true;
  clearAnalysisCardTimers();
  hoverNetId = null; hoverSignalName = ''; hoverPortTipKey = null; hoverPortTipLines = null; hoverPortTipSummary = '';
  hoverConstKey = null; hoverBusPinKey = null;
  hoverBusLines = null; hoverBusSummary = ''; hoverStreamKey = null; hoverStreamSummary = '';
  hoverExprKey = null; hoverScr = null;
  resetCanvasCursorIfIdle();
  if (hoverAnalysisKey !== '@scope') {
    hoverAnalysisKey = '@scope';
    const cached = sceneAnalysisCache.get(scene.analysisRef);
    if (cached) {
      cancelAnalysisLoadingRender();
      ++analysisRequestId;
      hoverAnalysis = cached.result;
      hoverAnalysisStatus = cached.status;
      hoverAnalysisVersion = cached.version;
      renderAnalysisCard({ reposition: 'immediate' });
    } else {
      hoverAnalysis = null;
      hoverAnalysisStatus = 'loading';
      hoverAnalysisVersion = 0;
      requestAnalysisForHover('@scope', { immediate: true });
      scheduleLoadingAnalysisCard({ reposition: 'immediate' });
    }
  } else {
    renderAnalysisCard({ reposition: 'immediate' });
  }
  updateHoverStatusText();
  drawOverlay();
});
pathEl?.addEventListener('mouseleave', e => {
  pathPointerInside = false;
  if (analysisCard && e && e.relatedTarget && analysisCard.contains(e.relatedTarget)) {
    clearAnalysisCardTimers();
    analysisCardPointerInside = true;
    return;
  }
  if (hoverAnalysisKey === '@scope') {
    if (analysisCardHideTimer) clearTimeout(analysisCardHideTimer);
    analysisCardHideTimer = setTimeout(() => {
      analysisCardHideTimer = null;
      if (!pathPointerInside && !analysisCardPointerInside && hoverAnalysisKey === '@scope') {
        hideAnalysisCardNow();
        updateHoverStatusText();
        drawOverlay();
      }
    }, 60);
  }
});
cv.addEventListener('mouseleave', e => {
  if (analysisCard && e.relatedTarget && analysisCard.contains(e.relatedTarget)) {
    clearAnalysisCardTimers();
    analysisCardPointerInside = true;
    return;
  }
  if (pathEl && e.relatedTarget && pathEl.contains(e.relatedTarget)) {
    pendingPointerEvent = null;
    lastPointerViewport = null;
    hoverNetId = null; hoverSignalName = ''; hoverPortTipKey = null; hoverPortTipLines = null; hoverPortTipSummary = '';
    hoverConstKey = null; hoverBusPinKey = null;
    hoverBusLines = null; hoverBusSummary = ''; hoverStreamKey = null; hoverStreamSummary = '';
    hoverExprKey = null; hoverScr = null;
    resetCanvasCursorIfIdle();
    if (hoverAnalysisKey !== '@scope') {
      hideAnalysisCardNow();
      updateHoverStatusText();
    }
    drawOverlay();
    return;
  }
  pendingPointerEvent = null;
  lastPointerViewport = null;
  const hadHover = !!(hoverNetId || hoverSignalName || hoverPortTipKey || hoverConstKey || hoverBusPinKey || hoverStreamKey || hoverExprKey || hoverAnalysisKey);
  hoverNetId = null; hoverSignalName = ''; hoverPortTipKey = null; hoverPortTipLines = null; hoverPortTipSummary = '';
  hoverConstKey = null; hoverBusPinKey = null;
  hoverBusLines = null; hoverBusSummary = ''; hoverStreamKey = null; hoverStreamSummary = '';
  hoverExprKey = null; hoverScr = null;
  hideAnalysisCardNow();
  resetCanvasCursorIfIdle();
  if (hadHover) {
    updateHoverStatusText();
    drawOverlay();
  }
});
analysisCard?.addEventListener('mouseenter', () => {
  analysisCardPointerInside = true;
  clearAnalysisCardTimers();
});
analysisCard?.addEventListener('mouseleave', e => {
  analysisCardPointerInside = false;
  if (hoverAnalysisKey === '@scope') {
    if (pathEl && e && e.relatedTarget && pathEl.contains(e.relatedTarget)) {
      clearAnalysisCardTimers();
      pathPointerInside = true;
      return;
    }
    hideAnalysisCardNow();
    resetCanvasCursorIfIdle();
    updateHoverStatusText();
    drawOverlay();
    return;
  }
  if (e.relatedTarget === cv) {
    scheduleAnalysisCardCorridorHide();
    return;
  }
  hoverNetId = null; hoverSignalName = ''; hoverPortTipKey = null; hoverPortTipLines = null; hoverPortTipSummary = '';
  hoverConstKey = null; hoverBusPinKey = null;
  hoverBusLines = null; hoverBusSummary = ''; hoverStreamKey = null; hoverStreamSummary = '';
  hoverExprKey = null; hoverScr = null;
  lastPointerViewport = null;
  hideAnalysisCardNow();
  resetCanvasCursorIfIdle();
  updateHoverStatusText();
  drawOverlay();
});
window.addEventListener('mouseup', () => { mode = 'idle'; cv.style.cursor = 'default'; });
// ---------- 右键菜单 ----------
const ctxMenu = document.getElementById('ctxMenu');
function showCtxMenu(x, y) {
  const process = ctxBlock && ctxBlock.sourceKind === 'process';
  if (ctxOpenSource) ctxOpenSource.textContent = tr(ctxPin ? '跳转信号定义' : process ? '跳转信号声明' : '跳转模块源文件（打开定义位置）');
  if (ctxGotoInst) ctxGotoInst.textContent = tr(ctxPin ? '跳转信号使用位置' : process ? '跳转驱动过程' : '跳转到例化位置（打开例化处源码）');
  if (!ctxMenu) return;
  // 菜单随鼠标位置（限制在视口内）
  ctxMenu.style.display = 'block';
  ctxMenu.style.left = Math.min(x, cv.clientWidth - 170) + 'px';
  ctxMenu.style.top = Math.min(y, cv.clientHeight - 100) + 'px';
}
function hideCtxMenu() { if (ctxMenu && ctxMenu.style.display !== 'none') ctxMenu.style.display = 'none'; }
let ctxBlock = null;   // 右键菜单触发时记录的目标 block（供菜单项取 IP 类型名）
let ctxPin = null;
cv.addEventListener('contextmenu', e => {
  e.preventDefault();
  hideAnalysisCardNow();
  // 右键打断双击序列（防御）：清掉左键单击计时，防止后续误判
  lastClick = { key: null, t: 0, x: 0, y: 0 };
  // 右键点块：若该块未选中且无 ctrl → 单选它（右键操作目标）
  const w = toWorld(e.offsetX, e.offsetY);
  const hit = pinAt(w.x, w.y);
  const b = hit ? scene.byKey.get(hit.blockKey) : blockAt(w.x, w.y);
  ctxPin = hit && hit.pin.navigationId ? hit.pin : null;
  ctxBlock = b || null;
  if (b && !checked.has(b.key) && !e.ctrlKey) {
    checked = new Set([b.key]);
    draw(); updateStatus();
    const a = api();
    if (a) a.postMessage({ type: 'selectionChanged', ids: [...checked] });
  }
  showCtxMenu(e.clientX || e.offsetX, e.clientY || e.offsetY);
});
window.addEventListener('mousedown', e => {
  // 菜单内部点击不隐藏（否则 mousedown 先把菜单 display:none，后续 click 被吞——
  // 菜单项点击"没反应"的根因）
  if (ctxMenu && ctxMenu.contains(e.target)) return;
  if (e.button !== 2) hideCtxMenu();
});
// 菜单项
const ctxOpenSource = document.getElementById('ctxOpenSource');
if (ctxOpenSource) ctxOpenSource.addEventListener('click', () => {
  hideCtxMenu(); navigate(ctxPin ? ctxPin.navigationId : ctxBlock ? ctxBlock.key : '@scope', 'definition');
});
const ctxGotoInst = document.getElementById('ctxGotoInst');
if (ctxGotoInst) ctxGotoInst.addEventListener('click', () => {
  hideCtxMenu(); navigate(ctxPin ? ctxPin.navigationId : ctxBlock ? ctxBlock.key : '@scope', 'instantiation');
});
const ctxExportSim = document.getElementById('ctxExportSim');
const ctxExportFiles = document.getElementById('ctxExportFiles');
const ctxClearSel = document.getElementById('ctxClearSel');
const ctxTestInject = document.getElementById('ctxTestInject');
if (ctxTestInject) ctxTestInject.addEventListener('click', () => {
  hideCtxMenu();
  statusEl.textContent = tr('正在发送测试消息到 AI 会话…');
  const a = api();
  if (a) a.postMessage({ type: 'testInject' });
});
const ctxFetchIpPorts = document.getElementById('ctxFetchIpPorts');
if (ctxFetchIpPorts) ctxFetchIpPorts.addEventListener('click', () => {
  hideCtxMenu();
  if (!ctxBlock) { statusEl.textContent = tr('请先右键点击一个 IP 模块'); return; }
  const a = api();
  if (a) a.postMessage({ type: 'fetchIpPorts', ipType: ctxBlock.type });
});
const ctxExplainModule = document.getElementById('ctxExplainModule');
if (ctxExplainModule) ctxExplainModule.addEventListener('click', () => {
  hideCtxMenu();
  if (!ctxBlock) { statusEl.textContent = tr('请先右键点击一个模块'); return; }
  statusEl.textContent = tr('正在交给 AI 讲解模块 ') + ctxBlock.type + '…';
  const a = api();
  // module=块类型名（模块定义名）；file=该模块定义源码路径（黑盒为空 → 扩展端走黑盒分支）
  if (a) a.postMessage({ type: 'explainModule', module: ctxBlock.type, objectId: ctxBlock.key });
});
if (ctxExportSim) ctxExportSim.addEventListener('click', () => {
  hideCtxMenu();
  if (!checked.size) { statusEl.textContent = tr('请先选择模块（单击/Ctrl 多选）'); return; }
  const a = api();
  if (a) a.postMessage({ type: 'exportToSim', ids: [...checked], module: scene ? scene.module : '' });
});
if (ctxExportFiles) ctxExportFiles.addEventListener('click', () => {
  hideCtxMenu();
  const a = api();
  if (a) a.postMessage({ type: 'export', ids: [...checked] });
});
if (ctxClearSel) ctxClearSel.addEventListener('click', () => {
  hideCtxMenu();
  if (checked.size) {
    checked = new Set();
    draw(); updateStatus();
    const a = api();
    if (a) a.postMessage({ type: 'selectionChanged', ids: [] });
  }
});
window.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (hoverAnalysisKey) { hideAnalysisCardNow(); updateHoverStatusText(); drawOverlay(); }
  }
});
cv.addEventListener('wheel', e => {
  e.preventDefault();
  if (hoverAnalysisKey) hideAnalysisCardNow();
  const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
  const ns = Math.max(0.02, Math.min(4, view.scale * factor));
  view.tx = e.offsetX - (e.offsetX - view.tx) * (ns / view.scale);
  view.ty = e.offsetY - (e.offsetY - view.ty) * (ns / view.scale);
  view.scale = ns;
  draw();
}, { passive: false });

// ---------- 工具栏 ----------
if (btnBus) btnBus.addEventListener('click', () => {
  const a = api();
  if (a) a.postMessage({ type: 'setBusView', on: !busViewEnabled });
});
btnBack.addEventListener('click', () => {
  const a = api();
  if (a && trail.length) a.postMessage({ type: 'navigateBack' });
});
btnExport.addEventListener('click', () => {
  const a = api();
  if (a) a.postMessage({ type: 'export' });
});

function updateChrome() {
  if (pathEl) pathEl.textContent = [...trail, scene ? scene.module : ''].join('  ›  ');
  if (btnBack) btnBack.disabled = trail.length === 0;
  if (btnBus) btnBus.setAttribute('aria-pressed', String(busViewEnabled));
}

function updateStatus() {
  statusEl.textContent = 'blocks=' + (scene ? scene.blocks.length : 0) +
    '  nets=' + (scene ? scene.nets.length : 0) +
    tr('  已勾选 ') + checked.size;
}

resize();
updateChrome();
statusEl.textContent = tr('等待数据...');
(function () { const a = api(); if (a) a.postMessage({ type: 'ready' }); })();
