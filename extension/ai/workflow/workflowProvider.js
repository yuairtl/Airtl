'use strict';

// Layer 4 Thin Workflow View Shell & Command Registration.
// All prompt assembly, Vivado skill staging, and AI task orchestration live in
// native `airtl-daemon` (Layer 3). This module renders the `vivadoWorkflow`
// tree view, owns workflow/AI command registrations, and forwards invocations
// directly via `ai.invoke` / `ai.cancelTask` / `ai.importLegacyCache`.

const vscode = require('vscode');
const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { t } = require('../../core/l10n');
const { resolveAnalysisStorageRoot } = require('../../core/storageRoots');
const gc = require('../../core/globalConfig');
const vivadoLocator = require('../../core/vivadoLocator');
const nativeBridge = require('../../core/native-bridge/index.js');
const {
  formatFriendlyAiError,
  isToolchainMissingError,
  isSessionBusyError,
  isCancelledError,
} = require('../../core/aiErrors');
const naming = require('./naming');

const LEGACY_MEMENTO_KEY = 'airtl.rtlInstanceAnalysis.v1';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAnalysisRecordLike(value) {
  if (!isPlainObject(value)) return false;
  return typeof value.summary === 'string'
    || Array.isArray(value.details)
    || Array.isArray(value.relations)
    || Array.isArray(value.limitations)
    || typeof value.completeness === 'string'
    || typeof value.nodeRef === 'string'
    || typeof value.overviewKey === 'string'
    || typeof value.projectKey === 'string'
    || typeof value.sourceFile === 'string'
    || Array.isArray(value.citations);
}

/**
 * Normalizes a legacy workspaceState payload into `{ schemaVersion: 2, projects }`
 * expected by `RtlAnalysisStore::ImportLegacyProjects`, preserving already-wrapped payloads.
 */
function normalizeLegacyCachePayload(legacy, fallbackProjectKey = 'default') {
  if (!isPlainObject(legacy)) return legacy;
  if (isPlainObject(legacy.projects)) return legacy;

  const projects = {};
  const ensureProject = (pk) => {
    const key = (typeof pk === 'string' && pk.trim()) ? pk.trim() : (fallbackProjectKey || 'default');
    if (!projects[key]) projects[key] = {};
    return projects[key];
  };

  for (const [k, v] of Object.entries(legacy)) {
    if (!k || !isPlainObject(v)) continue;
    if (k === '$overview') {
      for (const [ovKey, ovVal] of Object.entries(v)) {
        if (!ovKey || !isPlainObject(ovVal)) continue;
        const bucket = ensureProject(ovVal.projectKey);
        if (!isPlainObject(bucket.$overview)) bucket.$overview = {};
        bucket.$overview[ovKey] = ovVal;
      }
    } else if (isAnalysisRecordLike(v)) {
      const bucket = ensureProject(v.projectKey);
      const entryKey = (typeof v.nodeRef === 'string' && v.nodeRef) ? v.nodeRef : k;
      bucket[entryKey] = v;
    } else {
      const bucket = ensureProject(k);
      for (const [subKey, subVal] of Object.entries(v)) {
        if (!subKey || !isPlainObject(subVal)) continue;
        if (subKey === '$overview') {
          if (!isPlainObject(bucket.$overview)) bucket.$overview = {};
          Object.assign(bucket.$overview, subVal);
        } else {
          bucket[subKey] = subVal;
        }
      }
    }
  }

  return Object.keys(projects).length ? { schemaVersion: 2, projects } : legacy;
}

const FLOWS = [
  { id: 'analyzeRtl', label: t('AI 全量解析 RTL', 'AI Analyze All RTL'), labelZh: 'AI 全量解析 RTL', labelEn: 'AI Analyze All RTL', icon: '$(sparkle)', skill: 'rtl-instance-analysis' },
  { id: 'simulate', label: t('① 执行仿真', '① Run Simulation'), labelZh: '① 执行仿真', labelEn: '① Run Simulation', icon: '$(play)', skill: 'simulation' },
  { id: 'synth', label: t('② 执行综合', '② Run Synthesis'), labelZh: '② 执行综合', labelEn: '② Run Synthesis', icon: '$(sync)', skill: 'synth' },
  { id: 'impl', label: t('③ 执行实现', '③ Run Implementation'), labelZh: '③ 执行实现', labelEn: '③ Run Implementation', icon: '$(gear)', skill: 'impl' },
  { id: 'bit', label: t('④ 生成 Bit', '④ Generate Bitstream'), labelZh: '④ 生成 Bit', labelEn: '④ Generate Bitstream', icon: '$(chip)', skill: 'bit' },
];

class WorkflowNode extends vscode.TreeItem {
  constructor(flow, state) {
    const flowLabel = flow.labelZh ? t(flow.labelZh, flow.labelEn) : flow.label;
    super(flowLabel + (state.desc ? '  ' + state.desc : ''), vscode.TreeItemCollapsibleState.None);
    this.id = flow.id;
    this.flow = flow;
    this.state = state;
    this.contextValue = flow.id === 'analyzeRtl' ? 'workflowItem.analyzeRtl' : 'workflowItem';
    this.iconPath = new vscode.ThemeIcon(state.running ? 'sync~spin' : (flow.id === 'analyzeRtl' ? 'sparkle' : 'play'));
    this.tooltip = state.detailTooltip || (state.desc ? `${flowLabel} — ${state.desc}` : (flow.skill ? `Skill: ref_skill/${flow.skill}` : flowLabel));
    this.command = { command: 'vivadoWorkflow.' + flow.id, title: flowLabel };
  }
}

const DEFAULT_SKIP_DIR_RE = /^(?:\.git)$|\.(?:cache|runs|ip_user_files|hw|srcs)$/i;
const XPR_SKIP_DIR_RE = /^(?:\.git)$|\.(?:cache|runs|ip_user_files|hw|sim|srcs)$/i;

function findFirstByExt(dir, extRe, maxDepth = 4, skipDirRe = DEFAULT_SKIP_DIR_RE) {
  let hit = null;
  const walk = (d, depth) => {
    if (hit || depth > maxDepth) return;
    try {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) {
          if (skipDirRe && skipDirRe.test(f.name)) continue;
          walk(p, depth + 1);
        } else if (extRe.test(f.name)) {
          hit = p;
          return;
        }
      }
    } catch (_) {}
  };
  if (dir) walk(dir, 0);
  return hit;
}

function findVivadoBin(hostVscode = vscode) {
  let setting = '';
  try {
    const c = hostVscode.workspace.getConfiguration('vivadoProjectExplorer');
    setting = (c && c.get('vivadoPath')) || '';
  } catch (_) {}
  if (setting && String(setting).trim()) {
    const s = String(setting).trim();
    if (/vivado\.bat$/i.test(s)) return fs.existsSync(s) ? s : null;
    const e = vivadoLocator.probe(s);
    if (e) return e;
    return null;
  }
  const fromCfg = gc.getVivado('');
  if (fromCfg) return fromCfg;
  return vivadoLocator.probe('');
}

class WorkflowProvider {
  constructor(getProjDir, dshRuntime, { context, rtlAnalysisService } = {}) {
    this._getProjDir = getProjDir;
    this._dshRuntime = dshRuntime || null;
    this._context = context || null;
    const { primaryRoot, fallbackRoot } = resolveAnalysisStorageRoot(context);
    this._storageRoot = primaryRoot;
    this._fallbackStorageRoot = fallbackRoot;
    this._inFlightInteractive = new Map();
    this._legacyImported = false;
    this._legacyImportPromise = null;
    this._rtlAnalysis = rtlAnalysisService || null;
    this._wavePath = null;
    this._activeRtlProgress = null;
    this._states = {};
    for (const f of FLOWS) this._states[f.id] = { running: false, desc: '', detailTooltip: '', result: null, lastOverviewOnly: false };
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChange.event;
    this._unsubDaemonEvents = typeof nativeBridge.onDaemonEvent === 'function'
      ? nativeBridge.onDaemonEvent(ev => {
        if (!ev || ev.event !== 'EventTaskTreeChanged') return;
        const st = this._states.analyzeRtl;
        if (!st || !st.running) return;
        const p = ev.payload || {};
        const task = (p.task && typeof p.task === 'object') ? p.task : p;
        const capId = task?.capabilityId || p?.capabilityId || '';
        const status = task?.status || p?.status || '';
        if (capId !== 'rtl.full_analysis' || (status && status !== 'running' && status !== 'executing')) return;
        const taskId = String(task?.taskId || p?.taskId || task?.id || p?.id || '').trim();
        const total = Number(task?.total ?? p?.total ?? 0);
        const completed = Number(task?.completed ?? p?.completed ?? 0);
        const rawLabel = task?.currentLabel ?? p?.currentLabel ?? '';
        const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
        const shortLabel = label === 'overview'
          ? t('总览', 'overview')
          : (label === 'overview (reused)' ? t('总览(复用)', 'overview(reused)') : label);
        let nextDesc;
        let nextTooltip;
        if (total > 0 && Number.isFinite(completed)) {
          const pct = Math.min(100, Math.max(0, Math.round((completed / total) * 100)));
          nextDesc = shortLabel ? `${completed}/${total} (${pct}%) · ${shortLabel}` : `${completed}/${total} (${pct}%)`;
          nextTooltip = t(
            `AI 全量解析 RTL 进行中：${completed}/${total} (${pct}%)${label ? ' · 当前：' + label : ''}`,
            `AI RTL Analysis running: ${completed}/${total} (${pct}%)${label ? ' · Current: ' + label : ''}`,
          );
        } else {
          nextDesc = shortLabel ? `${shortLabel}…` : t('启动中…', 'Starting…');
          nextTooltip = t(
            `AI 全量解析 RTL 进行中${label ? ' · 当前：' + label : '…'}`,
            `AI RTL Analysis running${label ? ' · Current: ' + label : '…'}`,
          );
        }
        this._activeRtlProgress?.reportStep?.(completed, total, shortLabel, taskId);
        if (!this._activeRtlProgress?.isCancelRequested?.() && (st.desc !== nextDesc || st.detailTooltip !== nextTooltip)) {
          st.desc = nextDesc;
          st.detailTooltip = nextTooltip;
          this.refresh();
        }
      })
      : null;
  }

  refresh() { this._onDidChange.fire(); }
  getTreeItem(node) { return node; }
  getParent() { return null; }
  stateOf(id) { return this._states[id]; }
  getWavePath() { return this._wavePath; }
  getAnalyzeRtlNode() {
    const flow = FLOWS.find(f => f.id === 'analyzeRtl');
    return flow ? new WorkflowNode(flow, this._states.analyzeRtl) : null;
  }
  getChildren(element) {
    if (element) return [];
    return FLOWS.filter(f => f.id !== 'analyzeRtl').map(f => new WorkflowNode(f, this._states[f.id]));
  }

  dispose() {
    this._activeRtlProgress = null;
    try { this._unsubDaemonEvents?.(); } catch (_) {}
    this._unsubDaemonEvents = null;
    this._onDidChange?.dispose?.();
  }

  _resolveLegacyFallbackProjectKey() {
    const dshKey = this._dshRuntime?.getProjectContext?.()?.key;
    if (typeof dshKey === 'string' && dshKey.trim()) return dshKey.trim();
    try {
      const state = require('../../core/designSession').read();
      const srcKey = state?.proj?.srcKey;
      if (typeof srcKey === 'string' && srcKey.trim()) return srcKey.trim();
    } catch (_) {}
    const projDir = this._getProjDir?.();
    if (typeof projDir === 'string' && projDir.trim()) return projDir.trim();
    return 'default';
  }

  async maybeImportLegacyCache() {
    if (this._legacyImported || !this._storageRoot || !this._context?.workspaceState?.get) return;
    if (this._legacyImportPromise) return this._legacyImportPromise;
    const legacy = this._context.workspaceState.get(LEGACY_MEMENTO_KEY);
    if (!legacy || typeof legacy !== 'object' || Object.keys(legacy).length === 0) {
      this._legacyImported = true;
      return;
    }
    if (typeof nativeBridge.daemonRpcAsync !== 'function') return;
    const payload = normalizeLegacyCachePayload(legacy, this._resolveLegacyFallbackProjectKey());
    const op = (async () => {
      try {
        const res = await nativeBridge.daemonRpcAsync('ai.importLegacyCache', this._storageRoot, JSON.stringify(payload));
        if (res && res.ok === false) return;
        this._legacyImported = true;
      } catch (_) {
        /* best-effort legacy cache migration; retry on next call if daemon was unavailable */
      } finally {
        if (this._legacyImportPromise === op) this._legacyImportPromise = null;
      }
    })();
    this._legacyImportPromise = op;
    return op;
  }

  _getSelectedSessionId() {
    const sid = this._dshRuntime?.getSelectedSessionId?.();
    return typeof sid === 'string' ? sid.trim() : '';
  }

  _beginInteractiveTurn(label) {
    return this._dshRuntime?.beginInteractiveTurn?.(label) || null;
  }

  _endInteractiveTurn(token) {
    if (!token) return;
    if (typeof token === 'function') {
      try { token(); } catch (_) {}
      return;
    }
    this._dshRuntime?.endInteractiveTurn?.(token);
  }

  async _prepareVisibleDshPanel({ abortIfToolchainMissing = false } = {}) {
    if (!this._dshRuntime) return '';
    let panelRes = null;
    try {
      if (typeof this._dshRuntime.openPanel === 'function') {
        panelRes = await this._dshRuntime.openPanel({ autoSelectLatest: true });
      }
    } catch (_) { /* best-effort panel open; still let capability dispatch run */ }
    if (
      abortIfToolchainMissing &&
      panelRes &&
      typeof panelRes === 'object' &&
      (panelRes.toolchainMissing === true || (panelRes.status === 'disconnected' && isToolchainMissingError(panelRes)))
    ) {
      const err = new Error(panelRes.error || 'AIRTL_TOOLCHAIN_MISSING');
      err.code = 'AIRTL_TOOLCHAIN_MISSING';
      err.toolchainMissing = true;
      err.alreadyPrompted = true;
      throw err;
    }
    return this._getSelectedSessionId();
  }

  _syncDshPanelSession(sessionId) {
    if (!sessionId || typeof this._dshRuntime?.openPanel !== 'function') return;
    void this._dshRuntime.openPanel({ sessionId, reveal: false }).catch(() => {});
  }

  async _invokeCapability(capabilityId, locator = {}) {
    const locale = String(vscode.env?.language || 'en');
    const res = await nativeBridge.daemonRpcAsync('ai.invoke', capabilityId, {
      targetKind: locator.targetKind || 'project',
      nodeRef: locator.nodeRef || '',
      filePath: locator.filePath || '',
      locale,
      optionsJson: JSON.stringify(locator.options || {}),
    });
    if (res && res.ok === false) {
      const err = new Error(res.error || `AI capability ${capabilityId} failed`);
      if (res.code || res.errorCode) err.code = res.code || res.errorCode;
      if (res.status) err.status = res.status;
      if (res.busy || res.code === 'AIRTL_ERR_SESSION_BUSY') err.busy = true;
      if (res.cancelled || res.status === 'cancelled' || res.code === 'AIRTL_ERR_CANCELLED') err.cancelled = true;
      throw err;
    }
    return res || { ok: true };
  }

  cancelTask(taskId) {
    return nativeBridge.daemonRpcAsync('ai.cancelTask', String(taskId || ''));
  }

  async run(flowId) {
    const flow = FLOWS.find(f => f.id === flowId);
    if (!flow) return;
    if (flowId === 'analyzeRtl') return this.runRtlAnalysis();
    const st = this._states[flowId];
    if (st.running) return;
    const projDir = this._getProjDir?.();
    let activeState = null;
    try { activeState = require('../../core/designSession').read(); } catch (_) {}
    const xpr = (activeState?.source?.mode === 'xpr' && activeState.source.path)
      ? activeState.source.path
      : findFirstByExt(projDir, /\.xpr$/i, 2, XPR_SKIP_DIR_RE);
    if (!projDir || !xpr) {
      const msg = !activeState?.source
        ? t('请先在「工程选择」视图中选择 .xpr 工程文件', 'Please select an .xpr project file in Project Selection first')
        : t('当前为纯源码/Tcl 工程，Vivado 流程需要 .xpr 工程文件', 'Current project uses source/Tcl mode; Vivado flows require an .xpr project file');
      vscode.window.showErrorMessage(msg);
      return;
    }
    st.running = true;
    st.desc = t('执行中…', 'Running…');
    this.refresh();
    const lockToken = this._beginInteractiveTurn(`workflow.vivado_flow:${flowId}`);
    try {
      const sessionId = await this._prepareVisibleDshPanel({ abortIfToolchainMissing: true });
      const res = await this._invokeCapability('workflow.vivado_flow', {
        targetKind: 'project',
        filePath: xpr,
        options: { flow: flowId, flowId, projectDir: projDir, xpr, ...(sessionId ? { sessionId } : {}) },
      });
      const resSid = res?.sessionId || res?.result?.sessionId || '';
      if (resSid && resSid !== sessionId) this._syncDshPanelSession(resSid);
      st.running = false;
      st.desc = t('✅ 已交给 AI', '✅ Sent to AI');
      st.result = res;
      if (flowId === 'simulate') this._wavePath = findFirstByExt(projDir, /\.(wdb|vcd)$/i, 6);
    } catch (e) {
      st.running = false;
      const friendlyErr = formatFriendlyAiError(e, vscode.env?.language);
      if (isToolchainMissingError(e)) {
        st.desc = t('⚠️ 需安装环境包', '⚠️ Toolchain required');
        st.result = { error: friendlyErr, toolchainMissing: true };
        if (!e?.alreadyPrompted) {
          if (typeof this._dshRuntime?.promptToolchainMissing === 'function') {
            void this._dshRuntime.promptToolchainMissing(e);
          } else {
            const flowLabel = flow.labelZh ? t(flow.labelZh, flow.labelEn) : flow.label;
            vscode.window.showErrorMessage(flowLabel + t(' 失败: ', ' failed: ') + friendlyErr);
          }
        }
      } else {
        st.desc = t('❌ 失败', '❌ Failed');
        st.result = { error: friendlyErr };
        const flowLabel = flow.labelZh ? t(flow.labelZh, flow.labelEn) : flow.label;
        vscode.window.showErrorMessage(flowLabel + t(' 失败: ', ' failed: ') + friendlyErr);
      }
    } finally {
      this._endInteractiveTurn(lockToken);
    }
    this.refresh();
  }

  async _runRtlAnalysis({ reuseFresh = true, onlyRefs = null } = {}) {
    const st = this._states.analyzeRtl;
    if (st.running) return;
    st.running = true;
    st.desc = t('启动中…', 'Starting…');
    st.detailTooltip = t(
      'AI 全量解析 RTL 正在连接 DSH 并准备工程快照…',
      'AI RTL Analysis: Connecting DSH & preparing RTL snapshot…',
    );
    this.refresh();

    let cancelRequested = false;
    try {
      await this.maybeImportLegacyCache();
      let res;
      if (this._rtlAnalysis?.analyzeProject) {
        res = await this._rtlAnalysis.analyzeProject({ reuseFresh, onlyRefs });
      } else {
        const executeDaemonRtlAnalysis = async (progress = null, cancellationToken = null) => {
          let activeTaskId = '';
          let cancelDispatchedFor = '';
          let reportedPct = 0;
          let cancelSub = null;

          const requestCancel = () => {
            if (!cancelRequested) {
              cancelRequested = true;
              st.desc = t('正在取消…', 'Cancelling…');
              st.detailTooltip = t('正在取消 AI 全量解析 RTL…', 'Cancelling AI RTL Analysis…');
              this.refresh();
            }
            if (activeTaskId && cancelDispatchedFor !== activeTaskId) {
              cancelDispatchedFor = activeTaskId;
              void Promise.resolve(this.cancelTask(activeTaskId)).catch(() => {});
            }
          };

          this._activeRtlProgress = {
            isCancelRequested: () => cancelRequested,
            reportStep: (completed, total, shortLabel, taskId) => {
              if (taskId) activeTaskId = taskId;
              if (cancelRequested) {
                if (activeTaskId && cancelDispatchedFor !== activeTaskId) {
                  cancelDispatchedFor = activeTaskId;
                  void Promise.resolve(this.cancelTask(activeTaskId)).catch(() => {});
                }
                return;
              }
              const hasSteps = total > 0 && Number.isFinite(completed);
              const pct = hasSteps ? Math.min(100, Math.max(0, Math.round((completed / total) * 100))) : 0;
              const inc = Math.max(0, pct - reportedPct);
              reportedPct += inc;
              const message = hasSteps
                ? (shortLabel ? `${completed}/${total} (${pct}%) · ${shortLabel}` : `${completed}/${total} (${pct}%)`)
                : (shortLabel ? `${shortLabel}…` : t('启动中…', 'Starting…'));
              progress?.report?.({ ...(inc > 0 ? { increment: inc } : {}), message });
            },
          };

          if (cancellationToken?.isCancellationRequested) {
            requestCancel();
          }
          cancelSub = cancellationToken?.onCancellationRequested?.(() => {
            requestCancel();
          });

          try {
            progress?.report?.({
              message: t('正在连接 DSH 并准备工程快照…', 'Connecting DSH & preparing RTL snapshot…'),
            });
            if (cancelRequested) return { ok: false, cancelled: true, status: 'cancelled' };

            let activeState = null;
            try { activeState = require('../../core/designSession').read(); } catch (_) {}
            if (typeof this._dshRuntime?.ensureProjectEpochPublished === 'function') {
              await this._dshRuntime.ensureProjectEpochPublished(activeState);
            } else if (activeState && !this._dshRuntime?.getProjectContext?.() && typeof this._dshRuntime?.setProjectContext === 'function') {
              this._dshRuntime.setProjectContext(activeState);
            }
            if (cancelRequested) return { ok: false, cancelled: true, status: 'cancelled' };

            if (typeof this._dshRuntime?.connect === 'function') {
              const connState = await this._dshRuntime.connect({ interactive: true });
              if (connState && typeof connState.status === 'string' && connState.status !== 'connected' && connState.status !== 'disabled') {
                const connErr = new Error(connState.error || 'DSH Host is not connected');
                if (connState.toolchainMissing === true || isToolchainMissingError(connState)) {
                  connErr.code = 'AIRTL_TOOLCHAIN_MISSING';
                  connErr.toolchainMissing = true;
                  connErr.alreadyPrompted = true;
                }
                throw connErr;
              }
            }
            if (cancelRequested) return { ok: false, cancelled: true, status: 'cancelled' };

            const archLocked = Boolean(this._dshRuntime?.isArchLockActive?.());
            const preferVisibleSession = !archLocked;
            let sessionId = '';
            const lockToken = preferVisibleSession ? this._beginInteractiveTurn('rtl.full_analysis') : null;
            try {
              if (preferVisibleSession) {
                sessionId = await this._prepareVisibleDshPanel();
              }
              if (cancelRequested) return { ok: false, cancelled: true, status: 'cancelled' };

              return await this._invokeCapability('rtl.full_analysis', {
                targetKind: 'project',
                options: {
                  reuseFresh,
                  onlyRefs,
                  preferVisibleSession,
                  separatePhaseSessions: false,
                  ...(preferVisibleSession && sessionId ? { sessionId } : {}),
                  projectDir: this._getProjDir?.() || '',
                  storageRoot: this._storageRoot || '',
                  ...(this._fallbackStorageRoot ? { fallbackStorageRoot: this._fallbackStorageRoot } : {}),
                },
              });
            } finally {
              this._endInteractiveTurn(lockToken);
            }
          } finally {
            try { cancelSub?.dispose?.(); } catch (_) {}
            this._activeRtlProgress = null;
          }
        };

        if (typeof vscode.window?.withProgress === 'function') {
          const location = vscode.ProgressLocation?.Notification ?? 15;
          res = await vscode.window.withProgress(
            {
              location,
              title: t('AI 全量解析 RTL', 'AI Analyze All RTL'),
              cancellable: true,
            },
            (progress, cancellationToken) => executeDaemonRtlAnalysis(progress, cancellationToken),
          );
        } else {
          res = await executeDaemonRtlAnalysis(null, null);
        }
      }

      const resCancelled = Boolean(
        cancelRequested
        || res?.cancelled === true
        || res?.status === 'cancelled'
        || res?.result?.cancelled === true
        || res?.result?.status === 'cancelled'
      );
      st.running = false;
      st.detailTooltip = '';
      if (resCancelled) {
        st.desc = t('⏹ 已取消', '⏹ Cancelled');
        st.result = { cancelled: true };
      } else {
        const failedCount = Number(res?.result?.failed ?? res?.failed ?? 0);
        st.desc = failedCount > 0
          ? t(`⚠️ 完成（${failedCount} 项失败）`, `⚠️ Done (${failedCount} failed)`)
          : t('✅ 已完成', '✅ Done');
        st.result = res;
      }
    } catch (e) {
      const isCancelledErr = Boolean(cancelRequested || isCancelledError(e));
      st.running = false;
      st.detailTooltip = '';
      if (isCancelledErr) {
        st.desc = t('⏹ 已取消', '⏹ Cancelled');
        st.result = { cancelled: true };
      } else if (isToolchainMissingError(e)) {
        const friendlyErr = formatFriendlyAiError(e, vscode.env?.language);
        st.desc = t('⚠️ 需安装环境包', '⚠️ Toolchain required');
        st.result = { error: friendlyErr, toolchainMissing: true };
        if (!e?.alreadyPrompted) {
          if (typeof this._dshRuntime?.promptToolchainMissing === 'function') {
            void this._dshRuntime.promptToolchainMissing(e);
          } else {
            vscode.window.showErrorMessage(t('RTL 分析失败: ', 'RTL analysis failed: ') + friendlyErr);
          }
        }
      } else {
        st.desc = t('❌ 失败', '❌ Failed');
        const friendlyErr = formatFriendlyAiError(e, vscode.env?.language);
        st.result = { error: friendlyErr };
        vscode.window.showErrorMessage(t('RTL 分析失败: ', 'RTL analysis failed: ') + friendlyErr);
      }
    }
    this.refresh();
  }

  runRtlAnalysis() { return this._runRtlAnalysis({ reuseFresh: true }); }
  reanalyzeAllRtl() { return this._runRtlAnalysis({ reuseFresh: false }); }
  retryFailedRtlAnalysis() {
    const items = this._states.analyzeRtl.result?.result?.items || this._states.analyzeRtl.result?.items || [];
    const failed = (Array.isArray(items) ? items : [])
      .filter(item => item?.status === 'failed' && item.analysisRef)
      .map(item => item.analysisRef);
    return this._runRtlAnalysis({ reuseFresh: true, onlyRefs: failed.length ? failed : null });
  }

  _focusDshPanelBestEffort() {
    if (typeof this._dshRuntime?.openPanel === 'function') {
      void Promise.resolve(this._dshRuntime.openPanel({ autoSelectLatest: true })).catch(() => {});
    }
  }

  _notifyBusyVisibleMain() {
    const msg = formatFriendlyAiError(
      { code: 'AIRTL_ERR_SESSION_BUSY', message: 'Visible main DSH session is busy' },
      vscode.env?.language,
    );
    if (typeof vscode.window?.showWarningMessage === 'function') {
      void vscode.window.showWarningMessage(msg);
    } else if (typeof vscode.window?.showInformationMessage === 'function') {
      void vscode.window.showInformationMessage(msg);
    }
    this._focusDshPanelBestEffort();
    return { ok: false, busy: true, skipped: true, error: msg, message: msg };
  }

  _runSingleFlightInteractive(capabilityId, targetKey, taskFn) {
    const dedupeKey = `${capabilityId}::${String(targetKey || '')}`;
    const existing = this._inFlightInteractive.get(dedupeKey);
    if (existing) {
      this._focusDshPanelBestEffort();
      return existing;
    }
    if (this._inFlightInteractive.size > 0) {
      return Promise.resolve(this._notifyBusyVisibleMain());
    }
    const lockToken = this._beginInteractiveTurn(capabilityId);
    const op = (async () => {
      try {
        return await taskFn();
      } catch (err) {
        if (isSessionBusyError(err)) {
          return this._notifyBusyVisibleMain();
        }
        if (isToolchainMissingError(err) && !err?.alreadyPrompted && typeof this._dshRuntime?.promptToolchainMissing === 'function') {
          void this._dshRuntime.promptToolchainMissing(err);
          err.alreadyPrompted = true;
        }
        const rawMsg = String(err?.message || err || '');
        const friendly = formatFriendlyAiError(err, vscode.env?.language);
        if (friendly !== rawMsg) {
          const wrapped = new Error(friendly);
          if (err?.code) wrapped.code = err.code;
          if (err?.toolchainMissing) wrapped.toolchainMissing = true;
          if (err?.alreadyPrompted) wrapped.alreadyPrompted = true;
          throw wrapped;
        }
        throw err;
      } finally {
        this._endInteractiveTurn(lockToken);
        if (this._inFlightInteractive.get(dedupeKey) === op) {
          this._inFlightInteractive.delete(dedupeKey);
        }
      }
    })();
    this._inFlightInteractive.set(dedupeKey, op);
    return op;
  }

  async explainModule(moduleName, srcFile, ctx = {}) {
    const targetKey = ctx?.analysisRef || ctx?.objectId || moduleName || srcFile || '';
    return this._runSingleFlightInteractive('rtl.explain_module', targetKey, async () => {
      const sessionId = await this._prepareVisibleDshPanel({ abortIfToolchainMissing: true });
      const res = await this._invokeCapability('rtl.explain_module', {
        targetKind: 'module',
        nodeRef: ctx?.analysisRef || moduleName || '',
        filePath: srcFile || '',
        options: { moduleName, ...ctx, ...(sessionId ? { sessionId } : {}) },
      });
      const resSid = res?.sessionId || res?.result?.sessionId || '';
      if (resSid && resSid !== sessionId) this._syncDshPanelSession(resSid);
      return res;
    });
  }

  async exportToSim(opts = {}) {
    const targetKey = opts?.stubPath || opts?.simDir || this._getProjDir?.() || 'project';
    return this._runSingleFlightInteractive('workflow.export_to_sim', targetKey, async () => {
      const sessionId = await this._prepareVisibleDshPanel({ abortIfToolchainMissing: true });
      const res = await this._invokeCapability('workflow.export_to_sim', {
        targetKind: 'project',
        filePath: opts.simDir || this._getProjDir?.() || '',
        options: { ...opts, ...(sessionId ? { sessionId } : {}) },
      });
      const resSid = res?.sessionId || res?.result?.sessionId || '';
      if (resSid && resSid !== sessionId) this._syncDshPanelSession(resSid);
      return res;
    });
  }

  async fetchIpPorts(ipType) {
    const targetKey = String(ipType || '');
    return this._runSingleFlightInteractive('workflow.ip_port_fetch', targetKey, async () => {
      const sessionId = await this._prepareVisibleDshPanel({ abortIfToolchainMissing: true });
      const res = await this._invokeCapability('workflow.ip_port_fetch', {
        targetKind: 'ip',
        nodeRef: String(ipType || ''),
        options: { ipType: String(ipType || ''), projectDir: this._getProjDir?.() || '', ...(sessionId ? { sessionId } : {}) },
      });
      const resSid = res?.sessionId || res?.result?.sessionId || '';
      if (resSid && resSid !== sessionId) this._syncDshPanelSession(resSid);
      return res;
    });
  }
}

function registerWorkflow({ context, vscode: hostVscode = vscode, dshRuntime = null, output = null } = {}) {
  const out = output || { appendLine() {} };
  const workflowProvider = new WorkflowProvider(
    () => {
      const w = hostVscode.workspace?.workspaceFolders;
      if (w && w.length) return w[0].uri.fsPath;
      return null;
    },
    dshRuntime,
    { context },
  );

  // Trigger best-effort one-shot legacy cache migration on startup.
  void workflowProvider.maybeImportLegacyCache().catch(() => {});

  const workflowView = hostVscode.window.createTreeView('vivadoWorkflow', { treeDataProvider: workflowProvider });
  context.subscriptions.push(workflowView, workflowProvider);

  for (const f of FLOWS) {
    context.subscriptions.push(
      hostVscode.commands.registerCommand('vivadoWorkflow.' + f.id, () => workflowProvider.run(f.id))
    );
  }
  context.subscriptions.push(
    hostVscode.commands.registerCommand('vivadoWorkflow.retryFailedRtlAnalysis', () => workflowProvider.retryFailedRtlAnalysis()),
    hostVscode.commands.registerCommand('vivadoWorkflow.reanalyzeAllRtl', () => workflowProvider.reanalyzeAllRtl()),
    hostVscode.commands.registerCommand('vivadoWorkflow.openWaveform', () => {
      const wp = workflowProvider.getWavePath();
      if (wp && fs.existsSync(wp)) {
        if (/\.wdb$/i.test(wp)) {
          const vivado = findVivadoBin(hostVscode);
          if (vivado) {
            const args = ['-mode', 'gui', wp];
            const spawnOpts = { cwd: path.dirname(wp), windowsHide: false };
            const onExecDone = (err) => {
              if (!err) return;
              out.appendLine('[openWaveform] ' + String(err.stack || err.message || err));
              hostVscode.window.showErrorMessage?.(t('用 Vivado 打开波形失败: ', 'Failed to open waveform in Vivado: ') + (err.message || err));
            };
            if (process.platform === 'win32' && /\.(?:bat|cmd)$/i.test(vivado)) {
              execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'call', vivado, ...args], spawnOpts, onExecDone);
            } else {
              execFile(vivado, args, spawnOpts, onExecDone);
            }
            hostVscode.window.showInformationMessage(t('正在用 Vivado 打开波形: ', 'Opening waveform in Vivado: ') + path.basename(wp));
          } else {
            hostVscode.window.showInformationMessage(t('未找到 Vivado，无法打开 .wdb（请手动用 Vivado 打开）', 'Vivado was not found. Open this .wdb file in Vivado manually.'));
          }
        } else {
          hostVscode.commands.executeCommand('vscode.open', hostVscode.Uri.file(wp));
        }
      } else {
        hostVscode.window.showInformationMessage(t('暂无波形文件（先执行仿真）', 'No waveform file found. Run a simulation first.'));
      }
    }),
    hostVscode.commands.registerCommand('vivadoProjectExplorer.explainModule', (node) => {
      if (!node) return;
      const cell = node.cell || node;
      const moduleName = node.moduleName || cell.module || node.module;
      const srcFile = (node.cell && node.cell.file) || cell.file;
      if (!moduleName) { hostVscode.window.showErrorMessage(t('无法获取模块名', 'Could not determine module name')); return; }
      const objectId = node.objectId || (node.cell && (node.cell.path || node.cell.id)) || node.path || node.id ||
        `${cell.module || moduleName}#${cell.instanceFile || ''}#${cell.instanceLine || 0}`;
      return Promise.resolve(workflowProvider.explainModule(moduleName, srcFile, { objectId })).catch(e => {
        out.appendLine('[explainModule] 异常: ' + (e && e.stack || e));
        if (!e?.alreadyPrompted) {
          hostVscode.window.showErrorMessage(t('讲解模块异常: ', 'Module explanation error: ') + (e && e.message || e));
        }
      });
    }),
    hostVscode.commands.registerCommand('vivadoWorkflow.fetchIpPorts', (ipType) => {
      return Promise.resolve(workflowProvider.fetchIpPorts(ipType)).catch(e => {
        out.appendLine('[fetchIpPorts] 异常: ' + (e && e.stack || e));
        if (!e?.alreadyPrompted) {
          hostVscode.window.showErrorMessage(t('下载 IP 端口定义异常: ', 'IP port definition fetch error: ') + (e && e.message || e));
        }
      });
    }),
    hostVscode.commands.registerCommand('vivadoWorkflow.exportToSim', ({ workspaceDir, sub, stub } = {}) => {
      const step = (m) => out.appendLine('[exportToSim] ' + m);
      if (!workspaceDir || !sub || typeof stub !== 'string') return;
      const { stubPath, base, ts, tbDir, simDir } = naming.tbOutputPath(workspaceDir, sub);
      fs.writeFileSync(stubPath, stub, 'utf8');
      step('骨架已写入: ' + stubPath + '（基础名=' + base + ' 时间戳=' + ts + '；tb 目录=' + tbDir + ' sims 目录=' + simDir + '）');
      const srcList = (sub.blocks || []).map(b => '- ' + b.inst + ' (' + b.type + ')' +
        (b.file ? ' → ' + b.file : ' → ' + t('[原语/无本地源码]', '[primitive / no local source]'))).join('\n');
      hostVscode.commands.executeCommand('vscode.open', hostVscode.Uri.file(stubPath));
      return Promise.resolve(workflowProvider.exportToSim({ projDir: workspaceDir, stubPath, tbDir, simDir, srcList }))
        .then(res => {
          if (res && res.ok) {
            step('注入成功: 会话=' + res.sessionId);
            hostVscode.window.showInformationMessage(t('已交给 AI 生成仿真方案（会话 ', 'Asked AI to generate a simulation plan (session ') + `${String(res.sessionId || '').slice(0, 12)}${t('…）。骨架文件：', '…). Testbench skeleton: ')}${stubPath}`);
          }
          return res;
        })
        .catch(e => {
          step('注入异常: ' + (e && e.stack || e));
          if (!e?.alreadyPrompted) {
            hostVscode.window.showErrorMessage(t('导出到仿真异常: ', 'Export to simulation error: ') + (e && e.message || e));
          }
        });
    }),
    hostVscode.commands.registerCommand('vivadoWorkflow.testInject', async (workspaceDir) => {
      const step = (m) => out.appendLine('[testInject] ' + m);
      step('开始诊断注入链路…');
      const dir = workspaceDir || (hostVscode.workspace?.workspaceFolders?.[0]?.uri?.fsPath || '');
      if (!dir) { hostVscode.window.showErrorMessage(t('[1/4] 失败：无工作区', '[1/4] Failed: no workspace')); return; }
      step('[1/4] 工作区: ' + dir);
      try {
        const res = await dshRuntime.testConnection(dir, { interactive: true });
        if (!res.ok) {
          if (res.toolchainMissing || isToolchainMissingError(res.error) || isToolchainMissingError(res)) {
            step('失败: ' + (res.error || 'AIRTL_TOOLCHAIN_MISSING'));
            if (!res.toolchainMissing && typeof dshRuntime?.promptToolchainMissing === 'function') {
              void dshRuntime.promptToolchainMissing(res);
            }
            return;
          }
          throw new Error(res.error || 'AI injection failed');
        }
        const tool = res.backend || res.tool || dshRuntime.selectedId();
        step('[2/4] 后端: ' + tool);
        step('[3/4] 注入 accepted: 会话=' + (res.sessionId || '(由后端恢复)') + ' 状态=' + res.status);
        step('[4/4] 完成 ✓');
        hostVscode.window.showInformationMessage(
          t('测试注入成功 ✓\n后端: ', 'Test injection succeeded ✓\nBackend: ') + tool +
          t('\n会话: ', '\nSession: ') + String(res.sessionId || '').slice(0, 16) + '… ('
          + (res.status || 'accepted') + t(')\n请查看对应 AI 会话', ')\nCheck the bound AI session'));
      } catch (e) {
        step('失败: ' + e.message);
        if (isToolchainMissingError(e)) {
          if (!e?.alreadyPrompted && typeof dshRuntime?.promptToolchainMissing === 'function') {
            void dshRuntime.promptToolchainMissing(e);
          } else if (!e?.alreadyPrompted) {
            hostVscode.window.showErrorMessage(t('测试注入失败: ', 'Test injection failed: ') + e.message);
          }
          return;
        }
        hostVscode.window.showErrorMessage(t('测试注入失败: ', 'Test injection failed: ') + e.message + ' ' + t('（详见 Output → Vivado Project Explorer [testInject] 日志）', '(see Output → Vivado Project Explorer [testInject] for details)'));
      }
    }),
  );

  return workflowProvider;
}

module.exports = { WorkflowProvider, FLOWS, registerWorkflow, findVivadoBin, findFirstByExt, DEFAULT_SKIP_DIR_RE, XPR_SKIP_DIR_RE };
