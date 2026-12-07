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
