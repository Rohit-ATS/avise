import type { IncomingMessage } from 'node:http';

/**
 * The limits that make an exposed HTTP surface boring.
 *
 * Every value here exists because the default — no limit — is only safe on
 * loopback. `--host 0.0.0.0` is one word on a command line (see `bind.ts`),
 * and after it the process holding a team's ledger is reachable by anything
 * that can route to the port. None of this is novel; it is the set of caps
 * every network service needs and this one did not have.
 *
 * No new dependencies. A token bucket is a number and a timestamp, and the
 * alternative is a production dependency for arithmetic.
 */

/** Every cap, in one place, so `--help` and the defaults cannot drift. */
export interface Limits {
  /**
   * Largest request body, in bytes. Rejected with 413 before parsing.
   *
   * 1 MiB. The eight tools send JSON-RPC envelopes around a handful of scope
   * strings and a sentence; the largest plausible legitimate body is a
   * `set_mission` with a long constraint list, which is kilobytes. This is
   * orders of magnitude of headroom and still nowhere near a heap.
   */
  maxBodyBytes: number;
  /**
   * Requests per minute per token, as a token-bucket capacity and refill rate.
   *
   * 600 is ten per second sustained, which no correctly behaving agent
   * approaches — a tool call per second per agent would be frantic. It is set
   * to catch a retry loop, not to ration normal work.
   */
  rateLimitPerMinute: number;
  /** How long one request may take before it is ended. */
  requestTimeoutMs: number;
  /**
   * Ceiling on in-flight requests. Excess is shed, not queued: an unbounded
   * queue is the same failure one layer down, with worse latency.
   */
  maxConcurrent: number;
  /** How long a shutdown waits for in-flight requests before exiting anyway. */
  drainTimeoutMs: number;
}

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze<Limits>({
  maxBodyBytes: 1024 * 1024,
  rateLimitPerMinute: 600,
  requestTimeoutMs: 30_000,
  maxConcurrent: 64,
  drainTimeoutMs: 10_000,
});

/* -------------------------------------------------------------- body reading */

export type BodyOutcome =
  | { kind: 'ok'; body: unknown; bytes: number }
  | {
      kind: 'too-large';
      /** The ceiling that was exceeded. */
      limit: number;
      /** Bytes seen, or declared by `Content-Length` when that is what caught it. */
      saw: number;
      /** True when `Content-Length` caught it, before a byte of body was read. */
      declared: boolean;
    };

/**
 * Reads and parses a JSON body, refusing one over `maxBytes`.
 *
 * Two checks, and the second is the one that matters.
 *
 * `Content-Length` is checked first because it lets us refuse without reading
 * anything at all. But it is a *claim by the client*: a chunked request sends
 * no length, and a dishonest one sends a small number followed by a large
 * body. So the bytes are also counted as they arrive, and the stream is
 * destroyed the moment the running total passes the ceiling.
 *
 * Nothing is parsed until the whole body is known to be within the limit. A
 * 413 produced by concatenating, parsing and then measuring would be this bug
 * with extra steps — the point is to never build the string.
 *
 * An unparseable or empty body yields `{ kind: 'ok', body: undefined }`,
 * preserving the behaviour of the `readBody` this replaces: deciding what a
 * missing body means belongs to the route, not here.
 */
export async function readBodyLimited(
  req: IncomingMessage,
  maxBytes: number,
): Promise<BodyOutcome> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    // Nothing has been read, and nothing will be. The stream is paused rather
    // than destroyed: destroying it here resets the connection, and the client
    // then sees ECONNRESET instead of the 413 that would have told it what it
    // did wrong. The caller writes the response and closes the connection
    // after it has flushed.
    req.pause();
    return { kind: 'too-large', limit: maxBytes, saw: declared, declared: true };
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      total += buf.length;
      if (total > maxBytes) {
        // Paused, not destroyed — see the note above. Reading stops here, so
        // the rest of the body is never brought into memory.
        req.pause();
        return { kind: 'too-large', limit: maxBytes, saw: total, declared: false };
      }
      chunks.push(buf);
    }
  } catch {
    // An aborted or reset connection mid-body. There is no body, which the
    // routes already handle; it is not a size failure and must not be reported
    // as one.
    return { kind: 'ok', body: undefined, bytes: total };
  }

  if (chunks.length === 0) return { kind: 'ok', body: undefined, bytes: 0 };
  try {
    return { kind: 'ok', body: JSON.parse(Buffer.concat(chunks).toString('utf8')), bytes: total };
  } catch {
    return { kind: 'ok', body: undefined, bytes: total };
  }
}

/** The 413 body. Separate so the test and the handler cannot disagree. */
export function tooLargeMessage(outcome: Extract<BodyOutcome, { kind: 'too-large' }>): {
  error: string;
  hint: string;
} {
  const how = outcome.declared
    ? `Content-Length declared ${outcome.saw} bytes`
    : `the body exceeded ${outcome.saw} bytes as it arrived`;
  return {
    error: `request body too large: ${how}, and the limit is ${outcome.limit} bytes`,
    hint:
      'avise tool calls are small; a body this size is usually a client bug. ' +
      'Raise --max-body-bytes if a legitimate call really needs more.',
  };
}

/* ------------------------------------------------------------ rate limiting */

export type RateDecision =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterSeconds: number };

interface Bucket {
  /** Whole and fractional requests available. */
  tokens: number;
  /** When `tokens` was last brought up to date. */
  updatedAt: number;
}

/**
 * A per-token request ceiling, held in memory.
 *
 * In memory on purpose. We ship a single-process relay; a shared counter would
 * introduce a distributed-systems problem — and a Redis dependency — to solve
 * one we do not have. If the relay is ever replicated this is the thing to
 * revisit, and it is one class.
 *
 * A token bucket rather than a fixed window: a fixed window lets a client send
 * two full allowances back to back across a boundary, which is precisely the
 * burst the limiter exists to flatten. A bucket also gives an honest
 * `Retry-After` — the time until one request is affordable again is a
 * calculation, not a guess.
 *
 * **Keys are token hashes, never plaintext tokens.** The hash is already
 * computed during authentication, and this map outlives any one request;
 * holding secret material in it for the lifetime of the process, where it can
 * reach a heap dump, would be a poor trade for nothing.
 */
export class RateLimiter {
  readonly #perMinute: number;
  readonly #ratePerMs: number;
  readonly #now: () => number;
  readonly #buckets = new Map<string, Bucket>();
  /** Checks since the last eviction sweep. */
  #sinceSweep = 0;

  /**
   * How long a full, untouched bucket is kept. A bucket at capacity is
   * indistinguishable from a fresh one, so dropping it loses no state.
   */
  static readonly IDLE_EVICT_MS = 10 * 60_000;
  /** Sweep every this many checks: an O(n) walk amortised to nothing. */
  static readonly SWEEP_EVERY = 512;

  constructor(opts: { perMinute: number; now?: () => number }) {
    this.#perMinute = Math.max(1, opts.perMinute);
    this.#ratePerMs = this.#perMinute / 60_000;
    this.#now = opts.now ?? Date.now;
  }

  /** Buckets currently held. For the eviction test. */
  get size(): number {
    return this.#buckets.size;
  }

  /**
   * Charges one request to `key`.
   *
   * Callers must pass a token hash. Nothing here can verify that, which is why
   * the single call site in `http.ts` is the one place it is derived.
   */
  check(key: string): RateDecision {
    const now = this.#now();
    this.#maybeSweep(now);

    const bucket = this.#buckets.get(key) ?? { tokens: this.#perMinute, updatedAt: now };
    // Refill for elapsed time, capped at capacity.
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(this.#perMinute, bucket.tokens + elapsed * this.#ratePerMs);
    bucket.updatedAt = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.#buckets.set(key, bucket);
      return { allowed: true, remaining: Math.floor(bucket.tokens) };
    }

    this.#buckets.set(key, bucket);
    // Time until one whole token exists. Always at least a second: a
    // `Retry-After: 0` invites the retry that is already the problem.
    const waitMs = (1 - bucket.tokens) / this.#ratePerMs;
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
  }

  /** Drops buckets that are back at capacity and idle, so the map cannot grow forever. */
  evictIdle(now: number = this.#now(), idleMs: number = RateLimiter.IDLE_EVICT_MS): number {
    let dropped = 0;
    for (const [key, bucket] of this.#buckets) {
      const idle = now - bucket.updatedAt;
      if (idle < idleMs) continue;
      // Idle long enough to have refilled completely, so there is nothing to remember.
      if (bucket.tokens + idle * this.#ratePerMs >= this.#perMinute) {
        this.#buckets.delete(key);
        dropped += 1;
      }
    }
    return dropped;
  }

  #maybeSweep(now: number): void {
    this.#sinceSweep += 1;
    if (this.#sinceSweep < RateLimiter.SWEEP_EVERY) return;
    this.#sinceSweep = 0;
    this.evictIdle(now);
  }
}

/* ------------------------------------------- concurrency, and the drain gate */

export type Admission =
  | { ok: true }
  | { ok: false; reason: 'saturated'; inFlight: number }
  | { ok: false; reason: 'closing' };

/**
 * The in-flight request count, which is two features sharing one counter.
 *
 * While running it enforces `maxConcurrent`. While shutting down it is what
 * the drain waits on. These were going to be two counters that disagree, so
 * they are one.
 *
 * `beginClosing` is the "stop accepting" step of a graceful shutdown: requests
 * already admitted run to completion, and new ones are refused with a reason
 * rather than a dropped connection.
 */
export class RequestGate {
  readonly #max: number;
  #inFlight = 0;
  #closing = false;
  readonly #idleWaiters: Array<() => void> = [];

  constructor(max: number) {
    this.#max = Math.max(1, max);
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  get closing(): boolean {
    return this.#closing;
  }

  /** Takes a slot, or says why it cannot. Pair every `{ ok: true }` with `release`. */
  admit(): Admission {
    if (this.#closing) return { ok: false, reason: 'closing' };
    if (this.#inFlight >= this.#max) {
      return { ok: false, reason: 'saturated', inFlight: this.#inFlight };
    }
    this.#inFlight += 1;
    return { ok: true };
  }

  release(): void {
    this.#inFlight = Math.max(0, this.#inFlight - 1);
    if (this.#inFlight === 0) {
      // Copied out before notifying: a waiter is free to do anything.
      const waiters = this.#idleWaiters.splice(0, this.#idleWaiters.length);
      for (const wake of waiters) wake();
    }
  }

  /** Refuse further requests. Idempotent, so a second signal is harmless. */
  beginClosing(): void {
    this.#closing = true;
  }

  /** Resolves once nothing is in flight. Resolves immediately when already idle. */
  whenIdle(): Promise<void> {
    if (this.#inFlight === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.#idleWaiters.push(resolve));
  }
}
