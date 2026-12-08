/**
 * `avise dash`: serve the fleet view.
 *
 * This file is the wiring, and it is in `packages/cli` rather than in
 * `packages/dash` on purpose. `packages/dash` may not import `@avise/core` —
 * the view must never sit in the referee's path — and it holds that constraint
 * in the strongest available form: it has no dependencies at all. So someone
 * has to hand it the ledger, and the CLI is the natural someone, because it
 * already depends on `core`, `ledger` and `server`.
 *
 * What crosses the seam:
 *
 *   - the event log, read through `LedgerBackend.events`, which is why this
 *     works unchanged against a local SQLite ledger AND a relay. The
 *     cross-machine team view is not a second feature; it is the same code
 *     with a different backend.
 *   - the timeline, built by `core`'s `buildTimeline` — the replay reducer
 *     that `avise replay` already uses. There is one replay implementation in
 *     this tree, and the dash reads its output rather than reimplementing it.
 *   - arbitration, as the same `arbitrate()` behind `avise arbitrate`.
 */
import { buildTimeline, type ReplayEvent } from '@avise/core';
import {
  listenDash,
  type DashArbitration,
  type DashRead,
  type DashSource,
} from '@avise/dash';
import type { EventRow } from '@avise/ledger';
import {
  createBackend,
  ensureDbDir,
  exposureWarning,
  resolvePaths,
  type LedgerBackend,
  type LocalBackend,
} from '@avise/server';
import { arbitrate } from './commands.js';

export interface DashOptions {
  readonly db?: string;
  readonly relay?: { readonly url: string; readonly token: string };
  readonly port?: number;
  readonly host?: string;
  readonly cwd?: string;
}

/**
 * The log, cached in this process, so both hops stay deltas.
 *
 * `buildTimeline` needs the whole log: it pairs openings with closings and
 * reports gaps, and neither is computable from a suffix. Re-reading everything
 * from the backend on every poll would make the delta endpoint a lie at the
 * hop that costs the most — the relay one. So the full log lives here, the
 * backend is asked only for what is new, and the browser is sent only what is
 * new. Nothing is recomputed that has not changed except the timeline itself,
 * which is pure and cheap and whose entries are then sliced to the delta.
 */
class LogCache {
  readonly #backend: LedgerBackend;
  readonly #events: EventRow[] = [];
  #cursor = 0;

  constructor(backend: LedgerBackend) {
    this.#backend = backend;
  }

  async read(sinceSeq: number): Promise<DashRead> {
    for (const row of await this.#backend.events(this.#cursor)) {
      this.#events.push(row);
      if (row.seq > this.#cursor) this.#cursor = row.seq;
    }

    // The clock belongs to whoever holds the ledger, not to this process. For
    // a local backend that is `Date.now()` and the distinction is cosmetic;
    // against a relay it is the whole point, since the lease rows the page
    // draws rings from were stamped there.
    const now = await this.#backend.now();

    const timeline = buildTimeline(this.#events as readonly ReplayEvent[]);

    return {
      now,
      seq: this.#cursor,
      events: this.#events.filter((e) => e.seq > sinceSeq),
      entries: timeline.entries
        .filter((e) => e.seq > sinceSeq)
        .map((e) => ({
          seq: e.seq,
          at: e.at,
          actor: e.actor,
          actorName: e.actorName,
          headline: e.headline,
          type: e.type,
          sinceMs: e.sinceMs,
        })),
      // Not delta'd, and not because it would be hard. Integrity findings are
      // computed over the whole log; a subset of them would be a different and
      // wronger claim, and "this log has holes" is exactly the claim a view
      // must not get wrong by being clever about bandwidth.
      gaps: timeline.gaps.map((g) => ({ kind: g.kind, atSeq: g.atSeq, what: g.what })),
      writesInstrumented: timeline.writesInstrumented,
    };
  }
}

/**
 * Builds the source the dash is driven through.
 *
 * `arbitrate` is present only for a local ledger, and its absence is what
 * makes the page show the command instead of a button. See the note on
 * `LedgerBackend.events` for why resolving a conflict is not on the seam: it
 * is a human write, and who may perform one over a relay is a real
 * authorization question rather than a missing method. A button that silently
 * did nothing would be worse than no button.
 */
function sourceFor(backend: LedgerBackend, local: LocalBackend | null): DashSource {
  const cache = new LogCache(backend);
  const read = (sinceSeq: number): Promise<DashRead> => cache.read(sinceSeq);

  if (local === null) return { read };

  return {
    read,
    arbitrate(input): Promise<DashArbitration> {
      // Through the existing tool, verbatim. `arbitrate` already refuses an
      // unknown id and an already-resolved conflict, and already explains that
      // a ruling does not move a lease; reimplementing any of that here would
      // be a second opinion for the page to disagree with the terminal about.
      const result = arbitrate(local.ledger, {
        conflictId: input.conflictId,
        decision: input.decision,
        ...(input.note.trim() === '' ? {} : { note: input.note.trim() }),
        // `human`, exactly, and not `human (dash)`. The actor field is a
        // closed vocabulary that `core`'s replay knows: it resolves `human`,
        // `system` and `unknown` by exact match and treats anything else as an
        // agent id, so `human (dash)` would show up in every audit timeline
        // ever after as `(unregistered)`. A nicer-looking string here would
        // corrupt `avise replay` for the sake of provenance the ledger has no
        // field for — and the CLI records `human` too, so the two agree.
        by: 'human',
      });
      return Promise.resolve({ ok: result.code === 0, text: result.text });
    },
  };
}

export interface DashRunning {
  readonly url: string;
  /** What to print on startup. */
  readonly banner: string;
  /**
   * Stops listening AND closes the backend.
   *
   * Both, because the backend is what holds the SQLite file open. Closing
   * only the socket leaves the ledger locked for as long as the process
   * lives, which on Windows means the directory cannot be removed — a dash
   * restarted in a loop during development would accumulate handles, and it
   * is why this returns a promise rather than being fire-and-forget.
   */
  close(): Promise<void>;
}

/**
 * Starts the dash and returns once it is listening.
 *
 * Returned rather than printed, and closable, so a test can start one, poll it
 * and shut it down without capturing a process's stdout or leaking a port.
 */
export async function runDash(opts: DashOptions = {}): Promise<DashRunning> {
  const host = opts.host ?? '127.0.0.1';

  let backend: LedgerBackend;
  let local: LocalBackend | null = null;
  let label: string;

  if (opts.relay !== undefined) {
    // No ledger file is opened or created, and there is not supposed to be
    // one: this process holds no ledger, exactly as `avise mcp --relay` does.
    backend = createBackend({ kind: 'remote', url: opts.relay.url, token: opts.relay.token });
    label = opts.relay.url;
  } else {
    const paths = resolvePaths({
      ...(opts.db !== undefined ? { db: opts.db } : {}),
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    });
    ensureDbDir(paths.dbPath);
    backend = createBackend({ kind: 'local', dbPath: paths.dbPath });
    local = backend as LocalBackend;
    label = paths.dbPath;
  }

  const handle = await listenDash({
    source: sourceFor(backend, local),
    label,
    port: opts.port ?? 0,
    host,
  });

  const lines = [
    `avise dash  ${handle.url}`,
    '',
    `  showing  ${label}`,
    local === null
      ? '  read-only. Arbitration is not offered against a relay; the page shows the\n' +
        '  `avise arbitrate` command to run on the machine holding the ledger.'
      : '  read-only, except arbitration — which goes through `avise arbitrate`.',
  ];

  // The same warning `avise-server --http` gives, for the same reason and in
  // the same words. This page shows every scope name, intent summary, decision
  // and the whole event log, and unlike the relay it asks for no token at all:
  // binding it off loopback publishes all of that to anyone who can reach the
  // port. File contents, diffs and source code are never in the ledger and so
  // are never shown.
  const warning = exposureWarning(host, Number(new URL(handle.url).port));
  if (warning !== null) {
    lines.push('', warning, '', '  The dash has no authentication of its own. Keep it on loopback.');
  }

  return {
    url: handle.url,
    banner: lines.join('\n'),
    close: async () => {
      // Order matters: stop accepting requests before closing the ledger the
      // requests read, or an in-flight poll races a closed database.
      await handle.close();
      await backend.close();
    },
  };
}
