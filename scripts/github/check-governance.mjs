#!/usr/bin/env node
// Tests the governance itself.
//
// Repository settings are the one part of a project that normally has no test
// and no review: somebody clicks a checkbox at 2am and nobody finds out for a
// year. This compares what is live on GitHub against what is committed in
// .github/rulesets/, and checks the invariants that no ruleset can express.
//
//   node scripts/github/check-governance.mjs          # report
//   node scripts/github/check-governance.mjs --strict # exit 1 on any drift
//
// Run it in CI daily. Drift is then a failing build, not a surprise.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';

const STRICT = process.argv.includes('--strict');
const IN_CI = process.env.GITHUB_ACTIONS === 'true';
const REPO =
  process.env.AVISE_REPO ||
  execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
    { encoding: 'utf8' }).trim();

const gh = (p) => JSON.parse(execFileSync('gh', ['api', p], { encoding: 'utf8', maxBuffer: 1 << 24 }));

// Some endpoints need repository *administration* access. GITHUB_TOKEN cannot
// have it: there is no `permissions:` key that grants it, and the API answers
// 403 "Resource not accessible by integration". So in a workflow using the
// default token these reads fail no matter what, and crashing here would make
// the drift audit permanently red for a reason that has nothing to do with
// drift. Return null instead, and let the caller report it as unverified.
const UNREADABLE = Symbol('unreadable');
const ghSoft = (p) => {
  try {
    return gh(p);
  } catch (e) {
    const text = String(e.stderr || e.message || '');
    if (/403|not accessible by integration|Must have admin rights/i.test(text)) return UNREADABLE;
    throw e;
  }
};

const problems = [];
const ok = [];
function bad(check, message) {
  problems.push({ check, message });
  if (IN_CI) console.log(`::error::${check}: ${message}`);
}
function good(check, message) {
  ok.push(`${check}: ${message}`);
}
const unverified = [];
function skip(check, message) {
  unverified.push({ check, message });
  if (IN_CI) console.log(`::warning::${check}: ${message}`);
}

console.log(`Auditing ${REPO}\n`);

// ---------------------------------------- 1. live rulesets match the committed files

const dir = '.github/rulesets';
const expected = existsSync(dir)
  ? readdirSync(dir).filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')))
  : [];

const live = gh(`repos/${REPO}/rulesets`);
const liveFull = live.map((r) => gh(`repos/${REPO}/rulesets/${r.id}`));

// Compare only what we assert; GitHub adds fields and we do not want a false
// alarm every time it ships a feature.
const normalise = (rules) =>
  [...rules].sort((a, b) => a.type.localeCompare(b.type)).map((r) => {
    if (r.type === 'required_status_checks') {
      return { type: r.type, checks: r.parameters.required_status_checks.map((c) => c.context).sort(),
               strict: r.parameters.strict_required_status_checks_policy };
    }
    if (r.type === 'pull_request') {
      const p = r.parameters;
      return { type: r.type, approvals: p.required_approving_review_count,
               codeowners: p.require_code_owner_review, lastPush: p.require_last_push_approval,
               dismissStale: p.dismiss_stale_reviews_on_push,
               threads: p.required_review_thread_resolution };
    }
    return { type: r.type };
  });

for (const want of expected) {
  const have = liveFull.find((r) => r.name === want.name);
  if (!have) {
    bad('ruleset-missing', `"${want.name}" is committed in ${dir}/ but is not live on GitHub. Run: node scripts/github/rulesets.mjs apply`);
    continue;
  }
  if (have.enforcement !== want.enforcement) {
    bad('ruleset-enforcement', `"${want.name}" is "${have.enforcement}" on GitHub but "${want.enforcement}" in git.`);
  }
  const a = JSON.stringify(normalise(want.rules));
  const b = JSON.stringify(normalise(have.rules));
  if (a !== b) {
    bad('ruleset-rules', `"${want.name}" rules differ from git.\n    git:    ${a}\n    github: ${b}`);
  }
  // A token without repository administration access does not get this field
  // at all: the key is ABSENT, not empty. Defaulting it to [] turns "cannot
  // see" into "nobody can bypass", which reports confident false drift on a
  // ruleset that is in fact correct. Distinguish the two.
  let bypassChecked = true;
  if (!Object.prototype.hasOwnProperty.call(have, 'bypass_actors')) {
    bypassChecked = false;
    skip('ruleset-bypass',
      `"${want.name}": GitHub did not return bypass_actors, which it omits for tokens without repository administration access. The bypass list is unchecked, not confirmed. Set AVISE_GOVERNANCE_TOKEN to a PAT with "administration: read".`);
  } else {
    const wantBypass = JSON.stringify((want.bypass_actors ?? []).map((x) => `${x.actor_type}#${x.actor_id}:${x.bypass_mode}`).sort());
    const haveBypass = JSON.stringify((have.bypass_actors ?? []).map((x) => `${x.actor_type}#${x.actor_id}:${x.bypass_mode}`).sort());
    if (wantBypass !== haveBypass) {
      bad('ruleset-bypass', `"${want.name}" bypass list differs. git: ${wantBypass}, github: ${haveBypass}. Someone widened or narrowed who can skip the rules.`);
    }
  }
  if (!problems.some((p) => p.message.includes(`"${want.name}"`))) {
    good('ruleset', `"${want.name}" matches git (${have.enforcement})`
      + (bypassChecked ? '' : ', bypass list unchecked'));
  }
}

for (const extra of liveFull.filter((r) => !expected.some((e) => e.name === r.name))) {
  bad('ruleset-unknown', `"${extra.name}" (#${extra.id}) is live on GitHub but not committed in ${dir}/. Protection should only come from reviewable files.`);
}

// --------------------------------------------- 2. every required check really exists

const workflowDir = '.github/workflows';
const jobNames = new Set();
if (existsSync(workflowDir)) {
  for (const f of readdirSync(workflowDir).filter((f) => f.endsWith('.yml'))) {
    const text = readFileSync(path.join(workflowDir, f), 'utf8');
    // Deliberately a regex and not a YAML parser: this script must run with
    // zero dependencies, like the rest of the project.
    for (const m of text.matchAll(/^\s{4}name:\s*(.+)$/gm)) jobNames.add(m[1].trim());
    for (const m of text.matchAll(/^\s{2}([a-z0-9][a-z0-9_-]*):\s*$/gm)) jobNames.add(m[1]);
  }
}
const requiredChecks = expected.flatMap((r) =>
  r.rules.filter((x) => x.type === 'required_status_checks')
    .flatMap((x) => x.parameters.required_status_checks.map((c) => c.context)));
// Not every required context comes from a workflow. A GitHub App posts check
// runs of its own: "DCO" is the DCO app, installed on the organization, and no
// amount of reading .github/workflows will find it. Reporting it as orphaned
// made the audit fail on every run for a reason that had nothing to do with
// drift — the same shape of false alarm as a 403 crashing the audit, or an
// unreadable bypass list reading as "nobody can bypass". An alarm that cries
// wolf gets ignored, and then so does the real one.
//
// The underlying concern stays: a required context nothing reports blocks every
// pull request forever, and a typo in a context name is easy. So rather than
// weakening the check, ask GitHub which checks actually arrived on a recent
// pull request, and fall back to a named list if that cannot be read.
const APP_PROVIDED = new Map([
  ['DCO', 'the DCO GitHub App (github.com/apps/dco), not a workflow'],
]);

// What has really reported on this repository lately. One call, best effort:
// an older repository with no recent pull request simply gets an empty set,
// and the fallback list covers the known cases.
const observedContexts = new Set();
{
  const prs = ghSoft(`/repos/${REPO}/pulls?state=all&per_page=5&sort=updated&direction=desc`);
  if (prs !== UNREADABLE && Array.isArray(prs)) {
    for (const pr of prs) {
      const runs = ghSoft(`/repos/${REPO}/commits/${pr.head.sha}/check-runs?per_page=100`);
      if (runs !== UNREADABLE && runs?.check_runs) {
        for (const r of runs.check_runs) observedContexts.add(r.name);
      }
      const statuses = ghSoft(`/repos/${REPO}/commits/${pr.head.sha}/status`);
      if (statuses !== UNREADABLE && statuses?.statuses) {
        for (const r of statuses.statuses) observedContexts.add(r.context);
      }
    }
  }
}

for (const check of requiredChecks) {
  const fromWorkflow = [...jobNames].some((n) => n === check || check.startsWith(n.split(' (')[0]));
  if (fromWorkflow) {
    good('required-check', `"${check}" is produced by a workflow`);
  } else if (observedContexts.has(check)) {
    good('required-check', `"${check}" is not in any workflow, but has reported on a recent pull request`);
  } else if (APP_PROVIDED.has(check)) {
    good('required-check', `"${check}" comes from ${APP_PROVIDED.get(check)}`);
  } else {
    bad('orphan-required-check', `"${check}" is required, no workflow job produces it, and nothing by that name has reported on a recent pull request. Every pull request will block forever waiting for it. Check the context name for a typo, or whether the App that provides it is still installed.`);
  }
}

// ------------------------------------------------- 3. every action is SHA-pinned

if (existsSync(workflowDir)) {
  for (const f of readdirSync(workflowDir).filter((f) => f.endsWith('.yml'))) {
    const text = readFileSync(path.join(workflowDir, f), 'utf8');
    for (const m of text.matchAll(/uses:\s*([^\s#]+)/g)) {
      const ref = m[1];
      if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
      if (!/@[0-9a-f]{40}$/.test(ref)) {
        bad('unpinned-action', `${f} uses ${ref}, which is not pinned to a 40-character commit SHA. A tag can be moved to new code; a SHA cannot.`);
      }
    }
  }
  if (!problems.some((p) => p.check === 'unpinned-action')) good('actions', 'every uses: is pinned to a commit SHA');
}

// --------------------------------------------------- 4. the invariants no rule covers

const NEED_ADMIN = 'needs a token with repository administration access; the default GITHUB_TOKEN cannot read this. Set AVISE_GOVERNANCE_TOKEN to a PAT with the "administration: read" permission for full coverage.';

const wf = ghSoft(`repos/${REPO}/actions/permissions/workflow`);
if (wf === UNREADABLE) {
  skip('token-permissions', `could not read the default Actions token setting: ${NEED_ADMIN}`);
  skip('bot-approval', 'could not read whether Actions may approve pull requests (same token limitation).');
} else {
  if (wf.default_workflow_permissions !== 'read') {
    bad('token-permissions', `the default Actions token is "${wf.default_workflow_permissions}", not "read". Every workflow can write to the repository.`);
  } else good('token-permissions', 'default Actions token is read-only');

  if (wf.can_approve_pull_request_reviews !== false) {
    bad('bot-approval', 'Actions can approve pull requests. A workflow could approve the change that added it, which defeats the review rule entirely.');
  } else good('bot-approval', 'Actions cannot approve pull requests');
}

const perms = ghSoft(`repos/${REPO}/actions/permissions`);
if (perms === UNREADABLE) {
  skip('sha-pinning', `could not read the SHA-pinning requirement: ${NEED_ADMIN}`);
} else if (perms.sha_pinning_required !== true) {
  bad('sha-pinning', 'the repository does not require actions to be SHA-pinned, so an unpinned one can be added later.');
} else good('sha-pinning', 'SHA pinning is enforced repository-wide');

const repo = gh(`repos/${REPO}`);
const sec = repo.security_and_analysis;
if (!sec) {
  skip('secret-scanning', `could not read security_and_analysis: ${NEED_ADMIN}`);
} else {
  for (const key of ['secret_scanning', 'secret_scanning_push_protection']) {
    if (sec[key]?.status !== 'enabled') bad('secret-scanning', `${key} is not enabled.`);
  }
  if (!problems.some((p) => p.check === 'secret-scanning')) good('secret-scanning', 'scanning and push protection are on');
}

if (repo.allow_merge_commit) {
  bad('merge-methods', 'merge commits are allowed, which contradicts required_linear_history and produces confusing merge failures.');
} else good('merge-methods', 'squash-only');

// ------------------------------------------------- 5. CODEOWNERS covers everything

const coFile = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'].find(existsSync);
if (!coFile) {
  bad('codeowners', 'no CODEOWNERS file, so require_code_owner_review has nobody to ask and cannot be satisfied.');
} else {
  const lines = readFileSync(coFile, 'utf8').split('\n')
    .map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const hasCatchAll = lines.some((l) => l.startsWith('* '));
  if (!hasCatchAll) {
    bad('codeowners', `${coFile} has no "*" catch-all rule, so some paths have no owner and pull requests touching them can never satisfy the review rule.`);
  } else good('codeowners', `${coFile} has a catch-all owner`);

  const owners = new Set(lines.flatMap((l) => l.split(/\s+/).slice(1)).filter((o) => o.startsWith('@')));
  if (owners.size === 1) {
    good('codeowners-count',
      `one code owner (${[...owners][0]}). This is the single point of failure: a second owner is what makes the review rule meaningful. See docs/governance-runbook.md step 86.`);
  } else {
    good('codeowners-count', `${owners.size} code owners`);
  }
}

// ----------------------------------------------------------------- report

console.log('Passing:');
for (const line of ok) console.log(`  ok    ${line}`);

if (unverified.length) {
  console.log(`\n${unverified.length} check(s) could not be verified with this token:\n`);
  for (const u of unverified) console.log(`  [${u.check}] ${u.message}`);
  console.log('\nThese are not drift. They are checks this token cannot see, so');
  console.log('treat them as unknown rather than as passing.');
}

if (problems.length === 0) {
  console.log(unverified.length
    ? '\nNo drift found in what could be checked.'
    : '\nGovernance matches git. No drift.');
  process.exit(0);
}

console.log(`\n${problems.length} problem(s):\n`);
for (const p of problems) console.log(`  [${p.check}] ${p.message}`);
console.log('\nFix by re-applying from git:  node scripts/github/rulesets.mjs apply');
console.log('Or, if the live state is correct, update the files and commit the change.');
process.exit(STRICT ? 1 : 0);
