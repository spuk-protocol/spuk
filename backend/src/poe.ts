// Proof of Entanglement task lifecycle: post, commit, reveal, match or escalate.
// PoE decides whether work is valid and who gets paid; BFT decides block order.
// This is a reference model, not chain code: block height is passed in, there is
// no clock, no randomness and no network access.
//
// Provisional rules:
//   - the committee also commits and then reveals;
//   - a committee without a majority is followed by one more committee of fresh
//     validators; without a majority there either, the task fails and is refunded.
//     Members of the first committee are slashed only for not revealing;
//   - "invalid task" is matched and judged like any result; when it wins, the task
//     fails and is refunded;
//   - "data unavailable" never settles a task by the pair alone, because two
//     validators can share a local fault: it goes to a committee. When a committee
//     majority says so, the task fails and is refunded, and only validators who did
//     not reveal are slashed. When the committee has the data, it loses like any
//     other result;
//   - a canary task carries a commitment to its answer. Once the task has closed,
//     opening it slashes every wrong answer, whatever the majority said.

import { COMMITMENT_BYTES, COMMITTEE_SIZE, DATA_UNAVAILABLE, INVALID_TASK, PAIR_SIZE, checkPositiveInteger } from './config.ts';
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
  round: 'pair' | 'committee';
  phase: 'commit' | 'reveal';
  deadline: number; // last block height at which the current phase accepts input
  pair: string[];
  committee: string[];
  /** The first committee, once a second one has been drawn. */
  previousCommittee: string[];
  /** Commitment to the known answer. Secret: never shown to anyone. */
  canary?: Buffer;
  canaryOpened: boolean;
  commitments: Map<string, Buffer>;
  reveals: Map<string, Buffer>;
  settlement: 'locked' | 'released' | 'refunded';
  slashes: Slash[];
  feeEligible: string[];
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
    if (new Set(validators).size !== validators.length) throw new RuleError('validator ids must be unique');
    if (validators.length < PAIR_SIZE + COMMITTEE_SIZE) {
      throw new RuleError(`need at least ${PAIR_SIZE + COMMITTEE_SIZE} validators`);
    }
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
    const pair = this.#select(id, this.#validators, PAIR_SIZE);
    const task: Task = {
      ...spec, id, pair, committee: [], previousCommittee: [],
      canary: canary && Buffer.from(canary), canaryOpened: false,
      status: 'open', round: 'pair', phase: 'commit',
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
        else this.#closeRound(task, task.deadline);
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
    return [...this.#tasks.values()].filter((t) => t.status === 'open' && this.#members(t).includes(validator));
  }

  #members(task: Task): string[] {
    return task.round === 'pair' ? task.pair : task.committee;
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

  #closeRound(task: Task, at: number): void {
    if (task.round === 'pair') {
      const [a, b] = task.pair.map((v) => task.reveals.get(v));
      if (a && b && a.equals(b) && !a.equals(DATA_UNAVAILABLE)) {
        // Match: escrow pays the agent and both validators earn a fee.
        this.#accept(task, a);
        task.feeEligible = [...task.pair];
        return;
      }
      // Mismatch or no reveal goes to 5 fresh validators.
      const fresh = this.#validators.filter((v) => !task.pair.includes(v));
      task.committee = this.#select(task.id, fresh, COMMITTEE_SIZE);
      task.round = 'committee';
      task.phase = 'commit';
      task.deadline = at + this.#windows.commitWindowBlocks;
      return;
    }

    const counts = new Map<string, number>();
    for (const v of task.committee) {
      const r = task.reveals.get(v)?.toString('hex');
      if (r !== undefined) counts.set(r, (counts.get(r) ?? 0) + 1);
    }
    const winner = [...counts].find(([, n]) => n > COMMITTEE_SIZE / 2)?.[0];
    if (winner === undefined && task.previousCommittee.length === 0) {
      const fresh = this.#validators.filter((v) => !task.pair.includes(v) && !task.committee.includes(v));
      // With too few validators for five fresh ones, the task fails below.
      if (fresh.length >= COMMITTEE_SIZE) {
        for (const validator of task.committee) {
          if (!task.reveals.has(validator)) task.slashes.push({ validator, reason: 'no_reveal' });
        }
        task.previousCommittee = task.committee;
        task.committee = this.#select(task.id, fresh, COMMITTEE_SIZE);
        task.phase = 'commit';
        task.deadline = at + this.#windows.commitWindowBlocks;
        return;
      }
    }
    // Someone who did get the data was not wrong to answer, so nobody loses to "unavailable".
    const judged = winner !== undefined && winner !== DATA_UNAVAILABLE.toString('hex');
    for (const validator of [...task.pair, ...task.committee]) {
      const r = task.reveals.get(validator);
      if (!r) task.slashes.push({ validator, reason: 'no_reveal' });
      else if (judged && r.toString('hex') !== winner) task.slashes.push({ validator, reason: 'losing_side' });
    }
    if (winner === undefined) {
      Object.assign(task, { status: 'failed', settlement: 'refunded' });
    } else {
      this.#accept(task, Buffer.from(winner, 'hex'));
    }
  }

  #accept(task: Task, result: Buffer): void {
    const failed = result.equals(INVALID_TASK) || result.equals(DATA_UNAVAILABLE);
    Object.assign(task, { status: failed ? 'failed' : 'accepted', result, settlement: failed ? 'refunded' : 'released' });
  }
}
