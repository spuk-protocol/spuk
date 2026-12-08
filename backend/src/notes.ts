// Shielded balances: note commitments, nullifiers and JoinSplit proofs.
// The ledger holds no owner and no amount. Value conservation is the proof's job.
//
// Not implemented: how value enters or leaves the pool. Every transfer must
// therefore spend at least one existing note.

import { COMMITMENT_BYTES, checkPositiveInteger } from './config.ts';
import { MerkleTree } from './merkle.ts';
import { RuleError } from './poe.ts';
import type { ProofVerifier, TreeHasher } from './ports.ts';
import type { RegistryOptions } from './registry.ts';

export interface Transfer {
  root: Buffer;
  nullifiers: Buffer[];
  commitments: Buffer[];
  proof: Buffer;
}

export class ShieldedNotes {
  readonly tree: MerkleTree;
  #verifier: ProofVerifier;
  #rootHistory: number;
  #spent = new Set<string>();

  constructor(hasher: TreeHasher, verifier: ProofVerifier, options: RegistryOptions) {
    this.#rootHistory = checkPositiveInteger(options.rootHistory, 'rootHistory');
    this.tree = new MerkleTree(hasher, options.depth);
    this.#verifier = verifier;
  }

  isSpent(nullifier: Buffer): boolean {
    return this.#spent.has(nullifier.toString('hex'));
  }

  /**
   * All or nothing: every check runs before any state changes. The first `held`
   * commitments are proved but kept out of the tree, for an escrow to hold. The
   * proof must have been made for `context`, which the ledger computes itself.
   */
  apply({ root, nullifiers, commitments, proof }: Transfer, held = 0, context: Buffer = Buffer.alloc(32)): void {
    if (nullifiers.length === 0) throw new RuleError('a transfer must spend a note');
    if ([...nullifiers, ...commitments].some((v) => v.length !== COMMITMENT_BYTES)) {
      throw new RuleError('nullifiers and commitments must be 256 bits');
    }
    const keys = nullifiers.map((n) => n.toString('hex'));
    if (new Set(keys).size !== keys.length || keys.some((k) => this.#spent.has(k))) {
      throw new RuleError('note already spent');
    }
    if (this.tree.size + commitments.length > this.tree.capacity) throw new RuleError('tree is full');
    if (!this.tree.isRecentRoot(root, this.#rootHistory)) throw new RuleError('unknown root');
    if (this.#verifier.transfer({ root, nullifiers, commitments, context }, proof) !== true) throw new RuleError('invalid proof');
    for (const key of keys) this.#spent.add(key);
    for (const commitment of commitments.slice(held)) this.tree.append(commitment);
  }
}
