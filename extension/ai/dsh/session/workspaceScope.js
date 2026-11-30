'use strict';

const path = require('node:path');

function isWithinDirectory(directoryPath, candidatePath) {
  const root = path.resolve(directoryPath);
  const candidate = path.resolve(candidatePath);
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function resolveWorkspaceFolder(vscode, sourcePath = '') {
  const folders = vscode?.workspace?.workspaceFolders;
  if (!Array.isArray(folders) || folders.length === 0)
    throw new Error('Open the Airtl project in a VS Code workspace folder before using its DSH Session');
  const entries = folders.map(folder => ({ folder, directory: folder?.uri?.fsPath }))
    .filter(entry => typeof entry.directory === 'string' && entry.directory.trim())
    .map(entry => ({ ...entry, directory: path.resolve(entry.directory) }));
  if (entries.length !== folders.length)
    throw new Error('A VS Code workspace folder has no filesystem path for the DSH Workspace');
  if (entries.length === 1) return entries[0].folder;

  const candidate = typeof sourcePath === 'string' && sourcePath.trim() ? path.resolve(sourcePath) : '';
  const matches = candidate
    ? entries.filter(entry => isWithinDirectory(entry.directory, candidate)).sort((a, b) => b.directory.length - a.directory.length)
    : [];
  if (matches.length) return matches[0].folder;
  throw new Error('This VS Code workspace has multiple folders; select an Airtl source inside the folder whose DSH Session you want to use');
}

function workspaceFolderPath(vscode, sourcePath = '') {
  const folder = resolveWorkspaceFolder(vscode, sourcePath);
  const value = folder?.uri?.fsPath;
  if (typeof value !== 'string' || !value.trim()) throw new Error('The selected VS Code workspace folder has no filesystem path');
  return path.resolve(value);
}

function sameDirectory(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

module.exports = { isWithinDirectory, resolveWorkspaceFolder, workspaceFolderPath, sameDirectory };
