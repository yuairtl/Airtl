'use strict';

// Thin Layer 4 SystemVerilog/Verilog formatter wrapper.
// All physical-token structural layout and horizontal spacing execute in
// native C++ (`svFormatNative` via `core/native-bridge` fast-parse lane).

let sharedNativeBridge = null;
function getNativeBridge() {
  if (!sharedNativeBridge) sharedNativeBridge = require('../../core/native-bridge');
  return sharedNativeBridge;
}

function charAtByte(coord, textLength, byteOffset) {
  if (coord.isPureAscii) return Math.max(0, Math.min(textLength, byteOffset));
  const bytes = coord.bytes;
  let lo = 0;
  let hi = bytes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (bytes[mid] <= byteOffset) lo = mid;
    else hi = mid - 1;
  }
  return Math.min(textLength, lo);
}

function coordTableFor(text) {
  const utf8Length = Buffer.byteLength(text, 'utf8');
  if (utf8Length === text.length) {
    return { utf8Length, isPureAscii: true, bytes: [] };
  }
  const nativeIdx = getNativeBridge().utf8CoordIndex(text);
  const rawBytes = nativeIdx && nativeIdx.bytes ? nativeIdx.bytes : [];
  return {
    utf8Length: Number(nativeIdx && nativeIdx.utf8Length) || 0,
    isPureAscii: rawBytes.length === 0,
    bytes: rawBytes,
  };
}

async function coordTableForAsync(text) {
  const utf8Length = Buffer.byteLength(text, 'utf8');
  if (utf8Length === text.length) {
    return { utf8Length, isPureAscii: true, bytes: [] };
  }
  const bridge = getNativeBridge();
  const nativeIdx = typeof bridge.utf8CoordIndexAsync === 'function'
    ? await bridge.utf8CoordIndexAsync(text)
    : bridge.utf8CoordIndex(text);
  const rawBytes = nativeIdx && nativeIdx.bytes ? nativeIdx.bytes : [];
  return {
    utf8Length: Number(nativeIdx && nativeIdx.utf8Length) || 0,
    isPureAscii: rawBytes.length === 0,
    bytes: rawBytes,
  };
}

// Pure native formatter: `facts` is the object returned by `svFormatTokens`.
// Returns the formatted text, or null when no safe edit can be produced.
function formatText(text, facts, options = {}) {
  if (typeof text !== 'string') return null;
  if (!facts || facts.ok !== true || facts.schemaVersion !== 1) return null;
  const bridge = getNativeBridge();
  if (typeof bridge.svFormatNative !== 'function') return null;
  return bridge.svFormatNative(text, facts, options || {});
}

async function formatTextAsync(text, facts, options = {}) {
  if (typeof text !== 'string') return null;
  if (!facts || facts.ok !== true || facts.schemaVersion !== 1) return null;
  const bridge = getNativeBridge();
  if (typeof bridge.svFormatNativeAsync === 'function') {
    return await bridge.svFormatNativeAsync(text, facts, options || {});
  }
  if (typeof bridge.svFormatNative !== 'function') return null;
  return bridge.svFormatNative(text, facts, options || {});
}

// Verifies that formatted text lexes to the exact same physical token
// spellings, kinds, directive names and order, plus identical comment kinds.
function tokenSpellingsWithCoord(text, facts, coord) {
  if (!facts || !Array.isArray(facts.tokens)) return null;
  if (coord.utf8Length !== Buffer.byteLength(text, 'utf8')) return null;
  const spellings = [];
  for (const token of facts.tokens) {
    if (!Number.isInteger(token.offset) || !Number.isInteger(token.length)) return null;
    const start = charAtByte(coord, text.length, token.offset);
    const end = charAtByte(coord, text.length, token.offset + token.length);
    if (end <= start) return null;
    spellings.push([String(token.kind), String(token.directive || ''), text.slice(start, end)]);
  }
  return spellings;
}

function tokenSpellings(text, facts) {
  if (!facts || !Array.isArray(facts.tokens)) return null;
  return tokenSpellingsWithCoord(text, facts, coordTableFor(text));
}

async function tokenSpellingsAsync(text, facts) {
  if (!facts || !Array.isArray(facts.tokens)) return null;
  return tokenSpellingsWithCoord(text, facts, await coordTableForAsync(text));
}

function compareTokenStreams(before, after, beforeFacts, afterFacts) {
  if (!before || !after || before.length !== after.length) return false;
  for (let index = 0; index < before.length; index++) {
    if (before[index][0] !== after[index][0] || before[index][1] !== after[index][1] ||
        before[index][2] !== after[index][2]) return false;
  }
  const commentsBefore = (beforeFacts.comments || []).map(item => String(item.kind));
  const commentsAfter = (afterFacts.comments || []).map(item => String(item.kind));
  return commentsBefore.length === commentsAfter.length &&
    commentsBefore.every((kind, index) => kind === commentsAfter[index]);
}

function sameTokenStream(beforeText, afterText, beforeFacts, afterFacts) {
  return compareTokenStreams(
    tokenSpellings(beforeText, beforeFacts),
    tokenSpellings(afterText, afterFacts),
    beforeFacts,
    afterFacts,
  );
}

async function sameTokenStreamAsync(beforeText, afterText, beforeFacts, afterFacts) {
  const [before, after] = await Promise.all([
    tokenSpellingsAsync(beforeText, beforeFacts),
    tokenSpellingsAsync(afterText, afterFacts),
  ]);
  return compareTokenStreams(before, after, beforeFacts, afterFacts);
}

function createFormatterProvider(vscode, service) {
  return {
    async provideDocumentFormattingEdits(document, options) {
      if (!document || !document.uri || document.isClosed) return [];
      if (typeof service.formatTokens !== 'function') return [];
      const version = document.version;
      if (typeof service.isFormattingEnabled === 'function' && !service.isFormattingEnabled(document)) return [];
      let facts;
      try {
        facts = await service.formatTokens(document);
      } catch (error) {
        if (service.output) service.output.appendLine(`[sv-format] ${document.uri.fsPath}: ${error.message}`);
        return [];
      }
      if (!facts) return [];
      if (document.version !== facts.version || document.isClosed) return [];
      const formatOptions = {
        tabSize: options && options.tabSize,
        insertSpaces: options && options.insertSpaces,
      };
      const runFormat = async (sourceText, tokenFacts) => (
        typeof service.formatNative === 'function'
          ? await service.formatNative(sourceText, tokenFacts, formatOptions)
          : await formatTextAsync(sourceText, tokenFacts, formatOptions)
      );
      let formatted;
      try {
        formatted = await runFormat(facts.text, facts.result);
      } catch (error) {
        if (service.output) service.output.appendLine(`[sv-format] format ${document.uri.fsPath}: ${error.message}`);
        return [];
      }
      if (formatted === null || formatted === facts.text) return [];
      let verification;
      try {
        verification = await service.formatTokenFacts(document, formatted, facts.standard);
      } catch (error) {
        if (service.output) service.output.appendLine(`[sv-format] verify ${document.uri.fsPath}: ${error.message}`);
        return [];
      }
      let tokensMatch = false;
      try {
        tokensMatch = Boolean(verification) && await sameTokenStreamAsync(facts.text, formatted, facts.result, verification);
      } catch (error) {
        if (service.output) service.output.appendLine(`[sv-format] token-verify ${document.uri.fsPath}: ${error.message}`);
        return [];
      }
      if (!tokensMatch) return [];
      if (document.version !== version || document.isClosed) return [];
      let again;
      try {
        again = await runFormat(formatted, verification);
      } catch (error) {
        if (service.output) service.output.appendLine(`[sv-format] idempotence ${document.uri.fsPath}: ${error.message}`);
        return [];
      }
      if (document.version !== version || document.isClosed) return [];
      if (again !== formatted) return [];
      const end = typeof document.positionAt === 'function'
        ? document.positionAt(document.getText().length)
        : { line: document.lineCount ? document.lineCount - 1 : 0, character: 0 };
      const start = typeof vscode.Position === 'function' ? new vscode.Position(0, 0) : { line: 0, character: 0 };
      const range = new vscode.Range(start, end);
      return [new vscode.TextEdit(range, formatted)];
    },
  };
}

module.exports = {
  createFormatterProvider,
  formatText,
  sameTokenStream,
  tokenSpellings,
};
