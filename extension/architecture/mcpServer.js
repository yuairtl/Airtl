#!/usr/bin/env node
'use strict';

/**
 * Airtl architecture MCP server and tool definitions.
 *
 * The HTTP form is the supported path: the Airtl session-scoped MCP endpoint
 * registers these tools on the exact visible DSH folder Session. The stdio
 * entry point remains as a local, non-DSH client-compatible transport and owns
 * no design state either way: every call is forwarded to the single
 * architecture service that owns the document.
 */
const fs = require('fs');
const path = require('path');
const { rpc, serviceFile } = require('./service');

const designDir = process.env.AIRTL_ARCH_DESIGN_DIR || null;

function readService({ designDir: selectedDesignDir = designDir, serviceToken = process.env.AIRTL_ARCH_SERVICE_TOKEN } = {}) {
  if (typeof selectedDesignDir !== 'string' || !selectedDesignDir.trim())
    throw new Error('AIRTL_ARCH_DESIGN_DIR is required');
  const file = serviceFile(path.resolve(selectedDesignDir));
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  // The owning panel passes the token for its own window.  Without one, the
  // owner token in the service file remains the compatible default for
  // existing MCP launches.
  const token = serviceToken || value.token;
  return { url: `http://${value.host}:${value.port}`, token };
}

const tools = [
  {
    name: 'architecture_get_overview',
    description: 'Read the architecture design overview, proposals, lock state and checkpoint list.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'architecture_get_tree',
    description: 'Read the architecture tree at one level with selected content kinds. limit/cursor return resumable bounded pages; page.complete=false means unread pages remain and must not be treated as the whole level.',
    inputSchema: {
      type: 'object',
      properties: {
        levelId: { type: 'string' },
        kinds: { type: 'array', items: { type: 'string', enum: ['confirmed', 'idea', 'discussion'] } },
        proposalIds: { type: 'array', items: { type: 'string' } },
        mode: { type: 'string', enum: ['single', 'overlay', 'side-by-side'] },
        limit: { type: 'number', description: 'Page size for direct children/connections/ports (1-500); omit for the complete tree' },
        cursor: { type: 'string', description: 'Opaque cursor from a previous projection page' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_subsystem',
    description: 'Read one subsystem diagram projection (nodes, edges, geometry) at a revision. limit/cursor return resumable bounded pages with explicit complete/total/loaded counts.',
    inputSchema: {
      type: 'object',
      properties: {
        levelId: { type: 'string' },
        kinds: { type: 'array', items: { type: 'string', enum: ['confirmed', 'idea', 'discussion'] } },
        proposalIds: { type: 'array', items: { type: 'string' } },
        mode: { type: 'string', enum: ['single', 'overlay', 'side-by-side'] },
        limit: { type: 'number', description: 'Page size for direct children/connections/ports (1-500); omit for the complete subsystem' },
        cursor: { type: 'string', description: 'Opaque cursor from a previous projection page' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_context',
    description: 'Build the per-turn context: shared project background, every ancestor brief, current module details, direct children/ports/connections and gaps. Node internals below the current layer are not included.',
    inputSchema: {
      type: 'object',
      properties: {
        moduleId: { type: 'string' },
        taskId: { type: 'string' },
        turnId: { type: 'string' },
        userGoal: { type: 'string' },
        workspaceId: { type: 'string' },
        sourceProjectId: { type: 'string' },
        proposalId: { type: 'string', description: 'Read context from confirmed + that candidate revision only' },
        proposalIds: { type: 'array', items: { type: 'string' }, description: 'Read context from an exact candidate revision set' },
        excludeProposals: { type: 'boolean', description: 'Exclude candidate revisions while keeping confirmed and user working changes' },
        limit: { type: 'number', description: 'Page size for direct children/connections/ports (1-500); omit for the complete context' },
        cursor: { type: 'string', description: 'Opaque cursor from a previous bounded context page' },
      },
      required: ['moduleId'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_hierarchy',
    description: 'Read the direct children of one module with a stable revision-bound cursor. The default keeps the complete list; limit/cursor provide a resumable bounded read.',
    inputSchema: {
      type: 'object',
      properties: {
        levelId: { type: 'string' },
        limit: { type: 'number' },
        cursor: { type: 'string' },
      },
      required: ['levelId'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_object',
    description: 'Read one object, its descriptions, discussion evidence and linked decisions.',
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        selection: { type: 'object' },
      },
      required: ['objectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_changes',
    description: 'Compare two revisions, proposals or checkpoints by stable object identity.',
    inputSchema: {
      type: 'object',
      properties: { left: { type: 'object' }, right: { type: 'object' } },
      required: ['left', 'right'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_trace_connections',
    description: 'Trace a connection to its endpoints, decisions and original discussion evidence.',
    inputSchema: {
      type: 'object',
      properties: { connectionId: { type: 'string' } },
      required: ['connectionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_decisions',
    description: 'Read decisions, optionally filtered by object or connection id.',
    inputSchema: {
      type: 'object',
      properties: { objectId: { type: 'string' }, connectionId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_discussion',
    description: 'Read captured discussion messages linked to an object or connection.',
    inputSchema: {
      type: 'object',
      properties: { objectId: { type: 'string' }, connectionId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_begin_edit',
    description: 'Start an authorized AI edit against the active handoff task. Returns a one-session edit token.',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_apply_operations',
    description: 'Apply semantic architecture operations inside one locked transaction. Every successful write is persisted to diff.json before the receipt. AI edits must target a proposal/turn.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'object' },
        expectedRevision: { type: 'string' },
        editToken: { type: 'string' },
        generation: { type: 'number' },
        requestId: { type: 'string' },
        actionLabel: { type: 'string' },
        operations: { type: 'array', items: { type: 'object' } },
      },
      required: ['target', 'expectedRevision', 'editToken', 'generation', 'operations'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_finalize_turn',
    description: 'Submit the structured per-turn delivery (modules/connections/decisions/discussions) and persist it with an idempotent receipt. Missing delivery is reported, never guessed from chat text.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        turnId: { type: 'string' },
        editToken: { type: 'string' },
        generation: { type: 'number' },
        requestId: { type: 'string' },
        deliveries: { type: 'object' },
      },
      required: ['taskId', 'turnId', 'editToken', 'generation'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_finish_edit',
    description: 'Finish the AI edit only after a finalized delivery receipt exists. Does not confirm the candidate and does not auto-layout.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        editToken: { type: 'string' },
        generation: { type: 'number' },
        proposalId: { type: 'string' },
      },
      required: ['taskId', 'editToken', 'generation'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_cancel_edit',
    description: 'Cancel AI editing and return write ownership to the user; committed actions remain undoable.',
    inputSchema: {
      type: 'object',
      properties: { reason: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_list_checkpoints',
    description: 'List local Git checkpoints created only at AI handoff and AI return.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'architecture_read_checkpoint',
    description: 'Read a frozen checkpoint bundle as read-only data.',
    inputSchema: {
      type: 'object',
      properties: { checkpointId: { type: 'string' } },
      required: ['checkpointId'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_resolve_implementation',
    description: 'Read the source location linked to a design object; never modifies source or Slang facts.',
    inputSchema: {
      type: 'object',
      properties: { objectId: { type: 'string' }, linkId: { type: 'string' } },
      required: ['objectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_source_tree',
    description: 'List stable source-tree nodes for the current source project with a revision/generation-bound cursor. Names are for display; linking always uses nodeId.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        kind: { type: 'string', enum: ['instance', 'definition'] },
        limit: { type: 'number' },
        cursor: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_source_node',
    description: 'Read one real source-tree node and its reverse architecture links by stable nodeId.',
    inputSchema: {
      type: 'object',
      properties: { nodeId: { type: 'string' } },
      required: ['nodeId'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_impact',
    description: 'Read the persisted impact set for one transaction (move/delete/port/connection change), including boundary interfaces, cross-layer connections, inheritance, summaries/references, RTL links and linked discussions/decisions. Cross-layer connections are never inferred.',
    inputSchema: {
      type: 'object',
      properties: {
        impactId: { type: 'string' },
        changeSetId: { type: 'string' },
        transactionId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_run_compliance_check',
    description: 'Write one explicit implementation-conformance evidence record bound to a module, its dependency versions, RTL link identities, the examined source digest and parse/tool facts. It never runs on source save, Slang refresh or bitgen.',
    inputSchema: {
      type: 'object',
      properties: {
        moduleId: { type: 'string' },
        proposalId: { type: 'string' },
        scope: { type: 'object' },
        result: { type: 'string', enum: ['pass', 'fail', 'insufficient'] },
        summary: { type: 'string' },
        findings: { type: 'array', items: { type: 'string' } },
        sourceDigest: { type: 'string' },
        source: { type: 'object' },
        parseContext: { type: 'object' },
      },
      required: ['moduleId', 'result'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_list_compliance_checks',
    description: 'List conformance evidence with checked-design and current-RTL time points kept distinct. Historical source bytes are not reconstructable unless a source snapshot was separately stored.',
    inputSchema: {
      type: 'object',
      properties: { moduleId: { type: 'string' }, status: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_get_compliance_check',
    description: 'Read one conformance check, including its status history and the explicit checked-design/current-RTL distinction.',
    inputSchema: {
      type: 'object',
      properties: { checkId: { type: 'string' } },
      required: ['checkId'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_resolve_compliance_review',
    description: 'Accept a needs-review conformance record after explicit review, or mark it superseded. Does not rewrite source.',
    inputSchema: {
      type: 'object',
      properties: {
        checkId: { type: 'string' },
        action: { type: 'string', enum: ['accept', 'supersede'] },
        note: { type: 'string' },
      },
      required: ['checkId', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_refresh_compliance_sources',
    description: 'Explicitly report current source digests so only checks whose examined links changed become needs-review. Not connected to saves or Slang.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceFacts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              linkId: { type: 'string' },
              sourceProjectId: { type: 'string' },
              compilationContextId: { type: 'string' },
              contentDigest: { type: 'string' },
            },
          },
        },
      },
      required: ['sourceFacts'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_inspect_external_change',
    description: 'Inspect whether the paired .airtl/frozen/diff was replaced outside this session. Reports exact old/current hashes, local candidate state and whether the disk pair is consistent.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'architecture_recover_external_change',
    description: 'Recover an external replacement by explicitly restoring the exact previous local version or loading the exact consistent new-version pair. Never accepts a mixed pair.',
    inputSchema: {
      type: 'object',
      properties: {
        choice: { type: 'string', enum: ['old', 'new'] },
        expectedOldHash: { type: 'string' },
        expectedNewHash: { type: 'string' },
      },
      required: ['choice'],
      additionalProperties: false,
    },
  },
  {
    name: 'architecture_add_decision',
    description: 'Append a design decision with rationale, alternatives, cautions and explicit evidence message ids.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        decision: { type: 'string' },
        rationale: { type: 'string' },
        alternatives: { type: 'string' },
        cautions: { type: 'string' },
        status: { type: 'string' },
        objectIds: { type: 'array', items: { type: 'string' } },
        connectionIds: { type: 'array', items: { type: 'string' } },
        evidenceMessageIds: { type: 'array', items: { type: 'string' } },
        taskId: { type: 'string' },
        evidenceScope: { type: 'string', enum: ['explicit-messages', 'task-conversation'] },
        editToken: { type: 'string' },
        generation: { type: 'number' },
      },
      required: ['title', 'decision', 'taskId', 'editToken', 'generation'],
      additionalProperties: false,
    },
  },
];

async function callTool(name, args, options = {}) {
  const service = readService(options);
  switch (name) {
    case 'architecture_get_overview':
      return rpc(service.url, service.token, 'get_overview');
    case 'architecture_get_context':
      return rpc(service.url, service.token, 'get_context', args);
    case 'architecture_get_tree':
      return rpc(service.url, service.token, 'get_projection', { selection: args });
    case 'architecture_get_hierarchy':
      return rpc(service.url, service.token, 'get_hierarchy', { selection: args });
    case 'architecture_get_subsystem':
      return rpc(service.url, service.token, 'get_projection', { selection: args });
    case 'architecture_get_object':
      return rpc(service.url, service.token, 'get_detail', args);
    case 'architecture_get_changes':
      return rpc(service.url, service.token, 'get_diff', args);
    case 'architecture_trace_connections':
      return rpc(service.url, service.token, 'trace_connections', args);
    case 'architecture_get_decisions':
      return rpc(service.url, service.token, 'get_decisions', args);
    case 'architecture_get_discussion':
      return rpc(service.url, service.token, 'get_discussion', args);
    case 'architecture_begin_edit':
      return rpc(service.url, service.token, 'begin_edit', args);
    case 'architecture_apply_operations':
      return rpc(service.url, service.token, 'apply_operations', { ...args, actor: 'ai' });
    case 'architecture_finalize_turn':
      return rpc(service.url, service.token, 'finalize_turn', args);
    case 'architecture_finish_edit':
      return rpc(service.url, service.token, 'finish_ai', args);
    case 'architecture_cancel_edit':
      return rpc(service.url, service.token, 'takeover', args);
    case 'architecture_list_checkpoints':
      return rpc(service.url, service.token, 'get_checkpoints');
    case 'architecture_read_checkpoint':
      return rpc(service.url, service.token, 'read_checkpoint', args);
    case 'architecture_resolve_implementation':
      return rpc(service.url, service.token, 'resolve_implementation', args);
    case 'architecture_get_source_tree':
      return rpc(service.url, service.token, 'get_source_tree_nodes', args);
    case 'architecture_get_source_node':
      return rpc(service.url, service.token, 'get_source_node', args);
    case 'architecture_get_impact':
      return rpc(service.url, service.token, 'get_impact', args);
    case 'architecture_run_compliance_check':
      return rpc(service.url, service.token, 'run_compliance_check', { ...args, actor: 'ai' });
    case 'architecture_list_compliance_checks':
      return rpc(service.url, service.token, 'list_compliance_checks', args);
    case 'architecture_get_compliance_check':
      return rpc(service.url, service.token, 'get_compliance_check', args);
    case 'architecture_resolve_compliance_review':
      return rpc(service.url, service.token, 'resolve_compliance_review', args);
    case 'architecture_refresh_compliance_sources':
      return rpc(service.url, service.token, 'refresh_compliance_sources', args);
    case 'architecture_inspect_external_change':
      return rpc(service.url, service.token, 'inspect_external_change', args);
    case 'architecture_recover_external_change':
      return rpc(service.url, service.token, 'recover_external_change', args);
    case 'architecture_add_decision':
      return rpc(service.url, service.token, 'add_decision', { ...args, actor: 'ai' });
    default:
      throw Object.assign(new Error(`Unknown tool ${name}`), { code: 'UNKNOWN_TOOL' });
  }
}

const ARCHITECTURE_READ_ONLY_TOOLS = new Set([
    'architecture_get_overview', 'architecture_get_tree', 'architecture_get_subsystem',
    'architecture_get_context', 'architecture_get_hierarchy', 'architecture_get_object',
    'architecture_get_changes', 'architecture_trace_connections', 'architecture_get_decisions',
    'architecture_get_discussion', 'architecture_list_checkpoints', 'architecture_read_checkpoint',
    'architecture_resolve_implementation', 'architecture_get_source_tree', 'architecture_get_source_node',
    'architecture_get_impact', 'architecture_list_compliance_checks', 'architecture_get_compliance_check',
    'architecture_inspect_external_change',
]);

function architectureToolDefinitions() {
  return Object.freeze(tools.map(tool => Object.freeze({
    ...tool,
    annotations: Object.freeze({
      readOnlyHint: ARCHITECTURE_READ_ONLY_TOOLS.has(tool.name),
      destructiveHint: ['architecture_apply_operations', 'architecture_recover_external_change'].includes(tool.name),
      idempotentHint: ARCHITECTURE_READ_ONLY_TOOLS.has(tool.name),
      openWorldHint: false,
    }),
  })));
}

function createArchitectureMcpTools({ designDir: selectedDesignDir, serviceToken } = {}) {
  if (typeof selectedDesignDir !== 'string' || !selectedDesignDir.trim())
    throw new TypeError('Architecture MCP requires the active design directory');
  if (typeof serviceToken !== 'string' || !serviceToken.trim())
    throw new TypeError('Architecture MCP requires the active panel service token');
  const scopedOptions = Object.freeze({ designDir: path.resolve(selectedDesignDir), serviceToken });
  const definitions = architectureToolDefinitions();
  return Object.freeze({
    listTools: () => definitions,
    callTool: (name, args = {}) => callTool(name, args, scopedOptions),
  });
}

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(message) {
  const { id, method, params } = message;
  switch (method) {
    case 'initialize':
      return ok(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'airtl-architecture', version: '0.1.0' },
      });
    case 'notifications/initialized':
      return undefined;
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, { tools });
    case 'tools/call': {
      try {
        const result = await callTool(params?.name, params?.arguments || {});
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false });
      } catch (error) {
        return ok(id, {
          content: [{ type: 'text', text: JSON.stringify({ error: { code: error.code || 'MCP_TOOL_ERROR', message: String(error.message || error) } }, null, 2) }],
          isError: true,
        });
      }
    }
    default:
      if (id !== undefined) return fail(id, -32601, `unknown method ${method}`);
      return undefined;
  }
}

if (require.main === module) {
  if (!designDir) {
    process.stderr.write('AIRTL_ARCH_DESIGN_DIR is required\n');
    process.exitCode = 2;
  } else {
    let buffer = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        handle(message).catch((error) => {
          if (message?.id !== undefined) fail(message.id, -32603, String(error.message || error));
        });
      }
    });
  }
}

module.exports = { tools, architectureToolDefinitions, readService, callTool, createArchitectureMcpTools, handle };
