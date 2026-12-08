/**
 * The real server binary, shut down by a real signal.
 *
 * `packages/server/src/shutdown.test.ts` owns the sequence — stop accepting,
 * drain, close the listener, close the ledger — with every dependency injected
 * so each branch is reachable. What it cannot cover is the wiring in `bin.ts`:
 * that `SIGTERM` and `SIGINT` are actually registered, that they reach the
 * sequence, and that the process ends with the exit code the sequence chose.
 * A handler nobody installed passes every unit test ever written for it.
 *
 * So this starts `avise-server --http` as a child, sends it a signal, and
 * checks that it stopped on purpose: exit code 0, the shutdown lines on
 * stderr, and a ledger that opens afterwards without recovery. The last one is
 * the point of the whole exercise — SQLite killed mid-transaction is how a WAL
 * is left needing repair, and this is the file holding a team's claims.
 */
import { openLedger } from '@avise/ledger';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/** The built server binary, which is what an operator runs. */
const SERVER_BIN = resolve(
  dirname(fileURLToPath(import.meta.url)),
  // This file runs from test/integration/dist, so three levels up is the
  // workspace root.
  '..',
  '..',
  '..',
  'packages',
  'server',
  'dist',
  'bin.js',
);

/**
 * POSIX signals do not survive the trip on Windows: Git Bash and
 * `child.kill()` both end up at `TerminateProcess`, which ends the process
 * without running a handler. There is nothing to assert about a signal that
 * cannot be delivered, and CI covers Linux and macOS, where it can.
 */
const SIGNALS_WORK = process.platform !== 'win32';

const TOKEN = 'c'.repeat(64);

interface Server {
  child: ChildProcessWithoutNullStreams;
  port: number;
  dbPath: string;
  dir: string;
  stderr: () => string;
  stdout: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  cleanup: () => Promise<void>;
}

async function startServer(): Promise<Server> {
  const dir = mkdtempSync(join(tmpdir(), 'avise-shutdown-'));
  const dbPath = join(dir, 'ledger.db');

  const child = spawn(
    process.execPath,
    [
      SERVER_BIN,
      '--http',
      // Port 0 is not offered by the CLI, so the OS cannot pick. A port in the
      // ephemeral range keeps the chance of a collision negligible without
      // adding a flag that exists only for this test.
      '--port',
      String(40_000 + Math.floor(Math.random() * 20_000)),
      '--host',
      '127.0.0.1',
      '--db',
      dbPath,
      '--join-token',
      TOKEN,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  ) as ChildProcessWithoutNullStreams;

  let err = '';
  let out = '';
  child.stderr.setEncoding('utf8');
  child.stdout.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    err += chunk;
  });
  child.stdout.on('data', (chunk: string) => {
    out += chunk;
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve_) => {
    child.on('exit', (code, signal) => resolve_({ code, signal }));
  });

  // Wait for the banner rather than sleeping: it is printed after `listen`
  // resolves, so it is the signal that the port is actually open.
  const deadline = Date.now() + 20_000;
  while (!/listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp/.test(err)) {
    if (Date.now() > deadline) throw new Error(`server did not start: ${err}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  const port = Number(/listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(err)![1]);

  return {
    child,
    port,
    dbPath,
    dir,
    stderr: () => err,
    stdout: () => out,
    exited,
    cleanup: async () => {
      // Wait for the process to be gone before removing its ledger. Windows
      // refuses to unlink a file another process still has open, and SQLite
      // holds it until the process ends — so a kill followed immediately by a
      // remove fails with EPERM for a reason that has nothing to do with the
      // test.
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          rmSync(dir, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      // A leftover temp directory is not a test failure. The OS cleans it.
    },
  };
}

test(
  'SIGTERM shuts the real server down cleanly and leaves the ledger openable',
  { skip: SIGNALS_WORK ? false : 'POSIX signals are not delivered to handlers on Windows' },
  async () => {
    const server = await startServer();
    try {
      // Prove it is serving before it is asked to stop, so a clean exit cannot
      // be confused with a server that never came up.
      const health = await fetch(`http://127.0.0.1:${server.port}/health`);
      assert.equal(health.status, 200);

      server.child.kill('SIGTERM');
      const { code, signal } = await server.exited;

      // Exit 0 is the sequence's own choice for a completed drain. A process
      // killed by the signal would report the signal instead, which is exactly
      // the outcome this change exists to prevent.
      assert.equal(signal, null, 'the process must exit on its own, not die of the signal');
      assert.equal(code, 0, `expected a clean exit, got ${code}: ${server.stderr()}`);

      assert.match(server.stderr(), /SIGTERM received, shutting down/);

      // The real assertion. A ledger closed by SIGKILL mid-transaction needs
      // recovery; one closed by us opens and answers a query.
      assert.ok(existsSync(server.dbPath), 'the ledger file should exist');
      const ledger = openLedger(server.dbPath);
      try {
        assert.deepEqual(ledger.activeScopes(), [], 'the ledger must open without recovery');
      } finally {
        ledger.close();
      }

      // A hot WAL left behind is the symptom of an unclean close.
      assert.ok(!existsSync(`${server.dbPath}-journal`), 'no rollback journal should be left');
    } finally {
      await server.cleanup();
    }
  },
);

test(
  'SIGINT is wired to the same sequence as SIGTERM',
  { skip: SIGNALS_WORK ? false : 'POSIX signals are not delivered to handlers on Windows' },
  async () => {
    // Registered separately in `bin.ts`, so it can be forgotten separately.
    const server = await startServer();
    try {
      server.child.kill('SIGINT');
      const { code, signal } = await server.exited;
      assert.equal(signal, null);
      assert.equal(code, 0, `expected a clean exit, got ${code}: ${server.stderr()}`);
      assert.match(server.stderr(), /SIGINT received, shutting down/);
    } finally {
      await server.cleanup();
    }
  },
);

test('the server logs one JSON line per request to stdout, and no token', async () => {
  // Not signal-dependent, so it runs everywhere: this is the only test that
  // sees the log the way an operator does, as the child's actual stdout.
  const server = await startServer();
  try {
    await fetch(`http://127.0.0.1:${server.port}/health`);
    await fetch(`http://127.0.0.1:${server.port}/metrics`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });

    const deadline = Date.now() + 10_000;
    while (server.stdout().split('\n').filter((l) => l.trim() !== '').length < 2) {
      if (Date.now() > deadline) throw new Error(`no log lines: ${JSON.stringify(server.stdout())}`);
      await new Promise((r) => setTimeout(r, 25));
    }

    const lines = server.stdout().split('\n').filter((l) => l.trim() !== '');
    for (const line of lines) {
      // Every line parses on its own. A multi-line record is a parsing problem
      // for every tool downstream.
      const entry = JSON.parse(line) as Record<string, unknown>;
      assert.equal(entry['msg'], 'request');
      assert.equal(typeof entry['duration_ms'], 'number');
    }
    assert.ok(lines.some((l) => l.includes('"path":"/metrics"')));

    // The join token was passed on the command line and used in a header, and
    // it appears in neither the log nor anything derived from it.
    const all = lines.join('\n');
    assert.ok(!all.includes(TOKEN), 'the token must never reach the request log');
    assert.ok(!/[0-9a-f]{64}/.test(all), 'nothing token-shaped belongs in the log');
  } finally {
    await server.cleanup();
  }
});

test('the startup banner goes to stderr, so stdout carries only the log', async () => {
  const server = await startServer();
  try {
    // stdout is a machine-readable stream. The banner contains the join token,
    // and a secret in a stream destined for a log aggregator is the disclosure
    // the log level decisions exist to avoid.
    assert.ok(!server.stdout().includes(TOKEN), 'the join token must not go to stdout');
    assert.ok(!server.stdout().includes('join token'));
    assert.match(server.stderr(), /join token: /);
  } finally {
    await server.cleanup();
  }
});
