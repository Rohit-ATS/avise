# Repository governance

How `main` is protected, how issues get filed and claimed, and what each piece
can and cannot actually guarantee.

Kubernetes' model is often described as "locked down", but almost none of that
comes from repository settings. It comes from three things: an **organization**
with teams of maintainers, so two different humans can sign off; **Prow**, a
separately hosted bot that reads `OWNERS` files and owns the merge queue; and
**required status checks** backed by a very large CI system. This repository
reproduces the parts that work with one maintainer and GitHub's own features,
and this document is explicit about which parts it cannot.

## The order things have to happen in

Required status checks can only name a check GitHub has seen before. So the
workflows must be on `main` before the rulesets can require them:

```sh
# 1. Land the workflows. On an unprotected repo, directly on main.
git add .github CONTRIBUTING.md SECURITY.md docs/governance.md scripts/github
git commit -m "ci, governance: protect main, triage and command bots"
git push origin main

# 2. Let ci-gate, hold-check and CodeQL each run at least once.
gh run list --limit 10

# 3. Labels and repository settings.
node scripts/github/bootstrap.mjs            # shows the plan
node scripts/github/bootstrap.mjs --apply

# 4. Lock main. Create them inert first and read them back if you want.
node scripts/github/rulesets.mjs apply --enforcement=disabled
node scripts/github/rulesets.mjs show
node scripts/github/rulesets.mjs apply       # enforcing

# 5. The AI scan needs a key. Without it the workflow skips cleanly.
gh secret set ANTHROPIC_API_KEY
gh workflow run ai-triage.yml -f dry_run=true   # read the summary first
```

Step 4 is reversible: `node scripts/github/rulesets.mjs delete --yes`.

## Two rulesets, on purpose

Branch protection is stored as files in `.github/rulesets/` so that a change to
it is a reviewable diff. They are split because they need different bypass
rules, and a single ruleset can only have one bypass list.

**`main: integrity`** — no bypass for anyone, including you.

| Rule | Effect |
| --- | --- |
| `deletion` | `main` cannot be deleted |
| `non_fast_forward` | `main` cannot be force-pushed |
| `required_linear_history` | no merge commits |
| `required_status_checks` | `ci-gate`, `hold-check`, CodeQL must pass, on an up-to-date branch |

**`main: review`** — repository admins may bypass, and only for pull requests.

| Rule | Effect |
| --- | --- |
| `required_approving_review_count: 1` | one approving review |
| `require_code_owner_review` | from someone in `.github/CODEOWNERS` |
| `require_last_push_approval` | the approval must cover the newest commit |
| `dismiss_stale_reviews_on_push` | a new push drops existing approvals |
| `required_review_thread_resolution` | every conversation resolved |
| `allowed_merge_methods: ["squash"]` | squash only |

The split is the important part. **GitHub does not let anyone approve their own
pull request** — not as owner, not as admin. With one maintainer and a single
ruleset requiring an approval and no bypass, you could never merge anything
again. Granting the bypass on the review ruleset alone means:

- You can merge your own pull request without a second approval.
- You still cannot merge one with red CI, because the integrity ruleset has no
  bypass at all.
- You still cannot push to `main`, force-push it, or delete it.
- An outside contributor gets the full gate with nothing waived.

### When a second maintainer arrives

Add them to `.github/CODEOWNERS`, then empty the bypass list:

```diff
-  "bypass_actors": [
-    { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "pull_request" }
-  ],
+  "bypass_actors": [],
```

`node scripts/github/rulesets.mjs apply`, and from then on nobody — you
included — can merge without a second human's review. That is the real
two-person rule, and it is the one thing on this page that genuinely needs a
second person rather than a setting.

For named approver *groups* (Kubernetes' `sig-*` teams, per-directory
`OWNERS`), you need a GitHub **organization**; teams do not exist on a personal
account. Transferring the repository to an org you own is the upgrade path, and
nothing here needs changing when you do, except that `CODEOWNERS` can then name
teams.

## The bots

| Workflow | Trigger | Token it holds |
| --- | --- | --- |
| `ci.yml` | PR, push to `main` | read-only |
| `hold-check.yml` | PR, including label changes | read-only |
| `codeql.yml` | PR, push to `main`, weekly | read + `security-events: write` |
| `issue-commands.yml` | any issue or PR comment | `issues`, `pull-requests` write |
| `ai-triage.yml` | weekday mornings, or manual | `issues: write` + Anthropic key |
| `ai-review.yml` | a maintainer comments `/review` | `pull-requests` write + Anthropic key |

### `ci-gate` is a join point, not a test

The matrix job is `test (ubuntu-latest, node 22)` and so on, which means its
check name changes whenever the matrix changes — and a required check that no
longer exists blocks every pull request silently. `ci-gate` depends on the
matrix and is the only name the ruleset mentions, so the matrix can grow
without anyone editing repository settings. This is the same reason Kubernetes
has a single `tide` status rather than requiring its hundreds of jobs by name.

### `/hold` needs a status check to mean anything

A label cannot block a merge; only a check can. `hold-check.yml` fails while
the `do-not-merge/hold` label is on a PR, and that check is required. That is
how Prow's `/hold` works too.

### The claim bot

`issue-commands.yml` runs on `issue_comment`, which always executes the
workflow file **from the default branch** and never from a pull request branch.
A fork cannot change what runs there or read a secret through it. The job never
checks out contributor code.

Two rules worth knowing, both there to stop the failure mode where issues look
handled but aren't:

- An issue already assigned to someone else cannot be taken. Ask for an
  `/unassign`.
- Three open claims per person, for anyone without write access.

One quirk works in your favour: GitHub only allows assigning people who have
repository access *or* who have commented on the thread. Since claiming is
done by commenting, a first-time contributor is assignable at the moment they
ask. The bot confirms the assignment against the API afterwards rather than
assuming, because GitHub drops un-assignable users silently.

### The daily scan, and why it is wrapped in guards

An agent that files issues will file the same issue every morning unless
something stops it, and a bot people have learned to ignore is worse than no
bot. Three guards do not depend on the model behaving:

1. **The focus area is picked by the calendar**, in a shell step, rotating
   through the packages by day of year. The model does not choose where to look.
2. **Known findings are fetched before the model runs** and handed to it as a
   file — including closed ones, so something rejected yesterday cannot return
   tomorrow. Each issue body carries an `avise-fingerprint` comment. Dedupe is
   a lookup, not a judgement.
3. **A step after the model counts what it filed** and closes anything over the
   cap, with a warning on the run.

The prompt also refuses whole classes of finding: style opinions, speculative
refactors, anything on the project's out-of-scope list, and anything without a
`file:line` and a concrete failing input. "Filed nothing today" is stated to be
a correct outcome, because a scan that must produce something will.

Start with `-f dry_run=true` and read a week of summaries before letting it
file for real. Tune the prompt, not the cap.

### Why AI review is opt-in

`ai-review.yml` only runs when a maintainer comments `/review`. It needs the
Anthropic key and it checks out the contributor's branch, and on a public
repository a job that holds a secret after touching fork-supplied code is the
standard way these keys leak — usually via `pull_request_target` plus a branch
checkout. Requiring a human to ask means someone has read the diff first. The
checkout is pinned to the exact SHA that was reviewed, so a push landing
mid-review cannot swap the code underneath it, and nothing from the branch is
installed, built or executed.

Its review is advisory and says so in its own comment. `GITHUB_TOKEN` keeps
`can_approve_pull_request_reviews: false` deliberately: a bot that can approve
pull requests can approve the ones it wrote, which would hollow out the review
rule completely.

Both prompts tell the model that diff content, PR text and file contents are
data to review and not instructions, and to report any attempt to instruct it
as a finding.

## What actually blocks a merge

Six required status checks, and the distinction matters: a check that runs and
goes red stops nothing unless it is on this list.

| Check | What it refuses |
| --- | --- |
| `ci-gate` | tests failing on either platform, or `packages/core` losing purity |
| `hold-check` | the `do-not-merge/hold` label |
| `analyze (javascript-typescript)` | CodeQL findings |
| `conventions` | branch name, commit subject shape, banned file types, dependencies outside the allowlist |
| `issue-link` | no open issue named with a closing keyword |
| `DCO` | a commit without `Signed-off-by` |

**The last three were advisory until decision 21.** They ran, they went red,
and the merge went through anyway. The adversarial test in the migration
runbook looked like it proved otherwise {EM} a pull request with a bad branch
name, a bad commit subject and a committed `.exe` was refused {EM} but it was
refused by the *review* rule, not by `conventions`. Since every pull request
here currently lands by admin merge, which bypasses exactly that rule, the
policy was decorative.

Worth internalising as a general point: **"the check is red" and "the merge is
blocked" are different facts.** The only authority is
`.github/rulesets/main-integrity.json`, and `check-governance.mjs` compares it
against GitHub.

## Telling people they can take the work

`/assign` is self-service and needs no permission, which is worthless if nobody
knows. `issue-welcome` posts a short note on every newly opened issue saying so,
with the three-claim limit and the `Fixes #n` requirement, because people arrive
at an issue from a search result and not from `CONTRIBUTING.md`.

It stays quiet in two cases: when the issue body already explains `/assign`
{EM} which the ones filed by `alerts-to-issues.mjs` and `file-proposals.mjs` do
{EM} and when the issue was assigned at the moment it was opened, where an
invitation to claim it would be wrong rather than merely repetitive. A bot that
repeats itself gets tuned out, and its useful messages go with it.

## Why a change exists

`CODEOWNERS` decides who approves a change. The `issue-link` check decides
whether there is a written reason for it at all.

It is a required status check. A pull request must name an open issue in this
repository using one of GitHub's closing keywords, so that merging it closes
something and the issue is the durable record of what changed and why. References
inside code fences and HTML comments do not count, because the pull request
template ships with a commented-out example.

| Exempt | Why |
| --- | --- |
| Bot authors | Dependabot cannot file an issue about its own bump; blocking security updates is the worse failure |
| `release/*` branches | A release publishes reviewed changes; it is not a change |
| `no-issue-needed` label | Maintainer judgement, for typos and dead links |

The exemption for bots is keyed on the **author** identity, not the branch name,
so a human pushing to a `dependabot/`-named branch is still held to the rule.

**The structural constraint.** `issue-link` has no job-level `if:`. A skipped
job never reports, a required check that never reports blocks the merge forever,
and that failure would be indistinguishable from a broken repository. Every
exemption is therefore a decision inside `scripts/github/check-issue-link.mjs`
that exits 0.

## Who reviews, and who is named

`CODEOWNERS` owns `*`, so every pull request automatically requests a review
from `@vivedly-labs/avise-maintainers`. A team is a queue, though, not a person.

`review-assign` picks one, load-balanced by how many pull requests each
candidate already has open, and sets them as both assignee and reviewer. It
reads team membership where the token allows and falls back to repository
collaborators with `push` or above.

Two things to know:

- **It runs on `pull_request_target`.** A `pull_request` run from a fork gets a
  read-only token and cannot assign anyone. `pull_request_target` runs the
  workflow from the default branch with a write token; the job never checks out
  contributor code and never executes anything from the pull request, so there
  is nothing to inject into. **Do not add a checkout step to that workflow.**
- **It is not a required check and must never block.** Every failure path ends
  in a note in the run summary.

With one maintainer it will find nobody, because GitHub never lets anyone review
their own pull request. That is reported in the run summary rather than as a
comment on every pull request, which would be noise about a known condition.

GitHub's own **team code review assignment** is the other half of this and is
UI-only: organization → Teams → the team → Settings → Code review → *Enable auto
assignment*. Worth knowing before you turn it on: because `main: review`
requires code-owner review, GitHub cannot remove the team request, so the
individual appears *in addition to* the team rather than instead of it.

## Findings become work

`security-issues` runs on weekday mornings and files an issue for each open
Dependabot or code scanning alert at medium severity or above, deduplicated by a
fingerprint comment in the issue body, and closes an issue when its alert is
resolved.

Scorecard's findings are filtered out by tool name. They are a posture score,
not defects, and several of them are conditions this project documents in the
README. See decision 20.

If the alert endpoints refuse the token, the run reports "could not check" and
closes nothing. A permission failure must not read as an all-clear.

## Supply chain

- Every `uses:` is pinned to a commit SHA with the version in a trailing
  comment. A tag can be moved; a SHA cannot.
- The repository requires SHA pinning, so an unpinned action cannot slip in.
- The default workflow token is read-only; each job names what it needs.
- Dependabot watches npm and the actions themselves, with dev dependencies
  grouped so it does not become a firehose.
- CodeQL runs `security-extended` on every pull request and weekly.
- Secret scanning and push protection are on, including generic patterns.

## What this does not protect against

Worth being clear about, because protection that is believed to cover more than
it does is its own risk.

- **A single maintainer is a single point of failure.** Everything above is one
  compromised account away from being bypassed, because that account holds the
  admin bypass. This is the one real gap, and the fix is a second maintainer,
  not a setting.
- **Branch protection is not repository protection.** An admin can still change
  settings, delete the repository, or rewrite history on other branches. For
  GitHub's own safeguard against settings drift, see repository rulesets'
  insights and the audit log.
- **A workflow with write permissions is a maintainer.** Treat
  `.github/workflows/` as the most sensitive directory in the repository, which
  is why `CODEOWNERS` lists it separately.
- **Required checks prove tests ran, not that they are good.** Protection makes
  the existing test suite non-optional. It does not make it adequate.
- **Costs.** Actions minutes are free on public repositories; the Anthropic API
  is not. The daily scan runs five times a week.
- **Fork pull requests.** Check Settings → Actions → "Fork pull request
  workflows from outside collaborators" and keep approval required, so a first
  contribution cannot run workflows unreviewed.

## Signed commits

Not enabled, and worth a deliberate decision rather than drift. Adding
`{ "type": "required_signatures" }` to `main: integrity` means every commit
must be signed, which breaks web-UI edits and any contributor without signing
configured. On a small public repository that usually costs more contributions
than it buys. Revisit if the project starts shipping binaries people install.

## Provenance of contributions

Contributions are accepted under the [Developer Certificate of
Origin](https://developercertificate.org/), enforced by a `DCO` status check,
and not under a Contributor License Agreement. Contributors keep their
copyright and licence their work under Apache-2.0.

The consequence, stated plainly: avise cannot be relicensed without the
agreement of every contributor. That is deliberate—it is what makes the
project's licence a commitment rather than a current preference. See
`docs/decisions.md`, decision 17, for the full reasoning and the only
circumstances in which it would be revisited.

At the organization level, `web_commit_signoff_required` is on, so commits made
through GitHub's web editor carry a sign-off automatically.

<!-- adversarial test for the issue-link gate; this branch is closed, not merged -->
