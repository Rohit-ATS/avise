# Organization migration runbook

Moving `avise` from a personal account to a GitHub organization, and making it a
real open-source project while you are in there.

Written to be followed in order. Every step has the same shape: **what**,
**why**, **do this**, **check it worked**. Where something might not be
available on a free organization, there is an **if blocked** line with an
alternative.

Budget about 3 hours. Nothing in here costs money.

Read alongside [`governance-runbook.md`](governance-runbook.md), which this
refers to by step number. If you have already locked `main` on the personal
repository, phase D re-applies all of it; if you have not, do this migration
**first** and then run that runbook once, against the new location.

---

## Why bother

Three things you cannot have on a personal account, all free in an
organization:

| | Personal account | Free organization |
| --- | --- | --- |
| Teams | no | yes |
| Teams in `CODEOWNERS` | no | yes |
| Audit log | no | yes |
| Org-wide default community files | no | yes |
| Separate owner role from your own login | no | yes |
| Merge queue | **rejected** (measured) | worth retesting |

The last row of substance is the one that matters: in an organization, "the
project" and "Rohit's account" stop being the same thing. That is what makes a
second maintainer possible, and a second maintainer is the only thing that makes
the review rule in `main: review` mean anything.

| Phase | Steps | What you get |
| --- | --- | --- |
| A. Decide | 1–9 | A name you will not regret, and a licence |
| B. Create the organization | 10–21 | The org, hardened before anything is in it |
| C. Transfer the repository | 22–32 | `avise` lives in the org |
| D. Reconnect everything | 33–52 | Every setting, secret and app restored |
| E. Teams and ownership | 53–62 | The `OWNERS` equivalent |
| F. Org-level controls | 63–72 | Things a personal account never had |
| G. Make it legitimate | 73–86 | Licence, description, profile, npm |
| H. Verify and roll back | 87–92 | Proof, and an escape hatch |
| I. Day one as an org | 93–96 | What changes in your routine |

---

# Phase A — Decide

Nine decisions. Get these wrong and the rest is rework, because two of them are
effectively permanent.

## Step 1 — Know that `avise` is taken on GitHub

Checked just now:

```
github.com/avise          TAKEN (a User account)
github.com/vivedly-labs      available
github.com/aviseio        available
github.com/avise-tools    available
github.com/getavise       available
```

GitHub users and organizations share one namespace, so an existing user account
named `avise` blocks an organization with that name. There is no reliable
process for reclaiming a dormant username, so treat `avise` as gone.

## Step 2 — Know that npm is still clear

```
npm  avise          available
npm  @avise/core    available
npm  @avise/cli     available
```

This matters more than the GitHub name. The npm scope is what users type
forever; the GitHub org is what they see once, in a URL. **Claim `@avise` on npm
early** (step 83) — it is unclaimed today and that will not last if the project
gets attention.

The two names do not have to match, and plenty of projects' do not.

## Step 3 — Pick the organization name

**Recommendation: `vivedly-labs`.**

- `vivedly-labs` — reads as the dev-tools org for `avise`. Conventional, obvious,
  does not look like a landing page. Pairs cleanly with the `@avise` npm scope.
- `aviseio` — the dotless `.io` convention looks dated and is easy to mistype.
- `getavise` — marketing phrasing in a URL that developers will see in `git
  remote -v` every day.
- `avise-tools` — fine, slightly redundant since `avise` is already a tool.

An organization **can** be renamed later and GitHub sets up redirects, but they
are narrower than you would hope. Measured, after renaming `avise-dev` to
`vivedly-labs`:

| Path | After the rename |
| --- | --- |
| `repos/avise-dev/avise` | **redirects** to `vivedly-labs/avise` |
| `git remote` on the old URL | **works**, via that redirect |
| `orgs/avise-dev` | **404 Not Found** — no redirect at all |

So repository paths survive and *organization* paths do not. Any script holding
`gh api orgs/<old-name>/...`—Actions policy, teams, membership, the whole of
phase B—breaks hard rather than following a redirect. That is the real cost of a
rename, and it is why `$ORG` belongs in one file you can edit once.

Rename-safe either way: hardcoded URLs in docs, README badges, npm
trusted-publisher configuration, and anyone else's CI. Treat it as a one-time
decision.

For the rest of this guide the organization is **`vivedly-labs`**
("Vivedly Labs Inc."), created 2026-12-07 and verified live. It is a company
organization that will hold more than one product, which is why team names
below are product-scoped (`avise-maintainers`, not `maintainers`)—see step 44.

**Write these to a file rather than relying on one shell staying open.** You
will cross between WSL, Git Bash and new terminals before step 96, and an unset
`$OLD` does not fail loudly{EM}it expands to nothing and builds a URL that looks
almost right:

```bash
cat > ~/.avise-migration <<'SH'
export ORG=vivedly-labs         # the organization
export OLD=Rohit-ATS/avise      # owner/repo, BOTH parts
export NEW=$ORG/avise           # owner/repo, BOTH parts

# Clone paths. Later steps say cd "$AVISE" rather than repeating these.
# WSL: swap $HOME for /mnt/c/Users/rohit to point at the Windows clone.
export AVISE="$HOME/OneDrive/ドキュメント/GitHub/avise"
export DOTGH="$HOME/OneDrive/ドキュメント/GitHub/dot-github"
SH

source ~/.avise-migration
echo "$OLD  ->  $NEW"
[ -d "$AVISE" ] || echo "AVISE does not exist: fix the path above"
```

Expect exactly `Rohit-ATS/avise  ->  vivedly-labs/avise`. **Run `source
~/.avise-migration` first in every new terminal**, including after a reboot and
when you switch between WSL and Windows. That file lives in whichever home
directory you created it in, so WSL and Git Bash each need their own copy.

`$OLD` and `$NEW` are `owner/repo`, never a bare repository name. Every
`repos/...` path in the GitHub API takes both parts, so `repos/$OLD/transfer`
must read `repos/Rohit-ATS/avise/transfer`. With `OLD=avise` it becomes
`repos/avise/transfer`, which is a different and non-existent route, and GitHub
answers `404 Not Found` rather than telling you a segment is missing.

## Step 4 — Confirm the name is still free, right before you take it

Availability changes. Check at the moment you are about to create it.

```bash
gh api "users/$ORG" --jq '.type' 2>/dev/null && echo "TAKEN" || echo "available"
```

## Step 5 — Choose the Free plan, and know what you are giving up

Free organizations include unlimited public repositories, unlimited
collaborators, unlimited Actions minutes **for public repositories**, teams,
and the audit log.

GitHub Team (about $4/user/month) adds protected branches on *private* repos,
code owners on private repos, draft pull requests on private repos, and
organization rulesets.

For a public, open-source repository, almost all of that is already free. **Pick
Free.** Step 65 tells you the one thing you will notice, and the workaround.

## Step 6 — Decide the licence now, because it blocks publishing

Right now, measured:

```
LICENSE file                         NONE
license field in all 6 package.json  MISSING
private: true in all 6 package.json  yes
GitHub reports license               null
```

Public code with no licence is **all rights reserved**. The legal default is
maximum restriction: nobody may use, modify or redistribute it. So `avise` is
not open source yet, whatever the README implies, and anybody whose employer
runs a legal review has already been told no.

**Recommendation: Apache-2.0.** MIT has no patent clause. Apache-2.0 carries an
express patent grant, which is the specific thing enterprise legal teams look
for in a tool that sits inside a build pipeline. Kubernetes, Terraform and most
infrastructure tooling are Apache-2.0 for this reason.

Phase G does the work. Decide the answer now.

## Step 7 — Decide DCO, not a CLA, and understand the cost

A **CLA** assigns you rights over contributions, which is precisely what lets a
project later relicense to BSL or go closed. A **DCO** does not: contributors
keep copyright and licence under Apache-2.0.

If you mean "free software forever", DCO is the honest instrument. It is what
Kubernetes uses, and `governance-runbook.md` step 72 already installs it.

**The cost is real: with DCO you cannot relicense later without every
contributor's permission.** That door closes the first time someone else
contributes. Accept that knowingly or pick a CLA, but do not pick DCO and
imagine you kept the option.

### Re-read this now that there is a company

When this step was first written, "you" was a person and the promise was "free
software forever". Both halves still hold{EM}but a company that intends to build
commercial AI products around an open core is the exact situation where the
closed door starts to hurt, and it is worth being deliberate rather than
inheriting the earlier answer.

The question is not "DCO or CLA". It is **what does Vivedly Labs need to be able
to do with avise in three years?**

| If the company may want to | DCO | CLA / CAA |
| --- | --- | --- |
| Keep avise Apache-2.0 forever | fine | fine |
| Sell a proprietary product that *depends on* avise | **fine** | fine |
| Relicense avise itself (BSL, dual-license, closed) | **blocked** | possible |
| Ship contributed code inside a closed product | **blocked** | possible |

Read row two carefully, because it is the one people get wrong: Apache-2.0 is
permissive, so **the company can absolutely build and sell closed products on
top of avise** without a CLA. Nothing about DCO restricts that. What DCO blocks
is changing *avise's own* licence, or absorbing someone else's contribution into
a closed codebase.

So the honest framing: DCO costs you the option to take avise itself
proprietary. If "free software forever" is a real commitment rather than a
current mood, that option is one you want to give up{EM}visibly and
irreversibly{EM}because the giving-up is what makes the promise worth anything to
the people deciding whether to contribute. A CLA on a project promising free
software forever reads as keeping the door open while saying you won't use it,
and experienced contributors read it exactly that way.

**My recommendation stays DCO**, now for a sharper reason than before: your
commercial path does not need a CLA, and the one thing a CLA would buy you is
the one thing you have publicly said you will not do.

If you disagree, decide *before* the first outside contribution, not after.
After is too late, and "after" may be one merged pull request away.

## Step 8 — Decide who owns the organization

You will be the sole owner, which recreates the single point of failure the
organization was supposed to fix. Two mitigations, neither urgent today:

- Add a second owner as soon as there is anyone to add. An organization with one
  owner and a lost credential is a support ticket, not a recovery procedure.
- Set up GitHub's account recovery for yourself now, and save the recovery codes
  somewhere that is not the laptop you log in from.

## Step 9 — Take an inventory of what exists, so you can prove nothing was lost

Run this and keep the output. It is your before-and-after comparison.

```bash
mkdir -p ../avise-migration && cd ../avise-migration
gh api "repos/$OLD" > before-repo.json
gh api "repos/$OLD/rulesets" > before-rulesets.json
gh api "repos/$OLD/labels?per_page=100" > before-labels.json
gh api "repos/$OLD/actions/permissions" > before-actions.json
gh api "repos/$OLD/actions/permissions/workflow" > before-workflow-perms.json
gh api "repos/$OLD/environments" > before-environments.json
gh api "repos/$OLD/hooks" > before-hooks.json 2>/dev/null || echo '[]' > before-hooks.json
gh secret list --repo "$OLD" > before-secrets.txt
gh variable list --repo "$OLD" > before-variables.txt 2>/dev/null || true
gh issue list --repo "$OLD" --state all --limit 200 --json number,title,state > before-issues.json
gh pr list --repo "$OLD" --state all --limit 200 --json number,title,state > before-prs.json

echo "stars:  $(jq .stargazers_count before-repo.json)"
echo "forks:  $(jq .forks_count before-repo.json)"
echo "labels: $(jq length before-labels.json)"
echo "issues: $(jq length before-issues.json)"
echo "secrets:"; cat before-secrets.txt
cd -
```

**Secrets cannot be read back**, only listed. Make sure you still have the
Anthropic key somewhere before you continue — you will be re-entering it.

---

# Phase B — Create the organization

Harden it before anything is inside it. Settings applied to an empty
organization cannot break a repository.

## Step 10 — Create it

This has no API. Use the browser:

1. https://github.com/organizations/plan
2. Choose **Free**.
3. Organization name: your `$ORG`. Contact email: yours.
4. "This organization belongs to": **My personal account**.
5. Skip the invite-members step. You will add people in phase E.

## Step 11 — Verify from the command line

```bash
gh api "orgs/$ORG" --jq '{login, plan: .plan.name, created_at, type}'
```

Expect `"plan": "free"`.

## Step 12 — Set base permissions to None

Base permission is what **every** organization member gets on **every**
repository, automatically. The default is `read`, which sounds harmless and is
the wrong default: it means adding someone to the org silently grants them
access to everything, including repositories you have not thought about yet.

```bash
gh api --method PATCH "orgs/$ORG" -f default_repository_permission='none'
gh api "orgs/$ORG" --jq '.default_repository_permission'
```

Access now comes only from explicit team membership, which is the whole point of
having teams.

Nothing is lost for a public repository: the public can already read it.

## Step 13 — Restrict who can create repositories

```bash
gh api --method PATCH "orgs/$ORG" \
  -F members_can_create_repositories=false \
  -F members_can_create_public_repositories=false \
  -F members_can_create_private_repositories=false
```

As an owner you can still create them. This stops a member spinning up a
repository that inherits none of your governance — which is exactly how an
organization's security posture quietly becomes "whatever the newest repo has".

## Step 14 — Restrict other member privileges

```bash
gh api --method PATCH "orgs/$ORG" \
  -F members_can_create_pages=false \
  -F members_can_fork_private_repositories=false \
  -F web_commit_signoff_required=true
```

`web_commit_signoff_required` at the organization level means every browser edit
in every repository carries a `Signed-off-by` line. This is your DCO backstop
and it costs nothing.

## Step 15 — Account security is each member's own business

This organization does **not** enforce two-factor authentication at the org
level. That is a deliberate choice, and it is worth knowing what it costs and
what it does not.

**What it does not cost.** Nothing in this runbook's security model depends on
it. `main` is protected by rulesets, every merge needs a passing `ci-gate` and a
review, write access is granted per team, and the bot token cannot approve a
pull request. A stolen account cannot push to `main` or merge anything on its
own. The protections are on the branch, not on the login.

**What it does cost.** An attacker who takes over a maintainer's account can
open pull requests, comment, label, and read anything the account can read—and
if that account is yours, it holds the admin bypass until step 62. So:

- **Turn 2FA on for your own account anyway.** It is the single highest-value
  thing you can do for this project's security, and it needs no org policy:
  https://github.com/settings/security. Save the recovery codes offline, not on
  the laptop with the authenticator on it.
- **Recommend it, in writing, to anyone you give write access to.** Step 61 adds
  a maintainer; ask them then. Asking is not the same as enforcing, and that is
  the trade being made here.

If you later change your mind, the control is one call—but read the warning
first, because it is not reversible in effect:

```bash
# DANGER: this immediately removes every member without 2FA enabled,
# with no grace period and no notification first.
# gh api --method PATCH "orgs/$ORG" -F two_factor_requirement_enabled=true
```

The least painful moment to enable it is while you are the only member, since
there is nobody to remove. The most painful is after a team exists.

## Step 16 — Set the Actions policy for the whole organization

This is the organization-wide version of what `bootstrap.mjs` does per
repository, and it is the single most valuable org-level control you get.

**These two calls are ordered, and the order is not optional.** The
`selected-actions` endpoint does not exist until the policy is `selected`. Run
the second one first and GitHub answers:

```
HTTP 409  All actions and workflows are allowed on this organization
```

That message describes the *current* state, not a permission problem—it is
telling you the allowlist has nowhere to live yet. So: switch the mode, confirm
it switched, then fill the list.

**16a — switch the mode.**

```bash
gh api --method PUT "orgs/$ORG/actions/permissions" \
  -f enabled_repositories='all' \
  -f allowed_actions='selected'
```

**16b — confirm it switched, before going on.**

```bash
gh api "orgs/$ORG/actions/permissions" --jq '.allowed_actions'
```

This must print `selected`. If it prints `all`, step 16a did not take—stop and
read the troubleshooting below rather than retrying 16c, which will only give
you the same 409.

**16c — fill the allowlist.**

```bash
gh api --method PUT "orgs/$ORG/actions/permissions/selected-actions" --input - <<'JSON'
{
  "github_owned_allowed": true,
  "verified_allowed": true,
  "patterns_allowed": [
    "anthropics/claude-code-action@*",
    "ossf/scorecard-action@*",
    "step-security/harden-runner@*"
  ]
}
JSON

gh api "orgs/$ORG/actions/permissions/selected-actions"
```

The read-back is the real check. Expect your three patterns and both `true`s.

What this buys: a workflow in any repository here can only use GitHub's own
actions, verified-creator actions, and the three you named. Someone adding
`uses: random-person/thing@main` gets a hard failure rather than a shell on your
runner.

### If 16a fails or 16b still prints `all`

Work through these in order. Each is a different cause with a different fix.

**403, "You must be an org admin or have the actions policies fine-grained
permission".** Your token lacks the `admin:org` scope. The scope is separate
from being an owner—you can be an owner and still have a token that cannot do
this:

```bash
gh auth refresh -h github.com -s admin:org
gh api "orgs/$ORG/actions/permissions" --jq '.allowed_actions'   # should read now
```

**403 but the refresh does not help.** Check you are actually an owner, not a
member:

```bash
gh api "orgs/$ORG/memberships/$(gh api user --jq .login)" --jq '{role, state}'
```

Expect `role: "admin"`. A `member` cannot set org Actions policy.

**16a returns 200 but 16b still prints `all`.** Something above the organization
is overriding it. If the org belongs to an enterprise, the enterprise policy
wins and the org-level call is silently ineffective. Set it at
**Enterprise → Policies → Actions** instead, or accept the fallback below.
A standalone Free org has nothing above it, so this should not happen—if it
does, set it in the browser at
`https://github.com/organizations/$ORG/settings/actions` and re-read, which also
tells you whether the UI offers the option at all.

**The `selected` option is missing from the browser UI entirely.** Then it is
not available to you, and the fallback is the answer.

### Fallback, if `selected` is genuinely unavailable

Leave the policy at `all` and lean on the repository-level controls, which are
not org features and cost nothing:

- `sha_pinning_required` on the repository (`bootstrap.mjs` sets it). A pinned
  SHA cannot be re-pointed under you, which is the actual attack—see
  tj-actions/changed-files, March 2025.
- The `sensitive-path` check from `governance-runbook.md` step 61, which makes
  any edit to `.github/workflows/**` require the `approved/infra-change` label.

Together those cover the realistic threat. An org allowlist is a better
*preventive* control, but a human reading every workflow diff is a stronger one,
and the fallback gives you that.

## Step 17 — Make the default Actions token read-only, organization-wide

```bash
gh api --method PUT "orgs/$ORG/actions/permissions/workflow" --input - <<'JSON'
{ "default_workflow_permissions": "read", "can_approve_pull_request_reviews": false }
JSON
gh api "orgs/$ORG/actions/permissions/workflow"
```

`can_approve_pull_request_reviews: false` must stay false forever. A workflow
that can approve pull requests can approve the one that added it.

## Step 18 — Require approval for fork pull request workflows

This one has no stable API and it is one of the most important settings on the
page, so do it by hand and do not skip it.

**Go straight here** (substitute your org, or run the `echo` to print your own
link):

```bash
echo "https://github.com/organizations/vivedly-labs/settings/actions"
```

That is the same page as step 16, reached by **your avatar → Your
organizations → `$ORG` → Settings → Actions → General** in the left
sidebar. Note it is the *organization's* settings, not the repository's—at this
point in the runbook the repository has not moved yet, and setting it on the org
means it also covers every repository you create later.

Scroll past **Actions permissions** (what you just set in step 16) and
**Artifact and log retention**. The section you want is
**Fork pull request workflows from outside collaborators**, with three radio
buttons:

| Option | What it means |
| --- | --- |
| Require approval for first-time contributors who are new to GitHub | Weakest—only brand-new accounts are gated |
| **Require approval for first-time contributors** | **The default, and the one to keep** |
| Require approval for all outside collaborators | Strictest; every fork PR waits for you, every time |

Keep the middle one. Choose the third if you would rather click Approve on every
contributor's every push than risk missing one—with no contributors yet, that
costs you nothing today and is easy to relax later.

Click **Save** under that section. Each section on this page saves
independently, so saving one does not save the others.

Why it matters: without it, a stranger's very first pull request can run
workflows on your runners before any human has read the diff. That is the entry
point for most Actions abuse — crypto mining at the cheap end, secret
exfiltration at the expensive end.

**Verification is by eye, on that page.** There is no `gh` command that reports
this one: the REST API covers the adjacent
`actions/permissions/fork-pr-workflows-private-repos` setting, which is a
*different* control and does not apply to a public repository. Do not read that
endpoint and conclude this is set.

While you are on the page, the **Workflow permissions** section at the bottom is
step 17—if you already ran that call, confirm it shows **Read repository
contents and packages permissions** with the pull-request approval box
unchecked.

## Step 19 — Enable security features at the organization level

```bash
gh api --method PATCH "orgs/$ORG" \
  -F advanced_security_enabled_for_new_repositories=true \
  -F secret_scanning_enabled_for_new_repositories=true \
  -F secret_scanning_push_protection_enabled_for_new_repositories=true \
  -F dependabot_alerts_enabled_for_new_repositories=true \
  -F dependabot_security_updates_enabled_for_new_repositories=true \
  -F dependency_graph_enabled_for_new_repositories=true
```

Now every future repository starts protected instead of starting open and
waiting for someone to remember.

**If some fields are rejected:** apply the ones that work and set the rest per
repository with `bootstrap.mjs`. GitHub moves these between plans; a rejection
here is a plan limit, not a mistake on your part.

## Step 20 — Write the organization profile

This is the first thing a human sees, and it is the cheapest legitimacy you will
ever buy.

```bash
gh api --method PATCH "orgs/$ORG" \
  -f name='Avise' \
  -f description='Coordination for parallel AI coding agents. Agents declare what they will change before changing it.' \
  -f blog='https://github.com/'"$ORG"'/avise' \
  -f location='' \
  -f email=''
```

Leave `location` and `email` empty rather than putting a home address or a
personal inbox on a public page.

## Step 21 — Verify the organization before putting anything in it

```bash
gh api "orgs/$ORG" --jq '{
  login, description,
  base_permission: .default_repository_permission,
  members_can_create_repos: .members_can_create_repositories,
  web_signoff: .web_commit_signoff_required
}'
```

Expect `base_permission: "none"`, `members_can_create_repos: false`,
`web_signoff: true`.

---

# Phase C — Transfer the repository

## Step 22 — Understand what survives and what does not

This is the part people get wrong, so it is worth reading before you act.

**Survives the transfer:**

- All git history, branches and tags
- Issues, pull requests and their comments
- Labels, milestones
- Stars, watchers, forks
- Releases and their assets
- **Redirects from the old URL** — existing clones keep working, and
  `github.com/Rohit-ATS/avise` forwards

**Does not survive, or must be verified:**

- **Actions secrets.** Re-add them. This is why step 9 told you to keep the key.
- **Rulesets and branch protection.** Re-apply from git — trivial, you have the
  script.
- **GitHub App installations.** Apps are installed per account. DCO and anything
  else must be reinstalled on the organization.
- **Actions settings.** They now inherit organization policy, which you set in
  phase B.
- **Environments and their protection rules.** Recreate.
- **Webhooks.** Verify; re-add if missing.
- **Scorecard published results.** The badge URL changes.
- **npm trusted publishers.** They reference `owner/repo`, so they break.
- **Codespaces secrets and Pages settings**, if you use them.

## Step 23 — Make sure your working tree is clean and pushed

A transfer does not touch your local clone, but you want a known-good state to
compare against.

**Do this in the clone that holds your work.** You have two, and they do not
hold the same thing: the Windows clone under OneDrive has the governance files
(`.github/`, `scripts/github/`, the runbooks); the WSL clone at `~/dev/avise`
has only committed code. Pushing from the wrong one pushes nothing.

A Windows path is not a path in WSL. Pick the line for the shell you are in:

```bash
# Windows, Git Bash or PowerShell:
cd "$HOME/OneDrive/ドキュメント/GitHub/avise"

# WSL, reaching the Windows clone through /mnt:
cd "/mnt/c/Users/rohit/OneDrive/ドキュメント/GitHub/avise"

# WSL, its own clone:
cd ~/dev/avise
```

Later steps write `cd "$AVISE"` rather than repeating that. **`$AVISE` comes
from `~/.avise-migration`, which you wrote in step 3** {EM} so the only thing to do
here is source it:

```bash
source ~/.avise-migration
cd "$AVISE" && git rev-parse --show-toplevel
```

If that file does not exist, or you are in WSL and it points at a Windows path,
go back to step 3. WSL and Git Bash have different home directories and each
needs its own copy.

**An unset `$AVISE` fails quietly and strangely.** `cp "$AVISE/SECURITY.md" .`
becomes `cp /SECURITY.md .` and reports `cannot stat '/SECURITY.md'`, which
reads like the source file is missing rather than like the variable is empty.
Any step here that mentions a missing file at a path starting with a bare `/`
means you did not source the file.

If `cd` fails, **stop**. In a pasted multi-line block bash runs the rest anyway,
in whatever directory you were already in, and the output looks plausible{EM}that
is how you end up reading one clone's status while believing it is the other's.

```bash
git rev-parse --show-toplevel   # confirm you are where you think you are
git status --short
git log --oneline -1
```

Now reconcile with the remote **before** pushing. Someone has usually touched
the repository in the browser{EM}adding a security policy or a licence through
GitHub's own UI makes a real commit you do not have:

```bash
git fetch origin
git rev-list --left-right --count main...origin/main
```

That prints two numbers, `local-only` then `remote-only`.

| Output | Meaning | Do this |
| --- | --- | --- |
| `0  0` | in sync | nothing; go to step 24 |
| `n  0` | you are ahead | `git push origin main` |
| `0  n` | remote is ahead | `git merge --ff-only origin/main`, then push if needed |
| `n  m` | diverged | `git pull --rebase origin main`, resolve, then push |

A `! [rejected] main -> main (fetch first)` on push is the third or fourth row.
It is not a permissions problem and force-pushing is not the fix.

**The collision to watch for.** If the remote commit *adds* a file you also have
untracked locally{EM}`SECURITY.md`, `LICENSE`, `CODE_OF_CONDUCT.md` are the usual
suspects, because GitHub's community-standards UI creates them from templates{EM}
the merge refuses with *"untracked working tree file would be overwritten"*.
Do **not** delete your copy. Keep both, then decide:

```bash
mv SECURITY.md SECURITY.md.mine
git merge --ff-only origin/main      # take the remote commit
mv -f SECURITY.md.mine SECURITY.md   # put your version back on top
git diff SECURITY.md                 # read it: which one is real?
```

GitHub's templates are unedited placeholders{EM}the security one ships with
"Use this section to tell people about which versions..." and a version table of
`5.1.x` and `4.0.x`. Yours is the real policy. Committing over the template
keeps the history linear and needs no force-push.

```bash
git push origin main        # if main is not yet locked
```

## Step 24 — Transfer

**Preflight.** This step moves the repository and is not a thing you undo
cleanly, so check the inputs before firing it:

```bash
source ~/.avise-migration

[ -n "$OLD" ] && [ -n "$ORG" ] || echo "ABORT: OLD or ORG is empty"
case "$OLD" in */*) ;; *) echo "ABORT: OLD must be owner/repo, got '$OLD'";; esac
gh api "repos/$OLD" --jq '"source OK: " + .full_name'
gh api "orgs/$ORG/memberships/$(gh api user --jq .login)" --jq '"your org role: " + .role'
gh api "repos/$ORG/avise" --jq .full_name 2>/dev/null \
  && echo "ABORT: a repo already exists at that destination" \
  || echo "destination free"
```

You want `source OK: Rohit-ATS/avise`, `your org role: admin`, and
`destination free`. Anything else, fix it before going on.

**The transfer.**

```bash
gh api --method POST "repos/$OLD/transfer" -f new_owner="$ORG"
```

**If it returns 404 "Not Found":** almost always `$OLD` is unset or is a bare
name, so the path has too few segments—the preflight above catches this. It can
also mean the token cannot see the repository at all; check
`gh api "repos/$OLD" --jq .full_name` on its own. A 404 here is a bad *route*,
not a refused *action*, so it says nothing about your permissions.

**If it returns 403:** you need to be an owner of `$ORG` *and* have repository
creation rights there. You disabled member creation in step 13, but owners are
exempt — confirm you are an owner:
`gh api "orgs/$ORG/memberships/$(gh api user --jq .login)" --jq .role`

**If it returns 422 "name already exists":** something named `avise` is already
in the organization.

## Step 25 — Confirm it landed

Transfers are usually instant but can take a minute on a large repository.

```bash
sleep 10
gh api "repos/$NEW" --jq '{full_name, visibility, stars: .stargazers_count, forks: .forks_count}'
```

## Step 26 — Confirm the old URL redirects

```bash
gh api "repos/$OLD" --jq '.full_name'    # should now print the NEW name
curl -sI "https://github.com/$OLD" | head -1
```

GitHub keeps the redirect indefinitely, so nobody's existing clone or bookmark
breaks. You should still update your own remotes (step 33) — redirects work but
they hide where you actually are.

## Step 27 — Confirm nothing was lost

Compare against the inventory from step 9.

```bash
cd ../avise-migration
gh api "repos/$NEW" > after-repo.json
gh api "repos/$NEW/labels?per_page=100" > after-labels.json
gh issue list --repo "$NEW" --state all --limit 200 --json number,title,state > after-issues.json

echo "stars  before=$(jq .stargazers_count before-repo.json)  after=$(jq .stargazers_count after-repo.json)"
echo "forks  before=$(jq .forks_count before-repo.json)        after=$(jq .forks_count after-repo.json)"
echo "labels before=$(jq length before-labels.json)            after=$(jq length after-labels.json)"
echo "issues before=$(jq length before-issues.json)            after=$(jq length after-issues.json)"
cd -
```

Every pair must match.

## Step 28 — Check what the transfer silently dropped

```bash
gh secret list --repo "$NEW"                       # probably empty now
gh api "repos/$NEW/rulesets" --jq 'length'          # probably 0
gh api "repos/$NEW/environments" --jq '.total_count'
gh api "repos/$NEW/actions/permissions"
```

Write down what is missing. Phase D restores all of it.

## Step 29 — Set the repository description and topics

Measured earlier: `description: null`, `topics: []`. This is five minutes of
work and it is the difference between a repository people can find and one they
cannot.

```bash
gh api --method PATCH "repos/$NEW" \
  -f description='Coordination layer for parallel AI coding agents. Declare scopes before writing; colliding plans are blocked pre-write, not at merge.' \
  -f homepage="https://github.com/$ORG/avise"

gh api --method PUT "repos/$NEW/topics" --input - <<'JSON'
{ "names": [
  "ai-agents", "mcp", "model-context-protocol", "developer-tools",
  "coordination", "claude-code", "agentic-ai", "typescript", "sqlite",
  "git-worktree", "concurrency", "conflict-resolution"
]}
JSON
gh api "repos/$NEW" --jq '{description, topics}'
```

Topics are how GitHub's own search and the MCP/agent-tooling lists find you.
`mcp` and `model-context-protocol` are the two that matter most here.

## Step 30 — Enable the repository's security features

These may have reset to organization defaults.

```bash
gh api --method PATCH "repos/$NEW" --input - <<'JSON'
{ "security_and_analysis": {
    "secret_scanning": { "status": "enabled" },
    "secret_scanning_push_protection": { "status": "enabled" },
    "secret_scanning_non_provider_patterns": { "status": "enabled" },
    "secret_scanning_validity_checks": { "status": "enabled" }
}}
JSON
gh api --method PUT "repos/$NEW/vulnerability-alerts"
gh api --method PUT "repos/$NEW/automated-security-fixes"
gh api "repos/$NEW" --jq '.security_and_analysis'
```

## Step 31 — Enable discussions and issues deliberately

```bash
gh api --method PATCH "repos/$NEW" \
  -F has_issues=true -F has_projects=true -F has_wiki=false -F has_discussions=true
```

Discussions are worth turning on for a tool like this: "how do I wire this into
X" is a discussion, not a bug, and keeping those out of the issue tracker is
what makes `triage/accepted` meaningful.

A wiki stays off — it is writable content outside your review rules.

## Step 32 — Point the tooling at the new location

Every script in `scripts/github/` reads `AVISE_REPO`. Set it once.

```bash
export AVISE_REPO="$NEW"
node scripts/github/check-governance.mjs
```

It will report plenty of problems. That is correct — phase D fixes them.

---

# Phase D — Reconnect everything

Twenty steps, mostly mechanical. The point is that nothing is left pointing at
the old location, because a half-migrated repository is worse than either state.

## Step 33 — Update your Windows clone's remote

```bash
cd "$AVISE"   # see step 23; in WSL this is a /mnt/c path, not a c:/ one
git remote set-url origin "https://github.com/$NEW.git"
git remote -v
git fetch origin && git status
```

## Step 34 — Update your WSL clone's remote

You have **two** clones. The WSL one at `~/dev/avise` is the one CooperBench
work happens next to, and it will keep working through the redirect, which is
exactly how it ends up forgotten and confusing.

```bash
wsl.exe -d Ubuntu-24.04 -- bash -lc 'cd ~/dev/avise && git remote set-url origin https://github.com/'"$NEW"'.git && git remote -v && git fetch origin && git log --oneline -1'
```

## Step 35 — Re-add the Anthropic secret

```bash
gh secret set ANTHROPIC_API_KEY --repo "$NEW"
gh secret list --repo "$NEW"
```

**Better idea while you are here:** set it at the organization level instead, so
future repositories share one key and one rotation.

```bash
gh secret set ANTHROPIC_API_KEY --org "$ORG" --visibility selected --repos avise
gh secret list --org "$ORG"
```

Organization secrets with `--visibility selected` are strictly better than
per-repository copies: one place to rotate, and an explicit list of who can see
it.

## Step 36 — Re-apply the repository settings

```bash
node scripts/github/bootstrap.mjs            # read the plan
node scripts/github/bootstrap.mjs --apply
```

This restores squash-only merging, auto-merge, branch deletion on merge,
SHA-pinning enforcement, the read-only Actions token, and every label. It is
idempotent, so anything that survived the transfer is left alone.

## Step 37 — Verify the labels survived

Labels are repository data and normally transfer. Confirm, because the bots
reference them by name.

```bash
gh label list --repo "$NEW" --limit 100 | wc -l
```

Expect roughly 42 if you did `governance-runbook.md` step 24, or 24 if you have
not yet.

## Step 38 — Update `CODEOWNERS` to use the organization

`@Rohit-ATS` still works, but the point of the move is that ownership is not
your personal login. Phase E creates the teams; for now point at the
organization so nothing is broken in between.

```bash
cd "$AVISE"   # see step 23; in WSL this is a /mnt/c path, not a c:/ one
git switch -c ci/org-migration
```

Edit `.github/CODEOWNERS` and replace every `@Rohit-ATS` with
`@vivedly-labs/avise-maintainers` (your `$ORG`). Do not apply the rulesets until the team
exists in step 54, or `require_code_owner_review` has nobody to ask and every
pull request blocks.

## Step 39 — Update the issue template URLs

`.github/ISSUE_TEMPLATE/config.yml` hardcodes the old owner. Fix both links:

```bash
sed -i "s|Rohit-ATS/avise|$NEW|g" .github/ISSUE_TEMPLATE/config.yml
grep -n "url:" .github/ISSUE_TEMPLATE/config.yml
```

## Step 40 — Update every other hardcoded reference

```bash
grep -rn "Rohit-ATS" --include="*.md" --include="*.yml" --include="*.json" \
  --include="*.mjs" . | grep -v node_modules
```

Expect hits in `SECURITY.md`, `CONTRIBUTING.md`, `docs/governance.md`,
`docs/governance-runbook.md` and `scripts/github/*.mjs` defaults. Replace them:

**Do not run a blanket `sed` over the whole tree.** These two runbooks
deliberately quote the *old* path—`export OLD=Rohit-ATS/avise`, the rollback in
step 94, the redirect notes, and the `sed` command you are reading right now.
A tree-wide replace rewrites its own instructions into a no-op and breaks the
rollback. Exclude `docs/`:

```bash
grep -rl "Rohit-ATS/avise" --include="*.md" --include="*.yml" --include="*.mjs" . \
  | grep -v node_modules | grep -v '^./docs/' \
  | xargs sed -i "s|Rohit-ATS/avise|$NEW|g"
```

Then handle `docs/` by hand, because only some of it should change:

```bash
grep -rn "Rohit-ATS" docs/
```

| Keep as the old name | Change to `$NEW` |
| --- | --- |
| `export OLD=...` in step 3 | live-repo `gh api repos/...` commands |
| the redirect and rename notes | the Scorecard badge URL |
| the rollback commands in step 94 | the clone URL in CONTRIBUTING |
| the worked `404` example in step 3 | the npm trusted-publisher owner |

What should print nothing afterwards is the narrower check—references that are
*meant* to point at the live repository:

```bash
grep -rn "Rohit-ATS/avise" --include="*.md" --include="*.yml" --include="*.mjs" . \
  | grep -v node_modules | grep -v '^./docs/'
```

## Step 41 — Add `repository` fields to every `package.json`

npm shows a "Repository" link from this, and provenance attestation in step 85
requires it to match where the build ran.

```bash
node -e '
const { readFileSync, writeFileSync, existsSync } = require("fs");
// Derived from the remote, so it works whether or not $NEW is exported.
// Do NOT hand-substitute here: "process.env.vivedly-labs/avise" is a syntax error.
const repo = process.env.NEW || require("child_process")
  .execSync("git remote get-url origin").toString().trim()
  .replace(/^.*github[.]com[:\/]/, "").replace(/[.]git$/, "");
if (!/^[^\/]+\/[^\/]+$/.test(repo)) {
  console.error("ABORT: need owner/repo, got: " + JSON.stringify(repo));
  process.exit(1);
}
console.log("using repo:", repo);
for (const d of ["core","ledger","server","cli","hooks"]) {
  const f = `packages/${d}/package.json`;
  if (!existsSync(f)) continue;
  const p = JSON.parse(readFileSync(f, "utf8"));
  p.repository = { type: "git", url: `git+https://github.com/${repo}.git`, directory: `packages/${d}` };
  p.homepage = `https://github.com/${repo}#readme`;
  p.bugs = { url: `https://github.com/${repo}/issues` };
  writeFileSync(f, JSON.stringify(p, null, 2) + "\n");
  console.log("updated", f);
}'
```

## Step 42 — Commit and push the reference updates

`main` is not protected in the new location yet, so this one can go direct.

```bash
git add -A
git commit -m "ci, docs: point everything at the vivedly-labs organization"
git push -u origin ci/org-migration
gh pr create --repo "$NEW" --fill
```

## Step 43 — Merge it

**Note the `--admin`.** Without it `gh` refuses:

```
X Pull request vivedly-labs/avise#7 is not mergeable: the base branch policy
  prohibits the merge.
```

That is the review rule, and it is working. `main: review` grants admins a
`pull_request` bypass precisely so one person can merge their own work (see
step 61), but `gh` will not use an available bypass unless you ask for it. The
flag is not a way around the rules; it is how you invoke the bypass that is
already configured. `main: integrity` has no bypass at all, so a failing check
or a non-linear history still refuses with `--admin`.

After step 62 removes the bypass, drop the flag {EM} by then a second maintainer's
approval is what unblocks the merge, and `--admin` would have nothing to use.

```bash
gh pr merge --repo "$NEW" --squash --delete-branch --admin
git switch main && git pull
```

## Step 44 — Let CI run once in the new location

Required status checks can only name a check GitHub has already seen **in this
repository**. The transfer does not carry that knowledge over, so the workflows
must run here before you can require them. This is the same ordering constraint
as `governance-runbook.md` step 6.

```bash
gh run list --repo "$NEW" --limit 10
gh run watch --repo "$NEW"
```

## Step 45 — Confirm the check names GitHub now knows

```bash
gh api "repos/$NEW/commits/main/check-runs" --jq '.check_runs[].name' | sort -u
```

Expect `ci-gate`, both `test (...)` entries, `analyze (javascript-typescript)`,
and `audit` if `governance-drift.yml` ran.

`hold-check`, `conventions` and `dependency-review` only run on pull requests —
the one you merged in step 43 should have registered them. If not, open a
throwaway pull request as in `governance-runbook.md` step 33.

## Step 46 — Recreate the release environment

```bash
gh api --method PUT "repos/$NEW/environments/release" --input - <<'JSON'
{
  "wait_timer": 10,
  "deployment_branch_policy": { "protected_branches": true, "custom_branch_policies": false }
}
JSON
gh api "repos/$NEW/environments" --jq '.environments[].name'
```

## Step 47 — Reinstall the GitHub Apps

App installations belong to an account, so they did not come with the
repository. Reinstall each on the organization, selecting only `avise`:

- **DCO** — https://github.com/apps/dco

That is the whole list. Allstar used to be here; the hosted app was retired in
August 2026 and its install page 404s. See step 66.

```bash
# Note the endpoint. repos/{owner}/{repo}/installation needs a GitHub App JWT,
# not your user token, and answers 401 "A JSON web token could not be decoded".
# A "|| echo no app installed yet" fallback then reports nothing installed even
# when apps ARE installed. Ask the organization instead:
gh api "orgs/$ORG/installations" \
  --jq '.installations[] | {app_slug, repository_selection}'

**Read `repository_selection` carefully.** `all` means every repository in the
organization. `selected` means specific ones—and an app installed on the
organization but not granted this repository produces no check at all, silently.
There is no error to notice; the check simply never appears on a pull request.

Verify per repository by looking for the check itself, which is the only
reliable signal:

```bash
gh pr list --repo "$NEW" --json number,statusCheckRollup \
  --jq '.[] | "PR \(.number): " + ([.statusCheckRollup[].name] | join(", "))'
```

If you installed the DCO app and `DCO` is absent from that list, it is installed
on the organization without access to this repository. Fix it at
`https://github.com/organizations/$ORG/settings/installations` → the app
→ **Repository access**.

```

## Step 48 — Verify webhooks

```bash
gh api "repos/$NEW/hooks" --jq '.[] | {url: .config.url, active}'
# Only if you took the step 9 inventory. If you skipped it there is nothing to
# compare against, and that is the answer—do not read a missing directory as
# "there were no webhooks before".
[ -f ../avise-migration/before-hooks.json ] \
  && jq '.[] | .config.url' ../avise-migration/before-hooks.json \
  || echo "no step 9 inventory: compare by hand, or accept the gap"
```

If the before list had entries the after list does not, re-add them.

## Step 49 — Re-apply the rulesets

Only now, with the check names registered. Create them inert first and read them
back, exactly as before.

```bash
node scripts/github/rulesets.mjs apply --enforcement=disabled
node scripts/github/rulesets.mjs show
```

## Step 50 — Enforce them

```bash
node scripts/github/rulesets.mjs apply
node scripts/github/rulesets.mjs show
```

Both must read `(active)`.

## Step 51 — Run the governance audit

```bash
node scripts/github/check-governance.mjs
```

Work through anything it reports until it prints `Governance matches git. No
drift.`

The likely remaining complaints: `ruleset-missing` if you skipped step 50,
`orphan-required-check` if a check has not run here yet, and the
`codeowners-count` note about one owner — which phase E addresses.

## Step 52 — Attack it, in the new location

Protection you have not attacked is protection you are guessing about. All three
of these **must** fail.

```bash
git switch main && git pull
# Stop if anything is uncommitted. "git commit -am" below would sweep unrelated
# work into the test commit, and "git reset --hard" would then destroy it.
git status --porcelain          # must print nothing; stash first if it does

# An empty commit touches no files, so a mistake here costs nothing.
git commit --allow-empty -m "test: direct push"
git push origin main            # must be REFUSED: GH013, rule violations
git reset --hard origin/main

# Attack 2 needs a history that actually diverges. Running `git push --force`
# straight after that reset answers "Everything up-to-date" and tests nothing:
# local and origin are identical, so there is no force to apply. Rewind first.
git reset --hard HEAD~1         # local main now diverges from origin
git push --force origin main    # must be REFUSED
git reset --hard origin/main    # put it back

git push origin --delete main   # must be REFUSED
```

**What a pass looks like.** All three refused, the first with:

```
remote: error: GH013: Repository rule violations found for refs/heads/main.
remote:   - 3 of 3 required status checks are expected.
remote:   - Changes must be made through a pull request.
! [remote rejected] main -> main (push declined due to repository rule violations)
```

Two independent reasons, either sufficient on its own. Note that **you** are
refused, as the owner: `main: integrity` has `bypass_actors: []`, so those rules
apply to nobody at all. The review rule is the one carrying an admin bypass, and
step 62 removes it once a second maintainer exists.

Branch deletion is refused twice over—by the `deletion` rule, and by GitHub
declining to delete a default branch regardless.

If any succeeded, the rulesets did not apply. Go back to step 50, and check
`enforcement` is `active` rather than `evaluate`:

```bash
gh api "repos/$NEW/rulesets" --jq '.[] | {name, enforcement}'
```

---

# Phase E — Teams and ownership

This is the `OWNERS` equivalent, and the reason you moved.

## Step 53 — Understand the reviewer/approver split

Kubernetes separates **reviewers** (check the code is correct) from
**approvers** (accept responsibility for the area). GitHub has no native
equivalent, but team permissions get you most of the way:

- **approvers** get `maintain` — can approve, merge, manage issues; cannot
  change repository settings or delete the repo.
- **reviewers** get `triage` — can label, assign, close issues, and leave
  review comments; **cannot push**.

### The limit of `triage`, which GitHub does not make obvious

A `triage` member can *write* a review and click Approve, and it will appear in
the pull request. **It does not count toward `required_approving_review_count`,
and it does not satisfy `require_code_owner_review`.** GitHub's own role table
is explicit:

| Capability | Read | Triage | Write | Maintain | Admin |
| --- | --- | --- | --- | --- | --- |
| Approve or request changes with required reviews | no | **no** | yes | yes | yes |
| Merge a pull request | no | **no** | yes | yes | yes |
| Act as a designated code owner | no | **no** | yes | yes | yes |

So `triage` is a genuine triage role — labels, assignment, closing, comments —
and not a reviewing role in the sense the ruleset means. Decide which you
actually want:

| What you want the person to do | Give them |
| --- | --- |
| Label, assign, close, comment on reviews | `triage` |
| Approve so that the merge is unblocked | `write` minimum |
| Approve, merge, and own an area | `maintain` |
| Appear in `CODEOWNERS` and satisfy that rule | `write` minimum |

**A team named in `CODEOWNERS` with only `triage` is worse than useless:** the
file passes validation, GitHub requests the review, the person approves, and the
merge stays blocked with no explanation of why. Put a team in `CODEOWNERS` only
if it has `write` or above.

Review authority and write authority *are* different things, and conflating them
is why projects hand out access they regret — but GitHub does not let you
separate them for the purpose of satisfying a required review. Accept that, or
do the separation socially: give `write` and write down who reviews what.

## Step 54 — Create the teams

```bash
gh api --method POST "orgs/$ORG/teams" -f name='avise-maintainers' \
  -f description='Can approve and merge any change' -f privacy='closed'
gh api --method POST "orgs/$ORG/teams" -f name='avise-reviewers' \
  -f description='Reviews code; approval comes from maintainers' -f privacy='closed'
gh api --method POST "orgs/$ORG/teams" -f name='avise-core-approvers' \
  -f description='Owns packages/core, the deterministic referee' -f privacy='closed'
gh api "orgs/$ORG/teams" --jq '.[] | {slug, description}'
```

`privacy: closed` means the team is visible to organization members — which you
want, so contributors can see who to ask.

## Step 55 — Grant the teams access to the repository

```bash
gh api --method PUT "orgs/$ORG/teams/avise-maintainers/repos/$NEW"    -f permission='maintain'
gh api --method PUT "orgs/$ORG/teams/avise-core-approvers/repos/$NEW" -f permission='maintain'
gh api --method PUT "orgs/$ORG/teams/avise-reviewers/repos/$NEW"      -f permission='triage'
gh api "repos/$NEW/teams" --jq '.[] | {slug, permission}'
```

Note nobody gets `admin` except organization owners. Admin can change
protection, and protection is supposed to come from git.

## Step 56 — Add yourself to the teams

Organization owners are not automatically team members, and `CODEOWNERS`
resolves through teams.

```bash
ME=$(gh api user --jq .login)
gh api --method PUT "orgs/$ORG/teams/avise-maintainers/memberships/$ME"    -f role='maintainer'
gh api --method PUT "orgs/$ORG/teams/avise-core-approvers/memberships/$ME" -f role='maintainer'
gh api "orgs/$ORG/teams/avise-maintainers/members" --jq '.[].login'
```

## Step 57 — Rewrite `CODEOWNERS` with teams

The last matching line wins, so narrowest rules go at the bottom.

```bash
cat > .github/CODEOWNERS <<EOF
# Every path needs a named owner, and the branch ruleset requires an owner's
# review. Teams rather than individuals, so ownership survives any one person
# being unavailable.

*                               @$ORG/avise-maintainers

# The referee and the purity rule are what a wrong change quietly breaks.
/packages/core/                 @$ORG/avise-core-approvers
/scripts/check-core-purity.mjs  @$ORG/avise-core-approvers

# Anything that can grant itself permissions or spend money.
/.github/                       @$ORG/avise-maintainers
/.github/workflows/             @$ORG/avise-maintainers
/.github/rulesets/              @$ORG/avise-maintainers
/scripts/github/                @$ORG/avise-maintainers
/docs/decisions.md              @$ORG/avise-maintainers
EOF
cat .github/CODEOWNERS
```

## Step 58 — Land it and check GitHub accepts the owners

A `CODEOWNERS` file naming a team that cannot read the repository is **silently
ignored**, which means `require_code_owner_review` has nobody to ask and is
quietly satisfied by nothing. GitHub reports parse errors through an API.

```bash
git switch -c ci/codeowners-teams
git add .github/CODEOWNERS
git commit -m "ci: own paths by team rather than by person"
git push -u origin ci/codeowners-teams
gh pr create --repo "$NEW" --fill --label "approved/infra-change"
gh api "repos/$NEW/codeowners/errors" --jq '.errors'
```

**`.errors` must be an empty array.** If it lists anything, the team slug is
wrong or the team lacks repository access — fix before merging.

## Step 59 — Confirm review requests now route to a team

On that pull request, the reviewers panel should show the `maintainers` team
requested automatically. If it shows nothing, `CODEOWNERS` is not being applied.

```bash
gh pr view --repo "$NEW" --json reviewRequests --jq '.reviewRequests'
```

## Step 60 — Merge it and re-audit

```bash
gh pr merge --repo "$NEW" --squash --delete-branch --admin
node scripts/github/check-governance.mjs
```

## Step 61 — Invite a second maintainer, when you have one

This is the step everything else exists to make possible.

### Running with one person, indefinitely

**You can, and the system is built for it.** Nothing here breaks with a single
maintainer; step 62 is the only step that requires a second, and it is optional
until you have one.

What holds you today, with the admin bypass in place:

| Rule | Applies to you? |
| --- | --- |
| Every change goes through a pull request | **yes** |
| `ci-gate`, `hold-check`, CodeQL must pass | **yes** |
| Linear history; no force-push; no branch deletion | **yes** |
| Signed-off commits (DCO) | **yes** |
| `conventions`: commit shape, file types, dependency allowlist | **yes** |
| An *approving review* from someone else | **no** — this is the bypass |

Only the review requirement is bypassed, and only in `pull_request` mode, which
means you still cannot push to `main` directly — you open a pull request, CI
must go green, and then you may merge it yourself without an approval.
`main: integrity` carries `bypass_actors: []`, so its rules bind you as
completely as anyone.

**Why the bypass has to exist.** GitHub never lets anyone approve their own pull
request — not the owner, not an admin, under no setting. With one collaborator,
"require one approval" and "no bypass" together mean nothing can ever merge.
That is not a configuration you can be talented enough to survive; it is a
deadlock.

**What you genuinely give up.** Nobody reads your code before it lands. The
machine checks hold — tests, purity, policy, scanning — but there is no second
judgement about whether the change is a good idea. OpenSSF Scorecard will score
Code-Review low, and that is correct rather than unfair. Say so in the README
instead of hoping nobody checks; a project honest about being one person is more
credible than one implying otherwise.

### Adding reviewers or managers later

Yes — and the permission level decides what they can actually do. Read step 53
first, because `triage` does **not** let someone approve or merge:

```bash
# A manager: reviews, approves, merges, owns an area.
gh api --method PUT "orgs/$ORG/memberships/THEIR_USERNAME" -f role='member'
gh api --method PUT "orgs/$ORG/teams/avise-maintainers/memberships/THEIR_USERNAME" \
  -f role='member'

# Someone who should approve but not own the repo: write is the minimum that counts.
gh api --method PUT "orgs/$ORG/teams/avise-reviewers/repos/$NEW" -f permission='push'
```

Note the second command changes the *team's* permission from `triage` to `push`
(write). Leave it at `triage` and its members' approvals will not satisfy the
rule, with no error to tell you so.

Adding a second maintainer costs nothing and changes nothing on its own: the
bypass stays until you remove it in step 62. So you can add people, watch how
review actually goes for a few weeks, and only then tighten.

```bash
gh api --method PUT "orgs/$ORG/memberships/THEIR_USERNAME" -f role='member'
gh api --method PUT "orgs/$ORG/teams/avise-maintainers/memberships/THEIR_USERNAME" -f role='member'
```

Ask them to enable 2FA on their own account—see step 15. The organization does
not require it, so the invitation will stick either way; this is a request, and
it is worth making explicitly rather than assuming.

## Step 62 — Remove the admin bypass

The moment a second person is in `maintainers`, edit
`.github/rulesets/main-review.json`:

```diff
-  "bypass_actors": [
-    { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "pull_request" }
-  ],
+  "bypass_actors": [],
```

```bash
node scripts/github/rulesets.mjs apply
node scripts/github/check-governance.mjs
```

From here **nobody, you included, can merge anything without another human's
approval.** Prove it: open a trivial pull request and try to merge it yourself.
GitHub must refuse.

That is the real two-person rule. It is the only thing in either runbook that
required another person, and it is worth more than everything else combined.

---

# Phase F — Organization-level controls

Things a personal account never had.

## Step 63 — Read the audit log

Your personal account had no audit log. Now every settings change, team change,
permission grant and bypass is recorded.

```bash
gh api "orgs/$ORG/audit-log?per_page=30" \
  --jq '.[] | {action, actor, created_at: (.created_at/1000 | todate)}' 2>/dev/null \
  || echo "audit-log API may require Enterprise; use Settings -> Audit log in the browser"
```

**If the API is rejected:** the browser view at
`github.com/organizations/$ORG/settings/audit-log` is available on Free even
when the API is not. The *data* is what matters.

## Step 64 — Check this weekly, not never

The three entries worth noticing, because each one silently widens access:

- `protected_branch.*` and `repository_ruleset.*` — somebody changed protection
- `team.add_member`, `org.add_member`, `org.update_member` — somebody gained access
- `org.update_actions_settings` — somebody changed what workflows may do

Your `governance-drift.yml` already catches the first category within a day.
The audit log tells you *who*.

## Step 65 — Try organization-level rulesets

An organization ruleset applies to many repositories at once, so protection is
set once rather than per repository.

```bash
cat > /tmp/org-ruleset.json <<'JSON'
{
  "name": "org: default branch integrity",
  "target": "branch",
  "enforcement": "disabled",
  "bypass_actors": [],
  "conditions": {
    "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] },
    "repository_name": { "include": ["~ALL"], "exclude": [] }
  },
  "rules": [{ "type": "deletion" }, { "type": "non_fast_forward" }]
}
JSON
gh api --method POST "orgs/$ORG/rulesets" --input /tmp/org-ruleset.json --jq '.id'
```

**If it returns an id:** you have organization rulesets. Delete the probe, then
decide: org rulesets are convenient but live outside your repository's git
history, which breaks the "protection is a reviewable file" property that
`check-governance.mjs` depends on.

**My recommendation even if it works: keep protection per repository, in git.**
One repository does not need org rulesets, and the drift detector is worth more
than the convenience.

**If it is rejected (likely on Free):** nothing is lost. `rulesets.mjs apply`
with `AVISE_REPO` set is one command per repository, and it is version
controlled.

## Step 66 — Allstar: skip it, the hosted app is gone

**Do not try to install Allstar.** The OpenSSF-hosted GitHub App was retired
with Allstar v4.6, announced in `ossf/allstar` issue #881 on 2026-08-31, "due to
funding constraints". https://github.com/apps/allstar now returns 404, so there
is nothing to install. Earlier drafts of this runbook told you to install it;
that instruction is dead.

The project itself is **not** abandoned — `ossf/allstar` is still maintained and
is not archived. What ended is OpenSSF running it for you. To use it now you
self-host, either as a GitHub Action or as a service daemon.

**For avise today, skip this step.** `governance-drift.yml` (step 92 of the
governance runbook) already does for this repository what Allstar would do, and
does it against the config in git rather than a separate `.allstar` repository.
Allstar earns its keep at five or ten repositories, where per-repo workflows stop
scaling. You have one.

**When you do have several repositories,** the Action is where to start — it
needs no app, no webhook and no daemon:

1. Create a `.allstar` repository in the organization with `allstar.yaml`:

```yaml
optConfig:
  optOutStrategy: false     # repositories opt in explicitly
  optInRepos:
    - avise
```

2. Add `branch_protection.yaml`, `binary_artifacts.yaml`,
   `outside_collaborators.yaml`, `dangerous_workflow.yaml` and
   `security.yaml`, each with `action: issue`, so violations become issues
   rather than silent failures.
3. Run Allstar on a schedule from a workflow in that repository, following
   https://github.com/ossf/allstar#readme. The configuration above carries over
   from the hosted app as-is.

If you ever find `allstar-app` still listed under **Settings — GitHub Apps** on
the organization, uninstall it. It is a dead installation.

## Step 67 — Create the `.github` repository — the real management win

A repository literally named `.github` in your organization holds **default
community health files for every repository in the org**. Any repository without
its own `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md` or issue
templates inherits these.

This is the single biggest "easier to manage" change available to you: write it
once, every future repository gets it.

```bash
gh repo create "$ORG/.github" --public \
  --description "Organization-wide defaults: profile, community health files, templates"
git clone "https://github.com/$ORG/.github.git" ../dot-github
cd ../dot-github
mkdir -p profile .github/ISSUE_TEMPLATE
```

## Step 68 — Write the organization profile README

`profile/README.md` in that repository renders on your organization's public
page. It is the project's front door.

```bash
cat > profile/README.md <<'EOF'
# Avise

**Coordination for parallel AI coding agents.**

Agents declare what they are about to change before they change it. Colliding
plans are blocked pre-write, rather than discovered at merge.

Avise is not an orchestrator — it does not spawn or assign agents — and it is
not a merge tool. It is the referee that sits underneath whatever orchestrator
you already use, and it installs into any MCP-capable agent: Claude Code,
Codex, Cursor.

The conflict verdict is a deterministic matrix. No model call, which makes it
fast, free, auditable and possible to benchmark.

## Projects

| | |
| --- | --- |
| [avise](https://github.com/ORG_PLACEHOLDER/avise) | The coordination layer. MCP server, CLI, hooks. |

## Contributing

Issues are claimed by commenting `/assign`. See the repository's
`CONTRIBUTING.md`.

Free software, Apache-2.0, and intended to stay that way. Contributions are
accepted under the Developer Certificate of Origin, which means contributors
keep their copyright and nobody — including us — can relicense the project
without their agreement.
EOF
sed -i "s|ORG_PLACEHOLDER|$ORG|g" profile/README.md
```

## Step 69 — Add the shared community health files

```bash
cp "$AVISE/SECURITY.md" .github/SECURITY.md
cp "$AVISE/CONTRIBUTING.md" .github/CONTRIBUTING.md
```

Then add a code of conduct. Having one is a thing people check for, and
GitHub's Community Standards page lists its absence.

**Easiest route**, and the one I would use: in the browser, go to the `.github`
repository → **Insights → Community Standards → Code of conduct → Add**, and pick
**Contributor Covenant**. GitHub inserts version 2.1 cleanly and prompts you for
the contact address.

**Scriptable route**, verified to work. Note the `sed`: the upstream file
carries Hugo front matter, and the published `contributor-covenant.org` URL
that most guides cite now returns 404.

```bash
curl -fsSL "https://raw.githubusercontent.com/EthicalSource/contributor_covenant/release/content/version/2/1/code_of_conduct.md" \
  | sed '1{/^+++$/!q}; 1,/^+++$/d' > .github/CODE_OF_CONDUCT.md
head -3 .github/CODE_OF_CONDUCT.md
grep -c "INSERT CONTACT METHOD" .github/CODE_OF_CONDUCT.md
```

Expect 84 lines beginning `# Contributor Covenant Code of Conduct`, and one
placeholder.

Replace that placeholder with an address you will actually read. **Do not put
your personal inbox on a public page** — set up a forwarding alias, or point
conduct reports at a GitHub Discussions link and security reports at private
vulnerability reporting.

## Step 70 — Add a funding file, or deliberately do not

```bash
cat > .github/FUNDING.yml <<'EOF'
github: [vivedly-labs]
EOF
```

Point this at the **organization**, not your personal login: the entity that
owns the work should be the entity that receives support for it, and a company
sponsorship target is also the one an employer can actually expense.

GitHub Sponsors must be enabled for the organization before the link works, and
org sponsorship needs the entity's bank and tax details—which you have, being
incorporated, and which is the part a personal account cannot do properly. If
that is not set up yet, either leave this file out entirely or use
`github: [Rohit-ATS]` as an interim. If
you would rather not take money yet, skip this — an empty or broken funding
button looks worse than none.

## Step 71 — Publish the `.github` repository

```bash
git add -A
git commit -m "profile, community: organization defaults"
git push origin main
cd -
```

Check it rendered: `https://github.com/$ORG`

## Step 72 — Remove the duplicated files from the main repository, or keep them

A repository's own files **override** the organization defaults. Two defensible
choices:

- **Keep both.** `avise` has specific contributing rules — the 8/7/6 limits, the
  dependency allowlist — that a generic org file should not carry. **This is the
  right call here.**
- **Keep only the org copy** for a repository with nothing special to say.

So: leave `avise/CONTRIBUTING.md` and `avise/SECURITY.md` alone. The org copies
are the fallback for future repositories.

---

# Phase G — Make it legitimate

The organization makes it manageable. This phase makes it an actual open-source
project rather than source-available code with no rights attached.

## Step 73 — Understand what you are fixing

Measured before you started:

```
LICENSE file                         NONE
license field in all 6 package.json  MISSING
private: true in all 6 package.json  yes
GitHub reports license               null
```

Public code with no licence is **all rights reserved**. The default is maximum
restriction, so right now nobody may legally use, modify or redistribute
`avise`. Everything else in both runbooks is about who may change the code;
this is about whether anyone may *use* it.

## Step 74 — Add the Apache-2.0 licence

```bash
cd "$AVISE"   # see step 23; in WSL this is a /mnt/c path, not a c:/ one
git switch -c docs/license-apache-2

curl -fsSL https://www.apache.org/licenses/LICENSE-2.0.txt -o LICENSE
tail -20 LICENSE          # the appendix carries placeholders
```

The file ends with an appendix containing `[yyyy]` and
`[name of copyright owner]`. Fill those in:

```bash
YEAR=$(date +%Y)
sed -i "s|\[yyyy\]|$YEAR|; s|\[name of copyright owner\]|Vivedly Labs Inc. and the avise contributors|" LICENSE
tail -15 LICENSE
```

Two deliberate parts to that string.

**"Vivedly Labs Inc."** {EM} not your personal name. You have an incorporated
entity, so the entity should hold the copyright in work it owns. This is the one
place where incorporation earns its keep immediately: a company can own,
license, sue and be sued over the code; a person has to do all of that
personally. Use the exact registered name, including `Inc.`, as it appears on
the incorporation paperwork{EM}not a shortened trading name.

**"and the avise contributors"** {EM} under DCO, contributors keep their own
copyright. The notice should say so rather than claim everything is the
company's, because the company does not in fact own contributed code and a
notice saying otherwise is simply inaccurate.

**One thing to get straight now, while the answer is easy.** Code you wrote
before the company existed is yours personally, not the company's, unless you
assign it. If Vivedly Labs Inc. is to hold this copyright, have the entity
record that you assigned the pre-existing avise work to it{EM}a one-paragraph
assignment, signed and dated, kept with the corporate records. It costs nothing
today and is the thing a diligence process or an acquirer asks for. I am not
your lawyer and this is not legal advice; it is the gap that is obvious from
here.

## Step 75 — Add a NOTICE file

Apache-2.0 expects one, and it is where attribution accumulates.

```bash
cat > NOTICE <<EOF
avise
Copyright $YEAR Vivedly Labs Inc. and the avise contributors

This product includes software developed as part of the avise project
(https://github.com/$NEW).

Licensed under the Apache License, Version 2.0. See LICENSE.
EOF
cat NOTICE
```

## Step 76 — Add the licence field to every package

npm reads this field, not the file. A package without it shows as
"UNLICENSED" on npmjs.com regardless of what `LICENSE` says.

```bash
node -e '
const { readFileSync, writeFileSync, existsSync } = require("fs");
const files = ["package.json", ...["core","ledger","server","cli","hooks"].map(d => `packages/${d}/package.json`)];
for (const f of files) {
  if (!existsSync(f)) continue;
  const p = JSON.parse(readFileSync(f, "utf8"));
  p.license = "Apache-2.0";
  writeFileSync(f, JSON.stringify(p, null, 2) + "\n");
  console.log("license set:", f);
}'
```

## Step 77 — Decide which packages you will actually publish

All six are `private: true`, so `npm publish` refuses outright. Decide
deliberately rather than flipping all of them:

| Package | Publish? | Why |
| --- | --- | --- |
| root `avise-workspace` | **no** — keep `private: true` | A workspace root is never published |
| `@avise/cli` | **yes** | What users install |
| `@avise/server` | **yes** | The MCP server |
| `@avise/core` | **yes** | Pure, reusable, no dependencies |
| `@avise/ledger` | **yes** | `server` depends on it, so it must be public or the install breaks |
| `@avise/hooks` | **yes** | `cli` depends on it |

A published package cannot depend on an unpublished one, so for the five, it is
all or nothing.

```bash
node -e '
const { readFileSync, writeFileSync } = require("fs");
for (const d of ["core","ledger","server","cli","hooks"]) {
  const f = `packages/${d}/package.json`;
  const p = JSON.parse(readFileSync(f, "utf8"));
  delete p.private;
  p.publishConfig = { access: "public", provenance: true };
  writeFileSync(f, JSON.stringify(p, null, 2) + "\n");
  console.log("publishable:", f);
}'
grep -l '"private": true' package.json packages/*/package.json
```

That last command must print only `package.json`.

## Step 78 — Verify nothing broke

Changing six `package.json` files can break the workspace resolution.

```bash
npm install
npm test
```

Expect 110 tests passing and `packages/core is pure: ...`.

## Step 79 — Check what would actually be published

Before you publish anything, look at what is in the tarball. This catches the
classic mistake of shipping your whole source tree, or worse, a stray `.env`.

```bash
npm pack --dry-run -w @avise/cli
npm pack --dry-run -w @avise/core
```

Every package should ship `dist/`, `package.json`, `README.md` and `LICENSE` {EM}
nothing else. **Measured here, none of the five did.** Three separate problems,
all of which this step is supposed to catch:

**1. Compiled test files were in the tarball.** A `files: ["dist"]` array does
not help, because the tests compile *into* `dist`. `@avise/core` was shipping
twelve test artifacts. Negate them:

```json
"files": ["dist", "README.md", "LICENSE", "!dist/**/*.test.*"]
```

**2. No licence text in any tarball.** npm picks up `LICENSE` and `README.md`
automatically, but only from the **package's own directory**. It does not look
up at the repository root. So every package claimed `"license": "Apache-2.0"`
and shipped no licence at all. Copy the file into each one:

```bash
for d in core ledger server cli hooks; do cp LICENSE "packages/$d/LICENSE"; done
```

Duplicating an 11 kB file five times feels wrong and is correct: a tarball that
asserts a licence has to carry it.

**3. No `description` on any package.** It is what npmjs.com shows under the
name, and an empty one reads as abandoned. Write one per package, and a short
`README.md` while you are there {EM} the package page renders it, and "see the
monorepo" is not a package page.

Re-run `npm pack --dry-run` after each fix. The numbers to check:

```bash
for p in core ledger server cli hooks; do
  out=$(npm pack --dry-run -w "@avise/$p" 2>&1)
  echo "$p: $(echo "$out" | grep -c 'dist/.*test') tests, $(echo "$out" | grep -c LICENSE) licence, $(echo "$out" | grep -c README.md) readme"
done
```

Want `0 tests, 1 licence, 1 readme` on every line.

## Step 80 — Add the licence to the README

```bash
cat >> README.md <<'EOF'

## License

Apache-2.0. See [LICENSE](LICENSE).

Contributions are accepted under the [Developer Certificate of
Origin](https://developercertificate.org/): contributors keep their copyright,
and the project cannot be relicensed without their agreement. Sign commits with
`git commit -s`.
EOF
```

That second paragraph is a promise with a mechanism behind it, which is the only
kind worth making. Saying "free forever" with a CLA in place would be the
opposite.

## Step 81 — Land the licence change

```bash
git add LICENSE NOTICE README.md package.json packages/*/package.json package-lock.json
git commit -m "docs, build: Apache-2.0, and make the packages publishable"
git push -u origin docs/license-apache-2
gh pr create --repo "$NEW" --fill
gh pr checks --repo "$NEW" --watch
gh pr merge --repo "$NEW" --squash --delete-branch --admin
```

## Step 82 — Confirm GitHub detects the licence

This is the visible result: a "Apache-2.0" badge in the sidebar, and inclusion
in licence-filtered search.

```bash
git switch main && git pull
gh api "repos/$NEW" --jq '{license: .license.spdx_id, description, topics}'
```

Must print `"license": "Apache-2.0"`. If it prints `null`, GitHub did not
recognise the file — check you did not truncate it, and that it is named exactly
`LICENSE`.

## Step 83 — Claim the npm scope

`@avise` was unclaimed when checked. Claim it before someone else does.

1. https://www.npmjs.com/org/create
2. Organization name: `avise`. Pick the **free** plan — free npm orgs can
   publish unlimited **public** packages.
3. Enable 2FA on your **own** npm account:
   https://www.npmjs.com/settings/~/profile. Publish rights are the one place
   where a stolen credential ships code straight to users, with no branch
   protection in the way—so protect the publishing account even though the
   GitHub org does not mandate it. Leave the npm org's own
   **Require two-factor authentication** setting alone, to match.

```bash
npm login
npm whoami
npm org ls avise
```

**If `@avise` has been taken since:** the fallback is to publish unscoped as
`avise` (also still free) plus `avise-core`, `avise-server` and so on. Less
tidy, works identically. Decide once and update every `package.json` name.

## Step 84 — Set up trusted publishing, so there is no token to steal

This is the single biggest supply-chain win available, and it is free.

Token-based publishing stores a long-lived credential as a secret — steal it and
you own the package forever. Trusted publishing uses short-lived OIDC tokens:
npm trusts *this repository's workflow*, and no token exists to leak.

For each of the five packages, on npmjs.com → the package → **Settings →
Trusted publishers → GitHub Actions**:

```
Organization or user:  vivedly-labs          (your $ORG)
Repository:            avise
Workflow filename:     release.yml
Environment:           release
```

The first publish is the awkward one: you cannot configure a trusted publisher
for a package that does not exist. Two ways round it:

- Publish version `0.0.0` once by hand with a token, configure the trusted
  publisher, then delete the token. Simple, one moment of exposure.
- Or configure at the **organization** level on npm if the option is offered,
  which covers packages before they exist.

## Step 85 — Add the release workflow

```bash
cat > .github/workflows/release.yml <<'YAML'
# Publishing is the one place where a stolen credential ships code straight to
# users, with no branch protection in the way. So there is no credential: npm
# trusts this workflow in this repository over OIDC, and there is no
# NODE_AUTH_TOKEN anywhere in this file. That absence is the point.
name: release

on:
  push:
    tags: ['v*']

permissions:
  contents: read

concurrency:
  group: release-${{ github.ref }}
  cancel-in-progress: false      # never cancel a publish half-done

jobs:
  publish:
    runs-on: ubuntu-latest
    environment: release          # the wait timer from step 46 is the abort window
    timeout-minutes: 20
    permissions:
      contents: write             # create the release, upload the SBOM
      id-token: write             # OIDC — this is what replaces the npm token
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: '22'
          cache: npm
          registry-url: 'https://registry.npmjs.org'

      - run: npm ci
      - run: npm test

      # A mistyped tag would otherwise publish whatever version happens to be
      # in the packages, under a release named something else. npm versions are
      # immutable, so this is not a mistake you can take back.
      - name: Refuse to publish if the tag does not match the packages
        run: |
          tag="${GITHUB_REF_NAME#v}"
          fail=0
          for d in core ledger server cli hooks; do
            got=$(node -p "require('./packages/$d/package.json').version")
            if [ "$got" != "$tag" ]; then
              echo "::error::packages/$d is $got but the tag says $tag"
              fail=1
            fi
          done
          [ "$fail" = 0 ] || exit 1
          echo "all five packages are $tag"

      - name: Publish with provenance
        run: npm publish --workspaces --provenance --access public

      - name: Generate an SBOM
        run: npm sbom --sbom-format spdx > sbom.spdx.json

      # gh release upload needs a release to exist, and pushing a tag does not
      # create one. Create it here, idempotently, rather than discovering at
      # publish time that the upload has nothing to attach to.
      - name: Create the release if the tag does not have one
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          gh release view "$GITHUB_REF_NAME" >/dev/null 2>&1 \
            || gh release create "$GITHUB_REF_NAME" \
                 --verify-tag --generate-notes --title "$GITHUB_REF_NAME"

      - name: Attach the SBOM to the release
        env:
          GH_TOKEN: ${{ github.token }}
        run: gh release upload "$GITHUB_REF_NAME" sbom.spdx.json --clobber
YAML
```

**Note there is no `NODE_AUTH_TOKEN` anywhere in that file.** That absence is
the entire point.

Two things in there that an earlier draft of this step got wrong, both of which
would only have surfaced during a real release:

**`gh release upload` needs a release that exists.** Pushing a tag does not
create one. Without the `gh release create` step above, the publish succeeds,
the SBOM is generated, and the last step fails with `release not found` {EM} a red
release for a version that is already live and immutable on npm. The create is
guarded by a `gh release view`, so re-running the workflow does not fail on an
existing release.

**Nothing checked the tag against the packages.** `npm publish` ships whatever
version is in `package.json`, not what the tag says. Tag `v0.2.0` while the
packages still read `0.1.0` and you publish `0.1.0`, under a GitHub release
called `v0.2.0`, and npm versions cannot be replaced or re-pointed. The guard
step compares all five and refuses before anything is published.

The `environment: release` line is the other safety net: the wait timer from
step 46 means a publish you regret has a window in which you can cancel the
run.

## Step 86 — Add the badges

Badges are claims anyone can verify, which is different from claims in prose.

```bash
# Insert after the first heading of README.md
cat > /tmp/badges.md <<EOF
[![ci](https://github.com/$NEW/actions/workflows/ci.yml/badge.svg)](https://github.com/$NEW/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/$NEW/badge)](https://scorecard.dev/viewer/?uri=github.com/$NEW)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/@avise/cli.svg)](https://www.npmjs.com/package/@avise/cli)
EOF
cat /tmp/badges.md
```

Add them by hand under the title, commit, and open a pull request as usual. The
Scorecard badge will 404 until the workflow has published results under the new
path.

**You probably do not need to trigger it.** `scorecard.yml` runs on every push
to `main`, so merging the badges pull request is itself the trigger; results
were live here within a minute of the merge.

If you do want to force a run, note that `gh workflow run` needs the workflow
to declare `workflow_dispatch`, and an earlier version of this file did not:

```
could not create workflow dispatch event: HTTP 422:
Workflow does not have 'workflow_dispatch' trigger
```

`scorecard.yml` now declares it, so this works:

```bash
gh workflow run scorecard.yml --repo "$NEW"
```

Read the result rather than only looking at the badge colour:

```bash
curl -s "https://api.securityscorecards.dev/projects/github.com/$NEW" | jq .score
```

Measured here, straight after phase G: **6.8/10**. Ten checks at 10, including
`License`, which was 0 an hour earlier. `Code-Review` scores 0 {EM} "Found 0/17
approved changesets" {EM} which is the single-maintainer cost from step 61 showing
up exactly where it should, and is why the README says so in plain words
rather than waiting to be asked.

---

# Phase H — Verify and roll back

## Step 87 — Run the full audit

```bash
export AVISE_REPO="$NEW"
node scripts/github/check-governance.mjs
```

Target: `Governance matches git. No drift.`

## Step 88 — Run the complete verification sweep

```bash
echo "=== identity ==="
gh api "repos/$NEW" --jq '{full_name, license: .license.spdx_id, description, topics, visibility}'

echo "=== protection ==="
node scripts/github/rulesets.mjs show

echo "=== teams ==="
gh api "repos/$NEW/teams" --jq '.[] | {slug, permission}'

echo "=== codeowners parse errors (must be empty) ==="
gh api "repos/$NEW/codeowners/errors" --jq '.errors | length'

echo "=== secrets ==="
gh secret list --repo "$NEW"; gh secret list --org "$ORG" 2>/dev/null

echo "=== environments ==="
gh api "repos/$NEW/environments" --jq '.environments[].name'

echo "=== org hardening ==="
gh api "orgs/$ORG" --jq '{base: .default_repository_permission, create_repos: .members_can_create_repositories}'

echo "=== workflows ==="
gh workflow list --repo "$NEW"

echo "=== tests ==="
npm test 2>&1 | grep -E "(tests [0-9]+|fail [0-9]+|is pure)"
```

## Step 89 — Re-run the adversarial tests

Four minutes, and the only way to know protection actually holds.

```bash
# Must all fail:
git switch main && git pull
# Stop if anything is uncommitted. "git commit -am" below would sweep unrelated
# work into the test commit, and "git reset --hard" would then destroy it.
git status --porcelain          # must print nothing; stash first if it does

# An empty commit touches no files, so a mistake here costs nothing.
git commit --allow-empty -m "test: direct push"
git push origin main            # must be REFUSED: GH013, rule violations
git reset --hard origin/main

# Attack 2 needs a history that actually diverges. Running `git push --force`
# straight after that reset answers "Everything up-to-date" and tests nothing:
# local and origin are identical, so there is no force to apply. Rewind first.
git reset --hard HEAD~1         # local main now diverges from origin
git push --force origin main    # must be REFUSED
git reset --hard origin/main    # put it back

git push origin --delete main   # must be REFUSED

# A bad pull request must be refused by `conventions`:
git switch -c Bad_Branch_Name
printf 'x' > thing.exe && git add thing.exe && git commit -m "Did stuff."
git push -u origin Bad_Branch_Name
gh pr create --repo "$NEW" --fill
gh pr checks --repo "$NEW" --watch      # conventions must be red, 3 errors
gh pr close --repo "$NEW" --delete-branch
git switch main && git branch -D Bad_Branch_Name
```

## Step 90 — Update the WSL clone and confirm it still builds

```bash
wsl.exe -d Ubuntu-24.04 -- bash -lc 'cd ~/dev/avise && git remote -v && git pull && npm ci && npm test 2>&1 | tail -5'
```

Two clones that disagree is the thing that bites you three weeks from now.

## Step 91 — Know how to roll back

A transfer is reversible. You are an owner of the organization and admin on the
repository, so you can always move it back:

```bash
# Remove protection if it is in the way:
node scripts/github/rulesets.mjs delete --yes

# Transfer back to your personal account:
gh api --method POST "repos/$NEW/transfer" -f new_owner='Rohit-ATS'

# Then put your remotes back:
git remote set-url origin https://github.com/Rohit-ATS/avise.git
```

What does **not** come back automatically: secrets, app installations,
environments. Same list as step 22, in the other direction.

## Step 92 — Archive the migration evidence

```bash
EV="$HOME/OneDrive/ドキュメント/GitHub/avise-migration"
mkdir -p "$EV" && cd "$EV"

gh api "repos/$NEW"                     > final-repo.json
gh api "repos/$NEW/rulesets"            > final-rulesets.json
gh api "repos/$NEW/teams"               > final-teams.json
gh api "repos/$NEW/environments"        > final-environments.json
gh api "orgs/$ORG"                      > final-org.json
gh api "orgs/$ORG/actions/permissions"  > final-org-actions.json
gh api "orgs/$ORG/installations"        > final-installations.json
gh api "repos/$NEW/hooks" > final-webhooks.json 2>/dev/null || echo '[]' > final-webhooks.json
gh label list --repo "$NEW" --limit 100 --json name,color,description > final-labels.json

ls -la && cd "$AVISE"
```

Keep that directory somewhere durable for a month. If something turns out to be
missing, the before-and-after JSON is how you find out what.

**Two things went wrong here, and one of them is not recoverable.**

**The directory did not exist.** `cd ../avise-migration` failed, and because
bash runs the rest of a pasted block regardless, the `after-*.json` files were
written into the clone's root instead {EM} where they sat as untracked files,
three `git status` entries nobody looked at twice. Create the directory with
`mkdir -p` and use an absolute path, as above, rather than a relative `cd` that
can silently land you somewhere else.

**There was no before-snapshot at all.** Step 9 asks for one; it was skipped.
`repos/Rohit-ATS/avise` now redirects to the new location, so the old state
cannot be read back {EM} this is the one artefact in the whole runbook that cannot
be reconstructed afterwards. If you are reading this before starting, go and do
step 9. If you are reading it after, the fallback is to verify each item on
step 22's list live, which does work: secrets, rulesets, app installations,
environments, webhooks and labels were each confirmed present by hand here.

Write a short `README.md` in that directory saying what is in it **and what is
missing**. A snapshot whose gaps are undocumented reads as complete, which is
worse than one that admits what it lacks.

---

# Phase I — Day one as an organization

## Step 93 — What changes in your routine

| Before | Now |
| --- | --- |
| `gh` commands assumed your personal repo | `export AVISE_REPO=$NEW` in your shell profile |
| You were the code owner | `@$ORG/avise-maintainers` is |
| No audit trail | Check the audit log weekly |
| Secrets per repository | Org secret, one rotation |
| New repos started unprotected | New repos inherit org defaults |
| `CONTRIBUTING.md` per repository | `.github` repo covers every future one |

Add this to your shell profile so the scripts always target the right place:

```bash
echo 'export AVISE_REPO=vivedly-labs/avise' >> ~/.bashrc
```

## Step 94 — The weekly check, five minutes

```bash
export AVISE_REPO=$NEW
node scripts/github/check-governance.mjs          # must be clean
gh pr list --repo "$NEW" --state open             # anything stuck?
gh issue list --repo "$NEW" --label needs-triage  # triage these
gh api "orgs/$ORG/audit-log?per_page=20" --jq '.[].action' 2>/dev/null | sort | uniq -c
```

The one habit that matters: give every new issue a `kind/*` and either
`triage/accepted` or `triage/needs-information`. Everything else degrades
gracefully; triage latency does not. An issue sitting untouched for three weeks
tells a contributor the project is unmaintained, and they are usually right.

## Step 95 — The honest status after all this

**Measured on completion, not predicted:**

```
license                       Apache-2.0        (was null)
rulesets                      2 active, audit reports no drift
direct push to main           refused
force-push a rewritten main   refused
delete main                   refused
bad pull request              refused on 4 counts
tests                         110 pass, 0 fail, core pure
packages                      5 publishable, 0 published
OpenSSF Scorecard             6.8 / 10
community profile             87%
```

What you will have:

- A public, Apache-2.0 licensed project with a real licence, a description,
  topics, a profile page, a code of conduct and a security policy.
- `main` that nobody can push to, force-push, delete, or merge into with red CI.
- Review required from a team, with the bypass documented and visible.
- Commit, branch, file-size, file-type and dependency policy enforced as
  required checks.
- Supply chain: SHA-pinned actions enforced, CodeQL, dependency review, secret
  scanning, Dependabot, Scorecard, and publishing with no token to steal.
- Governance stored as files in git, with a daily drift alarm and a self-test.
- Teams, an audit log, and org-wide defaults for every future repository.

What you will **not** have, and should not pretend otherwise:

- **A second maintainer.** Until step 61, nobody independently reviews your
  code, your account holds the bypass, and Scorecard's Code-Review metric will
  stay low — correctly.
- **Users.** None of this makes the tool good.
- **A benchmark number.** `bench/` is still scaffold-only. `subset-v1.json`,
  `baseline-v1.md` and `failure-taxonomy-v1.md` do not exist.
- **A published package.** The five are *publishable* {EM} licence, description,
  README, `publishConfig`, a verified tarball {EM} and nothing is on npm. Steps 83
  and 84 need `npm login` and the npmjs.com web interface, so they cannot be
  scripted. `@avise` was still unclaimed when last checked, which is a race you
  do not want to lose.
- **Trusted publishing, actually configured.** `release.yml` is committed and
  expects an OIDC trust relationship that does not exist yet. Pushing a `v*`
  tag today would fail at `npm publish`. Do step 83, then 84, before tagging
  anything.
- **A Scorecard score anyone would brag about.** 6.8. `Code-Review` is 0 and
  stays 0 until a second maintainer; `Maintained` is 0 purely because the
  repository is under 90 days old and fixes itself; `Fuzzing` and
  `CII-Best-Practices` are 0 because neither has been attempted.

## Step 96 — Do the thing that actually matters next

The governance is now better than most projects with a hundred contributors.
That is genuinely worth having, and it is also not the bottleneck.

The bottleneck is one sentence you cannot yet write: *"on CooperBench, N% fewer
collision failures with avise."*

That number is what turns a well-engineered repository into something people
try. It is the first thing a potential contributor, user or investor asks for.
It is also your argument to the orchestrators you sit underneath — "bolt this
on, measurably fewer collisions" is a far easier pitch than "we coordinate
agents."

Ship `bench/`. Everything in both runbooks exists to make that work safe to
accept from other people; none of it substitutes for doing it.

---

## Appendix — Quick reference

```bash
# Once per shell. The file is written in step 3.
source ~/.avise-migration
export AVISE_REPO=$NEW

# The four tools
node scripts/github/bootstrap.mjs --apply        # labels + repo settings
node scripts/github/rulesets.mjs apply           # protection, from git
node scripts/github/check-conventions.mjs        # policy checks, locally
node scripts/github/check-governance.mjs         # drift audit

# Emergency
node scripts/github/rulesets.mjs delete --yes    # remove all protection
gh workflow disable ai-triage.yml --repo "$NEW"  # stop the bot
gh api --method POST "repos/$NEW/transfer" -f new_owner='Rohit-ATS'   # undo the move
```

## Appendix — Names, as measured

| Name | Status |
| --- | --- |
| `github.com/avise` | **taken** (a User account) |
| `github.com/vivedly-labs` | available — **recommended** |
| `github.com/aviseio` | available |
| `github.com/avise-tools` | available |
| `github.com/getavise` | available |
| npm `avise` | available |
| npm `@avise/core`, `@avise/cli` | available |

Re-check immediately before claiming. Availability changes.
