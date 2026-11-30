'use strict';

// Browser-side presentation helper for persisted RTL-analysis citation metadata
// inside the Block Design webview (runs in webview DOM; zero business logic).

(function expose(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.airtlEvidenceCitation = api;
})(typeof window === 'object' ? window : globalThis, () => {
  const VERSION_PATTERN = /^[0-9a-f]{64}$/;
  const isLine = value => Number.isSafeInteger(value) && value >= 1;

  function basename(file) {
    const normalized = String(file || '').replace(/\\/g, '/');
    const index = normalized.lastIndexOf('/');
    return index >= 0 ? normalized.slice(index + 1) : normalized;
  }

  function sanitizeCitation(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const evidenceId = typeof value.evidenceId === 'string' ? value.evidenceId.trim() : '';
    const file = typeof value.path === 'string' ? value.path.trim() : '';
    if (!evidenceId || !file || !VERSION_PATTERN.test(String(value.version || ''))) return null;
    if (value.body !== undefined || value.source !== undefined || value.text !== undefined) return null;
    if (!isLine(value.startLine) || !isLine(value.endLine) || value.endLine < value.startLine) return null;
    return { evidenceId, path: file, version: value.version, startLine: value.startLine, endLine: value.endLine };
  }

  function normalizeCitations(value) {
    if (!Array.isArray(value)) return [];
    const unique = new Map();
    for (const item of value) {
      const citation = sanitizeCitation(item);
      if (citation && !unique.has(citation.evidenceId)) unique.set(citation.evidenceId, citation);
    }
    return [...unique.values()];
  }

  const citationCache = typeof WeakMap === 'function' ? new WeakMap() : null;

  function citationMapFor(result) {
    if (!result || typeof result !== 'object') return new Map();
    const raw = result.citations;
    if (citationCache) {
      const cached = citationCache.get(result);
      if (cached && cached.src === raw) return cached.map;
    }
    const map = new Map();
    for (const citation of normalizeCitations(raw)) {
      map.set(citation.evidenceId, citation);
    }
    if (citationCache) citationCache.set(result, { src: raw, map });
    return map;
  }

  function citationFor(result, evidenceId) {
    if (!result || typeof evidenceId !== 'string' || !evidenceId) return null;
    return citationMapFor(result).get(evidenceId) || null;
  }

  function describeCitation(citation) {
    if (!citation) return null;
    const range = citation.startLine === citation.endLine
      ? String(citation.startLine) : `${citation.startLine}-${citation.endLine}`;
    return {
      evidenceId: citation.evidenceId,
      label: `${basename(citation.path)}:${range}`,
      location: `${citation.path}:${citation.startLine}-${citation.endLine}`,
      path: citation.path,
      startLine: citation.startLine,
      endLine: citation.endLine,
    };
  }

  function evidenceRows(result, evidenceIds) {
    const ids = Array.isArray(evidenceIds) ? evidenceIds : [];
    const rows = [];
    if (!ids.length) return rows;
    const map = citationMapFor(result);
    for (const id of ids) {
      if (typeof id !== 'string' || !id) continue;
      const described = describeCitation(map.get(id) || null);
      rows.push({
        evidenceId: id,
        label: described ? described.label : '',
        location: described ? described.location : '',
        navigable: false,
        hasLocation: !!described,
      });
    }
    return rows;
  }

  function evidenceLabel(result, evidenceId) {
    if (typeof evidenceId !== 'string' || !evidenceId) return '';
    const described = describeCitation(citationFor(result, evidenceId));
    return described ? `${described.location} [${described.evidenceId}]` : evidenceId;
  }

  function appendEvidenceRows(documentApi, parent, result, evidenceIds, options = {}) {
    const rows = evidenceRows(result, evidenceIds);
    if (!rows.length) return 0;
    const tag = typeof options.tag === 'string' && options.tag ? options.tag : 'small';
    const className = typeof options.className === 'string' && options.className ? options.className : '';
    const prefix = typeof options.prefix === 'string' && options.prefix ? `${options.prefix}: ` : '';
    const el = documentApi.createElement(tag);
    if (className) el.className = className;
    el.textContent = prefix + rows.map(row => (
      row.hasLocation ? `${row.location} [${row.evidenceId}]` : row.evidenceId
    )).join(', ');
    parent.appendChild(el);
    return rows.length;
  }

  return {
    sanitizeCitation,
    normalizeCitations,
    citationFor,
    describeCitation,
    evidenceRows,
    evidenceLabel,
    appendEvidenceRows,
  };
});
