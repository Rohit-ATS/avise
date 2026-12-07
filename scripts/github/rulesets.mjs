#!/usr/bin/env node
// Applies the branch rulesets in .github/rulesets/ to the GitHub repository.
//
// Repository settings are the one part of this project that does not live in
// git by default, which makes them the one part nobody can review and nobody
// notices drifting. Keeping them as files and applying them from here makes a
// protection change a reviewable diff like anything else.
//
//   node scripts/github/rulesets.mjs show
//   node scripts/github/rulesets.mjs apply --enforcement=disabled   # create inert
//   node scripts/github/rulesets.mjs apply                          # enforce
//   node scripts/github/rulesets.mjs delete --yes
//
// Needs the `gh` CLI, authenticated with admin on the repository.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const RULESET_DIR = fileURLToPath(new URL('../../.github/rulesets/', import.meta.url));

function gh(args, { input } = {}) {
  try {
    return execFileSync('gh', args, {
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    const detail = (err.stderr || err.stdout || err.message || '').toString().trim();
    throw new Error(`gh ${args.join(' ')}\n  ${detail}`);
  }
}

function parseArgs(argv) {
  const out = { command: argv[0] ?? 'show', enforcement: null, repo: null, yes: false };
  for (const arg of argv.slice(1)) {
    if (arg === '--yes') out.yes = true;
    else if (arg.startsWith('--enforcement=')) out.enforcement = arg.split('=')[1];
    else if (arg.startsWith('--repo=')) out.repo = arg.split('=')[1];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (out.enforcement && !['active', 'disabled', 'evaluate'].includes(out.enforcement)) {
    throw new Error(`--enforcement must be active, disabled or evaluate (got ${out.enforcement})`);
  }
  return out;
}

function resolveRepo(explicit) {
  if (explicit) return explicit;
  if (process.env.AVISE_REPO) return process.env.AVISE_REPO;
  return gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
}

function localRulesets() {
  return readdirSync(RULESET_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => {
      const file = path.join(RULESET_DIR, f);
      const body = JSON.parse(readFileSync(file, 'utf8'));
      if (!body.name) throw new Error(`${f} has no "name"`);
      return { file: f, body };
    });
}

function remoteRulesets(repo) {
  return JSON.parse(gh(['api', `repos/${repo}/rulesets`, '--paginate']));
}

function ruleSummary(body) {
  return body.rules
    .map((rule) => {
      if (rule.type === 'required_status_checks') {
        const checks = rule.parameters.required_status_checks.map((c) => c.context);
        return `required_status_checks(${checks.join(', ')})`;
      }
      if (rule.type === 'pull_request') {
        const p = rule.parameters;
        return `pull_request(approvals=${p.required_approving_review_count}, codeowners=${p.require_code_owner_review})`;
      }
      return rule.type;
    })
    .join('\n      - ');
}

const { command, enforcement, repo: repoArg, yes } = parseArgs(process.argv.slice(2));
const repo = resolveRepo(repoArg);
const local = localRulesets();

if (command === 'show') {
  console.log(`repo: ${repo}\n`);
  console.log('Defined in .github/rulesets/:');
  for (const { file, body } of local) {
    console.log(`  ${body.name}  (${file}, ${body.enforcement})`);
    console.log(`      - ${ruleSummary(body)}`);
    const bypass = body.bypass_actors ?? [];
    console.log(`    bypass: ${bypass.length === 0
      ? 'nobody, including admins'
      : bypass.map((b) => `${b.actor_type}#${b.actor_id} (${b.bypass_mode})`).join(', ')}`);
  }
  console.log('\nLive on GitHub:');
  const remote = remoteRulesets(repo);
  if (remote.length === 0) console.log('  (none — main is unprotected)');
  for (const r of remote) console.log(`  #${r.id}  ${r.name}  (${r.enforcement})`);
  process.exit(0);
}

if (command === 'apply') {
  const remote = remoteRulesets(repo);
  for (const { file, body } of local) {
    const payload = { ...body };
    if (enforcement) payload.enforcement = enforcement;

    const existing = remote.find((r) => r.name === payload.name);
    const input = JSON.stringify(payload);

    if (existing) {
      gh(['api', '--method', 'PUT', `repos/${repo}/rulesets/${existing.id}`, '--input', '-'], { input });
      console.log(`updated  #${existing.id}  ${payload.name}  (${payload.enforcement})  <- ${file}`);
    } else {
      const created = JSON.parse(
        gh(['api', '--method', 'POST', `repos/${repo}/rulesets`, '--input', '-'], { input }),
      );
      console.log(`created  #${created.id}  ${payload.name}  (${created.enforcement})  <- ${file}`);
    }
  }
  console.log('\nVerify with: node scripts/github/rulesets.mjs show');
  process.exit(0);
}

if (command === 'delete') {
  if (!yes) {
    console.error('This removes branch protection from the default branch. Re-run with --yes.');
    process.exit(1);
  }
  const remote = remoteRulesets(repo);
  const names = new Set(local.map((l) => l.body.name));
  for (const r of remote.filter((r) => names.has(r.name))) {
    gh(['api', '--method', 'DELETE', `repos/${repo}/rulesets/${r.id}`]);
    console.log(`deleted  #${r.id}  ${r.name}`);
  }
  process.exit(0);
}

console.error(`Unknown command: ${command}. Expected show, apply or delete.`);
process.exit(1);
