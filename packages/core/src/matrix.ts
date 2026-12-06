import { OPERATIONS, type MatrixResult, type Operation, type Verdict } from './types.js';

/**
 * The referee. A 6x6 lookup table over operations — no I/O, no model call, no
 * heuristics. Determinism here is what makes a published benchmark claim
 * defensible, so nothing in this file may ever become data-dependent.
 */

type Pair = `${Operation}|${Operation}`;

function pair(a: Operation, b: Operation): Pair {
  return `${a}|${b}`;
}

interface Entry {
  verdict: Verdict;
  rule: string;
  reason: string;
}

/**
 * Declared one way round only; `verdictFor` canonicalizes the lookup so the
 * table cannot drift out of symmetry.
 */
const TABLE: Partial<Record<Pair, Entry>> = {
  // --- READ against everything -------------------------------------------
  'READ|READ': {
    verdict: 'ok',
    rule: 'read-read',
    reason: 'Two reads never interfere.',
  },
  'READ|MODIFY': {
    verdict: 'ok',
    rule: 'read-vs-mutation',
    reason:
      'A read alongside an in-flight change is allowed, but what you read may be superseded before you act on it.',
  },
  'READ|EXTEND': {
    verdict: 'ok',
    rule: 'read-vs-mutation',
    reason:
      'A read alongside an in-flight addition is allowed, but what you read may be superseded before you act on it.',
  },
  'READ|REPLACE': {
    verdict: 'warn',
    rule: 'read-vs-destructive',
    reason:
      'The holder is replacing what you are reading, so any conclusion you draw from the current text will be stale.',
  },
  'READ|DELETE': {
    verdict: 'warn',
    rule: 'read-vs-destructive',
    reason:
      'The holder is deleting what you are reading, so anything you build on it will dangle.',
  },
  'READ|RENAME': {
    verdict: 'warn',
    rule: 'read-vs-rename',
    reason:
      'The holder is renaming this, so the name you read will not exist by the time you reference it.',
  },

  // --- mutation against mutation -----------------------------------------
  'MODIFY|MODIFY': {
    verdict: 'block',
    rule: 'concurrent-modification',
    reason:
      'Two agents editing the same target produce exactly the textual conflict this tool exists to prevent.',
  },
  'MODIFY|EXTEND': {
    verdict: 'warn',
    rule: 'mutation-vs-extension',
    reason:
      'One agent is changing what is there while another adds alongside it; the edits often merge, but may not.',
  },
  'EXTEND|EXTEND': {
    verdict: 'warn',
    rule: 'concurrent-extension',
    reason:
      'Both agents are adding to the same target; additions usually merge, but duplicated work is likely.',
  },

  // --- mutation against destructive --------------------------------------
  'MODIFY|REPLACE': {
    verdict: 'block',
    rule: 'mutation-vs-destructive',
    reason: 'A REPLACE would discard work already in progress on the same target.',
  },
  'EXTEND|REPLACE': {
    verdict: 'block',
    rule: 'mutation-vs-destructive',
    reason: 'A REPLACE would discard work already in progress on the same target.',
  },
  'MODIFY|DELETE': {
    verdict: 'block',
    rule: 'mutation-vs-destructive',
    reason: 'A DELETE would remove the target another agent is mid-way through changing.',
  },
  'EXTEND|DELETE': {
    verdict: 'block',
    rule: 'mutation-vs-destructive',
    reason: 'A DELETE would remove the target another agent is mid-way through extending.',
  },
  'MODIFY|RENAME': {
    verdict: 'block',
    rule: 'mutation-vs-rename',
    reason:
      'A RENAME moves the target out from under an in-flight edit, and leaves the other agent patching a name that no longer exists.',
  },
  'EXTEND|RENAME': {
    verdict: 'block',
    rule: 'mutation-vs-rename',
    reason:
      'A RENAME moves the target out from under an in-flight addition, and leaves the other agent patching a name that no longer exists.',
  },

  // --- destructive against destructive -----------------------------------
  'REPLACE|REPLACE': {
    verdict: 'block',
    rule: 'destructive-vs-destructive',
    reason: 'Two replacements of the same target cannot both survive.',
  },
  'REPLACE|DELETE': {
    verdict: 'block',
    rule: 'destructive-vs-destructive',
    reason: 'One agent is rewriting what the other is removing.',
  },
  'REPLACE|RENAME': {
    verdict: 'block',
    rule: 'destructive-vs-destructive',
    reason: 'One agent is rewriting what the other is moving.',
  },
  'DELETE|DELETE': {
    verdict: 'warn',
    rule: 'redundant-deletion',
    reason:
      'Both agents are deleting the same target, so the work is duplicated rather than conflicting; whoever gets there second should drop it from their plan.',
  },
  'DELETE|RENAME': {
    verdict: 'block',
    rule: 'destructive-vs-destructive',
    reason: 'One agent is removing what the other is moving.',
  },
  'RENAME|RENAME': {
    verdict: 'block',
    rule: 'destructive-vs-destructive',
    reason: 'Two renames of the same target cannot both apply.',
  },
};

const ORDER: ReadonlyMap<Operation, number> = new Map(
  OPERATIONS.map((op, i) => [op, i] as const),
);

/**
 * The verdict for two operations contending over one overlapping scope.
 * Symmetric, total over all 36 pairs, and free of I/O.
 */
export function verdictFor(a: Operation, b: Operation): MatrixResult {
  const ai = ORDER.get(a);
  const bi = ORDER.get(b);
  if (ai === undefined || bi === undefined) {
    throw new Error(
      `verdictFor: unknown operation ${JSON.stringify(ai === undefined ? a : b)}`,
    );
  }

  // Canonical direction: lower-index operation first.
  const key = ai <= bi ? pair(a, b) : pair(b, a);
  const entry = TABLE[key];
  if (!entry) {
    // Unreachable for the fixed six operations; kept so an added operation
    // fails loudly in tests rather than silently returning `ok`.
    throw new Error(`verdictFor: no matrix entry for ${key}`);
  }

  return Object.freeze({ verdict: entry.verdict, rule: entry.rule, reason: entry.reason });
}

/** Every operation pair in canonical order. Used by the exhaustiveness test. */
export function matrixPairs(): ReadonlyArray<readonly [Operation, Operation]> {
  const out: Array<readonly [Operation, Operation]> = [];
  for (const a of OPERATIONS) for (const b of OPERATIONS) out.push([a, b] as const);
  return out;
}
