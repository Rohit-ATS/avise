#!/usr/bin/env node
// Turn security scanner findings into issues, so that a finding becomes work
// somebody can claim rather than a number on a tab nobody opens.
//
//   node scripts/github/alerts-to-issues.mjs                 # dry run
//   node scripts/github/alerts-to-issues.mjs --apply
//   node scripts/github/alerts-to-issues.mjs --apply --repo=owner/name
//
// Three things this has to get right, because a noisy bot gets muted and a
// muted bot is worse than no bot:
//
//   1. Dedupe is a lookup, not a judgement. Every issue carries a fingerprint
//      comment; an alert whose fingerprint already exists is skipped, open or
//      closed, so a closed-as-wontfix issue does not come back tomorrow.
//   2. Informational findings are filtered out by tool. OpenSSF Scorecard
//      uploads its results as code scanning alerts, so without this filter the
//      repository would get a daily issue saying it has one maintainer.
//   3. Resolved alerts close their issue, with a comment saying why.

import { execFileSync } from 'node:child_process';

const APPLY = process.argv.includes('--apply');
const repoArg = process.argv.find((a) => a.startsWith('--repo='));
const REPO = repoArg ? repoArg.split('=')[1] : (process.env.AVISE_REPO || process.env.GITHUB_REPOSITORY);

if (!REPO || !/^[^/]+\/[^/]+$/.test(REPO)) {
  console.error(`ABORT: need owner/repo. Got ${JSON.stringify(REPO)}. Set AVISE_REPO or pass --repo=owner/name.`);
  process.exit(1);
}

// Scorecard's findings are a posture score, not defects: CodeReviewID,
// MaintainedID, FuzzingID, CIIBestPracticesID. They are already visible as a
// score and several are known-and-accepted, so filing them would be a daily
// reminder of facts recorded in the README.
const IGNORED_TOOLS = new Set(['scorecard', 'ossf-scorecard', 'scorecard-action']);

// Below this, a finding is noise for a pre-alpha project with no users.
const MIN_SEVERITY = new Set(['critical', 'high', 'medium']);

const LABEL = 'security';
const FINGERPRINT = (kind, id) => `<!-- avise-alert: ${kind}-${id} -->`;

const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 26 });

const UNREADABLE = Symbol('unreadable');
const api = (path) => {
  try {
    return JSON.parse(gh(['api', path, '--paginate', '--slurp']));
  } catch (e) {
    const text = String(e.stdout || '') + String(e.stderr || '');
    if (/\b(401|403|404)\b|not accessible by integration|Advanced Security|must be enabled/i.test(text)) {
      return UNREADABLE;
    }
    throw e;
  }
};

const flat = (pages) => (Array.isArray(pages) ? pages.flat() : []);

const notes = [];
const planned = [];

// ------------------------------------------------------- what already exists

// One search, not one per alert. `in:body` finds the fingerprint comment.
const existing = new Map();   // fingerprint key -> { number, state }
try {
  const found = JSON.parse(gh([
    'api', `/search/issues?q=${encodeURIComponent(`repo:${REPO} "avise-alert:" in:body`)}&per_page=100`,
  ]));
  for (const item of found.items || []) {
    const m = (item.body || '').match(/<!--\s*avise-alert:\s*([^\s]+)\s*-->/);
    if (m) existing.set(m[1], { number: item.number, state: item.state });
  }
} catch (e) {
  notes.push(`could not search existing issues: ${e.message}`);
}

// ------------------------------------------------------- dependabot alerts

const dependabot = api(`/repos/${REPO}/dependabot/alerts?state=open&per_page=100`);
if (dependabot === UNREADABLE) {
  notes.push('dependabot alerts: not readable with this token (needs security_events: read, or Dependabot alerts are off). Skipped, not assumed empty.');
} else {
  for (const a of flat(dependabot)) {
    const sev = (a.security_advisory?.severity || '').toLowerCase();
    if (!MIN_SEVERITY.has(sev)) continue;
    const key = `dependabot-${a.number}`;
    if (existing.has(key)) continue;
    const pkg = a.dependency?.package?.name || 'unknown package';
    planned.push({
      key,
      title: `security(${sev}): ${pkg} — ${a.security_advisory?.summary || 'advisory'}`,
      labels: [LABEL, 'dependencies', 'needs-triage'],
      body: [
        FINGERPRINT('dependabot', a.number),
        `**Dependabot alert [#${a.number}](${a.html_url})** — severity **${sev}**.`,
        '',
        `| | |`,
        `| --- | --- |`,
        `| Package | \`${pkg}\` (${a.dependency?.package?.ecosystem || '?'}) |`,
        `| Manifest | \`${a.dependency?.manifest_path || '?'}\` |`,
        `| Vulnerable | \`${a.security_vulnerability?.vulnerable_version_range || '?'}\` |`,
        `| Patched in | \`${a.security_vulnerability?.first_patched_version?.identifier || 'no patch yet'}\` |`,
        `| Advisory | ${(a.security_advisory?.cve_id || a.security_advisory?.ghsa_id || '')} |`,
        '',
        '### What the advisory says',
        '',
        (a.security_advisory?.description || '').split('\n').slice(0, 12).join('\n'),
        '',
        '---',
        '',
        'Filed automatically from the Dependabot alert so it can be claimed and',
        'discussed here. Comment `/assign` to take it. This issue closes itself',
        'when the alert is resolved.',
      ].join('\n'),
    });
  }
}

// ------------------------------------------------------- code scanning alerts

const scanning = api(`/repos/${REPO}/code-scanning/alerts?state=open&per_page=100`);
if (scanning === UNREADABLE) {
  notes.push('code scanning alerts: not readable with this token. Skipped, not assumed empty.');
} else {
  for (const a of flat(scanning)) {
    const tool = (a.tool?.name || '').toLowerCase();
    if (IGNORED_TOOLS.has(tool)) continue;
    const sev = (a.rule?.security_severity_level || a.rule?.severity || '').toLowerCase();
    if (!MIN_SEVERITY.has(sev)) continue;
    const key = `codescanning-${a.number}`;
    if (existing.has(key)) continue;
    const loc = a.most_recent_instance?.location;
    const where = loc?.path ? `${loc.path}:${loc.start_line}` : 'no file associated';
    planned.push({
      key,
      title: `security(${sev}): ${a.rule?.id || 'finding'} in ${loc?.path || 'the repository'}`,
      labels: [LABEL, 'bug', 'needs-triage'],
      body: [
        FINGERPRINT('codescanning', a.number),
        `**Code scanning alert [#${a.number}](${a.html_url})** from **${a.tool?.name}** — severity **${sev}**.`,
        '',
        `| | |`,
        `| --- | --- |`,
        `| Rule | \`${a.rule?.id || '?'}\` |`,
        `| Where | \`${where}\` |`,
        `| First seen | ${a.created_at || '?'} |`,
        '',
        '### What the rule says',
        '',
        a.rule?.full_description || a.rule?.description || '(no description)',
        '',
        '---',
        '',
        'Filed automatically from the code scanning alert. Comment `/assign` to',
        'take it. This issue closes itself when the alert is resolved.',
      ].join('\n'),
    });
  }
}

// ------------------------------------------------------- close what is fixed

const openKeys = new Set(planned.map((p) => p.key));
const liveKeys = new Set();
for (const src of [dependabot, scanning]) {
  if (src === UNREADABLE) continue;
  for (const a of flat(src)) {
    const kind = a.security_advisory ? 'dependabot' : 'codescanning';
    liveKeys.add(`${kind}-${a.number}`);
  }
}

const toClose = [];
// Only consider closing when we could actually read the source, or a token
// problem would close every issue as "fixed".
if (dependabot !== UNREADABLE && scanning !== UNREADABLE) {
  for (const [key, { number, state }] of existing) {
    if (state === 'open' && !liveKeys.has(key) && !openKeys.has(key)) {
      toClose.push({ key, number });
    }
  }
}

// ------------------------------------------------------- report, then act

console.log(`alerts-to-issues for ${REPO}${APPLY ? '' : '  (dry run)'}\n`);

if (notes.length) {
  console.log('Could not check:');
  for (const n of notes) console.log(`  !  ${n}`);
  console.log('');
}

if (planned.length === 0 && toClose.length === 0) {
  console.log('Nothing to file and nothing to close.');
} else {
  for (const p of planned) console.log(`  ${APPLY ? 'filing' : 'would file'}: ${p.title}`);
  for (const c of toClose) console.log(`  ${APPLY ? 'closing' : 'would close'}: #${c.number} (${c.key} is no longer an open alert)`);
}

if (!APPLY) {
  console.log('\nRe-run with --apply to make these changes.');
  process.exit(0);
}

for (const p of planned) {
  const args = ['issue', 'create', '--repo', REPO, '--title', p.title, '--body', p.body];
  for (const l of p.labels) args.push('--label', l);
  try {
    console.log('  created: ' + gh(args).trim());
  } catch (e) {
    console.error(`  FAILED to file ${p.key}: ${String(e.stderr || e.message).trim()}`);
    process.exitCode = 1;
  }
}

for (const c of toClose) {
  try {
    gh(['issue', 'close', String(c.number), '--repo', REPO,
        '--comment', 'The alert this was filed from is no longer open — fixed, or dismissed in the Security tab. Closing automatically. Reopen if that is wrong.']);
    console.log(`  closed: #${c.number}`);
  } catch (e) {
    console.error(`  FAILED to close #${c.number}: ${String(e.stderr || e.message).trim()}`);
    process.exitCode = 1;
  }
}
