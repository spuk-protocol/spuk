// DEVELOPMENT ONLY. Injects known-answer canary tasks next to real ones and opens
// their answers once they close. It is a trusted component: it knows which tasks
// are canaries and what their answers are.
//
// Canaries are NOT indistinguishable from real tasks: the programs come from a
// fixed list, and the inputs are uniformly random integers.
//
// The secrets are kept by DevState, so they last as long as the state does. A
// canary that was drawn but not yet posted at a restart is dropped.

import { randomBytes, randomInt } from 'node:crypto';
import type { DevState } from './dev-state.ts';
import type { TaskExecutor } from './ports.ts';
import { checkProgram } from './wasm-profile.ts';

const I32 = 0x7f;
/** Random inputs a program is tried on before it may be used. */
const TRIALS = 8;
/** A canary waits fewer than this many ticks, so it does not always follow a real task at once. */
const MAX_DELAY_TICKS = 5;

export interface CanaryOptions {
  state: DevState;
  executor: TaskExecutor;
  content: {
    loadProgram: (programHash: string) => Promise<Buffer>;
    putInput: (values: bigint[]) => Promise<string>;
  };
  /** Chance of one canary per real task, in thousandths. */
  perMille: number;
  /** An integer from 0 up to, not including, max. */
  random?: (max: number) => number;
}

export class DevCanaries {
  #options: CanaryOptions;
  #random: (max: number) => number;
  #programs: { programHash: string; parameters: number[] }[] = [];
  #seen: number;
  #due: { wait: number; amount: bigint }[] = [];
  #running?: Promise<void>;

  constructor(options: CanaryOptions) {
    const { perMille } = options;
    if (!Number.isInteger(perMille) || perMille < 0 || perMille > 1000) throw new RangeError('perMille must be 0 to 1000');
    this.#options = options;
    this.#random = options.random ?? ((max) => randomInt(max));
    this.#seen = options.state.engine.tasks().length; // history gets no canaries
  }

  /** Accept a program only if random inputs give it answers that are hard to guess. */
  async admit(programHash: string): Promise<void> {
    const { exports, functions, types } = checkProgram(await this.#options.content.loadProgram(programHash));
    const entry = exports.find((e) => e.name === 'run' && e.kind === 0);
    if (!entry) throw new Error('program does not export "run"');
    const program = { programHash, parameters: types[functions[entry.index]].params };
    const answers = new Set<string>();
    for (let i = 0; i < TRIALS; i++) answers.add((await this.#answer(program)).answer.toString('hex'));
    if (answers.size !== TRIALS) throw new Error('program answers are too easy to guess');
    this.#programs.push(program);
  }

  /** Open finished canaries, draw for new real tasks, post what is due. Overlapping calls share one run. */
  tick(): Promise<void> {
    this.#running ??= this.#tick().finally(() => { this.#running = undefined; });
    return this.#running;
  }

  async #tick(): Promise<void> {
    const { state, perMille } = this.#options;
    if (this.#programs.length === 0) throw new Error('no canary program has been admitted');
    for (const [id, { answer, salt }] of state.unopenedCanaries()) {
      if (state.engine.get(id).status !== 'open') state.openCanary(id, answer, salt);
    }
    const tasks = state.engine.tasks();
    for (; this.#seen < tasks.length; this.#seen++) {
      const task = tasks[this.#seen];
      // The same amount as the real task, so the fee does not mark the canary.
      if (!task.canary && this.#random(1000) < perMille) this.#due.push({ wait: this.#random(MAX_DELAY_TICKS), amount: task.amount });
    }
    for (const due of [...this.#due]) {
      if (due.wait > 0) {
        due.wait--;
        continue;
      }
      const { spec, answer } = await this.#answer(this.#programs[this.#random(this.#programs.length)]);
      state.postCanary({ ...spec, amount: due.amount }, answer, randomBytes(32));
      this.#due.splice(this.#due.indexOf(due), 1); // only after success, so a failure is retried
    }
  }

  /** Fresh random input, run once, so the answer is known before anyone is assigned. */
  async #answer({ programHash, parameters }: { programHash: string; parameters: number[] }) {
    const values = parameters.map((type) => (type === I32 ? BigInt(randomBytes(4).readInt32BE()) : randomBytes(8).readBigInt64BE()));
    const spec = { programHash, encryptedInputRef: await this.#options.content.putInput(values) };
    return { spec, answer: await this.#options.executor.execute(spec) };
  }
}
