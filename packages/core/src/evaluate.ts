import { verdictFor } from './matrix.js';
import { nullResolver, overlaps } from './scope.js';
import type {
  Conflict,
  EvaluateOptions,
  Evaluation,
  HeldScope,
  Scope,
  Verdict,
} from './types.js';

const RANK: Readonly<Record<Verdict, number>> = { ok: 0, warn: 1, block: 2 };

function worst(a: Verdict, b: Verdict): Verdict {
  return RANK[a] >= RANK[b] ? a : b;
}

/** Caps a verdict at `ceiling`, never raising it. */
function cap(verdict: Verdict, ceiling: Verdict | undefined): Verdict {
  if (ceiling === undefined) return verdict;
  return RANK[verdict] <= RANK[ceiling] ? verdict : ceiling;
}

/**
 * Compares declared scopes against the scopes already spoken for.
 *
 * Pure: the caller supplies `existing` and the clock. A lapsed lease is
 * advisory only — it downgrades to `warn` and never blocks, because a crashed
 * agent must not be able to wedge the repository.
 */
export function evaluate(
  incoming: readonly Scope[],
  existing: readonly HeldScope[],
  opts: EvaluateOptions = {},
): Evaluation {
  const now = opts.now ?? Date.now();
  const resolver = opts.resolver ?? nullResolver;
  const overrides = opts.overrides;
  const conflicts: Conflict[] = [];
  let verdict: Verdict = 'ok';

  for (const mine of incoming) {
    for (const held of existing) {
      if (held.status === 'released') continue;
      if (opts.selfAgentId !== undefined && held.agentId === opts.selfAgentId) continue;
      if (!overlaps(mine, held.scope, resolver)) continue;

      const base = verdictFor(mine.operation, held.scope.operation);
      const leaseExpired = held.status === 'expired' || held.expiresAt <= now;

      let ruled: Verdict = base.verdict;
      let rule = base.rule;
      let reason = base.reason;

      if (leaseExpired) {
        // Downgrade, never escalate: the holder may well be gone.
        ruled = cap(ruled, 'warn');
        rule = `lease-expired:${base.rule}`;
        reason =
          `${base.reason} The holder's lease has already expired, so this is advisory only — ` +
          `verify their work landed before you proceed.`;
      }

      ruled = cap(ruled, overrides?.[mine.normKey]);

      verdict = worst(verdict, ruled);
      if (ruled === 'ok') continue;

      conflicts.push(
        Object.freeze({
          verdict: ruled,
          rule,
          reason,
          normKey: mine.normKey,
          incoming: mine,
          holder: held,
          leaseExpired,
        }),
      );
    }
  }

  // Most severe first, so an agent reading the top of the list reads the
  // reason it was stopped.
  conflicts.sort((a, b) => RANK[b.verdict] - RANK[a.verdict]);

  return { verdict, conflicts };
}
