/**
 * Whether avise is WORKING, as six numbers derived from the event log.
 *
 * `doctor` answers a different question: is avise installed. Every one of its
 * checks passes on a repository where no agent has declared an intent in a
 * week and everybody writes whatever they like — which is the most likely way
 * a tool like this one fails. Nobody uninstalls it; they stop calling it, and
 * an install check goes on reporting a healthy install right up until two
 * agents stomp on each other.
 *
 * So this module exists to make silent non-adoption visible, and it has three
 * properties that are the design rather than hygiene:
 *
 *   1. It is PURE. Events in, report out, `now` as a parameter. The claim
 *      `avise health` makes is that its numbers are reproducible from the
 *      audit log; a clock read or a database handle in here would turn that
 *      claim into a convention. `scripts/check-core-purity.mjs` makes it a
 *      build failure instead.
 *
 *   2. Every number carries its healthy range, and the range lives HERE,
 *      beside the derivation, as a named constant with the argument for it
 *      written above. A number without a range is decoration: a reader cannot
 *      act on "4 near-miss warnings", and a threshold discovered by reading a
 *      comparison operator cannot be argued with.
 *
 *   3. There are three statuses, not two. A metric whose denominator is zero
 *      is `unmeasured`, never a flattering zero. This is the same rule
 *      `overrideHealth` already keeps: no write observed is not a 0% override
 *      rate, it means the hooks are not installed, and reporting it as 0%
 *      would be the most flattering possible lie about an unenforced
 *      repository.
 *
 * What these numbers CANNOT see is as much a part of the contract as what they
 * can, and is written down in docs/health.md: writes that never passed a hook,
 * agents that never registered, and a ledger restored from a backup are all
 * invisible here, and none of them is reported as health.
 */

import { parseScope } from './scope.js';
// Imported rather than redefined: the override rate emergency threshold is one
// number with one argument behind it (see guard.ts), and what `health` calls
// unhealthy must not drift from what `doctor` warns about.
import { OVERRIDE_RATE_EMERGENCY } from './guard.js';

// --------------------------------------------------------------------- input

/** One row of the audit log, as this reducer needs it. */
export interface HealthEvent {
  /** Monotonic ledger sequence. Ordering is by this, never by `at`. */
  readonly seq: number;
  /** Epoch milliseconds. */
  readonly at: number;
  /** The agent id that caused it, or `system` / `human` / `unknown`. */
  readonly actor: string;
  readonly type: string;
  readonly payload: unknown;
}

/** Actors that are not agents, and so never count as an active one. */
const NON_AGENT_ACTORS: readonly string[] = ['human', 'system', 'unknown'];

// ---------------------------------------------------------------- thresholds

/** The health schema version. Bumped when a field's meaning changes. */
export const HEALTH_SCHEMA_VERSION = 1;

/**
 * The window. "This week" means the last 7 days, and the report states the
 * bounds rather than implying them, so a pasted page can be checked.
 *
 * Seven days and not one: a repository with two agents can legitimately go a
 * day without a collision, and a window short enough to be quiet is a window
 * that reports noise.
 */
export const HEALTH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The fewest declarations per observed write that still counts as adoption:
 * one declaration per twenty writes.
 *
 * A declaration covers a batch of writes, so this ratio is expected to be
 * well below 1 — an agent that declares `file:src/pay.ts=MODIFY` and then
 * edits that file eleven times is behaving exactly as intended. What the floor
 * catches is the other shape: hundreds of writes and a handful of
 * declarations, which means agents are writing first and coordinating never.
 *
 * Twenty is the point past which a single declaration can no longer plausibly
 * be covering the writes that followed it.
 */
export const DECLARES_PER_WRITE_FLOOR = 0.05;

/**
 * The most declarations per write that still looks like work rather than
 * churn.
 *
 * Above one declaration per write, agents are declaring intents they do not
 * act on. That is not harmless: each declaration takes leases that refuse
 * everybody else, so an agent that declares and wanders off is a denial of
 * service with good manners.
 */
export const DECLARES_PER_WRITE_CEILING = 1;

/**
 * The share of leases that may end by lapsing rather than by being released.
 *
 * An expiry is not a failure in itself — expiry is what stops a crashed agent
 * wedging the repository, and it is meant to fire. But a lease that lapses was
 * held, and therefore refused other agents, for every minute between the work
 * finishing and the lease ending. A repository where most leases lapse is one
 * where agents crash, or never call `announce_done`, and everybody else waits
 * out a timer for work that was done.
 *
 * One in ten is the point where that waiting stops being incidental.
 */
export const EXPIRED_UNRELEASED_CEILING = 0.1;

/**
 * The share of near-miss warnings that must be acted on for the warnings to
 * be worth issuing.
 *
 * A `warn` verdict is advisory by design: the agent is told about an overlap
 * and allowed to proceed. That only works while the warnings are mostly right.
 * Once most of them are ignored they have become noise, and noise does not
 * stay neutral — it trains every agent in the repository to ignore the next
 * one, including the one that mattered.
 *
 * Half is deliberately lenient. A warning an agent knowingly proceeds past can
 * be the correct outcome; a warning nobody ever heeds cannot.
 */
export const NEAR_MISS_ACTED_FLOOR = 0.5;

// -------------------------------------------------------------------- output

/**
 * `unmeasured` is not a third shade of ok. It means the denominator is zero,
 * and the honest report of that is "nothing was observed", because the
 * alternative — a zero — reads as a measurement that was taken and came back
 * clean.
 */
export type HealthStatus = 'ok' | 'attention' | 'unmeasured';

export type HealthMetricId =
  | 'declares-per-write'
  | 'override-rate'
  | 'active-agents'
  | 'claims-expired-unreleased'
  | 'conflicts'
  | 'near-misses';

export interface HealthMetric {
  readonly id: HealthMetricId;
  /** The metric's name, as a person says it. */
  readonly label: string;
  readonly status: HealthStatus;
  /**
   * The headline number, or `null` when the metric is unmeasured — never a
   * stand-in zero. What the number means is `kind`.
   */
  readonly value: number | null;
  /**
   * `share` is a proportion of its own denominator and so sits in 0..1.
   * `rate` is per-something and is NOT bounded by 1: two declarations per
   * write is 2, and clamping it would hide the churn it exists to show.
   * `count` is a whole number of things.
   */
  readonly kind: 'rate' | 'share' | 'count';
  /** The number as it should be printed, e.g. `31%`, `0.80`, `3`. */
  readonly display: string;
  /** The numerator and denominator in words, so no rate appears alone. */
  readonly sample: string;
  /** The healthy range, printed beside the number. */
  readonly healthy: string;
  /**
   * One sentence on what to do when the number is out of range, or on what is
   * missing when it is unmeasured. Always present, so a consumer of the JSON
   * can show it wherever it likes.
   */
  readonly advice: string;
}

export interface HealthReport {
  readonly schemaVersion: number;
  /** The moment the report describes, as handed in. */
  readonly now: number;
  readonly window: {
    readonly fromAt: number;
    readonly toAt: number;
    readonly days: number;
  };
  /** Events in the window, and in the whole log, so the sample is visible. */
  readonly events: {
    readonly inWindow: number;
    readonly total: number;
    readonly firstAt: number | null;
    readonly lastAt: number | null;
  };
  readonly metrics: readonly HealthMetric[];
  /** How many metrics are outside their range, and how many were not measured. */
  readonly attention: number;
  readonly unmeasured: number;
}

// ----------------------------------------------------------------- internals

const WRITE_TYPES: readonly string[] = ['write.allowed', 'write.blocked', 'write.override'];

function asRecord(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null
    ? (payload as Record<string, unknown>)
    : {};
}

function str(payload: unknown, key: string): string | null {
  const value = asRecord(payload)[key];
  return typeof value === 'string' ? value : null;
}

/** `0.80`, `12`, `1.00`. Ratios get two places; counts stay whole. */
function ratio(value: number): string {
  return value.toFixed(2);
}

function percent(value: number): string {
  return `${(value * 100).toFixed(0)}%`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * The normalized key a `claim.granted` scope string refers to.
 *
 * Returns null rather than throwing on a scope the parser rejects: a malformed
 * raw in an old log is a reason to count one near-miss conservatively, never a
 * reason for the health page to fail to render.
 */
function normKeyOf(raw: string): string | null {
  try {
    return parseScope(raw.includes('=') ? raw : `${raw}=READ`).normKey;
  } catch {
    return null;
  }
}

function claimedKeys(payload: unknown): string[] {
  const scopes = asRecord(payload)['scopes'];
  if (!Array.isArray(scopes)) return [];
  const out: string[] = [];
  for (const scope of scopes) {
    if (typeof scope !== 'string') continue;
    const key = normKeyOf(scope);
    if (key !== null) out.push(key);
  }
  return out;
}

// ------------------------------------------------------------------- metrics

/**
 * Declarations per observed write.
 *
 * Unmeasured when no write was ever checked — which is the ordinary state of
 * an advisory install, where avise never sees a write at all. Reporting zero
 * declares per zero writes as total non-adoption would accuse a repository
 * that simply has not installed the hooks.
 */
function declaresPerWrite(declares: number, writes: number): HealthMetric {
  const base = {
    id: 'declares-per-write' as const,
    label: 'declares per write',
    kind: 'rate' as const,
    healthy: `${ratio(DECLARES_PER_WRITE_FLOOR)}–${ratio(DECLARES_PER_WRITE_CEILING)}`,
  };

  if (writes === 0) {
    return {
      ...base,
      status: 'unmeasured',
      value: null,
      display: 'not measured',
      sample: `${plural(declares, 'declaration')}, no write has been checked`,
      advice:
        'avise has not seen a single write, so it cannot tell whether agents declare ' +
        'before writing. Run `avise init --strict` to install the hooks that observe them.',
    };
  }

  const value = declares / writes;
  const sample = `${plural(declares, 'declaration')}, ${plural(writes, 'write')} checked`;

  if (value < DECLARES_PER_WRITE_FLOOR) {
    return {
      ...base,
      status: 'attention',
      value,
      display: ratio(value),
      sample,
      advice:
        'Agents are writing without declaring first. The likely bug is AVISE.md, not the ' +
        'referee: re-read what it tells an agent to do before its first edit, and check that ' +
        'CLAUDE.md or AGENTS.md points at it, because an agent that never declares was never ' +
        'told to in a way it acted on.',
    };
  }

  if (value > DECLARES_PER_WRITE_CEILING) {
    return {
      ...base,
      status: 'attention',
      value,
      display: ratio(value),
      sample,
      advice:
        'More declarations than writes: agents are declaring work they do not do, and every ' +
        'one of those declarations holds leases that refuse everybody else. Check that ' +
        'announce_done is called when work finishes, and that the lease in .avise/policy.toml ' +
        'is not longer than the work.',
    };
  }

  return {
    ...base,
    status: 'ok',
    value,
    display: ratio(value),
    sample,
    advice:
      'Agents are declaring before they write. Nothing to do; a declaration covers a batch ' +
      'of writes, so this number is expected to sit below 1.',
  };
}

/** The override rate, over the window, by the same definition `doctor` uses. */
function overrideRate(blocked: number, skipped: number): HealthMetric {
  const base = {
    id: 'override-rate' as const,
    label: 'block override rate',
    kind: 'share' as const,
    healthy: `0–${percent(OVERRIDE_RATE_EMERGENCY)}`,
  };
  const decisions = blocked + skipped;

  if (decisions === 0) {
    return {
      ...base,
      status: 'unmeasured',
      value: null,
      display: 'not measured',
      sample: 'no write was refused in this window',
      advice:
        'Nothing was refused, so nothing could be overridden. This is not a 0% override ' +
        'rate; it is an absence of refusals.',
    };
  }

  const value = skipped / decisions;
  const sample = `${plural(skipped, 'override')} of ${plural(decisions, 'refusal')}`;

  if (value > OVERRIDE_RATE_EMERGENCY) {
    return {
      ...base,
      status: 'attention',
      value,
      display: percent(value),
      sample,
      advice:
        'Above the threshold the matrix is wrong, not the people: avise is refusing writes it ' +
        'should allow and agents are routing around it. Run `avise guard --explain <path>` on ' +
        'a path that keeps being overridden, then widen [paths] in .avise/policy.toml or file ' +
        'the refusal as a matrix bug. Do not answer this by removing the hooks.',
    };
  }

  return {
    ...base,
    status: 'ok',
    value,
    display: percent(value),
    sample,
    advice: 'Healthy friction: refusals are mostly being respected rather than set aside.',
  };
}

function activeAgents(count: number, measurable: boolean): HealthMetric {
  const base = {
    id: 'active-agents' as const,
    label: 'active agents (7d)',
    kind: 'count' as const,
    healthy: '1 or more',
  };

  if (!measurable) {
    return {
      ...base,
      status: 'unmeasured',
      value: null,
      display: 'not measured',
      sample: 'the ledger holds no events yet',
      advice:
        'Nothing has been recorded here. Register an agent, or run `avise doctor` to check ' +
        'that the agents you are running can see this ledger.',
    };
  }

  if (count === 0) {
    return {
      ...base,
      status: 'attention',
      value: 0,
      display: '0',
      sample: 'no agent appears in the last 7 days',
      advice:
        'No agent has coordinated through avise this week. If agents are running, they are ' +
        'not calling it: check the MCP entry in their config with `avise doctor`, and that ' +
        'this is the ledger they point at.',
    };
  }

  return {
    ...base,
    status: 'ok',
    value: count,
    display: String(count),
    sample: `${plural(count, 'agent')} recorded an event in the last 7 days`,
    advice: 'Compare this with how many agents you are actually running.',
  };
}

function expiredUnreleased(expired: number, released: number): HealthMetric {
  const base = {
    id: 'claims-expired-unreleased' as const,
    label: 'claims expired unreleased',
    kind: 'share' as const,
    healthy: `0–${percent(EXPIRED_UNRELEASED_CEILING)} of ended leases`,
  };
  const ended = expired + released;

  if (ended === 0) {
    return {
      ...base,
      status: 'unmeasured',
      value: null,
      display: 'not measured',
      sample: 'no lease has ended in this window',
      advice: 'No lease has ended yet, so there is nothing to say about how leases end.',
    };
  }

  const value = expired / ended;
  const sample = `${plural(expired, 'lease')} lapsed, ${released} released cleanly`;

  if (value > EXPIRED_UNRELEASED_CEILING) {
    return {
      ...base,
      status: 'attention',
      value,
      display: percent(value),
      sample,
      advice:
        'Leases are lapsing instead of being released, which means agents are crashing or ' +
        'forgetting announce_done — and every lapsed lease refused other agents for the whole ' +
        'gap between the work finishing and the timer firing. Check that AVISE.md tells agents ' +
        'to call announce_done, and shorten lease_seconds in .avise/policy.toml if your work ' +
        'is shorter than the lease.',
    };
  }

  return {
    ...base,
    status: 'ok',
    value,
    display: percent(value),
    sample,
    advice: 'Agents are releasing their leases rather than leaving them to time out.',
  };
}

function conflicts(detected: number, resolved: number, outstanding: number): HealthMetric {
  const base = {
    id: 'conflicts' as const,
    label: 'conflicts detected/resolved',
    kind: 'count' as const,
    healthy: '0 outstanding',
  };

  if (detected === 0 && outstanding === 0) {
    return {
      ...base,
      status: 'unmeasured',
      value: null,
      display: 'not measured',
      sample: 'no conflict was detected in this window',
      advice:
        'No collisions this week. On a repository with agents working in parallel that is ' +
        'either genuine separation of work or nobody declaring: read the declares-per-write ' +
        'line above before believing it.',
    };
  }

  const sample = `${plural(detected, 'detected', 'detected')}, ${resolved} resolved`;

  if (outstanding > 0) {
    return {
      ...base,
      status: 'attention',
      value: outstanding,
      display: `${outstanding} outstanding`,
      sample,
      advice:
        `${plural(outstanding, 'conflict')} ${outstanding === 1 ? 'is' : 'are'} waiting on a ` +
        'human and will not clear by itself. Run `avise status` to see them, then ' +
        '`avise arbitrate <conflict-id> --allow | --deny`.',
    };
  }

  return {
    ...base,
    status: 'ok',
    value: 0,
    display: '0 outstanding',
    sample,
    advice: 'Every collision avise found has been ruled on.',
  };
}

/**
 * Near-miss warnings, and how many were acted on.
 *
 * "Acted on" is defined as narrowly as the log allows: the warned agent did
 * not afterwards hold a claim on the warned key. Backing off is the only
 * evidence of action an event log contains — avise never sees the agent's
 * reasoning, and a warning the agent read and then knowingly proceeded past
 * is indistinguishable from one it ignored. Saying that out loud is better
 * than inferring intent avise cannot observe.
 */
function nearMisses(issued: number, actedOn: number): HealthMetric {
  const base = {
    id: 'near-misses' as const,
    label: 'near-miss warnings acted on',
    kind: 'share' as const,
    healthy: `${percent(NEAR_MISS_ACTED_FLOOR)}–100%`,
  };

  if (issued === 0) {
    return {
      ...base,
      status: 'unmeasured',
      value: null,
      display: 'not measured',
      sample: 'no warning was issued in this window',
      advice: 'No overlap was close enough to warn about this week.',
    };
  }

  const value = actedOn / issued;
  const sample = `${plural(issued, 'warning')} issued, ${actedOn} acted on`;

  if (value < NEAR_MISS_ACTED_FLOOR) {
    return {
      ...base,
      status: 'attention',
      value,
      display: percent(value),
      sample,
      advice:
        'Warnings are being issued and then written through anyway, which makes them noise — ' +
        'and noise trains every agent here to ignore the next one, including the one that ' +
        'mattered. Run `avise guard --explain <path>` on a warned path: if the warning was ' +
        'wrong, that is a matrix bug worth an issue rather than something to live with.',
    };
  }

  return {
    ...base,
    status: 'ok',
    value,
    display: percent(value),
    sample,
    advice: 'Agents are mostly backing off the overlaps avise warns them about.',
  };
}

// ------------------------------------------------------------------ reducer

export interface HealthOptions {
  /** The moment to report as of. Never read from a clock in here. */
  readonly now: number;
  /** Window length. Defaults to `HEALTH_WINDOW_MS`. */
  readonly windowMs?: number;
}

/**
 * The health report: a pure function of the log and the moment.
 *
 * Counting happens over the window; the follow-up scan that decides whether a
 * warning was acted on reads the whole log after the warning, because an agent
 * that backed off did so in events, not in the window.
 */
export function healthReport(
  events: readonly HealthEvent[],
  opts: HealthOptions,
): HealthReport {
  const windowMs = opts.windowMs ?? HEALTH_WINDOW_MS;
  const fromAt = opts.now - windowMs;
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const inWindow = ordered.filter((e) => e.at >= fromAt && e.at <= opts.now);

  let declares = 0;
  let writes = 0;
  let blocked = 0;
  let skipped = 0;
  let expired = 0;
  let released = 0;
  let detectedInWindow = 0;
  let resolvedInWindow = 0;
  const agents = new Set<string>();

  for (const event of inWindow) {
    if (!NON_AGENT_ACTORS.includes(event.actor)) agents.add(event.actor);
    if (WRITE_TYPES.includes(event.type)) writes += 1;

    switch (event.type) {
      case 'intent.declared':
        declares += 1;
        break;
      case 'write.blocked':
        blocked += 1;
        break;
      case 'write.override':
        // A `[paths]` exemption is a decision the human already made and wrote
        // down, not a rejection of a verdict, so it stays out of the rate for
        // the reason documented on COUNTERS.
        if (str(event.payload, 'override') !== 'policy') skipped += 1;
        break;
      case 'claim.expired':
        expired += 1;
        break;
      case 'claim.released':
        released += 1;
        break;
      case 'conflict.detected':
        detectedInWindow += 1;
        break;
      case 'conflict.resolved':
        resolvedInWindow += 1;
        break;
      default:
        break;
    }
  }

  // The backlog is a property of the whole log, not of the window: a block
  // detected eight days ago and never ruled on is still owed a human.
  const openConflicts = new Set<string>();
  for (const event of ordered) {
    const id = str(event.payload, 'conflictId');
    if (id === null) continue;
    if (event.type === 'conflict.detected') openConflicts.add(id);
    else if (event.type === 'conflict.resolved') openConflicts.delete(id);
  }

  // Near misses: a `warn` in the window, and whether that agent later held a
  // claim on the warned key.
  let warningsIssued = 0;
  let warningsActedOn = 0;
  for (const event of inWindow) {
    if (event.type !== 'conflict.detected') continue;
    if (str(event.payload, 'verdict') !== 'warn') continue;
    const normKey = str(event.payload, 'normKey');
    if (normKey === null) continue;
    warningsIssued += 1;
    const wentAhead = ordered.some(
      (later) =>
        later.seq > event.seq &&
        later.type === 'claim.granted' &&
        later.actor === event.actor &&
        claimedKeys(later.payload).includes(normKey),
    );
    if (!wentAhead) warningsActedOn += 1;
  }

  const metrics: HealthMetric[] = [
    declaresPerWrite(declares, writes),
    overrideRate(blocked, skipped),
    activeAgents(agents.size, ordered.length > 0),
    expiredUnreleased(expired, released),
    conflicts(detectedInWindow, resolvedInWindow, openConflicts.size),
    nearMisses(warningsIssued, warningsActedOn),
  ];

  return {
    schemaVersion: HEALTH_SCHEMA_VERSION,
    now: opts.now,
    window: { fromAt, toAt: opts.now, days: Math.round(windowMs / (24 * 60 * 60 * 1000)) },
    events: {
      inWindow: inWindow.length,
      total: ordered.length,
      firstAt: ordered[0]?.at ?? null,
      lastAt: ordered[ordered.length - 1]?.at ?? null,
    },
    metrics,
    attention: metrics.filter((m) => m.status === 'attention').length,
    unmeasured: metrics.filter((m) => m.status === 'unmeasured').length,
  };
}
