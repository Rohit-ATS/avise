/**
 * The derived activity model: what an agent is doing, reconstructed from the
 * coordination log and nothing else.
 *
 * avise has no process view. It never launches an agent, never holds a pipe to
 * one, and has no way to ask whether one is alive. What it has is an
 * append-only ledger of coordination events. So "what is this agent doing
 * right now?" is not a question that can be looked up — it has to be DERIVED,
 * or it cannot be answered honestly at all.
 *
 * That makes this file the design rather than a helper for it. Every single
 * thing the fleet view is allowed to claim is downstream of these seven
 * states, and a state this function cannot justify from the log is a state the
 * view must not draw.
 *
 * Three properties hold, and are the reason this is a module of its own:
 *
 *   1. It is PURE. Events in, state out. There is no clock read inside it —
 *      `now` is a parameter. That is not fastidiousness: it is what makes the
 *      timeline scrub work for free. Derive over the prefix of the log up to
 *      sequence n, with `now` set to that moment, and you have the fleet
 *      exactly as it stood. Scrubbing backwards is the same function called
 *      with different arguments, not a second code path that has to agree with
 *      this one.
 *
 *   2. It imports NOTHING. Not `@avise/core`, not the ledger, not a node
 *      built-in. The view must never sit in the referee's path, so the
 *      dependency does not exist in either direction — and as a side effect
 *      `tsc`'s output for this file is valid browser ESM, which is how the
 *      page runs the same implementation the tests run. See `view.ts`.
 *
 *   3. Its thresholds are named constants, documented, and the only tunable
 *      part. No comparison site in here holds a number.
 *
 * It takes its own minimal event shape rather than importing the ledger's row
 * type, for the same reason `core`'s replay reducer does: so it depends on
 * nothing and can be fed by anything that can produce `{seq, at, actor, type,
 * payload}` — a SQLite ledger, a relay, or a fixture.
 */

// ------------------------------------------------------------------ thresholds

/**
 * How long a call counts as "just now".
 *
 * Used for two things that are the same judgement: whether a `scope.queried`
 * is current enough to mean the agent is actively coordinating, and the "no
 * calls in the last 60s" clause that separates `working` from it.
 *
 * Why 60s and not 10s: an agent's turn is bounded by a model round trip, and a
 * single tool call to avise sits inside a turn that also reads files, thinks
 * and writes. A 10s window would flicker an agent between states within one
 * logical action, which makes the view twitch without telling anyone anything.
 * A minute is roughly one agent turn.
 */
export const RECENT_CALL_MS = 60_000;

/**
 * Silence after which an agent is reported as idle rather than as whatever it
 * was last doing.
 *
 * Why 10 minutes: the default lease is 30 minutes, so a window shorter than
 * the lease is needed for "quiet but still holding" to be sayable at all,
 * and a window much shorter than an agent's slowest legitimate pause would
 * call a thinking agent dead. Ten minutes is long enough that crossing it
 * means something and short enough to notice within a session.
 */
export const IDLE_MS = 600_000;

/**
 * How long after `announce_done` an agent still reads as wrapping up.
 *
 * `announce_done` is not atomic in the log: it releases claims, sets the
 * intent's status, appends `intent.done`, and may then record decisions. A
 * view that only recognised the final event would show the agent as having
 * vanished for the moments in between, and a crash halfway through leaves a
 * release with no done — which is a real, visible, torn state rather than
 * nothing.
 */
export const WRAPPING_MS = 60_000;

/**
 * Grace after a lease's stated expiry before the holder is called `gone`.
 *
 * The ledger reaps lapsed leases on its own schedule and appends
 * `claim.expired` when it does, so between the stated `expiresAt` and the reap
 * there is a window where the log shows a held claim that has, strictly,
 * lapsed. Calling that `gone` instantly would accuse a perfectly healthy agent
 * mid-renewal. This grace is deliberately generous for the same reason the
 * ledger's own is.
 */
export const EXPIRY_GRACE_MS = 30_000;

// ---------------------------------------------------------------------- input

/**
 * One row of the coordination log, as this reducer needs it.
 *
 * Structurally satisfied by the ledger's `EventRow` and by `core`'s
 * `ReplayEvent`, which is the point: nothing has to be converted, and nothing
 * here has to import either of them.
 */
export interface DashEvent {
  /** Monotonic ledger sequence. Ordering is by this, never by `at`. */
  readonly seq: number;
  /** Epoch milliseconds. */
  readonly at: number;
  /** The agent id that caused it, or `system` / `human`. */
  readonly actor: string;
  readonly type: string;
  readonly payload: unknown;
}

// --------------------------------------------------------------------- states

/**
 * The seven states, in the order a human should be made to look at them.
 *
 * This array IS the precedence. Several definitions overlap on purpose — a
 * blocked agent that has gone quiet satisfies both `blocked` and `idle`; an
 * agent holding a lapsed lease satisfies both `gone` and `working` — and the
 * tie is broken by asking which one a person needs to see, not by which `if`
 * happens to come first.
 *
 *   gone          something is wrong and nobody has noticed. A lease is
 *                 wedging a scope on behalf of an agent that is not coming
 *                 back. Outranks everything, including `idle`: "quiet" is a
 *                 much weaker claim than "quiet, and holding your file".
 *
 *   blocked       a human decision is owed. Outranks `idle` deliberately: an
 *                 agent that declared, was refused, and then went quiet is
 *                 still waiting on somebody, and reporting it as merely idle
 *                 would hide the one thing in this view that needs an action.
 *
 *   wrapping      a transition in progress, including the torn half of one.
 *                 Outranks `idle` only inside WRAPPING_MS; after that silence
 *                 is the better description.
 *
 *   idle          nothing for IDLE_MS, or nothing outstanding at all. Outranks
 *                 the three active states below, because otherwise an agent
 *                 that holds a claim and has been silent for an hour would
 *                 report as `working` forever, which is the single most
 *                 misleading thing this view could say.
 *
 *   coordinating  looked at another agent's scope within RECENT_CALL_MS. This
 *                 is where the "no calls in the last 60s" clause of `working`
 *                 lives: it is expressed as precedence rather than as a second
 *                 condition, so the two cannot disagree.
 *
 *   working       holds a live claim.
 *
 *   planning      declared an intent and holds nothing for it yet.
 */
export const ACTIVITY_STATES = [
  'gone',
  'blocked',
  'wrapping',
  'idle',
  'coordinating',
  'working',
  'planning',
] as const;

export type ActivityState = (typeof ACTIVITY_STATES)[number];

/** One-line glosses, for legends and tooltips. One source, so they agree. */
export const ACTIVITY_MEANING: Readonly<Record<ActivityState, string>> = Object.freeze({
  gone: 'holds a lease that expired without release — nobody is coming back for it',
  blocked: 'declared and was refused; still unresolved, and waiting on a human',
  wrapping: 'announce_done in flight',
  idle: 'nothing for over 10 minutes',
  coordinating: "looked at another agent's scope in the last minute",
  working: 'holds claims and is getting on with it',
  planning: 'declared an intent, has claimed nothing yet',
});

// ------------------------------------------------------------------ log facts

/** A claim as the log describes it: granted, and not yet given back. */
export interface DerivedClaim {
  readonly agentId: string;
  readonly normKey: string;
  readonly intentId: string | null;
  readonly grantedAt: number;
  /** Epoch ms, or null when the grant event did not carry one. */
  readonly expiresAt: number | null;
  readonly seq: number;
}

/** A collision the referee recorded and nobody has ruled on yet. */
export interface DerivedConflict {
  readonly id: string;
  readonly normKey: string;
  readonly verdict: 'warn' | 'block';
  readonly rule: string;
  readonly incomingAgentId: string;
  readonly incomingIntentId: string | null;
  readonly holderAgentId: string | null;
  readonly detectedAt: number;
  readonly resolvedAt: number | null;
  readonly resolution: string | null;
}

/** An intent as the log describes it. */
export interface DerivedIntent {
  readonly id: string;
  readonly agentId: string;
  readonly summary: string;
  readonly status: string;
  readonly scopes: readonly string[];
  readonly declaredAt: number;
  readonly seq: number;
}

/**
 * Everything the log says about one agent, with its state.
 *
 * `since` is when the agent entered this state as best the log can say, which
 * is sometimes only "the last thing it did". It is reported rather than
 * computed by the caller so that a view cannot invent a precision the log does
 * not have.
 */
export interface AgentActivity {
  readonly agentId: string;
  readonly name: string;
  readonly state: ActivityState;
  readonly since: number;
  readonly lastEventAt: number;
  readonly heldKeys: readonly string[];
  readonly openIntentId: string | null;
  /** The blocked declaration awaiting a ruling, when `state` is `blocked`. */
  readonly blockedIntentId: string | null;
  /** Claims whose lease lapsed with no release, when `state` is `gone`. */
  readonly strandedKeys: readonly string[];
}

// -------------------------------------------------------------- payload prods

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * The `kind:key` of a scope, from either a norm key or a full declaration.
 *
 * The log records scopes as the agent wrote them — `file:src/pay.ts=MODIFY` —
 * and norm keys elsewhere. Both reduce to the same identity, and this is the
 * only place that knows it, so a view never compares one form against the
 * other by accident.
 */
export function normKeyOf(raw: string): string | null {
  const text = (raw ?? '').trim();
  if (text === '') return null;
  const withoutOp = text.includes('=') ? text.slice(0, text.indexOf('=')) : text;
  const trimmed = withoutOp.trim();
  return trimmed === '' ? null : trimmed;
}

// --------------------------------------------------------------------- reduce

/**
 * The log, folded into the facts the states are decided from.
 *
 * One pass, in `seq` order, because that is the only order the ledger
 * guarantees. `at` is a wall clock that two machines can disagree about; `seq`
 * is assigned by whoever holds the ledger and cannot run backwards.
 */
export interface LedgerFacts {
  readonly agentNames: ReadonlyMap<string, string>;
  readonly claims: readonly DerivedClaim[];
  readonly conflicts: readonly DerivedConflict[];
  readonly intents: ReadonlyMap<string, DerivedIntent>;
  /** Last event `at` per actor, for idleness. */
  readonly lastSeen: ReadonlyMap<string, number>;
  /** Highest sequence seen. The cursor a poll resumes from. */
  readonly seq: number;
  readonly eventCount: number;
}

export function reduceFacts(events: readonly DashEvent[]): LedgerFacts {
  const agentNames = new Map<string, string>();
  const intents = new Map<string, DerivedIntent>();
  const lastSeen = new Map<string, number>();
  const conflicts = new Map<string, DerivedConflict>();

  /** Live claims, keyed `agentId\u0000normKey`: one agent, one key, one lease. */
  const live = new Map<string, DerivedClaim>();
  const claimKey = (agentId: string, normKey: string) => `${agentId}\u0000${normKey}`;

  let seq = 0;

  for (const ev of [...events].sort((a, b) => a.seq - b.seq)) {
    const p = asRecord(ev.payload);
    if (ev.seq > seq) seq = ev.seq;
    // `system` and `human` are actors but not agents, and an idle clock for
    // them would be meaningless. They are still recorded: `lastSeen` is keyed
    // by actor, and the agent lookup below is what filters.
    lastSeen.set(ev.actor, ev.at);

    switch (ev.type) {
      case 'agent.registered': {
        const name = str(p['name']);
        agentNames.set(ev.actor, name ?? ev.actor);
        break;
      }

      case 'intent.declared': {
        const id = str(p['intentId']);
        if (id === null) break;
        const keys: string[] = [];
        for (const raw of strings(p['scopes'])) {
          const key = normKeyOf(raw);
          if (key !== null && !keys.includes(key)) keys.push(key);
        }
        intents.set(id, {
          id,
          agentId: ev.actor,
          summary: str(p['summary']) ?? '(no summary given)',
          status: str(p['status']) ?? 'open',
          scopes: keys,
          declaredAt: ev.at,
          seq: ev.seq,
        });
        break;
      }

      case 'intent.status':
      case 'intent.done': {
        const id = str(p['intentId']);
        if (id === null) break;
        const prev = intents.get(id);
        if (prev === undefined) break;
        intents.set(id, {
          ...prev,
          status: ev.type === 'intent.done' ? 'done' : (str(p['status']) ?? prev.status),
        });
        break;
      }

      case 'claim.granted': {
        const intentId = str(p['intentId']);
        const expiresAt = num(p['expiresAt']);
        for (const raw of strings(p['scopes'])) {
          const key = normKeyOf(raw);
          if (key === null) continue;
          live.set(claimKey(ev.actor, key), {
            agentId: ev.actor,
            normKey: key,
            intentId,
            grantedAt: ev.at,
            expiresAt,
            seq: ev.seq,
          });
        }
        break;
      }

      case 'claim.released': {
        for (const raw of strings(p['scopes'])) {
          const key = normKeyOf(raw);
          if (key !== null) live.delete(claimKey(ev.actor, key));
        }
        break;
      }

      case 'claim.expired': {
        // The ledger reaped it. A reaped claim is gone from the log's point of
        // view: the scope is free, and the holder is not `gone` on account of
        // it, because the thing `gone` reports is a lease nobody cleaned up.
        const key = normKeyOf(str(p['scope']) ?? '');
        if (key !== null) live.delete(claimKey(ev.actor, key));
        break;
      }

      case 'conflict.detected': {
        const id = str(p['conflictId']);
        if (id === null) break;
        const verdict = p['verdict'] === 'block' ? 'block' : 'warn';
        conflicts.set(id, {
          id,
          normKey: str(p['normKey']) ?? normKeyOf(str(p['incoming']) ?? '') ?? '(unknown scope)',
          verdict,
          rule: str(p['rule']) ?? '(unrecorded rule)',
          incomingAgentId: ev.actor,
          incomingIntentId: str(p['intentId']),
          holderAgentId: str(p['holderAgentId']),
          detectedAt: ev.at,
          resolvedAt: null,
          resolution: null,
        });
        break;
      }

      case 'conflict.resolved': {
        const id = str(p['conflictId']);
        if (id === null) break;
        const prev = conflicts.get(id);
        if (prev === undefined) break;
        conflicts.set(id, {
          ...prev,
          resolvedAt: ev.at,
          resolution: str(p['resolution']) ?? 'resolved',
        });
        break;
      }

      default:
        // The event vocabulary is append-only. An unknown type is a newer
        // ledger, not a corrupt one, and must not be an error here.
        break;
    }
  }

  return {
    agentNames,
    claims: [...live.values()].sort((a, b) => a.seq - b.seq),
    conflicts: [...conflicts.values()].sort((a, b) => a.detectedAt - b.detectedAt),
    intents,
    lastSeen,
    seq,
    eventCount: events.length,
  };
}

// ---------------------------------------------------------------- the verdict

export interface DeriveOptions {
  /** The instant to judge against, epoch ms. Never read from a clock here. */
  readonly now: number;
}

/**
 * The state of one agent at `now`, from its own events and its peers'.
 *
 * Peers' events matter for exactly one state: `coordinating` is about looking
 * at *another agent's* scope, which cannot be decided from one agent's log
 * alone. Everything else is local to the agent.
 */
export function deriveActivity(
  events: readonly DashEvent[],
  opts: DeriveOptions & { readonly agentId: string },
): ActivityState {
  return activityFrom(reduceFacts(events), events, opts.agentId, opts.now).state;
}

/**
 * The same verdict, with the facts behind it, computed from already-reduced
 * facts so a fleet of agents costs one pass over the log rather than one each.
 */
export function activityFrom(
  facts: LedgerFacts,
  events: readonly DashEvent[],
  agentId: string,
  now: number,
): AgentActivity {
  const held = facts.claims.filter((c) => c.agentId === agentId);
  const lastEventAt = facts.lastSeen.get(agentId) ?? 0;
  const name = facts.agentNames.get(agentId) ?? agentId;

  // --- gone: a lease lapsed and nobody gave it back.
  //
  // Note what this does NOT include: a claim the ledger reaped. `claim.expired`
  // removes the claim in `reduceFacts`, so a tidy expiry leaves the scope free
  // and the agent merely quiet. `gone` is the untidy case — the lease is still
  // standing in the log, past its own stated end, wedging a scope on behalf of
  // somebody who is not coming back. That is the state worth interrupting a
  // human for, which is why it outranks the other six.
  const stranded = held.filter(
    (c) => c.expiresAt !== null && now > c.expiresAt + EXPIRY_GRACE_MS,
  );

  const heldKeys = held.map((c) => c.normKey);

  // The agent's own intents, newest declaration first.
  const mine = [...facts.intents.values()]
    .filter((i) => i.agentId === agentId)
    .sort((a, b) => b.seq - a.seq);
  const latest = mine[0] ?? null;

  const openIntent = mine.find((i) => i.status === 'open' || i.status === 'warned') ?? null;

  // --- blocked: the latest declaration was refused, and still is.
  //
  // "Still unresolved" is read off the conflicts that declaration caused, not
  // off the intent's own status: a conflict that a human has since ruled on is
  // resolved even though nothing rewrites the intent row. And it is the LATEST
  // declaration deliberately — an agent that was blocked, narrowed its scope
  // and declared again has moved on, and the old block is history.
  const blockedIntent =
    latest !== null && latest.status === 'blocked' && !unblocked(facts, latest.id) ? latest : null;

  const state: ActivityState = (() => {
    if (stranded.length > 0) return 'gone';
    if (blockedIntent !== null) return 'blocked';
    if (wrapping(events, facts, agentId, now)) return 'wrapping';
    if (lastEventAt === 0 || now - lastEventAt > IDLE_MS) return 'idle';
    if (coordinating(events, facts, agentId, now)) return 'coordinating';
    if (held.length > 0) return 'working';
    if (openIntent !== null) return 'planning';
    // Registered, recently seen, and holding and planning nothing: the log
    // records an agent that turned up and has not started. `idle` is the
    // honest word for it, and keeping it inside the seven is why `idle` is
    // documented as both "silent" and "nothing outstanding" rather than as a
    // timer alone. The alternative is an eighth state meaning the same thing.
    return 'idle';
  })();

  return {
    agentId,
    name,
    state,
    since: sinceFor(state, { lastEventAt, stranded, blockedIntent, held, openIntent }),
    lastEventAt,
    heldKeys,
    openIntentId: openIntent?.id ?? null,
    blockedIntentId: blockedIntent?.id ?? null,
    strandedKeys: stranded.map((c) => c.normKey),
  };
}

/** True when every conflict that intent caused has been ruled on. */
function unblocked(facts: LedgerFacts, intentId: string): boolean {
  const caused = facts.conflicts.filter((c) => c.incomingIntentId === intentId);
  if (caused.length === 0) {
    // Declared blocked but caused no recorded conflict. Trust the declaration:
    // the referee said block, and a missing conflict row is a hole in the log,
    // not permission to report the agent as fine.
    return false;
  }
  return caused.every((c) => c.resolvedAt !== null);
}

/**
 * True while `announce_done` is in flight for this agent.
 *
 * Two shapes count, and the second is the reason this is not just "saw an
 * `intent.done` recently":
 *
 *   - `intent.done` within WRAPPING_MS: the ordinary case, where the view
 *     should show the agent finishing rather than blink it out of existence
 *     between the release and whatever it does next.
 *   - a `claim.released` with no `intent.done` for that intent at all: the
 *     torn case. `announce_done` releases, then sets status, then appends. An
 *     agent that died in the middle leaves exactly this, and it is a real
 *     thing to be able to see.
 */
function wrapping(
  events: readonly DashEvent[],
  facts: LedgerFacts,
  agentId: string,
  now: number,
): boolean {
  let released: { intentId: string | null; at: number } | null = null;

  for (const ev of events) {
    if (ev.actor !== agentId) continue;
    const p = asRecord(ev.payload);
    if (ev.type === 'intent.done') {
      if (now - ev.at <= WRAPPING_MS) return true;
      // A done older than the window closes the torn case for its intent.
      if (released !== null && released.intentId === str(p['intentId'])) released = null;
    }
    if (ev.type === 'claim.released') {
      released = { intentId: str(p['intentId']), at: ev.at };
    }
  }

  if (released === null) return false;
  // A release whose intent never reached `done`, and which the ledger has not
  // explained some other way. Only report it while the intent is still open:
  // once it reads `done`, the announce completed and this is just history.
  const intent = released.intentId === null ? null : facts.intents.get(released.intentId);
  return intent !== null && intent !== undefined && intent.status !== 'done';
}

/**
 * True when this agent looked at another agent's scope within the window.
 *
 * "Another agent's scope" is load-bearing. A `scope.queried` on a key nobody
 * holds is an agent orienting itself, which is not coordination with anyone;
 * drawing it as such would put a coordination line on the view between an
 * agent and thin air. So the key has to be spoken for by somebody else — held
 * under a live claim, or declared by another agent's intent that has not
 * finished.
 */
function coordinating(
  events: readonly DashEvent[],
  facts: LedgerFacts,
  agentId: string,
  now: number,
): boolean {
  for (const ev of events) {
    if (ev.actor !== agentId || ev.type !== 'scope.queried') continue;
    if (now - ev.at > RECENT_CALL_MS) continue;
    const p = asRecord(ev.payload);
    const key = str(p['normKey']) ?? normKeyOf(str(p['scope']) ?? '');
    if (key === null) continue;
    if (facts.claims.some((c) => c.normKey === key && c.agentId !== agentId)) return true;
    for (const intent of facts.intents.values()) {
      if (intent.agentId === agentId) continue;
      if (intent.status === 'done' || intent.status === 'abandoned') continue;
      if (intent.scopes.includes(key)) return true;
    }
  }
  return false;
}

/** When the agent entered this state, as precisely as the log allows. */
function sinceFor(
  state: ActivityState,
  facts: {
    lastEventAt: number;
    stranded: readonly DerivedClaim[];
    blockedIntent: DerivedIntent | null;
    held: readonly DerivedClaim[];
    openIntent: DerivedIntent | null;
  },
): number {
  switch (state) {
    case 'gone':
      // The moment the first stranded lease lapsed, not the last event: that
      // is when the scope started being wedged.
      return Math.min(...facts.stranded.map((c) => c.expiresAt ?? c.grantedAt));
    case 'blocked':
      return facts.blockedIntent?.declaredAt ?? facts.lastEventAt;
    case 'working':
      return facts.held.length === 0
        ? facts.lastEventAt
        : Math.min(...facts.held.map((c) => c.grantedAt));
    case 'planning':
      return facts.openIntent?.declaredAt ?? facts.lastEventAt;
    default:
      return facts.lastEventAt;
  }
}

// ------------------------------------------------------------------ the fleet

export interface FleetSnapshot {
  readonly now: number;
  /** The cursor to resume a poll from: `GET /v1/events?since=<seq>`. */
  readonly seq: number;
  readonly eventCount: number;
  readonly agents: readonly AgentActivity[];
  readonly claims: readonly DerivedClaim[];
  readonly conflicts: readonly DerivedConflict[];
  readonly intents: readonly DerivedIntent[];
}

/**
 * Every agent's state at `now`, plus the facts the overlays are drawn from.
 *
 * One reduction over the log, shared by every agent. Agents are listed in the
 * order the log first mentions them, so the view does not reshuffle itself
 * between polls.
 */
export function deriveFleet(
  events: readonly DashEvent[],
  opts: DeriveOptions,
): FleetSnapshot {
  const facts = reduceFacts(events);
  const agents = [...facts.agentNames.keys()].map((agentId) =>
    activityFrom(facts, events, agentId, opts.now),
  );

  return {
    now: opts.now,
    seq: facts.seq,
    eventCount: facts.eventCount,
    agents,
    claims: facts.claims,
    conflicts: facts.conflicts,
    intents: [...facts.intents.values()].sort((a, b) => a.seq - b.seq),
  };
}
