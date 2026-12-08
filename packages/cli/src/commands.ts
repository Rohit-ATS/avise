import {
  formatDuration,
  overrideHealth,
  parseScope,
  OVERRIDE_RATE_EMERGENCY,
} from '@avise/core';
import type { Ledger } from '@avise/ledger';
import { allowedPathPatterns, loadPolicy, resolvePaths, type Policy } from '@avise/server';
import { join, resolve } from 'node:path';
import { detectAgents } from './detect.js';
import { fileExists, readText } from './fsutil.js';
import type { RelayDiagnosis } from './relay-doctor.js';

/**
 * The read and write commands other than `init`. Each returns text plus an
 * exit code, so the same logic is testable without spawning a process.
 */
export interface CommandOutput {
  text: string;
  code: number;
}

// ------------------------------------------------------------------- status

function pad(value: string, width: number): string {
  return value.length >= width ? value : value.padEnd(width, ' ');
}

function table(headers: string[], rows: string[][], indent = '  '): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)),
  );
  const line = (cells: string[]): string =>
    indent + cells.map((c, i) => pad(c, widths[i]!)).join('  ').trimEnd();
  const out = [line(headers), indent + widths.map((w) => '-'.repeat(w)).join('  ')];
  for (const row of rows) out.push(line(row));
  return out.join('\n');
}

export function status(ledger: Ledger, now: number = Date.now()): CommandOutput {
  const s = ledger.status(now);
  const lines: string[] = [];

  // The mission goes at the top: it is the thing a human most wants to
  // re-read, and the thing most often out of date.
  if (s.mission) {
    lines.push('MISSION');
    lines.push(`  ${s.mission.goal}`);
    for (const c of s.mission.constraints) lines.push(`  must: ${c}`);
    for (const g of s.mission.nonGoals) lines.push(`  NOT:  ${g}`);
    lines.push(`  set by ${s.mission.setBy}, ${formatDuration(now - s.mission.setAt)} ago`);
  } else {
    lines.push('MISSION  none set');
    lines.push('  Agents have nothing telling them why this work exists or what is out of scope.');
    lines.push('  Set one:  avise mission set "<goal>" --non-goal "<what is out of scope>"');
  }
  lines.push('');

  lines.push(`AGENTS  ${s.agents.length}`);
  if (s.agents.length === 0) {
    lines.push('  none registered yet');
  } else {
    lines.push(
      table(
        ['NAME', 'HELD', 'OPEN', 'LAST SEEN', 'WORKTREE'],
        s.agents.map((a) => [
          a.name,
          String(a.heldScopes),
          String(a.openIntents),
          `${formatDuration(now - a.lastSeenAt)} ago`,
          a.worktreePath ?? '-',
        ]),
      ),
    );
  }
  lines.push('');

  lines.push(`HELD SCOPES  ${s.heldScopes.length}`);
  if (s.heldScopes.length === 0) {
    lines.push('  nothing is claimed; every scope is free');
  } else {
    lines.push(
      table(
        ['SCOPE', 'OP', 'AGENT', 'EXPIRES IN', 'INTENT'],
        s.heldScopes.map((h) => [
          h.scope.normKey,
          h.scope.operation,
          h.agentName ?? h.agentId,
          formatDuration(h.expiresAt - now),
          h.intentSummary ?? '-',
        ]),
      ),
    );
  }
  lines.push('');

  lines.push(`EXPIRING SOON  ${s.expiringSoon.length}`);
  if (s.expiringSoon.length === 0) {
    lines.push('  no lease lapses in the next 5 minutes');
  } else {
    for (const h of s.expiringSoon) {
      lines.push(
        `  ${h.scope.normKey}  held by ${h.agentName ?? h.agentId}, ${formatDuration(h.expiresAt - now)} left`,
      );
    }
  }
  lines.push('');

  lines.push(`OPEN CONFLICTS  ${s.openConflicts.length}`);
  if (s.openConflicts.length === 0) {
    lines.push('  none outstanding');
  } else {
    for (const c of s.openConflicts) {
      const incoming = ledger.getAgent(c.incomingAgentId);
      const holder = ledger.getAgent(c.holderAgentId);
      lines.push('');
      lines.push(`  ${c.id}`);
      lines.push(`    ${c.verdict.toUpperCase()}  ${c.normKey}  (${c.rule})`);
      lines.push(
        `    ${incoming?.name ?? c.incomingAgentId} wants ${c.incomingOperation}, ` +
          `${holder?.name ?? c.holderAgentId} holds ${c.holderOperation}`,
      );
      lines.push(`    detected ${formatDuration(now - c.detectedAt)} ago`);
      lines.push(`    arbitrate:  avise arbitrate ${c.id} --allow | --deny`);
    }
  }

  return { text: lines.join('\n'), code: 0 };
}

// ---------------------------------------------------------------- arbitrate

export interface ArbitrateOptions {
  conflictId: string;
  decision: 'allow' | 'deny';
  note?: string;
  by?: string;
}

/** A human's ruling on one conflict. Appends to the audit log; never deletes. */
export function arbitrate(ledger: Ledger, opts: ArbitrateOptions): CommandOutput {
  const conflict = ledger.getConflict(opts.conflictId);
  if (!conflict) {
    return {
      code: 1,
      text:
        `ERROR  no conflict with id ${opts.conflictId}\n\n` +
        '  Run `avise status` to list the open conflicts and their ids.',
    };
  }
  if (conflict.resolvedAt !== null) {
    return {
      code: 1,
      text:
        `ERROR  conflict ${opts.conflictId} was already resolved\n\n` +
        `  ${conflict.resolution}\n  by ${conflict.resolvedBy ?? 'unknown'}`,
    };
  }

  const resolution = opts.note ? `${opts.decision}: ${opts.note}` : opts.decision;
  ledger.resolveConflict(opts.conflictId, resolution, opts.by ?? 'human');

  const incoming = ledger.getAgent(conflict.incomingAgentId);
  const holder = ledger.getAgent(conflict.holderAgentId);

  const lines = [
    `${opts.decision === 'allow' ? 'ALLOWED' : 'DENIED'}  ${conflict.normKey}`,
    '',
    `  Conflict ${conflict.id} is closed.`,
    `  ${incoming?.name ?? conflict.incomingAgentId} wanted ${conflict.incomingOperation}; ` +
      `${holder?.name ?? conflict.holderAgentId} holds ${conflict.holderOperation}.`,
  ];
  if (opts.note) lines.push(`  Note: ${opts.note}`);
  lines.push('');

  if (opts.decision === 'allow') {
    lines.push(
      `  This records your ruling. It does NOT move the lease: ${holder?.name ?? 'the holder'} still holds`,
    );
    lines.push('  it. To hand the scope over, have them call announce_done, or wait for the lease');
    lines.push('  to expire. avise never takes a lease away from a running agent.');
  } else {
    lines.push(
      `  ${incoming?.name ?? 'The blocked agent'} should narrow its scope or pick different work.`,
    );
  }

  return { code: 0, text: lines.join('\n') };
}

// ------------------------------------------------------------------- doctor

interface Diagnosis {
  level: 'ok' | 'warn' | 'error';
  what: string;
  fix?: string;
}

export interface DoctorOptions {
  cwd?: string;
  db?: string;
  home?: string;
  /**
   * Set when a relay is configured, which changes what `doctor` is reporting
   * on. There is no local ledger in relay-client mode and there is not
   * supposed to be, so the ledger checks are replaced by `checks` — the
   * reachability, auth and skew probes from `relay-doctor.ts`.
   *
   * The probes are passed in already run rather than performed here, so
   * `doctor` stays synchronous and testable without a socket. `bin.ts` runs
   * them, because that is where the network belongs.
   */
  relay?: {
    url: string;
    checks: readonly RelayDiagnosis[];
  };
}

/** Two paths naming the same file, allowing for separator and case differences. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => resolve(p).split('\\').join('/');
  const left = norm(a);
  const right = norm(b);
  return left === right || left.toLowerCase() === right.toLowerCase();
}

/**
 * Whether the agent's config points at this ledger.
 *
 * The config is parsed rather than substring-matched: JSON escapes the
 * backslashes in a Windows path, so comparing raw text reports a mismatch on
 * a config that is in fact correct.
 */
function configuredLedgerMatches(
  text: string,
  format: 'json' | 'toml',
  dbPath: string,
): boolean {
  if (format === 'json') {
    try {
      const doc = JSON.parse(text) as Record<string, unknown>;
      const servers = (doc['mcpServers'] ?? doc['servers']) as
        | Record<string, { args?: unknown }>
        | undefined;
      const args = servers?.['avise']?.args;
      if (!Array.isArray(args)) return false;
      const dbFlag = args.indexOf('--db');
      // No --db at all means the server falls back to this repo's git root,
      // which is this ledger.
      if (dbFlag === -1) return true;
      const configured = args[dbFlag + 1];
      return typeof configured === 'string' && samePath(configured, dbPath);
    } catch {
      return false;
    }
  }

  // TOML: match the quoted path in the avise block.
  const block = /\[mcp_servers\.avise\][\s\S]*?(?=\n\s*\[|$)/.exec(text);
  if (!block) return false;
  if (!block[0].includes('--db')) return true;
  for (const match of block[0].matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const value = match[1]!.replace(/\\(.)/g, '$1');
    if (samePath(value, dbPath)) return true;
  }
  return false;
}

/**
 * The override rate, as a sentence that says what to do about it.
 *
 * Not a number in a table. The person reading `avise doctor` is usually
 * already annoyed, and the alternative action available to them is
 * `avise init` without `--strict`. So a high rate has to read as what it is —
 * evidence that avise is refusing writes it should allow — and the fix has to
 * point at the two real remedies rather than at turning enforcement off.
 */
function overrideDiagnosis(
  counts: {
    allowed: number;
    blocked: number;
    skipped: number;
    policyAllowed: number;
  },
  hookInstalled: boolean,
): Diagnosis[] {
  const health = overrideHealth(counts);
  const out: Diagnosis[] = [];

  if (health.rate === null) {
    // Zero observations is not a 0% override rate. It is the most flattering
    // possible lie: it means no write was ever checked.
    out.push({
      level: 'ok',
      what: 'override rate: not measured — no write has been checked yet',
      ...(hookInstalled
        ? {}
        : { fix: 'Run `avise init --strict` to install the hooks that observe writes.' }),
    });
    return out;
  }

  const pct = (health.rate * 100).toFixed(0);
  const sample = `${counts.skipped} override${counts.skipped === 1 ? '' : 's'} of ${health.decisions} refusal${health.decisions === 1 ? '' : 's'}`;

  if (health.emergency) {
    out.push({
      level: 'warn',
      what:
        `override rate ${pct}% (${sample}) — above ${(OVERRIDE_RATE_EMERGENCY * 100).toFixed(0)}%, ` +
        'which means the matrix is wrong, not that people are careless',
      fix:
        'Agents are being refused writes they should be allowed, and are routing around ' +
        'avise. Run `avise guard --explain <path>` on a path that keeps being overridden. ' +
        'If a claim should never have been needed there, add it to [paths] in ' +
        '.avise/policy.toml; if the refusal is wrong for another reason, that is a matrix ' +
        'bug worth an issue. Do not answer this by removing the hooks.',
    });
  } else {
    out.push({ level: 'ok', what: `override rate ${pct}% (${sample})` });
  }

  if (counts.policyAllowed > 0) {
    // Reported on its own line, never folded into the rate above: a policy
    // exemption is a decision already made and written down, and counting it
    // as a rejection of avise's verdict would park this number permanently in
    // the red for any repository that honestly exempts its lockfiles.
    out.push({
      level: 'ok',
      what: `${counts.policyAllowed} write${counts.policyAllowed === 1 ? '' : 's'} allowed by a [paths] exemption, not counted in the rate`,
    });
  }

  out.push({
    level: 'ok',
    what: `${counts.allowed} write${counts.allowed === 1 ? '' : 's'} were covered by a claim`,
  });

  return out;
}

/**
 * Checks the ledger, the configs and the hooks, and says what is wrong and how
 * to fix it. A missing mission is a warning, never an error: avise works fully
 * without one.
 */
export function doctor(
  ledger: Ledger | null,
  ledgerError: string | null,
  opts: DoctorOptions = {},
): CommandOutput {
  const cwd = opts.cwd ?? process.cwd();
  const paths = resolvePaths({ cwd, ...(opts.db !== undefined ? { db: opts.db } : {}) });
  const policy: Policy = loadPolicy(paths.aviseDir);
  const found: Diagnosis[] = [];

  // --- repository
  if (paths.dbSource === 'cwd') {
    found.push({
      level: 'warn',
      what: `not inside a git repository (using ${paths.repoRoot})`,
      fix: 'Run avise from inside your repo, or pass --db to name the ledger explicitly.',
    });
  } else {
    found.push({ level: 'ok', what: `repository root: ${paths.repoRoot}` });
  }

  // --- ledger, or the relay that stands in for it
  if (opts.relay !== undefined) {
    found.push({
      level: 'ok',
      what: `no local ledger: coordinating through the relay at ${opts.relay.url}`,
    });
    found.push(...opts.relay.checks);
  } else if (ledgerError !== null || ledger === null) {
    found.push({
      level: 'error',
      what: `ledger at ${paths.dbPath} could not be opened: ${ledgerError ?? 'unknown error'}`,
      fix: `Run \`avise init\` to create it. If the file exists but is corrupt, move it aside: the ledger is local state and safe to lose (mv "${paths.dbPath}" "${paths.dbPath}.broken").`,
    });
  } else {
    const s = ledger.status();
    found.push({
      level: 'ok',
      what: `ledger: ${paths.dbPath} (${s.agents.length} agents, ${s.heldScopes.length} held scopes, ${s.openConflicts.length} open conflicts)`,
    });

    if (s.mission === null) {
      found.push({
        level: 'warn',
        what: 'no mission is set, so agents are not told why this work exists',
        fix: 'avise mission set "<goal>" --constraint "<what must hold>" --non-goal "<what is out of scope>"',
      });
    } else {
      found.push({ level: 'ok', what: `mission set by ${s.mission.setBy}` });
      if (s.mission.nonGoals.length === 0) {
        found.push({
          level: 'warn',
          what: 'the mission has no non-goals',
          fix: 'Add them with --non-goal. Non-goals prevent collisions before any scope is declared, because an agent reads them and never forms the intent.',
        });
      }
    }

    if (s.openConflicts.length > 0) {
      found.push({
        level: 'warn',
        what: `${s.openConflicts.length} conflict${s.openConflicts.length === 1 ? '' : 's'} awaiting a human`,
        fix: 'avise status  (then: avise arbitrate <conflict-id> --allow | --deny)',
      });
    }
  }

  // --- policy
  if (policy.source === null) {
    found.push({
      level: 'ok',
      what: `no policy file; using defaults (lease ${policy.leaseSeconds}s, on_block=${policy.onBlock})`,
    });
  } else {
    found.push({ level: 'ok', what: `policy: ${policy.source}` });
    for (const warning of policy.warnings) {
      found.push({
        level: 'warn',
        what: `policy: ${warning}`,
        fix: `Fix the line in ${policy.source}; the default is being used for it.`,
      });
    }
  }
  if (policy.onBlock === 'warn') {
    found.push({
      level: 'warn',
      what: 'on_block = "warn": avise is advisory-soft, so nothing is ever blocked',
      fix: 'Set on_block = "refuse" in .avise/policy.toml to make blocks binding.',
    });
  }

  // --- agent configs
  const detected = detectAgents(paths.repoRoot, opts.home);
  // In relay mode the config points at `avise mcp --relay`, not at a ledger
  // path, so the "points at a different ledger" check below has nothing to
  // compare and would warn on a correct setup.
  const checkLedgerPath = opts.relay === undefined;
  if (detected.length === 0) {
    found.push({
      level: 'warn',
      what: 'no coding agent detected in this repo',
      fix: 'avise looks for .claude/, CLAUDE.md, .cursor/, .codex/, AGENTS.md or ~/.claude.json. Add the MCP server by hand if your agent is elsewhere.',
    });
  }
  for (const agent of detected) {
    const configPath = join(paths.repoRoot, agent.configPath);
    const text = readText(configPath);
    if (text === null) {
      found.push({
        level: 'error',
        what: `${agent.label} is installed but ${agent.configPath} is missing, so it cannot see avise`,
        fix: 'Run `avise init` to write it.',
      });
      continue;
    }
    if (!/\bavise\b/.test(text)) {
      found.push({
        level: 'error',
        what: `${agent.configPath} has no avise entry, so ${agent.label} will not call it`,
        fix: 'Run `avise init` to merge the entry in. Your existing servers are preserved and the file is backed up first.',
      });
      continue;
    }
    if (checkLedgerPath && !configuredLedgerMatches(text, agent.configFormat, paths.dbPath)) {
      found.push({
        level: 'warn',
        what: `${agent.configPath} points at a different ledger than this one (${paths.dbPath})`,
        fix: 'Two agents on two ledgers cannot see each other. Re-run `avise init --db <shared path>` in each worktree, pointing both at one file.',
      });
    } else {
      found.push({ level: 'ok', what: `${agent.label}: configured in ${agent.configPath}` });
    }
  }

  // --- instructions
  if (fileExists(join(paths.repoRoot, 'AVISE.md'))) {
    found.push({ level: 'ok', what: 'AVISE.md present' });
  } else {
    found.push({
      level: 'warn',
      what: 'AVISE.md is missing, so agents have no instructions telling them to declare first',
      fix: 'Run `avise init`.',
    });
  }
  for (const file of ['CLAUDE.md', 'AGENTS.md']) {
    const path = join(paths.repoRoot, file);
    const text = readText(path);
    if (text === null) continue;
    if (!/AVISE\.md/.test(text)) {
      found.push({
        level: 'warn',
        what: `${file} does not reference AVISE.md, so agents may never read it`,
        fix: 'Run `avise init`, or add: Read @AVISE.md and follow it before editing any file in this repo.',
      });
    } else {
      found.push({ level: 'ok', what: `${file} references AVISE.md` });
    }
  }

  // --- hooks (opt-in, so their absence is informational)
  const shim = join(paths.repoRoot, '.avise', 'hooks', 'claude-pretooluse.mjs');
  const settings = readText(join(paths.repoRoot, '.claude', 'settings.json'));
  const hookInstalled = fileExists(shim) && settings !== null && settings.includes('claude-pretooluse');
  const preCommit = fileExists(join(paths.repoRoot, '.git', 'hooks', 'pre-commit'));
  found.push(
    hookInstalled
      ? {
          level: 'ok',
          what:
            'strict mode: an uncovered write is refused, and so is one avise could not check',
        }
      : {
          level: 'ok',
          what: 'advisory mode: agents must choose to call avise (run `avise init --strict` to enforce it)',
        },
  );
  if (hookInstalled && !preCommit) {
    found.push({
      level: 'warn',
      what: 'the write hook is installed but the git pre-commit hook is not',
      fix: 'Run `avise init --strict`. Without it an agent can write nothing and still commit everything.',
    });
  }

  // --- path exemptions
  const allowed = allowedPathPatterns(policy);
  if (allowed.length > 0) {
    found.push({
      level: 'ok',
      what:
        allowed.length === 1
          ? `1 path exemption needs no claim: ${allowed[0]!}`
          : `${allowed.length} path exemptions need no claim: ${allowed.join(', ')}`,
    });
  }

  // --- the override rate
  //
  // This goes last among the checks because it is the one a reader should
  // leave with. Everything above says whether avise is installed; this says
  // whether it is working.
  if (ledger !== null) {
    found.push(...overrideDiagnosis(ledger.enforcementCounts(), hookInstalled));
  }

  // --- gitignore
  const gitignore = readText(join(paths.repoRoot, '.gitignore'));
  if (gitignore !== null && !/^\s*\.avise\/?\s*$/m.test(gitignore)) {
    found.push({
      level: 'warn',
      what: '.avise/ is not in .gitignore, so the ledger may get committed',
      fix: 'Run `avise init`, or add `.avise/` to .gitignore.',
    });
  }

  const errors = found.filter((f) => f.level === 'error');
  const warnings = found.filter((f) => f.level === 'warn');

  const lines: string[] = ['avise doctor', ''];
  for (const f of found) {
    const mark = f.level === 'ok' ? '  ok   ' : f.level === 'warn' ? '  warn ' : '  ERROR';
    lines.push(`${mark} ${f.what}`);
    if (f.fix) lines.push(`         fix: ${f.fix}`);
  }
  lines.push('');
  if (errors.length === 0 && warnings.length === 0) {
    lines.push('  All good.');
  } else {
    lines.push(
      `  ${errors.length} error${errors.length === 1 ? '' : 's'}, ${warnings.length} warning${warnings.length === 1 ? '' : 's'}.`,
    );
    if (errors.length === 0) {
      lines.push('  Warnings do not stop avise working.');
    }
  }

  return { text: lines.join('\n'), code: errors.length > 0 ? 1 : 0 };
}

// ------------------------------------------------------------------ mission

export function missionShow(ledger: Ledger, now: number = Date.now()): CommandOutput {
  const mission = ledger.getMission();
  if (mission === null) {
    return {
      code: 0,
      text:
        'MISSION  none set\n\n' +
        '  Set one so every agent is told why this work exists:\n' +
        '    avise mission set "<goal>" --constraint "<what must hold>" --non-goal "<out of scope>"',
    };
  }
  const lines = ['MISSION', '', `  Goal:  ${mission.goal}`];
  if (mission.constraints.length > 0) {
    lines.push('  Constraints:');
    for (const c of mission.constraints) lines.push(`    - ${c}`);
  }
  if (mission.nonGoals.length > 0) {
    lines.push('  Non-goals:');
    for (const g of mission.nonGoals) lines.push(`    - NOT ${g}`);
  }
  lines.push('');
  lines.push(`  Set by ${mission.setBy}, ${formatDuration(now - mission.setAt)} ago.`);
  lines.push('  Every declare_intent response carries this, unprompted.');
  return { code: 0, text: lines.join('\n') };
}

export function missionSet(
  ledger: Ledger,
  input: { goal: string; constraints: string[]; nonGoals: string[]; author?: string },
): CommandOutput {
  const goal = input.goal.trim();
  if (goal === '') {
    return {
      code: 1,
      text:
        'ERROR  a mission needs a goal\n\n' +
        '  avise mission set "<why this work exists>" [--constraint "..."] [--non-goal "..."]',
    };
  }

  const previous = ledger.getMission();
  ledger.setMission({
    goal,
    constraints: input.constraints,
    nonGoals: input.nonGoals,
    author: input.author ?? 'human',
  });

  const lines = ['MISSION SET', ''];
  if (previous) {
    lines.push(
      `  Supersedes the previous mission (${previous.id}), which is kept on record, not overwritten.`,
    );
    lines.push('');
  }
  lines.push(missionShow(ledger).text.split('\n').slice(2).join('\n'));
  return { code: 0, text: lines.join('\n') };
}

/** Validates a scope string from the command line, for `avise query`. */
export function normalizeScopeArg(raw: string): string {
  const scope = parseScope(raw.includes('=') ? raw : `${raw}=READ`);
  return scope.normKey;
}
