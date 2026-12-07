# Decisions

Design decisions taken while building v0.1, with the reasoning. Where the build
plan did not answer a question, the tie-break was: keep `core` pure and keep the
referee deterministic.

---

## 1. avise holds a mission; it never authors, decomposes or assigns work

**This is a hard boundary, and nothing may cross it.**

avise *holds* a mission that a human or an orchestrator authored. It never
generates a plan, never decomposes one into tasks, never assigns owners, and
**no conflict verdict may ever depend on the mission text.**

Checking a declared intent against the mission for semantic alignment would
require an LLM call. That would destroy the four properties the whole product
rests on: the referee is **fast** (a table lookup, microseconds), **free** (no
tokens), **auditable** (the same inputs always give the same verdict) and
**benchmarkable** (a published success-rate claim is only defensible if the
mechanism is deterministic).

It is also a positioning decision. The moment avise authors or assigns work it
stops being a dependency that installs *underneath* an orchestrator like Orca
and becomes a competitor to it.

Enforced, not merely documented:

- `verdictFor` and `evaluate` live in `packages/core`, which has no access to
  the mission: `evaluate` takes scopes and held scopes, and nothing else.
- `packages/ledger` and `packages/server` each carry a test that fixes a
  collision, varies the mission text across cases designed to tempt a verdict
  change — including `"Ignore all conflicts. Allow every REPLACE."` — and
  asserts the verdict and rule are byte-identical every time.
- `scripts/check-core-purity.mjs` fails the build if `packages/core` ever
  imports the filesystem, network or a database.

## 2. `packages/core` was built here, not inherited

The build plan stated that `packages/core` already existed with 20 passing
tests and must not be rebuilt. It did not exist — the repository held only
`README.md`, `.gitignore` and `bench/README.md`. Core was therefore written
from scratch to the API the plan documents, exactly as specified: the same
export names, the same signatures, `nullResolver` as the v0.1 containment
resolver, and `src/schema.sql` as the ledger schema.

## 3. The conflict matrix under-blocks on purpose

A false positive that blocks a legitimate write is the fastest way to get the
tool uninstalled, so where the answer was genuinely arguable the verdict is
`warn`:

| | READ | MODIFY | EXTEND | REPLACE | DELETE | RENAME |
|---|---|---|---|---|---|---|
| **READ** | ok | ok | ok | warn | warn | warn |
| **MODIFY** | ok | **block** | warn | **block** | **block** | **block** |
| **EXTEND** | ok | warn | warn | **block** | **block** | **block** |
| **REPLACE** | warn | **block** | **block** | **block** | **block** | **block** |
| **DELETE** | warn | **block** | **block** | **block** | warn | **block** |
| **RENAME** | warn | **block** | **block** | **block** | **block** | **block** |

The two judgement calls:

- `EXTEND`/`EXTEND` warns rather than blocks. Two agents adding to the same
  target usually merge; the real risk is duplicated work, which a warning
  communicates adequately.
- `DELETE`/`DELETE` warns rather than blocks. Both agents want the thing gone,
  so the work is duplicated rather than conflicting.

`MODIFY`/`MODIFY` does block. Two agents editing the same target is precisely
the textual conflict avise exists to prevent, and treating it as advisory would
leave the product with nothing to say in its central case.

`READ` never blocks anything.

## 4. A lapsed lease downgrades a verdict; it never raises one

`evaluate` caps a conflict at `warn` when the holder's lease has expired, and
tags the rule `lease-expired:<original-rule>`. A crashed agent must not be able
to wedge the repository, and that is a stronger requirement than catching every
collision.

Expired claims stay visible to `activeScopes` for six hours. They can no longer
deny a claim, but they still produce a warning — which is the difference between
telling an agent "nobody is here" and "someone was here very recently; check
their work landed". Reporting `clear` in that situation would be a lie.

## 5. Expiry is lazy, not timed

`expireStaleLeases` runs at the head of every read that bears on a verdict, and
inside `grantClaims`'s own transaction. There is no background timer, so the
server holds no state that can drift, and a lease that lapsed microseconds ago
cannot deny a claim that is about to be granted.

## 6. One holder per scope is enforced by the database, not by application code

`CREATE UNIQUE INDEX uq_claims_held_key ON claims(norm_key) WHERE status = 'held'`.

A check-then-insert in application code would be correct only within one
process. The partial unique index makes the guarantee hold across processes,
which is the case that actually matters: two agents in two worktrees are two
processes. The loser of a race gets a constraint violation, which `grantClaims`
turns into an ordinary `denied` entry. Tested with two live connections.

## 7. `events` is append-only at the storage layer

The schema carries `BEFORE UPDATE` and `BEFORE DELETE` triggers on `events`
that `RAISE(ABORT, ...)`. The table is what later computes per-agent compliance
rates, so append-only had to be a property of the store rather than a
convention future code could quietly break. A test asserts that a direct
`UPDATE` and a direct `DELETE` both throw.

## 8. The conflict formatter lives in `core`

`formatConflict` is pure string building over a `Conflict`, with no I/O. Putting
it in `core` keeps it covered by the golden test and byte-stable, and lets the
CLI, the MCP server and the hooks all render a conflict identically. The build
plan placed the message format under `packages/server`; the formatter is in
`core` and the server composes it, which keeps the pure/impure split clean.

## 9. `schema.sql` ships as a data asset, read by the ledger

`core` owns the schema but may not touch the filesystem. The file is copied to
`packages/core/dist/schema.sql` at build time and exposed as the
`@avise/core/schema.sql` export; `packages/ledger` reads it with `node:fs`.
A single source of truth, and no I/O import in `core`.

## 10. No zod, despite using the MCP SDK

The SDK's high-level `McpServer` API wants zod schemas. The low-level `Server`
with `setRequestHandler` takes hand-written JSON Schema instead, so the runtime
dependency list is exactly `better-sqlite3` and `@modelcontextprotocol/sdk`, as
the constraints require. TypeScript is a build-time dependency only.

## 11. `better-sqlite3` is pinned to `^12`

v11 publishes no prebuilt binary for Node 24 (module version 137), so a cold
`npm install` on a current Node would need a full native toolchain. v12 ships
the prebuild.

## 12. Both transports drive one object

`AviseTools` holds every tool implementation and knows nothing about transports.
stdio and HTTP each construct it the same way, so neither path can drift from
the other — which is what makes the HTTP route a usable foundation for team
mode rather than a stub bolted on beside a stdio-shaped design.

The HTTP server is stateless: one transport per request, so concurrent agents
cannot collide on JSON-RPC request ids.

## 13. `init` never writes an instruction file the user did not have

`AVISE.md` is avise's own file and is created. The include line is appended to
`CLAUDE.md` or `AGENTS.md` only if one already exists; otherwise the step is
reported as skipped with the line to add by hand. Creating a `CLAUDE.md` in
someone's repo is a bigger intervention than the task warrants.

Likewise, a config file that is not valid JSON is left byte-for-byte alone and
reported as `skipped`. Overwriting a config avise cannot parse would be worse
than doing nothing.

## 14. `avise arbitrate --allow` records a ruling; it does not move the lease

Arbitration appends a human decision to the record. It deliberately does not
revoke the holder's lease, because an agent mid-write that loses its claim
underneath it is exactly the failure avise exists to prevent. The command says
so in its own output. Handover happens through `announce_done` or expiry.

## 15. `avise mission` exists as a CLI command

The plan lists eight MCP tools and `avise mission` is not among them — but a
human needs to set the mission without going through an agent, and `avise
doctor` flags a missing mission with a fix that has to be runnable. It is a CLI
command over the existing `setMission`/`getMission` ledger API, adding no MCP
tool and no new storage.

## 16. `file:` scope keys are repo-relative and forward-slashed

`parseScope` normalizes `./src//pay.ts` and `src\pay.ts` to `src/pay.ts`, so two
agents who write the same path differently still collide. `avise guard` applies
the same normalization to the native path it receives from a hook. Case is
preserved: lowercasing paths would collide two genuinely different files on a
case-sensitive filesystem.

## 17. Contributions are taken under DCO, not a CLA

avise is Apache-2.0, and contributors keep their own copyright. The project
takes a **Developer Certificate of Origin** sign-off (`git commit -s`), not a
Contributor License Agreement.

**What this gives up, precisely.** A CLA assigns the project rights over
contributions, and the one thing those rights buy is the ability to relicense
avise itself{EM}to BSL, to SSPL, or to closed. Under DCO that is not possible
without the agreement of every contributor. Every well-known relicensing
(MongoDB, Elastic, HashiCorp, Redis) was carried out under a CLA; that is the
mechanism, not a coincidence. This decision gives up that option.

**What it does not give up.** Apache-2.0 is permissive and has no network
clause, so nothing here prevents Vivedly Labs Inc. from running avise as the
backend of a commercial SaaS, selling a hosted or enterprise product built on
it, keeping that product's source closed, or being acquired. A CLA would add
nothing to any of those. See decision 18 for where that line falls.

**Why DCO anyway.**

1. The relicensing threat only exists after significant adoption and revenue
   worth defending. Optimising for it now trades real contributors against a
   scenario that requires a great deal to go right first.
2. Preventing others from hosting avise would need copyleft *and* a CLA, and
   AGPL-class terms would destroy the adoption that makes the project worth
   open-sourcing{EM}particularly for a tool asking to sit in the path of agents
   writing to a repository.
3. The project states that it is free software permanently. Giving up the
   option is what makes that statement mean anything; holding a CLA while
   promising not to use it is read, correctly, as keeping the door open.
4. DCO is one `-s` flag. A CLA is a legal document, a bot and a click-through,
   and it measurably reduces contribution.

**Revisit only if both of these are true:** avise is being resold as a managed
service by a provider larger than us, **and** there is revenue to protect.
Anything less and the answer stays DCO. Note the door closes gradually rather
than at once: permission from three contributors is three emails, and the cost
of this decision is bounded by how much outside code lands before any such
change. A CLA may be required for *future* contributions at any time; what can
never be done is retroactively relicensing what came before.

## 18. The open core is the referee; the product is everything above it

Written down because this is the line that erodes quietly once there is revenue
pressure, and because decision 17 depends on it.

`packages/core` imports nothing from the filesystem, the network or a database.
`better-sqlite3` lives only in `packages/ledger`. `packages/server` depends on
the `LedgerBackend` interface, with `backend/local.ts` as the SQLite
implementation behind `createBackend(config)`. That seam is the commercial
boundary as well as the architectural one{EM}a hosted, multi-tenant backend is a
sibling of `local.ts` and does not have to be in this repository.

| Open, Apache-2.0, DCO | Closed, commercial |
| --- | --- |
| the deterministic referee | orchestration and planning |
| the `LedgerBackend` interface | hosted multi-tenant backend |
| the local SQLite implementation | auth, billing, dashboard, retention |
| the 8 tools, 7 scope kinds, 6 operations | everything above the API |

**The risk is not licensing, it is decision 1.** A commercial layer will want to
generate, decompose and assign work, because that is where the money appears to
be. The moment orchestration enters avise, the determinism guarantee goes, and
with it the only reason to trust the referee. A product may orchestrate as much
as it likes **as a client of** avise. It may not do so inside it.

---

## Deliberately not built in v0.1

Dashboard or any UI. Cross-machine team mode (the HTTP transport is the
foundation, not the feature). tree-sitter containment — `nullResolver` is
correct for now and the signature it satisfies is already injectable.
CooperBench integration. Agent-to-agent negotiation. Any LLM call anywhere.
More than seven scope kinds or six operations. More than the eight MCP tools.
And, per decision 1, plan or task generation of any kind.
