// Proves and verifies the circuits in backend/circuits with Noir and Barretenberg,
// run as separate processes. Development harness only. Set SPUK_ZK_NARGO and
// SPUK_ZK_BB to the two programs, and SPUK_ZK_WSL to a distribution name if they
// run in WSL. Proof inputs hold secrets: they are written to a private temporary
// folder and removed after use.

import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ProofVerifier, SettleVerifier } from './ports.ts';
import { wslPath } from './wasm-executor.ts';

type Circuit = 'transfer' | 'settle';
export type Input = Buffer | bigint | boolean | Input[];

const toml = (value: Input): string =>
  Buffer.isBuffer(value) ? `[${[...value].join(',')}]`
    : Array.isArray(value) ? `[${value.map(toml).join(',')}]`
      : typeof value === 'bigint' ? `"${value}"` : String(value);

/** One 32-byte field per public byte or flag, in the order of the circuit's parameters. */
function publicInputs(bytes: Buffer[], flags: boolean[] = []): Buffer {
  const values = [...bytes.flatMap((b) => [...b]), ...flags.map(Number)];
  const out = Buffer.alloc(values.length * 32);
  values.forEach((value, i) => { out[i * 32 + 31] = value; });
  return out;
}

export class Noir implements Pick<ProofVerifier, 'transfer'>, SettleVerifier {
  #nargo: string;
  #bb: string;
  #distribution?: string;
  #dir = mkdtempSync(join(tmpdir(), 'spuk-zk-'));

  constructor(nargo: string, bb: string, distribution?: string) {
    this.#nargo = nargo;
    this.#bb = bb;
    this.#distribution = distribution;
    cpSync(fileURLToPath(new URL('../circuits', import.meta.url)), this.#dir, { recursive: true });
    for (const name of ['transfer', 'settle'] as const) {
      this.#run(this.#nargo, ['compile', '--program-dir', this.#path(name)]);
      this.#run(this.#bb, ['write_vk', '-t', 'noir-recursive', '-b', this.#path(name, 'target', `${name}.json`), '-o', this.#path(name, 'key')]);
    }
  }

  close(): void {
    rmSync(this.#dir, { recursive: true, force: true });
  }

  /**
   * Rejects if the inputs do not satisfy the circuit. Not synchronous on purpose: a
   * proof takes seconds, and a blocked process would then reuse closed connections.
   */
  async prove(circuit: Circuit, inputs: Record<string, Input>): Promise<Buffer> {
    const run = `run-${randomBytes(8).toString('hex')}`;
    const secret = join(this.#dir, circuit, `${run}.toml`);
    const witness = join(this.#dir, circuit, 'target', `${run}.gz`);
    try {
      writeFileSync(secret, Object.entries(inputs).map(([k, v]) => `${k} = ${toml(v)}\n`).join(''), { mode: 0o600 });
      await this.#start(this.#nargo, ['execute', '--program-dir', this.#path(circuit), '--prover-name', run, run]);
      await this.#start(this.#bb, ['prove', '-t', 'noir-recursive', '-b', this.#path(circuit, 'target', `${circuit}.json`),
        '-w', this.#path(circuit, 'target', `${run}.gz`), '-k', this.#path(circuit, 'key', 'vk'), '-o', this.#path(circuit, run)]);
      return readFileSync(join(this.#dir, circuit, run, 'proof'));
    } finally {
      for (const path of [secret, witness]) rmSync(path, { force: true });
    }
  }

  transfer(s: { root: Buffer; nullifiers: Buffer[]; commitments: Buffer[]; context: Buffer }, proof: Buffer): boolean {
    if (s.nullifiers.length !== 2 || s.commitments.length !== 2) return false;
    return this.#verify('transfer', publicInputs([s.root, ...s.nullifiers, ...s.commitments, s.context]), proof);
  }

  settle(s: { locked: Buffer; out: Buffer; refund: boolean }, proof: Buffer): boolean {
    return this.#verify('settle', publicInputs([s.locked, s.out], [s.refund]), proof);
  }

  // The public inputs come from the ledger's statement, never from the prover.
  #verify(circuit: Circuit, inputs: Buffer, proof: Buffer): boolean {
    const run = `check-${randomBytes(8).toString('hex')}`;
    writeFileSync(join(this.#dir, circuit, `${run}.inputs`), inputs);
    writeFileSync(join(this.#dir, circuit, `${run}.proof`), proof);
    try {
      this.#run(this.#bb, ['verify', '-t', 'noir-recursive', '-k', this.#path(circuit, 'key', 'vk'),
        '-p', this.#path(circuit, `${run}.proof`), '-i', this.#path(circuit, `${run}.inputs`)]);
      return true;
    } catch (error) {
      // Exit 1 is a rejection. A crash or a missing program is not a verdict.
      if ((error as { status?: number }).status === 1) return false;
      throw new Error('the proof verifier failed');
    }
  }

  #path(...parts: string[]): string {
    const path = join(this.#dir, ...parts);
    return this.#distribution ? wslPath(path) : path;
  }

  #command(program: string, args: string[]): [string, string[]] {
    const [file, ...all] = this.#distribution ? ['wsl.exe', '-d', this.#distribution, '--exec', program, ...args] : [program, ...args];
    return [file, all];
  }

  #run(program: string, args: string[]): void {
    execFileSync(...this.#command(program, args), { stdio: 'pipe', timeout: 300_000 });
  }

  async #start(program: string, args: string[]): Promise<void> {
    await promisify(execFile)(...this.#command(program, args), { timeout: 300_000 });
  }
}
