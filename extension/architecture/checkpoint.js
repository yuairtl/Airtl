'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ensureDir, atomicWriteJson, nowIso, sha256, safeFilePart, deepClone } = require('./util');

/**
 * Local-only checkpoint adapter.
 *
 * Git is used at exactly two boundaries: freezing the design handed to an AI
 * task, and freezing the AI candidate on return. It is never called by undo,
 * autosave, confirmation or an ordinary edit. The repository lives under
 * <design>/.local/history and has no remote.
 */
class CheckpointAdapter {
  constructor({ designDir, gitBin = 'git' }) {
    this.designDir = designDir;
    this.gitBin = gitBin;
    this.historyDir = path.join(designDir, '.local', 'history');
    this.indexFile = path.join(designDir, 'checkpoints.json');
  }

  ensureRepo() {
    ensureDir(this.historyDir);
    if (!fs.existsSync(path.join(this.historyDir, '.git'))) {
      this.git(['init', '--quiet'], this.historyDir);
      this.git(['config', 'user.name', 'Airtl Architecture'], this.historyDir);
      this.git(['config', 'user.email', 'airtl-architecture@local'], this.historyDir);
    }
  }

  git(args, cwd = this.historyDir) {
    return execFileSync(this.gitBin, args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  list() {
    try {
      return JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
    } catch (error) {
      if (error && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  _writeIndex(entries) {
    atomicWriteJson(this.indexFile, entries);
  }

  _prunedDesign(design, checkpointMeta) {
    const pruned = deepClone(design);
    delete pruned.checkpoints;
    // Runtime-only data never enters a checkpoint.
    delete pruned.runtime;
    // Operation history is local undo data, not part of the frozen design.
    delete pruned.history;
    return { checkpoint: checkpointMeta, design: pruned };
  }

  _writeBundle(checkpointDir, design, meta) {
    ensureDir(path.join(checkpointDir, 'model'));
    ensureDir(path.join(checkpointDir, 'views'));
    ensureDir(path.join(checkpointDir, 'discussions'));
    ensureDir(path.join(checkpointDir, 'decisions'));
    const bundle = this._prunedDesign(design, meta);
    atomicWriteJson(path.join(checkpointDir, 'manifest.json'), {
      schemaVersion: 2,
      checkpointId: meta.checkpointId,
      kind: meta.kind,
      designId: design.designId,
      revisionId: meta.revisionId,
      proposalId: meta.proposalId || null,
      taskId: meta.taskId,
      createdAt: meta.createdAt,
      designSha256: sha256(bundle.design),
    });
    atomicWriteJson(path.join(checkpointDir, 'model', 'design.json'), bundle.design);
    const revision = design.revisions[meta.revisionId] || design.revisions[design.headRevisionId];
    atomicWriteJson(path.join(checkpointDir, 'views', 'layout.json'), revision?.views || {});
    const messageFile = path.join(checkpointDir, 'discussions', 'messages.jsonl');
    fs.writeFileSync(
      messageFile,
      (design.discussions || []).map((message) => JSON.stringify(message)).join('\n') + (design.discussions?.length ? '\n' : ''),
      'utf8',
    );
    atomicWriteJson(path.join(checkpointDir, 'decisions', 'decisions.json'), design.decisions || []);
    return bundle;
  }

  capture({ kind, taskId, revisionId, proposalId = null, design, reason = '' }) {
    if (!['input', 'output'].includes(kind)) throw Object.assign(new Error(`Unknown checkpoint kind ${kind}`), { code: 'INVALID_CHECKPOINT_KIND' });
    if (!taskId) throw Object.assign(new Error('A checkpoint requires a taskId'), { code: 'TASK_ID_REQUIRED' });
    this.ensureRepo();
    const createdAt = nowIso();
    const checkpointId = `cp_${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const meta = {
      checkpointId,
      kind,
      taskId,
      revisionId,
      proposalId,
      createdAt,
      reason,
      historyDir: this.historyDir,
    };
    const checkpointDir = path.join(this.historyDir, 'checkpoints', safeFilePart(checkpointId));
    this._writeBundle(checkpointDir, design, meta);
    this.git(['add', '-A']);
    this.git(['commit', '--quiet', '--allow-empty', '-m', `architecture ${kind} checkpoint ${checkpointId}`]);
    const oid = this.git(['rev-parse', 'HEAD']);
    meta.commitOid = oid;
    meta.directory = checkpointDir;
    const entries = this.list();
    entries.push(meta);
    this._writeIndex(entries);
    atomicWriteJson(path.join(checkpointDir, 'commit.json'), { checkpointId, commitOid: oid, createdAt });
    return meta;
  }

  captureInput({ taskId, revisionId, proposalId = null, design, reason = 'handoff to AI' }) {
    return this.capture({ kind: 'input', taskId, revisionId, proposalId, design, reason });
  }

  captureOutput({ taskId, revisionId, proposalId = null, design, reason = 'AI candidate returned' }) {
    return this.capture({ kind: 'output', taskId, revisionId, proposalId, design, reason });
  }

  read(checkpointId) {
    const entry = this.list().find((item) => item.checkpointId === checkpointId);
    if (!entry) throw Object.assign(new Error(`Checkpoint ${checkpointId} not found`), { code: 'CHECKPOINT_MISSING' });
    const checkpointDir = entry.directory;
    return {
      ...entry,
      manifest: JSON.parse(fs.readFileSync(path.join(checkpointDir, 'manifest.json'), 'utf8')),
      design: JSON.parse(fs.readFileSync(path.join(checkpointDir, 'model', 'design.json'), 'utf8')),
      layout: JSON.parse(fs.readFileSync(path.join(checkpointDir, 'views', 'layout.json'), 'utf8')),
      decisions: JSON.parse(fs.readFileSync(path.join(checkpointDir, 'decisions', 'decisions.json'), 'utf8')),
    };
  }

  verify(checkpointId) {
    const entry = this.list().find((item) => item.checkpointId === checkpointId);
    if (!entry) return { ok: false, error: 'checkpoint not found' };
    try {
      const current = this.git(['rev-parse', 'HEAD']);
      const tree = this.git(['rev-parse', `${entry.commitOid}^{tree}`]);
      let parent = null;
      try {
        parent = this.git(['rev-parse', `${entry.commitOid}^`]);
      } catch {
        parent = null;
      }
      return { ok: Boolean(entry.commitOid), checkpointId, commitOid: entry.commitOid, head: current, tree, parent };
    } catch (error) {
      return { ok: false, checkpointId, error: String(error.message || error) };
    }
  }
}

module.exports = { CheckpointAdapter };
