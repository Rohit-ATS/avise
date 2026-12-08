# avise

[![ci](https://github.com/vivedly-labs/avise/actions/workflows/ci.yml/badge.svg)](https://github.com/vivedly-labs/avise/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/vivedly-labs/avise/badge)](https://scorecard.dev/viewer/?uri=github.com/vivedly-labs/avise)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/@avise/cli.svg)](https://www.npmjs.com/package/@avise/cli)

**Agents declare what they're about to change, before they change it.**
Colliding plans get blocked pre-write, not discovered at merge.

A coordination layer for parallel coding agents. Works with any MCP agent —
Claude Code, Codex, Cursor — and sits under orchestrators like Orca rather
than replacing them.

**Status:** pre-alpha. Establishing the CooperBench baseline.

## Why

Isolation (git worktrees) is solved. Coordination is not. Published results
show roughly a 30% drop in success when coding agents work together versus
alone, despite each agent reporting success individually.

avise is not an orchestrator — it does not spawn or assign agents — and not a
merge tool — it does not resolve text conflicts. It stops conflicts being
created.

## What a block looks like

```
BLOCKED  symbol:PaymentService

  You declared:   REPLACE
  agent_a holds:  EXTEND  (claimed 12m ago, lease expires in 18m)
  Their intent:   "add retry wrapper to payment failures"
  Rule:           mutation-vs-destructive

  A REPLACE would discard work already in progress on the same target.

  Options:
    1. query_scope("symbol:PaymentService") to see their full plan
    2. Narrow your scope so it does not overlap
    3. Wait for their lease to expire, then re-declare
```

The verdict comes from a 6x6 lookup table. No model call, so it is fast, free,
auditable and benchmarkable.

## Quickstart

From a cold clone:

```bash
git clone <this repo> && cd avise
npm install
npm run build
npm test            # expect: all workspaces pass
```

Then wire it into your own repo:

```bash
cd /path/to/your/repo
node /path/to/avise/packages/cli/bin/avise init
```

`init` detects the agents installed in the repo, merges an `avise` MCP server
entry into each agent's config — backing the file up first and keeping every
server already there — writes `AVISE.md`, and adds `.avise/` to `.gitignore`.
It prints exactly what it changed, and running it twice changes nothing.

Set the mission so agents know why the work exists:

```bash
avise mission set "Cut payment failure rate below 1% this quarter." \
  --constraint "must stay backward compatible with the v1 API" \
  --non-goal   "changing the auth system this sprint"
```

Restart your agent, then watch it:

```bash
avise status    # agents, held scopes, expiring leases, open conflicts
avise doctor    # checks the install and says how to fix what is wrong
```

### Two agents in two worktrees

Each worktree is its own git root, so each would get its own ledger by default
— which defeats the purpose. Point both at one file:

```bash
git worktree add ../repo-b
cd ../repo-b && avise init --db /abs/path/to/repo/.avise/ledger.db
```

`avise doctor` warns when a config points at a different ledger than the one
it is inspecting.

### Two agents on two machines

A shared file no longer works, so the agents share a *relay* instead. One host
runs the server over HTTP; it holds the only ledger.

```bash
# on the host that will hold the ledger
avise-server --http --port 7391 --db /srv/avise/ledger.db
# prints a join token once: that is what agents enrol with
```

Agents whose MCP client speaks the HTTP transport point at `http://host:7391/mcp`
directly. Agents whose client can only launch a local command get the same
relay over stdio:

```bash
avise mcp --relay http://host:7391 --token <join-token>
```

That is a proxy and nothing more. It keeps **no ledger and no cache**: every
call is a round trip, because each one sits beside an LLM call that takes
seconds and a cached "nobody holds this" is a licence to overwrite somebody. It
has no clock of its own either — the relay times every lease, so a laptop whose
clock is an hour out cannot talk itself into a write.

**If the relay cannot be reached, the tools refuse.** They never report
`clear`, because that word means *the referee checked and nobody holds this*,
and an agent that reads it writes. Note that the pre-commit hook goes the other
way and fails open: a commit must not be blocked by a broken referee, but a
write must not be approved by one. The reasoning for both is in
[decision 24](docs/decisions.md).

A relay sees scope names, intent summaries and decisions. It never sees file
contents, diffs or source code — see
[the trust model](SECURITY.md#what-a-relay-can-see-and-what-it-cannot).

Running one for a team, how agents join, and a worked two-host example:
[`docs/cross-machine.md`](docs/cross-machine.md). `avise doctor --relay <url>
--token <tok>` checks reachability, the token and clock skew, each with the fix.

### Enforcing it

By default avise is advisory: agents must choose to call it. To make writes
that no claim covers actually fail:

```bash
avise init --strict
```

That installs a Claude Code `PreToolUse` hook on `Write`/`Edit` and a git
`pre-commit` hook. Both fail open on their own errors, and the pre-commit hook
honours `AVISE_SKIP=1` so a human is never trapped.

## The loop an agent follows

1. `register_agent` once, at the start.
2. `declare_intent` before the first write. Returns `clear`, `warn` or
   `blocked` — plus the mission and every prior decision governing the declared
   scopes, unprompted and at no extra call.
3. If blocked: `query_scope` to see the other agent's plan, then narrow the
   scope or wait.
4. `claim_scope` to take an expiring lease, then do the work.
5. `announce_done` to release it, so blocked agents can proceed.

Leases expire on their own, so a crashed agent can never wedge the repository.

## Scopes

A scope is `kind:key=OPERATION`.

- **kinds:** `file` `symbol` `interface` `route` `schema` `config` `dep`
  `contract` `error`
- **operations:** `READ` `MODIFY` `EXTEND` `REPLACE` `DELETE` `RENAME`

```
file:src/payments/index.ts=MODIFY
symbol:PaymentService=EXTEND
route:POST /checkout=EXTEND
schema:orders.status=RENAME
dep:stripe=REPLACE
```

Pick the narrowest scope that covers the change: a narrow scope collides with
fewer agents.

## Contract declarations

A scope says *where* an agent will write. A contract declaration says *what
shape it is introducing* — the collision the referee could not otherwise see,
because the two agents never touch the same target:

```
contract:PaymentConfig.retryCount=number
contract:PaymentStatus=enum(pending,settled,failed)
error:PAYMENT_TIMEOUT=code(504)
config:FEATURE_RETRY=bool
```

`contract`, `error` and `config` take `kind:identifier=SHAPE` in place of an
operation. The right-hand side is an operation if it is one of the six and a
shape otherwise, so the two forms cannot be confused.

One agent adding `retryCount` as a `number` while another adds it as a
`string` is two `clear` verdicts, two passing test suites, and a bug found at
integration. Four checks catch that, all by table lookup:

| check | verdict |
|---|---|
| same identifier, different shapes | `block` |
| same identifier, incompatible types | `block` |
| same enum, different members — the symmetric difference is listed | `block` |
| **different** identifiers that normalize close together | `warn`, never `block` |

The last one has a ceiling, and it is the whole design. `userId` and `userIds`
legitimately coexist, as do `maxRetries` and `minRetries`. Under-blocking is
recoverable — the merge conflict happens, as it does today without avise.
Over-blocking is not: a tool that refuses a correct write is uninstalled, and
then it catches nothing. So a near miss advises and never refuses.

Normalization is a fixed table, not a heuristic — lowercase, strip separators,
a short singular list, a five-entry abbreviation table, and a documented
Levenshtein threshold — because two agents on two machines must reach the same
verdict, and a benchmark run has to reproduce a year later. Identity is
deliberately the conservative half: a block needs the *same* name, folded only
for case and separators. The reasoning is
[decision 27](docs/decisions.md).

## Policy

Optional, at `.avise/policy.toml`:

```toml
lease_seconds    = 1800
first_claim_wins = true
on_block         = "refuse"   # refuse | warn — "warn" makes everything advisory
escalate_after   = 2

[overrides]
"file:package-lock.json" = "warn"   # downgrade a noisy path
```

`[overrides]` only ever downgrades a verdict. Nothing can raise one.

## Layout

| package | what it is |
|---|---|
| `packages/core` | scope parsing, the conflict matrix, the evaluator, the formatter. **Pure** — no filesystem, network or database, enforced by a build check. |
| `packages/ledger` | SQLite persistence: agents, intents, claims, conflicts, decisions, and an append-only event log. |
| `packages/server` | the MCP server and its eight tools, over stdio and HTTP; the relay client, and the relay RPC surface it calls. |
| `packages/cli` | `avise init / status / guard / arbitrate / doctor / mission / mcp`. |
| `packages/hooks` | the opt-in PreToolUse and pre-commit hook templates. |

Design decisions and their reasoning: [`docs/decisions.md`](docs/decisions.md).
Running avise across machines: [`docs/cross-machine.md`](docs/cross-machine.md).

## Benchmark

Measured against unmodified upstream CooperBench. Subset selection and raw
results live in `bench/`. The benchmark is never vendored or modified.

## Requirements

Node 22 or newer.

`better-sqlite3` is a native module and installs a prebuilt binary. npm 12
blocks install scripts by default; if `npm install` warns that the script was
blocked, allow it once:

```bash
npm install-scripts approve better-sqlite3
npm install
```

## Contributing

Issues are claimed by commenting `/assign` on them. `main` is protected: merging
needs green CI on Linux and Windows, a CodeQL pass, and a code owner's review on
the latest commit.

- [`CONTRIBUTING.md`](CONTRIBUTING.md) — claiming work, the slash commands, what
  gets a change rejected
- [`docs/governance.md`](docs/governance.md) — how `main` is protected, what the
  bots do, and what the protection does not cover
- [`docs/governance-runbook.md`](docs/governance-runbook.md) — step-by-step setup
  of the protection, the bots, and the supply chain
- [`docs/org-migration-runbook.md`](docs/org-migration-runbook.md) — moving to a
  GitHub organization, licensing, and publishing
- [`SECURITY.md`](SECURITY.md) — reporting a vulnerability, and what is in scope

## License

Apache-2.0. See [LICENSE](LICENSE).

Contributions are accepted under the [Developer Certificate of
Origin](https://developercertificate.org/): contributors keep their copyright,
and the project cannot be relicensed without their agreement. Sign commits with
`git commit -s`.

Copyright 2026 Vivedly Labs Inc. and the avise contributors.

## Who maintains this

One person, today. Every change still goes through a pull request with CI,
linear history, signed-off commits and the policy checks in
[`docs/governance.md`](docs/governance.md) — but there is no second reviewer, so
nobody reads the code before it lands. OpenSSF Scorecard scores Code-Review low
here, and that is accurate rather than unfair. If that matters for your use,
pin a commit you have read.
