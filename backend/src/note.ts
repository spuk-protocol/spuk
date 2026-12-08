// Note hashes for the development harness. Must match backend/circuits/lib.
// PROVISIONAL and not reviewed. The first byte separates the uses of the hash.

import { createHash } from 'node:crypto';
import type { TreeHasher } from './ports.ts';

const hash = (tag: number, ...parts: Buffer[]) =>
  createHash('blake2s256').update(Buffer.concat([Buffer.of(tag), ...parts])).digest();

export const ownerOf = (secret: Buffer) => hash(1, secret);
export const nullifierOf = (secret: Buffer, rho: Buffer) => hash(3, secret, rho);
/** Owner of a locked note. No secret hashes to it, so only the escrow can move it. */
export const escrowOwner = (buyer: Buffer, seller: Buffer) => hash(4, buyer, seller);

export function noteOf(value: bigint, owner: Buffer, rho: Buffer): Buffer {
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64BE(value);
  return hash(2, amount, owner, rho);
}

export const noteHasher: TreeHasher = {
  empty: Buffer.alloc(32),
  leaf: (commitment) => commitment,
  node: (left, right) => hash(5, left, right),
};
