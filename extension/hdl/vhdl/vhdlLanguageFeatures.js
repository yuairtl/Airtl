'use strict';
// extension/hdl/vhdlLanguageFeatures.js
//
// Registers VHDL providers against the semantic service. Basic lexical
// colouring stays in the TextMate grammar; these providers only answer
// semantic queries from published facts.

function createProviders(vscode, service, options = {}) {
  const registrations = [];
  const selector = [{ language: 'vhdl', scheme: 'file' }, { language: 'vhdl', scheme: 'untitled' }];
  const enabled = () => !!service && !(options.isEnabled && !options.isEnabled());
  const guard = (method, provider) => async (...args) => {
    if (!enabled()) return null;
    try {
      return await provider(...args);
    } catch (error) {
      if (options.output) options.output.appendLine(`[vhdl-provider] ${method}: ${error.message}`);
      return null;
    }
  };
  const register = (name, provider, ...extra) => {
    const fn = (vscode.languages && typeof vscode.languages[name] === 'function')
      ? vscode.languages[name].bind(vscode.languages)
      : (typeof vscode[name] === 'function' ? vscode[name].bind(vscode) : null);
    if (!fn) return;
    const disposable = fn(selector, provider, ...extra);
    if (disposable) registrations.push(disposable);
  };
  register('registerDefinitionProvider', {
    provideDefinition: guard('definition', (document, position) =>
      service.provideDefinition(document, position)),
  });
  register('registerTypeDefinitionProvider', {
    provideTypeDefinition: guard('typeDefinition', (document, position) =>
      service.provideTypeDefinition(document, position)),
  });
  register('registerReferenceProvider', {
    provideReferences: guard('references', (document, position, context) =>
      service.provideReferences(document, position, context && context.includeDeclaration)),
  });
  register('registerHoverProvider', {
    provideHover: guard('hover', (document, position) => service.provideHover(document, position)),
  });
  register('registerDocumentSymbolProvider', {
    provideDocumentSymbols: guard('documentSymbols', document => service.provideDocumentSymbols(document)),
  });
  register('registerCompletionItemProvider', {
    provideCompletionItems: guard('completion', (document, position) =>
      service.provideCompletion(document, position)),
  }, '.');
  const semanticLegend = typeof vscode.SemanticTokensLegend === 'function' &&
    typeof vscode.SemanticTokensBuilder === 'function'
    ? new vscode.SemanticTokensLegend(
      ['namespace', 'class', 'type', 'typeParameter', 'function', 'parameter', 'variable', 'airtlPort'],
      ['declaration', 'readonly'])
    : null;
  if (semanticLegend) {
    const typeIndex = new Map(semanticLegend.tokenTypes.map((name, i) => [name, i]));
    const modifierIndex = new Map(semanticLegend.tokenModifiers.map((name, i) => [name, i]));
    register('registerDocumentSemanticTokensProvider', {
      provideDocumentSemanticTokens: guard('semanticTokens', async document => {
        const tokens = await service.provideSemanticTokens(document);
        if (!tokens) return null;
        const builder = new vscode.SemanticTokensBuilder(semanticLegend);
        for (const token of tokens) {
          const type = typeIndex.get(token.tokenType);
          if (type === undefined) continue;
          let modMask = 0;
          for (const mod of token.tokenModifiers || []) {
            const idx = modifierIndex.get(mod);
            if (idx !== undefined) modMask |= (1 << idx);
          }
          builder.push(token.line, token.startCharacter, token.length, type, modMask);
        }
        return builder.build();
      }),
    }, semanticLegend);
  }
  // Document lifecycle drives the coordinator's latest-only queue and live diagnostics.
  if (enabled() && typeof service.refreshOpenDocuments === 'function') {
    service.refreshOpenDocuments();
  }
  if (typeof vscode.workspace.onDidOpenTextDocument === 'function') {
    registrations.push(vscode.workspace.onDidOpenTextDocument(document => {
      if (!enabled()) return;
      if (typeof service.refreshDocument === 'function') void service.refreshDocument(document);
    }));
  }
  if (typeof vscode.workspace.onDidChangeTextDocument === 'function') {
    registrations.push(vscode.workspace.onDidChangeTextDocument(event => {
      if (!enabled()) {
        if (typeof service.clearDocument === 'function') service.clearDocument(event.document);
        return;
      }
      service.onDocumentChanged(event.document);
    }));
  }
  if (typeof vscode.workspace.onDidSaveTextDocument === 'function') {
    registrations.push(vscode.workspace.onDidSaveTextDocument(document => {
      if (!enabled()) return;
      service.onDocumentSaved(document);
      if (typeof service.refreshDocument === 'function') void service.refreshDocument(document);
    }));
  }
  if (typeof vscode.workspace.onDidCloseTextDocument === 'function') {
    registrations.push(vscode.workspace.onDidCloseTextDocument(document => {
      if (typeof service.clearDocument === 'function') service.clearDocument(document);
      if (!enabled() || !document || !document.uri) return;
      service.coordinator.invalidate([document.uri.fsPath], 'close');
    }));
  }
  if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
    registrations.push(vscode.workspace.onDidChangeConfiguration(() => {
      if (!enabled()) {
        if (typeof service.clearAllDiagnostics === 'function') service.clearAllDiagnostics();
      } else if (typeof service.refreshOpenDocuments === 'function') {
        service.refreshOpenDocuments();
      }
    }));
  }
  if (typeof service.dispose === 'function') {
    registrations.push({ dispose: () => service.dispose() });
  }
  return registrations;
}

module.exports = { createProviders };
