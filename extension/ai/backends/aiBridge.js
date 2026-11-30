'use strict';

const gc = require('../../core/globalConfig');

function cfg(vscode, key, dft) {
  try {
    const conf = vscode.workspace.getConfiguration('vivadoProjectExplorer');
    const ins = conf.inspect(key);
    if (ins && (ins.globalValue !== undefined || ins.workspaceValue !== undefined || ins.workspaceFolderValue !== undefined)) {
      const v = conf.get(key);
      if (v !== undefined && v !== null) return v;
    }
  } catch (_) { /* Outside VS Code host (tests/CLI). */ }
  try {
    const rootCfg = gc.getConfig() || {};
    const segs = String(key).split('.');
    let node = rootCfg;
    for (const seg of segs) {
      if (node === undefined || node === null) { node = undefined; break; }
      node = node[seg];
    }
    if ((node === undefined || node === null) && segs[0] !== 'ai' && rootCfg.ai && typeof rootCfg.ai === 'object') {
      let alt = rootCfg.ai;
      for (const seg of segs) {
        if (alt === undefined || alt === null) { alt = undefined; break; }
        alt = alt[seg];
      }
      node = alt;
    }
    if (node !== undefined && node !== null) return node;
  } catch (_) { /* Fallback to default. */ }
  return dft;
}

function getSelectedTool(vscode) {
  return cfg(vscode, 'ai.tool', 'dsh');
}

module.exports = { cfg, getSelectedTool };
