import assert from 'node:assert/strict';
import test from 'node:test';
import { matrixPairs, verdictFor } from './matrix.js';
import { OPERATIONS } from './types.js';

test('the matrix is total over all 36 operation pairs', () => {
  const pairs = matrixPairs();
  assert.equal(pairs.length, 36);
  for (const [a, b] of pairs) {
    const r = verdictFor(a, b);
    assert.ok(['ok', 'warn', 'block'].includes(r.verdict), `${a} vs ${b}`);
    assert.ok(r.rule.length > 0, `${a} vs ${b} has no rule`);
    assert.ok(r.reason.length > 0, `${a} vs ${b} has no reason`);
  }
});

test('the matrix is symmetric', () => {
  for (const [a, b] of matrixPairs()) {
    assert.deepEqual(verdictFor(a, b), verdictFor(b, a), `${a} vs ${b} is asymmetric`);
  }
});

test('the matrix is deterministic across repeated calls', () => {
  for (const [a, b] of matrixPairs()) {
    assert.deepEqual(verdictFor(a, b), verdictFor(a, b));
  }
});

test('READ never blocks anything', () => {
  for (const op of OPERATIONS) {
    assert.notEqual(verdictFor('READ', op).verdict, 'block', `READ vs ${op} must not block`);
  }
  assert.equal(verdictFor('READ', 'READ').verdict, 'ok');
  assert.equal(verdictFor('READ', 'MODIFY').verdict, 'ok');
  assert.equal(verdictFor('READ', 'DELETE').verdict, 'warn');
});

test('EXTEND against REPLACE is the documented mutation-vs-destructive block', () => {
  const r = verdictFor('REPLACE', 'EXTEND');
  assert.equal(r.verdict, 'block');
  assert.equal(r.rule, 'mutation-vs-destructive');
  assert.match(r.reason, /discard work already in progress/);
});

test('two concurrent MODIFYs block, while two EXTENDs only warn', () => {
  assert.equal(verdictFor('MODIFY', 'MODIFY').verdict, 'block');
  assert.equal(verdictFor('MODIFY', 'MODIFY').rule, 'concurrent-modification');
  assert.equal(verdictFor('EXTEND', 'EXTEND').verdict, 'warn');
  assert.equal(verdictFor('MODIFY', 'EXTEND').verdict, 'warn');
});

test('two DELETEs warn rather than block, since the work is merely duplicated', () => {
  const r = verdictFor('DELETE', 'DELETE');
  assert.equal(r.verdict, 'warn');
  assert.equal(r.rule, 'redundant-deletion');
});

test('verdictFor rejects an operation outside the fixed six', () => {
  // @ts-expect-error deliberately outside the union
  assert.throws(() => verdictFor('FROB', 'MODIFY'), /unknown operation/);
});
