// Property-based tests for the referee.
//
// The example tests next door check that specific pairs give specific
// verdicts. These check that properties hold across the whole input space,
// including inputs nobody thought to write down. For a referee whose entire
// value is being deterministic and total, that is the right shape of test:
// a single input that makes it throw, or disagree with itself, is a bug that
// no amount of example coverage would have found.
//
// This is also what OpenSSF Scorecard counts as fuzzing for TypeScript.

import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';

import { OPERATIONS, SCOPE_KINDS } from './types.js';
import { verdictFor } from './matrix.js';
import { parseScope, overlaps, nullResolver, ScopeParseError } from './scope.js';

const anOperation = fc.constantFrom(...OPERATIONS);
const aKind = fc.constantFrom(...SCOPE_KINDS);
const VERDICTS = new Set(['ok', 'warn', 'block']);

test('the matrix is total: every pair of operations yields a usable verdict', () => {
  fc.assert(
    fc.property(anOperation, anOperation, (a, b) => {
      const r = verdictFor(a, b);
      assert.ok(VERDICTS.has(r.verdict), `verdict out of range: ${r.verdict}`);
      assert.ok(r.rule.length > 0, 'rule id must not be empty');
      assert.ok(r.reason.length > 0, 'reason must not be empty');
    }),
    { numRuns: 500 },
  );
});

test('the matrix is deterministic: the same pair always gives the same answer', () => {
  fc.assert(
    fc.property(anOperation, anOperation, (a, b) => {
      const first = verdictFor(a, b);
      for (let i = 0; i < 5; i += 1) {
        assert.deepEqual(verdictFor(a, b), first);
      }
    }),
    { numRuns: 300 },
  );
});

test('the matrix is symmetric: who declared first does not change whether it conflicts', () => {
  // Measured, not assumed: all 36 cells agree in both directions today. If a
  // future rule makes order matter, that is a design change and this test is
  // where it should be argued, not a line in a diff nobody reads.
  fc.assert(
    fc.property(anOperation, anOperation, (a, b) => {
      assert.equal(verdictFor(a, b).verdict, verdictFor(b, a).verdict);
    }),
    { numRuns: 500 },
  );
});

test('READ never blocks anything, in either position', () => {
  // Two agents reading cannot corrupt each other, and a reader must never be
  // the reason a writer is refused. This is the under-block bias as a rule
  // rather than as a comment.
  fc.assert(
    fc.property(anOperation, (other) => {
      assert.notEqual(verdictFor('READ', other).verdict, 'block');
      assert.notEqual(verdictFor(other, 'READ').verdict, 'block');
    }),
    { numRuns: 200 },
  );
});

test('parseScope either returns a Scope or throws ScopeParseError, for any string at all', () => {
  // The fuzzing property. parseScope takes text from an agent, which means it
  // takes text from a model, which means it takes anything. A TypeError or a
  // RangeError escaping from here would surface as a crashed MCP server
  // rather than as a refusal the agent can read and act on.
  fc.assert(
    fc.property(fc.string({ maxLength: 200 }), (raw) => {
      try {
        const s = parseScope(raw);
        assert.ok(SCOPE_KINDS.includes(s.kind));
        assert.ok(OPERATIONS.includes(s.operation));
        assert.equal(typeof s.normKey, 'string');
      } catch (e) {
        assert.ok(
          e instanceof ScopeParseError,
          `parseScope(${JSON.stringify(raw)}) threw ${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`,
        );
      }
    }),
    { numRuns: 2000 },
  );
});

test('parseScope survives adversarial shapes around its delimiters', () => {
  // Generated text rarely hits ':' and '=' by chance, and those are exactly
  // where the parser splits. Build strings that are mostly delimiters.
  const nasty = fc.stringMatching(/^[:=a-z/.\s-]{0,60}$/);
  fc.assert(
    fc.property(nasty, (raw) => {
      try {
        parseScope(raw);
      } catch (e) {
        assert.ok(e instanceof ScopeParseError, `unexpected ${(e as Error)?.constructor?.name} for ${JSON.stringify(raw)}`);
      }
    }),
    { numRuns: 2000 },
  );
});

test('a well-formed scope always parses, and keeps the kind and operation it was given', () => {
  fc.assert(
    fc.property(aKind, fc.stringMatching(/^[A-Za-z0-9_./-]{1,40}$/), anOperation, (kind, key, op) => {
      const s = parseScope(`${kind}:${key}=${op}`);
      assert.equal(s.kind, kind);
      assert.equal(s.operation, op);
    }),
    { numRuns: 1000 },
  );
});

test('overlaps is reflexive and symmetric', () => {
  const aScope = fc
    .tuple(aKind, fc.stringMatching(/^[A-Za-z0-9_./-]{1,30}$/), anOperation)
    .map(([k, key, op]) => parseScope(`${k}:${key}=${op}`));

  fc.assert(
    fc.property(aScope, (s) => {
      assert.equal(overlaps(s, s, nullResolver), true, 'a scope must overlap itself');
    }),
    { numRuns: 500 },
  );

  fc.assert(
    fc.property(aScope, aScope, (a, b) => {
      assert.equal(overlaps(a, b, nullResolver), overlaps(b, a, nullResolver));
    }),
    { numRuns: 1000 },
  );
});

test('scopes of different kinds never overlap, whatever their keys', () => {
  fc.assert(
    fc.property(aKind, aKind, fc.stringMatching(/^[A-Za-z0-9_./-]{1,30}$/), (k1, k2, key) => {
      fc.pre(k1 !== k2);
      const a = parseScope(`${k1}:${key}=MODIFY`);
      const b = parseScope(`${k2}:${key}=MODIFY`);
      assert.equal(overlaps(a, b, nullResolver), false);
    }),
    { numRuns: 500 },
  );
});
