'use strict';

const STATUS_LABELS = Object.freeze({
  preparing: ['Preparing', '准备中'], accepted: ['Accepted', '已接收'], queued: ['Queued', '排队中'],
  observed: ['Delivered', '已送达'], executing: ['Running', '执行中'], running: ['Running', '执行中'],
  ended: ['Completed', '已完成'], completed: ['Completed', '已完成'],
  failed: ['Failed', '失败'], cancelled: ['Cancelled', '已取消'], rejected: ['Rejected', '已拒绝'], unknown: ['Unknown', '结果未知'],
});
const STATUS_ICONS = Object.freeze({
  preparing: 'loading~spin', accepted: 'circle-large-outline', queued: 'clock', observed: 'check',
  executing: 'loading~spin', running: 'loading~spin', ended: 'pass', completed: 'pass',
  failed: 'error', cancelled: 'debug-stop', rejected: 'warning', unknown: 'question',
});
const CAPABILITY_LABELS = Object.freeze({
  'rtl.full_analysis': ['AI Analyze All RTL', 'AI 全量解析 RTL'],
  'rtl.explain_module': ['Explain Module', 'AI 讲解模块'],
  'workflow.vivado_flow': ['Vivado Flow', 'Vivado 流程'],
  'workflow.export_to_sim': ['Export to Simulation', '导出到仿真'],
  'workflow.ip_port_fetch': ['Fetch IP Ports', '下载 IP 端口定义'],
  'architecture.dispatch': ['Architecture Design', '架构设计'],
  manual: ['Manual Task', '手动任务'],
});

function taskTreeItem(vscode, text, state = 'info', details = '') {
  const item = new vscode.TreeItem(text, vscode.TreeItemCollapsibleState.None);
  item.description = details;
  item.tooltip = details || text;
  item.contextValue = state === 'info' ? 'airtlDshTask.info' : `airtlDshTask.${state}`;
  item.iconPath = new vscode.ThemeIcon(STATUS_ICONS[state] || 'info');
  return item;
}

class DshTaskTreeProvider {
  constructor({ vscode, tasks = null, projectBindings = null } = {}) {
    if (!vscode?.TreeItem) throw new TypeError('VS Code API is required');
    this.vscode = vscode;
    this.tasks = tasks;
    this.projectBindings = projectBindings;
    this._snapshotTasks = [];
    this._currentProject = null;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.disposables = [];
    if (typeof tasks?.subscribe === 'function') {
      this.disposables.push(tasks.subscribe(() => this.refresh()));
    }
    if (typeof projectBindings?.subscribe === 'function') {
      this.disposables.push(projectBindings.subscribe(() => this.refresh()));
    }
  }

  // Push-model updates driven by Ch3 `EventTaskTreeChanged` from airtl-daemon.
  setTasks(taskList) {
    this._snapshotTasks = Array.isArray(taskList) ? taskList.slice() : [];
    this.refresh();
  }

  setProject(project) {
    this._currentProject = project || null;
    this.refresh();
  }

  refresh() { this._onDidChangeTreeData.fire(); }
  getTreeItem(item) { return item; }

  getChildren(element) {
    if (element) return [];
    const project = typeof this.projectBindings?.currentProject === 'function'
      ? this.projectBindings.currentProject()
      : this._currentProject;
    const zh = String(this.vscode.env?.language || '').toLowerCase().startsWith('zh');
    if (!project) return [taskTreeItem(this.vscode, zh ? '先选择 Airtl 工程来源' : 'Select an Airtl project source', 'info')];
    const rawItems = typeof this.tasks?.list === 'function'
      ? this.tasks.list({ projectKey: project.key })
      : this._snapshotTasks.filter(t => !t.projectKey || t.projectKey === project.key);
    const items = [...rawItems].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (!items.length) {
      const emptyItem = taskTreeItem(this.vscode, zh ? '当前工程暂无 DSH 任务' : 'No DSH tasks for this project', 'info');
      emptyItem.tooltip = zh ? '点击打开 DSH Web 面板' : 'Click to open the DSH Web panel';
      emptyItem.command = { command: 'airtl.dsh.openPanel', title: zh ? '打开 DSH Web 面板' : 'Open DSH Web Panel' };
      return [emptyItem];
    }
    return items.map(task => {
      const [en, cn] = STATUS_LABELS[task.status] || [task.status || 'unknown', task.status || 'unknown'];
      const capPair = typeof task.capabilityId === 'string' ? CAPABILITY_LABELS[task.capabilityId] : null;
      const capTitle = capPair ? (zh ? capPair[1] : capPair[0]) : '';
      const title = task.moduleName || task.objectId || capTitle || task.taskId || 'Task';
      const sid = typeof task.sessionId === 'string' ? task.sessionId : '';
      const shortSession = sid.length > 16 ? `${sid.slice(0, 8)}…${sid.slice(-5)}` : sid;
      const hasProgress = Number.isFinite(task.total) && task.total > 1 && Number.isFinite(task.completed);
      const progressText = hasProgress ? `${task.completed}/${task.total}` : '';
      const stepLabel = typeof task.currentLabel === 'string' && task.currentLabel ? task.currentLabel : '';
      const detailParts = [zh ? cn : en];
      if (progressText) detailParts.push(progressText);
      if (stepLabel) detailParts.push(stepLabel);
      if (shortSession) detailParts.push(`Session ${shortSession}`);
      const detail = detailParts.join(' · ');
      const tooltip = [title, detail, task.objectId, task.sourceFile, task.error].filter(Boolean).join('\n');
      const item = taskTreeItem(this.vscode, title, task.status, detail);
      item.tooltip = tooltip;
      item.taskRequestId = task.requestId || task.taskId || '';
      item.sessionId = sid;
      item.command = {
        command: 'airtl.dsh.openTaskSession',
        title: 'Open the task Session',
        arguments: [item.taskRequestId],
      };
      return item;
    });
  }

  dispose() {
    for (const disposable of this.disposables.splice(0)) disposable.dispose?.();
    this._onDidChangeTreeData.dispose?.();
  }
}

module.exports = { DshTaskTreeProvider, taskTreeItem, STATUS_LABELS, STATUS_ICONS };
