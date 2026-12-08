/**
 * Graceful shutdown.
 *
 * The version this replaces was four lines and hung:
 *
 * ```ts
 * http.close(() => { void ctx.backend.close().finally(() => process.exit(0)); });
 * ```
 *
 * `http.close()` stops accepting new connections and fires its callback once
 * the existing ones end — but nothing bounds that wait, nothing tells an
 * in-flight request that shutdown has begun, and an idle keep-alive connection
 * holds the callback indefinitely. The process then sits there until the
 * supervisor loses patience and sends `SIGKILL`, at which point the ledger is
 * closed by the kernel rather than by us. `better-sqlite3` killed
 * mid-transaction is how a WAL is left needing recovery, and this is the file
 * holding the team's claims.
 *
 * So, in order: stop accepting at the gate, drain what was already accepted,
 * then close the listener, then close the ledger — and, because a drain that
 * can hang forever is the bug being fixed, give up after a deadline and say
 * what was abandoned.
 *
 * The listener closes *after* the drain rather than before, which is the
 * non-obvious part. `http.close()` fires its callback only once every
 * connection has ended, so awaiting it first means waiting on exactly what the
 * drain exists to wait on, with no deadline and no way to interrupt it. It
 * also keeps the socket accepting during the drain window, which is what lets
 * a client receive the 503 that distinguishes "shutting down" from "crashed".
 */

export interface ShutdownDeps {
  /** Refuse new requests, with a reason. `RequestGate.beginClosing`. */
  stopAccepting: () => void;
  /** Stop listening. Resolves when the listener is closed. */
  closeListener: () => Promise<void>;
  /**
   * Destroy every remaining connection, called only when the drain did not
   * finish.
   *
   * Without this, `closeListener` hangs on exactly the sockets the drain just
   * gave up on: `http.close()` waits for every connection to end, and a
   * connection serving an abandoned request never does. Only on the abandoned
   * path — on a clean drain there is nothing left to destroy, and destroying
   * connections we did not have to is how a graceful shutdown stops being one.
   */
  forceCloseConnections?: (() => void) | undefined;
  /** Resolves when nothing is in flight. `RequestGate.whenIdle`. */
  drain: () => Promise<void>;
  /** Requests still in flight, for the message when the deadline wins. */
  inFlight: () => number;
  /** Close the ledger. Must be called exactly once, after the drain. */
  closeLedger: () => Promise<void>;
  /** Diagnostics. stderr in production; stdout belongs to the protocol. */
  warn: (message: string) => void;
  drainTimeoutMs: number;
  /** Injected so a test can observe the code without exiting the test runner. */
  exit: (code: number) => void;
  /** Injected for the same reason, and so the test does not sleep. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void; };
  clearTimer?: (handle: unknown) => void;
}

export interface ShutdownOutcome {
  /** True when every in-flight request finished before the deadline. */
  drained: boolean;
  /** Requests still in flight when the deadline expired. */
  abandoned: number;
  /** True when a second signal cut the drain short. */
  forced: boolean;
}

/**
 * Builds the signal handler.
 *
 * Returns `request`, which is what `SIGTERM` and `SIGINT` both call, and which
 * is safe to call any number of times:
 *
 *   - The first call runs the sequence and resolves with what happened.
 *   - A later call *during* the drain is read as "I mean it" and exits
 *     immediately. Someone pressing Ctrl-C twice wants out, and making them
 *     wait for a ten-second deadline they cannot see is the behaviour that
 *     teaches people to reach for `kill -9`.
 *   - A later call after it has finished does nothing. `SIGTERM` arriving
 *     during a `SIGINT` shutdown must not double-close the ledger.
 */
export function createShutdown(deps: ShutdownDeps): {
  request: (signal: string) => Promise<ShutdownOutcome>;
  started: () => boolean;
} {
  const setTimer = deps.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => globalThis.clearTimeout(h as never));

  let running: Promise<ShutdownOutcome> | null = null;
  let finished = false;
  let forceNow: (() => void) | null = null;

  async function run(signal: string): Promise<ShutdownOutcome> {
    deps.warn(`avise: ${signal} received, shutting down`);

    // 1. Stop accepting. The gate, not the listener: a request arriving now
    //    gets a 503 that says the relay is shutting down, which it can only
    //    receive if the socket is still being accepted. Closing the listener
    //    here instead would leave every client with a connection refused and
    //    nothing to distinguish "shutting down" from "crashed".
    deps.stopAccepting();

    // 2. Drain, with a deadline and an escape hatch for a second signal.
    //    Requests that were accepted get to finish: losing a `claim_scope`
    //    that was already granted leaves the ledger and the agent disagreeing
    //    about who holds a lease, which is worse than a slow shutdown.
    //
    //    Before closing the listener, and that order is load-bearing.
    //    `http.close()` fires its callback only once every connection has
    //    ended, so awaiting it while a request is still in flight waits on the
    //    very thing the drain is here to wait on — with no deadline and no way
    //    to be interrupted. That was the original bug, and doing it in this
    //    order reintroduces it one line further down.
    const waiting = deps.inFlight();
    if (waiting > 0) {
      deps.warn(
        `avise: draining ${waiting} in-flight request${waiting === 1 ? '' : 's'} ` +
          `(up to ${Math.round(deps.drainTimeoutMs / 1000)}s)`,
      );
    }

    const race = await new Promise<'drained' | 'deadline' | 'forced'>((resolve) => {
      let settled = false;
      const settle = (how: 'drained' | 'deadline' | 'forced'): void => {
        if (settled) return;
        settled = true;
        resolve(how);
      };

      const timer = setTimer(() => settle('deadline'), deps.drainTimeoutMs);
      // Do not hold the event loop open on this timer's account: if the drain
      // completes, the process should be free to exit at once.
      timer.unref?.();

      forceNow = () => settle('forced');
      void deps.drain().then(() => {
        clearTimer(timer);
        settle('drained');
      });
    });
    forceNow = null;
    const forced = race === 'forced';

    const abandoned = deps.inFlight();
    if (race !== 'drained' && abandoned > 0) {
      deps.warn(
        forced
          ? `avise: second signal — abandoning ${abandoned} in-flight request${abandoned === 1 ? '' : 's'}`
          : `avise: drain deadline reached — abandoning ${abandoned} in-flight ` +
              `request${abandoned === 1 ? '' : 's'}`,
      );
    }

    // 3. Now the listener. On a clean drain nothing is being served, so this
    //    returns promptly. On an abandoned path the sockets carrying those
    //    requests are destroyed first: `http.close()` waits for every
    //    connection to end, and a connection serving a request we just gave
    //    up on never ends, so skipping this turns a bounded shutdown back into
    //    the indefinite hang it was.
    if (race !== 'drained') deps.forceCloseConnections?.();
    await deps.closeListener().catch((err: unknown) => {
      deps.warn(`avise: closing the listener failed: ${String(err)}`);
    });

    // 4. Close the ledger. Once, here, and on every path above — including the
    //    deadline — because the whole point is that it closes cleanly rather
    //    than by signal.
    try {
      await deps.closeLedger();
    } catch (err) {
      deps.warn(`avise: closing the ledger failed: ${String(err)}`);
    }

    finished = true;
    const outcome: ShutdownOutcome = { drained: race === 'drained', abandoned, forced };
    // A clean drain is a success. An abandoned request is not a crash either,
    // but it is not nothing: the exit code is the only channel a supervisor
    // reads, so it says which happened.
    deps.exit(outcome.drained ? 0 : 1);
    return outcome;
  }

  return {
    request: (signal: string): Promise<ShutdownOutcome> => {
      if (finished) return running ?? Promise.resolve({ drained: true, abandoned: 0, forced: false });
      if (running !== null) {
        // Second signal during the drain.
        forceNow?.();
        return running;
      }
      running = run(signal);
      return running;
    },
    started: () => running !== null,
  };
}
