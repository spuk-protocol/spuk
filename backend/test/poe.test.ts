import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DATA_UNAVAILABLE, INVALID_TASK } from '../src/config.ts';
import { devCommitments } from '../src/dev-providers.ts';
import { PoeEngine, RuleError } from '../src/poe.ts';
import type { ValidatorSelector } from '../src/ports.ts';

const VALIDATORS = Array.from({ length: 35 }, (_, i) => `v${i + 1}`);
const first: ValidatorSelector = { select: (_id, eligible, count) => eligible.slice(0, count) };
const salt = Buffer.alloc(32, 7);
const R = Buffer.from('right');
const W = Buffer.from('wrong');

const windows = { commitWindowBlocks: 5, revealWindowBlocks: 5, challengeWindowBlocks: 5 };
const ids = (from: number, to: number) => VALIDATORS.slice(from - 1, to);
const QUORUM = ids(1, 3);
const COMMITTEE = ids(4, 14);
const CHALLENGERS = ids(15, 35); // after a committee
const UNESCALATED = ids(4, 24); // challengers when no committee was needed
/** Every member answers r, except those named. */
const all = (members: string[], r: Buffer | null, except: Record<string, Buffer | null> = {}) =>
  ({ ...Object.fromEntries(members.map((v) => [v, r])), ...except }) as Record<string, Buffer | null>;
const who = (slashes: { validator: string }[]) => slashes.map((s) => s.validator);

function setup(canary?: Buffer) {
  const engine = new PoeEngine(devCommitments, first, windows, VALIDATORS);
  const task = engine.post({ programHash: 'p', encryptedInputRef: 'i', amount: 100n }, 0, canary);
  let height = 0;
  const commit = (v: string, result: Buffer, h: number) => engine.commit(task.id, v, devCommitments.validator(result, salt, v), h);
  const reveal = (v: string, result: Buffer, h: number) => engine.reveal(task.id, v, result, salt, h);
  /** Commit and reveal for a round; a silent member lets both phases time out. */
  const round = (answers: Record<string, Buffer | null>) => {
    for (const [v, r] of Object.entries(answers)) if (r) commit(v, r, height);
    if (task.phase === 'commit') engine.advance((height = task.deadline + 1));
    for (const [v, r] of Object.entries(answers)) if (r) reveal(v, r, height);
    if (task.status === 'open' && task.phase === 'reveal') engine.advance((height = task.deadline + 1));
  };
  /** Let the challenge window close unchallenged. */
  const close = () => engine.advance((height = task.deadline + 1));
  const challenge = () => engine.challenge(task.id, height);
  return { engine, task, commit, reveal, round, close, challenge };
}

test('three matching results settle only when the challenge window closes', () => {
  const { engine, task, round, close } = setup();
  assert.deepEqual(task.quorum, QUORUM);
  round(all(QUORUM, R));
  assert.deepEqual([task.status, task.phase, task.settlement, task.slashes], ['open', 'window', 'locked', []]);
  assert.deepEqual(engine.openTasksFor('v1'), []);
  assert.throws(() => engine.commit(task.id, 'v1', Buffer.alloc(32), task.deadline), RuleError);
  close();
  assert.deepEqual([task.status, task.settlement], ['accepted', 'released']);
  assert.deepEqual(task.feeEligible, QUORUM);
  assert.deepEqual(task.slashes, []);
});

test('one different result sends the task to 11 fresh validators; the losers are slashed', () => {
  const { task, round, close } = setup();
  round({ v1: R, v2: R, v3: W });
  assert.equal(task.round, 'committee');
  assert.deepEqual(task.committee, COMMITTEE);
  round(all(COMMITTEE, R, { v4: W, v5: W }));
  close();
  assert.deepEqual([task.status, task.settlement], ['accepted', 'released']);
  assert.ok(task.result?.equals(R));
  assert.deepEqual(who(task.slashes), ['v3', 'v4', 'v5']);
  assert.deepEqual(task.feeEligible, []);
});

test('a missing reveal escalates and is slashed', () => {
  const { task, round, close } = setup();
  round({ v1: R, v2: R, v3: null });
  assert.equal(task.round, 'committee');
  round(all(COMMITTEE, R));
  close();
  assert.deepEqual(task.slashes, [{ validator: 'v3', reason: 'no_reveal' }]);
});

test('a committee without a majority fails the task and slashes only non-revealers', () => {
  const { task, round } = setup();
  round({ v1: R, v2: R, v3: W });
  // Five against five with one silent.
  round({ ...all(ids(4, 8), R), ...all(ids(9, 13), W), v14: null });
  assert.deepEqual([task.status, task.settlement, task.result], ['failed', 'refunded', undefined]);
  assert.deepEqual(task.slashes, [{ validator: 'v14', reason: 'no_reveal' }]);
});

test('a challenge majority replaces the result and slashes those who agreed on it', () => {
  const { task, round, challenge } = setup();
  round(all(QUORUM, W));
  challenge();
  assert.deepEqual([task.round, task.phase, task.status], ['challenge', 'commit', 'open']);
  assert.deepEqual(task.challengers, UNESCALATED);
  round(all(UNESCALATED, R));
  assert.deepEqual([task.status, task.settlement], ['accepted', 'released']);
  assert.ok(task.result?.equals(R));
  assert.deepEqual(who(task.slashes), QUORUM);
  assert.deepEqual(task.feeEligible, []);
});

test('a challenge without a majority leaves the standing result and slashes only the silent', () => {
  const { task, round, challenge } = setup();
  round(all(QUORUM, R));
  challenge();
  round({ ...all(ids(4, 13), R), ...all(ids(14, 23), W), v24: null });
  assert.equal(task.status, 'accepted');
  assert.ok(task.result?.equals(R));
  assert.deepEqual(task.slashes, [{ validator: 'v24', reason: 'no_reveal' }]);
  assert.deepEqual(task.feeEligible, QUORUM);
});

test('a challenge after a committee draws 21 further validators', () => {
  const { task, round, challenge } = setup();
  round({ v1: R, v2: R, v3: W });
  round(all(COMMITTEE, W));
  challenge();
  assert.deepEqual(task.challengers, CHALLENGERS);
  round(all(CHALLENGERS, R));
  assert.ok(task.result?.equals(R));
  assert.deepEqual(who(task.slashes), ['v3', ...COMMITTEE]);
});

test('a result can be challenged only once, and only while its window is open', () => {
  const { engine, task, round, challenge } = setup();
  assert.throws(challenge, RuleError); // no result yet
  round(all(QUORUM, R));
  assert.throws(() => engine.challenge(task.id, task.deadline + 1), RuleError); // too late
  assert.equal(task.status, 'accepted');

  const again = setup();
  again.round(all(QUORUM, R));
  again.challenge();
  assert.throws(again.challenge, RuleError);
  again.round(all(UNESCALATED, R));
  assert.throws(again.challenge, RuleError);
});

test('validators who agree the task cannot be run are not slashed, and it is refunded', () => {
  const { task, round, close } = setup();
  round(all(QUORUM, INVALID_TASK));
  close();
  assert.deepEqual([task.status, task.settlement], ['failed', 'refunded']);
  assert.deepEqual(task.slashes, []);
  assert.deepEqual(task.feeEligible, QUORUM);
});

test('a false claim that a task cannot be run loses to the committee', () => {
  const { task, round, close } = setup();
  round({ v1: INVALID_TASK, v2: R, v3: R });
  round(all(COMMITTEE, R));
  close();
  assert.equal(task.status, 'accepted');
  assert.deepEqual(task.slashes, [{ validator: 'v1', reason: 'losing_side' }]);
});

test('a first group without the data cannot settle a task: the committee has it and they lose', () => {
  const { task, round, close } = setup();
  round(all(QUORUM, DATA_UNAVAILABLE));
  assert.equal(task.round, 'committee');
  round(all(COMMITTEE, R));
  close();
  assert.equal(task.status, 'accepted');
  assert.deepEqual(who(task.slashes), QUORUM);
});

test('data nobody can get fails the task and slashes nobody who answered', () => {
  const { task, round, close } = setup();
  round(all(QUORUM, DATA_UNAVAILABLE));
  round(all(COMMITTEE, DATA_UNAVAILABLE, { v14: R })); // v14 did get it
  close();
  assert.deepEqual([task.status, task.settlement], ['failed', 'refunded']);
  assert.deepEqual(task.slashes, []);
});

test('opening a canary slashes a first group that agreed on a wrong answer', () => {
  const answerSalt = Buffer.alloc(32, 9);
  const { engine, task, round, close } = setup(devCommitments.canary(R, answerSalt));
  round(all(QUORUM, W));
  assert.throws(() => engine.openCanary(task.id, R, answerSalt, 0), RuleError); // still open
  close();
  assert.deepEqual(task.slashes, []);
  const at = task.deadline + 1;
  assert.throws(() => engine.openCanary(task.id, W, answerSalt, at), RuleError); // not the committed answer
  engine.openCanary(task.id, R, answerSalt, at);
  assert.deepEqual(task.slashes, QUORUM.map((validator) => ({ validator, reason: 'wrong_canary' })));
  assert.deepEqual(task.feeEligible, []);
  assert.throws(() => engine.openCanary(task.id, R, answerSalt, at), RuleError); // once only
});

test('a wrong majority on a canary does not leave the honest minority slashed', () => {
  const answerSalt = Buffer.alloc(32, 9);
  const { engine, task, round, close } = setup(devCommitments.canary(R, answerSalt));
  round({ v1: R, v2: R, v3: W });
  round(all(COMMITTEE, W, { v13: R, v14: R }));
  close();
  engine.openCanary(task.id, R, answerSalt, task.deadline + 1);
  assert.deepEqual(who(task.slashes), ['v3', ...ids(4, 12)]);
});

test('timeouts give the same outcome however often the height advances', () => {
  const a = setup();
  const b = setup();
  a.engine.advance(100);
  for (let h = 1; h <= 100; h++) b.engine.advance(h);
  assert.deepEqual(a.task, b.task);
  assert.equal(a.task.status, 'failed');
  assert.equal(a.task.slashes.length, 14);
});

test('a copied commitment cannot be opened by another validator', () => {
  const { engine, task, commit, reveal } = setup();
  commit('v1', R, 1);
  engine.commit(task.id, 'v2', task.commitments.get('v1')!, 1);
  commit('v3', R, 1);
  reveal('v1', R, 2);
  assert.throws(() => reveal('v2', R, 2), RuleError);
});

test('reveal waits for every commitment, and late or outside input is rejected', () => {
  const { engine, commit, reveal } = setup();
  commit('v1', R, 1);
  assert.throws(() => reveal('v1', R, 2), RuleError);
  assert.throws(() => commit('v4', R, 2), RuleError); // not assigned
  assert.throws(() => commit('v1', W, 2), RuleError); // second commitment
  assert.throws(() => commit('v2', R, 6), RuleError); // after the commit window
  assert.throws(() => engine.advance(1), RuleError); // height going backwards
});

test('rejects bad construction and bad tasks', () => {
  assert.throws(() => new PoeEngine(devCommitments, first, windows, VALIDATORS.slice(1)), RuleError);
  assert.throws(() => new PoeEngine(devCommitments, first, { ...windows, commitWindowBlocks: 0 }, VALIDATORS), RangeError);
  assert.throws(() => new PoeEngine(devCommitments, first, { ...windows, challengeWindowBlocks: 0 }, VALIDATORS), RangeError);
  assert.throws(() => setup().engine.post({ programHash: 'p', encryptedInputRef: 'i', amount: 0n }, 0), RuleError);
  const repeats: ValidatorSelector = { select: (_id, eligible, count) => Array(count).fill(eligible[0]) };
  const engine = new PoeEngine(devCommitments, repeats, windows, VALIDATORS);
  assert.throws(() => engine.post({ programHash: 'p', encryptedInputRef: 'i', amount: 1n }, 0), RuleError);
});
