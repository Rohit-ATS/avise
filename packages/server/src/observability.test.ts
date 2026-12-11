import { openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { LocalBackend } from './backend/local.js';
import { createHttpSurface, establishJoinToken, type HttpSurface } from './http.js';
import { formatRequestLog, type LogLevel } from './logging.js';
import { Metrics, OUTCOMES, VERDICT_KINDS } from './metrics.js';
import { DEFAULT_POLICY, type Policy } from './policy.js';
import type { AviseContext } from './server.js';
import { AviseTools } from './tools.js';

/**
 * The request log and `/metrics`.
 *
 * The tests that matter here are the negative ones. A log line that contains
 * a token, or an intent summary at the default level, is a disclosure that
 * ships to whatever aggregator the operator points at this — and it is found
 * by someone else, long after. So the token is asserted absent by searching
 * the whole line for it rather than by checking the fields we remembered to
 * check.
 */

function policy(): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [] };
}

interface Harness {
  base: string;
  joinToken: string;
  ledger: Ledger;
  surface: HttpSurface;
  lines: string[];
  close: () => Promise<void>;
}

async function startServer(logLevel: LogLevel = 'default'): Promise<Harness> {
  const ledger = openLedger(':memory:');
  const backend = new LocalBackend(ledger);
  const ctx: AviseContext = {
    backend,
    tools: new AviseTools(backend, policy()),
    policy: policy(),
    paths: {
      repoRoot: '/tmp/avise-test',
      aviseDir: '/tmp/avise-test/.avise',
      dbPath: ':memory:',
      dbSource: 'flag',
    },
  };
  const joinToken = await establishJoinToken(ctx);
  const lines: string[] = [];
  const surface = createHttpSurface(ctx, { logLevel, logSink: (line) => lines.push(line) });
  const server: Server = createHttpServer(surface.handler);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    joinToken,
    ledger,
    surface,
    lines,
    close: async () => {
      await new Promise<void>((done) => server.close(() => done()));
      ledger.close();
    },
  };
}

/** One MCP tool call over HTTP, the way a client makes it. */
async function callTool(
  base: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  // The streamable transport answers either JSON or a single SSE frame.
  const payload = text.startsWith('event:') || text.startsWith('data:')
    ? JSON.parse(text.split('\n').find((l) => l.startsWith('data:'))!.slice(5).trim())
    : JSON.parse(text);
  const structured = (payload as { result?: { structuredContent?: { result?: unknown } } }).result
    ?.structuredContent?.result;
  return (structured ?? {}) as Record<string, unknown>;
}

/** Registers an agent and returns its id and token. */
async function enrol(h: Harness, name: string): Promise<{ id: string; token: string }> {
  const result = await callTool(h.base, h.joinToken, 'register_agent', { name });
  return { id: String(result['agent_id']), token: String(result['token']) };
}

/* ----------------------------------------------------------- the log line */

test('a request logs one line of JSON with the agent, tool, verdict and duration', async () => {
  const h = await startServer('default');
  try {
    const agent = await enrol(h, 'logger');
    h.lines.length = 0;

    await callTool(h.base, agent.token, 'declare_intent', {
      agent_id: agent.id,
      summary: 'add a retry wrapper',
      scopes: ['symbol:PaymentService=EXTEND'],
    });

    assert.equal(h.lines.length, 1, 'exactly one line per request');
    const entry = JSON.parse(h.lines[0]!) as Record<string, unknown>;

    assert.equal(entry['tool'], 'declare_intent');
    assert.equal(entry['verdict'], 'clear');
    assert.equal(entry['agent_id'], agent.id);
    assert.equal(entry['status'], 200);
    assert.equal(entry['outcome'], 'ok');
    assert.equal(entry['path'], '/mcp');
    assert.equal(typeof entry['duration_ms'], 'number');
    // ISO 8601: sorts lexically and is unambiguous about its timezone.
    assert.match(String(entry['ts']), /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  } finally {
    await h.close();
  }
});

test('the token never appears in a log line, at any level', async () => {
  for (const level of ['default', 'verbose'] as const) {
    const h = await startServer(level);
    try {
      const agent = await enrol(h, 'secret-keeper');
      await callTool(h.base, agent.token, 'declare_intent', {
        agent_id: agent.id,
        summary: 'something',
        scopes: ['file:src/a.ts=EDIT'],
      });

      assert.ok(h.lines.length > 0, 'there should be lines to check');
      const all = h.lines.join('\n');
      // Searched for in the whole line rather than field by field: a new field
      // that happens to carry it must fail this test, which is the point.
      assert.ok(!all.includes(agent.token), `the token leaked at level ${level}`);
      assert.ok(!all.includes(h.joinToken), `the join token leaked at level ${level}`);
      // Nor the hash. It is a stable per-agent identifier that correlates
      // every line an agent ever wrote, and logs get pasted into issues.
      assert.ok(!/[0-9a-f]{64}/.test(all), `something 64-hex-shaped leaked at level ${level}`);
    } finally {
      await h.close();
    }
  }
});

test('request paths cannot leak credentials into logs', async () => {
  const h = await startServer('default');
  try {
    const cases = [
      { requestPath: `/unknown/${h.joinToken}`, loggedPath: 'other' },
      { requestPath: `/backend/${h.joinToken}`, loggedPath: '/backend/:method' },
    ];

    for (const [index, testCase] of cases.entries()) {
      const response = await fetch(`${h.base}${testCase.requestPath}`, {
        headers: { authorization: `Bearer ${h.joinToken}` },
      });
      assert.equal(response.status, 403);
      await response.text();
      await untilCount(() => h.lines.length, index + 1, 'the request log line');

      const entry = JSON.parse(h.lines[index]!) as Record<string, unknown>;
      assert.equal(entry['path'], testCase.loggedPath);
    }

    assert.ok(!h.lines.join('\n').includes(h.joinToken), 'the path must not leak the join token');
  } finally {
    await h.close();
  }
});

test('an intent summary is withheld by default and included when verbose', async () => {
  const summary = 'rewrite the payment retry path before the audit';

  const quiet = await startServer('default');
  try {
    const agent = await enrol(quiet, 'a');
    quiet.lines.length = 0;
    await callTool(quiet.base, agent.token, 'declare_intent', {
      agent_id: agent.id,
      summary,
      scopes: ['symbol:Pay=EXTEND'],
    });
    const line = quiet.lines.join('\n');
    assert.ok(!line.includes(summary), 'prose about work in progress is not default log material');
    // The scope name is the coordination product, but it is not in the default
    // line either: the default is whatever is safe to ship unreviewed.
    assert.ok(!line.includes('symbol:Pay'));
  } finally {
    await quiet.close();
  }

  const loud = await startServer('verbose');
  try {
    const agent = await enrol(loud, 'b');
    loud.lines.length = 0;
    await callTool(loud.base, agent.token, 'declare_intent', {
      agent_id: agent.id,
      summary,
      scopes: ['symbol:Pay=EXTEND'],
    });
    const entry = JSON.parse(loud.lines[0]!) as Record<string, unknown>;
    // Someone debugging their own relay should be able to see everything.
    assert.equal(entry['summary'], summary);
    assert.deepEqual(entry['scopes'], ['symbol:Pay=EXTEND']);
  } finally {
    await loud.close();
  }
});

test('log level off writes nothing, which is what stdio needs', async () => {
  const h = await startServer('off');
  try {
    await enrol(h, 'quiet');
    await fetch(`${h.base}/health`);
    assert.deepEqual(h.lines, [], 'a log line on stdout corrupts the MCP stream');
  } finally {
    await h.close();
  }
});

test('formatRequestLog has no field that could carry a token', () => {
  // The type has no token field, so this is a guard on the rendering rather
  // than on the caller: whatever is added to RequestRecord later, the line is
  // built from a fixed list.
  const line = formatRequestLog(
    {
      at: 0,
      agentId: 'agent-1',
      tool: 'declare_intent',
      verdict: 'blocked',
      durationMs: 1.5,
      status: 200,
      outcome: 'ok',
      path: '/mcp',
      method: 'POST',
      conflicts: 2,
      summary: 'prose',
      scopes: ['file:a=EDIT'],
    },
    'default',
  );
  assert.ok(line !== null);
  const entry = JSON.parse(line) as Record<string, unknown>;
  assert.equal(entry['conflicts'], 2);
  assert.ok(!('summary' in entry));
  assert.ok(!('scopes' in entry));
  assert.ok(!('token' in entry));
  assert.equal(
    formatRequestLog(
      {
        at: 0,
        agentId: null,
        tool: null,
        verdict: null,
        durationMs: 0,
        status: 200,
        outcome: 'ok',
        path: '/health',
        method: 'GET',
      },
      'off',
    ),
    null,
    'off must render nothing at all, not an empty line',
  );
});

/* -------------------------------------------------------------- /metrics */

test('metrics are served in Prometheus text format and need a credential', async () => {
  const h = await startServer();
  try {
    const anonymous = await fetch(`${h.base}/metrics`);
    // `/health` is the only unauthenticated route, and claim counts over time
    // describe a team's internal activity.
    assert.equal(anonymous.status, 401);

    const res = await fetch(`${h.base}/metrics`, {
      headers: { authorization: `Bearer ${h.joinToken}` },
    });
    assert.equal(res.status, 200, 'the join token is what an operator has before any agent enrols');
    assert.match(res.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/);

    const body = await res.text();
    for (const name of [
      'avise_requests_total',
      'avise_verdicts_total',
      'avise_active_claims',
      'avise_conflicts_detected_total',
      'avise_requests_in_flight',
    ]) {
      assert.match(body, new RegExp(`# TYPE ${name} (counter|gauge)`), `${name} needs a TYPE line`);
    }
    // Every line is either a comment or `name value`.
    for (const line of body.split('\n').filter((l) => l !== '')) {
      assert.match(line, /^(#|[a-z_]+(\{[^}]*\})? -?[\d.]+$)/, `malformed line: ${line}`);
    }
  } finally {
    await h.close();
  }
});

test('verdicts, conflicts and active claims are counted from real tool calls', async () => {
  const h = await startServer();
  try {
    const a = await enrol(h, 'agent_a');
    const b = await enrol(h, 'agent_b');

    // a declares and claims.
    const declareA = await callTool(h.base, a.token, 'declare_intent', {
      agent_id: a.id,
      summary: 'add retry wrapper',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    assert.equal(declareA['verdict'], 'clear');
    await callTool(h.base, a.token, 'claim_scope', {
      agent_id: a.id,
      intent_id: String(declareA['intent_id']),
      scopes: ['symbol:PaymentService=EXTEND'],
    });

    // b collides.
    const declareB = await callTool(h.base, b.token, 'declare_intent', {
      agent_id: b.id,
      summary: 'rewrite it',
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal(declareB['verdict'], 'blocked');

    const body = await (
      await fetch(`${h.base}/metrics`, { headers: { authorization: `Bearer ${h.joinToken}` } })
    ).text();

    const value = (pattern: RegExp): number => {
      const match = pattern.exec(body);
      assert.ok(match !== null, `no series matching ${pattern}`);
      return Number(match[1]);
    };

    assert.equal(value(/avise_verdicts_total\{kind="clear"\} (\d+)/), 1);
    assert.equal(value(/avise_verdicts_total\{kind="blocked"\} (\d+)/), 1);
    assert.ok(value(/avise_conflicts_detected_total (\d+)/) >= 1, 'the collision must be counted');
    // Read from the ledger at scrape time, not tracked incrementally: leases
    // expire on a clock, and an incremented counter drifts the moment one
    // lapses unreleased.
    assert.equal(value(/avise_active_claims (\d+)/), 1);
    assert.ok(value(/avise_requests_total\{outcome="ok"\} (\d+)/) >= 4);
  } finally {
    await h.close();
  }
});

test('every series is present at zero before anything happens', () => {
  // A series that only appears once it is non-zero makes rate() return nothing
  // rather than zero, and "no data" then looks the same as "no problems".
  const body = new Metrics().render({ activeClaims: 0 }, 0);
  for (const outcome of OUTCOMES) {
    assert.match(body, new RegExp(`avise_requests_total\\{outcome="${outcome}"\\} 0`));
  }
  for (const kind of VERDICT_KINDS) {
    assert.match(body, new RegExp(`avise_verdicts_total\\{kind="${kind}"\\} 0`));
  }
});

test('a failed ledger read omits the claims gauge rather than reporting zero', () => {
  const metrics = new Metrics();
  metrics.scrapeError();
  const body = metrics.render({ activeClaims: null }, 0);
  // A zero would read as "nothing is claimed", which is a statement about the
  // ledger we are in no position to make when the read failed.
  assert.ok(!/^avise_active_claims /m.test(body), 'the gauge must be absent, not zero');
  assert.match(body, /avise_metrics_scrape_errors_total 1/);
});

/**
 * Waits for a counter to reach a value.
 *
 * The record is written when the response closes, which is not guaranteed to
 * have happened by the time `fetch` resolves on the client side. Asserting
 * immediately is a race that passes locally and fails in CI.
 */
async function untilCount(
  read: () => number,
  want: number,
  what: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (read() < want) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what} (saw ${read()})`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('refusals are counted under their own outcome', async () => {
  const h = await startServer();
  try {
    const agent = await enrol(h, 'counter');

    // No credential at all.
    const anonymous = await fetch(`${h.base}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(anonymous.status, 401);

    // An unknown route, reached with a credential good enough to get past
    // authentication — which the join token is not, since it enrols and
    // nothing more. Without an agent token this would be a 403 and would
    // never reach the router at all.
    const missing = await fetch(`${h.base}/nope`, {
      headers: { authorization: `Bearer ${agent.token}` },
    });
    assert.equal(missing.status, 404);

    await untilCount(() => h.surface.metrics.requestCount('unauthenticated'), 1, 'the 401');
    await untilCount(() => h.surface.metrics.requestCount('not_found'), 1, 'the 404');
  } finally {
    await h.close();
  }
});
