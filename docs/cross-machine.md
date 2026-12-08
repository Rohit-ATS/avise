# Running avise across machines

Two agents can only see each other if they share one ledger. On one machine
that is a file, and `--db` is enough. Across machines it is a **relay**: one
host runs the server over HTTP and holds the only ledger; every agent asks it.

## What a relay can see, before anything else

A relay coordinates over the **names** of things, never the things themselves.

> **A relay sees** scope names (`file:src/pay.ts`, `symbol:PaymentService`),
> the one-line intent summaries agents write for each other, decision records
> including the mission text, agent names and worktree paths, and the event log
> of who declared, claimed, collided and finished.
>
> **A relay never sees file contents, diffs, patches, or source code.** Not at
> any point, in any tool. `announce_done` takes a prose summary, not a diff.
> There is no code path in avise that sends a file's bytes anywhere.

That is the whole of it, and it is worth reading twice before you decide
whether a shared relay is acceptable where you work.

Scope names and summaries are not nothing, though. A path discloses that
`src/billing/stripe.ts` exists. A summary is written by an agent, for other
agents, and may be more candid than you would have been. Treat a shared relay
as something that learns your repository's **shape** and your agents' **plans**
— and nothing further. If the shape itself is sensitive, run the server locally
over stdio, which is the default and involves no network at all.

[`SECURITY.md`](../SECURITY.md#what-a-relay-can-see-and-what-it-cannot) has the
full treatment, including the threat model.

## Running the relay

Pick one host. It needs to be reachable from wherever the agents run, and it
holds the ledger.

```bash
avise-server --http --host 0.0.0.0 --port 7391 --db /srv/avise/ledger.db
```

It prints, once, to stderr:

```
WARNING  avise is listening on every network interface on this host, port 7391,
         not just loopback.
         ...
avise: listening on http://0.0.0.0:7391/mcp (ledger: /srv/avise/ledger.db)

  join token: 7f3c1e...  (64 hex characters)
  An agent registers with: Authorization: Bearer <join token>
  ...
```

Three things in that output matter.

**The exposure warning.** The default `--host` is `127.0.0.1`, which is
reachable only from the relay's own machine — useless for a team, and safe.
Anything else is a network service, and the server says so rather than letting
one word on a command line change that silently. See
[the security model](#the-security-model) for what the warning is about.

**The join token.** This is the enrolment credential, and it is printed once.
Only its SHA-256 is stored, so it cannot be recovered afterwards. Supply your
own with `--join-token <value>` if you would rather manage it yourself.

**Rotation is a restart.** Starting the relay without `--join-token` generates
a new one and replaces the stored hash — which invalidates the previous token.
That is deliberate: rotation needs no extra command. It also means a restart
you did not intend as a rotation *is* one, and every agent's `--token` has to
be updated. If you do not want that, pass `--join-token` from a secret store
so it survives restarts.

### Where the ledger lives

`--db` is a path on the relay's host. Give it an explicit one: without it the
server falls back to `<git-root>/.avise/ledger.db`, and a relay is usually not
running inside a checkout. Back it up like any small database — it is the
record of who declared what, and losing it loses the audit log, though not any
code.

### Is it up?

```bash
curl http://relay.internal:7391/health
# {"ok":true,"version":"0.1.0","ledger":"/srv/avise/ledger.db"}
```

`/health` is the one unauthenticated route. It reports liveness and version and
never reads the ledger.

## How agents join

There are two paths, and which one you use depends on the agent's MCP client,
not on anything about avise.

### If the client speaks the HTTP transport

Point it at `/mcp` and give it the join token:

```json
{
  "mcpServers": {
    "avise": {
      "type": "http",
      "url": "http://relay.internal:7391/mcp",
      "headers": { "Authorization": "Bearer <join-token>" }
    }
  }
}
```

The agent calls `register_agent`, which the join token authorises. That returns
the agent's **own** token, and every later call carries that instead. An
enrolled agent's token is not accepted for enrolment, so an agent cannot
manufacture further agents.

### If the client can only launch a local command

Many can only spawn a process and talk to it over a pipe. For those, run the
relay client:

```bash
avise mcp --relay http://relay.internal:7391 --token <join-token>
```

It serves MCP over stdio and forwards everything to the relay. In an agent
config:

```json
{
  "mcpServers": {
    "avise": {
      "command": "avise",
      "args": ["mcp", "--relay", "http://relay.internal:7391", "--token", "<join-token>"]
    }
  }
}
```

One process per agent. It is a proxy, and worth knowing exactly what it does
not do:

| | |
| --- | --- |
| **No ledger** | It opens no database and creates no `.avise/`. If it did, the agent would have a private record no one else can see, which is the exact problem team mode exists to remove. |
| **No cache** | Every tool call is round trips to the relay. Each one sits beside an LLM call that takes seconds, so the latency is free — and a cached "nobody holds this" is not a stale read, it is a licence to overwrite somebody. |
| **No clock** | The relay times every lease, because the relay stamped them. A laptop whose clock is an hour out cannot talk itself into deciding a lease has expired. |
| **No verdict of its own** | Nothing is decided locally that the relay was not asked about. |
| **One retry** | A connection error is retried once and no further. A write is retried only when the failure cannot have reached the relay, because a retried `declare_intent` would record the intent twice. |

It still reads the **local** `.avise/policy.toml`. The lease length and
`on_block` posture are a property of the working copy, and the relay has no
view of that.

### When the relay cannot be reached

Every tool refuses, naming the relay:

```
UNAVAILABLE  the avise relay at http://relay.internal:7391 could not be
reached: ECONNREFUSED

  Coordination is UNAVAILABLE. This is not a clear verdict: no other agent's
  claims were read, so nothing here says the scopes you asked about are free.
  Do NOT write.
```

It never reports `clear`. In avise that word means *the referee checked, and
nobody holds this* — and an agent that reads it writes. A referee that was
never consulted saying `clear` is worse than having no referee at all, because
the agent has been told it is safe.

The `pre-commit` hook goes the other way and **fails open**: a broken referee
does not block a commit. The two are not inconsistent. The hook runs after the
work exists, where a false block locks a developer out of their own repository
and a false pass is caught by review. The tool runs before the work exists,
where a false block costs one agent a few seconds and a false pass costs
somebody their work. The reasoning is
[decision 24](decisions.md).

## The security model

In operator terms. [`SECURITY.md`](../SECURITY.md) is the full version; this is
what you need to run one.

- **One token per agent.** `register_agent` issues it from 32 bytes of
  `crypto.randomBytes`, returns it once, and stores only its SHA-256. A stolen
  ledger file yields no usable credential.
- **A token identifies exactly one agent.** A request naming a different
  `agent_id` is refused. An agent may only ever act as itself — it cannot
  declare an intent in someone else's name, release someone else's lease, or
  write an event as them.
- **Enrolment needs the join token.** A stranger who can reach the port cannot
  mint an identity. An agent's own token will not do it either.
- **Everything except `/health` is authenticated**, including paths that do not
  exist.
- **There is no TLS.** avise speaks plain HTTP, so tokens cross the wire in a
  header, in clear. On a trusted network that may be fine. If it is not, put a
  TLS-terminating reverse proxy in front of the relay — avise does not need to
  know it is there.
- **Everything is bounded.** Request bodies, requests per minute per token,
  request duration, and in-flight requests all have ceilings, so one
  misbehaving client cannot starve the rest. See
  [Limits and observability](#limits-and-observability) below.
- **The port is the trust boundary.** Bind loopback unless you mean to publish
  it, and prefer a private network or a VPN over the public internet. There is
  no account system; the join token is the whole gate.

## Limits and observability

The caps exist because `--host 0.0.0.0` is one word on a command line, and
after it the process holding your team's ledger is reachable by anything that
can route to the port. The defaults are sized for a team and will not be
noticed by one; every one of them is a flag.

| Flag | Default | What happens past it |
| --- | --- | --- |
| `--max-body-bytes` | 1 MiB | `413`, decided **before** the body is parsed, and before authentication |
| `--rate-limit` | 600/min per token | `429` with `Retry-After` |
| `--max-concurrent` | 64 in flight | `503` with `Retry-After` — load shedding |
| `--request-timeout` | 30000 ms | `504`, and the request is ended |
| `--drain-timeout` | 10000 ms | shutdown stops waiting and says what it abandoned |

Two of those statuses are easy to confuse, and they mean different things:

- **`429` is about you.** This token is asking too often. Look at your client;
  it is usually a retry loop.
- **`503` is about the relay.** It is saturated by everyone, or shutting down.
  Nothing is wrong with your client.

`/health` is never rate limited and is still served while the relay is at its
concurrency limit. A health check that fails under load causes the restart that
makes the load worse.

### The request log

One line of JSON per request on stdout:

```json
{"ts":"2026-12-07T18:21:04.113Z","level":"info","msg":"request","method":"POST",
 "path":"/mcp","status":200,"outcome":"ok","agent_id":"agent_7f2a",
 "tool":"declare_intent","verdict":"blocked","duration_ms":4.21,"conflicts":1}
```

```bash
# the blocks, as they happen
avise-server --http --host 0.0.0.0 | jq -c 'select(.verdict == "blocked")'

# the slowest calls
avise-server --http --host 0.0.0.0 | jq -c 'select(.duration_ms > 100)'
```

`--log-level` takes `off`, `default` or `verbose`.

**What is never logged, at any level:** the token. Not the plaintext, and not
its hash — a hash is a stable per-agent identifier that correlates every line
an agent ever wrote, and logs get pasted into issues. `agent_id` is the
identifier for that job and is not a secret.

**What `default` withholds:** intent summaries and scope lists. Scope names are
the coordination product and the summary is prose a developer wrote about work
in progress; neither belongs in a log you ship to an aggregator nobody has
audited. `verbose` adds both, for debugging your own relay.

Over stdio there is no request log at any setting: stdout there is the MCP
protocol stream, and a log line in it corrupts the stream for the client.

### Metrics

```bash
curl -H "Authorization: Bearer $AVISE_TOKEN" http://relay.internal:7391/metrics
```

Prometheus text format, hand-written, no client library.

```
avise_requests_total{outcome="ok"} 1841
avise_requests_total{outcome="rate_limited"} 3
avise_verdicts_total{kind="clear"} 612
avise_verdicts_total{kind="blocked"} 27
avise_conflicts_detected_total 31
avise_active_claims 4
avise_requests_in_flight 1
```

`avise_verdicts_total{kind="blocked"}` is the series worth a dashboard. A team
whose blocked count is always zero is not colliding, and avise is costing them
a round trip for nothing. A team whose blocked count is climbing has real
contention in a specific part of the tree, which is a conversation to have.

`avise_active_claims` is read from the ledger at scrape time rather than
tracked incrementally: leases expire on a clock, so a counter incremented on
claim and decremented on release drifts permanently out of step the first time
a lease lapses unreleased.

Unlike `/health`, `/metrics` needs a credential — either the join token or any
agent's own. Claim and conflict counts over time describe a team's internal
activity, and `/health` being the only unauthenticated route is a property
worth keeping. In a scrape config:

```yaml
scrape_configs:
  - job_name: avise
    bearer_token: '<join token or an agent token>'
    static_configs:
      - targets: ['relay.internal:7391']
```

No label carries an `agent_id`, a scope name or a path. A Prometheus label is a
dimension per distinct value and a relay sees arbitrarily many of all three;
that is how a metrics endpoint becomes the memory leak it was added to detect.
Per-agent detail is in the request log.

### Shutting down

`SIGTERM` or `SIGINT`:

1. New requests get `503` and are told the relay is shutting down.
2. Requests already accepted run to completion — losing a `claim_scope` that
   was already granted leaves the ledger and the agent disagreeing about who
   holds a lease.
3. The listener closes, then the ledger closes.
4. If the drain has not finished within `--drain-timeout`, it stops waiting,
   names what it abandoned on stderr, and exits `1` instead of `0`.

A second signal during the drain exits immediately. The point of all of it is
that the ledger is closed *by avise*: SQLite killed mid-transaction is how a
WAL is left needing recovery.

## A worked two-host example

Three machines: a relay, and two developers whose agents keep colliding.

### 1. On the relay host

```bash
mkdir -p /srv/avise
avise-server --http --host 0.0.0.0 --port 7391 --db /srv/avise/ledger.db
```

Copy the join token out of the startup output. Call it `TOK` below.

Set the mission once, so every agent is told why the work exists. From either
developer's machine, after joining:

```bash
# any enrolled agent can set it; it lands in the relay's ledger
avise mission set "Cut payment failure rate below 1% this quarter." \
  --constraint "must stay backward compatible with the v1 API" \
  --non-goal "changing the auth system this sprint"
```

### 2. On each developer's machine

```bash
cd ~/work/payments
avise init                 # writes AVISE.md and wires up the detected agent
avise doctor --relay http://relay.internal:7391 --token TOK
```

`doctor` is the step worth not skipping. It reports:

```
avise doctor

  ok    repository root: /home/dana/work/payments
  ok    no local ledger: coordinating through the relay at http://relay.internal:7391
  ok    relay reachable at http://relay.internal:7391 (avise 0.1.0)
  ok    token accepted by the relay
  ok    clock skew +0.3s against the relay (measured over a 14ms round trip)
  ok    no policy file; using defaults (lease 1800s, on_block=refuse)
  ok    Claude Code: configured in .mcp.json
  ok    AVISE.md present

  All good.
```

Each check fails with the fix attached. The three worth recognising:

- **unreachable** — wrong host or port, relay not started, or a firewall. It
  distinguishes "nothing is listening" from "something is listening and it is
  not an avise relay", which have different fixes and the same symptom.
- **token rejected** — usually rotation. A relay restarted without
  `--join-token` replaced the stored hash, so yesterday's token is refused.
  Take the current one from the relay's startup output.
- **clock skew** — reported in seconds, signed. It does **not** affect
  verdicts: the relay stamps every lease and times every verdict, so no amount
  of skew changes who may write. It does make a cross-host event log hard to
  read in order, and large skew usually means something else is wrong with one
  of the hosts.

Then point the agent at the relay. If its client speaks HTTP, use the config
above; otherwise:

```json
{
  "mcpServers": {
    "avise": {
      "command": "avise",
      "args": ["mcp", "--relay", "http://relay.internal:7391", "--token", "TOK"]
    }
  }
}
```

### 3. The collision

Dana's agent goes first:

```
declare_intent({ agent_id, summary: "add retry wrapper to payment failures",
                 scopes: ["symbol:PaymentService=EXTEND"] })

CLEAR  no agent holds anything you declared — intent 4f2a...

claim_scope({ agent_id, intent_id: "4f2a...", scopes: [...] })

CLAIMED  1 scope for 30m
```

Minutes later, on another machine, Ravi's agent plans a rewrite:

```
declare_intent({ agent_id, summary: "rewrite PaymentService from scratch",
                 scopes: ["symbol:PaymentService=REPLACE"] })

BLOCKED  symbol:PaymentService

  You declared:   REPLACE
  agent_a holds:  EXTEND  (claimed 6m ago, lease expires in 24m)
  Their intent:   "add retry wrapper to payment failures"
  Rule:           mutation-vs-destructive

  A REPLACE would discard work already in progress on the same target.

  Options:
    1. query_scope("symbol:PaymentService") to see their full plan
    2. Narrow your scope so it does not overlap
    3. Wait for their lease to expire, then re-declare

Do NOT write. Resolve the block above first, then declare again.
```

Ravi's agent reads Dana's own sentence, before writing anything. That is the
product: it did not need Dana, and it did not need a lock file, a branch, or a
merge conflict to find out.

When Dana's agent finishes:

```
announce_done({ agent_id, intent_id: "4f2a...",
                changeset_summary: "wrapped PaymentService.charge in a retry with backoff" })

DONE  intent 4f2a... closed
  Released:
    symbol:PaymentService=EXTEND
  These agents declared or hold overlapping scopes and should re-read before
  they write:
    agent_b
```

Ravi's agent re-declares and proceeds. If Dana's agent had crashed instead, the
lease would have lapsed on its own and the block would have softened to a
warning tagged `lease-expired` — a dead agent cannot wedge the repository.

### What a human sees

From the relay host, or any machine with the ledger path:

```bash
avise status
```

Agents, held scopes, open conflicts, and the mission. A conflict that keeps
recurring is a signal for a person:

```bash
avise arbitrate <conflict-id> --allow --note "Ravi's rewrite supersedes the retry work"
```

That records a ruling. It deliberately does not move the lease — a human
decision belongs in the record, and taking someone's lease away from under
them is a different act that avise does not perform.

## See also

- [`SECURITY.md`](../SECURITY.md) — the trust model and the threat model
- [`docs/decisions.md`](decisions.md) — decision 22 (one clock), 23 (the relay
  surface), 24 (fails closed while the hook fails open), 26 (the limits and
  what they refuse with)
- `avise-server --help`, `avise --help`
