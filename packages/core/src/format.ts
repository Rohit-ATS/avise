import type { Conflict, Decision, Mission } from './types.js';

/**
 * Conflict rendering. This is product surface, not logging: an agent acts on
 * these strings, so every message names the holder, the operation, the age of
 * the claim, the holder's own words, the rule, and concrete next actions.
 *
 * It lives in `core` because it is pure string building and must stay
 * byte-stable for the golden tests.
 */

const LABEL_WIDTH = 16;

function label(text: string): string {
  const padded = `${text}:`;
  return padded.length >= LABEL_WIDTH ? `${padded} ` : padded.padEnd(LABEL_WIDTH, ' ');
}

/** `12m`, `2h 5m`, `45s`. Always a short, human span. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h < 24) return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
  const d = Math.floor(h / 24);
  const hRem = h % 24;
  return hRem === 0 ? `${d}d` : `${d}d ${hRem}h`;
}

function holderTiming(conflict: Conflict, now: number): string {
  const age = formatDuration(now - conflict.holder.grantedAt);
  if (conflict.holder.status === 'expired' || conflict.holder.expiresAt <= now) {
    return `claimed ${age} ago, lease expired ${formatDuration(now - conflict.holder.expiresAt)} ago`;
  }
  return `claimed ${age} ago, lease expires in ${formatDuration(conflict.holder.expiresAt - now)}`;
}

function holderName(conflict: Conflict): string {
  return conflict.holder.agentName ?? conflict.holder.agentId;
}

/**
 * Renders one conflict in the canonical block. Shape is fixed by the golden
 * test; change it deliberately or not at all.
 */
export function formatConflict(conflict: Conflict, now: number = Date.now()): string {
  const heading = conflict.verdict === 'block' ? 'BLOCKED' : 'WARNING';
  const name = holderName(conflict);
  const summary = conflict.holder.intentSummary ?? '(no summary given)';

  const lines: string[] = [];
  lines.push(`${heading}  ${conflict.normKey}`);
  lines.push('');
  lines.push(`  ${label('You declared')}${conflict.incoming.operation}`);
  lines.push(
    `  ${label(`${name} holds`)}${conflict.holder.scope.operation}  (${holderTiming(conflict, now)})`,
  );
  lines.push(`  ${label('Their intent')}"${summary}"`);
  lines.push(`  ${label('Rule')}${conflict.rule}`);
  lines.push('');
  lines.push(`  ${conflict.reason}`);
  lines.push('');
  lines.push('  Options:');
  lines.push(`    1. query_scope("${conflict.normKey}") to see their full plan`);
  lines.push('    2. Narrow your scope so it does not overlap');
  if (conflict.leaseExpired) {
    lines.push(`    3. Confirm with ${name} that their work landed, then re-declare`);
  } else {
    lines.push("    3. Wait for their lease to expire, then re-declare");
  }

  return lines.join('\n');
}

/** Renders every conflict, most severe first. */
export function formatConflicts(
  conflicts: readonly Conflict[],
  now: number = Date.now(),
): string {
  return conflicts.map((c) => formatConflict(c, now)).join('\n\n');
}

export function formatMission(mission: Mission | null): string {
  if (mission === null) {
    return 'MISSION  (none set)\n\n  No mission recorded. Ask a human to run `avise mission set`, or call set_mission.';
  }
  const lines: string[] = [];
  lines.push('MISSION');
  lines.push('');
  lines.push(`  Goal:        ${mission.goal}`);
  if (mission.constraints.length > 0) {
    lines.push('  Constraints:');
    for (const c of mission.constraints) lines.push(`    - ${c}`);
  }
  if (mission.nonGoals.length > 0) {
    lines.push('  Non-goals:');
    for (const g of mission.nonGoals) lines.push(`    - NOT ${g}`);
  }
  lines.push(`  Set by:      ${mission.setBy}`);
  return lines.join('\n');
}

export function formatDecisions(decisions: readonly Decision[]): string {
  if (decisions.length === 0) return '';
  const lines: string[] = ['DECISIONS governing these scopes', ''];
  for (const d of decisions) {
    lines.push(`  ${d.title}`);
    for (const line of d.body.split('\n')) lines.push(`    ${line}`);
    if (d.scopeKeys.length > 0) lines.push(`    scopes: ${d.scopeKeys.join(', ')}`);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}
