// State of the local development harness: tasks (PoE), escrows, and optionally the
// agent registry, shielded notes and shielded escrows. NOT for production and not
// chain state.
//
// What is stored is the list of accepted operations. At startup they are replayed
// through the same rule code, so a stored history that breaks a rule is refused.
// The validator choices are stored too, because the development selector is random.
// The file is sealed with AES-256-GCM (it holds escrow results) and replaced
// atomically. If a write fails the harness stops serving until it is restarted,
// so nobody acts on state that is not on disk.
//
// Limits: no protection against an older copy of the file being put back, against
// two processes using one file, or (directory not flushed) against a power cut.
// shortcut: every operation rewrites the whole file; use an append-only log with
// checkpoints if the harness ever needs long histories.

import { randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SealedEscrow } from './escrow.ts';
import type { Work } from './escrow.ts';
import { noteHasher } from './note.ts';
import { ShieldedNotes } from './notes.ts';
import type { Transfer } from './notes.ts';
import { PoeEngine, RuleError } from './poe.ts';
import type { TaskSpec } from './poe.ts';
import type { CommitmentScheme, ProofVerifier, SettleVerifier, TreeHasher, ValidatorSelector } from './ports.ts';
import { AgentRegistry } from './registry.ts';
import type { RegistryOptions } from './registry.ts';
import type { Windows } from './config.ts';
import { seal, sealingKey, unseal } from './sealed.ts';
import { ShieldedEscrows } from './shielded-escrow.ts';

export interface DevStateConfig {
  scheme: CommitmentScheme;
  selector: ValidatorSelector;
  windows: Windows;
  validators: readonly string[];
  /** Registry and shielded notes. They need a hash and a verifier from the caller. */
  pool?: { hasher: TreeHasher; verifier: ProofVerifier; options: RegistryOptions };
  /** Shielded escrow. The verifier must check the circuits in backend/circuits. */
  shielded?: { verifier: Pick<ProofVerifier, 'transfer'> & SettleVerifier; options: RegistryOptions };
}

export interface Persistence {
  path: string;
  /** 32 bytes, supplied from outside the data directory. */
  key: Buffer;
}

export interface EscrowTerms {
  buyer: string;
  seller: string;
  amount: bigint;
  timeoutHeight: number;
  /** Work for validators to verify. Payment then waits for the PoE verdict. */
  work?: Work;
}

/** The stored state cannot be used, or can no longer be written. */
export class StateError extends Error {}

const AAD = 'spuk-dev-state\n1';

// Stored form of one operation: strings, numbers and lowercase hex only.
type Entry = Record<string, unknown> & { op: string; picks?: string[][] };

export class DevState {
  readonly engine: PoeEngine;
  readonly registry?: AgentRegistry;
  readonly notes?: ShieldedNotes;
  readonly shielded?: ShieldedEscrows;
  #height = 0;
  #escrows = new Map<string, SealedEscrow>();
  #opened = new Set<string>(); // payloads of accepted escrow requests, against replay
  #canaries = new Map<string, { answer: Buffer; salt: Buffer }>(); // secret until opened
  #scheme: CommitmentScheme;
  #selector: ValidatorSelector;
  #config: string;
  #file?: { path: string; key: KeyObject };
  #entries: Entry[] = [];
  #picks: string[][] = [];
  #replaying = false;
  #broken = false;

  constructor(config: DevStateConfig, persistence?: Persistence) {
    const { scheme, selector, windows, validators, pool, shielded } = config;
    this.#scheme = scheme;
    this.#selector = selector;
    this.engine = new PoeEngine(scheme, { select: (id, eligible, count) => this.#pick(id, eligible, count) }, windows, validators);
    if (pool) {
      this.registry = new AgentRegistry(pool.hasher, pool.verifier, pool.options);
      this.notes = new ShieldedNotes(pool.hasher, pool.verifier, pool.options);
    }
    if (shielded) {
      const { verifier, options } = shielded;
      const notes = new ShieldedNotes(noteHasher, { transfer: (s, p) => verifier.transfer(s, p), membership: () => false }, options);
      this.shielded = new ShieldedEscrows(notes, scheme, verifier);
    }
    // A history means something else under other settings, so they must match.
    this.#config = JSON.stringify([
      windows.commitWindowBlocks, windows.revealWindowBlocks, validators,
      pool ? [pool.options.depth, pool.options.rootHistory, pool.hasher.empty.toString('hex')] : null,
      // Appended only when used, so older state files still load.
      ...(shielded ? [[shielded.options.depth, shielded.options.rootHistory]] : []),
    ]);
    if (persistence) {
      this.#file = { path: persistence.path, key: sealingKey(persistence.key) };
      this.#load();
    }
  }

  get height(): number {
    return this.#height;
  }

  get broken(): boolean {
    return this.#broken;
  }

  escrow(id: string): SealedEscrow | undefined {
    return this.#escrows.get(id);
  }

  wasOpened(request: string): boolean {
    return this.#opened.has(request);
  }

  advance(blocks: number): number {
    this.#run({ op: 'advance', height: this.#height + blocks });
    return this.#height;
  }

  post({ programHash, encryptedInputRef, amount }: TaskSpec, canary?: Buffer): string {
    return this.#run({ op: 'post', programHash, encryptedInputRef, amount: amount.toString(), canary: canary?.toString('hex') }) as string;
  }

  /** A canary whose secret is kept with the state, so it can be opened after a restart. */
  postCanary({ programHash, encryptedInputRef, amount }: TaskSpec, answer: Buffer, salt: Buffer): string {
    return this.#run({
      op: 'canaryPost', programHash, encryptedInputRef, amount: amount.toString(),
      answer: answer.toString('hex'), salt: salt.toString('hex'),
    }) as string;
  }

  /** Canaries posted with postCanary that have not been opened. Never serve these. */
  unopenedCanaries(): [string, { answer: Buffer; salt: Buffer }][] {
    return [...this.#canaries].filter(([id]) => !this.engine.get(id).canaryOpened);
  }

  openCanary(taskId: string, answer: Buffer, salt: Buffer): void {
    this.#run({ op: 'canaryOpen', taskId, answer: answer.toString('hex'), salt: salt.toString('hex') });
  }

  commit(taskId: string, validator: string, commitment: Buffer): void {
    this.#run({ op: 'commit', taskId, validator, commitment: commitment.toString('hex') });
  }

  reveal(taskId: string, validator: string, result: Buffer, salt: Buffer): void {
    this.#run({ op: 'reveal', taskId, validator, result: result.toString('hex'), salt: salt.toString('hex') });
  }

  openEscrow(request: string, { buyer, seller, amount, timeoutHeight, work }: EscrowTerms): string {
    return this.#run({ op: 'escrowOpen', request, buyer, seller, amount: amount.toString(), timeoutHeight, ...work }) as string;
  }

  escrowCommit(id: string, caller: string, commitment: Buffer): void {
    this.#run({ op: 'escrowCommit', id, caller, commitment: commitment.toString('hex') });
  }

  escrowReveal(id: string, caller: string, result: Buffer, salt: Buffer): void {
    this.#run({ op: 'escrowReveal', id, caller, result: result.toString('hex'), salt: salt.toString('hex') });
  }

  register(keyCommitment: Buffer): number {
    return this.#run({ op: 'register', keyCommitment: keyCommitment.toString('hex') }) as number;
  }

  useProof(context: string, nullifier: Buffer, root: Buffer, proof: Buffer): void {
    this.#run({ op: 'useProof', context, nullifier: nullifier.toString('hex'), root: root.toString('hex'), proof: proof.toString('hex') });
  }

  transfer({ root, nullifiers, commitments, proof }: Transfer): void {
    this.#run({
      op: 'transfer', root: root.toString('hex'), proof: proof.toString('hex'),
      nullifiers: nullifiers.map((v) => v.toString('hex')), commitments: commitments.map((v) => v.toString('hex')),
    });
  }

  /** DEVELOPMENT ONLY: how value enters the shielded pool is not designed. */
  mint(commitment: Buffer): number {
    return this.#run({ op: 'mint', commitment: commitment.toString('hex') }) as number;
  }

  shieldedOpen({ root, nullifiers, commitments, proof }: Transfer, sellerKey: Buffer, timeoutHeight: number): string {
    return this.#run({
      op: 'shieldedOpen', root: root.toString('hex'), proof: proof.toString('hex'), sellerKey: sellerKey.toString('hex'), timeoutHeight,
      nullifiers: nullifiers.map((v) => v.toString('hex')), commitments: commitments.map((v) => v.toString('hex')),
    }) as string;
  }

  shieldedCommit(id: string, commitment: Buffer, signature: Buffer): void {
    this.#run({ op: 'shieldedCommit', id, commitment: commitment.toString('hex'), signature: signature.toString('hex') });
  }

  shieldedReveal(id: string, result: Buffer, salt: Buffer): void {
    this.#run({ op: 'shieldedReveal', id, result: result.toString('hex'), salt: salt.toString('hex') });
  }

  shieldedSettle(id: string, out: Buffer, proof: Buffer, refund: boolean): void {
    this.#run({ op: refund ? 'shieldedRefund' : 'shieldedClaim', id, out: out.toString('hex'), proof: proof.toString('hex') });
  }

  /** Apply first: a refused operation throws and is never stored. */
  #run(entry: Entry): unknown {
    if (this.#broken) throw new StateError('state could not be written; restart the harness');
    this.#picks = [];
    const outcome = this.#apply(entry);
    this.#settle();
    if (!this.#file) return outcome;
    if (this.#picks.length) entry.picks = this.#picks;
    this.#entries.push(entry);
    try {
      this.#write();
    } catch {
      this.#broken = true;
      throw new StateError('state could not be written; restart the harness');
    }
    return outcome;
  }

  /** The one path for live operations and for replay. */
  #apply(e: Entry): unknown {
    const height = this.#height;
    switch (e.op) {
      case 'advance': {
        const next = integer(e.height);
        if (next <= height) throw new RuleError('height must increase');
        this.engine.advance(next);
        this.#height = next;
        return;
      }
      case 'post':
        return this.engine.post({
          programHash: string(e.programHash), encryptedInputRef: string(e.encryptedInputRef), amount: BigInt(string(e.amount)),
        }, height, e.canary === undefined ? undefined : bytes(e.canary)).id;
      case 'canaryPost': {
        const secret = { answer: bytes(e.answer), salt: bytes(e.salt) };
        const { id } = this.engine.post({
          programHash: string(e.programHash), encryptedInputRef: string(e.encryptedInputRef), amount: BigInt(string(e.amount)),
        }, height, this.#scheme.canary(secret.answer, secret.salt));
        this.#canaries.set(id, secret);
        return id;
      }
      case 'canaryOpen':
        return this.engine.openCanary(string(e.taskId), bytes(e.answer), bytes(e.salt), height);
      case 'commit':
        return this.engine.commit(string(e.taskId), string(e.validator), bytes(e.commitment), height);
      case 'reveal':
        return this.engine.reveal(string(e.taskId), string(e.validator), bytes(e.result), bytes(e.salt), height);
      case 'escrowOpen': {
        const request = string(e.request);
        const timeoutHeight = integer(e.timeoutHeight);
        if (this.#opened.has(request)) throw new RuleError('request already used');
        if (timeoutHeight <= height) throw new RuleError('timeout must be in the future');
        const id = `escrow-${this.#escrows.size + 1}`;
        this.#escrows.set(id, new SealedEscrow(this.#scheme, {
          buyer: string(e.buyer), seller: string(e.seller), amount: BigInt(string(e.amount)), timeoutHeight,
          work: e.programHash === undefined ? undefined : { programHash: string(e.programHash), encryptedInputRef: string(e.encryptedInputRef) },
        }));
        this.#opened.add(request);
        return id;
      }
      case 'escrowCommit': {
        const escrow = this.#existing(e.id);
        escrow.commit(string(e.caller), bytes(e.commitment), height);
        // Posted only now, so validators are assigned after the seller is bound.
        if (escrow.work) escrow.taskId = this.engine.post({ ...escrow.work, amount: escrow.amount }, height).id;
        return;
      }
      case 'escrowReveal':
        return this.#existing(e.id).reveal(string(e.caller), bytes(e.result), bytes(e.salt), height);
      case 'register':
        return this.#pool(this.registry).register(bytes(e.keyCommitment));
      case 'useProof':
        return this.#pool(this.registry).useProof(string(e.context), bytes(e.nullifier), bytes(e.root), bytes(e.proof));
      case 'transfer':
        return this.#pool(this.notes).apply({
          root: bytes(e.root), proof: bytes(e.proof), nullifiers: list(e.nullifiers), commitments: list(e.commitments),
        });
      case 'mint':
        return this.#shielded().notes.tree.append(bytes(e.commitment));
      case 'shieldedOpen':
        return this.#shielded().open({
          root: bytes(e.root), proof: bytes(e.proof), nullifiers: list(e.nullifiers), commitments: list(e.commitments),
        }, bytes(e.sellerKey), integer(e.timeoutHeight), height);
      case 'shieldedCommit':
        return this.#shielded().commit(string(e.id), bytes(e.commitment), bytes(e.signature), height);
      case 'shieldedReveal':
        return this.#shielded().reveal(string(e.id), bytes(e.result), bytes(e.salt), height);
      case 'shieldedClaim':
        return this.#shielded().claim(string(e.id), bytes(e.out), bytes(e.proof));
      case 'shieldedRefund':
        return this.#shielded().refund(string(e.id), bytes(e.out), bytes(e.proof), height);
      default:
        throw new StateError('unknown operation');
    }
  }

  /** Carry PoE verdicts and timeouts into escrows that wait for verification. */
  #settle(): void {
    for (const escrow of this.#escrows.values()) {
      if (!escrow.taskId) continue;
      const task = this.engine.get(escrow.taskId);
      escrow.expire(this.#height);
      escrow.settle(task);
      task.settlement = escrow.state === 'paid' ? 'released' : escrow.state === 'refunded' ? 'refunded' : 'locked';
    }
  }

  #existing(id: unknown): SealedEscrow {
    const found = this.#escrows.get(string(id));
    if (!found) throw new RuleError('unknown escrow');
    return found;
  }

  #shielded(): ShieldedEscrows {
    if (!this.shielded) throw new RuleError('the shielded escrow is not configured');
    return this.shielded;
  }

  #pool<T>(part: T | undefined): T {
    if (!part) throw new RuleError('the registry and shielded notes are not configured');
    return part;
  }

  #pick(taskId: string, eligible: readonly string[], count: number): string[] {
    if (!this.#replaying) {
      const chosen = this.#selector.select(taskId, eligible, count);
      this.#picks.push([...chosen]);
      return chosen;
    }
    const stored = this.#picks.shift();
    if (!stored) throw new StateError('a validator choice is missing');
    return stored; // the engine still checks that it is a valid set
  }

  #load(): void {
    const { path, key } = this.#file!;
    let file: Buffer;
    try {
      file = readFileSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new StateError('the state file cannot be read');
      this.#write(); // fail now, not at the first operation, if it cannot be written
      return;
    }
    // An unusable file is never replaced by an empty state: the operator decides.
    let stored: { config?: unknown; entries?: unknown };
    try {
      stored = JSON.parse(unseal(key, AAD, file));
    } catch {
      throw new StateError('the state file is damaged or the key is wrong');
    }
    if (stored.config !== this.#config) throw new StateError('the state file belongs to other settings');
    if (!Array.isArray(stored.entries)) throw new StateError('the state file has no operation list');
    this.#replaying = true;
    for (const [index, entry] of (stored.entries as Entry[]).entries()) {
      try {
        this.#picks = [...(entry.picks ?? [])];
        this.#apply(entry);
        this.#settle();
        if (this.#picks.length) throw new StateError('unused validator choice');
      } catch {
        // No values in the message: entries hold results and amounts.
        throw new StateError(`the state file does not replay at operation ${index + 1}`);
      }
    }
    this.#replaying = false;
    this.#entries = stored.entries as Entry[];
  }

  #write(): void {
    const { path, key } = this.#file!;
    const sealed = seal(key, AAD, JSON.stringify({ config: this.#config, entries: this.#entries }));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      const handle = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(handle, sealed);
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}

function string(value: unknown): string {
  if (typeof value !== 'string') throw new StateError('expected text');
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new StateError('expected an integer');
  return value;
}

function bytes(value: unknown): Buffer {
  const text = string(value);
  if (text.length % 2 !== 0 || !/^[0-9a-f]*$/.test(text)) throw new StateError('expected hex');
  return Buffer.from(text, 'hex');
}

function list(value: unknown): Buffer[] {
  if (!Array.isArray(value)) throw new StateError('expected a list');
  return value.map(bytes);
}
