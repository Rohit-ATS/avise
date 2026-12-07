# Contributing to avise

## Claiming work

Issues are claimed by comment, not by asking. On any open issue:

| Comment | Who can use it |
| --- | --- |
| `/assign` or `/take` | anyone — assigns it to you |
| `/unassign` | anyone — releases your own claim |
| `/assign @someone` | maintainers |
| `/label area/server, bug` / `/unlabel bug` | maintainers |
| `/hold`, `/hold cancel` | maintainers — blocks merge until released |
| `/lgtm`, `/lgtm cancel` | maintainers — advisory label, not an approval |
| `/close`, `/reopen` | maintainers, or whoever opened the issue |
| `/help` | anyone |

A bot replies within a minute or so. Rules it enforces:

- **One claim at a time per issue.** If an issue is already assigned, ask the
  assignee to `/unassign` rather than taking it from them.
- **Three open claims per person.** Claimed-and-parked issues are worse than
  unclaimed ones, because they look handled.
- If nothing has happened on a claim for two weeks, a maintainer may release it.

## Making a change

```sh
git clone https://github.com/vivedly-labs/avise
cd avise
npm install        # npm 12 blocks install scripts by default; see README
npm test           # purity check, build, unit tests, integration test
```

Branch from `main`, and open a pull request that says `Fixes #<issue>`.

Tests ship with the change, not after it. A behaviour change with no test that
fails without it will be sent back, whatever CI says.

### Sign off your commits

Every commit needs a `Signed-off-by` line. Use `-s` and git adds it for you:

```sh
git commit -s -m "core: your message"
```

The line must match the author of the commit:

```
Signed-off-by: Your Name <your.email@example.com>
```

This is the [Developer Certificate of
Origin](https://developercertificate.org/){EM}a statement that you wrote the
change, or otherwise have the right to submit it under this project's licence.
It is one flag, not a legal document to sign, and a `DCO` check on your pull
request enforces it.

**You keep your copyright.** avise takes DCO sign-offs rather than a Contributor
License Agreement, which means contributors keep the copyright in their work and
licence it under Apache-2.0. The project cannot later relicense your
contribution without your agreement. The reasoning is recorded in
[`docs/decisions.md`](docs/decisions.md), decision 17.

If you forget, fix the last commit with:

```sh
git commit --amend -s --no-edit && git push --force-with-lease
```

To stop forgetting, point git at a hook that adds it:

```sh
git config --local format.signoff true
```

## What will get a change rejected

These are project invariants, not preferences. They are recorded with their
reasoning in [`docs/decisions.md`](docs/decisions.md).

- `packages/core` imports nothing from the filesystem, the network, or a
  database. `npm run lint` enforces this and CI runs it.
- Runtime dependencies are exactly `better-sqlite3` and
  `@modelcontextprotocol/sdk`. Everything else is Node's standard library.
- Exactly 8 MCP tools, 7 scope kinds, 6 operations. Adding one is a design
  change: open an issue first.
- Under-block rather than over-block. An uncertain verdict returns `warn`,
  never `block`. A false positive makes people uninstall the tool.
- Leases are advisory and expire. A crashed agent must never be able to wedge
  a repository.
- The `events` table is append-only. No `UPDATE`, no `DELETE`.
- No conflict verdict may depend on mission text, and nothing in the system
  makes an LLM call. The referee is deterministic so that it is auditable.

## Bumping `better-sqlite3`

One thing Dependabot cannot do for you. The root `package.json` carries:

```json
"allowScripts": { "better-sqlite3@12.11.1": true }
```

That key is pinned to an exact version, because the point of it is to approve
*this* package's install scripts rather than any future version's. So a
dependency bump has to change that line in the same commit. Dependabot does not
know the key exists, and its pull requests will not touch it.

The failure if you forget is not loud: install scripts are simply refused for
the new version, and `better-sqlite3` is a native module that needs them.

Also check both platforms before accepting a bump. `better-sqlite3@13.2.0` was
held here because it had no usable Windows prebuild for node 22 and fell back
to `node-gyp rebuild`, which fails on the Windows runner while Ubuntu passes.
Both rows of the CI matrix are load-bearing: a native dependency and a POSIX
pre-commit hook.

## Changes to CI, rulesets or scripts

Edits under `.github/workflows/`, `.github/rulesets/`, `.github/CODEOWNERS`
or `scripts/github/` touch automation that runs with the repository's own
credentials. The `conventions` check fails such a pull request by design, with
a `[sensitive-path]` message listing the files.

That is not a rejection. It means a maintainer has to read the diff and add the
`approved/infra-change` label, after which the check passes on the next run.
Only maintainers can add it, which is the entire point: a contributor cannot
approve their own change to the thing that does the checking.

If you are the maintainer and the change is yours, add the label deliberately
rather than reflexively—it is the one review step nothing else in the system
can do for you.

## Review

Merging into `main` needs:

1. `ci-gate` green — build, purity check, and all tests on Linux and Windows.
2. `hold-check` green — nobody has held the PR.
3. CodeQL analysis green.
4. An approving review from a code owner, on the latest commit.
5. Every review conversation resolved.

Nobody can push to `main` directly, force-push it, or delete it. That holds for
maintainers and for repository admins.

Pull requests are squash-merged, and the branch is deleted on merge.

## Automated review

A maintainer can comment `/review` on a pull request to get an automated
review. It is advisory and carries no approval weight — a human review is still
required. It is deliberately not automatic on every pull request: it runs with
repository credentials, so a person decides when it runs.
