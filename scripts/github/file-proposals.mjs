#!/usr/bin/env node
// File a batch of proposed features as issues, from one markdown file.
//
//   node scripts/github/file-proposals.mjs proposals.md            # dry run
//   node scripts/github/file-proposals.mjs proposals.md --apply
//
// The flow this exists for: someone (or something) proposes several features,
// you pick the ones worth doing, and each chosen one becomes a claimable issue
// rather than a paragraph in a chat log nobody can search. Since every pull
// request must name the issue it closes, the issue is also where the reasoning
// for the change ends up living.
//
// File format — one issue per `## ` heading:
//
//   ## server: explain why a lease is about to expire
//   labels: enhancement, area/server, good first issue
//
//   Body markdown. Everything until the next `## ` heading.
//
// `labels:` is optional and must be the first line after the heading.

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const file = args.find((a) => !a.startsWith('--'));
const repoArg = args.find((a) => a.startsWith('--repo='));
const REPO = repoArg ? repoArg.split('=')[1] : (process.env.AVISE_REPO || process.env.GITHUB_REPOSITORY);

if (!file) {
  console.error('Usage: node scripts/github/file-proposals.mjs <file.md> [--apply] [--repo=owner/name]');
  process.exit(1);
}
if (!REPO || !/^[^/]+\/[^/]+$/.test(REPO)) {
  console.error(`ABORT: need owner/repo. Got ${JSON.stringify(REPO)}. Set AVISE_REPO or pass --repo=owner/name.`);
  process.exit(1);
}

const gh = (a) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 1 << 24 });

// Only labels that exist — gh fails the whole issue on an unknown one, and
// losing the body because of a typo in a label is a bad trade.
let known = new Set();
try {
  known = new Set(JSON.parse(gh(['label', 'list', '--repo', REPO, '--limit', '200', '--json', 'name']))
    .map((l) => l.name));
} catch (e) {
  console.error(`WARNING: could not list labels (${String(e.stderr || e.message).trim()}). Labels will be sent unchecked.`);
}

const text = readFileSync(file, 'utf8');
const blocks = text.split(/^## /m).slice(1);

if (blocks.length === 0) {
  console.error(`No "## " headings found in ${file}. Nothing to file.`);
  process.exit(1);
}

const DEFAULT_LABELS = ['enhancement', 'needs-triage'];
const proposals = [];
const warnings = [];

for (const block of blocks) {
  const lines = block.split(/\r?\n/);
  const title = lines[0].trim();
  let rest = lines.slice(1);

  let labels = [...DEFAULT_LABELS];
  const labelLine = rest.find((l) => l.trim() !== '');
  if (labelLine && /^labels:/i.test(labelLine.trim())) {
    labels = labelLine.trim().replace(/^labels:/i, '').split(',').map((s) => s.trim()).filter(Boolean);
    rest = rest.slice(rest.indexOf(labelLine) + 1);
  }

  if (known.size) {
    const unknown = labels.filter((l) => !known.has(l));
    if (unknown.length) {
      warnings.push(`"${title}": dropping labels that do not exist — ${unknown.join(', ')}`);
      labels = labels.filter((l) => known.has(l));
    }
  }

  const body = rest.join('\n').trim() + [
    '',
    '',
    '---',
    '',
    'Proposed, then selected by a maintainer. **Unclaimed** — comment `/assign`',
    'to take it, or `/assign` on any open issue. The pull request that does this',
    'must say `Fixes #<this issue>`; that is enforced by the `issue-link` check.',
  ].join('\n');

  if (!title) { warnings.push('skipped a block with an empty heading'); continue; }
  proposals.push({ title, labels, body });
}

console.log(`file-proposals -> ${REPO}${APPLY ? '' : '  (dry run)'}\n`);
for (const w of warnings) console.log(`  !  ${w}`);
if (warnings.length) console.log('');

for (const p of proposals) {
  console.log(`  ${APPLY ? 'filing' : 'would file'}: ${p.title}`);
  console.log(`      labels: ${p.labels.join(', ') || '(none)'}`);
  console.log(`      body:   ${p.body.split('\n').length} lines`);
}

if (!APPLY) {
  console.log(`\n${proposals.length} issue(s). Re-run with --apply to file them.`);
  process.exit(0);
}

for (const p of proposals) {
  const a = ['issue', 'create', '--repo', REPO, '--title', p.title, '--body', p.body];
  for (const l of p.labels) a.push('--label', l);
  try {
    console.log('  created: ' + gh(a).trim());
  } catch (e) {
    console.error(`  FAILED "${p.title}": ${String(e.stderr || e.message).trim()}`);
    process.exitCode = 1;
  }
}
