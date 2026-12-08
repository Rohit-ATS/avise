# @avise/dash

A read-only visual view of an avise agent fleet, served by `avise dash`.

```
avise dash                       # the ledger for this repo, on an ephemeral port
avise dash --port 7390
avise dash --db /path/to/.avise/ledger.db
avise dash --relay http://relay.internal:7391 --token <join-token>
```

---

## The derived activity model

This is the design, not a detail of it. Everything the view is allowed to claim
is downstream of it, and it was built first.

**avise has no process view.** It never launches an agent, never holds a pipe
to one, and has no way to ask whether one is alive. What it has is an
append-only ledger of coordination events. So "what is this agent doing right
now?" is not a question that can be looked up — it has to be **derived**, or it
cannot be answered honestly at all.

[`activity.ts`](src/activity.ts) is that derivation: an agent's events in, one
of seven states out.

| state | derived from |
| --- | --- |
| `planning` | an open intent, and no claim granted for it |
| `working` | a live claim |
| `coordinating` | a `scope.queried` within `RECENT_CALL_MS` on a key another agent holds or has declared |
| `blocked` | the latest `intent.declared` carried `status: blocked`, and every `conflict.detected` it caused is still unresolved |
| `wrapping` | an `intent.done` within `WRAPPING_MS`, or a `claim.released` whose intent never reached `done` |
| `idle` | nothing for `IDLE_MS` — or nothing outstanding at all |
| `gone` | a granted lease past its own `expiresAt` with no `claim.released` and no `claim.expired` |

Three properties, and all three are load-bearing:

**It is pure.** Events in, state out, and `now` is a parameter — there is no
clock read inside it. That is not fastidiousness: it is what makes the timeline
scrub work for free. Derive over the prefix of the log up to sequence *n*, with
`now` set to that moment, and you have the fleet exactly as it stood. Scrubbing
backwards is the same function with different arguments, not a second code path
that has to be kept in agreement with the first.

**It imports nothing.** Not `@avise/core`, not the ledger, not a node built-in.
See [the constraints](#the-constraints).

**Its thresholds are named constants** — `RECENT_CALL_MS`, `IDLE_MS`,
`WRAPPING_MS`, `EXPIRY_GRACE_MS` — documented at their definitions, and the only
tunable part. No comparison site holds a number.

### Precedence is part of the contract

Several definitions overlap on purpose. A blocked agent that has gone quiet
satisfies both `blocked` and `idle`; an agent holding a lapsed lease satisfies
both `gone` and `working`. The `ACTIVITY_STATES` array **is** the precedence,
and the tie is broken by asking which state a person needs to see:

```
gone → blocked → wrapping → idle → coordinating → working → planning
```

- `gone` outranks everything, `idle` included: "quiet" is a much weaker claim
  than "quiet, and holding your file".
- `blocked` outranks `idle` because a refused agent that then went quiet is
  still waiting on somebody, and reporting it as merely idle would hide the one
  thing in this view that needs an action.
- `idle` outranks the three active states, or an agent holding a claim and
  silent for an hour would report as `working` forever — the single most
  misleading thing this view could say.
- The "no calls in the last 60s" clause of `working` is expressed as
  `coordinating` outranking it, rather than as a second condition, so the two
  cannot disagree.

[`activity.test.ts`](src/activity.test.ts) is a table: every state reached by
its own definition, every overlapping pair pinned, and every threshold asserted
on **both** sides of its boundary.

### `coordinating` is not reachable yet — and that is honest

`scope.queried` is in the ledger's event vocabulary and `core`'s replay renders
it, but nothing in the shipped tools appends it: `query_scope` is documented as
recording nothing, and a read that quietly started writing an audit row would
break that promise. So `coordinating` is defined, tested and currently
unreachable against a live ledger.

That is written here rather than worked around, because the alternatives were
worse: inferring coordination from something else would be a guess the view
presented as a fact.

---

## Scale honesty: why there are no rooms

The first design had **rooms** — the repo's top-level directories drawn as
boxes, with agents standing in the one holding the scope they had claimed.
Before committing days to it, the visual was prototyped against
[fixture data](src/fixtures.ts) at the scale real repositories actually run at,
under a rule agreed in advance: *if it does not read well at small scale, ship
the timeline and drop the rooms.*

| fixture | agents | claims | rooms drawn | canvas that is a card |
| --- | --- | --- | --- | --- |
| `twoAgentsThreeClaims` — **the design target** | 2 | 3 | **1** | **14 %** |
| `oneConflict` | 3 | 3 | 1 | 14 % |
| `eightAgents` — *not* the target | 8 | 6 | 5 | 43 % |

Two agents and three claims produced **one** room: 320×156 px of content in an
808×420 px viewport. And the reason is structural rather than a matter of
tuning — in a monorepo every path's first segment is `packages`, so "top-level
region" collapses to a single box containing a list. A worse version of what
`avise status` already prints, with animation.

The rule fired, so the rooms are gone. What shipped instead:

- **the timeline as the main panel** — legible with one event in it, which an
  office full of agents is not;
- **a fleet strip** — one card per agent, with its derived state, held scopes,
  lease rings and conflict marks. Every agent appears, holding something or
  not, because a blocked agent holds nothing *by definition* and is the one most
  likely to need a person.

What survived from `rooms.ts` is [`visual.ts`](src/visual.ts) — colour, lease
geometry, labels — because none of it was ever about rooms. The fixtures stayed:
they are the evidence, and they are what the render tests run against.

The temptation at the time was to redefine a room as a depth-2 path so that
`packages/core` and `packages/cli` became separate rooms. That is tuning the
grouping until the office is worth having, which is exactly what agreeing the
rule beforehand was meant to prevent.

---

## The overlays

In priority order, which is the order they are drawn and the order they matter:

1. **Conflicts** — red, at the *exact* scope where two agents collide, never at
   the directory. "Somewhere in `packages/core`" is not something anyone can act
   on.
2. **Leases** — countdown rings that fade in proportion to what is left, so a
   stale claim stops drawing the eye the way a healthy one does. A claim whose
   grant event carried no `expiresAt` draws **no ring**, rather than a full one:
   an invented full ring on an unrecorded lease would say "freshly claimed,
   plenty of time" about a claim nobody measured.
3. **Needs Attention** — the queue of unresolved blocked collisions, cycled with
   the arrow keys, each with an **Arbitrate** action. See below.
4. **Timeline** — the append-only log, scrubbable backwards, click an event to
   see the fleet as it stood at that moment.

Colour says **which** agent; shape says **what** it is doing. The two channels
are kept strictly separate so every state stays distinguishable in monochrome —
a view whose only channel is hue misleads anyone who cannot tell two of them
apart. Animation is suppressed under `prefers-reduced-motion`.

### Needs Attention is the utility justification

A picture of agents moving between rooms is a screensaver. The question a fleet
view has to answer is **"who resolves it?"**, and for one class of event the
honest answer is: a human, and nobody else. Two agents want the same scope, the
referee refused the second, and no amount of agent politeness settles whose work
takes priority.

avise already had the tool for the ruling — `avise arbitrate` — and nowhere to
notice that a ruling was owed. The queue is `block` before `warn`, then oldest
first: a collision sitting for an hour is the one costing somebody time.

Each entry shows **both agents' own words** for what they were trying to do,
because a human choosing between two plans has to be able to read both. It also
flags when the *holder* is `gone` — because the usual advice, "wait for the
holder to finish", is wrong when the holder is not coming back.

The panel says, at the point of decision, that a ruling **does not move the
lease**. avise never takes a lease from a running agent, and a person who clicks
*Allow* expecting the scope to change hands has been misled by a button.

---

## The constraints

**Read-only, with exactly one exception.** Arbitration, and it goes through
`arbitrate()` from `@avise/cli` — the same function behind `avise arbitrate`.
There is no second path into the ledger: this package has no ledger handle, no
SQL, and can do nothing a terminal cannot.

**Zero imports between `packages/dash` and `packages/core`, in either
direction.** The view must never sit in the referee's path. This is held in the
strongest available form: **`@avise/dash` has no dependencies at all** — no
`dependencies` key in its `package.json`, and no `@avise/*` specifier anywhere
in its sources or its build. The transitive route is the one that would have
snuck in (importing `@avise/server` for one type pulls `core` behind it), so the
test checks every avise package rather than `core` alone, and checks the sources
as well as `dist`. `scripts/check-core-purity.mjs` passes untouched.

**No new runtime dependencies.** `node:http`, `node:fs/promises`, `node:path`
and `node:url` in [`serve.ts`](src/serve.ts) are the entire import list outside
this package's own files.

**An empty ledger renders an empty state that says what to type** — not a blank
screen. A first run hits that screen every single time, so it is the most-read
thing here.

### How the browser runs the same code as the tests

No framework, no build step, no bundler, no CDN, no npm. The browser loads one
HTML document and four ES modules, and all four are `tsc`'s output for files in
this package, served straight from `dist/`:

```
GET /                 the page, with its stylesheet inside it
GET /dash/activity.js  ┐
GET /dash/visual.js    ├ zero imports, so tsc's output is already valid in a browser
GET /dash/attention.js ┘
GET /dash/page.js     imports only its three siblings
```

The lazy alternative was to write the derived model twice — once in TypeScript
for the tests, once in a `<script>` for the page — and then spend the rest of the
project keeping two copies of seven states in step. Serving the compiled module
means the code the browser runs is **byte-for-byte** the code the tests run, and
`serve.test.ts` asserts exactly that.

Those four names are an allow-list, not a sanitiser: they are the only files
this server will ever read from disk.

### The seams

`packages/dash` is handed everything it needs:

- **`DashSource`** ([`serve.ts`](src/serve.ts)) — `read(sinceSeq)` and an
  optional `arbitrate`. `@avise/cli` implements it. That the one write is
  *optional on the interface* is what makes the relay case honest rather than
  broken.
- **`LedgerBackend.events(sinceSeq)`** — one read added to the existing seam, so
  the view works against `LocalBackend` **and** `RemoteBackend` unchanged. The
  cross-machine team view is not a second feature; it is the same code with a
  different backend. Held to identical behaviour by `runEventsSuite` in
  `tools.shared.ts`.
- **the timeline** — `core`'s `buildTimeline`, computed by the CLI and passed
  across. There is one replay implementation in this tree and it is not in this
  package.

Everything else — held scopes, open conflicts, blocked intents — is **derived**
from the event log rather than read, which is why only one method was added to
the seam.

### Polling

`GET /v1/events?since=<seq>`, every two seconds, redrawing every second in
between so lease rings move rather than jump. No websockets: every event already
carries a monotonic `seq`, so the cursor is the entire protocol state, it lives
in the tab, and a reload starts from zero and catches up.

A sequence, not a timestamp — sequences are assigned by whoever holds the ledger
and cannot run backwards, which is what makes the cursor safe across two
machines with skewed clocks. For the same reason the page's `now` is the
server's instant plus however long ago it arrived, never `Date.now()`: the
clock belongs to whoever holds the ledger.

A failed poll never blanks the page. What is drawn is still true — it is just no
longer current, and the header says so.

### Security

The dash binds `127.0.0.1` by default and **has no authentication of its own**.
Binding it elsewhere publishes every scope name, intent summary, decision and
the whole event log to anyone who can reach the port, so `--host` prints the
same warning `avise-server --http` does, plus that one. File contents, diffs and
source code are never in the ledger and so are never shown.

Against a relay, nothing is written and no ledger file is opened — this process
holds no ledger at all, exactly as `avise mcp --relay` does. An unreachable
relay makes the read **fail** rather than report an empty, happy fleet: a
referee that could not be consulted has approved nothing.

---

## Layout

| file | what it is |
| --- | --- |
| [`activity.ts`](src/activity.ts) | the derived activity model. Pure, imports nothing |
| [`visual.ts`](src/visual.ts) | colour per agent, lease geometry, scope labels. Pure |
| [`attention.ts`](src/attention.ts) | the unresolved-blocked queue. Pure |
| [`view.ts`](src/view.ts) | the HTML shell and the stylesheet |
| [`page.ts`](src/page.ts) | the browser entry. Owns no model |
| [`serve.ts`](src/serve.ts) | four routes and the `DashSource` seam |
| [`fixtures.ts`](src/fixtures.ts) | the scale evidence, and the render tests' input |
