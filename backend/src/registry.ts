// Agent registry: agents register a key commitment in a Merkle tree and
// later prove membership with a nullifier per proof context. The registry never
// learns which agent a proof came from.
//
// Not implemented: what "good standing" means, how it is revoked, and
// who may register.

import { COMMITMENT_BYTES, checkPositiveInteger } from './config.ts';
import { MerkleTree } from './merkle.ts';
import { RuleError } from './poe.ts';
import type { ProofVerifier, TreeHasher } from './ports.ts';

export interface RegistryOptions {
  depth: number;
  /** How many of the latest roots a proof may refer to. No default is settled. */
  rootHistory: number;
}

export class AgentRegistry {
  readonly tree: MerkleTree;
  #verifier: ProofVerifier;
  #rootHistory: number;
  #keys = new Set<string>();
  #used = new Set<string>();

  constructor(hasher: TreeHasher, verifier: ProofVerifier, options: RegistryOptions) {
    this.#rootHistory = checkPositiveInteger(options.rootHistory, 'rootHistory');
    this.tree = new MerkleTree(hasher, options.depth);
    this.#verifier = verifier;
  }

  register(keyCommitment: Buffer): number {
    const key = keyCommitment.toString('hex');
    if (this.#keys.has(key)) throw new RuleError('key commitment already registered');
    const index = this.tree.append(keyCommitment);
    this.#keys.add(key);
    return index;
  }

  /** Accept a membership proof once per context. Throws if it is not accepted. */
  useProof(context: string, nullifier: Buffer, root: Buffer, proof: Buffer): void {
    if (!context) throw new RuleError('context is required');
    if (nullifier.length !== COMMITMENT_BYTES) throw new RuleError('nullifier must be 256 bits');
    // The fixed-width nullifier comes first, so no context can imitate another pair.
    const spent = `${nullifier.toString('hex')}:${context}`;
    if (this.#used.has(spent)) throw new RuleError('nullifier already used in this context');
    if (!this.tree.isRecentRoot(root, this.#rootHistory)) throw new RuleError('unknown root');
    if (this.#verifier.membership({ root, context, nullifier }, proof) !== true) throw new RuleError('invalid proof');
    this.#used.add(spent);
  }
}
