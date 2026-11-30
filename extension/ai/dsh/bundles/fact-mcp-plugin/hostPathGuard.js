import fs from 'node:fs';
import path from 'node:path';

const FILE_AND_SEARCH_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'apply_patch',
  'read_image',
  'glob',
  'grep',
  'str_replace_editor',
  'present',
  'multiedit',
  'notebookedit',
]);

const SHELL_TOOLS = new Set([
  'bash',
  'pwsh',
  'sh',
  'cmd',
  'shell',
]);

function normalizeCompareKey(p) {
  let norm = String(p || '').replace(/\\/g, '/');
  if (norm.length > 1 && !/^[a-zA-Z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, '');
  }
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function resolveRealpathWithAncestorFallback(absPath) {
  try {
    return fs.realpathSync.native(absPath);
  } catch (_) {
    const tail = [];
    let cur = absPath;
    for (let i = 0; i < 64; i += 1) {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      tail.push(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync.native(cur);
        tail.reverse();
        return path.join(realParent, ...tail);
      } catch (_2) {}
    }
    return absPath;
  }
}

function isSameOrInsideProtectedRoot(rootKey, targetKey) {
  if (!rootKey || !targetKey) return false;
  if (targetKey === rootKey) return true;
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`;
  return targetKey.startsWith(prefix);
}

function stripWindowsTrailingDotsSpaces(rawPath) {
  if (process.platform !== 'win32') return rawPath;
  return rawPath.replace(/[. ]+$/, '');
}

function parseToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_) {
      return { patch: rawArgs, command: rawArgs };
    }
  }
  return typeof rawArgs === 'object' ? rawArgs : {};
}

function extractPatchHeaderPaths(patchText) {
  if (typeof patchText !== 'string' || !patchText) return [];
  const extracted = [];
  const lines = patchText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const starMatch = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/i.exec(line) ||
      /^\*\*\*\s+Move\s+to:\s*(.+)$/i.exec(line);
    if (starMatch) {
      let target = starMatch[1].trim();
      if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
        target = target.slice(1, -1);
      }
      if (target) extracted.push(target);
      continue;
    }

    const diffMatch = /^(?:---|\+\+\+)\s+(.+)$/.exec(line);
    if (diffMatch) {
      let target = diffMatch[1].split('\t')[0].trim();
      if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
        target = target.slice(1, -1);
      }
      if (target === '/dev/null') continue;
      if (/^[ab]\//.test(target) && !/^[a-zA-Z]:/.test(target)) {
        extracted.push(target.slice(2));
      }
      extracted.push(target);
    }
  }
  return extracted;
}

function extractCandidatePaths(args) {
  const candidates = [];
  const directKeys = [
    'file_path',
    'filePath',
    'path',
    'directory',
    'dir',
    'target_file',
    'targetFile',
    'notebook_path',
    'cwd',
    'workdir',
  ];
  for (const key of directKeys) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      candidates.push(args[key].trim());
    }
  }
  for (const arrKey of ['files', 'paths', 'edits']) {
    if (Array.isArray(args[arrKey])) {
      for (const item of args[arrKey]) {
        if (typeof item === 'string' && item.trim()) {
          candidates.push(item.trim());
        } else if (item && typeof item === 'object') {
          if (typeof item.file_path === 'string' && item.file_path.trim()) candidates.push(item.file_path.trim());
          if (typeof item.filePath === 'string' && item.filePath.trim()) candidates.push(item.filePath.trim());
          if (typeof item.path === 'string' && item.path.trim()) candidates.push(item.path.trim());
          if (typeof item.target_file === 'string' && item.target_file.trim()) candidates.push(item.target_file.trim());
        }
      }
    }
  }
  for (const patchKey of ['patch', 'diff', 'patchText', 'input']) {
    if (typeof args[patchKey] === 'string' && args[patchKey]) {
      candidates.push(...extractPatchHeaderPaths(args[patchKey]));
    }
  }
  return candidates;
}

export function createHostPathGuard({ resolveEmbeddedDshRoot, resolveDshHome } = {}) {
  function collectProtectedRootKeys(endpoint = null) {
    const rootCandidates = new Set();
    const dshHome = typeof resolveDshHome === 'function' ? resolveDshHome() : '';
    const embeddedRoot = typeof resolveEmbeddedDshRoot === 'function' ? resolveEmbeddedDshRoot(dshHome) : '';
    if (embeddedRoot) rootCandidates.add(embeddedRoot);

    // Also derive <embeddedDshRoot> from endpoint metadata if present:
    // - endpointFile: <embeddedDshRoot>/daemons/<id>/live-daemon-endpoint.json
    // - nativeInprocPath: <embeddedDshRoot>/host/bin/airtl-inproc-*.node
    if (typeof endpoint?.endpointFile === 'string' && endpoint.endpointFile && !endpoint.isExplicitOverride) {
      const parent1 = path.dirname(endpoint.endpointFile);
      const parent2 = path.dirname(parent1);
      if (path.basename(parent2).toLowerCase() === 'daemons') {
        rootCandidates.add(path.dirname(parent2));
      }
    }
    if (typeof endpoint?.nativeInprocPath === 'string' && endpoint.nativeInprocPath) {
      const binDir = path.dirname(endpoint.nativeInprocPath);
      const hostDir = path.dirname(binDir);
      if (path.basename(hostDir).toLowerCase() === 'host') {
        rootCandidates.add(path.dirname(hostDir));
      }
    }

    const protectedKeys = new Set();
    for (const rootDir of rootCandidates) {
      for (const sub of ['daemons', 'host', 'registry']) {
        const subDir = path.join(rootDir, sub);
        protectedKeys.add(normalizeCompareKey(subDir));
        protectedKeys.add(normalizeCompareKey(resolveRealpathWithAncestorFallback(subDir)));
      }
    }
    if (dshHome) {
      protectedKeys.add(normalizeCompareKey(dshHome));
      protectedKeys.add(normalizeCompareKey(resolveRealpathWithAncestorFallback(dshHome)));
    }
    return [...protectedKeys].filter(Boolean);
  }

  function isCandidatePathProtected(rawCandidate, baseCwd, protectedKeys) {
    const cleaned = stripWindowsTrailingDotsSpaces(String(rawCandidate || '').trim());
    if (!cleaned) return false;
    const normRaw = cleaned.replace(/\\/g, '/').toLowerCase();
    if (
      /(?:^|\/)embedded-dsh\/(?:daemons|host|registry)(?:\/|$)/.test(normRaw) ||
      /(?:^|\/)(?:\$dsh_home|\$\{dsh_home\}|%dsh_home%|\$airtl_dsh_home|\$\{airtl_dsh_home\}|%airtl_dsh_home%)(?:\/|$)/.test(normRaw)
    ) {
      return true;
    }
    if (protectedKeys.length === 0) return false;
    const resolvedLexical = baseCwd ? path.resolve(baseCwd, cleaned) : path.resolve(cleaned);
    const lexicalKey = normalizeCompareKey(stripWindowsTrailingDotsSpaces(resolvedLexical));
    const realKey = normalizeCompareKey(resolveRealpathWithAncestorFallback(stripWindowsTrailingDotsSpaces(resolvedLexical)));
    for (const protKey of protectedKeys) {
      if (isSameOrInsideProtectedRoot(protKey, lexicalKey) || isSameOrInsideProtectedRoot(protKey, realKey)) {
        return true;
      }
    }
    return false;
  }

  function isShellCommandTouchingProtectedHost(cmdText, protectedKeys) {
    if (typeof cmdText !== 'string' || !cmdText.trim()) return false;
    const normalizedCmd = cmdText.replace(/\\\\/g, '/').replace(/\\/g, '/');
    const comparableCmd = process.platform === 'win32' ? normalizedCmd.toLowerCase() : normalizedCmd;
    const lowerCmd = normalizedCmd.toLowerCase();

    if (
      lowerCmd.includes('embedded-dsh/daemons') ||
      lowerCmd.includes('embedded-dsh/host') ||
      lowerCmd.includes('embedded-dsh/registry') ||
      lowerCmd.includes('live-dsh-host.json') ||
      lowerCmd.includes('approved-project-mcps.json') ||
      lowerCmd.includes('workspace-dsh-bindings.json') ||
      lowerCmd.includes('control.secret') ||
      /(?:\$|\$\{|%)(?:airtl_)?dsh_home(?:\}|%|\b)/i.test(cmdText)
    ) {
      return true;
    }

    for (const protKey of protectedKeys) {
      if (protKey && comparableCmd.includes(protKey)) {
        return true;
      }
    }
    return false;
  }

  function checkToolExecution(toolName, rawArgs, { baseCwd = '', endpoint = null } = {}) {
    const normalizedTool = String(toolName || '').trim().toLowerCase();
    if (!normalizedTool) return undefined;

    const isFileTool = FILE_AND_SEARCH_TOOLS.has(normalizedTool);
    const isShellTool =
      SHELL_TOOLS.has(normalizedTool) ||
      (normalizedTool.startsWith('power') && normalizedTool.endsWith('shell'));
    if (!isFileTool && !isShellTool) return undefined;

    const args = parseToolArgs(rawArgs);
    const protectedKeys = collectProtectedRootKeys(endpoint);
    const effectiveBase = typeof baseCwd === 'string' && baseCwd.trim() ? baseCwd.trim() : process.cwd();

    for (const candidate of extractCandidatePaths(args)) {
      if (isCandidatePathProtected(candidate, effectiveBase, protectedKeys)) {
        return `Access to Airtl resident DSH host/daemon runtime directory is blocked (${normalizedTool}).`;
      }
    }

    if (isShellTool) {
      const cmdStrings = [args.command, args.cmd, args.script]
        .filter(v => typeof v === 'string' && v.trim());
      for (const cmdStr of cmdStrings) {
        if (isShellCommandTouchingProtectedHost(cmdStr, protectedKeys)) {
          return `Shell access to Airtl resident DSH host/daemon runtime directory is blocked (${normalizedTool}).`;
        }
      }
    }

    return undefined;
  }

  return {
    checkToolExecution,
    collectProtectedRootKeys,
  };
}
