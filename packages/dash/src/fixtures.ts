/**
 * Fixture logs, at the scale real repositories actually run at.
 *
 * These exist because of a known failure mode for a view like this: it gets
 * designed against the demo. Eight agents, forty claims, rooms pleasantly
 * full, and it photographs beautifully. Then it ships, and a real repository
 * has two agents and three claims, and the thing is ninety per cent empty
 * space with three dots in it.
 *
 * So the prototype scale is `twoAgentsThreeClaims`, and it is the first
 * fixture in the file on purpose. `eightAgents` exists only to check that
 * nothing falls over when a view that reads well sparse gets crowded — not as
 * the case the layout is tuned for.
 *
 * They are also the test fixtures for the renderer, which is the other reason
 * they are shipped rather than kept in a test file: an empty-ledger render and
 * a one-conflict render are both assertions about the page, and both need a
 * log to render from.
 */
import type { DashEvent } from './activity.js';

/**
 * A fixed instant, so a fixture render is byte-identical between runs.
 * 2023-11-14T22:13:20Z.
 */
export const FIXTURE_NOW = 1_700_000_000_000;

interface Builder {
  readonly events: DashEvent[];
  at(ago: number, actor: string, type: string, payload: unknown): Builder;
}

function builder(): Builder {
  let seq = 0;
  const events: DashEvent[] = [];
  const b: Builder = {
    events,
    at(ago, actor, type, payload) {
      seq += 1;
      events.push({ seq, at: FIXTURE_NOW - ago, actor, type, payload });
      return b;
    },
  };
  return b;
}

const MIN = 60_000;

/**
 * The realistic case: two agents, three claims.
 *
 * One agent working in `packages/core`, one planning in `packages/cli`, with
 * one lease most of the way through its half hour. This is what the view is
 * designed against.
 */
export function twoAgentsThreeClaims(): DashEvent[] {
  const b = builder();

  b.at(42 * MIN, 'ag_impl', 'agent.registered', {
    name: 'implementer',
    model: 'claude-opus-5',
    worktreePath: '/w/impl',
  });
  b.at(40 * MIN, 'ag_refa', 'agent.registered', {
    name: 'refactorer',
    model: 'claude-sonnet-5-5',
    worktreePath: '/w/refa',
  });

  b.at(24 * MIN, 'ag_impl', 'intent.declared', {
    intentId: 'in_pay',
    summary: 'add idempotency keys to the charge path',
    status: 'open',
    scopes: ['file:packages/core/src/evaluate.ts=MODIFY', 'file:packages/core/src/types.ts=EXTEND'],
  });
  b.at(24 * MIN, 'ag_impl', 'claim.granted', {
    intentId: 'in_pay',
    leaseSeconds: 1800,
    scopes: ['file:packages/core/src/evaluate.ts=MODIFY', 'file:packages/core/src/types.ts=EXTEND'],
    expiresAt: FIXTURE_NOW - 24 * MIN + 30 * MIN,
  });

  b.at(6 * MIN, 'ag_refa', 'intent.declared', {
    intentId: 'in_cli',
    summary: 'split the status table renderer out of commands.ts',
    status: 'open',
    scopes: ['file:packages/cli/src/commands.ts=MODIFY'],
  });
  b.at(5 * MIN, 'ag_refa', 'claim.granted', {
    intentId: 'in_cli',
    leaseSeconds: 1800,
    scopes: ['file:packages/cli/src/commands.ts=MODIFY'],
    expiresAt: FIXTURE_NOW - 5 * MIN + 30 * MIN,
  });

  return b.events;
}

/**
 * The same two agents, with one unresolved blocked collision.
 *
 * This is the fixture the Needs Attention queue is drawn from, and the one
 * that answers "who resolves it?": a third agent declares a REPLACE over a
 * symbol the implementer is already modifying, the referee refuses it, and
 * nothing in the system can settle whose work takes priority.
 */
export function oneConflict(): DashEvent[] {
  const b = builder();
  for (const ev of twoAgentsThreeClaims()) b.at(FIXTURE_NOW - ev.at, ev.actor, ev.type, ev.payload);

  b.at(12 * MIN, 'ag_rewr', 'agent.registered', {
    name: 'rewriter',
    model: 'claude-opus-5',
    worktreePath: '/w/rewr',
  });
  b.at(9 * MIN, 'ag_rewr', 'intent.declared', {
    intentId: 'in_rewrite',
    summary: 'replace the evaluate() matrix walk with a precomputed table',
    status: 'blocked',
    scopes: ['file:packages/core/src/evaluate.ts=REPLACE'],
  });
  b.at(9 * MIN, 'ag_rewr', 'conflict.detected', {
    conflictId: 'cf_eval',
    normKey: 'file:packages/core/src/evaluate.ts',
    verdict: 'block',
    rule: 'mutation-vs-destructive',
    incoming: 'file:packages/core/src/evaluate.ts=REPLACE',
    holderAgentId: 'ag_impl',
    holderScope: 'file:packages/core/src/evaluate.ts=MODIFY',
    intentId: 'in_rewrite',
  });

  return b.events;
}

/**
 * A crowded log: eight agents, a stranded lease, a query, a finished intent.
 *
 * Not the design target. This is here to check that a layout sized for two
 * agents degrades sensibly rather than prettily, and to exercise every derived
 * state in one render.
 */
export function eightAgents(): DashEvent[] {
  const b = builder();
  const names = [
    ['ag_1', 'implementer'],
    ['ag_2', 'refactorer'],
    ['ag_3', 'rewriter'],
    ['ag_4', 'tester'],
    ['ag_5', 'documenter'],
    ['ag_6', 'migrator'],
    ['ag_7', 'auditor'],
    ['ag_8', 'packager'],
  ] as const;
  for (const [id, name] of names) {
    b.at(90 * MIN, id, 'agent.registered', { name, model: 'claude-opus-5', worktreePath: null });
  }

  const work: Array<[string, string, string[], number]> = [
    ['ag_1', 'in_1', ['file:packages/core/src/evaluate.ts=MODIFY'], 20],
    ['ag_2', 'in_2', ['file:packages/cli/src/commands.ts=MODIFY'], 18],
    ['ag_4', 'in_4', ['file:test/integration/relay.test.ts=EXTEND'], 14],
    ['ag_5', 'in_5', ['file:docs/audit.md=MODIFY', 'file:README.md=MODIFY'], 11],
    ['ag_6', 'in_6', ['schema:claims=EXTEND'], 9],
    ['ag_7', 'in_7', ['dep:better-sqlite3=READ'], 7],
  ];
  for (const [agent, intentId, scopes, agoMin] of work) {
    b.at(agoMin * MIN, agent, 'intent.declared', {
      intentId,
      summary: `work on ${scopes[0]}`,
      status: 'open',
      scopes,
    });
    b.at(agoMin * MIN, agent, 'claim.granted', {
      intentId,
      leaseSeconds: 1800,
      scopes,
      expiresAt: FIXTURE_NOW - agoMin * MIN + 30 * MIN,
    });
  }

  // ag_8 stranded a lease: granted 70 minutes ago on a 30-minute lease, never
  // released, never reaped. This is the `gone` case the ring is there to show.
  b.at(70 * MIN, 'ag_8', 'intent.declared', {
    intentId: 'in_8',
    summary: 'bump the workspace version',
    status: 'open',
    scopes: ['file:package.json=MODIFY'],
  });
  b.at(70 * MIN, 'ag_8', 'claim.granted', {
    intentId: 'in_8',
    leaseSeconds: 1800,
    scopes: ['file:package.json=MODIFY'],
    expiresAt: FIXTURE_NOW - 70 * MIN + 30 * MIN,
  });

  // ag_3 blocked on ag_1's file.
  b.at(5 * MIN, 'ag_3', 'intent.declared', {
    intentId: 'in_3',
    summary: 'replace evaluate() with a precomputed table',
    status: 'blocked',
    scopes: ['file:packages/core/src/evaluate.ts=REPLACE'],
  });
  b.at(5 * MIN, 'ag_3', 'conflict.detected', {
    conflictId: 'cf_1',
    normKey: 'file:packages/core/src/evaluate.ts',
    verdict: 'block',
    rule: 'mutation-vs-destructive',
    holderAgentId: 'ag_1',
    intentId: 'in_3',
  });

  // ag_2 looked at ag_1's scope half a minute ago: coordinating.
  b.at(30_000, 'ag_2', 'scope.queried', { normKey: 'file:packages/core/src/evaluate.ts' });

  // ag_5 is wrapping up.
  b.at(20_000, 'ag_5', 'claim.released', {
    intentId: 'in_5',
    scopes: ['file:docs/audit.md=MODIFY', 'file:README.md=MODIFY'],
  });
  b.at(20_000, 'ag_5', 'intent.done', {
    intentId: 'in_5',
    changesetSummary: 'documented the audit contract',
    released: ['file:docs/audit.md=MODIFY', 'file:README.md=MODIFY'],
  });

  return b.events;
}

/** The empty ledger. A first run hits this every single time. */
export function emptyLedger(): DashEvent[] {
  return [];
}

export const FIXTURES: Readonly<Record<string, () => DashEvent[]>> = Object.freeze({
  empty: emptyLedger,
  small: twoAgentsThreeClaims,
  conflict: oneConflict,
  crowded: eightAgents,
});
