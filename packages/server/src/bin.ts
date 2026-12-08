#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer as createHttpServer } from 'node:http';
import { parseArgs } from 'node:util';
import { STDIO_TRUST_NOTE } from './auth.js';
import { exposureWarning } from './bind.js';
import { createHttpSurface, establishJoinToken } from './http.js';
import { DEFAULT_LIMITS } from './limits.js';
import { isLogLevel, LOG_LEVELS, type LogLevel } from './logging.js';
import { createContext, createServer, SERVER_VERSION } from './server.js';
import { createShutdown } from './shutdown.js';

const USAGE = `avise-server — the avise MCP server

Usage:
  avise-server [--db <path>]            run over stdio (default; this is what agents use)
  avise-server --http [--port 7391]     run over HTTP, for team mode
  avise-server --help

An --http server is also a relay. Agents whose MCP client cannot speak the
HTTP transport reach it with \`avise mcp --relay <url> --token <tok>\`, which
proxies stdio to this server and keeps no ledger and no cache of its own.

Options:
  --db <path>    ledger database. Default: $AVISE_DB, else <git-root>/.avise/ledger.db
  --http         serve over HTTP instead of stdio
  --port <n>     HTTP port (default 7391)
  --host <addr>  HTTP bind address (default 127.0.0.1). Anything other than
                 loopback is reachable from other machines; the server says so
                 at startup and docs/cross-machine.md covers it.
  --join-token <value>
                 the token an agent must present to register over HTTP.
                 Omitted, one is generated and printed on startup. Only its
                 hash is stored, so a restart without this flag rotates it.

Limits (HTTP only; the defaults are sized for a team, not for a benchmark):
  --max-body-bytes <n>     largest request body, rejected with 413 before
                           parsing (default ${DEFAULT_LIMITS.maxBodyBytes})
  --rate-limit <n>         requests per minute per token, then 429 with
                           Retry-After (default ${DEFAULT_LIMITS.rateLimitPerMinute})
  --max-concurrent <n>     in-flight requests before shedding with 503
                           (default ${DEFAULT_LIMITS.maxConcurrent})
  --request-timeout <ms>   how long one request may take (default ${DEFAULT_LIMITS.requestTimeoutMs})
  --drain-timeout <ms>     how long shutdown waits for in-flight requests
                           before exiting anyway (default ${DEFAULT_LIMITS.drainTimeoutMs})

Observability (HTTP only):
  --log-level <level>      ${LOG_LEVELS.join(' | ')} (default default). One JSON
                           line per request on stdout. Never logs a token;
                           intent summaries only at "verbose".
  GET /metrics             Prometheus text format. Needs a bearer token —
                           either the join token or any agent's own.

Authentication:
  Over HTTP every request carries "Authorization: Bearer <token>".
  register_agent presents the join token; every other call presents the
  per-agent token register_agent returned. A token identifies one agent and
  cannot be used to act as another.

  Over stdio there is no authentication: the process boundary is the
  credential. See --help on the project's SECURITY.md for the reasoning.
`;

const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    http: { type: 'boolean', default: false },
    port: { type: 'string', default: '7391' },
    host: { type: 'string', default: '127.0.0.1' },
    'join-token': { type: 'string' },
    'max-body-bytes': { type: 'string' },
    'rate-limit': { type: 'string' },
    'max-concurrent': { type: 'string' },
    'request-timeout': { type: 'string' },
    'drain-timeout': { type: 'string' },
    'log-level': { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
    version: { type: 'boolean', short: 'v', default: false },
  },
  allowPositionals: false,
});

if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (values.version) {
  process.stdout.write(`${SERVER_VERSION}\n`);
  process.exit(0);
}

const ctx = createContext(values.db !== undefined ? { db: values.db } : {});

/**
 * Parses a numeric flag, refusing a value that would disable the limit it
 * configures. `--rate-limit 0` is not "no limit"; it is a server that refuses
 * every request, and silently reading it as the opposite is how a limit gets
 * turned off by accident.
 */
function positiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    process.stderr.write(`avise: --${name} must be a positive integer, got "${raw}"\n`);
    process.exit(2);
  }
  return value;
}

async function runHttp(): Promise<void> {
  const port = Number(values.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    process.stderr.write(`avise: --port must be a valid port number, got "${values.port}"` + '\n');
    process.exit(2);
  }

  const logLevelRaw = values['log-level'] ?? 'default';
  if (!isLogLevel(logLevelRaw)) {
    process.stderr.write(
      `avise: --log-level must be one of ${LOG_LEVELS.join(', ')}, got "${logLevelRaw}"\n`,
    );
    process.exit(2);
  }
  const logLevel: LogLevel = logLevelRaw;

  const limits = {
    maxBodyBytes: positiveInt('max-body-bytes', values['max-body-bytes'], DEFAULT_LIMITS.maxBodyBytes),
    rateLimitPerMinute: positiveInt('rate-limit', values['rate-limit'], DEFAULT_LIMITS.rateLimitPerMinute),
    maxConcurrent: positiveInt('max-concurrent', values['max-concurrent'], DEFAULT_LIMITS.maxConcurrent),
    requestTimeoutMs: positiveInt('request-timeout', values['request-timeout'], DEFAULT_LIMITS.requestTimeoutMs),
    drainTimeoutMs: positiveInt('drain-timeout', values['drain-timeout'], DEFAULT_LIMITS.drainTimeoutMs),
  };

  // Establish the join token before the socket opens, so there is no window in
  // which the server is listening and anyone can enrol.
  const joinToken = await establishJoinToken(
    ctx,
    values['join-token'] !== undefined ? values['join-token'] : undefined,
  );

  // Before the socket opens, so the warning is read as a precondition of
  // what follows rather than as a complaint about it.
  const warning = exposureWarning(values.host, port);
  if (warning !== null) process.stderr.write(`${warning}\n\n`);

  // One surface, so the gate the concurrency cap uses is the same object the
  // drain waits on, and the counters `/metrics` renders are the ones the
  // handler increments.
  const surface = createHttpSurface(ctx, { limits, logLevel });
  const http = createHttpServer(surface.handler);

  await new Promise<void>((resolveListen) => {
    http.listen(port, values.host, () => resolveListen());
  });

  // stderr, never stdout: stdout belongs to the protocol, and at any log level
  // above `off` it now also belongs to the request log.
  // stderr, never stdout: stdout belongs to the protocol, and at any log level
  // above `off` it now also belongs to the request log. Joined rather than
  // concatenated with escapes, so the banner reads as the block it prints.
  process.stderr.write(
    [
      `avise: listening on http://${values.host}:${port}/mcp (ledger: ${ctx.paths.dbPath})`,
      '',
      `  join token: ${joinToken}`,
      '  An agent registers with: Authorization: Bearer <join token>',
      '  register_agent then returns the token for that agent, used on',
      '  every later call. Only hashes are stored; this value is not recoverable.',
      '',
      '  An agent whose MCP client cannot speak the HTTP transport reaches this',
      '  server through the relay client, which keeps no ledger of its own:',
      `    avise mcp --relay http://${values.host}:${port} --token ${joinToken}`,
      '',
      `  limits: body ${limits.maxBodyBytes}B, ${limits.rateLimitPerMinute} req/min/token, ` +
        `${limits.maxConcurrent} concurrent, ${limits.requestTimeoutMs}ms timeout`,
      `  metrics: GET http://${values.host}:${port}/metrics (bearer token required)`,
      `  request log: ${logLevel} (stdout, one JSON line per request)`,
      '',
      '',
    ].join('\n'),
  );

  const shutdown = createShutdown({
    stopAccepting: () => surface.gate.beginClosing(),
    closeListener: () =>
      new Promise<void>((done) => {
        http.close(() => done());
        // Idle keep-alive sockets hold `close` open indefinitely and are, by
        // definition, not serving a request. Ending them is what makes the
        // drain a wait on real work rather than on a connection pool.
        http.closeIdleConnections();
      }),
    forceCloseConnections: () => http.closeAllConnections(),
    drain: () => surface.gate.whenIdle(),
    inFlight: () => surface.gate.inFlight,
    closeLedger: () => ctx.backend.close(),
    warn: (message) => process.stderr.write(`${message}\n`),
    drainTimeoutMs: limits.drainTimeoutMs,
    exit: (code) => process.exit(code),
  });

  process.on('SIGINT', () => void shutdown.request('SIGINT'));
  process.on('SIGTERM', () => void shutdown.request('SIGTERM'));
}

/**
 * stdio. Deliberately unauthenticated.
 *
 * The server is a child process of the one agent driving it, speaking down a
 * pipe no other process can address. The OS process boundary IS the
 * credential: to send a request you must already be the parent, and anything
 * able to forge traffic on that pipe could equally read a token handed out
 * here, or just open the ledger file. A credential would add a setup step and
 * no security.
 *
 * Authentication begins where the trust boundary does, at the network. That is
 * runHttp above.
 */
async function runStdio(): Promise<void> {
  const server = createServer(ctx);
  await server.connect(new StdioServerTransport());
  // stdout belongs to the protocol; diagnostics go to stderr only.
  process.stderr.write(
    `avise: ready over stdio (ledger: ${ctx.paths.dbPath})` + '\n' +
      `  ${STDIO_TRUST_NOTE}` + '\n',
  );

  const shutdown = (): void => {
    void server
      .close()
      .finally(() => ctx.backend.close())
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

try {
  await (values.http ? runHttp() : runStdio());
} catch (err) {
  process.stderr.write(`avise: failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
