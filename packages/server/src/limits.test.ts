import { openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { LocalBackend } from './backend/local.js';
import type { LedgerBackend } from './backend/types.js';
import { createHttpSurface, establishJoinToken, type HttpSurface } from './http.js';
import { DEFAULT_LIMITS, RateLimiter, RequestGate, type Limits } from './limits.js';
import { DEFAULT_POLICY, type Policy } from './policy.js';
import type { AviseContext } from './server.js';
import { AviseTools } from './tools.js';

/**
 * The limits that make an exposed HTTP surface survivable.
 *
 * Every test here drives the real `createHttpSurface` over a real socket. The
 * caps are a property of the server anyone runs or they are nothing: a test
 * that called `readBodyLimited` directly would prove the function works and
 * leave the question of whether the handler calls it unanswered — which is
 * exactly the bug that would ship.
 */

function policy(over: Partial<Policy> = {}): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [], ...over };
}

interface Harness {
  base: string;
  joinToken: string;
  ledger: Ledger;
  surface: HttpSurface;
  close: () => Promise<void>;
}

async function startServer(
  limits: Partial<Limits> = {},
  wrap?: (backend: LedgerBackend) => LedgerBackend,
): Promise<Harness> {
  const ledger = openLedger(':memory:');
  const base = new LocalBackend(ledger);
  const backend = wrap ? wrap(base) : base;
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
  const surface = createHttpSurface(ctx, { limits });
  const server: Server = createHttpServer(surface.handler);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    joinToken,
    ledger,
    surface,
    close: async () => {
      await new Promise<void>((done) => server.close(() => done()));
      try {
        ledger.close();
      } catch {
        // Already closed by a shutdown test. Closing twice is the thing those
        // tests assert does not happen, so it is not an error here.
      }
    },
  };
}

/** A well-formed token that belongs to nobody: 64 lowercase hex characters. */
const UNKNOWN_TOKEN = 'a'.repeat(64);

/* ---------------------------------------------------------------- 413 */

test('a body over the limit is refused with 413, by its declared length', async () => {
  const h = await startServer({ maxBodyBytes: 1024 });
  try {
    // 64 KiB against a 1 KiB ceiling. `fetch` sets Content-Length for a string
    // body, so this is the declared-length path: refused without reading a byte.
    const body = JSON.stringify({ padding: 'x'.repeat(64 * 1024) });
    const res = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });

    assert.equal(res.status, 413);
    const payload = (await res.json()) as { error: string; hint: string };
    assert.match(payload.error, /request body too large/);
    assert.match(payload.error, /Content-Length declared/);
    assert.match(payload.error, /limit is 1024 bytes/);
    // The fix is named, and it is a flag the operator has.
    assert.match(payload.hint, /--max-body-bytes/);

    assert.equal(h.surface.metrics.requestCount('too_large'), 1);
  } finally {
    await h.close();
  }
});

test('413 is decided before authentication, so an anonymous flood cannot reach the ledger', async () => {
  const h = await startServer({ maxBodyBytes: 512 });
  try {
    // No Authorization header at all. If the size check ran after auth this
    // would be a 401, and the body would already have been read to find the
    // agent_id in it.
    const res = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ padding: 'y'.repeat(8192) }),
    });
    assert.equal(res.status, 413, 'size must be judged before the credential');
    assert.equal(h.surface.metrics.requestCount('unauthenticated'), 0);
  } finally {
    await h.close();
  }
});

test('a chunked body with no declared length is cut off at the limit', async () => {
  const h = await startServer({ maxBodyBytes: 1024 });
  try {
    // `Content-Length` is a claim by the client. A chunked request makes no
    // claim at all, so the only check that works is counting bytes as they
    // arrive. `fetch` cannot express this; `node:http` with an explicit
    // `transfer-encoding: chunked` and no length can.
    //
    // Written in one call and ended immediately, rather than pumped in a loop:
    // a loop still writing while the server has already answered races the
    // early response, and loses on a fast loopback — the client can take an
    // EPIPE on a socket the server has finished with before it reads the
    // status. What is under test is that the running byte count refuses an
    // undeclared body, which one oversized chunk exercises exactly.
    const url = new URL(h.base);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: url.hostname,
          port: url.port,
          path: '/mcp',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      // Well past the 1 KiB ceiling, and with no Content-Length to betray it.
      req.end(`{"padding":"${'z'.repeat(8 * 1024)}"}`);
    });

    assert.equal(status, 413, 'the running byte count must catch an undeclared body');
    assert.equal(h.surface.metrics.requestCount('too_large'), 1);
  } finally {
    await h.close();
  }
});

test('a body within the limit is unaffected', async () => {
  const h = await startServer({ maxBodyBytes: 64 * 1024 });
  try {
    const res = await fetch(`${h.base}/backend/now`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${h.joinToken}` },
      body: JSON.stringify({ args: [] }),
    });
    assert.equal(res.status, 200);
    assert.equal(h.surface.metrics.requestCount('too_large'), 0);
  } finally {
    await h.close();
  }
});

/* ---------------------------------------------------------------- 429 */

test('a token over its ceiling is refused with 429 and a Retry-After', async () => {
  const h = await startServer({ rateLimitPerMinute: 2 });
  try {
    const call = (): Promise<Response> =>
      fetch(`${h.base}/backend/now`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${h.joinToken}` },
        body: JSON.stringify({ args: [] }),
      });

    // The bucket starts full at the ceiling, so exactly two requests are
    // affordable before the third has to wait.
    assert.equal((await call()).status, 200);
    assert.equal((await call()).status, 200);

    const limited = await call();
    assert.equal(limited.status, 429);

    // A client told to back off and not told for how long retries immediately,
    // which is the behaviour the limit exists to stop.
    const retryAfter = limited.headers.get('retry-after');
    assert.ok(retryAfter !== null, 'a 429 must carry Retry-After');
    assert.ok(Number(retryAfter) >= 1, `Retry-After must be a positive number of seconds, got ${retryAfter}`);

    const payload = (await limited.json()) as { error: string; hint: string };
    assert.match(payload.error, /rate limit exceeded/);
    assert.match(payload.error, /2 requests per minute/);
    assert.match(payload.hint, /--rate-limit/);

    assert.equal(h.surface.metrics.requestCount('rate_limited'), 1);
  } finally {
    await h.close();
  }
});

test('the ceiling is per token, so one agent cannot exhaust another', async () => {
  const h = await startServer({ rateLimitPerMinute: 1 });
  try {
    const call = (token: string): Promise<Response> =>
      fetch(`${h.base}/backend/now`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ args: [] }),
      });

    assert.equal((await call(h.joinToken)).status, 200);
    assert.equal((await call(h.joinToken)).status, 429, 'the join token is now out of budget');

    // A different token, with its own bucket. It is refused for being unknown
    // — 403, from checkAuth — and emphatically not for being rate limited,
    // which would mean one caller's loop had starved everyone else.
    const other = await call(UNKNOWN_TOKEN);
    assert.equal(other.status, 403, 'a different token must have its own budget');
  } finally {
    await h.close();
  }
});

test('/health is never rate limited, because a probe failing under load inverts its purpose', async () => {
  const h = await startServer({ rateLimitPerMinute: 1 });
  try {
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${h.base}/health`);
      assert.equal(res.status, 200, `health must stay up (attempt ${i + 1})`);
    }
    assert.equal(h.surface.metrics.requestCount('rate_limited'), 0);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------- the limiter, in isolation */

test('the rate limiter refills over time and evicts idle buckets', () => {
  let clock = 1_000_000;
  const limiter = new RateLimiter({ perMinute: 60, now: () => clock });

  // Drain the bucket.
  for (let i = 0; i < 60; i += 1) {
    assert.equal(limiter.check('k').allowed, true, `request ${i + 1} should be affordable`);
  }
  const refused = limiter.check('k');
  assert.equal(refused.allowed, false);

  // 60/minute is one per second, so a second buys exactly one request.
  clock += 1000;
  assert.equal(limiter.check('k').allowed, true);
  assert.equal(limiter.check('k').allowed, false);

  // A bucket that has sat idle long enough to refill completely holds no
  // state worth keeping, so the map cannot grow without bound.
  assert.equal(limiter.size, 1);
  clock += RateLimiter.IDLE_EVICT_MS + 60_000;
  assert.equal(limiter.evictIdle(clock), 1);
  assert.equal(limiter.size, 0);
});

test('Retry-After is never zero', () => {
  let clock = 0;
  const limiter = new RateLimiter({ perMinute: 60, now: () => clock });
  for (let i = 0; i < 60; i += 1) limiter.check('k');
  const refused = limiter.check('k');
  assert.equal(refused.allowed, false);
  if (!refused.allowed) {
    // A `Retry-After: 0` invites the retry that is already the problem, even
    // when the arithmetic says a token is 16ms away.
    assert.ok(refused.retryAfterSeconds >= 1, 'Retry-After must be at least a second');
  }
});

/* --------------------------------------------------------- concurrency cap */

test('the gate sheds past its ceiling and never goes negative', () => {
  const gate = new RequestGate(2);
  assert.equal(gate.admit().ok, true);
  assert.equal(gate.admit().ok, true);

  const shed = gate.admit();
  assert.equal(shed.ok, false);
  if (!shed.ok) assert.equal(shed.reason, 'saturated');
  assert.equal(gate.inFlight, 2);

  gate.release();
  assert.equal(gate.admit().ok, true);

  // More releases than admissions — a double 'close' event on one response —
  // must not leave a negative count that permanently inflates the headroom.
  gate.release();
  gate.release();
  gate.release();
  gate.release();
  assert.equal(gate.inFlight, 0);
});

test('a closing gate refuses with a reason, not by dropping the connection', () => {
  const gate = new RequestGate(8);
  assert.equal(gate.admit().ok, true);
  gate.beginClosing();
  const refused = gate.admit();
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.reason, 'closing');
  // Idempotent: a second signal must not throw or change the answer.
  gate.beginClosing();
  assert.equal(gate.closing, true);
});

test('a saturated relay sheds with 503, not 429', async () => {
  const h = await startServer({ maxConcurrent: 1 });
  try {
    // Occupy the only slot with a request that cannot finish until released.
    h.surface.gate.admit();

    const res = await fetch(`${h.base}/backend/now`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${h.joinToken}` },
      body: JSON.stringify({ args: [] }),
    });

    // 429 would send the reader to their own client's retry logic when the
    // truth is that the server is saturated by everyone. Different diagnosis,
    // different status.
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '1');
    const payload = (await res.json()) as { error: string; hint: string };
    assert.match(payload.error, /concurrency limit of 1/);
    assert.match(payload.hint, /not a rate limit on you/);
    assert.equal(h.surface.metrics.requestCount('shed'), 1);

    h.surface.gate.release();
  } finally {
    await h.close();
  }
});

test('a probe still answers while the relay is shedding load', async () => {
  const h = await startServer({ maxConcurrent: 1 });
  try {
    h.surface.gate.admit();
    // A health check that fails under load causes the restart that makes the
    // load worse, and it costs a constant to serve.
    const res = await fetch(`${h.base}/health`);
    assert.equal(res.status, 200);
    h.surface.gate.release();
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------ the defaults */

test('the defaults are above anything the eight tools send', () => {
  // A regression guard with a reason: these numbers are the difference between
  // a cap that catches a runaway client and one that breaks a working team.
  assert.ok(DEFAULT_LIMITS.maxBodyBytes >= 1024 * 1024);
  assert.ok(DEFAULT_LIMITS.rateLimitPerMinute >= 60, 'at least one request a second per agent');
  assert.ok(DEFAULT_LIMITS.maxConcurrent >= 8);
  assert.ok(DEFAULT_LIMITS.requestTimeoutMs >= 5000);
});
