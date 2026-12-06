import assert from 'node:assert/strict';
import test from 'node:test';
import { nullResolver, overlaps, parseScope, parseScopes, ScopeParseError } from './scope.js';
import { OPERATIONS, SCOPE_KINDS } from './types.js';

test('parseScope parses kind, key and operation', () => {
  const s = parseScope('symbol:PaymentService=EXTEND');
  assert.equal(s.kind, 'symbol');
  assert.equal(s.key, 'PaymentService');
  assert.equal(s.operation, 'EXTEND');
  assert.equal(s.normKey, 'symbol:PaymentService');
  assert.equal(s.raw, 'symbol:PaymentService=EXTEND');
});

test('parseScope accepts every kind and every operation', () => {
  for (const kind of SCOPE_KINDS) {
    for (const op of OPERATIONS) {
      const s = parseScope(`${kind}:thing=${op}`);
      assert.equal(s.kind, kind);
      assert.equal(s.operation, op);
    }
  }
});

test('parseScope normalizes case of kind and operation but not the key', () => {
  const s = parseScope('  FILE:src/Pay.ts=modify  ');
  assert.equal(s.kind, 'file');
  assert.equal(s.operation, 'MODIFY');
  assert.equal(s.key, 'src/Pay.ts');
  assert.equal(s.normKey, 'file:src/Pay.ts');
});

test('parseScope canonicalizes file paths so differently written paths collide', () => {
  const a = parseScope('file:./src//pay.ts=MODIFY');
  const b = parseScope('file:src\\pay.ts=MODIFY');
  assert.equal(a.normKey, 'file:src/pay.ts');
  assert.equal(a.normKey, b.normKey);
});

test('parseScope canonicalizes routes by method and trailing slash', () => {
  const a = parseScope('route:get   /users/:id/=MODIFY');
  const b = parseScope('route:GET /users/:id=MODIFY');
  assert.equal(a.normKey, b.normKey);
  assert.equal(a.normKey, 'route:GET /users/:id');
});

test('parseScope rejects a missing operation with an actionable hint', () => {
  try {
    parseScope('symbol:PaymentService');
    assert.fail('expected a throw');
  } catch (err) {
    assert.ok(err instanceof ScopeParseError);
    assert.match(err.message, /missing the =OPERATION suffix/);
    assert.match(err.hint, /symbol:PaymentService=MODIFY/);
  }
});

test('parseScope rejects an unknown kind and lists the valid kinds', () => {
  try {
    parseScope('klass:Payment=MODIFY');
    assert.fail('expected a throw');
  } catch (err) {
    assert.ok(err instanceof ScopeParseError);
    assert.match(err.message, /unknown scope kind "klass"/);
    assert.match(err.hint, /file \| symbol \| interface \| route \| schema \| config \| dep/);
  }
});

test('parseScope rejects an unknown operation, an absent kind and an empty key', () => {
  assert.throws(() => parseScope('symbol:Pay=FROB'), /unknown operation "FROB"/);
  assert.throws(() => parseScope('PaymentService=MODIFY'), /missing the kind: prefix/);
  assert.throws(() => parseScope('symbol:=MODIFY'), /scope key is empty/);
  assert.throws(() => parseScope('   '), /scope is empty/);
});

test('parseScopes partitions valid from invalid and de-duplicates', () => {
  const { scopes, invalid } = parseScopes([
    'file:a.ts=MODIFY',
    'file:./a.ts=MODIFY',
    'nope',
    'symbol:B=DELETE',
  ]);
  assert.equal(scopes.length, 2);
  assert.deepEqual(
    scopes.map((s) => s.normKey),
    ['file:a.ts', 'symbol:B'],
  );
  assert.equal(invalid.length, 1);
  assert.equal(invalid[0]!.raw, 'nope');
  assert.ok(invalid[0]!.hint.length > 0);
});

test('overlaps is exact-match only under nullResolver, and symmetric', () => {
  const a = parseScope('file:src/pay.ts=MODIFY');
  const b = parseScope('file:src/pay.ts=DELETE');
  const c = parseScope('file:src/pay/index.ts=MODIFY');
  const d = parseScope('symbol:src/pay.ts=MODIFY');

  assert.equal(overlaps(a, b), true);
  assert.equal(overlaps(b, a), true);
  assert.equal(overlaps(a, c), false, 'nullResolver must not infer containment');
  assert.equal(overlaps(a, d), false, 'different kinds never overlap');
  assert.equal(nullResolver(a, c), false);
});
