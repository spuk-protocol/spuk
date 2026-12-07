// A TaskExecutor that runs a task program in Wasmtime, as a separate process.
// PROVISIONAL, for the development harness only: the runtime, the program and
// result format, the input format and encryption, the program hash and every
// limit may all change.
//
// Program interface used here: export "run", with i32 or i64 parameters and at most
// one i32 or i64 result. The result bytes are "ok:<value>", "trap" or "out-of-fuel".
// A program or input that cannot be run gives "invalid-task", and one that cannot
// be fetched gives "data-unavailable". A failing runtime (crash, timeout, missing)
// throws, so nothing is committed.
// shortcut: unavailable data is reported at once; a networked loader must retry
// until close to the commit deadline first.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { DATA_UNAVAILABLE, DataUnavailableError, INVALID_TASK, InvalidTaskError, checkPositiveInteger } from './config.ts';
import type { TaskExecutor } from './ports.ts';
import { ProfileError, checkProgram, limitCallDepth } from './wasm-profile.ts';

export interface WasmtimeOptions {
  /** Command that starts Wasmtime 48, for example ['wasmtime'] or a wsl.exe prefix. */
  command: readonly string[];
  /** Turns a local file path into the path that command sees. */
  guestPath?: (path: string) => string;
  loadProgram: (programHash: string) => Promise<Buffer>;
  loadInput: (encryptedInputRef: string) => Promise<bigint[]>;
  /** Fixed gas per task. No value is settled. */
  fuel: number;
  /** Host protection only. Reaching it is a host failure, never a result. */
  timeoutMs?: number;
}

/** "C:\a\b" as seen from inside WSL. */
export function wslPath(path: string): string {
  const { root } = win32.parse(path);
  if (!/^[a-z]:\\$/i.test(root)) throw new Error('expected a path on a Windows drive');
  return `/mnt/${root[0].toLowerCase()}/${path.slice(root.length).replaceAll('\\', '/')}`;
}

/** Wasmtime settings from SPUK_WASMTIME, SPUK_WASMTIME_WSL and SPUK_FUEL. */
export function wasmtimeFromEnv(content: Pick<WasmtimeOptions, 'loadProgram' | 'loadInput'>): WasmtimeExecutor {
  const path = process.env.SPUK_WASMTIME;
  if (!path) throw new Error('SPUK_WASMTIME is not set');
  const distribution = process.env.SPUK_WASMTIME_WSL;
  return new WasmtimeExecutor({
    command: distribution ? ['wsl.exe', '-d', distribution, '--exec', path] : [path],
    guestPath: distribution ? wslPath : undefined,
    fuel: checkPositiveInteger(Number(process.env.SPUK_FUEL), 'SPUK_FUEL'),
    loadProgram: content.loadProgram,
    loadInput: content.loadInput,
  });
}

export const programHashOf = (program: Uint8Array) => createHash('sha3-256').update(program).digest('hex');

/** Settings that are part of the result. Changing one is a change of rules. */
const FLAGS = [
  '-C', 'cache=n',
  '-W', 'nan-canonicalization=y',
  '-W', 'threads=n',
  '-W', 'relaxed-simd=n',
  // Far above what the call-depth limit can use, so this limit is never the one reached.
  '-W', 'max-wasm-stack=4194304',
  '-O', 'memory-init-cow=n',
];

export class WasmtimeExecutor implements TaskExecutor {
  #options: WasmtimeOptions;
  constructor(options: WasmtimeOptions) {
    this.#options = options;
  }

  async execute(task: { programHash: string; encryptedInputRef: string }): Promise<Buffer> {
    try {
      return await this.#execute(task);
    } catch (error) {
      if (error instanceof ProfileError || error instanceof InvalidTaskError) return Buffer.from(INVALID_TASK);
      if (error instanceof DataUnavailableError) return Buffer.from(DATA_UNAVAILABLE);
      throw error;
    }
  }

  async #execute({ programHash, encryptedInputRef }: { programHash: string; encryptedInputRef: string }): Promise<Buffer> {
    const { loadProgram, loadInput } = this.#options;
    const program = await loadProgram(programHash);
    if (programHashOf(program) !== programHash) throw new Error('program does not match its hash');

    const { exports, functions, types } = checkProgram(program);
    const entry = exports.find((e) => e.name === 'run' && e.kind === 0);
    if (!entry) throw new InvalidTaskError('program does not export "run"');
    const { params } = types[functions[entry.index]];
    const input = await loadInput(encryptedInputRef);
    const fits = (value: bigint, type: number) => BigInt.asIntN(type === 0x7f ? 32 : 64, value) === value;
    if (input.length !== params.length || !input.every((value, i) => fits(value, params[i]))) {
      throw new InvalidTaskError('input does not match the program parameters');
    }

    const directory = await mkdtemp(join(tmpdir(), 'spuk-task-'));
    try {
      const file = join(directory, 'task.wasm');
      await writeFile(file, limitCallDepth(program));
      return await this.#run((this.#options.guestPath ?? ((p) => p))(file), input);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  #run(file: string, input: bigint[]): Promise<Buffer> {
    const { command, fuel, timeoutMs = 30_000 } = this.#options;
    const [executable, ...prefix] = command;
    const args = [...prefix, 'run', ...FLAGS, '-W', `fuel=${fuel}`, '--invoke', 'run', file, ...input.map(String)];
    return new Promise((resolve, reject) => {
      execFile(executable, args, { timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        if (!error) {
          const value = stdout.trim();
          if (!/^(-?\d+)?$/.test(value)) return reject(new Error('unexpected runtime output'));
          return resolve(Buffer.from(`ok:${value}`));
        }
        const trap = /wasm trap: ([^\r\n]*)/.exec(stderr)?.[1];
        // The native stack must never be the limit that stops a program: it is host dependent.
        if (!trap || error.killed || trap.startsWith('call stack exhausted')) {
          // Runtime messages are not repeated: they could carry private data into logs.
          return reject(new Error('the runtime failed without a result'));
        }
        resolve(Buffer.from(trap.startsWith('all fuel consumed') ? 'out-of-fuel' : 'trap'));
      });
    });
  }
}
