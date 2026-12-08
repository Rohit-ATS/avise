import { openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { LocalBackend } from './backend/local.js';
import type { LedgerBackend } from './backend/types.js';
import { createHttpSurface, establishJoinToken, type HttpSurface } from './http.js';
import { DEFAULT_POLICY, type Policy } from './policy.js';
import type { AviseContext } from './server.js';
import { createShutdown } from './shutdown.js';
import { AviseTools } from './tools.js';

/**
 * Shutdown.
 *
 * The version this replaces called `http.close()` and exited from its
 * callback, which hangs on an idle keep-alive socket and leaves the ledger to
 * be closed by `SIGKILL`. `better-sqlite3` killed mid-transaction is how a WAL
 * is left needing recovery, so "the ledger closed because we closed it" is the
 * property under test, not a detail of it.
 */

function policy(): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [] };
}

/** A latch a test can hold a request open with, and then release. */
function latch(): { wait: Promise<void>; release: () => void } {
  let release = (): void => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

/**
 * Wraps a backend so one read blocks until a latch opens, and counts closes.
 *
 * A Proxy rather than a subclass: `LocalBackend` has private fields, so its
 * methods must run with `this` bound to the real instance.
 */
function instrument(
  backend: LedgerBackend,
  hold: Promise<void>,
  closes: { count: number },
): LedgerBackend {
  return new Proxy(backend, {
    get(target, prop) {
      if (prop === 'activeScopes') {
        return async (...args: unknown[]) => {
          await hold;
          return (target as unknown as Record<string, (...a: unknown[]) => unknown>)[
            'activeScopes'
          ]!(...args);
        };
      }
      if (prop === 'close') {
        return async () => {
          closes.count += 1;
          return backend.close();
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as LedgerBackend;
}

interface Harness {
  base: string;
  joinToken: string;
  ledger: Ledger;
  surface: HttpSurface;
  http: Server;
  closes: { count: number };
  release: () => void;
  warnings: string[];
  exits: number[];
  shutdown: ReturnType<typeof createShutdown>;
}

async function startServer(drainTimeoutMs = 5000): Promise<Harness> {
  const ledger = openLedger(':memory:');
  const closes = { count: 0 };
  const gate = latch();
  const backend = instrument(new LocalBackend(ledger), gate.wait, closes);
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
  // A short request timeout so a test that deliberately abandons a request
  // does not then wait out the 30s default.
  const surface = createHttpSurface(ctx, { limits: { requestTimeoutMs: 2000 } });
  const http = createHttpServer(surface.handler);
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', () => done()));
  const { port } = http.address() as AddressInfo;

  const warnings: string[] = [];
  const exits: number[] = [];
  const shutdown = createShutdown({
    stopAccepting: () => surface.gate.beginClosing(),
    closeListener: () =>
      new Promise<void>((done) => {
        http.close(() => done());
        http.closeIdleConnections();
      }),
    forceCloseConnections: () => http.closeAllConnections(),
    drain: () => surface.gate.whenIdle(),
    inFlight: () => surface.gate.inFlight,
    closeLedger: () => ctx.backend.close(),
    warn: (message) => warnings.push(message),
    drainTimeoutMs,
    // Injected: a test that called process.exit would take the runner with it.
    exit: (code) => exits.push(code),
  });

  return {
    base: `http://127.0.0.1:${port}`,
    joinToken,
    ledger,
    surface,
    http,
    closes,
    release: gate.release,
    warnings,
    exits,
    shutdown,
  };
}

/** Waits for a condition, rather than sleeping a guessed interval. */
async function until(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('an in-flight request finishes, then the ledger closes, and only once', async () => {
  const h = await startServer();

  // A request that is now blocked inside the handler, holding a gate slot.
  const inFlight = fetch(`${h.base}/metrics`, {
    headers: { authorization: `Bearer ${h.joinToken}` },
  });
  await until(() => h.surface.gate.inFlight === 1, 'the request to be in flight');

  // SIGTERM arrives mid-request.
  const shutting = h.shutdown.request('SIGTERM');

  // 1. Stop accepting. A request arriving now is told why, rather than having
  //    its connection dropped and being left to guess.
  await until(() => h.surface.gate.closing, 'the gate to stop accepting');
  const rejected = await fetch(`${h.base}/health`).catch(() => null);
  assert.ok(rejected !== null, 'the listener should still answer during the drain');
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.get('retry-after'), '5');
  const body = (await rejected.json()) as { error: string };
  assert.match(body.error, /shutting down/);

  // 2. The ledger is NOT closed yet. Closing it under a request that is still
  //    running is the failure this whole file is about.
  assert.equal(h.closes.count, 0, 'the ledger must not close while a request is in flight');

  // 3. Let the in-flight request finish. It was accepted, so it completes:
  //    losing a granted claim leaves the ledger and the agent disagreeing
  //    about who holds a lease.
  h.release();
  const served = await inFlight;
  assert.equal(served.status, 200, 'an accepted request must be served to completion');
  assert.match(await served.text(), /avise_active_claims/);

  const outcome = await shutting;

  // 4. Drained cleanly, ledger closed exactly once, exit code 0.
  assert.equal(outcome.drained, true, 'the drain must complete, not time out');
  assert.equal(outcome.abandoned, 0);
  assert.equal(outcome.forced, false);
  assert.equal(h.closes.count, 1, 'the ledger must close exactly once');
  assert.deepEqual(h.exits, [0]);
  assert.ok(
    h.warnings.some((w) => /draining 1 in-flight request\b/.test(w)),
    `the drain should say what it is waiting for: ${JSON.stringify(h.warnings)}`,
  );
});

test('a second signal during the drain exits without waiting', async () => {
  const h = await startServer(60_000);
  const inFlight = fetch(`${h.base}/metrics`, {
    headers: { authorization: `Bearer ${h.joinToken}` },
  }).catch(() => null);
  await until(() => h.surface.gate.inFlight === 1, 'the request to be in flight');

  const first = h.shutdown.request('SIGINT');
  await until(() => h.surface.gate.closing, 'the gate to stop accepting');

  // Ctrl-C twice means "I mean it". Making someone wait out a 60s deadline
  // they cannot see is what teaches people to reach for kill -9.
  const second = h.shutdown.request('SIGINT');
  const outcome = await first;
  assert.equal(await second, outcome, 'a repeat signal joins the shutdown already running');

  assert.equal(outcome.forced, true);
  assert.equal(outcome.drained, false);
  assert.equal(outcome.abandoned, 1);
  // Still closed by us, not by a signal. That is the whole point.
  assert.equal(h.closes.count, 1);
  assert.deepEqual(h.exits, [1], 'an abandoned request is not a clean exit');
  assert.ok(h.warnings.some((w) => /second signal/.test(w)));

  h.release();
  await inFlight;
});

test('the drain deadline expires rather than hanging forever', async () => {
  // The deadline is the fix for the original bug: a wait that cannot end.
  const h = await startServer(50);
  const inFlight = fetch(`${h.base}/metrics`, {
    headers: { authorization: `Bearer ${h.joinToken}` },
  }).catch(() => null);
  await until(() => h.surface.gate.inFlight === 1, 'the request to be in flight');

  const outcome = await h.shutdown.request('SIGTERM');

  assert.equal(outcome.drained, false);
  assert.equal(outcome.abandoned, 1);
  assert.equal(outcome.forced, false);
  assert.equal(h.closes.count, 1, 'the ledger closes on the deadline path too');
  assert.deepEqual(h.exits, [1]);
  assert.ok(
    h.warnings.some((w) => /drain deadline reached/.test(w)),
    `the operator must be told what was abandoned: ${JSON.stringify(h.warnings)}`,
  );

  h.release();
  await inFlight;
});

test('shutting down an idle server closes the ledger immediately', async () => {
  const h = await startServer();
  assert.equal(h.surface.gate.inFlight, 0);
  const outcome = await h.shutdown.request('SIGTERM');
  assert.equal(outcome.drained, true);
  assert.equal(outcome.abandoned, 0);
  assert.equal(h.closes.count, 1);
  assert.deepEqual(h.exits, [0]);
  // No drain message: there was nothing to drain, and a line saying it waited
  // for zero requests is noise that trains people to skim the log.
  assert.ok(!h.warnings.some((w) => /draining/.test(w)));
});

test('a shutdown that has finished does not run again', async () => {
  const h = await startServer();
  await h.shutdown.request('SIGTERM');
  assert.equal(h.closes.count, 1);
  // SIGTERM arriving after a SIGINT shutdown completed must not double-close
  // the ledger or exit a second time.
  await h.shutdown.request('SIGINT');
  assert.equal(h.closes.count, 1, 'the ledger must not be closed twice');
  assert.deepEqual(h.exits, [0]);
});
