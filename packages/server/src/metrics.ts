import { SERVER_VERSION } from './server.js';

/**
 * Metrics, in Prometheus text exposition format, written by hand.
 *
 * No client library. The format is a stable, documented, line-oriented text
 * protocol, and `prom-client` would be a production dependency in a server
 * whose entire job is to be trustworthy infrastructure, in exchange for a few
 * hundred bytes of string building.
 *
 * **Label cardinality is the one real hazard here**, so it is bounded by
 * construction: every label value in this file comes from a closed set
 * declared below. Not `agent_id`, not scope names, not paths. A Prometheus
 * label is a dimension per distinct value, and a relay sees arbitrarily many
 * of all three; that is how a metrics endpoint becomes the memory leak it was
 * added to detect. Per-agent and per-scope detail belongs in the request log.
 */

/**
 * How a request ended. A closed set, which is what keeps the `outcome` label
 * safe, and chosen so the limits are observable: a relay shedding load at its
 * concurrency cap and a healthy relay must not look identical.
 */
export const OUTCOMES = [
  'ok',
  'unauthenticated',
  'forbidden',
  'too_large',
  'rate_limited',
  'shed',
  'draining',
  'timeout',
  'not_found',
  'bad_request',
  'error',
] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** The tool verdicts, plus the two non-verdicts a call can end in. */
export const VERDICT_KINDS = ['clear', 'warn', 'blocked', 'none', 'error'] as const;
export type VerdictKind = (typeof VERDICT_KINDS)[number];

/** What a scrape needs from the ledger, read at scrape time. */
export interface LedgerSnapshot {
  /** Claims currently held, or null when the read failed. */
  activeClaims: number | null;
}

/**
 * The counters. One instance per server process, passed to the request
 * handler.
 *
 * Counters only ever increase and are never reset, per the Prometheus data
 * model: a scraper computes rates from differences and handles restarts by
 * noticing the counter went backwards. Resetting on scrape would silently
 * break every rate query.
 */
export class Metrics {
  readonly #requests = new Map<Outcome, number>();
  readonly #verdicts = new Map<VerdictKind, number>();
  #conflicts = 0;
  #scrapeErrors = 0;
  readonly #startedAt: number;
  readonly #now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.#now = opts.now ?? Date.now;
    this.#startedAt = this.#now();
    // Pre-seeded at zero. A series that only appears once it is non-zero makes
    // `rate(...)` return nothing instead of zero, and "no data" and "no
    // problems" then look the same on a dashboard.
    for (const o of OUTCOMES) this.#requests.set(o, 0);
    for (const v of VERDICT_KINDS) this.#verdicts.set(v, 0);
  }

  request(outcome: Outcome): void {
    this.#requests.set(outcome, (this.#requests.get(outcome) ?? 0) + 1);
  }

  verdict(kind: VerdictKind): void {
    this.#verdicts.set(kind, (this.#verdicts.get(kind) ?? 0) + 1);
  }

  /** Conflicts a tool call detected. Called with the count, which may be zero. */
  conflictsDetected(count: number): void {
    if (count > 0) this.#conflicts += count;
  }

  scrapeError(): void {
    this.#scrapeErrors += 1;
  }

  /** Current value of one counter. For tests and for `avise doctor`. */
  requestCount(outcome: Outcome): number {
    return this.#requests.get(outcome) ?? 0;
  }

  verdictCount(kind: VerdictKind): number {
    return this.#verdicts.get(kind) ?? 0;
  }

  /**
   * Renders the exposition format.
   *
   * `inFlight` is passed rather than held because the gate owns it, and two
   * copies of a counter is the bug `RequestGate` exists to avoid.
   */
  render(snapshot: LedgerSnapshot, inFlight: number): string {
    const out: string[] = [];

    const metric = (name: string, help: string, type: 'counter' | 'gauge'): void => {
      out.push(`# HELP ${name} ${help}`);
      out.push(`# TYPE ${name} ${type}`);
    };

    metric('avise_build_info', 'Server version, as a label on a constant 1.', 'gauge');
    out.push(`avise_build_info{version="${SERVER_VERSION}"} 1`);

    metric('avise_uptime_seconds', 'Seconds since this process started serving.', 'gauge');
    out.push(`avise_uptime_seconds ${((this.#now() - this.#startedAt) / 1000).toFixed(3)}`);

    metric('avise_requests_total', 'HTTP requests, by how they ended.', 'counter');
    for (const outcome of OUTCOMES) {
      out.push(`avise_requests_total{outcome="${outcome}"} ${this.#requests.get(outcome) ?? 0}`);
    }

    metric(
      'avise_verdicts_total',
      'Tool verdicts, by kind. "none" is a tool that returns no verdict; "error" is a refusal.',
      'counter',
    );
    for (const kind of VERDICT_KINDS) {
      out.push(`avise_verdicts_total{kind="${kind}"} ${this.#verdicts.get(kind) ?? 0}`);
    }

    metric('avise_conflicts_detected_total', 'Conflicts reported by a tool call.', 'counter');
    out.push(`avise_conflicts_detected_total ${this.#conflicts}`);

    metric('avise_requests_in_flight', 'Requests currently being served.', 'gauge');
    out.push(`avise_requests_in_flight ${inFlight}`);

    // Read from the ledger at scrape time, never tracked incrementally. Leases
    // expire on a clock: a counter incremented on claim and decremented on
    // release drifts permanently out of step the first time a lease lapses
    // unreleased, and nothing ever corrects it.
    metric('avise_active_claims', 'Scopes currently held, read from the ledger.', 'gauge');
    if (snapshot.activeClaims !== null) {
      out.push(`avise_active_claims ${snapshot.activeClaims}`);
    }
    // The gauge is omitted rather than zeroed when the read fails. A zero here
    // would read as "nothing is claimed", which is a statement about the
    // ledger we are in no position to make.

    metric(
      'avise_metrics_scrape_errors_total',
      'Scrapes where the ledger could not be read, so avise_active_claims was omitted.',
      'counter',
    );
    out.push(`avise_metrics_scrape_errors_total ${this.#scrapeErrors}`);

    return `${out.join('\n')}\n`;
  }
}

/** The content type Prometheus expects. Version included, as the spec requires. */
export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
