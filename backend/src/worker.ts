// Validator worker: execute assigned tasks, commit, reveal. It has no timer: the
// caller runs step() when it wants. How a program is run is the caller's
// TaskExecutor, because the WASM runtime is not settled.
//
// Restart safety: the opening is on disk before the commitment is sent, and the
// server says what it already holds, so no progress flags are kept locally.
// Run one worker process per validator and store directory.

import { CorruptOpeningError } from './opening-store.ts';
import type { OpeningStore, StoredOpening } from './opening-store.ts';
import type { TaskExecutor } from './ports.ts';
import type { Assignment, ValidatorAgent } from './sdk.ts';

export interface StepReport {
  committed: string[];
  revealed: string[];
  failed: { taskId: string; reason: string }[];
}

export class ValidatorWorker {
  #agent: ValidatorAgent;
  #executor: TaskExecutor;
  #store: OpeningStore;
  #running?: Promise<StepReport>;

  constructor(agent: ValidatorAgent, executor: TaskExecutor, store: OpeningStore) {
    this.#agent = agent;
    this.#executor = executor;
    this.#store = store;
  }

  /** Overlapping calls share one run, so two openings are never made for a task. */
  step(): Promise<StepReport> {
    this.#running ??= this.#step().finally(() => { this.#running = undefined; });
    return this.#running;
  }

  async #step(): Promise<StepReport> {
    const report: StepReport = { committed: [], revealed: [], failed: [] };
    for (const task of await this.#agent.assignments()) {
      try {
        if (task.revealed) {
          await this.#store.remove(task.id);
        } else if (task.phase === 'commit' && !task.committed) {
          await this.#agent.commit(task.id, await this.#openingToCommit(task));
          report.committed.push(task.id);
        } else if (task.phase === 'reveal' && task.committed) {
          // A damaged record throws here and stays on disk for the operator.
          const stored = await this.#store.load(task.id);
          if (!stored || !sameTask(stored, task)) throw new Error('no stored opening for this commitment');
          await this.#agent.reveal(task.id, stored);
          report.revealed.push(task.id);
          await this.#store.remove(task.id);
        }
      } catch (error) {
        // One failing task must not stop the others. No inputs or results here.
        report.failed.push({ taskId: task.id, reason: error instanceof Error ? error.message : 'unknown error' });
      }
    }
    return report;
  }

  /** Nothing is committed yet, so an unusable record may safely be replaced. */
  async #openingToCommit(task: Assignment): Promise<StoredOpening> {
    try {
      const stored = await this.#store.load(task.id);
      if (stored && sameTask(stored, task)) return stored;
    } catch (error) {
      if (!(error instanceof CorruptOpeningError)) throw error;
    }
    const { programHash, encryptedInputRef } = task;
    const result = await this.#executor.execute({ programHash, encryptedInputRef });
    const opening = { programHash, encryptedInputRef, ...this.#agent.prepare(result) };
    await this.#store.save(task.id, opening);
    return opening;
  }
}

function sameTask(stored: StoredOpening, task: Assignment): boolean {
  return stored.programHash === task.programHash && stored.encryptedInputRef === task.encryptedInputRef;
}
