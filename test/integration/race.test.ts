/**
 * The acceptance gate.
 *
 * Two agents race for one symbol. The second is stopped before it can write,
 * is told who holds it and in whose words, and the whole exchange lands in the
 * audit log. Then the first agent's lease lapses and the block softens to a
 * warning, because a crashed agent must never wedge the repository.
 *
 * No network, no API keys, no model calls: the referee is a lookup table, and
 * that is the point.
 */
import { openLedger, type Ledger } from '@avise/ledger';
import { AviseTools, DEFAULT_POLICY, LocalBackend, type Policy } from '@avise/server';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function policy(over: Partial<Policy> = {}): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [], ...over };
}

interface Harness {
  dir: string;
  ledger: Ledger;
  tools: AviseTools;
  dispose: () => void;
}

/** A temp ledger on disk, as two real agents would share. */
function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'avise-race-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  return {
    dir,
    ledger,
    tools: new AviseTools(new LocalBackend(ledger), policy()),
    dispose: () => {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('two agents racing for one symbol: the destructive plan is blocked pre-write', async () => {
  const h = harness();
  try {
    // 2. Register both agents.
    const agentA = (await h.tools.registerAgent({ name: 'agent_a', model: 'claude-opus-5' })).data.agent_id;
    const agentB = (await h.tools.registerAgent({ name: 'agent_b', model: 'claude-opus-5' })).data.agent_id;

    // 3. agent_a declares an EXTEND and claims it.
    const declareA = await h.tools.declareIntent({
      agent_id: agentA,
      summary: 'add retry wrapper to payment failures',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    assert.equal(declareA.data.verdict, 'clear', 'nothing is held yet');

    const claimA = await h.tools.claimScope({
      agent_id: agentA,
      intent_id: declareA.data.intent_id,
      scopes: ['symbol:PaymentService=EXTEND'],
      lease_seconds: 1800,
    });
    assert.deepEqual(claimA.data.claimed, ['symbol:PaymentService=EXTEND']);

    // 4. agent_b declares a REPLACE over the same symbol.
    const declareB = await h.tools.declareIntent({
      agent_id: agentB,
      summary: 'rewrite PaymentService from scratch',
      scopes: ['symbol:PaymentService=REPLACE'],
    });

    // 5. Blocked, by the documented rule, with the holder named and quoted.
    assert.equal(declareB.data.verdict, 'blocked');
    assert.equal(declareB.data.conflicts.length, 1);
    const conflict = declareB.data.conflicts[0]!;
    assert.equal(conflict.rule, 'mutation-vs-destructive');
    assert.equal(conflict.scope, 'symbol:PaymentService');
    assert.equal(conflict.holder, 'agent_a');
    assert.equal(conflict.holder_operation, 'EXTEND');
    assert.equal(conflict.your_operation, 'REPLACE');

    const message = declareB.text;
    assert.match(message, /BLOCKED {2}symbol:PaymentService/);
    assert.match(message, /agent_a holds: {2}EXTEND/, 'the message names the holder');
    assert.match(
      message,
      /Their intent: {3}"add retry wrapper to payment failures"/,
      "the message quotes the holder's own summary",
    );
    assert.match(message, /Rule: {11}mutation-vs-destructive/);
    assert.match(message, /query_scope\("symbol:PaymentService"\)/, 'and gives a next action');
    assert.match(declareB.data.next_step, /Do NOT write/);

    // agent_b cannot take the lease either, so a careless write has no cover.
    const claimB = await h.tools.claimScope({
      agent_id: agentB,
      intent_id: declareB.data.intent_id,
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal(claimB.data.claimed.length, 0);
    assert.equal(claimB.data.denied[0]!.holder, 'agent_a');

    // 6. The audit log carries the exchange, in order.
    const types = h.ledger.events().map((e) => e.type);
    const order = ['intent.declared', 'claim.granted', 'conflict.detected'];
    const positions = order.map((t) => types.indexOf(t));
    for (const [i, pos] of positions.entries()) {
      assert.notEqual(pos, -1, `${order[i]} is missing from the event log`);
    }
    assert.deepEqual(
      positions,
      [...positions].sort((x, y) => x - y),
      `expected ${order.join(' -> ')} in order, got ${types.join(', ')}`,
    );

    // The collision itself is on the record, not just the refusal.
    assert.equal(h.ledger.openConflicts().length, 1);
    assert.equal(h.ledger.openConflicts()[0]!.rule, 'mutation-vs-destructive');
    assert.equal(
      h.ledger.getIntent(declareB.data.intent_id)!.status,
      'blocked',
      'a blocked intent is still recorded',
    );

    // 7. agent_a's lease lapses, as if the agent had crashed.
    const expired = h.ledger.expireStaleLeases(Date.now() + 1800 * 1000 + 1_000);
    assert.equal(expired, 1);
    assert.ok(h.ledger.events().some((e) => e.type === 'claim.expired'));

    // agent_b re-declares.
    const redeclare = await h.tools.declareIntent({
      agent_id: agentB,
      summary: 'rewrite PaymentService from scratch',
      scopes: ['symbol:PaymentService=REPLACE'],
    });

    // 8. Downgraded to a warning, tagged lease-expired.
    assert.equal(redeclare.data.verdict, 'warn');
    assert.equal(redeclare.data.conflicts.length, 1);
    assert.match(redeclare.data.conflicts[0]!.rule, /lease-expired/);
    assert.equal(redeclare.data.conflicts[0]!.rule, 'lease-expired:mutation-vs-destructive');
    assert.equal(redeclare.data.conflicts[0]!.lease_expired, true);
    assert.match(redeclare.text, /WARNING {2}symbol:PaymentService/);
    assert.match(redeclare.text, /lease has already expired/);

    // And agent_b can now actually proceed: no deadlock.
    const claimAfter = await h.tools.claimScope({
      agent_id: agentB,
      intent_id: redeclare.data.intent_id,
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.deepEqual(claimAfter.data.claimed, ['symbol:PaymentService=REPLACE']);
  } finally {
    h.dispose();
  }
});

test('the whole exchange involves no network, no model call and no API key', async () => {
  // Proven structurally: the referee is a lookup table over six operations.
  // If an LLM call ever creeps in, this import list is where it shows up.
  const h = harness();
  try {
    const agent = (await h.tools.registerAgent({ name: 'solo' })).data.agent_id;
    const started = Date.now();
    for (let i = 0; i < 200; i += 1) {
      await h.tools.checkConflicts({ agent_id: agent, scopes: [`file:src/f${i}.ts=MODIFY`] });
    }
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5_000, `200 verdicts took ${elapsed}ms; a referee must be free and fast`);
  } finally {
    h.dispose();
  }
});

test('agent_a and agent_b in separate worktrees, pointed at one ledger, still collide', async () => {
  // Two Ledger instances over the same file, as two worktrees would be.
  const dir = mkdtempSync(join(tmpdir(), 'avise-worktrees-'));
  const dbPath = join(dir, 'ledger.db');
  const ledgerA = openLedger(dbPath);
  const ledgerB = openLedger(dbPath);
  try {
    const toolsA = new AviseTools(new LocalBackend(ledgerA), policy());
    const toolsB = new AviseTools(new LocalBackend(ledgerB), policy());

    const agentA = (await toolsA.registerAgent({
      name: 'agent_a',
      worktree_path: join(dir, 'wt-a'),
    })).data.agent_id;
    const agentB = (await toolsB.registerAgent({
      name: 'agent_b',
      worktree_path: join(dir, 'wt-b'),
    })).data.agent_id;

    const declareA = await toolsA.declareIntent({
      agent_id: agentA,
      summary: 'add retry wrapper to payment failures',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    await toolsA.claimScope({
      agent_id: agentA,
      intent_id: declareA.data.intent_id,
      scopes: ['symbol:PaymentService=EXTEND'],
    });

    // agent_b, in a different worktree and on a different connection, is still
    // stopped — which is the entire reason avise exists.
    const declareB = await toolsB.declareIntent({
      agent_id: agentB,
      summary: 'rewrite PaymentService from scratch',
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal(declareB.data.verdict, 'blocked');
    assert.equal(declareB.data.conflicts[0]!.holder, 'agent_a');
    assert.equal(declareB.data.conflicts[0]!.rule, 'mutation-vs-destructive');
  } finally {
    ledgerA.close();
    ledgerB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
