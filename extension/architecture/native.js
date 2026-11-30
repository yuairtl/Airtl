'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Thin process-boundary client for the native architecture owner.
 *
 * This module deliberately contains no design state and no fallback model.  If
 * the native addon cannot be loaded, callers get an explicit error instead of
 * silently continuing with a JavaScript copy of the design.
 */

function candidates() {
  const list = [];
  if (process.env.AIRTL_ARCH_NATIVE) list.push(process.env.AIRTL_ARCH_NATIVE);
  const local = path.join(__dirname, 'native');
  const release = path.join(__dirname, '..', '..', 'build', 'Release');
  const debug = path.join(__dirname, '..', '..', 'build', 'Debug');
  for (const directory of [local, release, debug]) {
    try {
      const files = fs.readdirSync(directory)
        .filter((name) => /^airtl-architecture.*\.node$/i.test(name))
        .map((name) => path.join(directory, name))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      list.push(...files);
    } catch {}
  }
  list.push(path.join(local, 'airtl-architecture.node'));
  list.push(path.join(release, 'airtl-architecture.node'));
  list.push(path.join(debug, 'airtl-architecture.node'));
  return list;
}

let addon = null;
let addonPath = null;

function load() {
  if (addon) return addon;
  const errors = [];
  for (const candidate of candidates()) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    try {
      addon = require(candidate);
      addonPath = candidate;
      return addon;
    } catch (error) {
      errors.push(`${candidate}: ${error.message}`);
    }
  }
  const error = new Error(`Native architecture addon is unavailable. ${errors.join('; ')}`);
  error.code = 'NATIVE_ARCH_MISSING';
  throw error;
}

class NativeDesign {
  constructor({ managerPath, title = 'Architecture', readOnly = false, dataRoot = null, ownerId = null } = {}) {
    if (!managerPath) {
      const error = new Error('managerPath is required');
      error.code = 'INVALID_ARGUMENT';
      throw error;
    }
    this.addon = load();
    this.handle = this.addon.createEngine();
    this.closed = false;
    try {
      this.open({ managerPath, title, readOnly, dataRoot, ownerId });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  get nativePath() {
    return addonPath;
  }

  invoke(method, params = {}) {
    if (this.closed) {
      const error = new Error('Native design session is closed');
      error.code = 'CLOSED';
      throw error;
    }
    const raw = this.addon.invokeEngine(this.handle, method, JSON.stringify(params || {}));
    const envelope = JSON.parse(raw);
    if (!envelope.ok) {
      const error = new Error(envelope.error?.message || `native ${method} failed`);
      error.code = envelope.error?.code || 'NATIVE_ERROR';
      error.details = envelope.error?.details;
      throw error;
    }
    return envelope.result;
  }

  open(params) {
    return this.invoke('open', params);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.addon.destroyEngine(this.handle); } catch {}
  }

  status() { return this.invoke('status'); }
  getLock() { return this.invoke('get_lock'); }
  overview() { return this.invoke('get_overview'); }
  projection(params) { return this.invoke('get_projection', params); }
  projectSnapshot(params) { return this.invoke('project_snapshot', params); }
  projectChangeSet(params) { return this.invoke('project_change_set', params); }
  module(moduleId) { return this.invoke('get_module', { moduleId }); }
  detail(objectId) { return this.invoke('get_detail', { objectId }); }
  connectionDetail(connectionId) { return this.invoke('get_connection_detail', { connectionId }); }
  context(moduleId, params = {}) { return this.invoke('get_context', { moduleId, ...params }); }
  hierarchy(selection = {}) { return this.invoke('get_hierarchy', { selection }); }
  apply(params) { return this.invoke('apply_operations', params); }
  beginHandoff(params) { return this.invoke('begin_handoff', params); }
  beginEdit(params) { return this.invoke('begin_edit', params); }
  stageTurn(params) { return this.invoke('stage_turn', params); }
  finalizeTurn(params) { return this.invoke('finalize_turn', params); }
  finishEdit(params) { return this.invoke('finish_edit', params); }
  finishAIControl(params) { return this.invoke('finish_ai_control', params); }
  releaseToUser(params) { return this.invoke('release_to_user', params); }
  takeover(params) { return this.invoke('takeover', params); }
  createChangeSet(params) { return this.invoke('create_proposal', params); }
  confirmChanges(params) { return this.invoke('confirm_changes', params); }
  rejectChanges(params) { return this.invoke('reject_changes', params); }
  undo(params) { return this.invoke('undo', params); }
  redo(params) { return this.invoke('redo', params); }
  relayoutAll(params) { return this.invoke('relayout_all', params); }
  relayoutLevel(params) { return this.invoke('relayout_level', params); }
  previewLayoutRoutes(params) { return this.invoke('preview_layout_routes', params); }
  prepareLayoutSnapshot(params) { return this.invoke('prepare_layout_snapshot', params); }
  diff(params) { return this.invoke('get_diff', params); }
  changeSets() { return this.invoke('get_change_sets'); }
  addDecision(params) { return this.invoke('add_decision', params); }
  appendDiscussion(params) { return this.invoke('append_discussion', params); }
  linkDiscussion(params) { return this.invoke('link_discussion', params); }
  discussion(params) { return this.invoke('get_discussion', params); }
  decisions(params) { return this.invoke('get_decisions', params); }
  markDecisionEvidence(params) { return this.invoke('mark_decision_evidence', params); }
  publishRtlSnapshot(params) { return this.invoke('publish_rtl_snapshot', params); }
  unloadRtlProject(params) { return this.invoke('unload_rtl_project', params); }
  linkRtl(params) { return this.invoke('link_rtl', params); }
  unlinkRtl(params) { return this.invoke('unlink_rtl', params); }
  rtlLinks(params) { return this.invoke('rtl_links', params); }
  archLinks(params) { return this.invoke('arch_links', params); }
  history() { return this.invoke('list_history'); }
  restoreHistory(params) { return this.invoke('restore_history', params); }
  restoreSnapshot(params) { return this.invoke('restore_snapshot', params); }
  barrier() { return this.invoke('barrier'); }
  recordCheckpoint(params) { return this.invoke('record_checkpoint', params); }
  reload() { return this.invoke('reload'); }
  getImpact(params = {}) { return this.invoke('get_impact', params); }
  inspectExternalChange() { return this.invoke('inspect_external_change'); }
  recoverExternalChange(params) { return this.invoke('recover_external_change', params); }
  runComplianceCheck(params) { return this.invoke('run_compliance_check', params); }
  listComplianceChecks(params = {}) { return this.invoke('list_compliance_checks', params); }
  getComplianceCheck(params) {
    return this.invoke('get_compliance_check', typeof params === 'string' ? { checkId: params } : (params || {}));
  }
  resolveComplianceReview(params) { return this.invoke('resolve_compliance_review', params); }
  refreshComplianceSources(params) { return this.invoke('refresh_compliance_sources', params); }
}

module.exports = { NativeDesign, load, candidates };
