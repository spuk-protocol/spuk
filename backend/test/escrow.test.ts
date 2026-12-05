import assert from 'node:assert/strict';
import { test } from 'node:test';
import { devCommitments } from '../src/dev-providers.ts';
import { SealedEscrow } from '../src/escrow.ts';
import { RuleError } from '../src/poe.ts';

const result = Buffer.from('answer');
const salt = Buffer.alloc(32, 1);
const terms = { buyer: 'alice', seller: 'bob', amount: 5n, timeoutHeight: 10 };

test('seller is paid only after a matching reveal, and only the buyer reads the result', () => {
  const escrow = new SealedEscrow(devCommitments, terms);
  assert.throws(() => escrow.reveal('bob', result, salt, 1), RuleError);
  escrow.commit('bob', devCommitments.seller(result, salt), 1);
  assert.throws(() => escrow.resultFor('alice'), RuleError);
  assert.throws(() => escrow.reveal('bob', Buffer.from('other'), salt, 2), RuleError);
  assert.equal(escrow.state, 'committed');
  escrow.reveal('bob', result, salt, 2);
  assert.equal(escrow.state, 'paid');
  assert.ok(escrow.resultFor('alice').equals(result));
  assert.throws(() => escrow.resultFor('bob'), RuleError);
});

test('only the seller may act, and nothing is paid after the timeout', () => {
  const escrow = new SealedEscrow(devCommitments, terms);
  assert.throws(() => escrow.commit('alice', devCommitments.seller(result, salt), 1), RuleError);
  escrow.commit('bob', devCommitments.seller(result, salt), 10);
  assert.throws(() => escrow.reveal('bob', result, salt, 11), RuleError);
  assert.equal(escrow.state, 'expired');
  assert.throws(() => new SealedEscrow(devCommitments, { ...terms, amount: 0n }), RuleError);
});
