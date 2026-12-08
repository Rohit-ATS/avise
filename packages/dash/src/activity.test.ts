/**
 * The derived activity model, held to a table.
 *
 * The table is the specification. Every one of the seven states appears in it,
 * every precedence pair that can overlap is pinned, and every threshold is
 * asserted on both sides of its boundary — because a threshold tested only in
 * the middle of its range does not pin the comparison, and an off-by-one in
 * `>` versus `>=` is exactly the bug that makes a view lie quietly.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ACTIVITY_STATES,
  deriveActivity,
  deriveFleet,
  EXPIRY_GRACE_MS,
  IDLE_MS,
  normKeyOf,
  RECENT_CALL_MS,
  reduceFacts,
  WRAPPING_MS,
  type ActivityState,
  type DashEvent,
} from './activity.js';

// ----------------------------------------------------------------- log fixture

const T0 = 1_700_000_000_000;
const NOW = T0 + 3_600_000; // an hour in, so "ago" arithmetic is readable

/** A tiny log builder. `ago` is milliseconds before NOW. */
class Log {
  #seq = 0;
  readonly events: DashEvent[] = [];

  add(actor: string, type: string, payload: unknown, ago: number): this {
    this.#seq += 1;
    this.events.push({ seq: this.#seq, at: NOW - ago, actor, type, payload });
    return this;
  }

  register(id: string, name = id, ago = 3_600_000): this {
    return this.add(id, 'agent.registered', { name, model: null, worktreePath: null }, ago);
  }

  declare(
    agent: string,
    intentId: string,
    scopes: string[],
    ago: number,
    status = 'open',
    summary = 'do the thing',
  ): this {
    return this.add(agent, 'intent.declared', { intentId, summary, status, scopes }, ago);
  }

  grant(agent: string, intentId: string, scopes: string[], ago: number, leaseMs = 1_800_000): this {
    return this.add(
      agent,
      'claim.granted',
      { intentId, leaseSeconds: leaseMs / 1000, scopes, expiresAt: NOW - ago + leaseMs },
      ago,
    );
  }

  release(agent: string, intentId: string, scopes: string[], ago: number): this {
    return this.add(agent, 'claim.released', { intentId, scopes }, ago);
  }

  done(agent: string, intentId: string, ago: number, released: string[] = []): this {
    return this.add(
      agent,
      'intent.done',
      { intentId, changesetSummary: 'shipped it', released },
      ago,
    );
  }

  conflict(
    agent: string,
    conflictId: string,
    normKey: string,
    intentId: string,
    holderAgentId: string,
    ago: number,
  ): this {
    return this.add(
      agent,
      'conflict.detected',
      {
        conflictId,
        normKey,
        verdict: 'block',
        rule: 'mutation-vs-destructive',
        intentId,
        holderAgentId,
      },
      ago,
    );
  }

  resolve(conflictId: string, ago: number): this {
    return this.add('human', 'conflict.resolved', { conflictId, resolution: 'deny' }, ago);
  }

  query(agent: string, normKey: string, ago: number): this {
    return this.add(agent, 'scope.queried', { normKey }, ago);
  }
}

const state = (log: Log, agentId: string, now = NOW): ActivityState =>
  deriveActivity(log.events, { now, agentId });

// --------------------------------------------------------------- the big table

/**
 * One row per case: a log, an agent, and the one state it must derive to.
 *
 * Reading order matters. The first seven rows reach each state by its own
 * definition; the rows after them are the overlaps, where two definitions both
 * apply and the documented precedence decides.
 */
interface Row {
  readonly name: string;
  readonly build: () => Log;
  readonly agent: string;
  readonly expect: ActivityState;
}

const rows: Row[] = [
  // ------------------------------------------------- each state, on its own
  {
    name: 'planning: declared an intent, claimed nothing',
    build: () => new Log().register('a1').declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 30_000),
    agent: 'a1',
    expect: 'planning',
  },
  {
    name: 'working: holds a live claim and has been quiet a moment',
    build: () =>
      new Log()
        .register('a1')
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 120_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 110_000),
    agent: 'a1',
    expect: 'working',
  },
  {
    name: "coordinating: queried another agent's held scope just now",
    build: () =>
      new Log()
        .register('a1')
        .register('a2')
        .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 300_000)
        .grant('a2', 'i2', ['symbol:PaymentService=MODIFY'], 300_000)
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 200_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 200_000)
        .query('a1', 'symbol:PaymentService', 10_000),
    agent: 'a1',
    expect: 'coordinating',
  },
  {
    name: 'blocked: the latest declaration was refused and nobody has ruled',
    build: () =>
      new Log()
        .register('a1')
        .register('a2')
        .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .grant('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .declare('a1', 'i1', ['symbol:PaymentService=REPLACE'], 60_000, 'blocked')
        .conflict('a1', 'c1', 'symbol:PaymentService', 'i1', 'a2', 60_000),
    agent: 'a1',
    expect: 'blocked',
  },
  {
    name: 'wrapping: announce_done landed a moment ago',
    build: () =>
      new Log()
        .register('a1')
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 600_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 600_000)
        .release('a1', 'i1', ['file:src/pay.ts=MODIFY'], 5_000)
        .done('a1', 'i1', 5_000, ['file:src/pay.ts=MODIFY']),
    agent: 'a1',
    expect: 'wrapping',
  },
  {
    name: 'idle: nothing for over ten minutes',
    build: () =>
      new Log().register('a1').declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], IDLE_MS + 60_000),
    agent: 'a1',
    expect: 'idle',
  },
  {
    name: 'gone: holds a lease that lapsed with no release',
    build: () =>
      new Log()
        .register('a1')
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 2_000_000)
        // A 30-minute lease granted 2,000,000ms ago lapsed 200,000ms ago.
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 2_000_000),
    agent: 'a1',
    expect: 'gone',
  },

  // ------------------------------------------------------- the fallback case
  {
    name: 'idle: registered just now, holding and planning nothing',
    build: () => new Log().register('a1', 'a1', 5_000),
    agent: 'a1',
    expect: 'idle',
  },

  // ------------------------------------------------------------- precedence
  {
    name: 'gone beats idle: silent for an hour AND wedging a lapsed lease',
    build: () =>
      new Log()
        .register('a1')
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 3_000_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 3_000_000),
    agent: 'a1',
    expect: 'gone',
  },
  {
    name: 'gone beats coordinating: a live query cannot excuse a lapsed lease',
    build: () =>
      new Log()
        .register('a1')
        .register('a2')
        .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .grant('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 2_000_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 2_000_000)
        .query('a1', 'symbol:PaymentService', 5_000),
    agent: 'a1',
    expect: 'gone',
  },
  {
    name: 'blocked beats idle: refused, then went quiet for twenty minutes',
    build: () =>
      new Log()
        .register('a1')
        .register('a2')
        .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 1_500_000)
        .grant('a2', 'i2', ['symbol:PaymentService=MODIFY'], 1_500_000)
        .declare('a1', 'i1', ['symbol:PaymentService=REPLACE'], 1_200_000, 'blocked')
        .conflict('a1', 'c1', 'symbol:PaymentService', 'i1', 'a2', 1_200_000),
    agent: 'a1',
    expect: 'blocked',
  },
  {
    name: 'blocked beats working: holds one scope, was refused another',
    build: () =>
      new Log()
        .register('a1')
        .register('a2')
        .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .grant('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .declare('a1', 'i0', ['file:src/pay.ts=MODIFY'], 300_000)
        .grant('a1', 'i0', ['file:src/pay.ts=MODIFY'], 300_000)
        .declare('a1', 'i1', ['symbol:PaymentService=REPLACE'], 30_000, 'blocked')
        .conflict('a1', 'c1', 'symbol:PaymentService', 'i1', 'a2', 30_000),
    agent: 'a1',
    expect: 'blocked',
  },
  {
    name: 'not blocked once a human has ruled on every conflict it caused',
    build: () =>
      new Log()
        .register('a1')
        .register('a2')
        .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .grant('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .declare('a1', 'i1', ['symbol:PaymentService=REPLACE'], 60_000, 'blocked')
        .conflict('a1', 'c1', 'symbol:PaymentService', 'i1', 'a2', 60_000)
        .resolve('c1', 30_000),
    agent: 'a1',
    expect: 'idle',
  },
  {
    name: 'not blocked once it has narrowed its scope and declared again',
    build: () =>
      new Log()
        .register('a1')
        .register('a2')
        .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .grant('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .declare('a1', 'i1', ['symbol:PaymentService=REPLACE'], 120_000, 'blocked')
        .conflict('a1', 'c1', 'symbol:PaymentService', 'i1', 'a2', 120_000)
        .declare('a1', 'i2b', ['symbol:PaymentGateway=EXTEND'], 30_000),
    agent: 'a1',
    expect: 'planning',
  },
  {
    name: 'wrapping beats working: released one scope while still holding another',
    build: () =>
      new Log()
        .register('a1')
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 600_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 600_000)
        .declare('a1', 'i2', ['file:src/tax.ts=MODIFY'], 500_000)
        .grant('a1', 'i2', ['file:src/tax.ts=MODIFY'], 500_000)
        .release('a1', 'i1', ['file:src/pay.ts=MODIFY'], 10_000)
        .done('a1', 'i1', 10_000, ['file:src/pay.ts=MODIFY']),
    agent: 'a1',
    expect: 'wrapping',
  },
  {
    name: 'wrapping: a release with no done at all is the torn announce',
    build: () =>
      new Log()
        .register('a1')
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 600_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 600_000)
        .release('a1', 'i1', ['file:src/pay.ts=MODIFY'], 120_000),
    agent: 'a1',
    expect: 'wrapping',
  },
  {
    name: 'idle beats wrapping: the announce completed half an hour ago',
    build: () =>
      new Log()
        .register('a1')
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 2_400_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 2_400_000)
        .release('a1', 'i1', ['file:src/pay.ts=MODIFY'], 1_800_000)
        .done('a1', 'i1', 1_800_000, ['file:src/pay.ts=MODIFY']),
    agent: 'a1',
    expect: 'idle',
  },
  {
    name: 'idle beats working: holds a live lease but has said nothing for an hour',
    build: () =>
      new Log()
        .register('a1', 'a1', 4_000_000)
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 3_600_000)
        // A twelve-hour lease, so the claim is live and the agent is not gone.
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 3_600_000, 43_200_000),
    agent: 'a1',
    expect: 'idle',
  },
  {
    name: 'coordinating beats working: holds claims, and just looked at a peer',
    build: () =>
      new Log()
        .register('a1')
        .register('a2')
        .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .grant('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 300_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 300_000)
        .query('a1', 'symbol:PaymentService', 30_000),
    agent: 'a1',
    expect: 'coordinating',
  },
  {
    name: 'coordinating counts a scope another agent declared but never claimed',
    build: () =>
      new Log()
        .register('a1')
        .register('a2')
        .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 300_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 300_000)
        .query('a1', 'symbol:PaymentService', 20_000),
    agent: 'a1',
    expect: 'coordinating',
  },
  {
    name: 'not coordinating: queried a scope nobody holds or has declared',
    build: () =>
      new Log()
        .register('a1')
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 300_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 300_000)
        .query('a1', 'file:src/nobody-wants-this.ts', 10_000),
    agent: 'a1',
    expect: 'working',
  },
  {
    name: 'not coordinating: queried its own scope',
    build: () =>
      new Log()
        .register('a1')
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 300_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 300_000)
        .query('a1', 'file:src/pay.ts', 10_000),
    agent: 'a1',
    expect: 'working',
  },
  {
    name: 'working, not gone: the ledger reaped the lapsed lease itself',
    build: () =>
      new Log()
        .register('a1')
        .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 2_000_000)
        .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 2_000_000)
        .add(
          'a1',
          'claim.expired',
          { claimId: 'cl1', intentId: 'i1', scope: 'file:src/pay.ts=MODIFY' },
          200_000,
        )
        // Something recent, so the agent is not merely idle.
        .declare('a1', 'i2', ['file:src/tax.ts=MODIFY'], 60_000)
        .grant('a1', 'i2', ['file:src/tax.ts=MODIFY'], 60_000),
    agent: 'a1',
    expect: 'working',
  },
];

for (const row of rows) {
  test(`activity — ${row.name}`, () => {
    assert.equal(state(row.build(), row.agent), row.expect);
  });
}

test('the table reaches every one of the seven states', () => {
  const reached = new Set(rows.map((r) => state(r.build(), r.agent)));
  for (const s of ACTIVITY_STATES) {
    assert.ok(reached.has(s), `no row in the table derives ${s}`);
  }
  assert.equal(reached.size, ACTIVITY_STATES.length);
});

// ------------------------------------------------------------- the thresholds

test('IDLE_MS: quiet for exactly the threshold is not yet idle, a millisecond past it is', () => {
  const log = new Log()
    .register('a1', 'a1', 5_000_000)
    .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 0);
  const lastAt = log.events[log.events.length - 1]!.at;
  assert.equal(deriveActivity(log.events, { now: lastAt + IDLE_MS, agentId: 'a1' }), 'planning');
  assert.equal(deriveActivity(log.events, { now: lastAt + IDLE_MS + 1, agentId: 'a1' }), 'idle');
});

test('RECENT_CALL_MS: a query at the boundary still coordinates, one past it does not', () => {
  const log = new Log()
    .register('a1')
    .register('a2')
    .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
    .grant('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
    .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 300_000)
    // A long lease, so moving `now` forward does not strand it.
    .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 300_000, 43_200_000)
    .query('a1', 'symbol:PaymentService', 0);
  const queriedAt = log.events[log.events.length - 1]!.at;
  assert.equal(
    deriveActivity(log.events, { now: queriedAt + RECENT_CALL_MS, agentId: 'a1' }),
    'coordinating',
  );
  assert.equal(
    deriveActivity(log.events, { now: queriedAt + RECENT_CALL_MS + 1, agentId: 'a1' }),
    'working',
  );
});

test('WRAPPING_MS: a done at the boundary still wraps, one past it does not', () => {
  const log = new Log()
    .register('a1')
    .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 600_000)
    .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 600_000)
    .release('a1', 'i1', ['file:src/pay.ts=MODIFY'], 0)
    .done('a1', 'i1', 0, ['file:src/pay.ts=MODIFY']);
  const doneAt = log.events[log.events.length - 1]!.at;
  assert.equal(deriveActivity(log.events, { now: doneAt + WRAPPING_MS, agentId: 'a1' }), 'wrapping');
  // Past the window the announce is history, the claim is released, and the
  // agent holds and plans nothing: the fallback.
  assert.equal(deriveActivity(log.events, { now: doneAt + WRAPPING_MS + 1, agentId: 'a1' }), 'idle');
});

test('EXPIRY_GRACE_MS: a lease inside its grace is working, past it is gone', () => {
  const log = new Log()
    .register('a1')
    .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 60_000)
    .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 60_000, 60_000);
  const grant = log.events[log.events.length - 1]!;
  const expiresAt = (grant.payload as { expiresAt: number }).expiresAt;
  assert.equal(
    deriveActivity(log.events, { now: expiresAt + EXPIRY_GRACE_MS, agentId: 'a1' }),
    'working',
  );
  assert.equal(
    deriveActivity(log.events, { now: expiresAt + EXPIRY_GRACE_MS + 1, agentId: 'a1' }),
    'gone',
  );
});

// --------------------------------------------------------------------- purity

test('it is pure: the same log and the same `now` give the same answer, always', () => {
  const log = new Log()
    .register('a1')
    .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 120_000)
    .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 110_000);
  const first = deriveActivity(log.events, { now: NOW, agentId: 'a1' });
  for (let i = 0; i < 50; i += 1) {
    assert.equal(deriveActivity(log.events, { now: NOW, agentId: 'a1' }), first);
  }
});

test('it reads no clock: a log judged at its own past derives the past', () => {
  // This is the property the timeline scrub rests on. The same events, judged
  // at an earlier instant, must give the state as it was then — not as it is.
  const log = new Log()
    .register('a1', 'a1', 1_000_000)
    .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 900_000)
    .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 800_000)
    .release('a1', 'i1', ['file:src/pay.ts=MODIFY'], 100_000)
    .done('a1', 'i1', 100_000, ['file:src/pay.ts=MODIFY']);

  const declaredAt = NOW - 900_000;
  const grantedAt = NOW - 800_000;
  const prefix = (seq: number) => log.events.filter((e) => e.seq <= seq);

  assert.equal(
    deriveActivity(prefix(2), { now: declaredAt + 10_000, agentId: 'a1' }),
    'planning',
    'at the moment it declared, it was planning',
  );
  assert.equal(
    deriveActivity(prefix(3), { now: grantedAt + 120_000, agentId: 'a1' }),
    'working',
    'two minutes after the grant, it was working',
  );
});

test('it never throws on a malformed or unknown payload', () => {
  const junk: DashEvent[] = [
    { seq: 1, at: NOW, actor: 'a1', type: 'agent.registered', payload: null },
    { seq: 2, at: NOW, actor: 'a1', type: 'intent.declared', payload: { intentId: 42 } },
    { seq: 3, at: NOW, actor: 'a1', type: 'claim.granted', payload: { scopes: 'not an array' } },
    { seq: 4, at: NOW, actor: 'a1', type: 'conflict.detected', payload: undefined },
    { seq: 5, at: NOW, actor: 'a1', type: 'something.from.the.future', payload: { x: 1 } },
    { seq: 6, at: NOW, actor: 'a1', type: 'claim.granted', payload: [1, 2, 3] },
  ];
  assert.equal(deriveActivity(junk, { now: NOW, agentId: 'a1' }), 'idle');
});

test('events out of sequence order are folded in sequence order', () => {
  const ordered = new Log()
    .register('a1')
    .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 120_000)
    .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 110_000)
    .release('a1', 'i1', ['file:src/pay.ts=MODIFY'], 100_000);
  const shuffled = [...ordered.events].reverse();
  assert.equal(
    deriveActivity(shuffled, { now: NOW, agentId: 'a1' }),
    deriveActivity(ordered.events, { now: NOW, agentId: 'a1' }),
  );
});

// ------------------------------------------------------------------ norm keys

test('normKeyOf strips the operation and leaves the identity', () => {
  assert.equal(normKeyOf('file:src/pay.ts=MODIFY'), 'file:src/pay.ts');
  assert.equal(normKeyOf('file:src/pay.ts'), 'file:src/pay.ts');
  assert.equal(normKeyOf('  symbol:Payment.charge=REPLACE  '), 'symbol:Payment.charge');
  assert.equal(normKeyOf(''), null);
  assert.equal(normKeyOf('=MODIFY'), null);
});

// ------------------------------------------------------------------ the facts

test('reduceFacts carries the cursor a poll resumes from', () => {
  const log = new Log().register('a1').declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 60_000);
  const facts = reduceFacts(log.events);
  assert.equal(facts.seq, 2);
  assert.equal(facts.eventCount, 2);
});

test('reduceFacts drops a claim on release and on expiry, and keeps it otherwise', () => {
  const held = new Log()
    .register('a1')
    .declare('a1', 'i1', ['file:a.ts=MODIFY', 'file:b.ts=MODIFY'], 60_000)
    .grant('a1', 'i1', ['file:a.ts=MODIFY', 'file:b.ts=MODIFY'], 60_000);
  assert.deepEqual(
    reduceFacts(held.events).claims.map((c) => c.normKey),
    ['file:a.ts', 'file:b.ts'],
  );

  held.release('a1', 'i1', ['file:a.ts=MODIFY'], 30_000);
  assert.deepEqual(
    reduceFacts(held.events).claims.map((c) => c.normKey),
    ['file:b.ts'],
  );

  held.add('a1', 'claim.expired', { intentId: 'i1', scope: 'file:b.ts=MODIFY' }, 10_000);
  assert.deepEqual(reduceFacts(held.events).claims, []);
});

test('an empty log reduces to an empty fleet, not to an error', () => {
  const fleet = deriveFleet([], { now: NOW });
  assert.deepEqual(fleet.agents, []);
  assert.deepEqual(fleet.claims, []);
  assert.deepEqual(fleet.conflicts, []);
  assert.equal(fleet.seq, 0);
  assert.equal(fleet.eventCount, 0);
  assert.equal(fleet.now, NOW);
});

test('deriveFleet lists every agent once, in the order the log first mentions them', () => {
  const log = new Log()
    .register('a2', 'refactorer')
    .register('a1', 'implementer')
    .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 60_000);
  const fleet = deriveFleet(log.events, { now: NOW });
  assert.deepEqual(
    fleet.agents.map((a) => a.name),
    ['refactorer', 'implementer'],
  );
});

test('a gone agent reports which scopes it has stranded, and since when', () => {
  const log = new Log()
    .register('a1')
    .declare('a1', 'i1', ['file:src/pay.ts=MODIFY'], 2_000_000)
    .grant('a1', 'i1', ['file:src/pay.ts=MODIFY'], 2_000_000, 60_000);
  const fleet = deriveFleet(log.events, { now: NOW });
  const a1 = fleet.agents[0]!;
  assert.equal(a1.state, 'gone');
  assert.deepEqual(a1.strandedKeys, ['file:src/pay.ts']);
  // Since the lease lapsed, not since the last event.
  assert.equal(a1.since, NOW - 2_000_000 + 60_000);
});

test('a blocked agent names the declaration awaiting a ruling', () => {
  const log = new Log()
    .register('a1')
    .register('a2')
    .declare('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
    .grant('a2', 'i2', ['symbol:PaymentService=MODIFY'], 400_000)
    .declare('a1', 'i1', ['symbol:PaymentService=REPLACE'], 60_000, 'blocked')
    .conflict('a1', 'c1', 'symbol:PaymentService', 'i1', 'a2', 60_000);
  const fleet = deriveFleet(log.events, { now: NOW });
  const a1 = fleet.agents.find((a) => a.agentId === 'a1')!;
  assert.equal(a1.state, 'blocked');
  assert.equal(a1.blockedIntentId, 'i1');
  assert.equal(fleet.conflicts.length, 1);
  assert.equal(fleet.conflicts[0]!.resolvedAt, null);
});
