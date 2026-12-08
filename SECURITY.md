# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

**Preferred:** GitHub's private vulnerability reporting, at
<https://github.com/vivedly-labs/avise/security/advisories/new>. That opens a
private thread with the maintainers and is the only channel that keeps the
report confidential while it is being fixed.

You do not need to be a contributor, and you do not need an account on
anything other than GitHub. If you cannot use GitHub at all, open a thread in
[Discussions](https://github.com/vivedly-labs/avise/discussions) saying only
that you have a security report and nothing further; a maintainer will arrange
a private channel before you share any detail.

### What to expect, and when

| | |
| --- | --- |
| Acknowledgement | within **3 days** |
| Initial assessment | within **7 days** |
| Fix or a dated plan | within **30 days** for high severity |
| Public disclosure | by agreement, and by default **90 days** after the report |

If we miss those windows, you are free to disclose. A deadline that only binds
the reporter is not a disclosure policy.

We do not operate a bug bounty and cannot pay for reports. We will credit you
in the advisory and the release notes unless you ask us not to.

Further reading on the process this follows:
[GitHub's coordinated disclosure guidance](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/about-coordinated-disclosure-of-security-vulnerabilities)
and the [CERT Guide to Coordinated Vulnerability Disclosure](https://certcc.github.io/CERT-Guide-to-CVD/).

## The trust model

### Over stdio there is no authentication, deliberately

By default `avise-server` runs over stdio as a child process of the single
agent driving it, speaking down a pipe no other process can address. The
operating system's process boundary **is** the credential: to send a request
you must already be the parent. Anything able to forge traffic on that pipe
could equally read a token handed out over it, or simply open the ledger file.
A credential there would add a setup step and no security.

Authentication begins where the trust boundary does, at the network.

### Over HTTP, every agent holds its own token

`avise-server --http` is the mode an untrusted peer can reach, and it
authenticates every request.

| | |
| --- | --- |
| **Per-agent token** | `register_agent` returns a bearer token generated from 32 bytes of `crypto.randomBytes`. It is shown once and is not recoverable. |
| **Join token** | Printed once on startup, or supplied with `--join-token`. `register_agent` requires it, so a stranger who can reach the port cannot mint an identity. An agent's own token is **not** accepted for enrolment: an agent cannot manufacture further agents. |
| **At rest** | Only the SHA-256 of each token is stored, in `agent_tokens` and `server_secrets`. A stolen ledger file yields no usable credential. |
| **Binding** | A token resolves to exactly one agent. A request whose `agent_id` names a different agent is refused with 403. **An agent may only ever act as itself.** |
| **Unauthenticated** | `GET /health` and `GET /healthz` only. They report liveness and version and never read the ledger. Every other path, including one that does not exist, is authenticated first. |

Every request passes through a single `checkAuth()` in
`packages/server/src/auth.ts`. There is no second path, and a new route is
authenticated unless someone edits that function — which is the point of
having one.

A restart without `--join-token` replaces the stored hash, which rotates the
join token and invalidates the old one.

### The relay RPC surface

An `--http` server serves a second surface, `POST /backend/<method>`, which is
the `LedgerBackend` seam over HTTP. It is what `avise mcp --relay` drives. It
is **not** a tool surface: it is not advertised in `tools/list`, it adds
nothing to the documented eight tools, and no agent is expected to call it
directly.

It is in scope for this policy, and three rules hold it:

| | |
| --- | --- |
| **The credential store is never exposed** | `setAgentTokenHash`, `agentIdForTokenHash`, `hasAgentToken`, `setServerSecretHash` and `serverSecretHash` are marked `never` in `packages/server/src/backend/wire.ts`, refused by `checkAuth` before any handler sees them, and refused again by the client rather than becoming a wire call. They are the relay's own auth store; forwarding `setAgentTokenHash` would let any enrolled agent point a valid credential at another agent. |
| **No token hash is ever a wire argument** | Issuance crosses the seam as `issueAgentToken`, which the relay answers by generating and hashing on the relay and returning the plaintext once — as the HTTP `register_agent` response already did. The relay refuses to issue a second credential for an agent that already has one, so the join token cannot rebind an established identity. |
| **Identity in arguments is checked** | Each method declares where it names an agent — a positional argument, an object field, or the owner of an intent — and `enforceActsAs` in `packages/server/src/relay.ts` checks every one against the caller before dispatch. Without it, an enrolled agent could call `createIntent({ agentId: someoneElse })` and write a plan that every other agent reads as that agent's own. A rule that cannot be evaluated is a refusal, not a pass. |

`checkAuth` remains the single credential gate and stays free of ledger reads;
the identity check needs the call's arguments and sometimes a lookup, so it
sits next to the dispatcher. Both are required, and each is auditable in one
place.

### An unreachable relay refuses; it never reports "clear"

If the relay cannot be reached, every tool returns an error naming the relay
URL and saying coordination is unavailable. It does not return `clear`, an
empty conflict list, or any payload carrying a `verdict`.

This is a security property, not a usability one. `clear` means *the referee
checked and nobody holds this*, and an agent that reads it writes. A referee
that was never consulted saying `clear` is worse than having no referee,
because the agent has been told it is safe.

The pre-commit hook in `packages/hooks` deliberately goes the other way and
fails **open**. The two gates run at different points in time: a commit must
not be blocked by a broken referee, and a write must not be approved by one.
See [decision 24](docs/decisions.md).

### What a relay can see, and what it cannot

This matters before pointing a team's agents at a shared server, so it is
worth stating precisely. avise coordinates over the **names** of things, never
the things themselves.

**A relay sees:**

- scope names — `file:src/pay.ts`, `symbol:PaymentService`, `dir:packages/core`
- intent summaries, the one-line descriptions agents write for each other
- decision records, including the mission text
- agent names, models, and worktree paths, if supplied
- the event log: who declared, claimed, collided and finished, and when

**A relay never sees:**

- file contents, at any point
- diffs, patches or changesets — `announce_done` takes a prose summary, not a diff
- source code
- commit contents, credentials, or anything from the working tree

Scope names and intent summaries are not nothing: a path can disclose that a
project has a `src/billing/stripe.ts`, and a summary is written by an agent
and may be more candid than intended. Treat a shared relay as something that
learns your repository's shape and your agents' plans, and nothing further. If
that shape is itself sensitive, run the server locally over stdio, which is the
default.

### Availability of an exposed relay

A relay reachable from other machines holds the ledger every agent on the team
depends on, so denial of service is a real consequence rather than a nuisance.
Four things are bounded, each configurable and each refusing with a status that
names the cause:

| Bound | Past it |
| --- | --- |
| Request body size (`--max-body-bytes`) | `413`, decided before the body is parsed and before authentication |
| Requests per minute per token (`--rate-limit`) | `429` with `Retry-After` |
| In-flight requests (`--max-concurrent`) | `503` with `Retry-After` |
| Request duration (`--request-timeout`) | `504` |

Rate limiting is keyed on the SHA-256 of the presented token, never the
plaintext, and is applied before the credential is resolved against the ledger
— so a flood of invalid tokens is bounded too. The limiter's state is held in
memory and idle entries are evicted, so it cannot be grown without bound by
rotating tokens.

`/health` is exempt from the rate limit and the concurrency cap, because a
probe that fails under load causes the restart that makes the load worse. It is
not exempt from the shutdown refusal.

### The request log never contains a credential

The relay logs one line of JSON per request. The token appears in no field at
any verbosity — not the plaintext and not its hash, since a hash is a stable
per-agent identifier that correlates every line an agent produced, and logs get
pasted into issues. `agent_id` is used for correlation instead.

Intent summaries and scope lists are withheld at the default level, so the
default output is safe to ship to a log aggregator that has not been audited.
`--log-level verbose` includes them.

`/metrics` requires a credential — either the join token or any agent's own —
because claim and conflict counts over time describe a team's activity.
`/health` remains the only unauthenticated route. No metric label carries an
`agent_id`, a scope name or a path.

Running a relay in practice — binding, tokens, rotation, the limits, and what
`avise doctor --relay` checks — is in
[`docs/cross-machine.md`](docs/cross-machine.md).

## What is in scope

avise sits in the path of agents writing to a repository, which makes a few
things worth special attention:

- **Verdict integrity.** Anything that lets one agent obtain a `pass` for a
  scope another agent holds, or that makes the referee non-deterministic.
- **Lease starvation.** Anything that lets an agent hold a scope indefinitely
  and wedge a repository. Leases are advisory and expire by design.
- **Audit integrity.** The `events` table is append-only, enforced by SQLite
  triggers. A way to modify or remove a row is a vulnerability.
- **Ledger access.** The ledger is a local SQLite file. Path traversal via a
  scope string, or a way to make the server read or write outside its
  configured database, is in scope.
- **Hook bypass.** The pre-commit hook fails open on purpose: if `avise guard`
  cannot run, the commit is allowed, because blocking a human's commit over a
  broken tool is worse. A way to make it fail *closed* and wedge a repository
  is in scope; the documented fail-open behaviour is not.
- **Impersonation.** Over HTTP, any way to act as an agent you do not hold the
  token for, to bypass `checkAuth`, to enrol without the join token, or to
  recover a token from the ledger, a log line or an event payload.

## What is not in scope

- avise is advisory. It coordinates cooperating agents; it is not a sandbox and
  does not defend against an agent that ignores it and writes anyway.
- Denial of service from an agent that floods the local ledger it already has
  filesystem access to.

## This repository's own supply chain

- Every `uses:` in `.github/workflows/` is pinned to a commit SHA, and the
  repository requires SHA pinning.
- Workflows get a read-only token by default and name any extra permission
  they need, per job.
- No workflow runs contributor-supplied code with access to a secret. The two
  workflows that use the Anthropic key either do not check out a contributor
  branch at all, or only run after a maintainer has asked them to.
- Branch protection is stored as reviewable files in `.github/rulesets/` and
  applied with `scripts/github/rulesets.mjs`.
