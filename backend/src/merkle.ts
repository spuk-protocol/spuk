// Append-only Merkle tree used by the agent registry and the shielded notes.
// Deterministic: the root depends only on the leaves and their order.

import { COMMITMENT_BYTES, checkPositiveInteger } from './config.ts';
import type { TreeHasher } from './ports.ts';
import { RuleError } from './poe.ts';

export class MerkleTree {
  #hasher: TreeHasher;
  #zeros: Buffer[]; // root of an unused subtree, per level
  #levels: Buffer[][];
  #roots: string[] = []; // every root so far, oldest first
  readonly depth: number;

  constructor(hasher: TreeHasher, depth: number) {
    checkPositiveInteger(depth, 'depth');
    if (depth > 32) throw new RangeError('depth must be at most 32');
    this.#hasher = hasher;
    this.depth = depth;
    this.#zeros = [hasher.empty];
    for (let d = 0; d < depth; d++) this.#zeros.push(hasher.node(this.#zeros[d], this.#zeros[d]));
    this.#levels = Array.from({ length: depth + 1 }, () => []);
    this.#roots.push(this.root().toString('hex'));
  }

  get size(): number {
    return this.#levels[0].length;
  }

  get capacity(): number {
    return 2 ** this.depth;
  }

  root(): Buffer {
    return Buffer.from(this.#levels[this.depth][0] ?? this.#zeros[this.depth]);
  }

  /** Return the index of the new leaf. */
  append(commitment: Buffer): number {
    if (commitment.length !== COMMITMENT_BYTES) throw new RuleError('commitment must be 256 bits');
    if (this.size >= this.capacity) throw new RuleError('tree is full');
    const index = this.size;
    this.#levels[0].push(this.#hasher.leaf(commitment));
    for (let d = 0, i = index; d < this.depth; d++, i = Math.floor(i / 2)) {
      const left = this.#levels[d][i - (i % 2)];
      const right = this.#levels[d][i - (i % 2) + 1] ?? this.#zeros[d];
      this.#levels[d + 1][Math.floor(i / 2)] = this.#hasher.node(left, right);
    }
    this.#roots.push(this.root().toString('hex'));
    return index;
  }

  /** The hashed leaves in order. A client builds its own path, so it need not say which leaf it wants. */
  leaves(): Buffer[] {
    return this.#levels[0].map((leaf) => Buffer.from(leaf));
  }

  /** Sibling hashes from the leaf up to the root. */
  path(index: number): Buffer[] {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.size) throw new RuleError('no such leaf');
    return Array.from({ length: this.depth }, (_, d) => {
      const i = Math.floor(index / 2 ** d);
      return Buffer.from(this.#levels[d][i % 2 ? i - 1 : i + 1] ?? this.#zeros[d]);
    });
  }

  /** True for the current root and the history - 1 roots before it. */
  isRecentRoot(root: Buffer, history: number): boolean {
    return this.#roots.slice(-history).includes(root.toString('hex'));
  }
}
