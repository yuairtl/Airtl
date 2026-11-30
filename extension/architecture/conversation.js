'use strict';

const fs = require('fs');
const path = require('path');
const { decompress } = require('fzstd');
const { sha256, nowIso, appendJsonLine, ensureDir } = require('./util');

function decodeLogText(file) {
  const raw = fs.readFileSync(file);
  const lower = file.toLowerCase();
  if (lower.endsWith('.jsonl') || lower.endsWith('.json')) return raw.toString('utf8');
  return Buffer.from(decompress(raw)).toString('utf8');
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part) return '';
      if (part.type === 'text') return part.text || '';
      if (part.type === 'resource_link') return `[resource_link ${part.name || ''} ${part.uri || ''}]`;
      return '';
    })
    .join('');
}

function messageFromEvent(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'user/message' || event.type === 'assistant/message') {
    const message = event.data?.message;
    if (!message) return null;
    return {
      role: message.role || (event.type.startsWith('user') ? 'user' : 'assistant'),
      text: textFromContent(message.content),
      messageId: message.id || null,
      eventSeq: event.seq,
      eventTime: event.time,
      raw: event,
    };
  }
  if (event.type === 'tool/call') {
    return {
      role: 'tool-call',
      text: `${event.data?.name || 'tool'} ${event.data?.arguments || ''}`.trim(),
      messageId: event.data?.callId || null,
      eventSeq: event.seq,
      eventTime: event.time,
      raw: event,
    };
  }
  if (event.type === 'tool/result') {
    return {
      role: 'tool',
      text: textFromContent(event.data?.message?.content),
      messageId: event.data?.toolCallId || event.data?.message?.toolCallId || null,
      eventSeq: event.seq,
      eventTime: event.time,
      raw: event,
    };
  }
  return null;
}

function readDshSession(file, { sessionId } = {}) {
  const text = decodeLogText(file);
  const records = [];
  const malformed = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch (error) {
      malformed.push({ error: String(error), prefix: line.slice(0, 120) });
    }
  }
  const header = records.find((record) => record.type === 'session') || null;
  const effectiveSessionId = sessionId || header?.id || path.basename(path.dirname(file));
  const messages = [];
  for (const record of records) {
    const message = messageFromEvent(record);
    if (!message) continue;
    if (!message.text) continue;
    const messageId = message.messageId || `${effectiveSessionId}:${message.eventSeq}`;
    messages.push({
      id: `msg_${sha256(`${effectiveSessionId}:${message.eventSeq}:${message.role}`).slice(0, 16)}`,
      role: message.role,
      text: message.text,
      messageId,
      contentHash: sha256(message.text),
      source: {
        kind: 'dsh-session-log',
        sessionId: effectiveSessionId,
        eventSeq: message.eventSeq,
        eventTime: message.eventTime,
        file,
      },
      capturedAt: nowIso(),
      raw: message.raw,
    });
  }
  return { sessionId: effectiveSessionId, header, records: records.length, messages, malformed };
}

function readDshEvents(records, { sessionId, beforeSeq = 0, throughSeq = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new TypeError('A DSH sessionId is required');
  if (!Array.isArray(records)) throw new TypeError('DSH event records must be an array');
  if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0 || !Number.isSafeInteger(throughSeq) || throughSeq < beforeSeq)
    throw new RangeError('Invalid DSH event sequence range');
  const messages = [];
  for (const record of records) {
    const event = record?.event || record;
    if (!Number.isSafeInteger(event?.seq) || event.seq <= beforeSeq || event.seq > throughSeq) continue;
    const message = messageFromEvent(event);
    if (!message || !message.text) continue;
    messages.push({
      id: `msg_${sha256(`${sessionId}:${event.seq}:${message.role}`).slice(0, 16)}`,
      role: message.role,
      text: message.text,
      messageId: message.messageId || `${sessionId}:${event.seq}`,
      contentHash: sha256(message.text),
      source: { kind: 'dsh-session-api', sessionId, eventSeq: event.seq, eventTime: event.time || null, file: null },
      capturedAt: nowIso(),
      raw: event,
    });
  }
  return { sessionId, records: records.length, malformed: 0, messages };
}

class ConversationStore {
  constructor({ designDir, design, persist }) {
    this.designDir = designDir;
    this.design = design;
    this.persist = persist;
    this.messageFile = path.join(designDir, 'discussions', 'messages.jsonl');
    ensureDir(path.dirname(this.messageFile));
  }

  _key(message) {
    return `${message.source?.sessionId || ''}:${message.source?.eventSeq ?? ''}:${message.role}:${message.id}`;
  }

  append(message) {
    if (!message || !message.text) throw Object.assign(new Error('A discussion message needs text'), { code: 'EMPTY_MESSAGE' });
    const existing = new Set((this.design.discussions || []).map((item) => this._key(item)));
    if (existing.has(this._key(message))) return { added: false, message: (this.design.discussions || []).find((item) => this._key(item) === this._key(message)) };
    const stored = {
      id: message.id || `msg_${sha256(`${nowIso()}:${Math.random()}`).slice(0, 16)}`,
      role: message.role || 'user',
      text: String(message.text),
      messageId: message.messageId || null,
      contentHash: message.contentHash || sha256(String(message.text)),
      source: message.source || { kind: 'explicit' },
      capturedAt: message.capturedAt || nowIso(),
      links: Array.isArray(message.links) ? message.links : [],
      raw: message.raw === undefined ? null : message.raw,
    };
    this.design.discussions = this.design.discussions || [];
    this.design.discussions.push(stored);
    appendJsonLine(this.messageFile, stored);
    if (this.persist) this.persist();
    return { added: true, message: stored };
  }

  importSession(file, options = {}) {
    const decoded = readDshSession(file, options);
    let added = 0;
    const messages = [];
    for (const message of decoded.messages) {
      const result = this.append({ ...message, links: options.links || [] });
      if (result.added) added += 1;
      messages.push(result.message);
    }
    return { sessionId: decoded.sessionId, records: decoded.records, malformed: decoded.malformed.length, added, messages };
  }

  importEvents(records, { sessionId, beforeSeq = 0, throughSeq = Number.MAX_SAFE_INTEGER, links = [] } = {}) {
    const decoded = readDshEvents(records, { sessionId, beforeSeq, throughSeq });
    let added = 0;
    const messages = [];
    for (const message of decoded.messages) {
      const result = this.append({ ...message, links });
      if (result.added) added += 1;
      messages.push(result.message);
    }
    return { ...decoded, added, messages };
  }

  link(messageIds, link) {
    const ids = new Set(messageIds);
    let changed = 0;
    for (const message of this.design.discussions || []) {
      if (!ids.has(message.id)) continue;
      message.links = message.links || [];
      if (!message.links.some((item) => JSON.stringify(item) === JSON.stringify(link))) {
        message.links.push(link);
        changed += 1;
      }
    }
    if (changed && this.persist) this.persist();
    return { changed };
  }

  messagesFor({ objectId, connectionId } = {}) {
    return (this.design.discussions || []).filter((message) =>
      (message.links || []).some((link) => (objectId && link.objectId === objectId) || (connectionId && link.connectionId === connectionId)),
    );
  }
}

module.exports = { ConversationStore, readDshSession, readDshEvents, decodeLogText, messageFromEvent };
