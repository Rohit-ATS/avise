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
