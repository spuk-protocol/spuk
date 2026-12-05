// Sealed escrow: the buyer locks payment, the seller commits H(result || salt),
// the result goes to the buyer only, and the seller is paid on reveal. Amounts are
// plain here: shielded amounts are not implemented.
//
// Not implemented: payment on PoE acceptance and moving locked funds after a
// timeout. An expired escrow stays locked.

import type { CommitmentScheme } from './ports.ts';
import { RuleError } from './poe.ts';
import { COMMITMENT_BYTES } from './config.ts';

export class SealedEscrow {
  readonly buyer: string;
  readonly seller: string;
  readonly amount: bigint;
  readonly timeoutHeight: number;
  #scheme: CommitmentScheme;
  #state: 'locked' | 'committed' | 'paid' | 'expired' = 'locked';
  #commitment?: Buffer;
  #result?: Buffer;

  /** Creating the escrow is the act of locking the payment. */
  constructor(scheme: CommitmentScheme, terms: { buyer: string; seller: string; amount: bigint; timeoutHeight: number }) {
    if (terms.amount <= 0n) throw new RuleError('escrow amount must be positive');
    if (terms.buyer === terms.seller) throw new RuleError('buyer and seller must differ');
    this.#scheme = scheme;
    this.buyer = terms.buyer;
    this.seller = terms.seller;
    this.amount = terms.amount;
    this.timeoutHeight = terms.timeoutHeight;
  }

  get state() {
    return this.#state;
  }

  commit(caller: string, commitment: Buffer, height: number): void {
    this.#require(caller, 'locked', height);
    if (commitment.length !== COMMITMENT_BYTES) throw new RuleError('commitment must be 256 bits');
    this.#commitment = Buffer.from(commitment);
    this.#state = 'committed';
  }

  reveal(caller: string, result: Buffer, salt: Buffer, height: number): void {
    this.#require(caller, 'committed', height);
    if (!this.#scheme.seller(result, salt).equals(this.#commitment!)) {
      throw new RuleError('reveal does not match the commitment');
    }
    this.#result = Buffer.from(result);
    this.#state = 'paid';
  }

  expire(height: number): void {
    if (height > this.timeoutHeight && this.#state !== 'paid') this.#state = 'expired';
  }

  resultFor(caller: string): Buffer {
    if (caller !== this.buyer || !this.#result) throw new RuleError('result not available');
    return Buffer.from(this.#result);
  }

  #require(caller: string, state: 'locked' | 'committed', height: number): void {
    this.expire(height);
    if (caller !== this.seller || this.#state !== state) throw new RuleError('not accepted');
  }
}
