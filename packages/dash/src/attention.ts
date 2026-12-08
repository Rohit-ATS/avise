/**
 * Needs Attention: the unresolved blocked collisions, oldest first.
 *
 * This is the utility justification for the whole view, so it is worth being
 * blunt about why. A picture of agents moving between rooms is a screensaver.
 * The question a fleet view has to be able to answer is "who resolves it?",
 * and for one class of event the honest answer is: a human, and nobody else.
 * Two agents want the same scope, the referee refused the second, and no
 * amount of agent politeness settles whose work takes priority. avise already
 * has the tool for the ruling — `avise arbitrate` — and has had nowhere to
 * notice that a ruling is owed.
 *
 * Pure, and importing nothing, for the reasons given in `activity.ts`.
 */
import type { AgentActivity, DerivedConflict, DerivedIntent } from './activity.js';

/** One thing a person has to decide. */
export interface AttentionItem {
  readonly conflictId: string;
  readonly normKey: string;
  readonly rule: string;
  readonly verdict: 'warn' | 'block';
  readonly detectedAt: number;
  /** How long it has been sitting there, in ms. */
  readonly waitingMs: number;
  /** The agent that was refused, and its own words for what it wanted. */
  readonly incomingAgent: string;
  readonly incomingAgentId: string;
  readonly incomingSummary: string;
  /** The agent holding the scope, and its own words. Null if unrecorded. */
  readonly holderAgent: string | null;
  readonly holderAgentId: string | null;
  readonly holderSummary: string | null;
  /** True when the holder's own lease has since lapsed without release. */
  readonly holderIsGone: boolean;
}

export interface AttentionInput {
  readonly now: number;
  readonly agents: readonly AgentActivity[];
  readonly conflicts: readonly DerivedConflict[];
  readonly intents: readonly DerivedIntent[];
}

/**
 * The queue.
 *
 * `block` before `warn`, then oldest first inside each. A warn is advisory —
 * the agent was allowed to proceed — so it belongs below the refusals that
 * actually stopped someone. Within a verdict, oldest first: a collision that
 * has been sitting for an hour is the one costing somebody time, and a queue
 * that puts the newest at the top would bury it.
 */
export function buildAttention(input: AttentionInput): AttentionItem[] {
  const nameOf = new Map(input.agents.map((a) => [a.agentId, a.name]));
  const stateOf = new Map(input.agents.map((a) => [a.agentId, a.state]));
  const intentById = new Map(input.intents.map((i) => [i.id, i]));

  /** The holder's own open intent over this scope, for its summary. */
  const holderIntentFor = (agentId: string | null, normKey: string): DerivedIntent | null => {
    if (agentId === null) return null;
    for (const intent of input.intents) {
      if (intent.agentId !== agentId) continue;
      if (intent.status === 'done' || intent.status === 'abandoned') continue;
      if (intent.scopes.includes(normKey)) return intent;
    }
    return null;
  };

  const items: AttentionItem[] = [];
  for (const c of input.conflicts) {
    if (c.resolvedAt !== null) continue;
    const incoming = c.incomingIntentId === null ? null : intentById.get(c.incomingIntentId);
    const holderIntent = holderIntentFor(c.holderAgentId, c.normKey);

    items.push({
      conflictId: c.id,
      normKey: c.normKey,
      rule: c.rule,
      verdict: c.verdict,
      detectedAt: c.detectedAt,
      waitingMs: Math.max(0, input.now - c.detectedAt),
      incomingAgent: nameOf.get(c.incomingAgentId) ?? c.incomingAgentId,
      incomingAgentId: c.incomingAgentId,
      incomingSummary: incoming?.summary ?? '(no summary recorded)',
      holderAgent: c.holderAgentId === null ? null : (nameOf.get(c.holderAgentId) ?? c.holderAgentId),
      holderAgentId: c.holderAgentId,
      holderSummary: holderIntent?.summary ?? null,
      // Worth surfacing: the usual answer to a blocked collision is "wait for
      // the holder to finish", and that answer is wrong when the holder is not
      // coming back. A person who can see this resolves it differently.
      holderIsGone: c.holderAgentId !== null && stateOf.get(c.holderAgentId) === 'gone',
    });
  }

  return items.sort((a, b) => {
    if (a.verdict !== b.verdict) return a.verdict === 'block' ? -1 : 1;
    return a.detectedAt - b.detectedAt;
  });
}

/**
 * A rough-and-ready duration, for labels.
 *
 * `core` has `formatDuration` and this is deliberately not it: importing it
 * would mean importing `core`, which is the one thing this package may not do.
 * Twelve lines of duplication is the price of that constraint, and it is the
 * right price — the alternative is a dependency from the view into the
 * referee's package for the sake of pretty-printing a number.
 */
export function brief(ms: number): string {
  const abs = Math.abs(Math.round(ms));
  if (abs < 1_000) return '0s';
  const s = Math.round(abs / 1_000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h < 24) return rem === 0 ? `${h}h` : `${h}h${rem}m`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24 === 0 ? '' : `${h % 24}h`}`;
}
