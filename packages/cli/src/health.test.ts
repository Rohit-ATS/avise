import {
  DECLARES_PER_WRITE_FLOOR,
  EXPIRED_UNRELEASED_CEILING,
  HEALTH_WINDOW_MS,
  NEAR_MISS_ACTED_FLOOR,
  OVERRIDE_RATE_EMERGENCY,
} from '@avise/core';
import { COUNTERS, openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { health, renderHealth } from './health.js';

function ledgerIn(): { ledger: Ledger; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'avise-health-'));
  mkdirSync(join(dir, '.avise'), { recursive: true });
  const ledger = openLedger(join(dir, '.avise', 'ledger.db'));
  return {
    ledger,
    dispose: () => {
      ledger.close();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // Windows holds a handle on a just-closed SQLite file for a moment.
      }
    },
  };
}

const scope = {
  raw: 'file:src/pay.ts=MODIFY',
  kind: 'file' as const,
  key: 'src/pay.ts',
  normKey: 'file:src/pay.ts',
  operation: 'MODIFY' as const,
};

/** One agent that declares, claims, writes under the claim, and finishes. */
function compliantSession(ledger: Ledger): void {
  const agent = ledger.registerAgent({ name: 'alice', model: 'model-x' });
  const intent = ledger.createIntent({
    agentId: agent.id,
    summary: 'move payments to the new gateway',
    scopes: [scope],
  });
  ledger.grantClaims({ agentId: agent.id, intentId: intent.id, scopes: [scope] });
  for (let i = 0; i < 6; i += 1) {
    ledger.recordObservation({
      actor: agent.id,
      type: 'write.allowed',
      payload: { normKey: scope.normKey, reason: 'claimed' },
      counter: COUNTERS.writeAllowed,
    });
  }
  ledger.releaseClaims(intent.id);
}

// ------------------------------------------------------------------- the page

test('a fresh ledger measures nothing and says so', () => {
  const r = ledgerIn();
  try {
    const out = health(r.ledger, { dbPath: 'C:/repo/.avise/ledger.db' });
    assert.equal(out.code, 0);
    assert.match(out.text, /avise health/);
    assert.match(out.text, /holds no events at all/);
    assert.doesNotMatch(out.text, /\bok\b/);
    // Six metrics, each marked unmeasured.
    assert.equal((out.text.match(/^ {2}-- {3}/gm) ?? []).length, 6);
  } finally {
    r.dispose();
  }
});

test('the page names the ledger it came from and promises nothing left the machine', () => {
  const r = ledgerIn();
  try {
    const out = health(r.ledger, { dbPath: 'C:/repo/.avise/ledger.db' });
    assert.match(out.text, /Ledger: C:\/repo\/\.avise\/ledger\.db/);
    assert.match(out.text, /nothing was sent anywhere/);
    assert.match(out.text, /Last 7 days/);
  } finally {
    r.dispose();
  }
});

test('every line carries its healthy range', () => {
  const r = ledgerIn();
  try {
    compliantSession(r.ledger);
    const out = health(r.ledger);
    assert.equal((out.text.match(/healthy /g) ?? []).length, 6);
  } finally {
    r.dispose();
  }
});

test('a compliant session reads as healthy, with no remedies printed', () => {
  const r = ledgerIn();
  try {
    compliantSession(r.ledger);
    const out = health(r.ledger);
    assert.match(out.text, /Every measured number is in range|Every number is in range/);
    assert.doesNotMatch(out.text, /AVISE\.md/);
  } finally {
    r.dispose();
  }
});

test('writes with no declaration point at AVISE.md rather than at the agents', () => {
  const r = ledgerIn();
  try {
    const agent = r.ledger.registerAgent({ name: 'rogue' });
    for (let i = 0; i < 30; i += 1) {
      r.ledger.recordObservation({
        actor: agent.id,
        type: 'write.blocked',
        payload: { normKey: 'file:src/pay.ts', reason: 'unclaimed' },
        counter: COUNTERS.writeBlocked,
      });
    }
    const out = health(r.ledger);
    assert.match(out.text, /warn\s+declares per write/);
    assert.match(out.text, /AVISE\.md/);
    assert.match(out.text, /not the referee/);
    assert.match(out.text, /needs? attention/);
    // Health is a report, not a test: an unhealthy ledger still exits 0.
    assert.equal(out.code, 0);
  } finally {
    r.dispose();
  }
});

test('an unresolved conflict is reported with the command that closes it', () => {
  const r = ledgerIn();
  try {
    const alice = r.ledger.registerAgent({ name: 'alice' });
    const bob = r.ledger.registerAgent({ name: 'bob' });
    const intent = r.ledger.createIntent({
      agentId: alice.id,
      summary: 'refactor the gateway',
      scopes: [scope],
    });
    r.ledger.grantClaims({ agentId: alice.id, intentId: intent.id, scopes: [scope] });
    r.ledger.recordConflict(
      {
        verdict: 'block',
        rule: 'mutation-vs-destructive',
        reason: 'one agent is changing this file while another wants it gone',
        normKey: scope.normKey,
        incoming: { ...scope, raw: 'file:src/pay.ts=DELETE', operation: 'DELETE' },
        holder: {
          agentId: alice.id,
          agentName: alice.name,
          intentId: intent.id,
          intentSummary: 'refactor the gateway',
          scope,
          status: 'held',
          grantedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
        leaseExpired: false,
      },
      bob.id,
      null,
    );

    const out = health(r.ledger);
    assert.match(out.text, /warn\s+conflicts detected\/resolved/);
    assert.match(out.text, /1 outstanding/);
    assert.match(out.text, /avise arbitrate/);
  } finally {
    r.dispose();
  }
});

test('reading the health page appends nothing to the log', () => {
  const r = ledgerIn();
  try {
    compliantSession(r.ledger);
    const before = r.ledger.events();
    health(r.ledger);
    health(r.ledger, { json: true });
    const after = r.ledger.events();
    assert.deepEqual(after, before);
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------------------- --json

test('--json carries the values, the ranges and a schema version', () => {
  const r = ledgerIn();
  try {
    compliantSession(r.ledger);
    const out = health(r.ledger, { json: true });
    assert.equal(out.code, 0);
    const report = JSON.parse(out.text) as {
      schemaVersion: number;
      now: number;
      window: { fromAt: number; toAt: number; days: number };
      metrics: Array<{
        id: string;
        status: string;
        value: number | null;
        healthy: string;
        advice: string;
      }>;
    };
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.window.days, 7);
    assert.equal(report.window.toAt - report.window.fromAt, 7 * 24 * 60 * 60 * 1000);
    assert.deepEqual(
      report.metrics.map((m) => m.id),
      [
        'declares-per-write',
        'override-rate',
        'active-agents',
        'claims-expired-unreleased',
        'conflicts',
        'near-misses',
      ],
    );
    for (const m of report.metrics) {
      assert.notEqual(m.healthy, '');
      assert.notEqual(m.advice, '');
      if (m.status === 'unmeasured') assert.equal(m.value, null);
    }
  } finally {
    r.dispose();
  }
});

test('--json reports an unmeasured metric as null, never as zero', () => {
  const r = ledgerIn();
  try {
    const out = health(r.ledger, { json: true });
    const report = JSON.parse(out.text) as {
      metrics: Array<{ status: string; value: number | null }>;
    };
    for (const m of report.metrics) {
      assert.equal(m.status, 'unmeasured');
      assert.equal(m.value, null);
    }
  } finally {
    r.dispose();
  }
});

test('--json prints the numbers the page prints', () => {
  const r = ledgerIn();
  try {
    compliantSession(r.ledger);
    const now = Date.now();
    const json = JSON.parse(health(r.ledger, { json: true, now }).text) as {
      metrics: Array<{ label: string; display: string }>;
    };
    const page = health(r.ledger, { now }).text;
    for (const m of json.metrics) {
      assert.ok(page.includes(m.label), `page is missing ${m.label}`);
      assert.ok(page.includes(m.display), `page is missing ${m.label} = ${m.display}`);
    }
  } finally {
    r.dispose();
  }
});

// ----------------------------------------------------------------- rendering

test('a long remedy wraps under its metric instead of running off the terminal', () => {
  const r = ledgerIn();
  try {
    const agent = r.ledger.registerAgent({ name: 'rogue' });
    for (let i = 0; i < 30; i += 1) {
      r.ledger.recordObservation({
        actor: agent.id,
        type: 'write.blocked',
        payload: { normKey: 'file:src/pay.ts', reason: 'unclaimed' },
        counter: COUNTERS.writeBlocked,
      });
    }
    for (const line of health(r.ledger).text.split('\n')) {
      assert.ok(line.length <= 100, `line too long (${line.length}): ${line}`);
    }
  } finally {
    r.dispose();
  }
});

test('renderHealth is a pure function of the report', () => {
  const r = ledgerIn();
  try {
    compliantSession(r.ledger);
    const now = Date.now();
    const report = JSON.parse(health(r.ledger, { json: true, now }).text) as Parameters<
      typeof renderHealth
    >[0];
    assert.equal(renderHealth(report), renderHealth(report));
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------- the command and the doc

const BIN = join(dirname(fileURLToPath(import.meta.url)), 'bin.js');
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function run(args: string[], cwd: string): { out: string; code: number } {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, AVISE_DB: join(cwd, '.avise', 'ledger.db') },
  });
  return { out: `${result.stdout}${result.stderr}`, code: result.status ?? -1 };
}

test('avise --help lists health, and the command runs end to end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-health-bin-'));
  try {
    assert.match(run(['--help'], dir).out, /avise health \[--json\]/);

    const page = run(['health'], dir);
    assert.equal(page.code, 0);
    assert.match(page.out, /^avise health/);

    const json = run(['health', '--json'], dir);
    assert.equal(json.code, 0);
    const report = JSON.parse(json.out) as { schemaVersion: number };
    assert.equal(report.schemaVersion, 1);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // left for the OS to reap
    }
  }
});

test('docs/health.md states the same thresholds the code enforces', () => {
  const doc = readFileSync(join(REPO_ROOT, 'docs', 'health.md'), 'utf8');
  // A doc that disagrees with the constants is worse than no doc: somebody
  // argues with a threshold that is not the one running.
  assert.match(doc, new RegExp(`Healthy: ${DECLARES_PER_WRITE_FLOOR.toFixed(2)}`));
  assert.match(doc, new RegExp(`${(OVERRIDE_RATE_EMERGENCY * 100).toFixed(0)}%`));
  assert.match(doc, new RegExp(`${(EXPIRED_UNRELEASED_CEILING * 100).toFixed(0)}% of ended leases`));
  assert.match(doc, new RegExp(`${(NEAR_MISS_ACTED_FLOOR * 100).toFixed(0)}%–100%`));
  const days = HEALTH_WINDOW_MS / (24 * 60 * 60 * 1000);
  assert.ok(doc.includes(`last **${days} days**`), 'the doc does not state the window');
  // And the promise the command is built around.
  assert.match(doc, /No network\. No telemetry\./);
});

test('health refuses a relay rather than reporting on a ledger that mode has no business having', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-health-relay-'));
  try {
    const result = run(['health', '--relay', 'http://relay.internal:7391', '--token', 'x'], dir);
    assert.equal(result.code, 2);
    assert.match(result.out, /cannot be pointed at a relay/);
    assert.match(result.out, /avise dash --relay/);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // left for the OS to reap
    }
  }
});
