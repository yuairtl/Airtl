// Author: Airtl yu
// Contact: yuairtl@outlook.com

'use strict';
// webviewProvider.js — Block Design 面板（单模块作用域视图）
// 视图模型：一次只渲染一个源文件内部的例化连线图；
//   双击可展开的块 → openScope 进入该模块；面包屑返回。回写 rewire 作用于当前作用域。
// 协议（带 epoch + error）：
//   ext → webview: {type:'render', epoch, module, scope}
//                | {type:'error', message}
//   webview → ext: {type:'ready'} | {type:'openScope', module}
//                | {type:'openSource', file, line} | {type:'selectionChanged', ids}
//                | {type:'export'} | {type:'rewire', blockKey, port, newSignal}
const vscode = require('vscode');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { t, isChinese, webviewTranslations } = require('../../core/l10n');
const { resolveAnalysisStorageRoot } = require('../../core/storageRoots');
const airtl = require(path.join(__dirname, '..', '..', 'core', 'native-bridge', 'index.js'));
const { moduleIconId, moduleKindTag, localizeModuleKindTag } = require('../source-tree/iconRules');
const gp = require('./graphProvider');
const rw = require('./rtlwriter');

// Read-only artifact view client for BD hover cards (Layer 4 -> Layer 0/3 via
// `core/native-bridge` `ai.getArtifact`, `ai.resolveCitation`, `onDaemonEvent`,
// and `pushState` — zero coupling to Layer 4 AI/DSH modules).
function createDaemonRtlAnalysisClient({ context, getLocale, onChanged }) {
  const { primaryRoot, fallbackRoot } = resolveAnalysisStorageRoot(context);

  if (typeof airtl.onDaemonEvent === 'function') {
    const dispose = airtl.onDaemonEvent(ev => {
      if (!ev || ev.event !== 'EventArtifactUpdated') return;
      const payload = (ev.payload && typeof ev.payload === 'object') ? ev.payload : ev;
      const ref = payload?.analysisRef || payload?.nodeRef || '';
      onChanged?.(ref, payload);
    });
    context?.subscriptions?.push?.({ dispose });
  }

  return {
    async getForNode(projectKey, analysisRef, _graphRevision, locale) {
      try {
        const res = await airtl.daemonRpcAsync('ai.getArtifact', {
          contextKey: projectKey,
          nodeRef: analysisRef,
          storageRoot: primaryRoot,
          fallbackStorageRoot: fallbackRoot,
          locale: locale || getLocale?.() || 'en',
          inputHash: '',
        });
        if (res && res.hit && res.artifact) {
          return { status: res.status || 'fresh', result: res.artifact };
        }
        return { status: res?.status || 'missing', result: null };
      } catch (_) {
        return { status: 'missing', result: null };
      }
    },
    async getBatchForNodes(projectKey, items, locale) {
      if (!projectKey || !Array.isArray(items) || !items.length) return [];
      try {
        const res = await airtl.daemonRpcAsync('ai.getArtifactsBatch', {
          contextKey: projectKey,
          storageRoot: primaryRoot,
          fallbackStorageRoot: fallbackRoot,
          locale: locale || getLocale?.() || 'en',
          items,
        });
        return Array.isArray(res?.results) ? res.results : [];
      } catch (_) {
        return [];
      }
    },
    async resolveCitation(projectKey, analysisRef, evidenceId, locale) {
      try {
        const res = await airtl.daemonRpcAsync('ai.resolveCitation', {
          contextKey: projectKey,
          analysisRef,
          nodeRef: analysisRef,
          evidenceId,
          storageRoot: primaryRoot,
          fallbackStorageRoot: fallbackRoot,
          locale: locale || getLocale?.() || 'en',
        });
        return res && typeof res === 'object' ? res : { ok: false, reason: 'unavailable' };
      } catch (err) {
        return { ok: false, reason: String(err?.message || err) };
      }
    },
    async invalidateFile(_projectKey, filePath) {
      if (filePath && typeof airtl.pushState === 'function') {
        airtl.pushState('PushDirtyFiles', { paths: [filePath], dirty: true });
      }
    },
  };
}

let panel = null;
let scenePendingPanelReveal = null;
let focusWhenPanelRevealed = null;
let lastSceneShownInPanel = null;
let epoch = 0;
let lastRender = null;
let selectedKeys = new Set();
// 总线视图开关：true = 把 AXI/SV interface/SV struct 成员折成粗 pin + 粗线（默认开）。
// 前端「总线/信号」切换按钮改这个值并重新下发 render（不重新解析工程）。
let busViewEnabled = true;
function getInferBlackboxPortDirections() {
  try {
    const cfg = vscode.workspace.getConfiguration('airtl.blockView');
    if (cfg && typeof cfg.get === 'function') {
      return cfg.get('inferBlackboxPortDirections', true) !== false;
    }
  } catch (_) {}
  return true;
}
let hdlFiles = [];
let G = null;               // loadProjectGraph 结果（moduleDefs/portsMap/connsMap/paramMap）
let scopeModule = '';
let scopeParentParams = null;
let _ctx = null;
const outCh = vscode.window.createOutputChannel('Block Design');

function basename(p) {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i >= 0 ? p.slice(i + 1) : p;
}

// 共享状态（BD 面板与 BD 设计树共用）
// xprMissing：加载失败（工作区无 .xpr）的负标记。无此标记时，startAutoLoadTree 的守卫
// 「bdState.G && bdState.proj」在加载失败后仍为假 → 每次树刷新都重试 loadGraph → 反复弹
// 警告 + refresh → 死循环（BUG1）。加载成功时清除，手动刷新时也清除以便用户设置工程后重试。
const bdState = { proj: null, G: null, hdlFiles: [], topResolved: '', autoLoading: false, xprMissing: false, loadError: '' };

function instanceIdentity(context) {
  return JSON.stringify([context.handle, context.rootModule, context.rootParams || {}, context.instances || []]);
}
function currentScopeContext(context) {
  if (!context) return true; // Standalone module command.
  if (G && (context.handle === undefined || context.handle === G.handle) && bdState.G === G && bdState.proj &&
      (!context.projectKey || context.projectKey === bdState.proj.srcKey)) return true;
  vscode.window.showInformationMessage(t('工程已更新，请重新选择树节点', 'The project changed. Select the tree node again.'));
  return false;
}

function getDesignHierarchyRoot() {
  return bdState.treeProjection?.design
    || bdTreeProvider?.state?.treeProjection?.design
    || bdTreeProvider?.data?.treeProjection?.design
    || null;
}

function normalizeScopeContext(ctx, attachCurrentHandle = false) {
  if (!ctx || !ctx.rootModule) return null;
  const normalized = {
    rootModule: ctx.rootModule,
    rootParams: ctx.rootParams || {},
    instances: Array.isArray(ctx.instances) ? [...ctx.instances] : [],
  };
  if (ctx.nodeId) normalized.nodeId = ctx.nodeId;
  if (ctx.analysisVersion) normalized.analysisVersion = ctx.analysisVersion;
  if (ctx.originInst) normalized.originInst = ctx.originInst;
  if (ctx.projectKey) normalized.projectKey = ctx.projectKey;
  if (ctx.handle !== undefined) normalized.handle = ctx.handle;
  else if (attachCurrentHandle && G) normalized.handle = G.handle;
  return normalized;
}

function resolveUniqueModuleScopeContext(modName, preferredContext = null) {
  if (preferredContext && preferredContext.rootModule) {
    return normalizeScopeContext(preferredContext, true);
  }
  if (!modName || typeof modName !== 'string') return null;
  const root = getDesignHierarchyRoot();
  if (!root) return null;
  const rootMod = root.module || root.moduleName || '';
  const instanceMatches = [];
  const visitChildren = node => {
    for (const child of (node?.children || [])) {
      if (!child) continue;
      const childMod = child.module || child.moduleName || '';
      if (childMod === modName) instanceMatches.push(child);
      visitChildren(child);
    }
  };
  visitChildren(root);
  if (rootMod === modName) {
    if (instanceMatches.length > 0) return null;
    const rootSc = root.scopeContext;
    if (G && rootSc?.handle !== undefined && rootSc.handle !== G.handle) return null;
    return {
      rootModule: rootSc?.rootModule || rootMod,
      rootParams: rootSc?.rootParams || root.params || {},
      instances: [],
    };
  }
  if (instanceMatches.length !== 1) return null;
  const sc = instanceMatches[0].scopeContext;
  if (!sc || !sc.rootModule) return null;
  if (G && sc.handle !== undefined && sc.handle !== G.handle) return null;
  return {
    rootModule: sc.rootModule,
    rootParams: sc.rootParams || {},
    instances: Array.isArray(sc.instances) ? [...sc.instances] : [],
  };
}

function resolveModuleAtScopeContext(ctx) {
  if (!ctx || !ctx.rootModule) return null;
  const instances = Array.isArray(ctx.instances) ? ctx.instances : [];
  if (instances.length === 0) return ctx.rootModule;
  let cur = getDesignHierarchyRoot();
  if (!cur || (cur.module || cur.moduleName) !== ctx.rootModule) return null;
  for (const instName of instances) {
    cur = (cur.children || []).find(c => c && (c.instance === instName || c.inst === instName));
    if (!cur) return null;
  }
  return cur.module || cur.moduleName || null;
}

// 加载工程图（树与面板共用；G 已加载且「来源文件 + BD 文件」均未变则复用）
// opts.silent=true 时失败不弹窗（后台自动加载用；Vivado Hierarchy 树已提示过无 xpr，避免重复打扰）
let graphLoadTask = null, graphLoadGeneration = 0;
function loadGraph(opts) {
  if (graphLoadTask) return graphLoadTask;
  const generation = graphLoadGeneration;
  const task = performLoadGraph(opts, generation).finally(() => { if (graphLoadTask === task) graphLoadTask = null; });
  graphLoadTask = task; return task;
}
async function performLoadGraph(_opts, generation) {
  const session=require('../../core/designSession');
  const state=session.read() || await session.readReady();
  if(generation !== graphLoadGeneration) return false;
  if(!state){bdState.xprMissing=true;return false;}
  G=state.graph;hdlFiles=G.paths;bdState.G=G;bdState.proj=state.proj;
  bdState.hdlFiles=hdlFiles;bdState.treeProjection=state.treeProjection;bdState.topResolved=state.hierarchy.top;
  bdState.xprMissing=false;bdState.loadError='';return true;
}
// BD 树后台自动加载：若工作区已有已发布的工程快照则静默同步；若无缓存尚未选工程，不弹进度条也不误报 .xpr 错误
function startAutoLoadTree() {
  if (bdState.G && bdState.proj) return;       // 已有数据
  if (bdState.xprMissing) return;              // 已判定尚未选择工程：不再反复尝试加载
  if (bdState.autoLoading) return;             // 已在加载
  bdState.autoLoading = true;
  (async () => {
    await new Promise(r => setImmediate(r));   // 让事件循环先返回，避免同步阻塞
    try {
      await loadGraph({ silent: true });
    } catch (e) {
      if (e.code === 'AIRTL_REQUEST_SUPERSEDED') return;
      bdState.loadError = String(e && (e.message || e) || t('未知错误', 'Unknown error'));
      outCh.appendLine('[bd][auto-load] ' + bdState.loadError);
    } finally {
      bdState.autoLoading = false;
      try { bdTreeProvider && bdTreeProvider.refresh(); } catch (e) { }
    }
  })();
}
// 【原来这里有个后端状态栏项 + switchBackend 命令】已删。
// 它们存在的唯一前提是"有两条路可切"——而 JS 那条路已被 C++ 完全替代、
// 不再随包发布，产品里只剩一条路。给一条路配个切换器，只会让人以为
// 还有备选，出问题时先去切切换器而不是去查原生库为什么没加载。
// 引擎信息保留在 activate 的那行日志里（[engine] …），足够定位问题。
function activate(context) {
  const session=require('../../core/designSession');
  context.subscriptions.push(session.subscribe(async state=>{
    const previousKey=bdState.proj?.srcKey;
    ++graphLoadGeneration;graphLoadTask=null;++epoch;
    if(!state){
      gp.cancelSceneRequests(G);G=null;bdState.G=null;bdState.proj=null;lastRender=null;currentSceneRecord=null;scopeContext=null;selectedKeys=new Set();
      bdTreeProvider?.refresh();
      if(panel)panel.webview.postMessage({type:'clear',message:t('正在切换工程','Switching project')});
    }else{
      G=state.graph;hdlFiles=G.paths;bdState.G=G;bdState.proj=state.proj;bdState.hdlFiles=hdlFiles;
      bdState.treeProjection=state.treeProjection;bdState.topResolved=state.hierarchy.top;bdState.xprMissing=false;bdState.loadError='';
      bdTreeProvider?.refresh();
      if(panel){
        const restore=previousKey===state.proj.srcKey&&scopeContext&&G.moduleDefs.has(scopeContext.rootModule);
        if(!restore)selectedKeys=new Set();
        let target=restore?scopeModule:bdState.topResolved;
        let restoredContext=restore?{...scopeContext,handle:G.handle}:undefined;
        if (restoredContext?.analysisVersion) {
          const graph=G;
          const subEpoch=epoch, targetPanel=panel;
          let hierarchy=null;
          try {
            hierarchy=await gp.hierarchyFor(graph, restoredContext.rootModule);
          } catch (err) {
            outCh.appendLine('[bd][hierarchy] ' + String(err?.message || err));
            hierarchy=null;
          }
          if (G!==graph || panel!==targetPanel || epoch!==subEpoch) return;
          if (hierarchy?.analysisVersion && !Object.keys(restoredContext.rootParams || {}).length)
            restoredContext.analysisVersion=hierarchy.analysisVersion;
          else { restoredContext=undefined; target=bdState.topResolved; }
        }
        await openScope(target,null,null,null,null,restoredContext);
      }
    }
  }));
  if(vscode.workspace.onDidChangeTextDocument)context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e=>{
    // Unsaved files do not update BD navigation or design state in real time;
    // keep dirty-state tracking only and always use the previous saved copy.
    syncDirtyDocumentState(e.document, false);
  }));
  if(vscode.workspace.onDidSaveTextDocument)context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(d=>sourceChanged(d,true)));
  if(vscode.workspace.onDidCloseTextDocument)context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(d=>{
    if (d && d.uri && d.uri.fsPath) deleteDirtyDocumentKeys(d.uri.fsPath);
  }));
  if(vscode.workspace.onDidChangeConfiguration)context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e=>{
    if (!e || typeof e.affectsConfiguration !== 'function') return;
    if (!e.affectsConfiguration('airtl.blockView.inferBlackboxPortDirections')) return;
    if (panel && G && !G.disposed && lastRender && scopeModule) {
      outCh.appendLine('[bd][config] inferBlackboxPortDirections=' + getInferBlackboxPortDirections() + '; re-projecting active scope');
      void openScope(scopeModule, scopeParentParams, null, lastRender.originInst, lastRender.scene?.instancePath, scopeContext);
    }
  }));

  _ctx = context;
  context.subscriptions.push({ dispose() {
    graphLoadGeneration++; graphLoadTask = null;
    G = null;
    bdState.G = null;
  } });
  // 引擎一行日志：原生库在不在、什么版本。加载失败时这里是第一现场。
  outCh.appendLine('[engine] ' + gp.describe()
    + (gp.nativeAvailable() ? '' : '  原生库加载失败: ' + gp.nativeError()));
  context.subscriptions.push(
    vscode.commands.registerCommand('vivadoProjectExplorer.openBlockDesign', openBlockDesign),
    vscode.commands.registerCommand('vivadoProjectExplorer.exportSelectedFiles', () => exportSelection()),
    vscode.commands.registerCommand('vivadoBD.openScope', (arg) => {
      if (typeof arg === 'string') return openScopeFor(arg);
      const n = arg || {};
      const modName = n.moduleName || n.module;
      const oi = (n.cell && n.cell.instanceFile)
        ? { file: n.cell.instanceFile, line: n.cell.instanceLine || 0 }
        : (n.instanceFile ? { file: n.instanceFile, line: n.instanceLine || 0 } : null);
      const explicitCtx = n.scopeContext || (n.cell && n.cell.scopeContext);
      return openScopeFor(modName, oi, explicitCtx);
    }),
    vscode.commands.registerCommand('vivadoBD.focusInstance', (arg) => focusInstance(typeof arg === 'string' ? { moduleName: arg } : arg)),
    vscode.commands.registerCommand('vivadoBD.locateInstanceBg', (arg) => locateInstanceBg(arg)),
    vscode.commands.registerCommand('vivadoBD.openScopeBg', (arg) => {
      if (typeof arg === 'string') return openScopeBg(arg);
      const n = arg || {};
      const modName = n.moduleName || n.module;
      const oi = (n.cell && n.cell.instanceFile)
        ? { file: n.cell.instanceFile, line: n.cell.instanceLine || 0 }
        : (n.instanceFile ? { file: n.instanceFile, line: n.instanceLine || 0 } : null);
      const explicitCtx = n.scopeContext || (n.cell && n.cell.scopeContext);
      return openScopeBg(modName, oi, explicitCtx);
    }),
    vscode.commands.registerCommand('vivadoBD.listSceneNets', ({ projectKey, offset = 0, limit = 64 } = {}) => {
      if (!G || G.disposed || !currentSceneRecord || !lastRender || !currentMessage({ sceneId: currentSceneRecord.scene.sceneId }))
        throw new Error('No current Block View scene is ready');
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('offset must be a non-negative integer');
      if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer');
      if (!currentSceneRecord.navigation || !currentSceneRecord.scene?.connectivity?.netMeta)
        throw new Error('The current Block View scene has no published electrical net metadata');
      const nets = currentSceneRecord.scene.nets || [];
      const metadata = currentSceneRecord.scene.connectivity.netMeta;
      const groups = currentSceneRecord.scene.connectivity.groups || {};
      const blocksByKey = new Map((currentSceneRecord.scene.blocks || [])
        .filter(block => typeof block?.key === 'string')
        .map(block => [block.key, block]));
      const signalByPort = new Map((currentSceneRecord.scene.connectivity.netKey || [])
        .filter(pair => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string')
        .map(([portKey, signal]) => [portKey, signal]));
      const safeLimit = Math.min(limit, 128);
      return {
        sceneId: currentSceneRecord.scene.sceneId,
        module: currentSceneRecord.scene.module || scopeModule,
        total: nets.length,
        offset,
        limit: safeLimit,
        items: nets.slice(offset, offset + safeLimit).map(net => {
          const meta = metadata[net.id] || {};
          const group = groups[net.id] || {};
          const pinKeys = Array.isArray(group.pins) ? group.pins : [];
          const pads = Array.isArray(group.pads) ? group.pads : [];
          const endpointLimit = 64;
          const endpointCount = pinKeys.length + pads.length;
          const endpoints = [];
          for (const portKey of pinKeys.slice(0, endpointLimit)) {
            if (typeof portKey !== 'string') continue;
            const separator = portKey.indexOf('\0');
            if (separator < 0) continue;
            const blockKey = portKey.slice(0, separator);
            const portName = portKey.slice(separator + 1);
            const block = blocksByKey.get(blockKey);
            if (!block) continue;
            const pin = (block.pins || block.ports || []).find(candidate => candidate.name === portName);
            endpoints.push({
              kind: 'instance-port',
              blockKey,
              instance: block.inst || block.title || blockKey,
              module: block.type || '',
              port: portName,
              direction: pin?.dir || 'unknown',
              signal: signalByPort.get(portKey) || pin?.signalRef || '',
            });
          }
          for (const name of pads.slice(0, Math.max(0, endpointLimit - endpoints.length))) {
            if (typeof name === 'string') endpoints.push({ kind: 'scope-port', name });
          }
          return {
            id: net.id,
            label: meta.displayName || meta.name || net.id,
            endpoints,
            endpointCount,
            endpointsTruncated: endpointCount > endpointLimit,
          };
        }),
        nextOffset: offset + safeLimit < nets.length ? offset + safeLimit : null,
      };
    }),
    vscode.commands.registerCommand('vivadoBD.highlightSceneNet', ({ projectKey, sceneId, netId } = {}) => {
      if (!panel || !G || G.disposed || !currentSceneRecord || !lastRender)
        throw new Error('No visible Block View scene is ready');
      if (typeof sceneId !== 'string' || sceneId !== currentSceneRecord.scene.sceneId || !currentMessage({ sceneId }))
        throw new Error('The requested Block View scene has expired; list its nets again');
      if (typeof netId !== 'string' || !(currentSceneRecord.scene.nets || []).some(net => net.id === netId))
        throw new Error('The requested electrical net ID is not present in the current Block View scene');
      const meta = currentSceneRecord.scene.connectivity?.netMeta?.[netId] || {};
      panel.webview.postMessage({ type: 'focusNet', sceneId, netId, signalName: meta.displayName || meta.name || netId });
      return { highlighted: true, sceneId, netId, label: meta.displayName || meta.name || netId };
    }),
    vscode.commands.registerCommand('vivadoBD.refresh', () => {
      if (bdTreeProvider) bdTreeProvider.refresh();
      if (panel && currentSceneRecord?.scene?.sceneId) {
        panel.webview.postMessage({ type: 'analysisInvalidated', sceneId: currentSceneRecord.scene.sceneId });
      }
    })
  );
  // BD 设计树（独立于 Vivado Hierarchy，共用同一份解析数据）
  bdTreeProvider = new BDBTreeProvider(bdState);
  bdTreeView = vscode.window.createTreeView('vivadoBDTree', { treeDataProvider: bdTreeProvider });
  context.subscriptions.push(bdTreeView);

  // Read-only RTL artifact subscription for BD hover cards (direct native-bridge, zero AI coupling).
  rtlInstanceAnalysisService = createDaemonRtlAnalysisClient({
    context,
    getLocale: () => String(vscode.env && vscode.env.language || 'en'),
    onChanged: (analysisRef, ev) => {
      try { bdTreeProvider && bdTreeProvider.refresh(); } catch (_) {}
      if (!panel || !currentSceneRecord?.scene) return;
      const scene = currentSceneRecord.scene;
      const candidateRef = typeof analysisRef === 'string' ? analysisRef : '';
      let matchedRef = '';
      if (candidateRef && (scene.analysisRef === candidateRef ||
          scene.blocks?.some(block => block.analysisRef === candidateRef))) {
        matchedRef = candidateRef;
      } else {
        const nodeId = typeof ev?.nodeId === 'string' && ev.nodeId ? ev.nodeId : candidateRef;
        if (nodeId) {
          const block = scene.blocks?.find(b => b.nodeId === nodeId || b.key === nodeId);
          if (block?.analysisRef) matchedRef = block.analysisRef;
          else if (scene.nodeId === nodeId && scene.analysisRef) matchedRef = scene.analysisRef;
        }
      }
      if (matchedRef) {
        const projectKey = bdState.proj?.srcKey;
        const activeLocale = String(vscode.env && vscode.env.language || 'en');
        const targetSceneId = scene.sceneId;
        if (projectKey && rtlInstanceAnalysisService?.getForNode) {
          void rtlInstanceAnalysisService.getForNode(projectKey, matchedRef, '', activeLocale)
            .then(stored => {
              if (!panel || !currentSceneRecord?.scene || bdState.proj?.srcKey !== projectKey) return;
              if (stored?.result) {
                panel.webview.postMessage({
                  type: 'analysis.batchResult',
                  sceneId: currentSceneRecord.scene.sceneId,
                  items: [{ analysisRef: matchedRef, status: stored.status || 'fresh', result: stored.result }],
                });
              } else {
                panel.webview.postMessage({ type: 'analysisUpdated', sceneId: targetSceneId, analysisRef: matchedRef });
              }
            })
            .catch(() => {
              if (panel && currentSceneRecord?.scene?.sceneId === targetSceneId) {
                panel.webview.postMessage({ type: 'analysisUpdated', sceneId: targetSceneId, analysisRef: matchedRef });
              }
            });
        } else {
          panel.webview.postMessage({ type: 'analysisUpdated', sceneId: targetSceneId, analysisRef: matchedRef });
        }
      }
    },
  });

  // 撤销“双击行”附带的原生折叠/展开（双击只打开模块 UI，不折叠/展开；行为对齐 Vivado Hierarchy 树）。
  // 第一击（含单click定位）即抢先置位 bdSuppressToggle，覆盖第二击原生的折叠/展开事件。
  bdTreeView.onDidExpandElement(e => {
    const k = e.element && e.element.ctxKey ? e.element.ctxKey : null;
    if (bdSuppressToggle && bdSuppressToggle === k) { bdSuppressToggle = null; bdRevertToggle('collapse'); }
  }, null, context.subscriptions);
  bdTreeView.onDidCollapseElement(e => {
    const k = e.element && e.element.ctxKey ? e.element.ctxKey : null;
    if (bdSuppressToggle && bdSuppressToggle === k) { bdSuppressToggle = null; bdRevertToggle('expand'); }
  }, null, context.subscriptions);
}

let rtlInstanceAnalysisService = null;

// 撤销原生折叠/展开：仅操作焦点项，不调用全量 bdTreeProvider.refresh() 掀翻稳定 TreeItem.id 句柄表
function bdRevertToggle(direction) {
  const cmd = direction === 'expand' ? 'list.expand' : 'list.collapse';
  Promise.resolve(vscode.commands.executeCommand(cmd)).then(undefined, () => {});
}

let bdTreeProvider = null;
let bdTreeView = null;
let bdSuppressToggle = null;       // 双击行附带的原生折叠/展开需撤销（行为对齐源码树）
let pendingFocusInst = null;       // 面板首次打开时，openScope 的 focus 渲染先入队，webview ready 后用它覆盖 fit

// 把 BD 面板拉到前台（它是 BD 树点击的「主内容」）。跨树联动的编辑器跳转走 preserveFocus，留后台。
// 仅当面板已存在时 reveal；不存在时由 ensurePanel 创建并自动置前。
function revealPanel() {
  if (panel) { try { panel.reveal(panel.viewColumn); } catch (e) { /* 已 dispose 则忽略 */ } }
}

// 点击树节点 → 直接打开该模块的 UI 作用域
async function openScopeFor(moduleName, originInst, context) {
  if (!G || !G.moduleDefs.has(moduleName)) {
    if (!(await loadGraph())) return;
  }
  if (!G.moduleDefs.has(moduleName)) {
    vscode.window.showErrorMessage(t('未找到模块 ', 'Module not found: ') + moduleName);
    return;
  }
  const resolvedContext = resolveUniqueModuleScopeContext(moduleName, context);
  if (!currentScopeContext(resolvedContext)) return;
  selectedKeys = new Set();
  ensurePanel('BD: ' + moduleName);
  revealPanel();   // 显式打开/跳到模块 UI 时，主内容（BD 画布）置前台
  await openScope(moduleName, null, null, originInst, null, resolvedContext);
  // 仅当 BD 树尚未渲染当前底层快照 handle 时才刷新；同一不可变快照上的点击绝不重刷整棵树
  try {
    if (bdTreeProvider && G && bdTreeProvider.cacheHandle !== G.handle) {
      bdTreeProvider.refresh();
    }
  } catch (e) { }
}

// 单击 BD 树节点 → 在当前已打开的 UI 画布中定位（pan+高亮）该实例块；
// 双击 → 打开该实例模块自身的 UI 作用域（原单click行为）。
// 与 Vivado Hierarchy 树一致：单跳「例化位置」、双跳「源码定义(模块UI)」。
const BD_DBL_MS = 350;
let lastBDFocus = { key: null, time: 0 };
let bdTreeNavigationGeneration = 0;
async function focusInstance(node) {
  if (!node) return;
  if (!currentScopeContext(node.scopeContext)) return;
  const clickGeneration = ++bdTreeNavigationGeneration;
  revealPanel();   // BD 树点击：主内容（BD 画布）置前台
  const key = node.scopeContext ? instanceIdentity(node.scopeContext) :
    (node.inst || '') + '@' + (node.moduleName || '') + '@' + (node.parentScope || '');
  const now = Date.now();
  if (lastBDFocus.key === key && (now - lastBDFocus.time) < BD_DBL_MS) {
    lastBDFocus.key = null;                       // 消费第二击
    bdSuppressToggle = key;                        // 标记：随后原生折叠/展开需撤销
    setTimeout(() => { bdSuppressToggle = null; }, 500);
    if (!node.parentScope) {
      if (!G || !G.moduleDefs.has(node.moduleName))
        return vscode.commands.executeCommand('vivadoProjectExplorer.openSimulationModuleSource', node.moduleName);
      return openScopeFor(node.moduleName, null, node.scopeContext);
    }
    // Resolve the exact instance in its parent scene, then use the same native
    // navigation record as a canvas double-click. A primitive or black box has
    // an instantiation location, but need not have an enterable module body.
    await focusInUI(node);
    if (clickGeneration !== bdTreeNavigationGeneration || !currentScopeContext(node.scopeContext) || scopeModule !== node.parentScope) return;
    if (node.scopeContext && (!scopeContext || instanceIdentity(scopeContext) !== instanceIdentity({
      ...node.scopeContext, instances: node.scopeContext.instances.slice(0, -1),
    }))) return;
    const block = currentSceneRecord?.scene.blocks.find(b => b.inst === node.inst && b.type === node.moduleName);
    if (block) return navigate({ sceneId: currentSceneRecord.scene.sceneId, objectId: block.key, action: 'open' });
  } else {
    lastBDFocus = { key, time: now };
    bdSuppressToggle = key;                        // 立即置位，覆盖第二击原生折叠/展开
    setTimeout(() => { if (lastBDFocus.key === key) { lastBDFocus.key = null; bdSuppressToggle = null; } }, BD_DBL_MS);
    return focusInUI(node);
  }
}

async function focusInUI(node) {
  if (node.scopeContext && node.scopeContext.instances.length) {
    const context = { ...node.scopeContext, instances: node.scopeContext.instances.slice(0, -1) };
    const inst = node.scopeContext.instances.at(-1);
    selectedKeys = new Set(); ensurePanel('BD: ' + node.parentScope);
    await openScope(node.parentScope, null, { inst, type: node.moduleName }, null, null, context);
    return;
  }
  // 顶层根节点：画布本身即该模块，无对应实例块 → 仅确保面板打开并 fit
  if (!node.parentScope) {
    if (!G || !G.moduleDefs.has(node.moduleName)) { if (!(await loadGraph())) return; }
    if (G && G.moduleDefs.has(node.moduleName)) {
      selectedKeys = new Set();
      ensurePanel('BD: ' + node.moduleName);
      await openScope(node.moduleName, null, null, null, null, resolveUniqueModuleScopeContext(node.moduleName, node.scopeContext)); // 无 focusInst → fitToView
    } else {
      await vscode.commands.executeCommand('vivadoProjectExplorer.openSimulationModuleSource', node.moduleName);
    }
    return;
  }
  // 需要 parentScope 画布包含该实例块。
  const fallbackParentContext = resolveUniqueModuleScopeContext(node.parentScope);
  if (panel && scopeModule === node.parentScope && (!fallbackParentContext || (scopeContext && instanceIdentity(scopeContext) === instanceIdentity(fallbackParentContext)))) {
    // 当前画布就是父作用域 → 直接定位，不重渲染（保留用户当前缩放/平移）
    panel.webview.postMessage({ type: 'focusBlock', inst: node.inst, blockType: node.moduleName });
  } else {
    if (!G || !G.moduleDefs.has(node.parentScope)) { if (!(await loadGraph())) return; }
    if (G && G.moduleDefs.has(node.parentScope)) {
      selectedKeys = new Set();
      ensurePanel('BD: ' + node.parentScope);
      await openScope(node.parentScope, null, { inst: node.inst, type: node.moduleName }, null, null, resolveUniqueModuleScopeContext(node.parentScope));   // 切到父作用域并渲染后 centering 到该实例块
    } else {
      vscode.window.showErrorMessage(t('未找到父作用域 ', 'Parent scope not found: ') + node.parentScope);
    }
  }
}

// 跨树联动辅助：由「实例被例化的位置（instanceFile:instanceLine）」反推其所属父模块名。
// 同一文件内 module 顺序排布，含该例化行、且定义行最靠后的模块即父模块。
function enclosingModuleOf(file, line) {
  if (!G || !file) return null;
  const f = String(file).replace(/\\/g, '/');
  let best = null;
  for (const [name, def] of G.moduleDefs) {
    if (def.file && String(def.file).replace(/\\/g, '/') === f && def.line <= line) {
      if (!best || def.line > best.line) best = { name, line: def.line };
    }
  }
  return best ? best.name : null;
}

// 跨树联动（后台，不抢焦点）：Hierarchy 树单击/双击时调用，对应 BD 的「定位实例块 / 打开模块 UI」。
// BD 面板未开则在后台（preserveFocus）创建并定位；已开则直接后台更新——编辑器始终是当前主内容。
async function locateInstanceBg(node) {
  // node 兼容两种结构：BD 树节点 {inst, moduleName, parentScope} 与 Vivado 树 cell
  // {instance, module, instanceFile, instanceLine}
  if (!node) return;
  const cell = node.cell || node;
  const inst = node.inst || cell.instance || node.instance;
  const moduleName = node.moduleName || cell.module || node.module;
  if (!inst) return;
  if (!G || !G.moduleDefs) { if (!(await loadGraph())) return; }
  const sc = node.scopeContext || cell.scopeContext || null;
  const parentScopeContext = (sc?.rootModule && Array.isArray(sc.instances) && sc.instances.length > 0)
    ? normalizeScopeContext({
        ...(sc.handle !== undefined ? { handle: sc.handle } : {}),
        rootModule: sc.rootModule,
        rootParams: sc.rootParams || {},
        instances: sc.instances.slice(0, -1),
      }, true)
    : null;
  const instFile = cell.instanceFile || node.instanceFile;
  const instLine = cell.instanceLine || node.instanceLine;
  const parentScope = node.parentScope
    || enclosingModuleOf(instFile, instLine)
    || (parentScopeContext ? resolveModuleAtScopeContext(parentScopeContext) : null);
  if (!panel) ensurePanel('BD: ' + (parentScope || moduleName), true);   // 后台创建，不抢编辑器焦点
  if (!parentScope) {
    // 顶层模块（无父作用域）：打开模块自身 UI（顶层无“块”可定位）
    await openScope(moduleName, null, null, null, null, resolveUniqueModuleScopeContext(moduleName, sc));
    return;
  }
  const effectiveParentContext = parentScopeContext || resolveUniqueModuleScopeContext(parentScope);
  const sameParentInstance = scopeModule === parentScope && (
    !effectiveParentContext || (scopeContext && instanceIdentity(scopeContext) === instanceIdentity(effectiveParentContext))
  );
  if (sameParentInstance) {
    panel.webview.postMessage({ type: 'focusBlock', inst, blockType: moduleName });
  } else {
    await openScope(parentScope, null, { inst, type: moduleName }, null, null, effectiveParentContext);
  }
}
async function openScopeBg(moduleName, originInst, context) {
  // 兼容两种调用：字符串 moduleName 或 Vivado 树 cell {module}
  if (moduleName && typeof moduleName === 'object') {
    const obj = moduleName;
    if (!context) context = obj.scopeContext || (obj.cell && obj.cell.scopeContext);
    if (!originInst) {
      originInst = (obj.cell && obj.cell.instanceFile)
        ? { file: obj.cell.instanceFile, line: obj.cell.instanceLine || 0 }
        : (obj.instanceFile ? { file: obj.instanceFile, line: obj.instanceLine || 0 } : null);
    }
    moduleName = obj.module || obj.moduleName;
  }
  if (!moduleName) return;
  if (!G || !G.moduleDefs.has(moduleName)) { if (!(await loadGraph())) return; }
  if (!G.moduleDefs.has(moduleName)) return;
  const resolvedContext = resolveUniqueModuleScopeContext(moduleName, context);
  if (!currentScopeContext(resolvedContext)) return;
  selectedKeys = new Set();
  if (!panel) ensurePanel('BD: ' + moduleName, true);   // 后台创建，不抢编辑器焦点
  await openScope(moduleName, null, null, originInst, null, resolvedContext);
}

// ---------- BD 设计树（共用 Design/Simulation 源树结构，1:1 绑定 Layer 0 稳定节点 ID） ----------
class BDBTreeProvider {
  constructor(state) {
    this.state = state;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.itemCache = new Map();
    this.cacheHandle = null;
    this.sectionNodes = new Map([
      ['design', this.sec('design', 'Design Sources')],
      ['sim', this.sec('sim', 'Simulation Sources')],
    ]);
  }
  refresh(element) {
    if (!element) {
      this.itemCache.clear();
      this.cacheHandle = this.state?.G?.handle ?? null;
    }
    this._onDidChangeTreeData.fire(element);
  }
  getTreeItem(x) { return x; }
  async getChildren(el) {
    const st = this.state;
    const currentHandle = st?.G?.handle ?? null;
    if (currentHandle !== this.cacheHandle) {
      this.itemCache.clear();
      this.cacheHandle = currentHandle;
    }
    // BD 树打开即【后台异步自动加载】：不阻塞、进度条正常完成；完成后自动 refresh 树出内容
    if (!el && (!st.G || !st.proj)) {
      // 已判定无 .xpr：直接显示提示，【不再触发自动加载】——否则 loadGraph 失败→refresh→
      // getChildren→再加载 会形成死循环（每次都弹警告）。用户设置工程后点刷新可重试。
      if (st.xprMissing) {
        return [this.info(t('未找到工程：尚未选择工程来源（请在「工程选择」视图选择 .xpr / Tcl / HDL 源文件）', 'No project found: select an .xpr, Tcl, or HDL source in Project Selection'), 'xpr-missing')];
      }
      if (st.loadError) {
        return [this.info(t('BD 工程加载失败：', 'Failed to load Block Design: ') + st.loadError + t('（点击刷新重试）', ' (click Refresh to retry)'), 'load-error')];
      }
      startAutoLoadTree();
      return [this.info(t('正在加载 BD 工程（后台加载中）…', 'Loading Block Design…'), 'loading')];
    }
    if (!el) {
      return [this.sectionNodes.get('design'), this.sectionNodes.get('sim')];
    }
    const cv = el.contextValue || el.ctx;
    if (cv === 'sec') {
      const graph = st.G, project = st.proj;
      if (!graph || !project) return [];
      if (el.kind === 'design') {
        const top = st.topResolved;
        // 顶层 verified 判定与 Vivado Hierarchy 树一致：设计树认 designTop（缺省退 simTop）
        const designTopEff = project.designTop || project.simTop || '';
        if (!top) return [this.info(t('（未确定顶层）', '(Top module not resolved)'), 'no-design-top')];
        const root = st.treeProjection?.design;
        return root ? [this.modNode(root, null, top === designTopEff, null, 'design')] : [];
      }
      const roots = st.treeProjection?.simulation || [];
      return roots.length
        ? this.modNodeList(roots, null, root => root.module === project.simTop, null, 'sim')
        : [this.info(t('（无仿真顶层）', '(No simulation top)'), 'no-sim-top')];
    }
    if (cv === 'mod') {
      if (el.scopeContext && el.scopeContext.handle !== st.G?.handle) return [];
      return this.modNodeList(el.cell?.children || [], el.moduleName, () => false, el.scopeContext, el.sectionKind || 'design');
    }
    return [];
  }
  sec(kind, label) {
    const it = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
    it.id = 'airtl:bd:sec:' + kind;
    it.ctx = 'sec'; it.contextValue = 'sec'; it.kind = kind;
    it.iconPath = new vscode.ThemeIcon(kind === 'design' ? 'circuit-board' : 'beaker');
    return it;
  }
  modNodeList(cells, parentScope, isTopFn, parentContext, sectionKind = 'design') {
    const seen = new Map();
    return (cells || []).map(cell => {
      const inst = cell.instance || cell.module;
      const baseRef = cell.nodeId || cell.path || (parentContext
        ? `${parentContext.rootModule}/${[...(parentContext.instances || []), inst].join('/')}`
        : (cell.module || inst));
      const count = seen.get(baseRef) || 0;
      seen.set(baseRef, count + 1);
      return this.modNode(cell, parentScope, isTopFn(cell), parentContext, sectionKind, count ? String(count) : '');
    });
  }
  modNode(cell, parentScope, isTop, parentContext, sectionKind = 'design', disambig = '') {
    const sec = sectionKind || 'design';
    const inst = cell.instance || cell.module, moduleName = cell.module;
    const hasKids = !!cell.children?.length;
    const file = cell.file || '';
    const kind = cell.kind;
    const isRoot = !parentScope;
    const scopeContext = cell.scopeContext || (parentContext
      ? { rootModule: parentContext.rootModule, rootParams: parentContext.rootParams || {},
        instances: [...(parentContext.instances || []), inst], handle: this.state.G?.handle, nodeId: cell.nodeId || cell.path || '' }
      : { rootModule: moduleName, rootParams: cell.params || {}, instances: [], handle: this.state.G?.handle, nodeId: cell.nodeId || cell.path || '' });
    const ctxKey = scopeContext ? instanceIdentity(scopeContext) : null;
    const stableRef = cell.nodeId || cell.path || ctxKey || `${moduleName}:${inst}`;
    const itemId = `airtl:bd:${sec}:${stableRef}${disambig ? '#' + disambig : ''}`;
    const cacheKey = `${this.cacheHandle ?? ''}|${itemId}|${isTop ? 1 : 0}|${hasKids ? 1 : 0}`;
    const localizedDesc = moduleName + localizeModuleKindTag(cell.display?.tag ?? moduleKindTag(kind, file));
    const cached = this.itemCache.get(cacheKey);
    if (cached) {
      cached.description = localizedDesc;
      return cached;
    }

    const it = new vscode.TreeItem(inst, hasKids ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    it.id = itemId;
    it.sectionKind = sec;
    // 描述标签与 Vivado Hierarchy 树同词汇（[源文件]/[IP生成]/[原语]/[加密IP/黑盒]），按当前界面语言本地化
    it.description = localizedDesc;
    // 图标规则与 Vivado Hierarchy 树完全一致（iconRules.moduleIconId）
    it.iconPath = new vscode.ThemeIcon(cell.display?.[isRoot ? (isTop ? 'top' : 'root') : 'child'] ||
      moduleIconId({ kind, file, hasChildren: hasKids, isRoot, isTop: !!isTop }));
    it.contextValue = 'mod';
    it.moduleName = moduleName;
    it.inst = inst;
    it.parentScope = parentScope || null;
    it.cell = cell; it.scopeContext = scopeContext;
    it.analysisPath = JSON.stringify([scopeContext.rootModule, ...(scopeContext.instances || [])]);
    it.analysisRef = (typeof cell.analysisRef === 'string' && cell.analysisRef)
      ? cell.analysisRef
      : ((typeof scopeContext.analysisRef === 'string' && scopeContext.analysisRef) ? scopeContext.analysisRef : null);
    it.ctxKey = ctxKey;
    // 单击：在当前 UI 画布中定位该实例块（pan+高亮）；双击：打开该实例模块自身的 UI 作用域。
    // 行为对齐 Vivado Hierarchy 树（单跳例化位置 / 双跳源码定义）。
    it.command = { command: 'vivadoBD.focusInstance', title: t('单击:定位到UI位置 / 双击:打开模块UI', 'Click: locate in diagram / double-click: open module diagram'), arguments: [{ inst, moduleName, parentScope: parentScope || null, scopeContext }] };
    this.itemCache.set(cacheKey, it);
    return it;
  }
  info(label, key = 'default') {
    const it = new vscode.TreeItem(label);
    it.id = 'airtl:bd:info:' + key;
    it.contextValue = 'info';
    return it;
  }
}

async function openBlockDesign() {
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t('生成 Block Design...', 'Rendering Block Design...') },
    async () => {
      try {
        if (!(await loadGraph())) return;
        const top = bdState.topResolved;
        selectedKeys = new Set();
        ensurePanel('BD: ' + top);
        await openScope(top, null, null, null, null, resolveUniqueModuleScopeContext(top));
        outCh.appendLine(`[bd] top=${top} scopeBlocks=${lastRender ? lastRender.scene.blocks.length : '?'}`);
      } catch (e) {
        outCh.appendLine('[bd][error] ' + e.message);
        vscode.window.showErrorMessage(t('Block Design 打开失败：', 'Could not open Block Design: ') + e.message);
      }
    }
  );
}

function ensurePanel(title, preserveFocus) {
  if (panel) { panel.title = title; return; }
  const mediaDir = path.join(__dirname, 'media');
  const createdPanel = vscode.window.createWebviewPanel('vivadoBlockDesign', title,
    { viewColumn: vscode.ViewColumn.One, preserveFocus: !!preserveFocus },
    { enableScripts: true, localResourceRoots: [vscode.Uri.file(mediaDir)], retainContextWhenHidden: true });
  panel = createdPanel;
  const panelDisposables = [];
  // 先挂消息监听再设 html，避免 webview 早发的 'ready' 被丢弃
  panelDisposables.push(createdPanel.webview.onDidReceiveMessage(onMessage));
  panelDisposables.push(createdPanel.onDidChangeViewState(event => {
    if (!event.webviewPanel.visible) return;
    const sceneId = lastRender && lastRender.scene ? lastRender.scene.sceneId : null;
    if (scenePendingPanelReveal && scenePendingPanelReveal === sceneId) {
      createdPanel.webview.postMessage({
        type: 'viewRevealed', sceneId, focusInst: focusWhenPanelRevealed
      });
    }
    scenePendingPanelReveal = null;
    focusWhenPanelRevealed = null;
    lastSceneShownInPanel = sceneId;
  }));
  panelDisposables.push(createdPanel.onDidDispose(() => {
    for (const d of panelDisposables.splice(0)) {
      try { d?.dispose?.(); } catch (_) {}
    }
    if (panel === createdPanel) {
      gp.cancelSceneRequests(G); panel = null; lastRender = null; currentSceneRecord = null;
      scenePendingPanelReveal = null; focusWhenPanelRevealed = null; lastSceneShownInPanel = null;
      ++epoch;
    }
  }));
  createdPanel.webview.html = getHtml(createdPanel.webview, mediaDir);
}

let currentSceneRecord = null, scopeContext = null, historyGraph = null;
let scopeHistory = [];
const dirtyDocuments = new Set();
function sourcePath(file) { const resolved = path.resolve(file || ''); return process.platform === 'win32' ? resolved.toLowerCase() : resolved; }
function designFiles(graph) { return graph.paths.concat(graph.dependencyFiles || []); }
function deleteDirtyDocumentKeys(fsPath) {
  if (!fsPath) return;
  dirtyDocuments.delete(sourcePath(fsPath));
  if (dirtyDocuments.size > 0) {
    try { dirtyDocuments.delete(sourcePath(fs.realpathSync(fsPath))); } catch (_) {}
  }
}

function isProjectAnalysisSource(filePath, graph, proj) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const target = sourcePath(filePath);
  const candidates = [
    ...(graph ? designFiles(graph) : []),
    ...(Array.isArray(graph?.includeFiles) ? graph.includeFiles : []),
    ...((proj?.srcFiles || []).map(f => typeof f === 'string' ? f : f?.path)),
    ...((proj?.simFiles || []).map(f => typeof f === 'string' ? f : f?.path)),
    ...((proj?.ipFiles || []).map(f => typeof f === 'string' ? f : f?.path)),
    ...((proj?.bdFiles || []).map(f => typeof f === 'string' ? f : f?.path)),
    ...((proj?.headerFiles || []).map(f => typeof f === 'string' ? f : f?.path)),
    ...((proj?.xdcFiles || []).map(f => typeof f === 'string' ? f : f?.path)),
    ...((proj?.fileRecords || []).map(f => typeof f === 'string' ? f : f?.path)),
    ...((proj?.fileSets || []).flatMap(set => (set?.files || []).map(f => typeof f === 'string' ? f : f?.path))),
    proj?.xpr,
    proj?.sourceFile,
    proj?.tclFile,
  ];
  for (const item of candidates) {
    if (typeof item === 'string' && item && sourcePath(item) === target) return true;
  }
  let targetReal = '';
  try { targetReal = sourcePath(fs.realpathSync(filePath)); } catch (_) { return false; }
  if (!targetReal) return false;
  for (const item of candidates) {
    if (typeof item !== 'string' || !item) continue;
    if (sourcePath(item) === targetReal) return true;
    try {
      if (sourcePath(fs.realpathSync(item)) === targetReal) return true;
    } catch (_) {}
  }
  return false;
}

function syncDirtyDocumentState(document, saved) {
  const fsPath = document?.uri?.fsPath;
  if (!fsPath) return;
  if (saved || document.isDirty === false) {
    deleteDirtyDocumentKeys(fsPath);
    return;
  }
  const session = require('../../core/designSession');
  const activeState = (!G || !bdState.proj) ? session.read() : null;
  const activeGraph = G || activeState?.graph || null;
  const activeProj = bdState.proj || activeState?.proj || null;
  if (!activeGraph && !activeProj) return;
  if (isProjectAnalysisSource(fsPath, activeGraph, activeProj)) {
    dirtyDocuments.add(sourcePath(fsPath));
  }
}

function isDocumentDirty(file) {
  if (!file) return false;
  const openDocs = Array.isArray(vscode.workspace.textDocuments) ? vscode.workspace.textDocuments : [];
  const hasAnyDirtyOpenDoc = openDocs.some(doc => Boolean(doc?.isDirty));
  if (dirtyDocuments.size === 0 && !hasAnyDirtyOpenDoc) return false;

  const key = sourcePath(file);
  const candidateKeys = new Set([key]);
  let targetRealComputed = false;
  let targetReal = '';
  const getTargetReal = () => {
    if (!targetRealComputed) {
      targetRealComputed = true;
      try { targetReal = sourcePath(fs.realpathSync(file)); } catch (_) { targetReal = ''; }
    }
    return targetReal;
  };
  if (dirtyDocuments.size > 0) {
    const real = getTargetReal();
    if (real) candidateKeys.add(real);
  }

  const matchingDocs = openDocs.filter(document => {
    const docPath = document?.uri?.fsPath;
    if (!docPath) return false;
    if (candidateKeys.has(sourcePath(docPath))) return true;
    if (!document.isDirty && dirtyDocuments.size === 0) return false;
    const real = getTargetReal();
    if (!real) return false;
    try {
      return sourcePath(fs.realpathSync(docPath)) === real;
    } catch (_) {
      return false;
    }
  });
  if (matchingDocs.length > 0) {
    let anyDirty = false;
    let allBoolean = true;
    for (const doc of matchingDocs) {
      if (typeof doc.isDirty !== 'boolean') allBoolean = false;
      if (doc.isDirty) anyDirty = true;
    }
    if (anyDirty) return true;
    if (allBoolean) {
      deleteDirtyDocumentKeys(file);
      for (const doc of matchingDocs) deleteDirtyDocumentKeys(doc.uri?.fsPath);
      return false;
    }
  }
  for (const k of candidateKeys) {
    if (dirtyDocuments.has(k)) return true;
  }
  return false;
}

function sourceChanged(document, saved) {
  if (!document || !document.uri) return;
  syncDirtyDocumentState(document, saved);
  if (!saved) {
    // Unsaved editor text never updates or invalidates the saved design,
    // BD navigation snapshot copy, or persisted RTL AI analysis on disk.
    // The central save coordinator publishes a replacement graph after a
    // successful disk write.
    return;
  }
  const fsPath = document.uri.fsPath;
  if (!fsPath) return;
  const session = require('../../core/designSession');
  const activeState = (!G || !bdState.proj) ? session.read() : null;
  const activeGraph = G || activeState?.graph || null;
  const activeProj = bdState.proj || activeState?.proj || null;
  if (!isProjectAnalysisSource(fsPath, activeGraph, activeProj)) return;
  if (rtlInstanceAnalysisService && activeProj?.srcKey) {
    const invalidatedProjectKey = activeProj.srcKey;
    const filesToInvalidate = [sourcePath(fsPath)];
    try {
      const real = sourcePath(fs.realpathSync(fsPath));
      if (real && !filesToInvalidate.includes(real)) filesToInvalidate.push(real);
    } catch (_) {}
    void Promise.all(filesToInvalidate.map(targetFile =>
      rtlInstanceAnalysisService.invalidateFile(invalidatedProjectKey, targetFile)))
      .then(() => {
        if (panel && currentSceneRecord?.scene?.sceneId && bdState.proj?.srcKey === invalidatedProjectKey) {
          panel.webview.postMessage({ type: 'analysisInvalidated', sceneId: currentSceneRecord.scene.sceneId });
        }
      })
      .catch(error => outCh.appendLine('[rtl-analysis] invalidation failed: ' + String(error?.message || error)));
  }
}

async function openScope(moduleName, parentParams, focusInst, originInst, instancePath, context) {
  try {
    if (!currentScopeContext(context)) return;
    const graph=G, request=++epoch;
    const sceneRequest=gp.beginSceneRequest(graph);
    if(historyGraph!==graph){historyGraph=graph;scopeHistory=[];}
    let pp=parentParams instanceof Map ? Object.fromEntries(parentParams) : parentParams || undefined;
    context=context||{rootModule:moduleName,rootParams:pp||{},instances:[],originInst:originInst||null,handle:graph.handle};
    context={handle:graph.handle,...context,projectKey:bdState.proj?.srcKey};
    const begin=Date.now();let record=null, resolvedOrigin=context.handle===graph.handle?context.originInst:null;
    const resolvedHistory=[];
    moduleName=context.rootModule;pp=context.rootParams;
    const inferBlackboxPortDirections = getInferBlackboxPortDirections();
    for(let level=0;level<=context.instances.length;++level) {
      instancePath=JSON.stringify([context.rootModule,...context.instances.slice(0,level)]);
      const options={busView:busViewEnabled,inferBlackboxPortDirections,parentParams:pp,originInst:resolvedOrigin||null,isTop:moduleName===bdState.topResolved&&level===0,instancePath,
        projectKey:bdState.proj?.srcKey||'',
        contextKey:bdState.proj?.srcKey||'',
        instanceContext:{rootModule:context.rootModule,rootParams:context.rootParams,instances:context.instances.slice(0,level),
          ...(context.analysisVersion ? {analysisVersion:context.analysisVersion} : {})}};
      record=await gp.renderScene(graph,moduleName,options,sceneRequest);
      if(request!==epoch||G!==graph||!record)return;
      if(level===context.instances.length)break;
      resolvedHistory.push({module:moduleName,params:pp,originInst:resolvedOrigin,context:{...context,instances:context.instances.slice(0,level)}});
      const block=record.scene.blocks.find(b=>b.inst===context.instances[level]);
      const target=block&&record.navigation[block.key]&&record.navigation[block.key].enterScope;
      if(!target)throw new Error('Instance context changed; reopen its parent: '+context.instances[level]);
      moduleName=target.module;pp=target.params;resolvedOrigin=target.originInst;
    }
    if(request!==epoch||G!==graph||!record)return;
    record = decorateSceneWithAnalysisRefs(record, context);
    currentSceneRecord=record;scopeContext=context;scopeHistory=resolvedHistory;scopeModule=moduleName;scopeParentParams=pp||null;
    lastRender={type:'render',epoch:request,module:moduleName,busView:busViewEnabled,originInst:resolvedOrigin||null,scene:record.scene,focusInst:focusInst||null,trail:scopeHistory.map(h=>h.module)};
    if (panel && lastSceneShownInPanel !== record.scene.sceneId) {
      scenePendingPanelReveal = record.scene.sceneId;
      focusWhenPanelRevealed = focusInst || null;
    }
    if(panel)panel.title='BD: '+moduleName;
    pendingFocusInst=focusInst||null;sendRender();lastRender.focusInst=null;
    outCh.appendLine('[bd][scene] '+moduleName+': blocks='+record.scene.blocks.length+' nets='+record.scene.nets.length+' elapsed='+ (Date.now()-begin)+'ms cache='+JSON.stringify(gp.sceneStats(graph)));
  } catch(e) {
    if (e.code === 'AIRTL_REQUEST_SUPERSEDED') return;
    outCh.appendLine('[bd][scene][error] '+e.message);
    if(panel)panel.webview.postMessage({type:'error',message:e.message});
    vscode.window.showErrorMessage(t('Block Design 打开失败：','Could not open Block Design: ')+e.message);
  }
}
function decorateSceneWithAnalysisRefs(record, context) {
  if (!record?.scene || !Array.isArray(record.scene.blocks)) return record;
  let pathParts = [];
  try { const parsed = JSON.parse(record.scene.instancePath || '[]'); if (Array.isArray(parsed)) pathParts = parsed.filter(item => typeof item === 'string'); } catch (_) {}
  const rootModule = context?.rootModule || pathParts[0] || record.scene.module;
  const instances = Array.isArray(context?.instances) ? context.instances : pathParts.slice(1);
  // Consume authoritative Layer 0-emitted `analysisRef` directly from `renderScene` DTOs
  // (DEC-1 — zero JS SHA-256 recomputation).
  const blocks = record.scene.blocks.map(block => {
    if (!block || typeof block.inst !== 'string' || !block.inst ||
        typeof block.nodeId !== 'string' || !block.nodeId) return block;
    const analysisPath = block.analysisPath || [rootModule, ...instances, block.inst].join('/');
    if (block.analysisPath === analysisPath) return block;
    return { ...block, analysisPath };
  });
  const sceneAnalysisRef = (typeof record.scene.analysisRef === 'string' && record.scene.analysisRef)
    ? record.scene.analysisRef
    : undefined;
  const sceneAnalysisPath = record.scene.analysisPath ||
    (context?.rootModule ? [context.rootModule, ...(Array.isArray(context.instances) ? context.instances : [])].join('/') : undefined);
  return {
    ...record,
    scene: {
      ...record.scene,
      ...(sceneAnalysisRef ? { analysisRef: sceneAnalysisRef, analysisPath: sceneAnalysisPath } : {}),
      blocks,
    },
  };
}

function currentMessage(msg, allowDirty = false) {
  return G && currentSceneRecord && lastRender && msg.sceneId === currentSceneRecord.scene.sceneId &&
    currentSceneRecord.handle === G.handle && (allowDirty || currentSceneRecord.graphEpoch === (G.sceneEpoch||0)) &&
    currentSceneRecord.session === gp.native().__runtimeInfo().session && gp.native().__runtimeInfo().alive;
}
async function navigate(msg) {
  const notice=message=>{
    outCh.appendLine('[bd][navigate] '+msg.action+' '+msg.objectId+': '+message);
    if(panel)panel.webview.postMessage({type:'navigationStatus',sceneId:msg.sceneId,message});
    vscode.window.showInformationMessage(message);
  };
  const nav=currentSceneRecord?.navigation[msg.objectId];
  if (msg.action === 'open' && nav) msg = { ...msg,
    action: nav.enterScope ? 'enterScope' : nav.definition ? 'definition' : 'instantiation' };
  const sourceAction=msg.action==='definition'||msg.action==='instantiation';
  if(!currentMessage(msg,sourceAction)) { notice(t('图形已过期，请刷新后重试','The diagram is outdated. Refresh and try again'));return; }
  if(!nav) { notice(t('该图形对象没有源码定位信息，请刷新后重试','This diagram object has no source location. Refresh and try again'));return; }
  if(msg.action==='enterScope') {
    const target=nav.enterScope;
    if(target) {
      const block=lastRender.scene.blocks.find(b=>b.key===msg.objectId);
      selectedKeys=new Set();await openScope(target.module,target.params,null,target.originInst,target.instancePath,{...scopeContext,instances:[...scopeContext.instances,block.inst]});
    }return;
  }
  const target=msg.action==='definition'?nav.definition:msg.action==='instantiation'?nav.instantiation:null;
  if(!target) {notice(msg.action==='instantiation'?t('没有可定位的例化位置','No instantiation location is available'):t('该处无可读源码','No readable source at this location'));return;}
  const line=Number.isSafeInteger(target.line)&&target.line>0?target.line:0;
  outCh.appendLine('[bd][navigate] '+msg.action+' '+msg.objectId+' -> '+target.file+':'+line);
  await gotoLocation(target.file,line);
}
const textRefinements=new Set();
const recoveredTextSnapshots=new Set();
async function refineText(msg) {
  if(!currentMessage(msg)||(lastRender&&lastRender.epoch!==epoch))return;
  if(textRefinements.has(msg.sceneId))return;
  textRefinements.add(msg.sceneId);
  try {
    const graph=G,request=epoch,record=currentSceneRecord;
    let next;
    try {
      next=await gp.refineScene(graph,record,msg.widths);
    } catch(e) {
      if(/snapshot expired/i.test(e&&e.message)) {
        // Native scene snapshots have a smaller byte-bounded LRU than the JS
        // scene cache. A cached UI scene can therefore outlive its native
        // snapshot, especially after moving between large scopes. If this is
        // still the displayed scene, evict the stale JS scenes and rebuild
        // the current scope once. A late response for another scene is simply
        // discarded.
        if(G!==graph||epoch!==request||currentSceneRecord!==record||!currentMessage(msg)||(lastRender&&lastRender.epoch!==epoch))return;
        if(recoveredTextSnapshots.has(msg.sceneId))throw e;
        recoveredTextSnapshots.add(msg.sceneId);
        if(recoveredTextSnapshots.size>128)recoveredTextSnapshots.clear();
        const active=lastRender,context=scopeContext;
        if(!context)throw e;
        outCh.appendLine('[bd][scene] native text snapshot expired; rebuilding current scope '+active.module);
        gp.clearScenes(graph);
        await openScope(context.rootModule,context.rootParams,active.focusInst,context.originInst,undefined,context);
        return;
      }
      if(/expired/i.test(e&&e.message)&&(G!==graph||epoch!==request||currentSceneRecord!==record||!currentMessage(msg)||(lastRender&&lastRender.epoch!==epoch)))return;
      throw e;
    }
    if(!next||G!==graph||epoch!==request||currentSceneRecord!==record)return;
    currentSceneRecord=decorateSceneWithAnalysisRefs(next, scopeContext);lastRender={...lastRender,scene:currentSceneRecord.scene,preserveView:true};
    if (scenePendingPanelReveal === record.scene.sceneId) scenePendingPanelReveal = currentSceneRecord.scene.sceneId;
    if(panel)panel.webview.postMessage({type:'sceneTextPatch',patch:next.patch});
  }finally{textRefinements.delete(msg.sceneId);}
}

let prewarmEpoch = 0;
function collectSceneAnalysisItems(sceneObj) {
  if (!sceneObj) return [];
  const seen = new Set();
  const items = [];
  if (typeof sceneObj.analysisRef === 'string' && sceneObj.analysisRef) {
    seen.add(sceneObj.analysisRef);
    items.push({ objectId: '@scope', nodeRef: sceneObj.analysisRef });
  }
  for (const block of (sceneObj.blocks || [])) {
    const ref = block?.analysisRef;
    if (typeof ref === 'string' && ref && !seen.has(ref)) {
      seen.add(ref);
      items.push({ objectId: block.key, nodeRef: ref });
    }
  }
  return items;
}

async function prewarmSceneAnalysis(sceneObj, graph, projectKey) {
  if (!panel || !rtlInstanceAnalysisService?.getBatchForNodes || !sceneObj || !projectKey || !graph || graph.disposed) return;
  const items = collectSceneAnalysisItems(sceneObj);
  if (!items.length) return;
  const ticket = ++prewarmEpoch;
  const activeLocale = String(vscode.env && vscode.env.language || 'en');
  const targetPanel = panel;
  const results = await rtlInstanceAnalysisService.getBatchForNodes(projectKey, items, activeLocale);
  if (ticket !== prewarmEpoch || panel !== targetPanel || G !== graph || bdState.proj?.srcKey !== projectKey) return;
  const hits = [];
  for (const entry of results) {
    if (!entry || !entry.hit || !entry.artifact || !entry.nodeRef) continue;
    hits.push({
      objectId: entry.objectId || '',
      analysisRef: entry.nodeRef,
      status: entry.status || 'fresh',
      result: entry.artifact,
    });
  }
  if (hits.length && panel === targetPanel && currentSceneRecord?.scene) {
    targetPanel.webview.postMessage({
      type: 'analysis.batchResult',
      sceneId: currentSceneRecord.scene.sceneId,
      items: hits,
    });
  }
}

function sendRender() {
  if (panel && lastRender) {
    lastRender.selected = [...selectedKeys];
    panel.webview.postMessage(lastRender);
    if (lastRender.scene && G && !G.disposed && bdState.proj?.srcKey) {
      void prewarmSceneAnalysis(lastRender.scene, G, bdState.proj.srcKey);
    }
  }
}

async function onMessage(msg) {
  if (!msg || !msg.type) return;
  try {
    if (msg.type === 'analysis.get') {
      const activeLocale = String(vscode.env && vscode.env.language || 'en');
      if (!currentMessage(msg, true) || !rtlInstanceAnalysisService || typeof msg.objectId !== 'string' || typeof msg.analysisRef !== 'string') return;
      const targetRef = msg.objectId === '@scope'
        ? (currentSceneRecord.scene?.analysisRef === msg.analysisRef ? currentSceneRecord.scene.analysisRef : null)
        : (currentSceneRecord.scene.blocks.find(item => item.key === msg.objectId)?.analysisRef === msg.analysisRef ? msg.analysisRef : null);
      const projectKey = bdState.proj?.srcKey;
      const graph = G;
      if (!targetRef || !projectKey || !graph || graph.disposed) return;
      const stored = await rtlInstanceAnalysisService.getForNode(projectKey, targetRef, '', activeLocale);
      if (!currentSceneRecord?.scene || G !== graph || bdState.proj?.srcKey !== projectKey) return;
      const liveRef = msg.objectId === '@scope'
        ? currentSceneRecord.scene?.analysisRef
        : currentSceneRecord.scene?.blocks?.find(item => item.key === msg.objectId)?.analysisRef;
      if (liveRef !== msg.analysisRef) return;
      panel?.webview.postMessage({ type: 'analysis.result', sceneId: currentSceneRecord.scene.sceneId,
        objectId: msg.objectId, analysisRef: msg.analysisRef, requestId: msg.requestId,
        status: stored.status, result: stored.result });
      return;
    }
    if (msg.type === 'analysis.openCitation') {
      const activeLocale = String(vscode.env && vscode.env.language || 'en');
      if (!currentMessage(msg, true) || !rtlInstanceAnalysisService ||
          typeof msg.objectId !== 'string' || typeof msg.analysisRef !== 'string' || typeof msg.evidenceId !== 'string') return;
      const targetRef = msg.objectId === '@scope'
        ? (currentSceneRecord.scene?.analysisRef === msg.analysisRef ? currentSceneRecord.scene.analysisRef : null)
        : (currentSceneRecord.scene.blocks.find(item => item.key === msg.objectId)?.analysisRef === msg.analysisRef ? msg.analysisRef : null);
      const projectKey = bdState.proj?.srcKey;
      const graph = G;
      if (!targetRef || !projectKey || !graph || graph.disposed) return;
      // Authoritative Layer 0/3 citation containment + SHA-256 freshness resolution (DEC-1).
      const resolved = await rtlInstanceAnalysisService.resolveCitation(projectKey, targetRef, msg.evidenceId, activeLocale);
      if (!currentMessage(msg, true) || G !== graph || bdState.proj?.srcKey !== projectKey) return;
      if (!resolved || !resolved.ok || typeof resolved.file !== 'string' || !resolved.file) {
        const isUnauthorized = resolved?.authorized === false ||
          (typeof resolved?.reason === 'string' && /outside|unauthorized|contain|escape/i.test(resolved.reason));
        const message = isUnauthorized
          ? t('该源码路径不在当前工程范围内', 'The cited source path is outside the active project')
          : t('该源码证据已过期或不可定位，请重新运行分析', 'This source citation is stale or unavailable. Run analysis again');
        if (isUnauthorized) outCh.appendLine('[bd][citation] blocked path outside project: ' + (resolved?.reason || msg.evidenceId));
        if (panel) panel.webview.postMessage({ type: 'navigationStatus', sceneId: msg.sceneId, message });
        vscode.window.showInformationMessage(message);
        return;
      }
      const openDoc = (vscode.workspace.textDocuments || []).find(d => d.uri && sourcePath(d.uri.fsPath) === sourcePath(resolved.file));
      const resolvedLine = Number.isSafeInteger(resolved.line) ? resolved.line : 0;
      const precise = Boolean(resolved.precise) && !(openDoc && openDoc.isDirty) && resolvedLine >= 1;
      const line = precise ? resolvedLine : 0;
      outCh.appendLine('[bd][citation] ' + msg.evidenceId + ' -> ' + resolved.file + ':' + line);
      if (await gotoLocation(resolved.file, line)) {
        if (!precise) {
          const message = t('源码内容已修改，已打开原文件；重新运行分析后可精确定位行号', 'The cited source file changed. Opened the file; re-run analysis for exact line numbers');
          if (panel) panel.webview.postMessage({ type: 'navigationStatus', sceneId: msg.sceneId, message });
          vscode.window.showInformationMessage(message);
        }
      }
      return;
    }
    if (['rewire','exportToSim','explainModule'].includes(msg.type) && !currentMessage(msg, msg.type === 'rewire')) {
      vscode.window.showInformationMessage(t('图形已过期，请刷新后重试','The diagram is outdated. Refresh and try again'));return;
    }
    if (msg.type === 'explainModule' && msg.objectId && currentSceneRecord) {
      const nav=currentSceneRecord.navigation[msg.objectId];msg={...msg,file:nav&&nav.definition?nav.definition.file:null};
    }
    switch (msg.type) {
      case 'navigate': await navigate(msg);break;
      case 'navigateBack': {
        if(!currentMessage(msg)||!scopeHistory.length)break;
        const parent=scopeHistory.pop();selectedKeys=new Set();await openScope(parent.module,parent.params,null,parent.originInst,null,parent.context);break;
      }
      case 'sceneTextMetrics': await refineText(msg);break;
      case 'sceneStats': if(currentMessage(msg))outCh.appendLine('[bd][paint] '+JSON.stringify(msg.stats));break;
      case 'ready':
        // 面板首次加载：若本次定位携带 focus 目标，则在 fit 之后重新定位（覆盖 fit），避免定位被覆盖
        if (!lastRender) break;
        lastRender.focusInst = pendingFocusInst;
        sendRender();
        lastRender.focusInst = null;
        pendingFocusInst = null;
        break;
      case 'openScope':
        if (G && G.moduleDefs.has(msg.module)) {
          selectedKeys = new Set();
          // 双击进入子模块：带上「该子模块在【当前作用域】里被例化的位置」，供 UI 判断顶层/跳例化
          const oi = (msg.instFile && msg.instLine) ? { file: msg.instFile, line: msg.instLine } : null;
          const hasExplicitParams = msg.parentParams && (msg.parentParams instanceof Map ? msg.parentParams.size > 0 : Object.keys(msg.parentParams).length > 0);
          const ctx = msg.scopeContext
            ? resolveUniqueModuleScopeContext(msg.module, msg.scopeContext)
            : (hasExplicitParams ? null : resolveUniqueModuleScopeContext(msg.module));
          await openScope(msg.module, msg.parentParams, null, oi, null, ctx);
        } else if (panel) panel.webview.postMessage({ type: 'error', message: t('未知模块 ', 'Unknown module: ') + msg.module });
        break;
      case 'notice':
        // UI 侧信息说明（如：顶层模块没有被任何父模块例化 → 无例化位置）
        if (msg.message) vscode.window.showInformationMessage(msg.message);
        break;
      case 'setBusView':
        // Folded pins and routes differ; render the current native snapshot again.
        busViewEnabled = !!msg.on;
        if (lastRender) {
          await openScope(scopeModule, scopeParentParams, null, lastRender.originInst, lastRender.scene.instancePath, scopeContext);
          outCh.appendLine('[bd][busView] ' + (busViewEnabled ? '总线视图（成员折叠成粗 pin/粗线）' : '信号视图（逐条信号）'));
        }
        break;
      case 'selectionChanged':
        selectedKeys = new Set(msg.ids || []);
        break;

      case 'export':
        exportSelection();
        break;
      case 'exportToSim':
        // async 函数：失败必须可见（unhandled rejection 用户看不到——这是"点了没反应"的根因之一）
        Promise.resolve(exportToSim(msg.ids, msg.module)).catch(e => {
          outCh.appendLine('[exportToSim] 异常: ' + (e && e.stack || e));
        vscode.window.showErrorMessage(t('导出到仿真异常: ', 'Export to simulation error: ') + (e && e.message || e));
        });
        break;
      case 'testInject':
        Promise.resolve(vscode.commands.executeCommand('vivadoWorkflow.testInject')).catch(e => {
          outCh.appendLine('[testInject] 异常: ' + (e && e.stack || e));
          vscode.window.showErrorMessage(t('测试注入异常: ', 'Test injection error: ') + (e && e.message || e));
        });
        break;
      case 'rewire':
        await applyRewire(msg);
        break;
      case 'fetchIpPorts':
        Promise.resolve(vscode.commands.executeCommand('vivadoWorkflow.fetchIpPorts', msg.ipType)).catch(e => {
          outCh.appendLine('[fetchIpPorts] 异常: ' + (e && e.stack || e));
          vscode.window.showErrorMessage(t('下载 IP 端口定义异常: ', 'IP port definition fetch error: ') + (e && e.message || e));
        });
        break;
      case 'explainModule':
        Promise.resolve(vscode.commands.executeCommand('vivadoProjectExplorer.explainModule', { module: msg.module, file: msg.file, objectId: msg.objectId })).catch(e => {
          outCh.appendLine('[explainModule] 异常: ' + (e && e.stack || e));
          vscode.window.showErrorMessage(t('讲解模块异常: ', 'Module explanation error: ') + (e && e.message || e));
        });
        break;
      default:
        break;
    }
  } catch (e) {
    if (msg && msg.type === 'sceneTextMetrics' && /expired/i.test(e && e.message) &&
        (!currentMessage(msg) || (lastRender && lastRender.epoch !== epoch))) return;
    // 同步异常也可见化（require 失败/空引用等）
    outCh.appendLine('[onMessage] 异常 (' + msg.type + '): ' + (e && e.stack || e));
    vscode.window.showErrorMessage(t('处理消息 ', 'Error handling message ') + msg.type + t(' 异常: ', ': ') + (e && e.message || e));
  }
}

async function gotoLocation(file, line) {
  if (!file) { vscode.window.showInformationMessage(t('该处无可读源码', 'No readable source at this location')); return; }
  try {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const ed = await vscode.window.showTextDocument(doc, {preserveFocus:false,preview:false});
    if (line > 0) {
      const pos = new vscode.Position(line - 1, 0);
      ed.selection = new vscode.Selection(pos, pos);
      ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    }
    return true;
  } catch (e) {
    const message=t('打开文件失败: ', 'Could not open file: ') + file + ':' + line + ' (' + e.message + ')';
    outCh.appendLine('[bd][navigate][error] '+message);
    if(panel&&currentSceneRecord)panel.webview.postMessage({type:'navigationStatus',sceneId:currentSceneRecord.scene.sceneId,message});
    vscode.window.showErrorMessage(message);
    return false;
  }
}

// ---------- 导出（收集与去向解耦，DESIGN §6） ----------
function collectSelectedFiles() {
  if (!lastRender) return [];
  const byKey = currentSceneRecord && currentSceneRecord.navigation;
  const files = [];
  for (const k of selectedKeys) {
    const nav = byKey && byKey[k];
    if (nav && nav.definition) files.push(nav.definition.file);
  }
  return [...new Set(files)];
}

function exportSelection(filesArg) {
  const files = filesArg && filesArg.length ? filesArg : collectSelectedFiles();
  if (!files.length) { vscode.window.showInformationMessage(t('未勾选任何模块', 'No modules are selected')); return; }
  const cfg = vscode.workspace.getConfiguration('vivadoProjectExplorer');
  const mode = cfg.get('exportMode') || 'clipboard';
  if (mode === 'clipboard') {
    vscode.env.clipboard.writeText(files.join('\n'));
    vscode.window.showInformationMessage(t('已复制 ', 'Copied ') + files.length + t(' 个文件名到剪贴板', ' file names to the clipboard'));
  } else if (mode === 'outputChannel') {
    outCh.appendLine('[export]\n' + files.join('\n'));
    outCh.show();
  } else if (mode === 'command') {
    const cmd = cfg.get('exportCommand');
    if (cmd) vscode.commands.executeCommand(cmd, files);
  }
}

// ---------- 导出到仿真（右键菜单）：选中块 → 子图 + 伪 tb → 注入 AI 生成 testbench ----------
function exportToSim(ids, moduleName) {
  const step = (m) => outCh.appendLine('[exportToSim] ' + m);   // 每步写日志（F5 宿主失败用户可在 Output 面板定位）
  if (!ids || !ids.length) { vscode.window.showInformationMessage(t('请先选择模块', 'Select modules first')); return; }
  if (!lastRender || !lastRender.scene) { vscode.window.showInformationMessage(t('无当前作用域', 'No active scope')); return; }
  step('开始：选中 ' + ids.length + ' 块，模块=' + (moduleName || lastRender.module));
  // 1. 提取选中子图（原生 collectSelectedSubgraph——只读不改图）
  const scopeOptions = { busView: busViewEnabled, inferBlackboxPortDirections: getInferBlackboxPortDirections(), parentParams: scopeParentParams };
  if (scopeContext) scopeOptions.instanceContext = {
    rootModule: scopeContext.rootModule,
    rootParams: scopeContext.rootParams || {},
    instances: scopeContext.instances || [],
    ...(scopeContext.analysisVersion ? {analysisVersion:scopeContext.analysisVersion} : {}),
  };
  const rendered = gp.graphRenderScope(G, scopeModule, scopeOptions);   // 统一网表查询入口 Scope DTO
  const scope = rendered && rendered.scope;
  if (!scope) {
    step('Failed: empty render scope');
    vscode.window.showInformationMessage(t('失败：无法获取当前模块网表', 'Failed: unable to render current module scope'));
    return;
  }
  const sub = gp.native().collectSelectedSubgraph(scope, ids, moduleName || scope.module || '');
  if (!sub || !sub.blocks.length) { step('Failed: subgraph is empty'); vscode.window.showInformationMessage(t('失败：未提取到子图', 'Failed to extract the subgraph')); return; }
  step('子图提取 ok: blocks=' + sub.blocks.length + ' boundary=' + sub.boundary.length);
  // 2. 生成伪 testbench（SV，网表连线已接好）
  const stub = gp.native().genStubTb(sub);
  // 3. Delegate file naming, stub persistence, and AI workflow invocation to workflow command.
  const workspaceDir = (vscode.workspace.workspaceFolders || [])[0] && (vscode.workspace.workspaceFolders)[0].uri.fsPath;
  if (!workspaceDir) { step('Failed: no workspace'); vscode.window.showInformationMessage(t('无工作区', 'No workspace')); return; }
  return vscode.commands.executeCommand('vivadoWorkflow.exportToSim', { workspaceDir, sub, stub });
}

// ---------- P5a 回写闭环：rewire → WorkspaceEdit → 定向失效 → 重开当前作用域 ----------
function offsetToPos(text, offset) {
  let line = 0, col = offset;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) { line++; col = offset - i - 1; }
  }
  return new vscode.Position(line, col);
}

async function applyRewire(msg) {
  try {
    if (!G || !lastRender) return;
    // blockKey = type@inst@line；例化语句在【当前作用域模块】的源文件里
    // 常量源伪块的 key 是 const@<目标块键>@<端口>（段数不同，且它本身不是例化语句）→ 不支持改线。
    if (String(msg.blockKey).startsWith('const@')) throw new Error(t('常量源（const）不参与改线', 'Constant sources (const) cannot be rewired'));
    const target = currentSceneRecord && currentSceneRecord.navigation[msg.blockKey];
    const block = lastRender.scene.blocks.find(b => b.key === msg.blockKey);
    if (!target || !target.instantiation || !block) throw new Error('No valid instance location');
    const instName = block.inst, instLine = target.instantiation.line;
    const def = G.moduleDefs.get(scopeModule);
    if (!def || !def.file) throw new Error(t('当前作用域模块无源文件', 'The active scope module has no source file'));
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(def.file));
    const fileText = document.getText();
    const edit = rw.planRewire(fileText, { instLine, instName }, msg.port, msg.newSignal);
    if (!edit) throw new Error(t(`未在 ${basename(def.file)}:${instLine} 找到 .${msg.port}(...) 连接`, `Could not find .${msg.port}(...) connection at ${basename(def.file)}:${instLine}`));
    const applyLabel = t('应用', 'Apply');
    const ok = await vscode.window.showWarningMessage(
      t(`将修改并保存 ${basename(def.file)}：\n.${msg.port}(${edit.oldExpr}) → .${msg.port}(${msg.newSignal})`,
        `Modify and save ${basename(def.file)}:\n.${msg.port}(${edit.oldExpr}) → .${msg.port}(${msg.newSignal})`),
      { modal: true }, applyLabel);
    if (ok !== applyLabel) return;
    const wsEdit = new vscode.WorkspaceEdit();
    wsEdit.replace(vscode.Uri.file(def.file),
      new vscode.Range(offsetToPos(fileText, edit.start), offsetToPos(fileText, edit.end)),
      msg.newSignal);
    const done = await vscode.workspace.applyEdit(wsEdit);   // Ctrl+Z 可撤销
    if (!done) throw new Error(t('WorkspaceEdit 被拒绝', 'WorkspaceEdit was rejected'));
    if (!(await document.save())) throw new Error(t('源文件保存失败，未重新加载连线图', 'Failed to save source file; diagram was not reloaded'));
    outCh.appendLine(`[bd][apply] .${msg.port}(${edit.oldExpr}) -> (${msg.newSignal}) @ ${basename(def.file)}:${instLine}`);
    await vscode.commands.executeCommand('vivadoProjectExplorer.updateSaved', [def.file]);
  } catch (e) {
    outCh.appendLine('[bd][error] rewire: ' + e.message);
    if (panel) panel.webview.postMessage({ type: 'error', message: e.message });  // B8 error/ack
    vscode.window.showErrorMessage(t('回写失败：', 'Could not write changes: ') + e.message);
  }
}

function getHtml(webview, mediaDir) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const scriptUri = webview.asWebviewUri(vscode.Uri.file(path.join(mediaDir, 'main.js')));
  const wireStyleUri = webview.asWebviewUri(vscode.Uri.file(path.join(mediaDir, 'wireStyle.js')));
  const protocolUri = webview.asWebviewUri(vscode.Uri.file(path.join(mediaDir, 'sceneProtocol.js')));
  const citationFile = path.join(mediaDir, 'evidenceCitation.js');
  const citationUri = webview.asWebviewUri(vscode.Uri.file(citationFile));
  const language = isChinese() ? 'zh-CN' : 'en';
  const translations = JSON.stringify(webviewTranslations()).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="${language}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  html,body{margin:0;height:100%;overflow:hidden;background:#ffffff;color:#243a4d;
    font-family:Consolas,'Courier New',monospace;}
  body{display:flex;flex-direction:column;}
  #bar{height:34px;min-height:34px;max-height:34px;box-sizing:border-box;display:flex;flex-wrap:nowrap;align-items:center;
    gap:6px 10px;padding:4px 10px;flex:0 0 auto;overflow:hidden;
    background:#f2f5f8;border-bottom:1px solid #d0dce8;font-size:12px;line-height:1.35;}
  #bar button{background:#2c6ea5;color:#fff;border:none;border-radius:2px;padding:4px 10px;
    cursor:pointer;white-space:nowrap;flex:0 0 auto;line-height:1.25;}
  #bar button.on{background:#17915a;}
  #bar button:disabled{background:#b8c8d8;cursor:default;}
  #btnBus[aria-pressed="true"]{background:#245b89;}
  #cvWrap{position:relative;flex:1 1 auto;min-height:0;width:100%;overflow:hidden;}
  #cv{display:block;width:100%;height:100%;cursor:default;}
  #cvOverlay{display:block;position:absolute;inset:0;width:100%;height:100%;pointer-events:none;}
  #bar #path{color:#2c6ea5;cursor:pointer;padding:2px 6px;border-radius:3px;white-space:nowrap;
    flex:0 1 auto;max-width:45%;overflow:hidden;text-overflow:ellipsis;}
  #bar #path:hover{background:#dceaf7;}
  #status{color:#6b7f92;flex:1 1 0;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
  #hint{color:#9aa8b5;margin-left:auto;min-width:0;flex:0 1 auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
  #analysisCard{position:fixed;left:0;top:0;display:none;z-index:50;contain:layout style;width:min(460px,60vw);max-height:65vh;overflow:auto;pointer-events:auto;
    padding:10px 12px;background:#fff;border:1px solid #1a6fe8;border-radius:4px;
    box-shadow:0 2px 8px rgba(20,50,80,.15);font:12px/1.45 system-ui,sans-serif;color:#243a4d;white-space:normal;overflow-wrap:break-word;}
  #analysisCard .analysis-title{font-weight:700;color:#1f3b57;margin-bottom:6px;}
  #analysisCard .analysis-summary{margin:0 0 8px;color:#243a4d;}
  #analysisCard .analysis-warning{color:#9b5b00;font-weight:600;}
  #analysisCard .analysis-fact{display:block;color:#536f87;margin:4px 0;}
  #analysisCard .analysis-citation{color:#1a6fe8;text-decoration:underline;cursor:pointer;background:none;border:none;padding:0;font:inherit;text-align:left;}
  #analysisCard .analysis-citation:hover{color:#124ea6;}
  #analysisCard details{margin:5px 0;border-top:1px solid #e0e8f0;padding-top:5px;}
  #analysisCard summary{cursor:pointer;color:#245b89;font-weight:600;}
  #analysisCard p{margin:5px 0 2px;}
  /* 右键菜单 */
  #ctxMenu{position:fixed;display:none;z-index:100;background:#fff;border:1px solid #c5d2de;
    box-shadow:0 2px 8px rgba(0,0,0,.15);font-size:12px;min-width:160px;}
  #ctxMenu div{padding:6px 14px;cursor:pointer;color:#243a4d;}
  #ctxMenu div:hover{background:#e8f1f8;}
  #ctxMenu .sep{border-top:1px solid #e0e8f0;padding:0;margin:3px 0;cursor:default;}
  #ctxMenu div.disabled{color:#a0b0c0;cursor:default;}
  #ctxMenu div.disabled:hover{background:#fff;}
</style>
</head>
<body>
<div id="bar">
  <button id="btnBack" disabled>← ${t('返回', 'Back')}</button>
  <button id="btnBus" title="${t('总线视图：把 AXI / SV interface / SV struct 成员折成一根粗 pin + 一条粗线', 'Bus view: group AXI, SV interface, and SV struct members into a single pin and wire')}">${t('总线视图', 'Bus view')}</button>
  <button id="btnExport">${t('导出所选文件名', 'Export selected file names')}</button>
  <span id="path"></span>
  <span id="status"></span>
  <span id="hint">${t('单击pin/连线/端口=高亮同名网络 · 双击块进下级 · 滚轮缩放 · 拖拽平移 · 右键=菜单', 'Click a pin, wire, or port to highlight its net · Double-click a block to open it · Scroll to zoom · Drag to pan · Right-click for actions')}</span>
</div>
<div id="cvWrap">
  <canvas id="cv"></canvas>
  <canvas id="cvOverlay" style="pointer-events:none; position:absolute; inset:0;"></canvas>
</div>
<div id="analysisCard" role="tooltip" aria-live="polite"></div>
  <div id="ctxMenu">
    <div id="ctxOpenSource">${t('跳转模块源文件（打开定义位置）', 'Open module source (definition)')}</div>
    <div id="ctxGotoInst">${t('跳转到例化位置（打开例化处源码）', 'Go to instantiation (open source)')}</div>
    <div class="sep"></div>
    <div id="ctxTestInject">${t('测试注入（发测试消息到 AI 会话）', 'Test AI connection')}</div>
    <div id="ctxFetchIpPorts">${t('下载 IP 端口定义（AI 抓官网手册）', 'Fetch IP port definitions')}</div>
    <div id="ctxExplainModule">${t('让 AI 讲解此模块（读源码 + 工程作用）', 'Explain this module with AI')}</div>
    <div class="sep"></div>
  <div id="ctxExportSim">${t('导出到仿真（AI 生成 testbench）', 'Export to simulation (generate testbench)')}</div>
  <div id="ctxExportFiles">${t('导出所选文件名', 'Export selected file names')}</div>
  <div class="sep"></div>
  <div id="ctxClearSel">${t('取消选择', 'Clear selection')}</div>
</div>
<script nonce="${nonce}">window.airtlText=${translations};</script>
<script nonce="${nonce}" src="${protocolUri}"></script>
<script nonce="${nonce}" src="${citationUri}"></script>
<script nonce="${nonce}" src="${wireStyleUri}"></script>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

module.exports = { activate, _getHtml: getHtml, getRtlInstanceAnalysisService: () => rtlInstanceAnalysisService };
