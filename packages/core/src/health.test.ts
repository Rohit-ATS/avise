import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
  DECLARES_PER_WRITE_FLOOR,
  EXPIRED_UNRELEASED_CEILING,
  HEALTH_SCHEMA_VERSION,
  HEALTH_WINDOW_MS,
  NEAR_MISS_ACTED_FLOOR,
  healthReport,
  type HealthEvent,
  type HealthMetricId,
  type HealthReport,
} from './health.js';
import { OVERRIDE_RATE_EMERGENCY } from './guard.js';

const NOW = 1_700_000_000_000;

let seq = 0;
function ev(
  type: string,
  opts: { actor?: string; at?: number; payload?: unknown } = {},
): HealthEvent {
  seq += 1;
  return {
    seq,
    at: opts.at ?? NOW - 1000,
    actor: opts.actor ?? 'agent-a',
    type,
    payload: opts.payload ?? null,
  };
}

function report(events: readonly HealthEvent[]): HealthReport {
  return healthReport(events, { now: NOW });
}

function metric(r: HealthReport, id: HealthMetricId) {
  const found = r.metrics.find((m) => m.id === id);
  assert.ok(found, `no metric ${id}`);
  return found;
}

/** Enough writes that one declaration is a floor violation rather than noise. */
function writes(n: number, type = 'write.allowed'): HealthEvent[] {
  return Array.from({ length: n }, () => ev(type));
}

// --------------------------------------------------------------- the contract

test('an empty log measures nothing, and reports no rate of zero', () => {
  const r = report([]);
  assert.equal(r.unmeasured, r.metrics.length);
  assert.equal(r.attention, 0);
  for (const m of r.metrics) {
    assert.equal(m.status, 'unmeasured', m.id);
    assert.equal(m.value, null, m.id);
    assert.equal(m.display, 'not measured', m.id);
    assert.notEqual(m.advice, '');
  }
});

test('every metric names its healthy range, measured or not', () => {
  for (const events of [[], [ev('intent.declared'), ...writes(4)]]) {
    for (const m of report(events).metrics) {
      assert.notEqual(m.healthy, '', m.id);
      assert.notEqual(m.sample, '', m.id);
    }
  }
});

test('the report is reproducible: same events, same now, same answer', () => {
  const events = [
    ev('agent.registered'),
    ev('intent.declared'),
    ...writes(3),
    ev('write.blocked'),
    ev('claim.released'),
  ];
  assert.deepEqual(report(events), report([...events].reverse()));
});

test('the schema version is pinned, so a field cannot change meaning quietly', () => {
  assert.equal(HEALTH_SCHEMA_VERSION, 1);
  assert.equal(report([]).schemaVersion, 1);
});

test('the window is stated, not implied', () => {
  const r = report([]);
  assert.equal(r.now, NOW);
  assert.equal(r.window.toAt, NOW);
  assert.equal(r.window.fromAt, NOW - HEALTH_WINDOW_MS);
  assert.equal(r.window.days, 7);
});

test('events older than the window are counted in the total but not in the numbers', () => {
  const old = ev('intent.declared', { at: NOW - HEALTH_WINDOW_MS - 60_000 });
  const r = report([old, ...writes(2)]);
  assert.equal(r.events.total, 3);
  assert.equal(r.events.inWindow, 2);
  // One declaration, out of window; two writes in it.
  assert.equal(metric(r, 'declares-per-write').value, 0);
});

// --------------------------------------------------------- declares per write

test('writes with no declarations blame AVISE.md, not the agents', () => {
  const m = metric(report(writes(40)), 'declares-per-write');
  assert.equal(m.status, 'attention');
  assert.ok(m.value !== null && m.value < DECLARES_PER_WRITE_FLOOR);
  assert.match(m.advice, /AVISE\.md/);
  assert.match(m.advice, /not the referee/);
});

test('declarations with no observed write are unmeasured, not non-adoption', () => {
  const m = metric(report([ev('intent.declared')]), 'declares-per-write');
  assert.equal(m.status, 'unmeasured');
  assert.match(m.advice, /init --strict/);
});

test('one declaration covering a batch of writes is healthy', () => {
  const m = metric(report([ev('intent.declared'), ...writes(10)]), 'declares-per-write');
  assert.equal(m.status, 'ok');
  assert.equal(m.display, '0.10');
});

test('more declarations than writes is churn that holds leases against everybody', () => {
  const events = [ev('intent.declared'), ev('intent.declared'), ...writes(1)];
  const m = metric(report(events), 'declares-per-write');
  assert.equal(m.status, 'attention');
  assert.match(m.advice, /announce_done/);
});

// -------------------------------------------------------------- override rate

test('the override rate warns above the threshold and says the matrix is wrong', () => {
  const events = [
    ...writes(3, 'write.blocked'),
    ...writes(2, 'write.override'),
    ...writes(5),
  ];
  const m = metric(report(events), 'override-rate');
  assert.ok(m.value !== null && m.value > OVERRIDE_RATE_EMERGENCY);
  assert.equal(m.status, 'attention');
  assert.equal(m.display, '40%');
  assert.match(m.advice, /matrix is wrong/);
  assert.match(m.advice, /Do not answer this by removing the hooks/);
});

test('a [paths] exemption is not an override', () => {
  const events = [
    ...writes(4, 'write.blocked'),
    ev('write.override', { payload: { override: 'policy' } }),
    ev('write.override', { payload: { override: 'policy' } }),
  ];
  const m = metric(report(events), 'override-rate');
  assert.equal(m.display, '0%');
  assert.equal(m.status, 'ok');
});

test('no refusal is an absence of refusals, not a 0% override rate', () => {
  const m = metric(report(writes(6)), 'override-rate');
  assert.equal(m.status, 'unmeasured');
  assert.match(m.advice, /not a 0% override rate/);
});

// -------------------------------------------------------------- active agents

test('agents are counted once each, and humans and the system are not agents', () => {
  const events = [
    ev('intent.declared', { actor: 'agent-a' }),
    ev('claim.granted', { actor: 'agent-a' }),
    ev('intent.declared', { actor: 'agent-b' }),
    ev('conflict.resolved', { actor: 'human' }),
    ev('claim.expired', { actor: 'system' }),
  ];
  const m = metric(report(events), 'active-agents');
  assert.equal(m.value, 2);
  assert.equal(m.status, 'ok');
});

test('a log with events but none this week says so, and points at doctor', () => {
  const stale = ev('intent.declared', { at: NOW - HEALTH_WINDOW_MS - 1 });
  const m = metric(report([stale]), 'active-agents');
  assert.equal(m.status, 'attention');
  assert.equal(m.value, 0);
  assert.match(m.advice, /avise doctor/);
});

// ----------------------------------------------------- claims expired unreleased

test('leases that mostly lapse are reported as agents forgetting announce_done', () => {
  const events = [ev('claim.released'), ...Array.from({ length: 4 }, () => ev('claim.expired'))];
  const m = metric(report(events), 'claims-expired-unreleased');
  assert.ok(m.value !== null && m.value > EXPIRED_UNRELEASED_CEILING);
  assert.equal(m.status, 'attention');
  assert.match(m.advice, /announce_done/);
  assert.match(m.advice, /lease_seconds/);
});

test('one lapse among many clean releases is healthy', () => {
  const events = [...Array.from({ length: 19 }, () => ev('claim.released')), ev('claim.expired')];
  const m = metric(report(events), 'claims-expired-unreleased');
  assert.equal(m.status, 'ok');
  assert.equal(m.display, '5%');
});

// ------------------------------------------------------------------ conflicts

test('an unresolved conflict is outstanding however old it is', () => {
  const old = ev('conflict.detected', {
    at: NOW - HEALTH_WINDOW_MS - 60_000,
    payload: { conflictId: 'c-old', verdict: 'block', normKey: 'file:a.ts' },
  });
  const m = metric(report([old]), 'conflicts');
  assert.equal(m.status, 'attention');
  assert.equal(m.value, 1);
  assert.match(m.advice, /avise arbitrate/);
});

test('a conflict detected and ruled on leaves nothing outstanding', () => {
  const events = [
    ev('conflict.detected', { payload: { conflictId: 'c1', verdict: 'block', normKey: 'file:a.ts' } }),
    ev('conflict.resolved', { actor: 'human', payload: { conflictId: 'c1', resolution: 'deny' } }),
  ];
  const m = metric(report(events), 'conflicts');
  assert.equal(m.status, 'ok');
  assert.equal(m.value, 0);
  assert.equal(m.sample, '1 detected, 1 resolved');
});

test('no conflict at all is unmeasured, and says to read the declares line first', () => {
  const m = metric(report(writes(3)), 'conflicts');
  assert.equal(m.status, 'unmeasured');
  assert.match(m.advice, /declares-per-write/);
});

// ----------------------------------------------------------------- near misses

function warning(id: string, key: string, actor = 'agent-a'): HealthEvent {
  return ev('conflict.detected', {
    actor,
    payload: { conflictId: id, verdict: 'warn', normKey: key },
  });
}

test('a warning the agent backed off from counts as acted on', () => {
  const m = metric(report([warning('c1', 'file:src/pay.ts')]), 'near-misses');
  assert.equal(m.value, 1);
  assert.equal(m.status, 'ok');
  assert.equal(m.sample, '1 warning issued, 1 acted on');
});

test('a warning the agent then claimed through counts as ignored', () => {
  const events = [
    warning('c1', 'file:src/pay.ts'),
    ev('claim.granted', { payload: { scopes: ['file:src/pay.ts=MODIFY'] } }),
  ];
  const m = metric(report(events), 'near-misses');
  assert.ok(m.value !== null && m.value < NEAR_MISS_ACTED_FLOOR);
  assert.equal(m.status, 'attention');
  assert.match(m.advice, /guard --explain/);
  assert.match(m.advice, /noise/);
});

test('a claim by a different agent on the warned key is not the warned agent going ahead', () => {
  const events = [
    warning('c1', 'file:src/pay.ts', 'agent-a'),
    ev('claim.granted', { actor: 'agent-b', payload: { scopes: ['file:src/pay.ts=MODIFY'] } }),
  ];
  assert.equal(metric(report(events), 'near-misses').status, 'ok');
});

test('a claim granted before the warning does not make it ignored', () => {
  const events = [
    ev('claim.granted', { payload: { scopes: ['file:src/pay.ts=MODIFY'] } }),
    warning('c1', 'file:src/pay.ts'),
  ];
  assert.equal(metric(report(events), 'near-misses').status, 'ok');
});

test('a block is not a near miss: only warn verdicts are counted', () => {
  const events = [
    ev('conflict.detected', {
      payload: { conflictId: 'c1', verdict: 'block', normKey: 'file:a.ts' },
    }),
  ];
  assert.equal(metric(report(events), 'near-misses').status, 'unmeasured');
});

test('a malformed scope in an old log does not throw and does not clear the warning', () => {
  const events = [
    warning('c1', 'file:src/pay.ts'),
    ev('claim.granted', { payload: { scopes: ['not a scope at all', 42, null] } }),
  ];
  const m = metric(report(events), 'near-misses');
  assert.equal(m.status, 'ok');
  assert.equal(m.value, 1);
});

// ------------------------------------------------------------------- property

test('property: shares stay in 0..1, counts stay whole, and nothing throws', () => {
  const typeArb = fc.constantFrom(
    'intent.declared',
    'claim.granted',
    'claim.released',
    'claim.expired',
    'conflict.detected',
    'conflict.resolved',
    'write.allowed',
    'write.blocked',
    'write.override',
    'agent.registered',
    'scope.queried',
  );
  const eventArb = fc.record({
    at: fc.integer({ min: NOW - 2 * HEALTH_WINDOW_MS, max: NOW }),
    actor: fc.constantFrom('agent-a', 'agent-b', 'human', 'system'),
    type: typeArb,
    payload: fc.oneof(
      fc.constant(null),
      fc.record({
        conflictId: fc.constantFrom('c1', 'c2'),
        verdict: fc.constantFrom('warn', 'block'),
        normKey: fc.constantFrom('file:a.ts', 'symbol:Pay.charge'),
      }),
      fc.record({ scopes: fc.array(fc.constantFrom('file:a.ts=MODIFY', 'junk'), { maxLength: 3 }) }),
      fc.record({ override: fc.constantFrom('skip', 'policy') }),
    ),
  });

  fc.assert(
    fc.property(fc.array(eventArb, { maxLength: 60 }), (rows) => {
      const events = rows.map((r, i) => ({ ...r, seq: i + 1 }));
      const r = healthReport(events, { now: NOW });
      for (const m of r.metrics) {
        if (m.status === 'unmeasured') {
          assert.equal(m.value, null);
          continue;
        }
        assert.ok(m.value !== null);
        if (m.kind === 'share') {
          assert.ok(m.value >= 0 && m.value <= 1, `${m.id} share ${m.value}`);
        } else if (m.kind === 'rate') {
          assert.ok(Number.isFinite(m.value) && m.value >= 0, `${m.id} rate ${m.value}`);
        } else {
          assert.ok(Number.isInteger(m.value) && m.value >= 0, `${m.id} count ${m.value}`);
        }
      }
      assert.equal(
        r.attention + r.unmeasured + r.metrics.filter((m) => m.status === 'ok').length,
        r.metrics.length,
      );
    }),
    { numRuns: 200 },
  );
});
