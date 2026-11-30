'use strict';
// extension/hdl/vhdlLanguageService.js
//
// VHDL semantic service. Providers are thin fact queries over the coordinator's
// immutable semantic index: a position resolves to a fact id, and
// definition/type/references/hover/document symbols/completion are projected
// from that id. Nothing here parses VHDL or triggers hierarchy/graph refresh.

const path = require('path');

function pathKey(file) {
  const value = path.resolve(file).replace(/\\/g, '/');
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

// VS Code Position.character counts UTF-16 code units; our facts use the same
// unit once the frontend maps UTF-8 -> UTF-16. This helper only converts a
// Position to a comparable [line, character] pair.
function positionOf(position) {
  return { line: position.line, character: position.character };
}

function containsPosition(fact, position) {
  const source = fact && fact.source;
  if (!source || !source.start || !source.end) return false;
  const target = positionOf(position);
  if (target.line < source.start.line || target.line > source.end.line) return false;
  if (target.line === source.start.line && target.character < source.start.character) return false;
  if (target.line === source.end.line && target.character > source.end.character) return false;
  return true;
}

function rangeFor(vscodeApiOrSource, maybeSource) {
  const hasApi = maybeSource !== undefined;
  const vscodeApi = hasApi ? vscodeApiOrSource : null;
  const source = hasApi ? maybeSource : vscodeApiOrSource;
  if (vscodeApi && typeof vscodeApi.Range === 'function') {
    return new vscodeApi.Range(
      source.start.line,
      source.start.character,
      source.end.line,
      source.end.character,
    );
  }
  return {
    start: { line: source.start.line, character: source.start.character },
    end: { line: source.end.line, character: source.end.character },
  };
}

// A symbol is most specific when its declaration range is the smallest one
// containing the position: that resolves shadowing and nested scopes without
// name-based guessing.
function symbolAt(view, position) {
  const declarations = (view && view.declarations) || [];
  let best = null;
  for (const symbol of declarations) {
    if (!containsPosition(symbol, position)) continue;
    if (!best) { best = symbol; continue; }
    const bestLength = best.source.end.character - best.source.start.character +
      (best.source.end.line - best.source.start.line) * 100000;
    const length = symbol.source.end.character - symbol.source.start.character +
      (symbol.source.end.line - symbol.source.start.line) * 100000;
    if (length < bestLength) best = symbol;
  }
  return best;
}

function referenceAt(view, position) {
  const references = (view && view.references) || [];
  let best = null;
  for (const reference of references) {
    if (!containsPosition(reference, position)) continue;
    if (!best || (reference.source.start.character > best.source.start.character)) best = reference;
  }
  return best;
}

function symbolById(view, id) {
  if (!id || !view || !view.index) return null;
  return view.index.symbols.get(id) ||
    (view.index.ports && view.index.ports.get(id)) ||
    (view.index.types && view.index.types.get(id)) || null;
}

function resolveSymbolAt(view, position) {
  if (!view) return { symbol: null, reference: null };
  const reference = referenceAt(view, position);
  if (reference && reference.resolution === 'bound' && reference.targetSymbolId) {
    const target = symbolById(view, reference.targetSymbolId);
    if (target) return { symbol: target, reference };
  }
  const symbol = symbolAt(view, position);
  if (symbol) return { symbol, reference: null };
  return { symbol: null, reference: reference || null };
}

function semanticKindFor(kind) {
  switch (kind) {
    case 'port': return { tokenType: 'airtlPort' };
    case 'signal': return { tokenType: 'variable' };
    case 'variable': return { tokenType: 'variable' };
    case 'constant': return { tokenType: 'variable', modifiers: ['readonly'] };
    case 'generic': return { tokenType: 'parameter' };
    case 'type':
    case 'subtype': return { tokenType: 'type' };
    case 'entity':
    case 'component': return { tokenType: 'class' };
    case 'package': return { tokenType: 'namespace' };
    case 'subprogram':
    case 'function':
    case 'procedure': return { tokenType: 'function' };
    default: return null;
  }
}

class VhdlLanguageService {
  constructor(vscode, coordinator, options = {}) {
    this.vscode = vscode;
    this.coordinator = coordinator;
    this.output = options.output || null;
    this.viewFor = options.viewFor || (async document => coordinator.analyzeEditorDocument(document));
    this.collection = (vscode && vscode.languages &&
      typeof vscode.languages.createDiagnosticCollection === 'function')
      ? vscode.languages.createDiagnosticCollection('airtl-vhdl')
      : null;
    this._subscriptions = [];
    if (coordinator && typeof coordinator.onEditorView === 'function') {
      this._subscriptions.push(coordinator.onEditorView((document, view) => {
        this.publishDiagnostics(document, view);
      }));
    }
    if (coordinator && typeof coordinator.onProjectPublished === 'function') {
      this._subscriptions.push(coordinator.onProjectPublished(() => {
        this.refreshOpenDocuments();
      }));
    }
  }

  isVhdlDocument(document) {
    return !!document && document.languageId === 'vhdl';
  }

  diagnosticLevel(severity) {
    const levels = this.vscode && this.vscode.DiagnosticSeverity;
    const text = String(severity || '').toLowerCase();
    if (!levels) return text || 'error';
    if (text === 'warning' || text === 'warn') return levels.Warning;
    if (text === 'info' || text === 'information') return levels.Information;
    if (text === 'hint') return levels.Hint;
    return levels.Error;
  }

  publishDiagnostics(document, view) {
    if (!this.collection || !document || !document.uri) return;
    if (view && view.status === 'unavailable' &&
        view.reason === 'VHDL analysis is disabled by configuration') {
      this.collection.delete(document.uri);
      return;
    }
    if (!view || document.isClosed) return;
    const docPath = document.uri.fsPath ? pathKey(document.uri.fsPath) : '';
    const diagnostics = [];
    for (const item of view.diagnostics || []) {
      if (!item) continue;
      const loc = item.location || item.source || null;
      const locPath = loc && loc.path ? pathKey(loc.path) : '';
      if (docPath && locPath && locPath !== docPath) continue;
      if (docPath && !locPath) continue;
      const startLine = Math.max(0, Number(loc && loc.start && loc.start.line) || 0);
      const startChar = Math.max(0, Number(loc && loc.start && loc.start.character) || 0);
      const rawEndLine = Number(loc && loc.end && loc.end.line);
      const rawEndChar = Number(loc && loc.end && loc.end.character);
      const endLine = Number.isFinite(rawEndLine) ? Math.max(startLine, rawEndLine) : startLine;
      let endChar = Number.isFinite(rawEndChar) ? Math.max(0, rawEndChar) : startChar + 1;
      if (endLine === startLine && endChar <= startChar) endChar = startChar + 1;
      const range = this.rangeFor({
        start: { line: startLine, character: startChar },
        end: { line: endLine, character: endChar },
      });
      const level = this.diagnosticLevel(item.severity);
      const message = item.message || 'VHDL diagnostic';
      const diag = typeof this.vscode.Diagnostic === 'function'
        ? new this.vscode.Diagnostic(range, message, level)
        : { range, message, severity: level };
      diag.source = 'airtl-vhdl';
      if (item.code) diag.code = item.code;
      diagnostics.push(diag);
    }
    this.collection.set(document.uri, diagnostics);
  }

  clearDocument(document) {
    if (!this.collection || !document || !document.uri) return;
    this.collection.delete(document.uri);
  }

  clearAllDiagnostics() {
    if (this.collection) this.collection.clear();
  }

  async refreshDocument(document) {
    if (!this.isVhdlDocument(document) || document.isClosed) return null;
    return this.view(document);
  }

  refreshOpenDocuments() {
    const docs = (this.vscode && this.vscode.workspace &&
      Array.isArray(this.vscode.workspace.textDocuments))
      ? this.vscode.workspace.textDocuments : [];
    for (const doc of docs) {
      if (this.isVhdlDocument(doc) && !doc.isClosed) {
        void this.refreshDocument(doc);
      }
    }
  }

  async view(document) {
    if (!this.isVhdlDocument(document)) return null;
    try {
      const result = await this.viewFor(document);
      if (result) this.publishDiagnostics(document, result);
      return result;
    } catch (error) {
      if (this.output) this.output.appendLine(`[vhdl] ${document.uri && document.uri.fsPath}: ${error.message}`);
      return null;
    }
  }

  rangeFor(source) {
    return rangeFor(this.vscode, source);
  }

  async provideDefinition(document, position) {
    if (!this.isVhdlDocument(document)) return null;
    const view = await this.view(document);
    if (!view) return null;
    const resolved = resolveSymbolAt(view, position);
    const symbol = resolved.symbol;
    if (!symbol || !symbol.source) return null;
    return [new this.vscode.Location(this.vscode.Uri.file(symbol.source.path), this.rangeFor(symbol.source))];
  }

  async provideTypeDefinition(document, position) {
    if (!this.isVhdlDocument(document)) return null;
    const view = await this.view(document);
    if (!view) return null;
    const resolved = resolveSymbolAt(view, position);
    const symbol = resolved.symbol;
    if (!symbol) return null;
    const typeId = symbol.effectiveTypeId || symbol.declaredTypeId;
    if (!typeId) return null;
    const type = view.index && view.index.types ? view.index.types.get(typeId) : null;
    if (!type || !type.source) return null;
    return [new this.vscode.Location(this.vscode.Uri.file(type.source.path), this.rangeFor(type.source))];
  }

  async provideReferences(document, position, includeDeclaration) {
    if (!this.isVhdlDocument(document)) return null;
    const view = await this.view(document);
    if (!view) return null;
    const resolved = resolveSymbolAt(view, position);
    const targetId = resolved.symbol ? resolved.symbol.id
      : (resolved.reference && resolved.reference.targetSymbolId ? resolved.reference.targetSymbolId : '');
    if (!targetId) return null;
    const locations = [];
    if (includeDeclaration) {
      const indexedDecl = symbolById(view, targetId);
      const declarations = indexedDecl
        ? [indexedDecl]
        : (view.declarations || []).filter(item => item.id === targetId);
      for (const declaration of declarations) {
        if (!declaration.source) continue;
        locations.push(new this.vscode.Location(this.vscode.Uri.file(declaration.source.path),
          this.rangeFor(declaration.source)));
      }
    }
    const allReferences = view.index && view.index.references && typeof view.index.references.values === 'function'
      ? view.index.references.values()
      : (view.references || []);
    for (const item of allReferences) {
      if (item.resolution !== 'bound' || item.targetSymbolId !== targetId || !item.source) continue;
      locations.push(new this.vscode.Location(this.vscode.Uri.file(item.source.path),
        this.rangeFor(item.source)));
    }
    return locations;
  }

  async provideHover(document, position) {
    if (!this.isVhdlDocument(document)) return null;
    const view = await this.view(document);
    if (!view) return null;
    const resolved = resolveSymbolAt(view, position);
    const symbol = resolved.symbol;
    if (!symbol) return null;
    const kind = symbol.symbolKind || symbol.kind || 'symbol';
    const parts = [];
    parts.push(`${kind} ${symbol.name}`);
    if (symbol.mode) parts.push(`mode: ${symbol.mode}`);
    if (symbol.typeName) parts.push(`type: ${symbol.typeName}`);
    if (symbol.width !== null && symbol.width !== undefined) {
      parts.push(`width: ${symbol.width}${symbol.widthStatus && symbol.widthStatus !== 'resolved'
        ? ` (${symbol.widthStatus})` : ''}`);
    }
    if (symbol.rangeText) parts.push(`range: ${symbol.rangeText}`);
    if ((kind === 'entity' || kind === 'component') && symbol.definitionId &&
        view.index && view.index.ports) {
      const entityPorts = [];
      for (const port of view.index.ports.values()) {
        if (!port || port.definitionId !== symbol.definitionId) continue;
        const typeDesc = port.typeName ? ` ${port.typeName}` : '';
        const widthDesc = port.width > 0 ? ` (${port.width}b)` : '';
        entityPorts.push(`  ${port.name} : ${port.mode || 'in'}${typeDesc}${widthDesc}`);
      }
      if (entityPorts.length) parts.push(`ports:\n${entityPorts.join('\n')}`);
    }
    if (symbol.widthStatus && symbol.widthStatus === 'unknown') {
      parts.push('width is unknown because the declaration does not resolve a constant width');
    }
    if (view.completeness === 'partial') parts.push('analysis is partial; some facts are unavailable');
    return new this.vscode.Hover({ language: 'vhdl', value: parts.join('\n') });
  }

  async provideSemanticTokens(document) {
    if (!this.isVhdlDocument(document)) return [];
    const view = await this.view(document);
    if (!view) return [];
    const tokens = [];
    for (const decl of view.declarations || []) {
      if (!decl.source || !decl.source.start) continue;
      const kind = semanticKindFor(decl.symbolKind || decl.kind);
      if (kind) {
        tokens.push({
          line: decl.source.start.line,
          startCharacter: decl.source.start.character,
          length: decl.source.end && decl.source.end.line === decl.source.start.line
            ? Math.max(1, decl.source.end.character - decl.source.start.character)
            : Math.max(1, (decl.name || '').length),
          tokenType: kind.tokenType,
          tokenModifiers: kind.modifiers || [],
        });
      }
    }
    for (const ref of view.references || []) {
      if (ref.resolution !== 'bound' || !ref.targetSymbolId || !ref.source || !ref.source.start) continue;
      const target = symbolById(view, ref.targetSymbolId);
      if (!target) continue;
      const kind = semanticKindFor(target.symbolKind || target.kind);
      if (kind) {
        tokens.push({
          line: ref.source.start.line,
          startCharacter: ref.source.start.character,
          length: ref.source.end && ref.source.end.line === ref.source.start.line
            ? Math.max(1, ref.source.end.character - ref.source.start.character)
            : 1,
          tokenType: kind.tokenType,
          tokenModifiers: kind.modifiers || [],
        });
      }
    }
    tokens.sort((a, b) => a.line !== b.line ? a.line - b.line : a.startCharacter - b.startCharacter);
    return tokens;
  }

  async provideDocumentSymbols(document) {
    if (!this.isVhdlDocument(document)) return null;
    const view = await this.view(document);
    if (!view) return null;
    const symbols = [];
    for (const symbol of view.declarations || []) {
      if (!symbol.source) continue;
      const kind = this.symbolKind(symbol);
      if (kind === null) continue;
      symbols.push(new this.vscode.DocumentSymbol(symbol.name, symbol.typeName || '',
        kind, this.rangeFor(symbol.source), this.rangeFor(symbol.source)));
    }
    return symbols;
  }

  async provideCompletion(document, position) {
    if (!this.isVhdlDocument(document)) return null;
    const view = await this.view(document);
    if (!view) return null;
    const items = [];
    const kind = this.vscode.CompletionItemKind;
    // Completion is a projection of published declarations for the open
    // document (ports, signals, constants, generics, variables and types).
    // It never elaborates the graph per keystroke.
    for (const symbol of view.declarations || []) {
      const category = symbol.symbolKind || symbol.kind;
      let itemKind = null;
      if (category === 'port' || category === 'signal' || category === 'variable' ||
          category === 'constant' || category === 'generic' || category === 'alias') {
        itemKind = kind.Variable;
      } else if (category === 'type' || category === 'subtype') {
        itemKind = kind.Class;
      }
      if (itemKind === null) continue;
      items.push({ label: symbol.name, kind: itemKind,
        detail: symbol.typeName || '', insertText: symbol.name });
      if (items.length >= 256) break;
    }
    return items;
  }

  symbolKind(symbol) {
    const kinds = this.vscode.SymbolKind;
    switch (symbol.symbolKind || symbol.kind) {
      case 'signal': return kinds.Variable;
      case 'variable': return kinds.Variable;
      case 'constant': return kinds.Constant;
      case 'generic': return kinds.TypeParameter;
      case 'port': return kinds.Field;
      case 'type': return kinds.Class;
      case 'component': return kinds.Class;
      case 'subprogram': return kinds.Function;
      case 'alias': return kinds.Variable;
      default: return null;
    }
  }

  onDocumentChanged(document) {
    if (!this.isVhdlDocument(document)) return;
    this.coordinator.onDocumentChanged(document);
  }

  onDocumentSaved(document) {
    if (!this.isVhdlDocument(document)) return;
    this.coordinator.onDocumentSaved(document);
  }

  dispose() {
    for (const sub of this._subscriptions) {
      try { if (sub && typeof sub.dispose === 'function') sub.dispose(); } catch (_) {}
    }
    this._subscriptions.length = 0;
    if (this.collection) {
      try { this.collection.clear(); } catch (_) {}
      try { this.collection.dispose(); } catch (_) {}
      this.collection = null;
    }
  }
}

module.exports = { VhdlLanguageService, containsPosition, symbolAt, referenceAt, rangeFor };
