import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  checkAuth,
  hashToken,
  JOIN_SECRET_NAME,
  newToken,
  parseBearer,
} from './auth.js';
import {
  DEFAULT_LIMITS,
  RateLimiter,
  readBodyLimited,
  RequestGate,
  tooLargeMessage,
  type Limits,
} from './limits.js';
import { createLogger, type LogLevel, type RequestRecord } from './logging.js';
import { Metrics, PROMETHEUS_CONTENT_TYPE, type Outcome } from './metrics.js';
import { handleRelayRpc, isRelayRpcPath, relayArgs, relayMethodOf } from './relay.js';
import { createServer, SERVER_VERSION, type AviseContext, type ToolObservation } from './server.js';

/**
 * The HTTP transport.
 *
 * Extracted from `bin.ts` so that the authenticated path is the one the tests
 * drive. A test that exercises a hand-rolled copy of this routing proves
 * nothing about the server anyone actually runs.
 *
 * Every request passes through `checkAuth` before it can reach a tool. There is
 * no second path: `handleRequest` below is the whole surface.
 *
 * Four surfaces are served here. `POST /mcp` is the MCP transport an agent's
 * client speaks. `POST /backend/<method>` is the relay RPC surface that a
 * `RemoteBackend` on another machine drives — the `LedgerBackend` seam over
 * HTTP, not a tool surface, and never advertised in `tools/list`. `GET /health`
 * is liveness. `GET /metrics` is Prometheus text. All four go through the same
 * `checkAuth` call below.
 *
 * **The order of the checks in `handle` is load-bearing**, and is:
 *
 *   1. the concurrency gate, which is the cheapest thing that can say no;
 *   2. the body size limit, so a body too large is refused before it is read
 *      into memory, let alone parsed;
 *   3. the rate limit, keyed on the presented token's hash;
 *   4. authentication;
 *   5. routing.
 *
 * Reversing any two of those is a way to make the limit useless. Parsing
 * before measuring defeats the size cap. Authenticating before rate limiting
 * makes an unlimited stream of bad tokens an unlimited stream of ledger
 * lookups.
 */

/** Reads and parses a JSON body, with no size limit. */
export async function readBody(req: IncomingMessage): Promise<unknown> {
  const outcome = await readBodyLimited(req, Number.POSITIVE_INFINITY);
  return outcome.kind === 'ok' ? outcome.body : undefined;
}

/**
 * Establishes the join token for this server and returns the plaintext so the
 * caller can print it once.
 *
 * `fixed` comes from `--join-token`. Without it a token is generated. Either
 * way only the sha256 is persisted, so restarting without `--join-token`
 * invalidates the previous one by replacing its hash — rotation by restart.
 */
export async function establishJoinToken(ctx: AviseContext, fixed?: string): Promise<string> {
  const token = fixed !== undefined && fixed.trim() !== '' ? fixed.trim() : newToken();
  await ctx.backend.setServerSecretHash(JOIN_SECRET_NAME, hashToken(token));
  return token;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/** Paths whose cost is a constant and which a probe must be able to reach. */
function isProbe(path: string, method: string): boolean {
  return (path === '/health' || path === '/healthz') && method.toUpperCase() === 'GET';
}

const LOGGED_PATHS = new Set(['/health', '/healthz', '/metrics', '/mcp']);

function pathForLog(path: string): string {
  if (LOGGED_PATHS.has(path)) return path;
  if (isRelayRpcPath(path)) return '/backend/:method';
  return 'other';
}

export interface HttpSurfaceOptions {
  /** Overrides for any cap. Anything omitted takes its default. */
  limits?: Partial<Limits> | undefined;
  /** How much to log, and where. `off` for no request log. */
  logLevel?: LogLevel | undefined;
  /** Injected in tests so stdout does not have to be captured. */
  logSink?: ((line: string) => void) | undefined;
  /** Injected in tests, so rate-limit assertions are not a race against the clock. */
  now?: (() => number) | undefined;
}

/**
 * Everything the HTTP surface owns, built together because `bin.ts` needs the
 * gate for shutdown and the metrics for `/metrics`, and because a second copy
 * of either is a counter that disagrees with the first.
 */
export interface HttpSurface {
  handler: (req: IncomingMessage, res: ServerResponse) => void;
  gate: RequestGate;
  metrics: Metrics;
  rateLimiter: RateLimiter;
  limits: Limits;
}

export function createHttpSurface(ctx: AviseContext, opts: HttpSurfaceOptions = {}): HttpSurface {
  const limits: Limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const now = opts.now ?? Date.now;
  const metrics = new Metrics({ now });
  const gate = new RequestGate(limits.maxConcurrent);
  const rateLimiter = new RateLimiter({ perMinute: limits.rateLimitPerMinute, now });
  const log = createLogger(opts.logLevel ?? 'off', opts.logSink);

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const at = now();
    const startedAt = performance.now();
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    // Filled in as the request progresses, and read once when it ends. Nothing
    // here can hold a token: see the note in `logging.ts`.
    let agentId: string | null = null;
    let tool: string | null = null;
    let verdict: string | null = null;
    let conflicts: number | undefined;
    let summary: string | undefined;
    let scopes: readonly string[] | undefined;
    let outcome: Outcome = 'error';
    let recorded = false;

    const record = (status: number): void => {
      if (recorded) return;
      recorded = true;
      metrics.request(outcome);
      const entry: RequestRecord = {
        at,
        agentId,
        tool,
        verdict,
        durationMs: performance.now() - startedAt,
        status,
        outcome,
        path: pathForLog(url.pathname),
        method,
        conflicts,
        summary,
        scopes,
      };
      log(entry);
    };

    // Recorded from the response's own lifecycle rather than at each return
    // site: `/mcp` is answered by the transport, which writes the status
    // itself, so there is no return site here that knows it.
    res.on('finish', () => record(res.statusCode));
    res.on('close', () => record(res.statusCode));

    const refuse = (
      status: number,
      why: Outcome,
      payload: Record<string, unknown>,
      headers: Record<string, string> = {},
    ): void => {
      outcome = why;
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));

      // Discard whatever is still arriving, AFTER the response is on the wire.
      //
      // Both halves of that matter. Closing a socket with unread data in its
      // receive buffer sends a TCP reset, and the client then reports
      // ECONNRESET instead of reading the status that would have told it what
      // it did wrong — which for a 413 is the whole message. So the response
      // goes out first, and then the remainder of the body is read and thrown
      // away.
      //
      // Draining is not the same as buffering, and it is the buffering that
      // the size limit exists to prevent: these bytes are never accumulated,
      // never concatenated and never parsed. Peak memory stays at one chunk
      // regardless of how much the client sends.
      req.resume();
    };

    // --- 1. the concurrency gate, and the "stop accepting" half of shutdown.
    const admission = gate.admit();
    let holdsSlot = false;
    if (admission.ok) {
      holdsSlot = true;
    } else if (admission.reason === 'closing') {
      // Correct for a probe too: a load balancer learning that this instance is
      // going away is how it stops sending traffic here.
      refuse(
        503,
        'draining',
        {
          error: 'the relay is shutting down and is not accepting new requests',
          hint: 'Retry against this relay once it is back, or against another instance.',
        },
        { 'retry-after': '5', connection: 'close' },
      );
      return;
    } else if (!isProbe(url.pathname, method)) {
      // 503, not 429. "You, specifically, are asking too often" sends the
      // reader to their own client when the truth is that the server is
      // saturated by everyone; these are different diagnoses.
      refuse(
        503,
        'shed',
        {
          error: `the relay is at its concurrency limit of ${limits.maxConcurrent} in-flight requests`,
          hint:
            'This is load shedding, not a rate limit on you. Retry shortly, or raise ' +
            '--max-concurrent if the relay has the headroom.',
        },
        { 'retry-after': '1' },
      );
      return;
    }
    // A probe under saturation falls through without a slot: it costs a
    // constant, and a health check that fails under load causes the restart
    // that makes the load worse.

    if (holdsSlot) res.on('close', () => gate.release());

    // --- the request timeout. A half-open connection is otherwise immortal,
    // and each one holds a transport and an MCP server instance.
    const timer = setTimeout(() => {
      outcome = 'timeout';
      if (!res.headersSent) {
        res.writeHead(504, { 'content-type': 'application/json', connection: 'close' });
        res.end(
          JSON.stringify({
            error: `the request exceeded the relay's ${limits.requestTimeoutMs}ms limit`,
            hint: 'Raise --request-timeout if a legitimate call needs longer.',
          }),
        );
      }
      // 504 rather than 408: the request was accepted and did not finish in
      // time, which is not the same as a client that was slow to send one.
      req.destroy();
      res.destroy();
    }, limits.requestTimeoutMs);
    timer.unref();
    res.on('close', () => clearTimeout(timer));

    void (async () => {
      // --- 2. the body, bounded. Read before authentication because the
      // claimed agent_id lives in it and the binding check cannot run without
      // it. Reading a body is not acting on it: nothing below dispatches until
      // checkAuth has returned ok.
      let body: unknown;
      if (method !== 'GET') {
        const read = await readBodyLimited(req, limits.maxBodyBytes);
        if (read.kind === 'too-large') {
          // No `Connection: close`: letting the connection finish normally is
          // what allows the client to read the 413 it is being sent.
          refuse(413, 'too_large', { ...tooLargeMessage(read) });
          return;
        }
        body = read.body;
      }

      // --- 3. the rate limit, keyed on the hash of the presented token.
      //
      // Before `checkAuth` rather than after, which is a refinement on the
      // issue as filed: the hash does not need the token to be *resolved*, so
      // limiting here also bounds an unauthenticated flood of bad tokens,
      // each of which would otherwise cost a ledger lookup. A token that is
      // absent or malformed cannot be keyed on and is refused by the cheap
      // path below anyway.
      //
      // The plaintext is never the key. This map outlives the request, and
      // secret material in a long-lived map is secret material in a heap dump.
      const bearer = parseBearer(req.headers.authorization);
      if (bearer.kind === 'present' && !isProbe(url.pathname, method)) {
        const decision = rateLimiter.check(hashToken(bearer.token));
        if (!decision.allowed) {
          refuse(
            429,
            'rate_limited',
            {
              error: `rate limit exceeded: this token may make ${limits.rateLimitPerMinute} requests per minute`,
              hint:
                `Retry after ${decision.retryAfterSeconds}s. A limit reached by a correctly ` +
                'behaving agent usually means a retry loop; raise --rate-limit if the work is real.',
            },
            { 'retry-after': String(decision.retryAfterSeconds) },
          );
          return;
        }
      }

      // --- 4. authentication.
      const auth = await checkAuth(
        { method, path: url.pathname, authorization: req.headers.authorization, body },
        ctx.backend,
      );

      if (!auth.ok) {
        // 401 is the only status that should prompt a retry with a credential,
        // so it is the only one that advertises the scheme.
        const headers: Record<string, string> = {};
        if (auth.status === 401) headers['www-authenticate'] = 'Bearer realm="avise"';
        refuse(
          auth.status,
          auth.status === 401 ? 'unauthenticated' : 'forbidden',
          { error: auth.error, hint: auth.hint },
          headers,
        );
        return;
      }
      agentId = auth.agentId;

      // --- 5. routing.

      // Health, now that it is known to be allowed. Liveness and version only:
      // it is the one unauthenticated route, so it must never read the ledger.
      if (url.pathname === '/health' || url.pathname === '/healthz') {
        outcome = 'ok';
        sendJson(res, 200, { ok: true, version: SERVER_VERSION, ledger: ctx.paths.dbPath });
        return;
      }

      // Metrics. Authenticated — see the note in `auth.ts` on why this is not
      // in the public set with health.
      if (url.pathname === '/metrics') {
        if (method.toUpperCase() !== 'GET') {
          refuse(405, 'bad_request', {
            error: 'the metrics endpoint is GET only',
            hint: 'GET /metrics with a bearer token.',
          });
          return;
        }
        outcome = 'ok';
        let activeClaims: number | null = null;
        try {
          const held = await ctx.backend.activeScopes();
          activeClaims = held.filter((s) => s.status === 'held').length;
        } catch {
          // The gauge is omitted and the failure counted. A zero would read as
          // "nothing is claimed", which is a claim about the ledger we are in
          // no position to make.
          metrics.scrapeError();
        }
        res.writeHead(200, { 'content-type': PROMETHEUS_CONTENT_TYPE });
        res.end(metrics.render({ activeClaims }, gate.inFlight));
        return;
      }

      // The relay RPC surface. `checkAuth` has already decided that the
      // presented credential may invoke this method at all; `handleRelayRpc`
      // then checks that the call does not name an agent other than the
      // caller, and dispatches.
      const relayMethod = relayMethodOf(url.pathname);
      if (relayMethod !== null) {
        tool = relayMethod;
        if (method.toUpperCase() !== 'POST') {
          refuse(405, 'bad_request', {
            error: 'the relay RPC surface is POST only',
            hint: `POST ${url.pathname} with a JSON body of {"args": [...]}.`,
          });
          return;
        }
        const args = relayArgs(body);
        if (args === null) {
          refuse(400, 'bad_request', {
            error: 'the request body must be {"args": [...]}',
            hint: 'Arguments are positional and mirror the LedgerBackend method.',
          });
          return;
        }
        const result = await handleRelayRpc(ctx.backend, relayMethod, args, auth.agentId);
        outcome = result.status < 400 ? 'ok' : 'error';
        sendJson(res, result.status, result.payload);
        return;
      }

      if (url.pathname !== '/mcp') {
        refuse(404, 'not_found', {
          error: 'not found; the MCP endpoint is POST /mcp',
          hint: 'A relay client calls POST /backend/<method>. Metrics are at GET /metrics.',
        });
        return;
      }

      // Stateless: one transport per request, so concurrent agents cannot
      // collide on JSON-RPC request ids.
      const observe = (observation: ToolObservation): void => {
        tool = observation.tool;
        verdict = observation.isError && observation.verdict === null ? 'error' : observation.verdict;
        conflicts = observation.conflicts;
        summary = observation.summary;
        scopes = observation.scopes;
        metrics.verdict(
          observation.verdict ?? (observation.isError ? 'error' : 'none'),
        );
        if (observation.conflicts !== undefined) metrics.conflictsDetected(observation.conflicts);
      };

      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = createServer(ctx, observe);
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      outcome = 'ok';
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    })().catch((err: unknown) => {
      outcome = 'error';
      process.stderr.write(`avise: http request failed: ${String(err)}\n`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal error' });
      } else {
        res.end();
      }
    });
  };

  return { handler, gate, metrics, rateLimiter, limits };
}

/**
 * Builds the request handler. `node:http`'s `createServer` takes this directly,
 * and so do the tests.
 *
 * A thin wrapper over `createHttpSurface` for callers that need nothing but the
 * handler. Anything that has to shut down gracefully or serve `/metrics` needs
 * the gate and the counters, so it builds the surface instead.
 */
export function createRequestHandler(
  ctx: AviseContext,
  opts: HttpSurfaceOptions = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  return createHttpSurface(ctx, opts).handler;
}
