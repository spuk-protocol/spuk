// Proof of Entanglement task lifecycle: post, commit, reveal, match or escalate.
// PoE decides whether work is valid and who gets paid; BFT decides block order.
// This is a reference model, not chain code: block height is passed in, there is
// no clock, no randomness and no network access.
//
// Not implemented (the task is held, nothing is invented):
//   - a committee without a majority;
//   - payment after a committee decision.
// Provisional: the committee also commits and then reveals.

import { COMMITMENT_BYTES, COMMITTEE_SIZE, PAIR_SIZE, checkPositiveInteger } from './config.ts';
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
  reason: 'no_reveal' | 'losing_side';
}

export interface Task extends TaskSpec {
  id: string;
  status: 'open' | 'accepted' | 'needs_decision';
  round: 'pair' | 'committee';
  phase: 'commit' | 'reveal';
  deadline: number; // last block height at which the current phase accepts input
  pair: string[];
  committee: string[];
  commitments: Map<string, Buffer>;
  reveals: Map<string, Buffer>;
  settlement: 'locked' | 'released';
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

  post(spec: TaskSpec, height: number): Task {
    this.advance(height);
    if (spec.amount <= 0n) throw new RuleError('escrow amount must be positive');
    const id = `task-${this.#tasks.size + 1}`;
    const pair = this.#select(id, this.#validators, PAIR_SIZE);
    const task: Task = {
      ...spec, id, pair, committee: [],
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
      if (a && b && a.equals(b)) {
        // Match: escrow pays the agent and both validators earn a fee.
        Object.assign(task, { status: 'accepted', result: a, settlement: 'released', feeEligible: [...task.pair] });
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
    for (const validator of [...task.pair, ...task.committee]) {
      const r = task.reveals.get(validator);
      if (!r) task.slashes.push({ validator, reason: 'no_reveal' });
      else if (winner !== undefined && r.toString('hex') !== winner) task.slashes.push({ validator, reason: 'losing_side' });
    }
    if (winner === undefined) {
      task.status = 'needs_decision'; // no rule for this case
    } else {
      task.status = 'accepted';
      task.result = Buffer.from(winner, 'hex'); // settlement stays locked: no payment rule yet
    }
  }
}
