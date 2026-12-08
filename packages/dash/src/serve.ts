/**
 * The dash server: four routes, and a seam it is driven through.
 *
 * `node:http` is the only import in this package that is not one of its own
 * files, and that is the whole dependency list. `packages/dash` has no entry
 * in `dependencies` at all — not `@avise/core`, not `@avise/ledger`, not
 * `@avise/server`. The constraint it is holding is "zero imports from
 * packages/dash into packages/core, and none the other way", and the simplest
 * way to hold a constraint like that for good is to have nothing to import.
 *
 * So the ledger arrives through `DashSource`, a consumer-defined interface
 * declared here and implemented by the caller. `packages/cli` is that caller:
 * it already depends on `core`, `ledger` and `server`, so it is the right
 * place for the wiring, and the view ends up unable to reach the referee even
 * by accident. The same seam is what makes this testable without a ledger —
 * see `serve.test.ts`, which drives it from a fixture.
 *
 * READ-ONLY, with exactly one exception: `POST /v1/arbitrate`, which calls a
 * function the caller supplied and which the CLI fills in with the same
 * `arbitrate` behind `avise arbitrate`. There is no other write path, and
 * nothing here has a ledger handle to write with.
 */
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DashEvent } from './activity.js';
import { PAGE_MODULES, renderPage } from './view.js';

// ----------------------------------------------------------------- the seam

/**
 * One timeline entry, as the page needs it.
 *
 * Structurally a subset of `core`'s `ReplayEntry`, declared here so this
 * package does not import it. The caller fills these from `buildTimeline` —
 * there is one replay implementation in this tree and it is not in this
 * package.
 */
export interface DashTimelineEntry {
  readonly seq: number;
  readonly at: number;
  readonly actor: string;
  readonly actorName: string;
  readonly headline: string;
  readonly type: string;
  /** ms since the previous entry. Null for the first. */
  readonly sinceMs: number | null;
}

/** One integrity finding. Also `core`'s, and also not recomputed here. */
export interface DashGap {
  readonly kind: string;
  readonly atSeq: number;
  readonly what: string;
}

/**
 * One read of the ledger.
 *
 * Events are delta'd by `seq`; the timeline entries are delta'd with them.
 * `gaps` is not: integrity findings are computed over the whole log and a
 * subset of them would be a different, wronger claim.
 */
export interface DashRead {
  /** The ledger's clock, not this process's. See `LedgerBackend.now`. */
  readonly now: number;
  /** The highest sequence in the ledger: the cursor to poll from next. */
  readonly seq: number;
  readonly events: readonly DashEvent[];
  readonly entries: readonly DashTimelineEntry[];
  readonly gaps: readonly DashGap[];
  /**
   * False when the log holds no write observation at all, meaning the guard
   * hooks were never installed. Passed through from `core` rather than guessed
   * at, because a reader who takes its absence for "no agent ever wrote
   * outside its claim" has been misled by us.
   */
  readonly writesInstrumented: boolean;
}

export interface DashArbitration {
  readonly ok: boolean;
  /** What to show the person who clicked. The CLI's own words, verbatim. */
  readonly text: string;
}

/**
 * What the dash needs from whoever holds the ledger.
 *
 * Two methods. The first is a read and the second is the single exception to
 * read-only, so the surface itself says what this server can and cannot do.
 */
export interface DashSource {
  read(sinceSeq: number): Promise<DashRead>;
  /**
   * Record a human ruling on a conflict, through the existing tool.
   *
   * Supplied as a function rather than assumed, because it is not always
   * available: conflict resolution is not on the `LedgerBackend` seam, so a
   * relay-backed dash cannot offer it and says so instead of pretending. See
   * `DashServerOptions.arbitrateNote`.
   */
  arbitrate?(input: {
    conflictId: string;
    decision: 'allow' | 'deny';
    note: string;
  }): Promise<DashArbitration>;
}

// -------------------------------------------------------------------- server

export interface DashServerOptions {
  readonly source: DashSource;
  /** Where the ledger lives, for the header. A path, or a relay URL. */
  readonly label: string;
  /** Shown in place of the Arbitrate buttons when `arbitrate` is absent. */
  readonly arbitrateNote?: string;
  /**
   * Where `dist/` is, for serving the compiled modules the page imports.
   * Defaults to this file's own directory, which is where they are.
   */
  readonly distDir?: string;
}

const DEFAULT_ARBITRATE_NOTE =
  'Arbitration is not available from a relay-backed dash: resolving a conflict is ' +
  'not on the LedgerBackend seam. Run this on the machine holding the ledger:';

/**
 * The modules the page imports, and the only files this server reads from
 * disk. One list, shared with the page, so the two cannot drift into a route
 * that serves a file nothing asks for or a request for a file nothing serves.
 */
const SERVED_MODULES: ReadonlySet<string> = new Set<string>(PAGE_MODULES);

const MAX_BODY_BYTES = 8 * 1024;

/**
 * Builds the request handler.
 *
 * Returned separately from the listener so a test can drive it over a real
 * socket without a ledger, and so the routes are inspectable without starting
 * anything.
 */
export function createDashHandler(
  opts: DashServerOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  // `fileURLToPath`, not `new URL(...).pathname`: on Windows the latter gives
  // `/C:/...`, which `join` then treats as a rooted POSIX path and the module
  // route 500s on every Windows machine while passing every test on CI.
  const distDir = opts.distDir ?? fileURLToPath(new URL('.', import.meta.url));
  const arbitrateNote = opts.arbitrateNote ?? DEFAULT_ARBITRATE_NOTE;
  const canArbitrate = typeof opts.source.arbitrate === 'function';

  const page = renderPage({
    source: opts.label,
    canArbitrate,
    arbitrateNote,
  });

  return (req, res) => {
    void handle(req, res).catch((err: unknown) => {
      send(res, 500, 'application/json', JSON.stringify({ error: String(err) }));
    });
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A dash is bound to loopback by default and holds no credential of its
    // own, so there is no auth here to get wrong. What there is instead: it
    // answers nothing but these four routes, serves no path from disk that is
    // not one of four named files, and sets a `Content-Security-Policy` that
    // forbids the page from loading or talking to anything off this origin.
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      res.setHeader(
        'content-security-policy',
        "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
      );
      send(res, 200, 'text/html; charset=utf-8', page);
      return;
    }

    if (req.method === 'GET' && path.startsWith('/dash/')) {
      const name = path.slice('/dash/'.length);
      // An allow-list, not a sanitiser. There are exactly four files this
      // server will ever read from disk, they are named here, and `name` is
      // only ever compared against that set — never joined onto a path before
      // it has been checked.
      if (!SERVED_MODULES.has(name)) {
        send(res, 404, 'text/plain; charset=utf-8', 'not found\n');
        return;
      }
      try {
        const body = await readFile(join(distDir, name), 'utf8');
        send(res, 200, 'text/javascript; charset=utf-8', body);
      } catch (err) {
        send(
          res,
          500,
          'text/plain; charset=utf-8',
          `avise dash: could not read ${name} from ${distDir}.\n` +
            'The page serves this package\'s own compiled modules, so the package has to\n' +
            `be built: npm run build -w @avise/dash\n\n${(err as Error).message}\n`,
        );
      }
      return;
    }

    if (req.method === 'GET' && path === '/v1/events') {
      const since = Number(url.searchParams.get('since') ?? '0');
      const read = await opts.source.read(Number.isFinite(since) && since > 0 ? since : 0);
      send(res, 200, 'application/json; charset=utf-8', JSON.stringify(read));
      return;
    }

    if (path === '/v1/arbitrate') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        send(res, 405, 'application/json; charset=utf-8', JSON.stringify({ ok: false, text: 'POST only' }));
        return;
      }
      const run = opts.source.arbitrate;
      if (run === undefined) {
        send(
          res,
          501,
          'application/json; charset=utf-8',
          JSON.stringify({ ok: false, text: arbitrateNote }),
        );
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        send(
          res,
          400,
          'application/json; charset=utf-8',
          JSON.stringify({ ok: false, text: `could not read the request: ${(err as Error).message}` }),
        );
        return;
      }
      const input = body as { conflictId?: unknown; decision?: unknown; note?: unknown };
      const conflictId = typeof input.conflictId === 'string' ? input.conflictId.trim() : '';
      const decision = input.decision === 'allow' || input.decision === 'deny' ? input.decision : null;
      if (conflictId === '' || decision === null) {
        send(
          res,
          400,
          'application/json; charset=utf-8',
          JSON.stringify({
            ok: false,
            text: 'needs a conflictId and a decision of "allow" or "deny"',
          }),
        );
        return;
      }
      const outcome = await run({
        conflictId,
        decision,
        note: typeof input.note === 'string' ? input.note : '',
      });
      send(res, outcome.ok ? 200 : 409, 'application/json; charset=utf-8', JSON.stringify(outcome));
      return;
    }

    send(res, 404, 'text/plain; charset=utf-8', 'not found\n');
  }
}

function send(res: ServerResponse, code: number, type: string, body: string): void {
  res.statusCode = code;
  res.setHeader('content-type', type);
  // Nothing here is cacheable: the page is generated per process and the
  // delta endpoint is the opposite of cacheable.
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export interface ListenOptions extends DashServerOptions {
  readonly port?: number;
  /** Loopback by default. This view shows every scope name and summary. */
  readonly host?: string;
}

export interface DashHandle {
  readonly server: Server;
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Starts the dash.
 *
 * Port 0 is honoured and resolves to whatever the OS gave, which is what the
 * tests use: a fixed port in a test suite is a flake waiting for the first
 * machine that already has something on it.
 */
export function listenDash(opts: ListenOptions): Promise<DashHandle> {
  const host = opts.host ?? '127.0.0.1';
  const server = createServer(createDashHandler(opts));

  return new Promise<DashHandle>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, host, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const shown = host.includes(':') ? `[${host}]` : host;
      resolve({
        server,
        url: `http://${shown}:${port}`,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}
