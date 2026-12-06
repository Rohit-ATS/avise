import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from './evaluate.js';
import { formatConflict } from './format.js';
import { parseScope } from './scope.js';
import type { HeldScope } from './types.js';

const NOW = 1_700_000_000_000;

function held(raw: string, over: Partial<HeldScope> = {}): HeldScope {
  return {
    claimId: 'claim-1',
    agentId: 'agent-a-id',
    agentName: 'agent_a',
    intentId: 'intent-1',
    intentSummary: 'add retry wrapper to payment failures',
    scope: parseScope(raw),
    status: 'held',
    grantedAt: NOW - 12 * 60_000,
    expiresAt: NOW + 18 * 60_000,
    ...over,
  };
}

test('evaluate returns ok with no conflicts when nothing overlaps', () => {
  const r = evaluate([parseScope('file:b.ts=MODIFY')], [held('file:a.ts=MODIFY')], {
    now: NOW,
  });
  assert.equal(r.verdict, 'ok');
  assert.equal(r.conflicts.length, 0);
});

test('evaluate blocks REPLACE over a held EXTEND and reports the rule', () => {
  const r = evaluate(
    [parseScope('symbol:PaymentService=REPLACE')],
    [held('symbol:PaymentService=EXTEND')],
    { now: NOW },
  );
  assert.equal(r.verdict, 'block');
  assert.equal(r.conflicts.length, 1);
  const c = r.conflicts[0]!;
  assert.equal(c.rule, 'mutation-vs-destructive');
  assert.equal(c.normKey, 'symbol:PaymentService');
  assert.equal(c.holder.agentName, 'agent_a');
  assert.equal(c.leaseExpired, false);
});

test('evaluate never conflicts an agent with its own held scopes', () => {
  const r = evaluate(
    [parseScope('symbol:PaymentService=REPLACE')],
    [held('symbol:PaymentService=EXTEND')],
    { now: NOW, selfAgentId: 'agent-a-id' },
  );
  assert.equal(r.verdict, 'ok');
});

test('evaluate ignores released claims', () => {
  const r = evaluate(
    [parseScope('symbol:PaymentService=REPLACE')],
    [held('symbol:PaymentService=EXTEND', { status: 'released' })],
    { now: NOW },
  );
  assert.equal(r.verdict, 'ok');
});

test('an expired lease downgrades a block to warn and tags the rule', () => {
  const r = evaluate(
    [parseScope('symbol:PaymentService=REPLACE')],
    [
      held('symbol:PaymentService=EXTEND', {
        status: 'expired',
        expiresAt: NOW - 60_000,
      }),
    ],
    { now: NOW },
  );
  assert.equal(r.verdict, 'warn');
  const c = r.conflicts[0]!;
  assert.equal(c.verdict, 'warn');
  assert.match(c.rule, /lease-expired/);
  assert.equal(c.rule, 'lease-expired:mutation-vs-destructive');
  assert.equal(c.leaseExpired, true);
});

test('a lease past its expiry downgrades even while still marked held', () => {
  const r = evaluate(
    [parseScope('symbol:PaymentService=REPLACE')],
    [held('symbol:PaymentService=EXTEND', { expiresAt: NOW - 1 })],
    { now: NOW },
  );
  assert.equal(r.verdict, 'warn');
  assert.equal(r.conflicts[0]!.leaseExpired, true);
});

test('policy overrides downgrade a verdict but can never raise one', () => {
  const noisy = evaluate(
    [parseScope('file:package-lock.json=REPLACE')],
    [held('file:package-lock.json=MODIFY')],
    { now: NOW, overrides: { 'file:package-lock.json': 'warn' } },
  );
  assert.equal(noisy.verdict, 'warn');

  const silenced = evaluate(
    [parseScope('file:package-lock.json=REPLACE')],
    [held('file:package-lock.json=MODIFY')],
    { now: NOW, overrides: { 'file:package-lock.json': 'ok' } },
  );
  assert.equal(silenced.verdict, 'ok');
  assert.equal(silenced.conflicts.length, 0);

  const raised = evaluate([parseScope('file:x=EXTEND')], [held('file:x=EXTEND')], {
    now: NOW,
    overrides: { 'file:x': 'block' },
  });
  assert.equal(raised.verdict, 'warn', 'an override must not escalate a verdict');
});

test('evaluate sorts the most severe conflict first', () => {
  const r = evaluate(
    [parseScope('file:a.ts=EXTEND'), parseScope('file:b.ts=MODIFY')],
    [
      held('file:a.ts=EXTEND', { agentId: 'x', intentId: 'ix' }),
      held('file:b.ts=MODIFY', { agentId: 'y', intentId: 'iy' }),
    ],
    { now: NOW },
  );
  assert.equal(r.verdict, 'block');
  assert.equal(r.conflicts[0]!.verdict, 'block');
  assert.equal(r.conflicts[1]!.verdict, 'warn');
});

test('the blocked message matches the documented format byte for byte', () => {
  const r = evaluate(
    [parseScope('symbol:PaymentService=REPLACE')],
    [held('symbol:PaymentService=EXTEND')],
    { now: NOW },
  );
  const expected = [
    'BLOCKED  symbol:PaymentService',
    '',
    '  You declared:   REPLACE',
    '  agent_a holds:  EXTEND  (claimed 12m ago, lease expires in 18m)',
    '  Their intent:   "add retry wrapper to payment failures"',
    '  Rule:           mutation-vs-destructive',
    '',
    '  A REPLACE would discard work already in progress on the same target.',
    '',
    '  Options:',
    '    1. query_scope("symbol:PaymentService") to see their full plan',
    '    2. Narrow your scope so it does not overlap',
    '    3. Wait for their lease to expire, then re-declare',
  ].join('\n');
  assert.equal(formatConflict(r.conflicts[0]!, NOW), expected);
});
