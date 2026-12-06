import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { createBackend } from './backend/index.js';
import type { BackendConfig, LedgerBackend } from './backend/types.js';
import { SERVER_INSTRUCTIONS, TOOL_SPECS } from './descriptions.js';
import { ensureDbDir, resolvePaths, type ResolvedPaths } from './paths.js';
import { loadPolicy, type Policy } from './policy.js';
import { AviseTools, ToolError, type ToolResult } from './tools.js';

export const SERVER_NAME = 'avise';
export const SERVER_VERSION = '0.1.0';

export interface AviseContext {
  /** The ledger, behind the backend seam. */
  backend: LedgerBackend;
  tools: AviseTools;
  policy: Policy;
  paths: ResolvedPaths;
}

/**
 * Chooses the backend for these options. `--db <path>` — and the `$AVISE_DB`
 * and git-root fallbacks that `resolvePaths` applies to it — select the local
 * SQLite ledger. Cross-machine team mode will add a kind here; nothing else in
 * the server has to know.
 */
export function backendConfigFor(paths: ResolvedPaths): BackendConfig {
  return { kind: 'local', dbPath: paths.dbPath };
}

/** Opens the backend and loads policy, creating `.avise/` if it is missing. */
export function createContext(opts: { db?: string; cwd?: string } = {}): AviseContext {
  const paths = resolvePaths(opts);
  ensureDbDir(paths.dbPath);
  const policy = loadPolicy(paths.aviseDir);
  const backend = createBackend(backendConfigFor(paths));
  return { backend, tools: new AviseTools(backend, policy), policy, paths };
}

type Args = Record<string, unknown>;

function dispatch(tools: AviseTools, name: string, args: Args): ToolResult<unknown> {
  switch (name) {
    case 'register_agent':
      return tools.registerAgent(args as never);
    case 'declare_intent':
      return tools.declareIntent(args as never);
    case 'claim_scope':
      return tools.claimScope(args as never);
    case 'query_scope':
      return tools.queryScope(args as never);
    case 'check_conflicts':
      return tools.checkConflicts(args as never);
    case 'announce_done':
      return tools.announceDone(args as never);
    case 'set_mission':
      return tools.setMission(args as never);
    case 'get_mission':
      return tools.getMission();
    default:
      throw new ToolError(
        `unknown tool "${name}"`,
        `avise exposes: ${TOOL_SPECS.map((t) => t.name).join(', ')}`,
      );
  }
}

/**
 * Runs one tool call and shapes it as an MCP result. Both transports go
 * through here, so neither can drift from the other.
 *
 * A refusal is still a successful call with `isError: true` and a legible
 * body: an agent that gets an opaque protocol error cannot resolve a conflict.
 */
export function callTool(tools: AviseTools, name: string, args: Args = {}): CallToolResult {
  try {
    const result = dispatch(tools, name, args ?? {});
    return {
      content: [{ type: 'text', text: result.text }],
      structuredContent: { result: result.data } as Record<string, unknown>,
    };
  } catch (err) {
    if (err instanceof ToolError) {
      return {
        content: [{ type: 'text', text: err.toText() }],
        structuredContent: { error: err.message, hint: err.hint } as Record<string, unknown>,
        isError: true,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: 'text',
          text:
            `ERROR  ${name} failed: ${message}\n\n` +
            '  This is an avise bug, not a conflict. Run `avise doctor` to check the ledger, ' +
            'and do not treat this as permission to write.',
        },
      ],
      structuredContent: { error: message } as Record<string, unknown>,
      isError: true,
    };
  }
}

/** Builds the MCP server. Transport is attached by the caller. */
export function createServer(ctx: AviseContext): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: TOOL_SPECS.map((spec) => ({
      name: spec.name,
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: {
        title: spec.title,
        readOnlyHint: spec.readOnly,
        destructiveHint: false,
        idempotentHint: spec.readOnly,
        openWorldHint: false,
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, (request) =>
    callTool(ctx.tools, request.params.name, (request.params.arguments ?? {}) as Args),
  );

  return server;
}
