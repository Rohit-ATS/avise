import type { Outcome } from './metrics.js';

/**
 * The request log: one line of JSON per request.
 *
 * JSON because the consumer is `jq` and a log shipper, neither of which should
 * need a regex to find a duration. One line because a multi-line record is a
 * multi-line parsing problem for every tool downstream.
 *
 * **What is deliberately absent is the substance of this file.**
 *
 * The token never appears — not the plaintext, and not its hash either. The
 * hash is a stable per-agent identifier that correlates every line an agent
 * ever produced, and logs get pasted into issues. `agent_id` is the right
 * identifier for that job and is not secret. The type below has no field for
 * either, which is the enforcement: there is no way to pass a token to this
 * function.
 *
 * Intent summaries are absent at the default level. Scope *names* are the
 * coordination product and belong in a log; the sentence a developer wrote
 * about work in progress is different in kind. `verbose` includes it, because
 * someone debugging their own relay should be able to see everything, but it
 * is opt-in and the default is safe to ship to an aggregator nobody has
 * audited.
 */

/**
 * - `off`      nothing. Correct for stdio, where stdout is the protocol.
 * - `default`  one line per request, no intent bodies.
 * - `verbose`  adds intent summaries and scope lists.
 */
export type LogLevel = 'off' | 'default' | 'verbose';

export const LOG_LEVELS: readonly LogLevel[] = ['off', 'default', 'verbose'];

export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/**
 * One request, as it will be logged.
 *
 * Note what cannot be expressed: there is no token field, and `summary` is the
 * only field carrying prose, so the redaction rule is one branch rather than a
 * list of keys to remember to strip.
 */
export interface RequestRecord {
  /** Epoch ms. Rendered as ISO 8601, which sorts lexically and is unambiguous. */
  at: number;
  /** The authenticated agent, or null for health, metrics and enrolment. */
  agentId: string | null;
  /** The MCP tool, or null for a request that names none. */
  tool: string | null;
  /** The tool's verdict, where it has one. */
  verdict: string | null;
  /** Wall-clock duration of the whole request, in ms. */
  durationMs: number;
  status: number;
  outcome: Outcome;
  /** Allow-listed route label; unrecognized paths are collapsed to `other`. */
  path: string;
  method: string;
  /** Conflicts this call reported, where it is a kind of call that can. */
  conflicts?: number | undefined;
  /** Verbose only: the intent summary the agent sent. Never logged by default. */
  summary?: string | undefined;
  /** Verbose only: the scopes named in the call. */
  scopes?: readonly string[] | undefined;
}

/**
 * Renders one line, or null when this level logs nothing.
 *
 * Field order is fixed and the common fields come first, so a human reading
 * raw lines can scan them in a column.
 */
export function formatRequestLog(record: RequestRecord, level: LogLevel): string | null {
  if (level === 'off') return null;

  const line: Record<string, unknown> = {
    ts: new Date(record.at).toISOString(),
    level: 'info',
    msg: 'request',
    method: record.method,
    path: record.path,
    status: record.status,
    outcome: record.outcome,
    agent_id: record.agentId,
    tool: record.tool,
    verdict: record.verdict,
    duration_ms: Math.round(record.durationMs * 1000) / 1000,
  };
  if (record.conflicts !== undefined) line['conflicts'] = record.conflicts;

  if (level === 'verbose') {
    if (record.summary !== undefined) line['summary'] = record.summary;
    if (record.scopes !== undefined) line['scopes'] = record.scopes;
  }

  return JSON.stringify(line);
}

/** Where a log line goes. Injected so a test does not have to capture stdout. */
export type LogSink = (line: string) => void;

/**
 * The default sink: stdout, which is correct **only** over HTTP.
 *
 * Over stdio, stdout carries the MCP protocol stream and a log line there
 * corrupts it for the client — `test/integration/relay-processes.test.ts`
 * asserts that a child process writes nothing but protocol to stdout. That is
 * why `LogLevel` has an `off` and why `serveStdio` never constructs a logger.
 */
export const stdoutSink: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};

/** Binds a level and a sink, so the request handler holds one function. */
export function createLogger(level: LogLevel, sink: LogSink = stdoutSink): (r: RequestRecord) => void {
  if (level === 'off') return () => {};
  return (record) => {
    const line = formatRequestLog(record, level);
    if (line !== null) sink(line);
  };
}
