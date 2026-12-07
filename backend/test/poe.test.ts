import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DATA_UNAVAILABLE, INVALID_TASK } from '../src/config.ts';
import { devCommitments } from '../src/dev-providers.ts';
import { PoeEngine, RuleError } from '../src/poe.ts';
import type { ValidatorSelector } from '../src/ports.ts';

const VALIDATORS = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'];
const first: ValidatorSelector = { select: (_id, eligible, count) => eligible.slice(0, count) };
const salt = Buffer.alloc(32, 7);
const R = Buffer.from('right');
const W = Buffer.from('wrong');

function setup(validators = VALIDATORS, canary?: Buffer) {
  const engine = new PoeEngine(devCommitments, first, { commitWindowBlocks: 5, revealWindowBlocks: 5 }, validators);
  const task = engine.post({ programHash: 'p', encryptedInputRef: 'i', amount: 100n }, 0, canary);
  const commit = (v: string, result: Buffer, h: number) => engine.commit(task.id, v, devCommitments.validator(result, salt, v), h);
  const reveal = (v: string, result: Buffer, h: number) => engine.reveal(task.id, v, result, salt, h);
  /** Commit and reveal for a round; a missing answer stays silent. */
  const round = (answers: Record<string, Buffer | null>, h: number) => {
    for (const [v, r] of Object.entries(answers)) if (r) commit(v, r, h);
    if (task.phase === 'commit') engine.advance((h = task.deadline + 1));
    for (const [v, r] of Object.entries(answers)) if (r) reveal(v, r, h);
    return h;
  };
  return { engine, task, commit, reveal, round };
}

test('matching pair is accepted, escrow released, both earn a fee', () => {
  const { task, round } = setup();
  round({ v1: R, v2: R }, 1);
  assert.equal(task.status, 'accepted');
  assert.equal(task.settlement, 'released');
  assert.deepEqual(task.feeEligible, ['v1', 'v2']);
  assert.deepEqual(task.slashes, []);
});

test('mismatch escalates to 5 fresh validators; majority wins and the loser is slashed', () => {
  const { task, round } = setup();
  round({ v1: R, v2: W }, 1);
  assert.equal(task.round, 'committee');
  assert.deepEqual(task.committee, ['v3', 'v4', 'v5', 'v6', 'v7']);
  round({ v3: R, v4: R, v5: R, v6: W, v7: W }, 2);
  assert.equal(task.status, 'accepted');
  assert.ok(task.result?.equals(R));
  assert.deepEqual(task.slashes.map((s) => s.validator), ['v2', 'v6', 'v7']);
  assert.equal(task.settlement, 'released');
});

test('a non-revealer is slashed', () => {
  const { engine, task, round } = setup();
  round({ v1: R, v2: null }, 1);
  engine.advance(task.deadline + 1);
  assert.equal(task.round, 'committee');
  round({ v3: R, v4: R, v5: R, v6: R, v7: R }, task.deadline - 4);
  assert.deepEqual(task.slashes, [{ validator: 'v2', reason: 'no_reveal' }]);
});

test('without a majority and without five fresh validators the task fails and is refunded', () => {
  const { engine, task, round } = setup();
  round({ v1: R, v2: W }, 1);
  round({ v3: R, v4: R, v5: W, v6: W, v7: null }, 2);
  engine.advance(task.deadline + 1);
  assert.equal(task.status, 'failed');
  assert.equal(task.settlement, 'refunded');
  assert.deepEqual(task.slashes, [{ validator: 'v7', reason: 'no_reveal' }]);
});

const TWELVE = Array.from({ length: 12 }, (_, i) => `v${i + 1}`);

/** A pair that disagrees, then a first committee without a majority. */
function split() {
  const s = setup(TWELVE);
  s.round({ v1: R, v2: W }, 1);
  s.round({ v3: R, v4: R, v5: W, v6: W, v7: null }, 2);
  s.engine.advance(s.task.deadline + 1);
  return s;
}

test('a committee without a majority is followed by five fresh validators', () => {
  const { task, round } = split();
  assert.equal(task.status, 'open');
  assert.deepEqual(task.committee, ['v8', 'v9', 'v10', 'v11', 'v12']);
  round({ v8: R, v9: R, v10: R, v11: R, v12: W }, task.deadline - 4);
  assert.equal(task.status, 'accepted');
  assert.equal(task.settlement, 'released');
  // The first committee answered W twice, but is slashed only for the missing reveal.
  assert.deepEqual(task.slashes.map((s) => s.validator), ['v7', 'v2', 'v12']);
});

test('two committees without a majority fail the task', () => {
  const { engine, task, round } = split();
  round({ v8: R, v9: R, v10: W, v11: W, v12: null }, task.deadline - 4);
  engine.advance(task.deadline + 1);
  assert.equal(task.status, 'failed');
  assert.equal(task.settlement, 'refunded');
  assert.deepEqual(task.slashes, [{ validator: 'v7', reason: 'no_reveal' }, { validator: 'v12', reason: 'no_reveal' }]);
});

test('validators who agree the task cannot be run are not slashed, and it is refunded', () => {
  const { task, round } = setup();
  round({ v1: INVALID_TASK, v2: INVALID_TASK }, 1);
  assert.equal(task.status, 'failed');
  assert.equal(task.settlement, 'refunded');
  assert.deepEqual(task.slashes, []);
  assert.deepEqual(task.feeEligible, ['v1', 'v2']);
});

test('a false claim that a task cannot be run loses to the committee', () => {
  const { task, round } = setup();
  round({ v1: INVALID_TASK, v2: R }, 1);
  round({ v3: R, v4: R, v5: R, v6: R, v7: R }, 2);
  assert.equal(task.status, 'accepted');
  assert.deepEqual(task.slashes, [{ validator: 'v1', reason: 'losing_side' }]);
});

test('a pair without the data cannot settle a task: the committee has it and they lose', () => {
  const { task, round } = setup();
  round({ v1: DATA_UNAVAILABLE, v2: DATA_UNAVAILABLE }, 1);
  assert.equal(task.status, 'open');
  assert.equal(task.round, 'committee');
  round({ v3: R, v4: R, v5: R, v6: R, v7: R }, 2);
  assert.equal(task.status, 'accepted');
  assert.deepEqual(task.slashes.map((s) => s.validator), ['v1', 'v2']);
});

test('data nobody can get fails the task and slashes nobody who answered', () => {
  const { task, round } = setup();
  round({ v1: DATA_UNAVAILABLE, v2: DATA_UNAVAILABLE }, 1);
  const U = DATA_UNAVAILABLE;
  round({ v3: U, v4: U, v5: U, v6: U, v7: R }, 2); // v7 did get it
  assert.equal(task.status, 'failed');
  assert.equal(task.settlement, 'refunded');
  assert.deepEqual(task.slashes, []);
});

test('opening a canary slashes a pair that agreed on a wrong answer', () => {
  const answerSalt = Buffer.alloc(32, 9);
  const { engine, task, round } = setup(VALIDATORS, devCommitments.canary(R, answerSalt));
  assert.throws(() => engine.openCanary(task.id, R, answerSalt, 1), RuleError); // still open
  round({ v1: W, v2: W }, 1);
  assert.deepEqual(task.slashes, []);
  assert.throws(() => engine.openCanary(task.id, W, answerSalt, 2), RuleError); // not the committed answer
  engine.openCanary(task.id, R, answerSalt, 2);
  assert.deepEqual(task.slashes, [{ validator: 'v1', reason: 'wrong_canary' }, { validator: 'v2', reason: 'wrong_canary' }]);
  assert.deepEqual(task.feeEligible, []);
  assert.throws(() => engine.openCanary(task.id, R, answerSalt, 2), RuleError); // once only
});

test('a wrong majority on a canary does not leave the honest minority slashed', () => {
  const answerSalt = Buffer.alloc(32, 9);
  const { engine, task, round } = setup(VALIDATORS, devCommitments.canary(R, answerSalt));
  round({ v1: R, v2: W }, 1);
  round({ v3: W, v4: W, v5: W, v6: R, v7: R }, 2);
  engine.openCanary(task.id, R, answerSalt, 3);
  assert.deepEqual(task.slashes.map((s) => s.validator), ['v2', 'v3', 'v4', 'v5']);
});

test('timeouts give the same outcome however often the height advances', () => {
  const a = setup();
  const b = setup();
  a.engine.advance(100);
  for (let h = 1; h <= 100; h++) b.engine.advance(h);
  assert.deepEqual(a.task, b.task);
  assert.equal(a.task.status, 'failed');
  assert.equal(a.task.slashes.length, 7);
});

test('a copied commitment cannot be opened by another validator', () => {
  const { engine, task, commit, reveal } = setup();
  commit('v1', R, 1);
  engine.commit(task.id, 'v2', task.commitments.get('v1')!, 1);
  reveal('v1', R, 2);
  assert.throws(() => reveal('v2', R, 2), RuleError);
});

test('reveal waits for both commitments, and late or outside input is rejected', () => {
  const { engine, commit, reveal } = setup();
  commit('v1', R, 1);
  assert.throws(() => reveal('v1', R, 2), RuleError);
  assert.throws(() => commit('v3', R, 2), RuleError); // not assigned
  assert.throws(() => commit('v1', W, 2), RuleError); // second commitment
  assert.throws(() => commit('v2', R, 6), RuleError); // after the commit window
  assert.throws(() => engine.advance(1), RuleError); // height going backwards
});

test('rejects bad construction and bad tasks', () => {
  const windows = { commitWindowBlocks: 5, revealWindowBlocks: 5 };
  assert.throws(() => new PoeEngine(devCommitments, first, windows, VALIDATORS.slice(1)), RuleError);
  assert.throws(() => new PoeEngine(devCommitments, first, { ...windows, commitWindowBlocks: 0 }, VALIDATORS), RangeError);
  assert.throws(() => setup().engine.post({ programHash: 'p', encryptedInputRef: 'i', amount: 0n }, 0), RuleError);
  const repeats: ValidatorSelector = { select: (_id, eligible, count) => Array(count).fill(eligible[0]) };
  const engine = new PoeEngine(devCommitments, repeats, windows, VALIDATORS);
  assert.throws(() => engine.post({ programHash: 'p', encryptedInputRef: 'i', amount: 1n }, 0), RuleError);
});
