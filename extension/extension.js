// Author: Airtl yu

// Contact: yuairtl@outlook.com
'use strict';
// extension.js — Airtl Project Explorer 主入口（纯磁盘模式，不依赖 Vivado）
// 数据来源：原生 airtl-daemon 解析 .xpr / Tcl / HDL 源码并构建模块例化层次树。

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { t } = require('./core/l10n');
const analysisContext = require('./core/analysisContext');
const { pathKey } = require('./core/pathKey');
const { isToolchainMissingError } = require('./core/aiErrors');

// 树视图与 BD 面板共用同一个长驻原生 C++ handle（gp.loadGraph / airtl.graphHierarchy）。
const gp = require('./rtl-view/bd-layout-routing/graphProvider');
const airtl = require('./core/native-bridge/index.js');
const ps = require('./rtl-view/source-tree/projectSource');
const { moduleIconId, isGeneratedHdlPath, moduleKindTag } = require('./rtl-view/source-tree/iconRules');
const { SystemVerilogLanguageService } = require('./hdl/sv/svLanguageService');
const { createProviders: createSvLanguageProviders } = require('./hdl/sv/svLanguageFeatures');
// VHDL is a peer language front end (an Airtl-owned C/C++ worker), never routed
// through Slang. These services stay inert until a VHDL document or project is
// present, so the SystemVerilog path is unchanged.
const { createHdlAnalysisContext, editorContext, resolveEditorTarget } = require('./hdl/common/analysisContext');
const { VhdlFrontendClient } = require('./hdl/vhdl/vhdlFrontendClient');
const { HdlAnalysisCoordinator } = require('./hdl/common/analysisCoordinator');
const { VhdlLanguageService } = require('./hdl/vhdl/vhdlLanguageService');
const { createProviders: createVhdlLanguageProviders } = require('./hdl/vhdl/vhdlLanguageFeatures');

function basename(p) {
  if (!p) return '';
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i >= 0 ? p.slice(i + 1) : p;
}

// 判定「Vivado 生成物」路径 & 模块图标规则统一在 iconRules.js（与 BD 设计树共用，保证两棵树图标一致）。

// 节点唯一 key（与 onOpenInstance 里的判定保持一致）
function nodeKeyOf(cell) {
  return cell.path || ((cell.module || '') + '#' + (cell.instanceFile || '') + '#' + (cell.instanceLine || 0));
}

// ---------- 工程来源（xpr / tcl / 源文件 三模式，实现在 projectSource.js） ----------
// 交互全在界面：默认三模式一次全扫 → 归类展示 → 用户选显示哪一种（不依赖 settings）。
// 用户选定的来源写入工作区缓存（.vscode/vivado-project.json），后续刷新自动复用，
// 随时可再点「选择工程来源」重选。
function workspaceRoots() {
  return (vscode.workspace.workspaceFolders || []).map(w => w.uri.fsPath);
}
function workspaceRoot() { const r = workspaceRoots(); return r.length ? r[0] : null; }
function modeLabel(mode) {
  return mode === 'tcl' ? t('Tcl 脚本（IC / FPGA）', 'Tcl script (IC / FPGA)') : mode === 'source' ? t('HDL 源文件', 'HDL source file') : t('.xpr 工程', '.xpr project');
}
function modeIconId(mode) {
  return mode === 'tcl' ? 'file-code' : mode === 'source' ? 'symbol-class' : 'file';
}
function modeTag(mode) {
  return mode === 'tcl' ? '[tcl]' : mode === 'source' ? '[' + t('源文件', 'source') + ']' : '[xpr]';
}
// 同步解析当前来源（不弹窗，getChildren 显示用）：只读缓存，跨模式，校验文件仍存在。
async function resolveProjectSource() {
  const session=require('./core/designSession'),state=session.read()||await session.readReady();
  return state?.source||null;
}
// 兼容旧命令：返回当前来源文件路径（xpr / tcl / 源文件 统一）
async function resolveProjectXpr() {
  const s = await resolveProjectSource();
  return s ? s.path : null;
}
// 三模式全扫并归类（树顶部「工程来源」节点用）。返回 {xpr:[],tcl:[],source:[]}
async function scanAllSources() {
  const roots = workspaceRoots();
  if (!roots.length) return { xpr: [], tcl: [], source: [] };
  return ps.discoverAllAsync(roots, 5);
}

// ---------- 树节点 ----------
class InfoNode extends vscode.TreeItem {
  constructor(msg, id = '') {
    super(msg, vscode.TreeItemCollapsibleState.None);
    if (id) this.id = id;
    this.contextValue = 'info';
    this.iconPath = new vscode.ThemeIcon('info');
  }
}

class ErrorNode extends vscode.TreeItem {
  constructor(msg, stale = false) {
    super(stale
      ? t('刷新失败，显示上次成功结果', 'Refresh failed; showing last valid result')
      : t('Vivado 读取失败', 'Vivado load failed'), vscode.TreeItemCollapsibleState.None);
    this.id = stale ? 'airtl:src:err:stale' : 'airtl:src:err:fatal';
    this.contextValue = stale ? 'stale' : 'error';
    this.description = msg.length > 120 ? msg.slice(0, 120) + '…' : msg;
    this.tooltip = msg;
    this.iconPath = new vscode.ThemeIcon(stale ? 'warning' : 'error');
  }
}

// ---------- 独立的工程来源视图（与源码树、BD 树平级） ----------
class ProjectSourceTreeProvider {
  constructor() {
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChange.event;
    this.sources = { xpr: [], tcl: [], source: [] };
    this.currentSource = null;
  }
  refresh() { this._onDidChange.fire(); }
  setSources(all, cur) {
    this.sources = all || { xpr: [], tcl: [], source: [] };
    this.currentSource = cur || null;
    this.refresh();
  }
  getTreeItem(element) { return element; }
  async getChildren(element) {
    if (element instanceof SourceGroupNode) {
      const list = this.sources[element.mode] || [];
      const cur = this.currentSource;
      const seen = new Map();
      const nodes = list.map(candidate => {
        const baseId = `airtl:sel:item:${element.mode}:${pathKey(candidate.path || '')}`;
        const n = seen.get(baseId) || 0;
        seen.set(baseId, n + 1);
        return new SourceItemNode(
          element.mode, candidate, !!(cur && cur.mode === element.mode && cur.path && candidate.path && pathKey(cur.path) === pathKey(candidate.path)),
          n ? `${baseId}#${n}` : baseId
        );
      });
      if (element.mode === 'source' || element.mode === 'tcl') nodes.push(new SourceBrowseNode(element.mode));
      return nodes.length ? nodes : [new InfoNode(t('（未扫描到）', '(No files found)'), `airtl:sel:empty:${element.mode}`)];
    }
    return [
      new SourceCurrentNode(this.currentSource),
      ...['xpr', 'tcl', 'source'].map(mode => new SourceGroupNode(mode, (this.sources[mode] || []).length)),
    ];
  }
}

class SourceCurrentNode extends vscode.TreeItem {
  constructor(cur) {
    super(cur
      ? t('当前来源：', 'Current source: ') + modeTag(cur.mode) + ' ' + basename(cur.path)
      : t('尚未选择工程来源', 'No project source selected'), vscode.TreeItemCollapsibleState.None);
    this.id = 'airtl:sel:current';
    this.contextValue = 'sourceCurrent';
    this.iconPath = new vscode.ThemeIcon(cur ? 'check' : 'info');
    this.description = cur ? vscode.workspace.asRelativePath(cur.path) : '';
    this.tooltip = cur ? cur.path : t('选择下方的工程、Tcl 或 HDL 来源以加载工程树', 'Choose an XPR, Tcl, or HDL source below to load the project tree');
  }
}
// 类别节点：xpr 工程 (n) / Tcl 脚本 (n) / HDL 源文件 (n)
class SourceGroupNode extends vscode.TreeItem {
  constructor(mode, n) {
    super(modeLabel(mode) + '  (' + n + ')',
      n || mode === 'source' || mode === 'tcl' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    this.id = 'airtl:sel:grp:' + mode;
    this.contextValue = 'sourceGroup';
    this.mode = mode;
    this.iconPath = new vscode.ThemeIcon(modeIconId(mode));
  }
}
// 候选文件节点：点击即用该来源
class SourceItemNode extends vscode.TreeItem {
  constructor(mode, cand, isCurrent, itemId = '') {
    super(basename(cand.path), vscode.TreeItemCollapsibleState.None);
    this.id = itemId || `airtl:sel:item:${mode}:${pathKey(cand.path || '')}`;
    this.contextValue = 'sourceItem';
    this.mode = mode;
    this.cand = cand;
    this.source = { mode, path: cand.path };
    this.iconPath = new vscode.ThemeIcon(isCurrent ? 'check' : modeIconId(mode));
    this.description = (isCurrent ? t('✓ 当前   ', '✓ Current   ') : '') + vscode.workspace.asRelativePath(cand.path);
    this.tooltip = cand.path + (cand.top ? '\ntop = ' + cand.top : '')
      + (isCurrent ? '\n' + t('（当前来源）', '(current source)') : '\n' + t('点击选用此来源', 'Click to use this source'));
    this.command = { command: 'vivadoProjectExplorer.useSource', title: t('使用此来源', 'Use this source'), arguments: [{ mode, path: cand.path }] };
  }
}
// tcl / source 类别的兜底项：浏览不在工作区自动扫描范围内的脚本或 HDL 源文件
class SourceBrowseNode extends vscode.TreeItem {
  constructor(mode = 'source') {
    const isTcl = mode === 'tcl';
    super(isTcl ? t('浏览选择 Tcl 脚本…', 'Browse for a Tcl script…') : t('浏览选择源文件…', 'Browse for an HDL source…'),
      vscode.TreeItemCollapsibleState.None);
    this.id = 'airtl:sel:browse:' + mode;
    this.contextValue = 'sourceItem';
    this.iconPath = new vscode.ThemeIcon('folder-opened');
    this.tooltip = isTcl
      ? t('选择一个不在工作区扫描范围内的 Tcl 工程或综合脚本', 'Choose a Tcl project or synthesis script outside the workspace scan')
      : t('选择一个不在工作区扫描范围内的 HDL 文件作为顶层', 'Choose a top-level HDL file outside the workspace scan');
    this.command = {
      command: 'vivadoProjectExplorer.useSource',
      title: isTcl ? t('浏览 Tcl 脚本', 'Browse Tcl scripts') : t('浏览源文件', 'Browse HDL files'),
      arguments: [{ mode, browse: true }],
    };
  }
}

class ModuleNode extends vscode.TreeItem {
  // node: { module, instance, file, kind, children }  kind: 'module' | 'primitive' | 'undefined'
  // isRoot: 该节点是某棵树的顶层（Design root / 每个仿真顶层）
  // vivadoTops: Set<string> —— Vivado 明确指定的顶层（sim_1/sources_1 fileset 的 TopModule）
  constructor(node, isRoot, vivadoTops, sectionKind = 'design', itemId = '') {
    const hasChildren = node.children && node.children.length > 0;
    const label = isRoot ? node.module : node.instance;
    super(label, hasChildren ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    this.sectionKind = sectionKind || 'design';
    this.id = itemId || `airtl:src:${this.sectionKind}:${node.nodeId || node.path || nodeKeyOf(node)}`;
    this.contextValue = 'module';
    this.moduleName = node.module;
    this.instanceName = node.instance;
    this.cell = node;
    // 图标规则统一在 iconRules.js（与 BD 设计树共用，保证同一模块两棵树图标一致）：
    //   verified 顶层 / lock 原语·加密IP·黑盒 / package IP生成 / file-code 源码有下级 / symbol-class 源码叶子
    const isTop = !!(isRoot && vivadoTops && vivadoTops.has(node.module));
    this.iconPath = new vscode.ThemeIcon(node.display?.[isRoot ? (isTop ? 'top' : 'root') : 'child'] || moduleIconId({
      kind: node.kind, file: node.file, hasChildren, isRoot, isTop,
    }));
    const kindTag = node.display?.tag ?? moduleKindTag(node.kind, node.file);
    const uri = node.file ? vscode.Uri.file(node.file) : null;
    if (uri) this.resourceUri = uri;
    // 单击跳“被例化的位置”，双击跳“module 源码定义位置”（双击判定在命令处理里 time-based 区分）
    this.command = { command: 'vivadoProjectExplorer.openInstance', title: t('单击:跳例化位置 / 双击:跳源码定义', 'Click: go to instantiation / double-click: go to definition'), arguments: [this.cell] };
    this.tooltip = `${t('模块', 'Module')}: ${node.module}\n${t('实例', 'Instance')}: ${node.instance}\n${t('类型', 'Kind')}: ${node.kind}`
      + (node.file ? `\n${t('源码定义', 'Source definition')}: ${node.file}:${node.line}` : '\n' + t('(无可读源码，不可跳转定义)', '(No readable source; definition unavailable)'))
      + (node.instanceFile ? `\n${t('例化位置', 'Instantiation')}: ${node.instanceFile}:${node.instanceLine}` : '\n' + t('(顶层，无例化位置)', '(Top-level; no instantiation)'));
    this.description = node.file
      ? (isRoot ? basename(node.file) : `: ${node.module}  (${basename(node.file)})`)
      : (isRoot ? '' : `: ${node.module}`) + kindTag;
  }
}

// 分组节点：Design Sources / Simulation Sources / Constraints（模仿 Vivado Sources 视图分组）
class SectionNode extends vscode.TreeItem {
  constructor(kind, label) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.id = 'airtl:src:sec:' + kind;
    this.contextValue = 'section';
    this.kind = kind; // 'design' | 'sim' | 'xdc'
    this.iconPath = new vscode.ThemeIcon(kind === 'design' ? 'circuit-board' : kind === 'sim' ? 'beaker' : 'file-binary');
  }
}

// 文件目录树的中间目录节点（仿真/XDC 按目录层级展开）
class FolderNode extends vscode.TreeItem {
  constructor(name, sub, itemId = '') {
    super(name, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = itemId || ('airtl:src:folder:' + name);
    this.contextValue = 'folder';
    this.sub = sub; // buildFileTree 产生的中间节点
    this.iconPath = new vscode.ThemeIcon('folder');
  }
}

// 文件叶子节点（仿真 TB / XDC 约束），单击/双击打开文件
// file: { path, display, type, isTarget? }  display 是原生工程解析算好的宏展开相对路径
class FileNode extends vscode.TreeItem {
  constructor(file, itemId = '') {
    super(basename(file.path), vscode.TreeItemCollapsibleState.None);
    this.id = itemId || ('airtl:src:file:' + pathKey(file.path || ''));
    this.contextValue = 'file';
    this.filePath = file.path;
    this.iconPath = new vscode.ThemeIcon(file.type === 'XDC' ? 'file-binary' : 'file-code');
    // Constraints 分组下：target XDC 标 [target]（Vivado Sources 视图形式），
    // description 显示相对工程目录的完整位置（constrs_1/new/xxx.xdc 或 ../SRC/xxx.xdc）
    if (file.type === 'XDC') {
      this.description = (file.isTarget ? '  [target]' : '') + (file.display ? '  ' + file.display : '');
    } else {
      this.description = '';
    }
    this.tooltip = file.path;
    const uri = vscode.Uri.file(file.path);
    this.resourceUri = uri;
    this.command = { command: 'vscode.open', title: t('打开文件', 'Open file'), arguments: [uri] };
  }
}

// 把文件列表转成目录层级树（供 XDC 等分组显示）。
// 直接使用原生工程解析算好的 display 字段（宏展开后的相对路径），
// 没有 display 时退回文件名的上一级目录（相对显示）。
// 返回中间节点数组：[{ name, children, isFile:false }, ..., { name, file, children: [], isFile:true }]
function buildFileTree(files) {
  const root = { name: '', children: [], isFile: false };
  for (const f of files) {
    const rel = (f.display || f.path).replace(/\\/g, '/');
    const parts = rel.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let child = node.children.find(c => !c.isFile && c.name === parts[i]);
      if (!child) { child = { name: parts[i], children: [], isFile: false }; node.children.push(child); }
      node = child;
    }
    node.children.push({ name: parts[parts.length - 1], file: f, children: [], isFile: true });
  }
  return root.children;
}

// ---------- 树视图共用的 C++ handle 辅助 ----------
// GraphStore 按内容摘要/mtime 判失效，无需 JS 额外缓存。
// ---------- TreeDataProvider ----------
class VivadoTreeProvider {
  constructor() {
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChange.event;
    this.data = null;     // buildHierarchy 的结果
    this.files = null;    // { srcFiles, simFiles, xdcFiles, ipFiles }
    this.proj = null;     // 缓存的工程清单（含 xpr 路径与 mtime），避免每次刷新都重走磁盘遍历
    this.graph = null;    // 长驻 C++ handle（gp.loadGraph 的结果）——一次解析、多树复用
    this.error = null;
    this.expanded = new Set(); // 用户通过 chevron 展开的节点 key，刷新时保持展开状态
    this.itemCache = new Map();  // cacheKey -> ModuleNode（跨 refresh 严格复用稳定节点引用，1:1 绑定 Layer 0 不可变节点身份）
    this.dataStamp = 0;          // setData 时自增，仅当底层快照真变更时重建缓存
    this.sectionNodes = new Map(['design', 'sim', 'xdc'].map(kind => [kind, new SectionNode(kind,
      kind === 'design' ? 'Design Sources' : kind === 'sim' ? 'Simulation Sources' : 'Constraints')]));
  }
  refresh(element) { this._onDidChange.fire(element); }
  setData(d, files, graph) { this.data = d; this.files = files; this.graph = graph || null; this.error = null; this.dataStamp++; this.itemCache.clear(); this.refresh(); }
  setError(e) { this.error = e; this.refresh(); }
  getTreeItem(e) { return e; }
  // Vivado 明确指定的顶层（图标分类用）。
  // 注意：仿真树与设计树各自有独立的 top 标识——仿真树只认 sim_1 TopModule（TB），
  // 设计树只认 sources_1 TopModule。不要合并，否则 udp_look_back（design top）会在仿真树
  // 被误标为 verified。Design root 单独传 tops 覆盖。
  vivadoTops() {
    const f = this.files;
    return f && f.simTop ? new Set([f.simTop]) : new Set();
  }
  // 创建/复用节点：严格绑定 Layer 0 稳定节点身份（sectionKind + nodeId/path），保证 TreeItem.id 与对象引用跨并发点击恒定。
  // tops: 可选覆盖 vivadoTops()——Design root 应传 {designTop}，其他默认用 {simTop}
  makeNode(cell, isRoot, tops, sectionKind = 'design', disambig = '') {
    const sec = sectionKind || 'design';
    const key = nodeKeyOf(cell);
    const stableRef = cell.nodeId || cell.path || key;
    const itemId = `airtl:src:${sec}:${stableRef}${disambig ? '#' + disambig : ''}`;
    const topsKey = tops ? Array.from(tops).sort().join('|') : 'default';
    const cacheKey = this.dataStamp + '|' + itemId + '|' + topsKey + '|' + (cell.kind || '') + '|' + (cell.file || '')
      + '|' + (cell.line || 0) + '|' + (cell.instanceFile || '') + '|' + (cell.instanceLine || 0)
      + '|' + (cell.children ? cell.children.length : -1);
    let mn = this.itemCache.get(cacheKey);
    if (!mn) {
      mn = new ModuleNode(cell, isRoot, tops || this.vivadoTops(), sec, itemId);
      this.itemCache.set(cacheKey, mn);
    }
    // 展开状态始终以 provider.expanded 为准（chevron 用户行为记入 expanded）
    if (cell.children && cell.children.length) {
      mn.collapsibleState = this.expanded.has(key)
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed;
    } else {
      mn.collapsibleState = vscode.TreeItemCollapsibleState.None;
    }
    return mn;
  }
  makeNodeList(cells, isRoot, tops, sectionKind = 'design') {
    const seen = new Map();
    return (cells || []).map(cell => {
      const ref = cell.nodeId || cell.path || nodeKeyOf(cell);
      const count = seen.get(ref) || 0;
      seen.set(ref, count + 1);
      return this.makeNode(cell, isRoot, tops, sectionKind, count ? String(count) : '');
    });
  }
  findNodeById(nodeId) {
    if (!this.data?.root || typeof nodeId !== 'string') return null;
    const visit = cell => {
      if (!cell) return null;
      if ((cell.nodeId || cell.id || cell.path || '') === nodeId) return cell;
      for (const child of cell.children || []) {
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    return visit(this.data.root);
  }
  findParentOf(target) {
    if (!this.data?.root || !target) return null;
    const visit = (cell, parent) => {
      if (cell === target) return parent;
      for (const child of cell.children || []) {
        const found = visit(child, cell);
        if (found) return found;
      }
      return null;
    };
    return visit(this.data.root, null);
  }
  treeItemForNode(nodeId) {
    const cell = this.findNodeById(nodeId);
    if (!cell) return null;
    const isRoot = cell === this.data.root;
    const tops = isRoot && this.files?.designTop ? new Set([this.files.designTop]) : undefined;
    return this.makeNode(cell, isRoot, tops, 'design');
  }
  getParent(element) {
    if (!(element instanceof ModuleNode) || !this.data?.root) return undefined;
    const sec = element.sectionKind || 'design';
    const parent = this.findParentOf(element.cell);
    if (!parent) return this.sectionNodes.get(sec);
    const isRoot = parent === this.data.root;
    const tops = isRoot && sec === 'design' && this.files?.designTop ? new Set([this.files.designTop]) : undefined;
    return this.makeNode(parent, isRoot, tops, sec);
  }
  async getChildren(element) {
    // 根只展示工程内容；工程来源由同一侧栏中的独立视图管理。
    if (!element) {
      const out = [];
      if (this.error) out.push(new ErrorNode(this.error, !!this.data));
      if (!this.data) {
        if (!this.error)
          out.push(new InfoNode(t('请在「工程选择」视图中选择 .xpr / Tcl / HDL 来源。', 'Choose an XPR, Tcl, or HDL source in the Project Selection view.'), 'airtl:src:info:choose'));
        return out;
      }
      out.push(this.sectionNodes.get('design'), this.sectionNodes.get('sim'), this.sectionNodes.get('xdc'));
      return out;
    }
    if (element instanceof SectionNode) {
      if (element.kind === 'design') {
        // Design Sources root 只用 designTop 标 verified（避免 simulation top 串台）
        const f = this.files;
        const designTops = f && f.designTop ? new Set([f.designTop]) : this.vivadoTops();
        return [this.makeNode(this.data.root, true, designTops, 'design')];
      }
      if (element.kind === 'sim') {
        const roots = this.treeProjection?.simulation || [];
        return roots.length ? this.makeNodeList(roots, true, undefined, 'sim')
          : [new InfoNode(t('（无仿真顶层）', '(No simulation tops)'), 'airtl:src:info:nosim')];
      }
      // Constraints 分组：直接列 XDC 文件（不嵌套目录），target 标 [target]。
      // display 字段放到 description 里展示完整位置。
      const files = element.kind === 'xdc' ? ((this.files && this.files.xdcFiles) || []) : [];
      if (files.length === 0) {
        return [new InfoNode(t('（无 XDC 约束文件）', '(No XDC constraint files)'), 'airtl:src:info:noxdc')];
      }
      const seen = new Map();
      return files.map(f => {
        const baseId = `airtl:src:xdc:${pathKey(f.path || '')}`;
        const n = seen.get(baseId) || 0;
        seen.set(baseId, n + 1);
        return new FileNode(f, n ? `${baseId}#${n}` : baseId);
      });
    }
    if (element instanceof FolderNode) {
      return (element.sub.children || []).map((n, idx) => n.isFile
        ? new FileNode(n.file, `${element.id}/file:${pathKey(n.file.path || '')}#${idx}`)
        : new FolderNode(n.name, n, `${element.id}/${n.name}#${idx}`));
    }
    if (element instanceof ModuleNode) {
      return this.makeNodeList(element.cell.children || [], false, undefined, element.sectionKind || 'design');
    }
    return [];
  }
}

// ---------- 激活 ----------
function activate(context) {
  if (airtl.__shutdown) context.subscriptions.push({ dispose: () => airtl.__shutdown() });
  context.subscriptions.push(vscode.commands.registerCommand('airtl.focus', () =>
    vscode.commands.executeCommand('workbench.view.extension.airtl')));
  const provider = new VivadoTreeProvider();
  const sourceProvider = new ProjectSourceTreeProvider();
  const session = require('./core/designSession');
  context.subscriptions.push({dispose(){session.dispose();}});
  const treeView = vscode.window.createTreeView('vivadoProjectExplorer', { treeDataProvider: provider });
  context.subscriptions.push(treeView);
  const sourceTreeView = vscode.window.createTreeView('vivadoProjectSource', { treeDataProvider: sourceProvider });
  context.subscriptions.push(sourceTreeView);

  const outCh = vscode.window.createOutputChannel('Vivado Project Explorer');
  const dshRuntime = require('./ai/dsh/extensionRuntime').registerDshRuntime({
    context, vscode, output: outCh,
    getSelectedAiTool: () => require('./ai/backends/aiBridge').getSelectedTool(vscode),
  });
  const { ArchitectureCompatAdapter } = require('./compat/architectureCompat');
  dshRuntime.attachArchitectureCompat(new ArchitectureCompatAdapter({
    adapter: dshRuntime.adapter,
    projectBindings: dshRuntime.projectBindings,
    getRuntimeMode: dshRuntime.getRuntimeMode,
    getWorkspaceDir: () => workspaceRoot() || '',
    output: outCh,
    onToolchainMissing: err => dshRuntime.promptToolchainMissing?.(err),
  }));
  const { BoundedFileWatcherPool } = require('./core/fileWatcherPool');
  const fileWatcherPool = new BoundedFileWatcherPool(vscode, {
    output: outCh,
    getWorkspaceRoots: workspaceRoots,
  });
  context.subscriptions.push(fileWatcherPool);
  const svLanguageService = new SystemVerilogLanguageService(vscode, { output: outCh, watcherPool: fileWatcherPool });
  // Pure UI unsaved line-drift log per open dirty document for Layer 0 -> Layer 4 navigation.
  const dirtyLineEdits = new Map();
  let vhdlService = null;
  let hdlCoordinator = null;
  let lastSessionProjectKey = null;
  context.subscriptions.push(session.subscribe(state=>{
    dshRuntime.setProjectContext(state || null);
    if(!state){
      lastSessionProjectKey = null;
      provider.setData(null);provider.proj=null;provider.treeProjection=null;svLanguageService.setProject(null);
      if(vhdlService)vhdlService.project=null;
      if(hdlCoordinator){
        hdlCoordinator.invalidate([], 'project-switch');
        void hdlCoordinator.disposeProject().catch(() => {});
      }
      return;
    }
    const {proj,graph,hierarchy,treeProjection}=state;
    const nextProjectKey = proj ? (proj.srcKey || proj.name || '') : null;
    if (lastSessionProjectKey !== null && nextProjectKey !== lastSessionProjectKey) {
      if (hdlCoordinator && (!hdlCoordinator.published || !graph || hdlCoordinator.published.graphHandle !== graph.handle)) {
        hdlCoordinator.invalidate([], 'project-switch');
        void hdlCoordinator.disposeProject().catch(() => {});
      }
    }
    lastSessionProjectKey = nextProjectKey;
    provider.proj=proj;provider.treeProjection=treeProjection;svLanguageService.setProject(proj,graph.compilationContext);
    // VHDL editor providers read the same captured project context the graph
    // publication used; they never reload a project or run layout.
    if (vhdlService) vhdlService.project = proj;
    provider.setData(hierarchy,{srcFiles:proj.srcFiles,simFiles:proj.simFiles,xdcFiles:proj.xdcFiles,ipFiles:proj.ipFiles,simTop:proj.simTop,designTop:proj.designTop||proj.top||(hierarchy&&hierarchy.top)||''},graph);
    // Only a VHDL-owned project with a verified snapshot opts into the fact-backed
    // Block Design scene; SV-top projects with generated IP .vhd keep Slang.
    graph.vhdlProject = typeof state.vhdlProject === 'boolean'
      ? state.vhdlProject
      : Boolean(projectUsesVhdl(state.proj, state.hierarchy) && !slangResolvedTop(state.hierarchy));
    graph.hdlFacts = typeof state.hdlFacts === 'boolean'
      ? state.hdlFacts
      : Boolean(vhdlSelection(state));
  }));
  context.subscriptions.push({ dispose: () => svLanguageService.dispose() });
  context.subscriptions.push(...createSvLanguageProviders(vscode, svLanguageService));
  if (typeof vscode.workspace.onDidOpenTextDocument === 'function')
    context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(document => svLanguageService.schedule(document)));
  if (typeof vscode.workspace.onDidChangeTextDocument === 'function')
    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
      svLanguageService.schedule(event.document);
      const fsPath = event?.document?.uri?.fsPath;
      if (fsPath) {
        const key = pathKey(fsPath);
        if (Array.isArray(event.contentChanges) && event.contentChanges.length) {
          let list = dirtyLineEdits.get(key);
          if (!list) { list = []; dirtyLineEdits.set(key, list); }
          for (const change of event.contentChanges) {
            if (!change?.range) continue;
            const oldLines = (change.range.end.line || 0) - (change.range.start.line || 0);
            const text = typeof change.text === 'string' ? change.text : '';
            let newLines = 0;
            for (let i = 0; i < text.length; ++i) if (text.charCodeAt(i) === 10) ++newLines;
            const delta = newLines - oldLines;
            if (delta !== 0) {
              list.push({
                startLine: (change.range.start.line || 0) + 1,
                endLine: (change.range.end.line || 0) + 1,
                startCol: change.range.start.character || 0,
                delta,
              });
              if (list.length > 4096) list.splice(0, list.length - 4096);
            }
          }
        } else if (!event.document.isDirty) {
          dirtyLineEdits.delete(key);
        }
        dshRuntime.pushDirtyFiles([fsPath], Boolean(event.document.isDirty || (Array.isArray(event.contentChanges) && event.contentChanges.length > 0)));
      }
    }));
  if (typeof vscode.workspace.onDidCloseTextDocument === 'function')
    context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(document => {
      svLanguageService.close(document);
      if (document?.uri?.fsPath) {
        dirtyLineEdits.delete(pathKey(document.uri.fsPath));
        dshRuntime.pushDirtyFiles([document.uri.fsPath], false);
      }
    }));
  if (typeof vscode.workspace.onDidSaveTextDocument === 'function')
    context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(document => {
      if (document?.uri?.fsPath) {
        dirtyLineEdits.delete(pathKey(document.uri.fsPath));
        dshRuntime.pushDirtyFiles([document.uri.fsPath], false);
      }
      if (svLanguageService.shouldLintVendorOnSave(document))
        void svLanguageService.runVendorLint(document).catch(error => outCh.appendLine('[vendor-lint] ' + error.message));
    }));
  if (typeof vscode.window.onDidChangeVisibleTextEditors === 'function')
    context.subscriptions.push(vscode.window.onDidChangeVisibleTextEditors(editors => {
      const panels = (editors || []).map(ed => ed?.document?.uri?.fsPath).filter(Boolean);
      dshRuntime.pushVisiblePanels(panels);
    }));
  if (typeof vscode.workspace.onDidChangeConfiguration === 'function')
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (!event || typeof event.affectsConfiguration !== 'function' || event.affectsConfiguration('airtl.systemverilog'))
        svLanguageService.onConfigurationChanged();
    }));
  for (const document of vscode.workspace.textDocuments || []) svLanguageService.schedule(document);

  // ── VHDL semantic services (Airtl C/C++ frontend) ──
  // Activation never waits for VHDL analysis: absence or failure of the
  // frontend leaves SV functionality untouched and reports VHDL as unavailable.
  const vhdlClient = new VhdlFrontendClient({ root: path.join(__dirname, '..'), output: outCh });
  function hasVhdlExt(file) {
    const p = typeof file === 'string' ? file : (file && file.path) || '';
    return /\.(vhd|vhdl)$/i.test(p);
  }
  function hasSvExt(file) {
    const p = typeof file === 'string' ? file : (file && file.path) || '';
    return /\.(v|sv)$/i.test(p);
  }
  function projectUserDesignFiles(proj) {
    if (!proj) return [];
    if (Array.isArray(proj.srcFiles) && proj.srcFiles.length) return proj.srcFiles;
    const designSet = (proj.fileSets || []).find(s => s && s.type === 'DesignSrcs' && Array.isArray(s.files) && s.files.length);
    if (designSet) return designSet.files;
    if (proj.designInputSpec && Array.isArray(proj.designInputSpec.designFiles)) {
      return proj.designInputSpec.designFiles.filter(f => !f || f.role !== 'ip_stub');
    }
    return [];
  }
  function projectHasUserVhdl(proj) {
    if (!proj) return false;
    const simSetFiles = (proj.fileSets || [])
      .filter(s => s && s.type === 'SimulationSrcs')
      .flatMap(s => s.files || []);
    return [...projectUserDesignFiles(proj), ...(proj.simFiles || []), ...simSetFiles].some(hasVhdlExt);
  }
  function projectHasAnyVhdl(proj) {
    if (!proj) return false;
    if (projectHasUserVhdl(proj)) return true;
    const allOther = [
      ...(proj.ipFiles || []),
      ...(proj.fileSets || []).flatMap(s => (s && s.files) || []),
      ...((proj.designInputSpec && proj.designInputSpec.designFiles) || []),
    ];
    return allOther.some(hasVhdlExt);
  }
  function slangResolvedTop(hier) {
    return Boolean(hier && hier.hierarchySource === 'slang' && hier.root && hier.root.kind === 'module' && (hier.top || hier.root.module));
  }
  // Generated Xilinx IP .vhd files in ipFiles must NOT classify an SV/Verilog
  // project as VHDL unless user design sources have 0 SV/Verilog files or Slang
  // did not resolve the top module.
  function projectUsesVhdl(proj, hier) {
    if (!proj) return false;
    if (projectHasUserVhdl(proj)) return true;
    if (!projectHasAnyVhdl(proj)) return false;
    const hasUserSv = projectUserDesignFiles(proj).some(hasSvExt);
    return !hasUserSv || !slangResolvedTop(hier);
  }
  function isUsableVhdlHierarchy(projected) {
    return Boolean(
      projected &&
      projected.status === 'ok' &&
      projected.root &&
      projected.root.kind !== 'undefined' &&
      Boolean(projected.top || projected.root.module)
    );
  }
  function vhdlSelection(state) {
    const proj = state && state.proj;
    const graph = state && state.graph;
    if (!proj || !graph || graph.disposed) return false;
    if (!projectUsesVhdl(proj, state && state.hierarchy)) return false;
    try {
      const info = gp.native().graphHdlSnapshotInfo(graph.handle);
      return !!(info && info.graphRevision);
    } catch (_) { return false; }
  }
  const vhdlEnabled = () => {
    try { return vscode.workspace.getConfiguration('airtl.vhdl').get('analysis.enabled', true) === true; }
    catch (_) { return true; }
  };
  hdlCoordinator = new HdlAnalysisCoordinator({
    client: vhdlClient,
    native: () => gp.native(),
    output: outCh,
    isEnabled: vhdlEnabled,
    getProjectState: () => {
      const state = session.read();
      if (!state || !state.proj || !state.graph) return null;
      return { proj: state.proj, graph: state.graph, hierarchy: state.hierarchy,
        generation: state.epoch || 1, source: state.source };
    },
    contextFactory: (proj, target, options) => {
      const resolvedTarget = target === 'editor'
        ? resolveEditorTarget(proj, options && options.overlay && options.overlay.path)
        : target;
      const context = createHdlAnalysisContext(proj, resolvedTarget,
        options && options.overlay ? [options.overlay] : [], {
          projectGeneration: (options && options.projectGeneration) || 1,
          projectId: proj.srcKey || proj.name || '',
        });
      return context;
    },
  });
  vhdlService = new VhdlLanguageService(vscode, hdlCoordinator, { output: outCh });
  vhdlService.project = session.read()?.proj || null;
  context.subscriptions.push({ dispose: () => { void hdlCoordinator.dispose(); } });
  context.subscriptions.push(...createVhdlLanguageProviders(vscode, vhdlService, {
    output: outCh, isEnabled: vhdlEnabled,
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.vhdl.showStatus', async () => {
    const state = session.read();
    let info = null;
    if (state && state.graph && gp.nativeAvailable()) {
      const nat = gp.native();
      info = typeof nat.graphHdlSnapshotInfoAsync === 'function'
        ? await nat.graphHdlSnapshotInfoAsync(state.graph.handle)
        : nat.graphHdlSnapshotInfo(state.graph.handle);
    }
    const hasFacts = info && info.graphRevision;
    const message = hasFacts
      ? t('VHDL 事实已发布：' + (info.frontendBuilds && Object.values(info.frontendBuilds)[0] || '')
          + '，revision ' + info.graphRevision,
          'VHDL facts published, revision ' + info.graphRevision)
      : t('VHDL 事实不可用：' + (vhdlClient.available() ? '尚未分析' : '前端 worker 不存在'),
          'VHDL facts unavailable: ' + (vhdlClient.available() ? 'not analyzed yet' : 'frontend worker is missing'));
    void vscode.window.showInformationMessage(message);
    outCh.appendLine('[vhdl] ' + JSON.stringify(info || { available: vhdlClient.available() }));
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.vhdl.refresh', async () => {
    const state = session.read();
    if (!state || !state.proj) { void vscode.window.showWarningMessage(t('请先打开工程', 'Open a project first')); return; }
    await doRefresh({ reloadProject: false, reason: 'vhdl-refresh' });
  }));
  // VHDL project analysis runs on the pending graph handle and publishes one
  // shared immutable snapshot; failures never block the SV tree.
  async function scheduleVhdlProjectAnalysis(state, output) {
    if (!vhdlEnabled()) return null;
    try {
      const context = createHdlAnalysisContext(state.proj, 'design', [], {
        projectGeneration: state.epoch || 1,
        projectId: state.proj.srcKey || state.proj.name || '',
        topModule: state.top || '',
      });
      if (!context.compilationUnits.some(unit => unit.language === 'vhdl')) return null;
      const result = await hdlCoordinator.elaborateProject(context, {
        graph: state.graph,
        proj: state.proj,
        token: state.token,
        isTokenValid: state.isTokenValid,
        slangResult: state.slangElaboration || null,
      });
      if (result.status === 'failed' || result.failures && result.failures.length) {
        output.appendLine('[vhdl] ' + JSON.stringify(result.failures || result.reason));
      } else if (result.status === 'ok' || result.status === 'partial') {
        output.appendLine('[vhdl] facts revision ' + result.graphRevision +
          (result.incompleteScopes && result.incompleteScopes.length
            ? ' incomplete: ' + result.incompleteScopes.slice(0, 5).join(', ') : ''));
      }
      return result;
    } catch (error) {
      output.appendLine('[vhdl] ' + (error && error.message ? error.message : String(error)));
      return null;
    }
  }
  context.subscriptions.push({ dispose: () => { try { void hdlCoordinator.disposeClient(); } catch (_) {} } });
  context.subscriptions.push({ dispose: () => { try { void vhdlClient.dispose(); } catch (_) {} } });
  const cfg = () => vscode.workspace.getConfiguration('vivadoProjectExplorer');
  outCh.appendLine('[dbg] 源码树 扩展已激活');

  // ── 授权装载 ──
  // 判定在 C++（Airtl/src/license/），这里只做 I/O：决定授权源、灌给原生。
  // 【为什么放在 activate 最早】graphLoad 起有门禁，没装载则树视图和 BD 面板
  // 全都打不开。激活时装载一次，之后每次开工程由 graphLoad 内部重新鉴权。
  // 【失败不抛】装载失败是正常状态之一，抛异常会让扩展整个起不来。
  // 统一文案弹给用户；真实原因只进输出通道（暴露给 UI = 给攻击者探测 oracle）。
  // 【source 字段】'file' = 用户放了正式 key；'default' = 没放，走了内置授权
  // （到期 2027-01-01）。排查"为什么这台机器行为不一样"时先看这一行。
  let licenseLoaded = false;
  let licenseLoadInFlight = null;
  function ensureLicenseLoaded({ showWarning = false } = {}) {
    if (licenseLoaded) return Promise.resolve(true);
    if (licenseLoadInFlight) return licenseLoadInFlight;
    const task = (async () => {
      try {
        const lic = require('./core/license');
        const lr = await (lic.loadAsync ? lic.loadAsync() : lic.load());
        outCh.appendLine('[license] machineId=' + lr.machineId + '  loaded=' + lr.loaded
          + '  source=' + (lr.source || '(无)')
          + (lr.ok ? '' : '  原因=' + lr.reason));
        if (lr && lr.ok) {
          licenseLoaded = true;
          return true;
        }
        licenseLoaded = false;
        if (showWarning) {
          vscode.window.showWarningMessage(
            t('未验证授权，请检查网络连接后再试。机器码：', 'License validation failed. Check your network and retry. Machine ID: ') + (lr ? lr.machineId : ''));
        }
        return false;
      } catch (e) {
        licenseLoaded = false;
        outCh.appendLine('[license] 装载异常: ' + e.message);
        return false;
      } finally {
        if (licenseLoadInFlight === task) licenseLoadInFlight = null;
      }
    })();
    licenseLoadInFlight = task;
    return task;
  }
  const licenseReady = ensureLicenseLoaded({ showWarning: true });

  // 撤销“双击行”附带的原生折叠/展开（双击只跳源码，不折叠/展开）：
  //   - 节点通过显式稳定 TreeItem.id 与底层 Layer 0 不可变节点 1:1 绑定；
  //   - 撤销时仅发送焦点项的 list.collapse / list.expand，不再调用无参全树 refresh()
  //     掀翻 VS Code ExtHostTreeView 内部句柄表，彻底消除高频连点时的 "No tree item with id" 竞态。
  let suppressToggle = null;
  const clearSuppress = () => { suppressToggle = null; };
  const revertToggle = (direction) => {
    const cmd = direction === 'collapse' ? 'list.expand' : 'list.collapse';
    vscode.commands.executeCommand(cmd).then(undefined, () => {});
  };
  treeView.onDidExpandElement(e => {
    const k = e.element && e.element.cell ? nodeKeyOf(e.element.cell) : null;
    if (suppressToggle && suppressToggle === k) { suppressToggle = null; revertToggle('expand'); }
    else if (k) provider.expanded.add(k);
  }, null, context.subscriptions);
  treeView.onDidCollapseElement(e => {
    const k = e.element && e.element.cell ? nodeKeyOf(e.element.cell) : null;
    if (suppressToggle && suppressToggle === k) { suppressToggle = null; revertToggle('collapse'); }
    else if (k) provider.expanded.delete(k);
  }, null, context.subscriptions);

  // 纯磁盘模式（不依赖 Vivado）：平时刷新由原生 GraphStore 重解析磁盘当前源文件；
  // 仅当工程文件清单确实需要更新时才重读 .xpr + 遍历 sources_1。
  let refreshGeneration = 0;
  function doRefresh(opts){return airtl.withRequestBudget(()=>doRefreshRequest(opts));}
  async function doRefreshRequest(opts) {
    opts = opts || {};
    // An explicit load includes the latest saved bytes and supersedes any
    // save batch which has not started. It must not be interrupted by that
    // old timer halfway through preparing its candidate.
    if(!opts.savedFiles)saveUpdates.cancelPending();
    const token = opts.token || session.begin();
    const generation = ++refreshGeneration;
    const assertCurrent = () => {
      if (generation !== refreshGeneration || !session.valid(token)) throw Object.assign(new Error('Project request superseded'), { code: 'AIRTL_REQUEST_SUPERSEDED' });
    };
    try {
    await licenseReady;
    if (!licenseLoaded) await ensureLicenseLoaded({ showWarning: false });
    assertCurrent();
    gp.cancelSceneRequests(provider.graph);
    const wsRoots = workspaceRoots();
    const sourceKeyOf = s => (s && s.mode && s.path ? s.mode + ':' + pathKey(s.path) : null);
    const sameSourceKey = (existingKey, s) => {
      if (!existingKey || !s || !s.mode || !s.path) return false;
      const idx = existingKey.indexOf(':');
      if (idx < 0) return false;
      return existingKey.slice(0, idx) === s.mode && pathKey(existingKey.slice(idx + 1)) === pathKey(s.path);
    };
    const publishedSrc = session.read()?.source;
    const publishedKey = sourceKeyOf(publishedSrc);
    const uiSrc = sourceProvider.currentSource;
    const uiKey = sourceKeyOf(uiSrc);
    const uiPending = uiSrc && (!publishedKey || uiKey !== publishedKey);
    const explicitSrc = opts.src && opts.src.path ? opts.src : null;
    const noWsFallbackSrc = explicitSrc || (opts.savedFiles ? (publishedSrc || uiSrc) : (uiPending ? uiSrc : publishedSrc));
    const effectiveRoots = wsRoots.length
      ? wsRoots
      : (noWsFallbackSrc && noWsFallbackSrc.path ? [path.dirname(path.resolve(noWsFallbackSrc.path))] : []);
    if (!effectiveRoots.length) {
      await session.clear(token); assertCurrent();
      provider.setData(null);
      provider.proj = null;
      svLanguageService.setProject(null);
      await vscode.commands.executeCommand('vivadoBD.refresh');
      vscode.window.showWarningMessage(t('未打开工作区文件夹，无法解析工程。', 'No workspace folder is open. Cannot load the project.'));
      return;
    }
    // 1) 先三模式全扫，把结果挂到顶部「工程来源」节点（用户在此选显示哪一类，纯界面操作）
    const rawAll = opts.savedFiles
      ? sourceProvider.sources
      : (wsRoots.length ? await scanAllSources() : { xpr: [], tcl: [], source: [] });
    assertCurrent();
    // 2) 确定当前来源：显式传入 > 来源树未发布的新选择 > 磁盘缓存 / 内存已发布来源
    let src = explicitSrc;
    if (!src) {
      if (opts.savedFiles) {
        src = publishedSrc || uiSrc;
      } else if (uiPending) {
        // 来源树已有新选择但尚未 publish：优先保留新选择，严防被未更新的旧磁盘缓存覆盖
        src = uiSrc;
      } else if (wsRoots.length) {
        // 无待发布的未提交选择：从磁盘读取当前工作区缓存
        src = await ps.resolveCachedAnyAsync(wsRoots);
      } else {
        src = publishedSrc || null;
      }
    }
    assertCurrent();
    const all = {
      xpr: [...(rawAll?.xpr || [])],
      tcl: [...(rawAll?.tcl || [])],
      source: [...(rawAll?.source || [])],
    };
    if (src && src.mode && src.path && Array.isArray(all[src.mode]) &&
        !all[src.mode].some(item => item && pathKey(item.path) === pathKey(src.path))) {
      all[src.mode].unshift({ path: src.path });
    }
    if (!src) {
      sourceProvider.setSources(all, null);
      await session.clear(token); assertCurrent();
      dshRuntime.setProjectContext(null);
      provider.setData(null);
      provider.proj = null;
      svLanguageService.setProject(null);
      await vscode.commands.executeCommand('vivadoBD.refresh');
      provider.refresh();
      return;
    }
    sourceProvider.setSources(all, src);
    const switching = session.read() && !sameSourceKey(session.read().proj?.srcKey, src);
    if (switching) { await session.clear(token); assertCurrent(); provider.setData(null); provider.proj = null; svLanguageService.setProject(null); }
    await session.readyForLoad(); assertCurrent();
    // 3) 判断是否需要重读磁盘工程清单（来源文件变了 / mtime 变了 / 强制重载）
    const srcKey = src.mode + ':' + src.path;
    let srcMtime = 0;
    try { srcMtime = (await airtl.diskIoAsync('stat-project', src.path, () => fs.promises.stat(src.path))).mtimeMs; }
    catch (e) { if (e.code === 'AIRTL_IO_TIMEOUT') throw e; }
    assertCurrent();
    let needReload = opts.reloadProject || !provider.proj
      || !sameSourceKey(provider.proj.srcKey, src) || provider.proj.srcMtime !== srcMtime;

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: needReload ? t('读取工程（' + modeLabel(src.mode) + ' + 磁盘）...', 'Loading project (' + modeLabel(src.mode) + ' + disk)...') : t('解析模块层次树...', 'Parsing module hierarchy...') },
      async () => {
        let pendingGraph = null;
        try {
          let proj = provider.proj;
          if (needReload) {
            // 纯磁盘模式：按来源（xpr / tcl / 源文件）读取工程清单，完全不调用 Vivado
            proj = await ps.loadProjectAsync(src, src.mode === 'source' ? wsRoots : effectiveRoots);
            assertCurrent();
            proj.srcKey = srcKey;
            proj.srcMtime = srcMtime;
            proj.mode = src.mode;
            if (src.mode === 'source' && !proj.sourceFile) proj.sourceFile = src.path;
            proj.xpr = src.path;   // 兼容字段：下游/调试统一按「来源文件」看待
            if (!proj.designInputSpec && typeof ps.toDesignInputSpec === 'function') {
              proj.designInputSpec = ps.toDesignInputSpec(proj, src);
            }
          }
          if (needReload || !proj.configDigests) {
            const configFiles = [...new Set([
              ...(src.mode === 'source' ? [] : [src.path]),
              ...(proj.bdFiles || []).map(f => f.path),
              ...(proj.fileRecords || []).filter(f => /\.(?:xci|xcix)$/i.test(f.path || '')).map(f => f.path),
            ].filter(Boolean))];
            const configDigests = {};
            for (const file of configFiles) {
              try {
                const bytes = await airtl.diskIoAsync('hash-config', file, () => fs.promises.readFile(file));
                configDigests[file] = require('crypto').createHash('sha256').update(bytes).digest('hex');
              } catch (e) {
                if (e && e.code === 'AIRTL_IO_TIMEOUT') throw e;
              }
            }
            assertCurrent();
            proj.configDigests = configDigests;
            proj.configDigestLimits = {};
          }

          outCh.appendLine(`[ok] source=${src.mode} path=${src.path}`);
          outCh.appendLine(`[ok] project=${proj.name} part=${proj.part} top=${proj.designTop || proj.top || ''}`
            + (needReload ? ' (已从磁盘读取工程)' : ' (复用缓存，仅重解析源文件)'));
          outCh.appendLine(`     SRC=${(proj.srcFiles || []).length}  SIM=${(proj.simFiles || []).length}  XDC=${(proj.xdcFiles || []).length}  IP-HDL=${(proj.ipFiles || []).length}`);
          for (const diag of (proj.designInputSpec && proj.designInputSpec.diagnostics) || proj.diagnostics || []) {
            outCh.appendLine('[project] ' + (typeof diag === 'string' ? diag : (diag && diag.message) || JSON.stringify(diag)));
          }

          // 2) 建长驻 C++ handle，层次树从它展开（每次都跑，读当前磁盘内容）。
          const designContext = analysisContext.forProject(proj, 'synthesis');
          const hdl = analysisContext.projectFiles(proj, 'synthesis');
          // The design hierarchy and the Slang frontend must use the same
          // selected root. Vivado can report a simulation top separately;
          // designTop is the root represented by this tree and BD view.
          const configuredTop = designContext.top || proj.designTop || proj.top || '';
          let top = configuredTop;
          // Retain the old view until its replacement is ready; setData releases it.
          const svFiles = designContext.files;
          const recordBaseDir = path.dirname(proj.xpr || proj.sourceFile || src.path || effectiveRoots[0] || process.cwd());
          const vendorLibraryBinding = (() => {
            if (src.mode === 'xpr') {
              return { vendor: 'vivado', mode: 'bound', libraryDirs: [], libraryFiles: [] };
            }
            if (src.mode === 'tcl') {
              const tclCfg = typeof vscode.workspace.getConfiguration === 'function'
                ? vscode.workspace.getConfiguration('airtl.tcl')
                : null;
              const rawVendor = tclCfg && typeof tclCfg.get === 'function' ? tclCfg.get('vendorLibrary', 'none') : 'none';
              const vendorName = typeof rawVendor === 'string' && rawVendor.trim() ? rawVendor.trim() : 'none';
              const resolveLibPath = p => {
                if (typeof p !== 'string' || !p.trim()) return '';
                const s = p.trim();
                return path.isAbsolute(s) ? s : path.resolve(recordBaseDir, s);
              };
              const cfgDirs = ((tclCfg && typeof tclCfg.get === 'function' ? tclCfg.get('vendorLibraryDirs', []) : []) || [])
                .map(resolveLibPath).filter(Boolean);
              const cfgFiles = ((tclCfg && typeof tclCfg.get === 'function' ? tclCfg.get('vendorLibraryFiles', []) : []) || [])
                .map(resolveLibPath).filter(Boolean);
              if (vendorName.toLowerCase() !== 'none' || cfgDirs.length || cfgFiles.length) {
                return {
                  vendor: vendorName.toLowerCase() !== 'none' ? vendorName : 'custom',
                  mode: 'explicit',
                  libraryDirs: cfgDirs,
                  libraryFiles: cfgFiles,
                };
              }
            }
            return (proj.designInputSpec && proj.designInputSpec.vendorLibraryBinding)
              || { vendor: 'none', mode: 'optional', libraryDirs: [], libraryFiles: [] };
          })();
          const graphOptions = {
            projectGeneration: token.sequence,
            projectKey: srcKey,
            contextKey: srcKey,
            originKind: src.mode,
            vendorLibraryBinding,
            forceReparse: !!opts.savedFiles,
            checkpoint: context.globalStorageUri?.fsPath ? {
              directory: path.join(context.globalStorageUri.fsPath, 'design-checkpoints'),
              identity: JSON.stringify([srcKey, (vscode.workspace.workspaceFolders || []).map(w => w.uri.toString())]),
            } : undefined,
            bdFiles: proj.bdFiles || [],
            topModule: configuredTop,
            svFiles,
            includeDirs: designContext.includeDirs,
            defines: designContext.defines,
            fileSetContexts: proj.fileSets || [],
            parameters: designContext.parameters,
            fileRecords: require('./rtl-view/source-tree/sourceLoadPolicy').applyImplementationRequests(
              proj.fileRecords,
              vscode.workspace.getConfiguration('vivadoProjectExplorer').get('generatedIpImplementationFiles', []),
              recordBaseDir),
          };
          let graph = pendingGraph = await gp.loadGraphAsync(hdl, graphOptions); assertCurrent();
          let hier = await gp.hierarchyFor(graph, top); assertCurrent();
          // top 为空或顶层模块在源码里未定义 -> 用候选顶层兜底（优先用户源，排除 IP example_design 顶层）
          if (!top || !hier.root || !['module', 'blackbox', 'encrypted'].includes(hier.root.kind)) {
            const cands = hier.topCandidates || [];
            const picked = await airtl.pickTopLevelFromCandsAsync(cands); assertCurrent();
            if (picked) {
              top = picked.name;
              // A graph loaded without a configured root has no Slang
              // hierarchy snapshot. Rebuild only this exceptional inferred-
              // top case so the production SV tree is still compiler-backed.
              if (svFiles.length && top !== graphOptions.topModule) {
                const inferredGraph = await gp.loadGraphAsync(hdl, { ...graphOptions, topModule: top });
                const previousGraph = graph;
                graph = pendingGraph = inferredGraph;
                gp.freeGraph(previousGraph);
                assertCurrent();
              }
              hier = await gp.hierarchyFor(graph, top); assertCurrent();
              outCh.appendLine(`[info] 工程未给出顶层，自动推断顶层 = ${top}（来源 ${picked.file}）`);
            }
          }

          const slangResolved = slangResolvedTop(hier);
          const hasUserVhdl = projectHasUserVhdl(proj);
          const hasUserSv = projectUserDesignFiles(proj).some(hasSvExt);
          const hasEffectiveVhdl = projectUsesVhdl(proj, hier);
          const hasSv = Array.isArray(svFiles) && svFiles.length > 0;
          const isPureVhdl = hasEffectiveVhdl && !hasSv;
          const topIsVhdlInDefs = (() => {
            if (!top || !graph || !(graph.moduleDefs instanceof Map)) return false;
            const exact = graph.moduleDefs.get(top);
            if (exact && exact.file) return hasVhdlExt(exact.file);
            const lower = top.toLowerCase();
            for (const [name, def] of graph.moduleDefs.entries()) {
              if (name.toLowerCase() === lower && def && def.file && hasVhdlExt(def.file)) return true;
            }
            return false;
          })();
          const vhdlOwnsTop = !slangResolved && (isPureVhdl || (hasUserVhdl && !hasUserSv) || (hasEffectiveVhdl && topIsVhdlInDefs));

          // Run VHDL elaboration before evaluating Slang fallback so mixed
          // VHDL-top + Verilog-IP projects resolve their VHDL top cleanly.
          let vhdlHierarchy = null;
          let vhdlHierarchyDiagnostic = '';
          let hdlFactsPublished = false;
          if (hdlCoordinator.isEnabled() && hasEffectiveVhdl) {
            try {
              const vhdlPublication = await scheduleVhdlProjectAnalysis(
                { proj, graph, hierarchy: hier, top, epoch: token.sequence, token, isTokenValid: () => session.valid(token) }, outCh);
              if (vhdlPublication && vhdlPublication.incompleteScopes &&
                  vhdlPublication.incompleteScopes.length) {
                outCh.appendLine('[vhdl] incomplete scopes: ' +
                  vhdlPublication.incompleteScopes.length);
              }
            } catch (error) {
              outCh.appendLine('[vhdl] ' + (error && error.message ? error.message : String(error)));
            }
            assertCurrent();
            try {
              const nat = gp.native();
              const facts = typeof nat.graphHdlSnapshotInfoAsync === 'function'
                ? await nat.graphHdlSnapshotInfoAsync(graph.handle)
                : nat.graphHdlSnapshotInfo(graph.handle);
              assertCurrent();
              if (facts && facts.graphRevision) {
                hdlFactsPublished = true;
                // Never overwrite a valid Slang SV hierarchy with VHDL projection,
                // and never accept an undefined or nameless root from HDL facts.
                if (!slangResolved) {
                  const projected = typeof nat.graphHdlHierarchyAsync === 'function'
                    ? await nat.graphHdlHierarchyAsync(graph.handle, { rootModule: top })
                    : nat.graphHdlHierarchy(graph.handle, { rootModule: top });
                  assertCurrent();
                  if (isUsableVhdlHierarchy(projected)) {
                    const bindScope = (node, instances) => {
                      if (!node) return;
                      node.scopeContext = {
                        nodeId: node.nodeId || node.id || '',
                        instanceId: node.nodeId || node.id || '',
                        rootModule: projected.top || top || node.module || '',
                        rootParams: {},
                        instances,
                        handle: graph.handle,
                        originInst: node.instanceFile ? { file: node.instanceFile, line: node.instanceLine } : null,
                      };
                      for (const child of node.children || []) bindScope(child, [...instances, child.instance]);
                    };
                    bindScope(projected.root, []);
                    vhdlHierarchy = projected;
                  } else if (projected && projected.reason) {
                    vhdlHierarchyDiagnostic = projected.reason;
                  }
                }
              }
            } catch (error) {
              vhdlHierarchyDiagnostic = error && error.message ? error.message : String(error);
              outCh.appendLine('[vhdl-hierarchy] ' + vhdlHierarchyDiagnostic);
            }
          }

          let degradedSlangWarning = '';
          if (hasSv && hier.hierarchySource !== 'slang' && !vhdlHierarchy && !vhdlOwnsTop) {
            const nat = gp.native();
            const elaboration = typeof nat.graphSlangElaborationAsync === 'function'
              ? await nat.graphSlangElaborationAsync(graph.handle)
              : nat.graphSlangElaboration(graph.handle);
            assertCurrent();
            const detail = (elaboration && (elaboration.diagnostics || elaboration.failure))
              || hier.hierarchyDiagnostic || 'Slang did not return a usable hierarchy snapshot';
            const hasRetainedProjectView = Boolean(session.read() && session.read().graph);
            if (hasRetainedProjectView) {
              throw new Error(`Slang 未能为顶层 ${top || '(未确定)'} 提供可用的展开层次；保留上次成功的工程视图。\n${detail}`);
            }
            degradedSlangWarning = `Slang 未能为顶层 ${top || '(未确定)'} 提供可用的展开层次（已保留工程来源与模块定义清单）：\n${detail}`;
            outCh.appendLine('[warning] ' + degradedSlangWarning);
          }

          if (hier.hierarchySource === 'slang') {
            outCh.appendLine('[info] 层次实例来自 Slang elaboration（含参数与选中的 generate 分支）');
            for (const conflict of hier.boundaryConflicts || []) outCh.appendLine(`[warning] IP 边界定义冲突 ${conflict.module}；保留未解析节点，候选：${conflict.candidates.join(', ')}`);
            for (const failure of hier.boundaryFailures || []) outCh.appendLine(`[warning] IP 边界提取失败：${failure}`);
            if (hier.sourceLoadStats) outCh.appendLine(`[info] source loading ${JSON.stringify(hier.sourceLoadStats)}`);
          } else if (hier.hierarchyDiagnostic && !degradedSlangWarning) {
            outCh.appendLine(`[warning] Slang elaboration unavailable: ${hier.hierarchyDiagnostic}`);
          }

          if (vhdlOwnsTop && !vhdlHierarchy) {
            const reason = vhdlHierarchyDiagnostic ||
              'VHDL facts are unavailable; hierarchy cannot be proven without published HDL facts';
            const vhdlTopName = top || configuredTop || '';
            vhdlHierarchy = {
              status: 'unavailable',
              hierarchySource: 'unavailable',
              top: vhdlTopName,
              diagnostic: reason,
              root: {
                module: vhdlTopName,
                instance: vhdlTopName,
                file: '',
                line: 0,
                kind: 'undefined',
                status: 'unavailable',
                unresolvedReason: reason,
                children: [],
              },
            };
          }

          let effectiveHierarchy = vhdlHierarchy || hier;
          if (!vhdlHierarchy && (!effectiveHierarchy || !effectiveHierarchy.root || !effectiveHierarchy.root.module)) {
            const userFiles = projectUserDesignFiles(proj);
            const fallbackTop = top || configuredTop
              || (userFiles[0] && userFiles[0].path
                ? path.basename(userFiles[0].path, path.extname(userFiles[0].path))
                : (proj.name || '(未确定顶层)'));
            const knownDef = (graph && graph.moduleDefs instanceof Map && fallbackTop) ? graph.moduleDefs.get(fallbackTop) : null;
            const matchedFile = (knownDef && knownDef.file)
              || (userFiles.find(f => f && f.path && path.basename(f.path, path.extname(f.path)).toLowerCase() === fallbackTop.toLowerCase()) || {}).path
              || ((userFiles[0] && userFiles[0].path) || '');
            effectiveHierarchy = {
              ...(effectiveHierarchy || {}),
              top: fallbackTop,
              hierarchySource: (effectiveHierarchy && effectiveHierarchy.hierarchySource) || 'degraded',
              root: {
                module: fallbackTop,
                instance: fallbackTop,
                file: matchedFile,
                line: (knownDef && knownDef.line) || (matchedFile ? 1 : 0),
                kind: knownDef ? 'module' : 'undefined',
                unresolvedReason: degradedSlangWarning || (effectiveHierarchy && effectiveHierarchy.hierarchyDiagnostic) || '',
                children: (effectiveHierarchy && effectiveHierarchy.root && Array.isArray(effectiveHierarchy.root.children))
                  ? effectiveHierarchy.root.children : [],
              },
            };
          } else if (effectiveHierarchy && !effectiveHierarchy.top && effectiveHierarchy.root && effectiveHierarchy.root.module) {
            effectiveHierarchy = { ...effectiveHierarchy, top: effectiveHierarchy.root.module };
          }

          const isVhdlProjectGraph = Boolean(vhdlOwnsTop || (vhdlHierarchy && vhdlHierarchy.status === 'ok'));
          let treeProjection = await require('./rtl-view/source-tree/treeProjection').prepare(graph, proj,
            effectiveHierarchy, assertCurrent, {
              hdlHierarchy: (vhdlHierarchy && vhdlHierarchy.status !== 'unavailable') ? vhdlHierarchy : null,
              isPureVhdl: vhdlOwnsTop,
              vhdlUnavailable: vhdlOwnsTop && (!vhdlHierarchy || vhdlHierarchy.status === 'unavailable'),
              vhdlReason: vhdlHierarchyDiagnostic || 'VHDL facts are unavailable; hierarchy cannot be proven without published HDL facts',
            });
          assertCurrent();
          const rawSimFiles = (proj.simFiles && proj.simFiles.length)
            ? proj.simFiles
            : (proj.designInputSpec?.simFiles || []);
          const simSetFiles = (proj.fileSets || [])
            .filter(set => set && set.type === 'SimulationSrcs')
            .flatMap(set => set.files || []);
          const configuredSimTop = proj.simTop || proj.designInputSpec?.top?.simTop || '';
          const hasSimInputs = rawSimFiles.length > 0 || simSetFiles.length > 0 || Boolean(configuredSimTop && configuredSimTop !== top);
          const simNeedsExpansion = hasSimInputs && (
            !Array.isArray(treeProjection.simulation) ||
            treeProjection.simulation.length === 0 ||
            treeProjection.simulation.some(r => !r || r.kind === 'undefined' || !r.file) ||
            rawSimFiles.some(f => {
              const p = typeof f === 'string' ? f : f && f.path;
              return p && /\.(?:v|sv)$/i.test(p) && !svFiles.some(sf => pathKey(sf) === pathKey(p));
            })
          );
          if (simNeedsExpansion) {
            const simContext = analysisContext.forProject(proj, 'simulation');
            const simHdl = analysisContext.projectFiles(proj, 'simulation');
            if (simContext.files.length > 0) {
              let simGraph = null;
              try {
                const simTopCandidate = simContext.top || configuredSimTop || '';
                simGraph = await gp.loadGraphAsync(simHdl, {
                  ...graphOptions,
                  checkpoint: undefined,
                  topModule: simTopCandidate,
                  svFiles: simContext.files,
                  includeDirs: simContext.includeDirs,
                  defines: simContext.defines,
                  parameters: simContext.parameters,
                });
                assertCurrent();
                const simHier = simTopCandidate ? await gp.hierarchyFor(simGraph, simTopCandidate) : null;
                assertCurrent();
                const simProjection = await require('./rtl-view/source-tree/treeProjection').prepare(
                  simGraph, proj, simHier, assertCurrent
                );
                assertCurrent();
                if (simProjection && Array.isArray(simProjection.simulation) && simProjection.simulation.length > 0) {
                  const sanitizeSimNode = node => {
                    if (!node || typeof node !== 'object') return node;
                    const { scopeContext: _drop, ...rest } = node;
                    return {
                      ...rest,
                      children: Array.isArray(node.children) ? node.children.map(sanitizeSimNode) : [],
                    };
                  };
                  const expandedRoots = simProjection.simulation.map(sanitizeSimNode);
                  if (!vhdlOwnsTop) {
                    treeProjection = Object.freeze({
                      design: treeProjection.design,
                      simulation: Object.freeze(expandedRoots),
                    });
                  } else {
                    const merged = [];
                    const seenMods = new Set();
                    for (const existing of treeProjection.simulation || []) {
                      const modName = existing?.module || '';
                      if (existing && existing.kind !== 'undefined' && existing.file) {
                        merged.push(existing);
                        if (modName) seenMods.add(modName);
                      } else {
                        const replacement = expandedRoots.find(r => r && r.module === modName && r.kind !== 'undefined');
                        const chosen = replacement || existing;
                        if (chosen) {
                          merged.push(chosen);
                          if (chosen.module) seenMods.add(chosen.module);
                        }
                      }
                    }
                    for (const r of expandedRoots) {
                      if (r && r.module && !seenMods.has(r.module) && r.kind !== 'undefined') {
                        merged.push(r);
                        seenMods.add(r.module);
                      }
                    }
                    treeProjection = Object.freeze({
                      design: treeProjection.design,
                      simulation: Object.freeze(merged),
                    });
                  }
                }
              } catch (simErr) {
                if (simErr && simErr.code === 'AIRTL_REQUEST_SUPERSEDED') throw simErr;
                outCh.appendLine('[warning] Simulation hierarchy unavailable: ' + (simErr && simErr.message ? simErr.message : String(simErr)));
              } finally {
                if (simGraph) gp.freeGraph(simGraph);
              }
            }
          }
          await session.publish(token, {
            proj,
            graph,
            hierarchy: effectiveHierarchy,
            treeProjection,
            source: src,
            vhdlProject: isVhdlProjectGraph,
            hdlFacts: hdlFactsPublished,
            onCheckpoint: result => outCh.appendLine('[checkpoint] ' + JSON.stringify(result)),
          }, opts.savedFiles ? 'save' : 'load');
          if (degradedSlangWarning) provider.setError(degradedSlangWarning);
          pendingGraph = null;
          assertCurrent();
          if (wsRoots.length) {
            await ps.saveCacheAsync(wsRoots[0], src, () => session.valid(token));
          }

          outCh.appendLine(`     解析到 module 定义 ${(effectiveHierarchy.moduleNames || []).length} 个`);
          const countNodes = (n) => 1 + (n && n.children ? n.children.reduce((s, cc) => s + countNodes(cc), 0) : 0);
          if (effectiveHierarchy && effectiveHierarchy.root) outCh.appendLine(`     层次树节点数 ${countNodes(effectiveHierarchy.root)}`);
          // 未找到可读定义的 module 提示（排除预期的原语：全大写器件原语）
          const missing = [];
          if (effectiveHierarchy && effectiveHierarchy.root) {
            (function walk(n) {
              if (n.kind === 'undefined' && n.module) missing.push(n.module);
              (n.children || []).forEach(walk);
            })(effectiveHierarchy.root);
          }
          if (missing.length) outCh.appendLine(`     [提示] 以下模块未找到可读定义：${missing.slice(0, 20).join(', ')}`);
        } catch (e) {
          if (pendingGraph && session.read()?.graph!==pendingGraph) gp.freeGraph(pendingGraph);
          if (e.code === 'AIRTL_REQUEST_SUPERSEDED' || generation !== refreshGeneration) return;
          provider.setError(e.message);
          outCh.appendLine('[error] ' + e.message);
          vscode.window.showErrorMessage(t('读取失败，详见 Output: Vivado Project Explorer。', 'Project loading failed. See Output: Vivado Project Explorer.'));
        }
      }
    );
    } catch(error) {
      if(error.code!=='AIRTL_REQUEST_SUPERSEDED')throw error;
    } finally {session.finish(token);}
  }

  context.subscriptions.push(vscode.commands.registerCommand('vivadoProjectExplorer.refresh', async () => {
    if(!session.read())await session.readReady();provider.refresh();await vscode.commands.executeCommand('vivadoBD.refresh');
  }));
  const {SavedUpdates}=require('./core/savedUpdates');
  const dirtyConflictNotices=new Set();
  const saveUpdates=new SavedUpdates(session.read,(files,state,options)=>doRefresh({savedFiles:files,src:state.source,reloadProject:options.reloadProject}),
    error=>{
      outCh.appendLine('[saved-update] '+error.message);
      if(error.code==='AIRTL_SOURCE_DIRTY_CONFLICT'&&!dirtyConflictNotices.has(pathKey(error.file))){
        dirtyConflictNotices.add(pathKey(error.file));
        vscode.window.showWarningMessage(t('磁盘源码已变化，但编辑器中有未保存修改。保存或关闭该文件后，Airtl 会继续刷新。','Source changed on disk while this editor has unsaved changes. Save or close the file so Airtl can refresh safely.'));
      }
    },file=>(vscode.workspace.textDocuments||[]).find(document=>
      document.uri?.fsPath&&pathKey(document.uri.fsPath)===pathKey(file)));
  context.subscriptions.push(saveUpdates);
  context.subscriptions.push(vscode.commands.registerCommand('vivadoProjectExplorer.updateSaved',files=>saveUpdates.submit(files||[],true)));
  function savedFile(file){
    const state=session.read();if(!state||!file)return;
    const configuration=[...(state.source.mode==='source'?[]:[state.source.path]),...(state.proj.bdFiles||[]).map(f=>f.path),...(state.proj.fileRecords||[]).filter(f=>/\.(?:xci|xcix)$/i.test(f.path||'')).map(f=>f.path)].filter(Boolean);
    if(configuration.some(p=>pathKey(p)===pathKey(file))){void saveUpdates.submit([file],false,{reloadProject:true}).catch(()=>{});return;}
    const dependencies=[...state.graph.paths,...(state.graph.dependencyFiles||[])];
    if(!dependencies.some(p=>pathKey(p)===pathKey(file)))return;
    void saveUpdates.submit([file]).catch(()=>{});
  }
  const resumeSavedFile=document=>{const file=document?.uri?.fsPath;if(file)dirtyConflictNotices.delete(pathKey(file));savedFile(file);};
  if(vscode.workspace.onDidSaveTextDocument)context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(resumeSavedFile));
  if(vscode.workspace.onDidCloseTextDocument)context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(resumeSavedFile));
  if(vscode.workspace.onDidChangeConfiguration)context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event=>{
    if(!event?.affectsConfiguration)return;
    if(['vivadoProjectExplorer.generatedIpImplementationFiles','vivadoProjectExplorer.vivadoPath','airtl.systemverilog.standard','airtl.tcl.vendorLibrary','airtl.tcl.vendorLibraryDirs','airtl.tcl.vendorLibraryFiles'].some(key=>event.affectsConfiguration(key))){
      const state=session.read();if(state)void saveUpdates.submit([state.source.path],false,{reloadProject:true,forceReload:true}).catch(()=>{});
    }
  }));
  context.subscriptions.push(session.subscribe(state => {
    if (!state) {
      fileWatcherPool.removeScope('project-disk');
      return;
    }
    const roots = workspaceRoots();
    const configFiles = [
      ...(state.source.mode === 'source' ? [] : [state.source.path]),
      ...(state.proj.bdFiles || []).map(f => f.path),
      ...(state.proj.fileRecords || []).filter(f => /\.(?:xci|xcix)$/i.test(f.path || '')).map(f => f.path),
    ].filter(Boolean);
    const trackedFiles = [...state.graph.paths, ...(state.graph.dependencyFiles || []), ...configFiles].filter(Boolean);
    const directories = [...roots];
    for (const file of trackedFiles) directories.push(path.dirname(file));
    fileWatcherPool.setScope('project-disk', {
      directories,
      trackedFiles,
      onChange: file => savedFile(file),
    });
  }));
  context.subscriptions.push(vscode.commands.registerCommand('airtl.systemverilog.lint', async document => {
    const target = document || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document);
    try {
      const result = await svLanguageService.runVendorLint(target);
      if (result === false) return;
      if (result && result.exitCode === 0 && result.diagnostics.length === 0)
        vscode.window.showInformationMessage(t('厂商检查完成，未发现诊断。', 'Vendor lint completed with no diagnostics.'));
    } catch (error) {
      outCh.appendLine('[vendor-lint] ' + error.message);
      vscode.window.showErrorMessage(t('厂商检查失败：', 'Vendor lint failed: ') + error.message);
    }
  }));
  // 当前工程来源解析（xpr / tcl / 源文件）——供 BD 面板等查询
  context.subscriptions.push(
    vscode.commands.registerCommand('vivadoProjectExplorer.resolveXpr', () => resolveProjectXpr()),
    vscode.commands.registerCommand('vivadoProjectExplorer.resolveProjectSource', () => resolveProjectSource())
  );
  // 「工程来源」节点里点选某个候选 → 切到该来源并重建树
  context.subscriptions.push(
    vscode.commands.registerCommand('vivadoProjectExplorer.useSource', async (arg) => {
      if (!arg) return;
      const roots = workspaceRoots();
      if (arg.browse) {   // tcl / source 类别兜底：手动浏览文件
        const isTcl = arg.mode === 'tcl';
        const uris = await vscode.window.showOpenDialog({
          canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
          filters: isTcl ? { [t('Tcl 脚本', 'Tcl scripts')]: ['tcl'] } : { [t('HDL 源文件', 'HDL source files')]: ['v', 'sv', 'vhd', 'vhdl'] },
          title: isTcl ? t('选择 Tcl 工程或综合脚本', 'Select Tcl project or synthesis script') : t('选择顶层源文件', 'Select top-level HDL source')
        });
        if (!uris || !uris[0]) return;
        arg = { mode: isTcl ? 'tcl' : 'source', path: uris[0].fsPath };
      }
      if (!arg.mode || !arg.path) return;
      const token=session.begin();
      return doRefresh({ token, src: { mode: arg.mode, path: arg.path }, reloadProject: true });
    })
  );
  // 重新扫描来源列表（刷新顶部「工程来源」节点；不改变当前选择）
  context.subscriptions.push(
    vscode.commands.registerCommand('vivadoProjectExplorer.selectTreeSource', () => doRefresh())
  );
  // 强制重新读取工程（重读来源文件 + 磁盘文件清单）：切换工程/清单异常/想确保与磁盘同步时用。
  context.subscriptions.push(
    vscode.commands.registerCommand('vivadoProjectExplorer.reloadProject', (arg) => {
      let src = null;
      if (arg && arg.mode && arg.path) {
        src = { mode: arg.mode, path: arg.path };
      } else if (arg && arg.source && arg.source.mode && arg.source.path) {
        src = arg.source;
      } else if (arg && arg.command?.arguments?.[0]?.path) {
        src = arg.command.arguments[0];
      } else {
        const selected = sourceTreeView?.selection?.[0];
        if (selected && selected.source) {
          src = selected.source;
        } else if (selected && selected.command?.arguments?.[0]?.path) {
          src = selected.command.arguments[0];
        }
      }
      return doRefresh({ src: src || undefined, reloadProject: true });
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('vivadoProjectExplorer.setProject', async () => {
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
        filters: { 'Vivado Project': ['xpr'] }, title: t('选择 Vivado 工程文件 (.xpr)', 'Select Vivado project file (.xpr)')
      });
      if (uris && uris[0]) {
        // 直接指定某个 .xpr（不经扫描）：写缓存并强制重读
        const roots = workspaceRoots();
        const src = { mode: 'xpr', path: uris[0].fsPath };
        return doRefresh({token:session.begin(),src,reloadProject:true});
      }
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('vivadoProjectExplorer.copyPath', (node) => {
      if (node && node.resourceUri) vscode.env.clipboard.writeText(node.resourceUri.fsPath);
    })
  );

  const adjustLineForUnsavedEdits = (file, line) => {
    if (!file || !Number.isFinite(line) || line <= 0) return line;
    const key = pathKey(file);
    const openDoc = (vscode.workspace.textDocuments || []).find(
      d => d?.uri?.fsPath && pathKey(d.uri.fsPath) === key && d.isDirty
    );
    if (!openDoc) return line;
    const edits = dirtyLineEdits.get(key);
    if (!edits || !edits.length) return line;
    let adjusted = Math.trunc(line);
    for (const edit of edits) {
      if (adjusted > edit.endLine || (adjusted === edit.startLine && edit.delta > 0 && edit.startCol === 0)) {
        adjusted += edit.delta;
      } else if (adjusted > edit.startLine && edit.delta < 0) {
        adjusted = Math.max(edit.startLine, adjusted + edit.delta);
      }
    }
    return Math.max(1, adjusted);
  };

  // 跳转到树快照记录的准确源码位置，不切换到另一种导航目标；若文件存在未保存增删行，仅做纯 UI 行号偏移校正。
  async function gotoDocLocation(file, line, options = {}) {
    if (!file) {
      vscode.window.showInformationMessage(t('该节点无可读源码（原语/加密IP/黑盒），无法跳转。', 'This node has no readable source (primitive, encrypted IP, or black box).'));
      return false;
    }
    const effectiveLine = (!options.alreadyAdjusted && Number.isFinite(line) && line > 0)
      ? adjustLineForUnsavedEdits(file, line)
      : line;
    let stage = 'openTextDocument';
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      stage = 'showTextDocument';
      const editor = await vscode.window.showTextDocument(doc);
      stage = 'selectLocation';
      if (effectiveLine > 0) {
        const clampedLine = Math.min(Math.max(1, Math.trunc(effectiveLine)), Math.max(1, doc.lineCount || Math.trunc(effectiveLine)));
        const pos = new vscode.Position(clampedLine - 1, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
      return true;
    } catch (e) {
      const detail = `[source-navigation] ${stage} ${file}:${effectiveLine}\n${e.stack || e.message || e}`;
      outCh.appendLine(detail);
      vscode.window.showErrorMessage(t('打开文件失败: ', 'Could not open file: ') + file + ':' + effectiveLine + ' (' + stage + ': ' + e.message + ')');
      return false;
    }
  }

  async function resolveSimulationModuleSource(moduleName) {
    const files = provider.files && provider.files.simFiles || [];
    return svLanguageService.findModuleDefinition(moduleName, files, 'simulation');
  }
  async function openSimulationModuleSource(moduleName) {
    const location = await resolveSimulationModuleSource(moduleName);
    if (!location) {
      vscode.window.showInformationMessage(t('仿真源码中未找到模块定义：', 'Module definition not found in simulation sources: ') + moduleName);
      return false;
    }
    return gotoDocLocation(location.file, location.line);
  }

  // 单击：跳到“被例化的位置”（该实例在父模块里例化语句所在文件+行）；顶层退化跳自身定义
  function openInstance(node) {
    // VS Code context-menu commands receive the TreeItem wrapper, while the
    // item's default command passes the raw cell through its arguments.
    node = node && node.cell ? node.cell : node;
    const file = node.instanceFile || node.file;
    const line = node.instanceFile ? node.instanceLine : node.line;
    if (file) return gotoDocLocation(file, line);
    return resolveSimulationModuleSource(node.module).then(location => location
      ? gotoDocLocation(location.file, location.line)
      : gotoDocLocation('', 0));
  }
  // 双击 / 右键：跳到“module 源码定义位置”
  function openDefinition(node) {
    // Context-menu invocation passes ModuleNode; item.command passes its cell.
    node = node && node.cell ? node.cell : node;
    if (node.file) return gotoDocLocation(node.file, node.line);
    return resolveSimulationModuleSource(node.module).then(location => location
      ? gotoDocLocation(location.file, location.line)
      : gotoDocLocation('', 0));
  }

  // VSCode 无原生双击事件，用 time-based 区分：同一节点 350ms 内两次点击判定为双击。
  const DBL_MS = 350;
  let lastClick = { key: null, time: 0 };
  async function onOpenInstance(node) {
    if (!node) return;
    const key = nodeKeyOf(node);
    const now = Date.now();
    // Project Sources 单击只跳到例化源码；双击才打开定义源码和对应的 BD 作用域。
    if (lastClick.key === key && (now - lastClick.time) < DBL_MS) {
      // 双击：第二击立即跳源码定义位置（覆盖单击已跳的例化位置）
      lastClick.key = null;                       // 消费第二次点击
      suppressToggle = key;                       // 标记：随后原生折叠/展开需撤销
      setTimeout(clearSuppress, 500);             // 兜底，避免事件未到达时 flag 卡住
      await openDefinition(node);
      return vscode.commands.executeCommand('vivadoBD.openScopeBg', node);
    } else {
      // 单击：**立即跳例化位置**（不再等 DBL_MS——之前延时 350ms 导致点击反应慢）。
      // 双击判定仍靠 lastClick 时间戳：350ms 内第二击会走上面分支覆盖为跳定义。
      // suppressToggle 立即置位，用于撤销“双击行”时 VSCode 原生附带的折叠/展开。
      lastClick = { key, time: now };
      suppressToggle = key;
      setTimeout(() => {
        if (lastClick.key === key) { lastClick.key = null; suppressToggle = null; }
      }, DBL_MS);
      return openInstance(node); // 立即执行，不等 350ms
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('vivadoProjectExplorer.openInstance', (node) => onOpenInstance(node))
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('vivadoProjectExplorer.openDefinition', (node) => openDefinition(node))
  );
  context.subscriptions.push(vscode.commands.registerCommand(
    'vivadoProjectExplorer.openSimulationModuleSource', moduleName => openSimulationModuleSource(moduleName)));

  // 激活时：始终扫描一次（三模式全扫填充「工程来源」节点）；有缓存来源则直接加载，
  // 没有则不弹窗，等用户在上方「工程来源」节点里点选。
  const refreshDone = (async () => {
    try { await doRefresh(); }
    catch (e) { outCh.appendLine('[refresh] rejected: ' + (e && (e.stack || e.message) || e)); }
  })();

  // AI backend startup is owned by one service and starts only after the project
  // refresh has yielded to the UI event loop.
  const aiEnabled = require('./ai/backends/aiBridge').cfg(vscode, 'ai.enabled', true);
  if (aiEnabled) {
    refreshDone.then(() => new Promise(resolve => setTimeout(resolve, 0))).then(async () => {
      try {
        dshRuntime?.notifyStartupScanSettled?.({ hasProject: Boolean(session.read()?.source), aiEnabled: true });
        await dshRuntime.startSelected({ workspaceDir: workspaceRoot() || '' });
      } catch (error) {
        outCh.appendLine(`[ai] selected backend startup failed: ${String(error?.stack || error)}`);
      }
    });
  } else {
    refreshDone.then(() => {
      try {
        dshRuntime?.notifyStartupScanSettled?.({ hasProject: Boolean(session.read()?.source), aiEnabled: false });
      } catch (_) { /* best-effort panel restore notification */ }
    });
  }
  // Manual tasks use the same selected backend contract as UI workflows.
  context.subscriptions.push(
    vscode.commands.registerCommand('vivadoProjectExplorer.aiInject', async () => {
      const state=session.read();
      if (!state) { vscode.window.showInformationMessage(t('请先选择工程', 'Select a project first')); return; }
      if (typeof dshRuntime?.connect === 'function') {
        const st = await dshRuntime.connect({ interactive: true });
        if (st?.status !== 'connected') return;
      }
      const msg = await vscode.window.showInputBox({ prompt: t('发送任务到当前 AI 会话', 'Send a task to the selected AI Session') });
      if (!msg) return;
      try {
        if (typeof dshRuntime.openPanel === 'function') {
          await dshRuntime.openPanel({ autoSelectLatest: true }).catch(() => {});
        }
        const activeSessionId = dshRuntime.projectBindings?.getSelected?.()?.sessionId || '';
        const result=await dshRuntime.dispatchTask({
          capabilityId:'manual',taskType:'manual',objectId:`manual:${require('crypto').randomUUID()}`,moduleName:'Manual DSH task',
          sourceFile:state.source.path,projectDir:workspaceRoot() || (state.source?.path ? path.dirname(state.source.path) : ''),prompt:msg,
          feature:'manual',preferVisibleSession:true,sessionId:activeSessionId,legacyPayload:{task:msg,timeoutMs:0},
        });
        if (!result?.ok && isToolchainMissingError(result)) return;
        if (result?.sessionId && result.sessionId !== activeSessionId && typeof dshRuntime.openPanel === 'function') {
          void dshRuntime.openPanel({ sessionId: result.sessionId, reveal: false }).catch(() => {});
        }
        const backendLabel = result.backend || result.tool || 'AI';
        const sessionPrefix = String(result.sessionId || '').slice(0, 12);
        const statusLabel = result.status || 'accepted';
        vscode.window.showInformationMessage(t(
          `已发送到 ${backendLabel} 会话 ${sessionPrefix}…（${statusLabel}）`,
          `Sent to ${backendLabel} session ${sessionPrefix}… (${statusLabel})`
        ));
      } catch (e) {
        if (isToolchainMissingError(e)) return;
        vscode.window.showErrorMessage(t('AI 派工失败: ', 'AI dispatch failed: ') + e.message);
      }
    })
  );

  // 图/渲染后端：打一行，出问题能一眼看出跑的哪条路（native 还是 js）。
  try {
    const line = '[backend] ' + gp.describe()
      + (gp.nativeAvailable() ? '' : '  原生库加载失败: ' + gp.nativeError());
    outCh.appendLine(line);
  } catch (e) { /* 诊断日志不影响激活 */ }

  // Workflow TreeView & AI workflow commands (decoupled from BD View).
  const workflowProvider = require('./ai/workflow/workflowProvider').registerWorkflow({
    context,
    vscode,
    dshRuntime,
    output: outCh,
  });

  // Block Design 视图入口（只读订阅底层原生产物事件，与 AI/DSH 平级零耦合）。
  let bdWebview = null;
  bdWebview = require('./rtl-view/bd-layout-routing/webviewProvider');
  bdWebview.activate(context);
  const matchesActiveProject = (active, projectKey) => {
    if (!active) return false;
    if (!projectKey) return true;
    const norm = v => (process.platform === 'win32' ? String(v || '').toLowerCase() : String(v || ''));
    const target = norm(projectKey);
    return target === norm(active.key) ||
      target === norm(active.contextKey) ||
      target === norm(active.sourcePath) ||
      target === norm(active.projectState?.proj?.srcKey);
  };

  dshRuntime.setUiActions({
    openSourceLocation: async (payload, locationArg) => {
      const target = payload && typeof payload === 'object' ? payload : {};
      const targetFile = typeof target.file === 'string' ? target.file : '';
      const rawLine = Number.isFinite(Number(target.line)) ? Math.trunc(Number(target.line)) : 0;
      const location = target.location || locationArg || 'definition';
      const nodeId = target.nodeId || '';
      if (!targetFile) throw new Error('The requested node has no readable source location');
      const effectiveLine = rawLine > 0 ? adjustLineForUnsavedEdits(targetFile, rawLine) : 0;
      const opened = await gotoDocLocation(targetFile, effectiveLine, { alreadyAdjusted: true });
      return { opened: opened !== false, location, nodeId, file: targetFile, line: effectiveLine, dirty: Boolean(target.dirty) };
    },
    locateHierarchyNode: async cell => {
      const nodeId = cell?.nodeId;
      if (!nodeId) throw new Error('The hierarchy node has no stable Slang node ID');
      if (!provider.graph || provider.graph.disposed || !provider.data) throw new Error('Airtl Project Sources has no ready hierarchy view');
      const item = provider.treeItemForNode(nodeId);
      if (!item) throw new Error('The requested node is no longer present in Project Sources');
      await treeView.reveal(item, { select: true, focus: true, expand: true });
      return { located: true, nodeId };
    },
    openBlockView: async cell => {
      const nodeId = cell?.nodeId;
      if (!nodeId) throw new Error('The hierarchy node has no stable Slang node ID');
      if (!provider.graph || provider.graph.disposed) throw new Error('Airtl has no ready graph for Block View');
      const modName = cell.module || cell.moduleName || '';
      const scopeContext = cell.scopeContext || (cell.rootModule
        ? {
          rootModule: cell.rootModule,
          rootParams: cell.rootParams || {},
          instances: Array.isArray(cell.instances) ? cell.instances : [],
          nodeId,
        }
        : undefined);
      const target = {
        nodeId,
        module: modName,
        moduleName: modName,
        instanceFile: cell.instanceFile || cell.file || '',
        instanceLine: cell.instanceLine || cell.line || 0,
        ...(scopeContext ? { scopeContext } : {}),
      };
      const opened = await vscode.commands.executeCommand('vivadoBD.openScope', target);
      return { opened: opened !== false, nodeId, module: modName };
    },
    refreshProjectView: async projectKey => {
      const active = dshRuntime.getProjectContext();
      if (!matchesActiveProject(active, projectKey)) throw new Error('The active Airtl project changed before the view refresh');
      await vscode.commands.executeCommand('vivadoProjectExplorer.refresh');
      return { refreshed: true, projectKey: projectKey || active.key, reparsed: false };
    },
    listSceneNets: async ({ projectKey, ...page } = {}) => {
      const active = dshRuntime.getProjectContext();
      if (!matchesActiveProject(active, projectKey)) throw new Error('The active Airtl project changed before reading Block View nets');
      return vscode.commands.executeCommand('vivadoBD.listSceneNets', { projectKey: projectKey || active.key, ...page });
    },
    highlightSceneNet: async ({ projectKey, ...selection } = {}) => {
      const active = dshRuntime.getProjectContext();
      if (!matchesActiveProject(active, projectKey)) throw new Error('The active Airtl project changed before highlighting the net');
      return vscode.commands.executeCommand('vivadoBD.highlightSceneNet', { projectKey: projectKey || active.key, ...selection });
    },
  });

  // Architecture design: independent document lifecycle and panel. It shares
  // the workspace root only; it does not join the source-project transaction.
  try {
    require('./architecture/panel').registerArchitecture({
      context,
      vscode,
      output: outCh,
      workspaceRoot: workspaceRoot(),
      dshRuntime,
      workflowProvider,
    });
  } catch (e) {
    outCh.appendLine('[architecture] registration failed: ' + String(e && (e.stack || e.message) || e));
  }

  if (process.env.AIRTL_TEST_MODE === '1')
    return { projectTree: provider, systemVerilog: svLanguageService, dshRuntime, workflowProvider, fileWatcherPool };
}

function deactivate() {}

module.exports = { activate, deactivate };
