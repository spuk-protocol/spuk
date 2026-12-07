// Sealed escrow: the buyer locks payment, the seller commits H(result || salt),
// the result goes to the buyer only, and the seller is paid on reveal or, when the
// escrow names the work to verify, on PoE acceptance. Amounts are plain here:
// shielded amounts are not implemented.
//
// Provisional, with work to verify: the seller is paid only if the accepted result
// equals the revealed one; otherwise, or if the seller misses the timeout, the
// buyer is refunded. The timeout does not apply once the seller has revealed.
// Without work to verify, an expired escrow stays locked.

import type { CommitmentScheme } from './ports.ts';
import { RuleError } from './poe.ts';
import { COMMITMENT_BYTES } from './config.ts';

export interface Work {
  programHash: string;
  encryptedInputRef: string;
}

export class SealedEscrow {
  readonly work?: Work;
  /** The PoE task that verifies the work, set when the seller commits. */
  taskId?: string;
  readonly buyer: string;
  readonly seller: string;
  readonly amount: bigint;
  readonly timeoutHeight: number;
  #scheme: CommitmentScheme;
  #state: 'locked' | 'committed' | 'revealed' | 'paid' | 'refunded' | 'expired' = 'locked';
  #commitment?: Buffer;
  #result?: Buffer;

  /** Creating the escrow is the act of locking the payment. */
  constructor(scheme: CommitmentScheme, terms: { buyer: string; seller: string; amount: bigint; timeoutHeight: number; work?: Work }) {
    if (terms.amount <= 0n) throw new RuleError('escrow amount must be positive');
    if (terms.buyer === terms.seller) throw new RuleError('buyer and seller must differ');
    this.#scheme = scheme;
    this.buyer = terms.buyer;
    this.seller = terms.seller;
    this.amount = terms.amount;
    this.timeoutHeight = terms.timeoutHeight;
    this.work = terms.work;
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
    this.#state = this.work ? 'revealed' : 'paid';
  }

  /** Apply the PoE verdict to a revealed result. */
  settle(task: { status: 'open' | 'accepted' | 'failed'; result?: Buffer }): void {
    if (this.#state !== 'revealed' || task.status === 'open') return;
    this.#state = task.status === 'accepted' && task.result!.equals(this.#result!) ? 'paid' : 'refunded';
  }

  expire(height: number): void {
    if (height <= this.timeoutHeight || (this.#state !== 'locked' && this.#state !== 'committed')) return;
    this.#state = this.work ? 'refunded' : 'expired';
  }

  resultFor(caller: string): Buffer {
    if (caller !== this.buyer || this.#state !== 'paid') throw new RuleError('result not available');
    return Buffer.from(this.#result!);
  }

  #require(caller: string, state: 'locked' | 'committed', height: number): void {
    this.expire(height);
    if (caller !== this.seller || this.#state !== state) throw new RuleError('not accepted');
  }
}
