/**
 * The dash server and the page it serves.
 *
 * Driven through `DashSource` from fixtures, with no ledger anywhere — which
 * is the seam earning its keep: the view is testable without SQLite, without
 * a relay, and without `@avise/core`.
 */
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deriveFleet, type DashEvent } from './activity.js';
import { buildAttention } from './attention.js';
import { FIXTURE_NOW, emptyLedger, oneConflict, twoAgentsThreeClaims } from './fixtures.js';
import {
  listenDash,
  type DashArbitration,
  type DashHandle,
  type DashRead,
  type DashSource,
} from './serve.js';

const DIST = fileURLToPath(new URL('.', import.meta.url));
const SRC = join(DIST, '..', 'src');

// ------------------------------------------------------------------ a source

/**
 * A `DashSource` over a fixture log.
 *
 * The entries are deliberately crude: in production they come from `core`'s
 * replay reducer, and reproducing that here would be the second
 * implementation this package exists to avoid. What is being tested is the
 * server and the page, not the headlines.
 */
function fixtureSource(
  events: readonly DashEvent[],
  arbitrate?: DashSource['arbitrate'],
): DashSource {
  const source: DashSource = {
    read(sinceSeq: number): Promise<DashRead> {
      const fresh = events.filter((e) => e.seq > sinceSeq);
      return Promise.resolve({
        now: FIXTURE_NOW,
        seq: events[events.length - 1]?.seq ?? 0,
        events: fresh,
        entries: fresh.map((e) => ({
          seq: e.seq,
          at: e.at,
          actor: e.actor,
          actorName: e.actor,
          headline: e.type,
          type: e.type,
          sinceMs: null,
        })),
        gaps: [],
        writesInstrumented: false,
      });
    },
  };
  if (arbitrate !== undefined) return { ...source, arbitrate };
  return source;
}

const handles: DashHandle[] = [];

async function serve(source: DashSource, label = '/tmp/.avise/ledger.db'): Promise<string> {
  const handle = await listenDash({ source, label, port: 0, distDir: DIST });
  handles.push(handle);
  return handle.url;
}

after(async () => {
  for (const handle of handles) await handle.close();
});

// --------------------------------------------------------------- the routes

test('GET / serves one self-contained HTML page', async () => {
  const url = await serve(fixtureSource(twoAgentsThreeClaims()));
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/html/);
  const html = await res.text();

  assert.match(html, /^<!DOCTYPE html>/);
  // The stylesheet is inside the document: no second request for CSS, and
  // nothing to go missing when the page is opened from a stale tab.
  assert.match(html, /<style>/);
  // No framework, no CDN, no bundle. The only script is this package's own.
  assert.doesNotMatch(html, /https?:\/\//);
  const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(scripts, ['/dash/page.js']);
});

test('GET / names the ledger it is showing, so two dashes cannot be confused', async () => {
  const url = await serve(fixtureSource(twoAgentsThreeClaims()), 'http://relay.internal:7391');
  const html = await (await fetch(url)).text();
  assert.match(html, /http:\/\/relay\.internal:7391/);
});

test('the page is served the same compiled modules the tests import', async () => {
  const url = await serve(fixtureSource(twoAgentsThreeClaims()));
  for (const name of ['activity.js', 'visual.js', 'attention.js', 'page.js']) {
    const res = await fetch(`${url}/dash/${name}`);
    assert.equal(res.status, 200, `${name} should be served`);
    assert.match(res.headers.get('content-type') ?? '', /text\/javascript/);
    const served = await res.text();
    const onDisk = await readFile(join(DIST, name), 'utf8');
    // Byte-for-byte. This is the assertion that there is one implementation
    // of the derived model and not two: the browser runs this file.
    assert.equal(served, onDisk, `${name} must be served verbatim from dist`);
  }
});

test('the three model modules are valid browser ESM: they import nothing', async () => {
  // A module with no imports needs no resolver, which is the whole reason the
  // page can run `tsc`'s output without a bundler. If one of these ever grows
  // an import, the page breaks in a browser while every Node test still
  // passes — so it is asserted here rather than discovered there.
  for (const name of ['activity.js', 'visual.js', 'attention.js']) {
    const text = await readFile(join(DIST, name), 'utf8');
    assert.doesNotMatch(text, /^\s*import\s/m, `${name} must import nothing`);
    assert.doesNotMatch(text, /\brequire\s*\(/, `${name} must not use require`);
  }
  // `page.js` may import, but only its three siblings.
  const page = await readFile(join(DIST, 'page.js'), 'utf8');
  const specs = [...page.matchAll(/^\s*import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual(
    [...new Set(specs)].sort(),
    ['./activity.js', './attention.js', './visual.js'],
  );
});

test('only the four named modules are served, and nothing else from disk', async () => {
  const url = await serve(fixtureSource(twoAgentsThreeClaims()));
  for (const path of [
    '/dash/serve.js',
    '/dash/index.js',
    '/dash/fixtures.js',
    '/dash/../package.json',
    '/dash/..%2Fpackage.json',
    '/dash/%2e%2e/package.json',
    '/dash/nothing.js',
  ]) {
    const res = await fetch(`${url}${path}`, { redirect: 'manual' });
    assert.ok(
      res.status === 404 || res.status === 400,
      `${path} must not be served (got ${res.status})`,
    );
  }
});

test('GET /v1/events deltas by seq, and every response carries the next cursor', async () => {
  const events = twoAgentsThreeClaims();
  const url = await serve(fixtureSource(events));

  const first = (await (await fetch(`${url}/v1/events?since=0`)).json()) as DashRead;
  assert.equal(first.events.length, events.length);
  assert.equal(first.seq, events[events.length - 1]!.seq);

  // The cursor is the whole protocol state. Polling from it returns nothing,
  // which is what makes this a delta endpoint rather than a full re-read.
  const second = (await (await fetch(`${url}/v1/events?since=${first.seq}`)).json()) as DashRead;
  assert.deepEqual(second.events, []);
  assert.equal(second.seq, first.seq);

  // A nonsense cursor reads from the start rather than erroring: a stale tab
  // asking a restarted dash for sequence 900 should recover, not break.
  const junk = (await (await fetch(`${url}/v1/events?since=nonsense`)).json()) as DashRead;
  assert.equal(junk.events.length, events.length);
});

test('an unknown route is a 404, not a surprise', async () => {
  const url = await serve(fixtureSource(emptyLedger()));
  assert.equal((await fetch(`${url}/v1/claims`)).status, 404);
  assert.equal((await fetch(`${url}/admin`)).status, 404);
});

// ---------------------------------------------------------- the empty ledger

test('an empty ledger renders an empty state that says how to get an agent to declare', async () => {
  const url = await serve(fixtureSource(emptyLedger()));

  const read = (await (await fetch(`${url}/v1/events?since=0`)).json()) as DashRead;
  assert.deepEqual(read.events, []);
  assert.equal(read.seq, 0);

  // The page must contain the instructions itself, not fetch them: the empty
  // state is the most-read screen the dash has, and a blank screen that
  // happens to be correct is still a failure.
  const page = await readFile(join(DIST, 'page.js'), 'utf8');
  assert.match(page, /This ledger is empty/);
  assert.match(page, /avise init/);
  assert.match(page, /register_agent/);
  assert.match(page, /declare_intent/);
  // And it must say what the dash will do next, so nobody reloads at it.
  assert.match(page, /polls/);

  // Nothing derived from an empty log throws or invents an agent.
  const fleet = deriveFleet([], { now: FIXTURE_NOW });
  assert.deepEqual(fleet.agents, []);
  assert.deepEqual(
    buildAttention({ now: FIXTURE_NOW, agents: [], conflicts: [], intents: [] }),
    [],
  );
});

// ------------------------------------------------------------- one conflict

test('a render with one conflict puts it in the queue, at the exact scope, with both sides', async () => {
  const events = oneConflict();
  const url = await serve(fixtureSource(events));
  const read = (await (await fetch(`${url}/v1/events?since=0`)).json()) as DashRead;

  const fleet = deriveFleet(read.events, { now: FIXTURE_NOW });
  const queue = buildAttention({
    now: FIXTURE_NOW,
    agents: fleet.agents,
    conflicts: fleet.conflicts,
    intents: fleet.intents,
  });

  assert.equal(queue.length, 1);
  const item = queue[0]!;
  assert.equal(item.verdict, 'block');
  // The exact scope, not the room or the file's directory: "somewhere in
  // packages/core" is not something a person can act on.
  assert.equal(item.normKey, 'file:packages/core/src/evaluate.ts');
  assert.equal(item.rule, 'mutation-vs-destructive');

  // Both agents, in their own words. This is what makes the ruling possible:
  // a human deciding between two plans has to be able to read both.
  assert.equal(item.incomingAgent, 'rewriter');
  assert.match(item.incomingSummary, /precomputed table/);
  assert.equal(item.holderAgent, 'implementer');
  assert.match(item.holderSummary ?? '', /idempotency keys/);
  assert.equal(item.holderIsGone, false);
  assert.ok(item.waitingMs > 0, 'it should say how long it has been waiting');

  // The refused agent reads as blocked, and holds nothing.
  const rewriter = fleet.agents.find((a) => a.agentId === 'ag_rewr')!;
  assert.equal(rewriter.state, 'blocked');
  assert.deepEqual(rewriter.heldKeys, []);
});

// ------------------------------------------------------------- arbitration

test('arbitration is the only write, and it goes to the injected tool', async () => {
  const calls: Array<{ conflictId: string; decision: string; note: string }> = [];
  const url = await serve(
    fixtureSource(oneConflict(), (input) => {
      calls.push(input);
      return Promise.resolve({ ok: true, text: `DENIED  ${input.conflictId} is closed.` });
    }),
  );

  const res = await fetch(`${url}/v1/arbitrate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conflictId: 'cf_eval', decision: 'deny', note: 'the holder was first' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as DashArbitration;
  assert.equal(body.ok, true);
  // The CLI's own words are passed through rather than reworded, so the page
  // and the terminal cannot disagree about what happened.
  assert.match(body.text, /cf_eval is closed/);
  assert.deepEqual(calls, [
    { conflictId: 'cf_eval', decision: 'deny', note: 'the holder was first' },
  ]);
});

test('arbitration refuses a bad request rather than guessing a ruling', async () => {
  const url = await serve(fixtureSource(oneConflict(), () => {
    throw new Error('must not be called');
  }));

  for (const body of [
    JSON.stringify({ decision: 'allow' }),
    JSON.stringify({ conflictId: 'cf_eval' }),
    JSON.stringify({ conflictId: 'cf_eval', decision: 'maybe' }),
    JSON.stringify({ conflictId: '   ', decision: 'allow' }),
    'not json at all',
  ]) {
    const res = await fetch(`${url}/v1/arbitrate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(res.status, 400, `should refuse: ${body}`);
  }
});

test('GET on the arbitrate route is refused: the one write is a POST', async () => {
  const url = await serve(fixtureSource(oneConflict(), () => {
    throw new Error('must not be called');
  }));
  const res = await fetch(`${url}/v1/arbitrate`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
});

test('without an arbitrate function the dash says so and offers the command instead', async () => {
  // This is the relay case. Conflict resolution is not on the LedgerBackend
  // seam, so a relay-backed dash cannot rule — and must not pretend to.
  const url = await serve(fixtureSource(oneConflict()), 'http://relay.internal:7391');

  const html = await (await fetch(url)).text();
  assert.match(html, /Arbitration is not available from a relay-backed dash/);
  assert.match(html, /"canArbitrate":false/);

  const res = await fetch(`${url}/v1/arbitrate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conflictId: 'cf_eval', decision: 'allow' }),
  });
  assert.equal(res.status, 501);
  assert.match(((await res.json()) as DashArbitration).text, /not available/);
});

// ---------------------------------------------------------------- the rules

test('no dash module imports @avise/core — in either the sources or the build', async () => {
  // Constraint: zero imports from packages/dash into packages/core, and none
  // the other way. The view must never sit in the referee's path.
  //
  // Checked against the SOURCES as well as `dist`, and for every avise
  // package rather than `core` alone, because the transitive route is the one
  // that would sneak in: importing `@avise/server` for one type pulls `core`
  // behind it, and the constraint would be broken by a line that does not
  // mention `core` at all.
  const offenders: string[] = [];
  for (const dir of [SRC, DIST]) {
    for (const name of await readdir(dir)) {
      if (!name.endsWith('.ts') && !name.endsWith('.js')) continue;
      if (name.endsWith('.d.ts')) continue;
      const text = await readFile(join(dir, name), 'utf8');
      for (const m of text.matchAll(/['"](@avise\/[^'"]+)['"]/g)) {
        offenders.push(`${name}: ${m[1]}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `packages/dash must not import any avise package:\n${offenders.join('\n')}`);
});

test('the package declares no dependencies at all', async () => {
  // The strongest form of the constraint, and the reason it will keep
  // holding: there is nothing to import. A `dependencies` entry here is the
  // first step back towards the view sitting in the referee's path.
  const manifest = JSON.parse(
    await readFile(join(DIST, '..', 'package.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal(manifest['dependencies'], undefined);
  assert.equal(manifest['peerDependencies'], undefined);
  assert.equal(manifest['optionalDependencies'], undefined);
});

test('the server reads nothing but its own four modules from disk', async () => {
  // A second, structural check on the same property the route test covers by
  // request: the only `readFile` in this package is the module route's, and
  // the only path it can build is `join(distDir, <one of four names>)`.
  const text = await readFile(join(SRC, 'serve.ts'), 'utf8');
  const reads = [...text.matchAll(/readFile\(([^)]*)\)/g)].map((m) => m[1]?.trim());
  assert.deepEqual(reads, ['join(distDir, name']);
  assert.match(text, /SERVED_MODULES\.has\(name\)/);
});
