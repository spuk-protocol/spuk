// Proof of Entanglement task lifecycle: post, commit, reveal, match or escalate,
// then a challenge window before the result settles.
// PoE decides whether work is valid and who gets paid; BFT decides block order.
// This is a reference model, not chain code: block height is passed in, there is
// no clock, no randomness and no network access.
//
// Three validators must all match, otherwise a committee of 11 fresh validators
// decides by majority. A result can be challenged once: 21 further validators
// replace it by majority, and without a majority it stands. Escrow and slashes
// follow when the window closes.
//
// Provisional rules:
//   - the committee and the challenge group also commit and then reveal;
//   - a committee without a majority fails the task: refunded, and only
//     validators who did not reveal are slashed;
//   - a challenge group without a majority is slashed only for not revealing;
//   - who may challenge, and with what bond, is not decided, so challenge() takes
//     no caller;
//   - "invalid task" is matched and judged like any result; when it wins, the task
//     fails and is refunded;
//   - "data unavailable" never settles a task by the first group alone, because
//     those validators can share a local fault: it goes to a committee. When a
//     majority says so, the task fails and is refunded, and only validators who did
//     not reveal are slashed. When the committee has the data, it loses like any
//     other result;
//   - a canary task carries a commitment to its answer. Once the task has closed,
//     opening it slashes every wrong answer, whatever the majority said.

import {
  CHALLENGE_SIZE, COMMITMENT_BYTES, COMMITTEE_SIZE, DATA_UNAVAILABLE, INVALID_TASK, MIN_VALIDATORS, QUORUM_SIZE, checkPositiveInteger,
} from './config.ts';
import type { Windows } from './config.ts';
import type { CommitmentScheme, ValidatorSelector } from './ports.ts';

export class RuleError extends Error {}

export interface TaskSpec {
  programHash: string;
  encryptedInputRef: string; // opaque: input encryption is not implemented
  amount: bigint;
}

export interface Slash {
  validator: string;
  reason: 'no_reveal' | 'losing_side' | 'wrong_canary';
}

export interface Task extends TaskSpec {
  id: string;
  status: 'open' | 'accepted' | 'failed';
  round: 'quorum' | 'committee' | 'challenge';
  /** 'window': a result stands and can be challenged; nobody commits or reveals. */
  phase: 'commit' | 'reveal' | 'window';
  deadline: number; // last block height at which the current phase accepts input
  quorum: string[];
  committee: string[];
  challengers: string[];
  /** Commitment to the known answer. Secret: never shown to anyone. */
  canary?: Buffer;
  canaryOpened: boolean;
  commitments: Map<string, Buffer>;
  reveals: Map<string, Buffer>;
  settlement: 'locked' | 'released' | 'refunded';
  slashes: Slash[];
  feeEligible: string[];
  /** Provisional while the status is open. */
  result?: Buffer;
}

export class PoeEngine {
  #tasks = new Map<string, Task>();
  #height = 0;
  #scheme: CommitmentScheme;
  #selector: ValidatorSelector;
  #windows: Windows;
  #validators: readonly string[];

  constructor(scheme: CommitmentScheme, selector: ValidatorSelector, windows: Windows, validators: readonly string[]) {
    checkPositiveInteger(windows.commitWindowBlocks, 'commitWindowBlocks');
    checkPositiveInteger(windows.revealWindowBlocks, 'revealWindowBlocks');
    checkPositiveInteger(windows.challengeWindowBlocks, 'challengeWindowBlocks');
    if (new Set(validators).size !== validators.length) throw new RuleError('validator ids must be unique');
    if (validators.length < MIN_VALIDATORS) throw new RuleError(`need at least ${MIN_VALIDATORS} validators`);
    this.#scheme = scheme;
    this.#selector = selector;
    this.#windows = { ...windows };
    this.#validators = [...validators];
  }

  post(spec: TaskSpec, height: number, canary?: Buffer): Task {
    this.advance(height);
    if (spec.amount <= 0n) throw new RuleError('escrow amount must be positive');
    if (canary && canary.length !== COMMITMENT_BYTES) throw new RuleError('commitment must be 256 bits');
    const id = `task-${this.#tasks.size + 1}`;
    const quorum = this.#select(id, this.#validators, QUORUM_SIZE);
    const task: Task = {
      ...spec, id, quorum, committee: [], challengers: [],
      canary: canary && Buffer.from(canary), canaryOpened: false,
      status: 'open', round: 'quorum', phase: 'commit',
      deadline: height + this.#windows.commitWindowBlocks,
      commitments: new Map(), reveals: new Map(),
      settlement: 'locked', slashes: [], feeEligible: [],
    };
    this.#tasks.set(id, task);
    return task;
  }

  commit(taskId: string, validator: string, commitment: Buffer, height: number): void {
    this.advance(height);
    const task = this.#member(taskId, validator, 'commit');
    if (commitment.length !== COMMITMENT_BYTES) throw new RuleError('commitment must be 256 bits');
    if (task.commitments.has(validator)) throw new RuleError('already committed');
    task.commitments.set(validator, Buffer.from(commitment));
    if (this.#members(task).every((v) => task.commitments.has(v))) this.#openReveal(task, height);
  }

  reveal(taskId: string, validator: string, result: Buffer, salt: Buffer, height: number): void {
    this.advance(height);
    const task = this.#member(taskId, validator, 'reveal');
    const commitment = task.commitments.get(validator);
    if (!commitment) throw new RuleError('no commitment to open');
    if (task.reveals.has(validator)) throw new RuleError('already revealed');
    // The validator id is part of the hash, so a replayed commitment cannot be opened.
    if (!this.#scheme.validator(result, salt, validator).equals(commitment)) {
      throw new RuleError('reveal does not match the commitment');
    }
    task.reveals.set(validator, Buffer.from(result));
    if (this.#members(task).every((v) => task.reveals.has(v))) this.#closeRound(task, height);
  }

  /** Send the standing result to a further group of validators. Once per task. */
  challenge(taskId: string, height: number): void {
    this.advance(height);
    const task = this.get(taskId);
    // The challenge group is judged in the 'challenge' round, so no window follows it.
    if (task.status !== 'open' || task.phase !== 'window') throw new RuleError('challenge not accepted');
    task.challengers = this.#draw(task, CHALLENGE_SIZE);
    this.#startRound(task, 'challenge', height);
  }

  /** Open the known answer of a closed canary task and slash every wrong answer. */
  openCanary(taskId: string, answer: Buffer, salt: Buffer, height: number): void {
    this.advance(height);
    const task = this.get(taskId);
    // One message for every refusal, so a task cannot be probed for being a canary.
    if (!task.canary || task.canaryOpened || task.status === 'open' || !this.#scheme.canary(answer, salt).equals(task.canary)) {
      throw new RuleError('canary opening not accepted');
    }
    task.canaryOpened = true;
    const wrong = [...task.reveals].filter(([, r]) => !r.equals(answer)).map(([v]) => v);
    // The known answer replaces the majority as the judge of who was wrong.
    task.slashes = [
      ...task.slashes.filter((s) => s.reason === 'no_reveal'),
      ...wrong.map((validator) => ({ validator, reason: 'wrong_canary' as const })),
    ];
    task.feeEligible = task.feeEligible.filter((v) => !wrong.includes(v));
  }

  /** Apply every timeout up to this height. The outcome does not depend on how often it is called. */
  advance(height: number): void {
    if (!Number.isSafeInteger(height) || height < this.#height) throw new RuleError('height must not decrease');
    this.#height = height;
    for (const task of this.#tasks.values()) {
      while (task.status === 'open' && height > task.deadline) {
        if (task.phase === 'commit') this.#openReveal(task, task.deadline);
        else if (task.phase === 'reveal') this.#closeRound(task, task.deadline);
        else this.#finalize(task);
      }
    }
  }

  get(taskId: string): Task {
    const task = this.#tasks.get(taskId);
    if (!task) throw new RuleError('unknown task');
    return task;
  }

  /** Every task, in the order posted. */
  tasks(): Task[] {
    return [...this.#tasks.values()];
  }

  openTasksFor(validator: string): Task[] {
    return [...this.#tasks.values()].filter((t) => t.status === 'open' && t.phase !== 'window' && this.#members(t).includes(validator));
  }

  #members(task: Task): string[] {
    return { quorum: task.quorum, committee: task.committee, challenge: task.challengers }[task.round];
  }

  #member(taskId: string, validator: string, phase: Task['phase']): Task {
    const task = this.get(taskId);
    // One message for "not assigned" and "wrong phase", so assignments do not leak.
    if (task.status !== 'open' || task.phase !== phase || !this.#members(task).includes(validator)) {
      throw new RuleError(`${phase} not accepted`);
    }
    return task;
  }

  #select(taskId: string, eligible: readonly string[], count: number): string[] {
    const chosen = this.#selector.select(taskId, eligible, count);
    if (chosen.length !== count || new Set(chosen).size !== count || !chosen.every((v) => eligible.includes(v))) {
      throw new RuleError('selector returned an invalid set');
    }
    return [...chosen];
  }

  #openReveal(task: Task, from: number): void {
    task.phase = 'reveal';
    task.deadline = from + this.#windows.revealWindowBlocks;
  }

  /** Fresh validators: nobody who was already drawn for this task. */
  #draw(task: Task, count: number): string[] {
    const fresh = this.#validators.filter((v) => !task.quorum.includes(v) && !task.committee.includes(v));
    return this.#select(task.id, fresh, count);
  }

  #startRound(task: Task, round: Task['round'], at: number): void {
    task.round = round;
    task.phase = 'commit';
    task.deadline = at + this.#windows.commitWindowBlocks;
  }

  /** The result that more than half of the round's members revealed. */
  #majority(task: Task): Buffer | undefined {
    const members = this.#members(task);
    const counts = new Map<string, number>();
    for (const v of members) {
      const r = task.reveals.get(v)?.toString('hex');
      if (r !== undefined) counts.set(r, (counts.get(r) ?? 0) + 1);
    }
    const winner = [...counts].find(([, n]) => n > members.length / 2)?.[0];
    return winner === undefined ? undefined : Buffer.from(winner, 'hex');
  }

  #closeRound(task: Task, at: number): void {
    if (task.round === 'quorum') {
      const [first, ...others] = task.quorum.map((v) => task.reveals.get(v));
      if (first && !first.equals(DATA_UNAVAILABLE) && others.every((r) => r?.equals(first))) {
        this.#openWindow(task, first, at);
        return;
      }
      // A mismatch or a missing reveal goes to a committee.
      task.committee = this.#draw(task, COMMITTEE_SIZE);
      this.#startRound(task, 'committee', at);
      return;
    }
    const winner = this.#majority(task);
    if (task.round === 'committee') {
      if (winner) this.#openWindow(task, winner, at);
      else this.#finalize(task);
      return;
    }
    // Challenge round: a majority replaces the standing result.
    if (winner) task.result = winner;
    this.#finalize(task, winner === undefined);
  }

  #openWindow(task: Task, result: Buffer, at: number): void {
    task.result = result;
    task.phase = 'window';
    task.deadline = at + this.#windows.challengeWindowBlocks;
  }

  /** Settle the standing result, or fail the task when there is none. */
  #finalize(task: Task, undecidedChallenge = false): void {
    const { result } = task;
    // Someone who did get the data was not wrong to answer, so nobody loses to "unavailable".
    const judged = result !== undefined && !result.equals(DATA_UNAVAILABLE);
    for (const validator of [...task.quorum, ...task.committee, ...task.challengers]) {
      const r = task.reveals.get(validator);
      if (!r) task.slashes.push({ validator, reason: 'no_reveal' });
      else if (judged && !r.equals(result) && !(undecidedChallenge && task.challengers.includes(validator))) {
        task.slashes.push({ validator, reason: 'losing_side' });
      }
    }
    // Only a first group that was never doubted by a committee earns a fee.
    task.feeEligible = result && task.committee.length === 0 ? task.quorum.filter((v) => task.reveals.get(v)?.equals(result)) : [];
    const failed = !result || result.equals(INVALID_TASK) || result.equals(DATA_UNAVAILABLE);
    Object.assign(task, { status: failed ? 'failed' : 'accepted', settlement: failed ? 'refunded' : 'released' });
  }
}
