#!/usr/bin/env node
// Policy checks that GitHub's rulesets cannot express on this plan: commit
// message shape, branch naming, committer identity, file size and type limits,
// and this project's own dependency allowlist.
//
// Enterprise rulesets have rules for most of these. A required status check
// that runs the same test is just as binding — it refuses the merge instead of
// refusing the push, and nobody can push to main anyway.
//
//   node scripts/github/check-conventions.mjs                  # vs origin/main
//   BASE_SHA=... HEAD_SHA=... node scripts/github/check-conventions.mjs
//
// Exits 0 if every check passes, 1 otherwise. Prints GitHub Actions
// annotations when running in CI.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

// This repository's existing convention, read off its own history:
//   "<scope>: <summary>" where scope is one or more comma-separated areas.
//   e.g. "server: extract LedgerBackend seam"
//        "docs, README, hooks: fail open, and record the decisions"
// Deliberately not Conventional Commits. A policy that fails the project's
// own history is the wrong policy.
const SUBJECT_SHAPE = /^[A-Za-z0-9@][A-Za-z0-9.,/@ _-]{0,48}: \S.*$/;
const MAX_SUBJECT = 80;
const BRANCH_SHAPE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const MAX_FILE_BYTES = 1 * 1024 * 1024;
const BANNED_EXTENSIONS = ['.exe', '.dll', '.so', '.dylib', '.node', '.jar', '.zip', '.tar', '.gz', '.7z', '.msi', '.pdb'];
const ALLOWED_RUNTIME_DEPS = ['better-sqlite3', '@modelcontextprotocol/sdk'];
const SENSITIVE_PATHS = ['.github/workflows/', '.github/rulesets/', '.github/CODEOWNERS', 'scripts/github/'];
const SENSITIVE_OVERRIDE_LABEL = 'approved/infra-change';
const IN_CI = process.env.GITHUB_ACTIONS === 'true';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

const failures = [];
const notes = [];
function fail(check, message, file) {
  failures.push({ check, message, file });
  if (IN_CI) console.log(`::error${file ? ` file=${file}` : ''}::${check}: ${message}`);
}
function note(message) {
  notes.push(message);
  if (IN_CI) console.log(`::notice::${message}`);
}

// ---------------------------------------------------------------- range setup

const base = process.env.BASE_SHA || 'origin/main';
const head = process.env.HEAD_SHA || 'HEAD';
let mergeBase;
try {
  mergeBase = git('merge-base', base, head);
} catch {
  console.log(`Cannot resolve ${base}..${head}; nothing to check.`);
  process.exit(0);
}

const commits = git('log', '--format=%H', `${mergeBase}..${head}`).split('\n').filter(Boolean);
const changed = commits.length
  ? git('diff', '--name-only', '--diff-filter=ACMR', mergeBase, head).split('\n').filter(Boolean)
  : [];

console.log(`Range: ${mergeBase.slice(0, 8)}..${head === 'HEAD' ? git('rev-parse', '--short', 'HEAD') : head.slice(0, 8)}`);
console.log(`${commits.length} commit(s), ${changed.length} file(s) changed\n`);

// --------------------------------------------------- 1. branch name (verified
// replacement for the Enterprise-only branch_name_pattern rule)

const branch = process.env.HEAD_BRANCH || (() => {
  try { return git('rev-parse', '--abbrev-ref', 'HEAD'); } catch { return ''; }
})();
const exemptBranch = ['main', 'HEAD', ''].includes(branch) || branch.startsWith('dependabot/');
if (exemptBranch) {
  note(`Branch name check skipped for "${branch}".`);
} else if (!BRANCH_SHAPE.test(branch)) {
  fail('branch-name', `"${branch}" needs a "topic/name" shape, lowercase, e.g. fix/lease-expiry-grace or server/backend-seam.`);
} else {
  console.log(`  ok  branch name: ${branch}`);
}

// ------------------------- 2. commit messages (replaces commit_message_pattern)

// Bot commits are not ours to shape. Dependabot writes Conventional Commits
// ("build(deps-dev): bump typescript from 5.9.3 to 7.0.2") and that is not
// configurable, so a policy demanding our own style makes every dependency
// update permanently unmergeable. The branch check already exempts them; this
// is the same exemption applied one check later.
// Check the AUTHOR, not the committer: GitHub signs these on the bot's behalf,
// so the committer reads "GitHub <noreply@github.com>" while the author is
// "dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>".
const isBotCommit = (sha) => {
  const email = git('log', '-1', '--format=%ae', sha).toLowerCase();
  const name = git('log', '-1', '--format=%an', sha).toLowerCase();
  return name.endsWith('[bot]')
    || email.includes('[bot]@users.noreply.github.com')
    || email === 'support@dependabot.com';
};

for (const sha of commits) {
  const subject = git('log', '-1', '--format=%s', sha);
  const short = sha.slice(0, 8);
  if (subject.startsWith('Merge ')) continue;              // linear history forbids these anyway
  if (exemptBranch && isBotCommit(sha)) {
    note(`Commit message check skipped for bot commit ${short}: "${subject}"`);
    continue;
  }
  if (!SUBJECT_SHAPE.test(subject)) {
    fail('commit-message', `${short} "${subject}" needs a "scope: summary" subject, e.g. "server: extract LedgerBackend seam".`);
  } else if (subject.length > MAX_SUBJECT) {
    fail('commit-message', `${short} subject is ${subject.length} characters; keep it under ${MAX_SUBJECT}.`);
  } else if (subject.endsWith('.')) {
    fail('commit-message', `${short} subject ends with a full stop.`);
  } else {
    console.log(`  ok  commit ${short}: ${subject}`);
  }
}

// ---------------------- 3. committer identity (replaces committer_email_pattern)

for (const sha of commits) {
  const email = git('log', '-1', '--format=%ce', sha);
  const name = git('log', '-1', '--format=%cn', sha);
  const short = sha.slice(0, 8);
  if (!email || !email.includes('@')) {
    fail('committer', `${short} has no usable committer email.`);
  } else if (/\.local$|@localhost$|^root@|@\(none\)$/.test(email)) {
    fail('committer', `${short} committer email "${email}" looks like an unconfigured machine default. Set user.email.`);
  } else if (!name || name.toLowerCase() === 'unknown') {
    fail('committer', `${short} has no committer name.`);
  }
}

// --------------------------------- 4. file size (replaces max_file_size rule)

for (const file of changed) {
  if (!existsSync(file)) continue;
  let bytes = 0;
  try { bytes = Number(git('cat-file', '-s', `${head}:${file}`)); } catch { continue; }
  if (bytes > MAX_FILE_BYTES) {
    fail('file-size', `${file} is ${(bytes / 1024 / 1024).toFixed(2)} MiB; the limit is ${MAX_FILE_BYTES / 1024 / 1024} MiB. Large assets do not belong in git history.`, file);
  }
}

// ------------------- 5. file types (replaces file_extension_restriction rule)

for (const file of changed) {
  const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
  if (BANNED_EXTENSIONS.includes(ext)) {
    fail('file-type', `${file} has a banned extension (${ext}). Binaries and archives are not committed to this repository.`, file);
  }
}

// ----------------- 6. sensitive paths (replaces file_path_restriction rule)
// A workflow change is the highest-value target in any repository: it runs
// with a repository token. Requiring an explicit label makes the change
// deliberate rather than something that rides along inside a larger diff.

const labels = (process.env.PR_LABELS || '').split(',').map((s) => s.trim()).filter(Boolean);
const touchedSensitive = changed.filter((f) => SENSITIVE_PATHS.some((p) => f.startsWith(p)));
if (touchedSensitive.length > 0) {
  if (labels.includes(SENSITIVE_OVERRIDE_LABEL)) {
    note(`Infrastructure change acknowledged by the "${SENSITIVE_OVERRIDE_LABEL}" label: ${touchedSensitive.join(', ')}`);
  } else if (!IN_CI) {
    note(`Would require the "${SENSITIVE_OVERRIDE_LABEL}" label: ${touchedSensitive.join(', ')}`);
  } else {
    fail('sensitive-path',
      `This changes automation that runs with repository credentials:\n  ${touchedSensitive.join('\n  ')}\n` +
      `A maintainer must review it and add the "${SENSITIVE_OVERRIDE_LABEL}" label before it can merge.`);
  }
}

// ------------------------------------- 7. this project's dependency allowlist

const pkgDirs = existsSync('packages') ? readdirSync('packages') : [];
for (const dir of pkgDirs) {
  const file = `packages/${dir}/package.json`;
  if (!existsSync(file)) continue;
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  for (const dep of Object.keys(pkg.dependencies || {})) {
    if (dep.startsWith('@avise/')) continue;
    if (!ALLOWED_RUNTIME_DEPS.includes(dep)) {
      fail('dependency-allowlist',
        `${file} declares runtime dependency "${dep}". This project allows only ${ALLOWED_RUNTIME_DEPS.join(' and ')}; everything else must be Node's standard library. Open a design-change issue first.`,
        file);
    }
  }
}

// --------------------------------------------------- 8. core purity, restated
// npm run lint already enforces this. Checked again here so the reason appears
// on the pull request rather than only in a build log.

const coreSrc = 'packages/core/src';
if (existsSync(coreSrc)) {
  const banned = /from\s+['"]node:(fs|net|http|https|dns|child_process|dgram|tls|worker_threads)['"]|require\(['"]node:(fs|net|http)/;
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]);
  for (const f of walk(coreSrc).filter((f) => f.endsWith('.ts'))) {
    if (banned.test(readFileSync(f, 'utf8'))) {
      fail('core-purity', `${f} imports a filesystem, network or process module. packages/core stays pure.`, f);
    }
  }
}

// ------------------------------------------- 9. unrendered placeholder text
// Thirty-eight literal "{EM}" strings reached the published docs, because the
// scripts that wrote them built the text with a stand-in for the em dash and
// several blocks never got the final .replace(). Nothing caught it: no check
// looks at markdown content, and a reviewer skimming a diff reads a token that
// looks deliberate as deliberate.
//
// YOUR_GITHUB_EMAIL is in this list for the same reason and is not
// hypothetical — two commits in this repository were authored by that literal
// string, so GitHub attributed them to nobody.

const PLACEHOLDERS = [
  ['{EM}', 'an em-dash stand-in that was never substituted'],
  ['YOUR_GITHUB_EMAIL', 'a template value that was never filled in'],
  ['ORG_PLACEHOLDER', 'a template value that was never filled in'],
  ['REPLACE_ME', 'a template value that was never filled in'],
  ['XXX_TODO', 'a marker that was never resolved'],
];

for (const file of changed) {
  // The runbooks legitimately quote these while explaining them, so the rule
  // is scoped to where a placeholder is always a mistake. Scripts that *write*
  // the substitution naturally contain the token.
  if (file.startsWith('docs/') && file.includes('runbook')) continue;
  if (file.startsWith('scripts/')) continue;

  let text;
  try { text = git('show', `${head}:${file}`); } catch { continue; }

  for (const [token, why] of PLACEHOLDERS) {
    if (text.includes(token)) {
      const line = text.split('\n').findIndex((l) => l.includes(token)) + 1;
      fail('placeholder',
        `${file}:${line} contains the literal "${token}" — ${why}. If it is genuinely meant to be there, it is the one case this check cannot tell apart; rename it or quote it differently.`,
        file);
      break;
    }
  }
}

// ------------------------------------------------------------------- report

console.log();
for (const n of notes) console.log(`  note  ${n}`);
if (failures.length === 0) {
  console.log('\nAll convention checks passed.');
  process.exit(0);
}
console.log(`\n${failures.length} convention check(s) failed:\n`);
for (const f of failures) console.log(`  [${f.check}] ${f.message}`);
console.log('\nSee CONTRIBUTING.md for the rules and why each exists.');
process.exit(1);
