'use strict';

// Layer `core` shared storage-root resolver for RTL AI analysis artifacts.
// Strictly depends ONLY on Node built-ins (`node:path`) with zero upward imports.

const path = require('node:path');

function normalizeStoragePath(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function resolveAnalysisStorageRoot(context) {
  const workspaceStoragePath = normalizeStoragePath(context?.storageUri?.fsPath);
  const globalStoragePath = normalizeStoragePath(context?.globalStorageUri?.fsPath);
  const primaryRoot = workspaceStoragePath
    ? path.join(workspaceStoragePath, 'rtl-analysis')
    : globalStoragePath;
  const fallbackRoot = globalStoragePath && globalStoragePath !== primaryRoot
    ? globalStoragePath
    : '';
  return { primaryRoot, fallbackRoot };
}

module.exports = {
  resolveAnalysisStorageRoot,
};
