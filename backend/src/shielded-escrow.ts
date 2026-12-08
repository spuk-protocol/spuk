// Sealed escrow with shielded amounts. The ledger holds no buyer, no seller and no
// amount: only note commitments, nullifiers, proofs, a one-time seller key, the
// result commitment, the revealed bytes (send ciphertext) and a timeout.
//
// PROVISIONAL and not reviewed. Rules: the seller is paid only after revealing; the
// buyer is refunded only after the timeout, if nothing was revealed. The seller must
// check the opening of the locked note, received off the ledger, before working.

import { createHash, createPublicKey, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { COMMITMENT_BYTES } from './config.ts';
import { ShieldedNotes } from './notes.ts';
import type { Transfer } from './notes.ts';
import { RuleError } from './poe.ts';
import type { CommitmentScheme, SettleVerifier } from './ports.ts';

interface Escrow {
  locked: Buffer;
  sellerKey: KeyObject;
  timeoutHeight: number;
  state: 'locked' | 'committed' | 'revealed' | 'paid' | 'refunded';
  commitment?: Buffer;
  result?: Buffer;
}

/** What the seller signs to commit. */
export const commitBytes = (id: string, commitment: Buffer) => Buffer.from(`spuk-escrow\n${id}\n${commitment.toString('hex')}`);

/** What an escrow's transfer proof is made for: the seller key (DER) and the timeout. */
export function escrowTerms(sellerKey: Buffer, timeoutHeight: number): Buffer {
  const timeout = Buffer.alloc(8);
  timeout.writeBigUInt64BE(BigInt(timeoutHeight));
  const hash = createHash('sha3-256');
  for (const field of [Buffer.from('spuk-escrow-terms'), sellerKey, timeout]) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(field.length));
    hash.update(length).update(field);
  }
  return hash.digest();
}

function ed25519Key(der: Buffer): KeyObject {
  try {
    const key = createPublicKey({ key: der, type: 'spki', format: 'der' });
    if (key.asymmetricKeyType === 'ed25519') return key;
  } catch {
    // Not a key at all.
  }
  throw new RuleError('expected an Ed25519 key');
}

export class ShieldedEscrows {
  readonly notes: ShieldedNotes;
  #escrows = new Map<string, Escrow>();
  #locked = new Set<string>();
  #scheme: CommitmentScheme;
  #verifier: SettleVerifier;

  constructor(notes: ShieldedNotes, scheme: CommitmentScheme, verifier: SettleVerifier) {
    this.notes = notes;
    this.#scheme = scheme;
    this.#verifier = verifier;
  }

  /** The first output of the transfer is the locked note; the others enter the tree. */
  open(transfer: Transfer, sellerKey: Buffer, timeoutHeight: number, height: number): string {
    if (!Number.isSafeInteger(timeoutHeight) || timeoutHeight <= height) throw new RuleError('timeout must be in the future');
    const key = ed25519Key(sellerKey);
    const locked = transfer.commitments[0];
    if (!locked || this.#locked.has(locked.toString('hex'))) throw new RuleError('locked note already used');
    this.notes.apply(transfer, 1, escrowTerms(sellerKey, timeoutHeight));
    this.#locked.add(locked.toString('hex'));
    const id = `escrow-${this.#escrows.size + 1}`;
    this.#escrows.set(id, { locked: Buffer.from(locked), sellerKey: key, timeoutHeight, state: 'locked' });
    return id;
  }

  commit(id: string, commitment: Buffer, signature: Buffer, height: number): void {
    const escrow = this.#in(id, 'locked');
    if (height > escrow.timeoutHeight || commitment.length !== COMMITMENT_BYTES
      || !verify(null, commitBytes(id, commitment), escrow.sellerKey, signature)) throw new RuleError('not accepted');
    escrow.commitment = Buffer.from(commitment);
    escrow.state = 'committed';
  }

  reveal(id: string, result: Buffer, salt: Buffer, height: number): void {
    const escrow = this.#in(id, 'committed');
    if (height > escrow.timeoutHeight || !this.#scheme.seller(result, salt).equals(escrow.commitment!)) throw new RuleError('not accepted');
    escrow.result = Buffer.from(result);
    escrow.state = 'revealed';
  }

  claim(id: string, out: Buffer, proof: Buffer): number {
    return this.#settle(this.#in(id, 'revealed'), out, proof, false);
  }

  refund(id: string, out: Buffer, proof: Buffer, height: number): number {
    const escrow = this.#in(id, 'locked', 'committed');
    if (height <= escrow.timeoutHeight) throw new RuleError('not accepted');
    return this.#settle(escrow, out, proof, true);
  }

  /** Everything here is public. */
  view(id: string) {
    const { locked, sellerKey, timeoutHeight, state, commitment, result } = this.#in(id);
    return { locked: Buffer.from(locked), sellerKey: sellerKey.export({ type: 'spki', format: 'der' }), timeoutHeight, state, commitment, result };
  }

  /** Returns the position of the new note in the tree. */
  #settle(escrow: Escrow, out: Buffer, proof: Buffer, refund: boolean): number {
    if (out.length !== COMMITMENT_BYTES || this.notes.tree.size >= this.notes.tree.capacity) throw new RuleError('not accepted');
    if (this.#verifier.settle({ locked: escrow.locked, out, refund }, proof) !== true) throw new RuleError('invalid proof');
    escrow.state = refund ? 'refunded' : 'paid';
    return this.notes.tree.append(out);
  }

  #in(id: string, ...states: Escrow['state'][]): Escrow {
    const escrow = this.#escrows.get(id);
    if (!escrow || (states.length && !states.includes(escrow.state))) throw new RuleError('not accepted');
    return escrow;
  }
}
