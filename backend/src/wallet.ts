// An agent's side of the shielded escrow. It keeps the spend secret, builds proofs
// locally and sends the ledger only public values. Development only.
// shortcut: notes and openings are held by the caller in memory; store them
// encrypted before any value matters, because losing one loses the money.

import { randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { MerkleTree } from './merkle.ts';
import type { Noir } from './noir.ts';
import { escrowOwner, noteHasher, noteOf, nullifierOf, ownerOf } from './note.ts';
import type { CommitmentScheme } from './ports.ts';
import type { SpukClient } from './sdk.ts';
import { commitBytes } from './shielded-escrow.ts';

const DEPTH = 16; // fixed by the transfer circuit

export interface Note { value: bigint; rho: Buffer }
/** Opening of a locked note. The buyer sends it to the seller off the ledger. */
export interface LockedNote extends Note { id: string; buyer: Buffer; seller: Buffer }

const route = (id: string, action = '') => `/shielded/escrows/${encodeURIComponent(id)}${action}`;

export class ShieldedWallet {
  readonly owner: Buffer;
  #client: SpukClient;
  #prover: Noir;
  #scheme: CommitmentScheme;
  #secret: Buffer;

  constructor(client: SpukClient, prover: Noir, scheme: CommitmentScheme, secret = randomBytes(32)) {
    this.#client = client;
    this.#prover = prover;
    this.#scheme = scheme;
    this.#secret = Buffer.from(secret);
    this.owner = ownerOf(this.#secret);
  }

  /** DEVELOPMENT ONLY: creates value from nothing. */
  async mint(value: bigint): Promise<Note> {
    const rho = randomBytes(32);
    await this.#client.request('/dev/mint', { commitment: noteOf(value, this.owner, rho).toString('hex') });
    return { value, rho };
  }

  /** Lock `amount` out of `note` for a seller; the rest comes back as change. */
  async lock(note: Note, amount: bigint, seller: Buffer, sellerKey: KeyObject, timeoutHeight: number): Promise<{ locked: LockedNote; change: Note }> {
    if (amount <= 0n || amount > note.value) throw new Error('the note does not cover the amount');
    const { commitments: leaves } = await this.#client.request<{ commitments: string[] }>('/shielded/notes');
    const index = leaves.indexOf(noteOf(note.value, this.owner, note.rho).toString('hex'));
    if (index < 0) throw new Error('the note is not on the ledger');
    const tree = new MerkleTree(noteHasher, DEPTH);
    for (const leaf of leaves) tree.append(Buffer.from(leaf, 'hex'));

    const filler = { secret: randomBytes(32), rho: randomBytes(32) };
    const locked = { value: amount, rho: randomBytes(32), buyer: this.owner, seller: Buffer.from(seller) };
    const change = { value: note.value - amount, rho: randomBytes(32) };
    const owners = [escrowOwner(this.owner, seller), this.owner];
    const statement = {
      root: tree.root(),
      nullifiers: [nullifierOf(this.#secret, note.rho), nullifierOf(filler.secret, filler.rho)],
      commitments: [noteOf(amount, owners[0], locked.rho), noteOf(change.value, owners[1], change.rho)],
    };
    const bits = (i: number) => Array.from({ length: DEPTH }, (_, d) => Boolean((i >> d) & 1));
    const proof = this.#prover.prove('transfer', {
      ...statement,
      secret: [this.#secret, filler.secret], value_in: [note.value, 0n], rho_in: [note.rho, filler.rho],
      bits: [bits(index), bits(0)], path: [tree.path(index), Array.from({ length: DEPTH }, () => Buffer.alloc(32))],
      value_out: [amount, change.value], owner_out: owners, rho_out: [locked.rho, change.rho],
    });
    const { id } = await this.#client.request<{ id: string }>('/shielded/escrows', {
      root: statement.root.toString('hex'), proof: proof.toString('hex'), timeoutHeight,
      nullifiers: statement.nullifiers.map((v) => v.toString('hex')),
      commitments: statement.commitments.map((v) => v.toString('hex')),
      sellerKey: sellerKey.export({ type: 'spki', format: 'der' }).toString('hex'),
    });
    return { locked: { ...locked, id }, change };
  }

  view(id: string) {
    return this.#client.request<{ state: string; timeoutHeight: number; locked: string; commitment?: string; result?: string }>(route(id));
  }

  /** The seller calls this before doing any work. */
  async check(locked: LockedNote): Promise<void> {
    const expected = noteOf(locked.value, escrowOwner(locked.buyer, locked.seller), locked.rho).toString('hex');
    const view = await this.view(locked.id);
    if (!locked.seller.equals(this.owner) || view.locked !== expected || view.state !== 'locked') {
      throw new Error('the payment is not locked for this wallet');
    }
  }

  /** Send ciphertext as the result: the ledger shows it to everyone. Returns the salt. */
  async commit(id: string, result: Buffer, sellerKey: KeyObject): Promise<Buffer> {
    const salt = randomBytes(32);
    const commitment = this.#scheme.seller(result, salt);
    await this.#client.request(route(id, '/commit'), {
      commitment: commitment.toString('hex'), signature: sign(null, commitBytes(id, commitment), sellerKey).toString('hex'),
    });
    return salt;
  }

  async reveal(id: string, result: Buffer, salt: Buffer): Promise<void> {
    await this.#client.request(route(id, '/reveal'), { result: result.toString('hex'), salt: salt.toString('hex') });
  }

  claim(locked: LockedNote): Promise<Note> {
    return this.#settle(locked, false);
  }

  refund(locked: LockedNote): Promise<Note> {
    return this.#settle(locked, true);
  }

  async #settle(locked: LockedNote, refund: boolean): Promise<Note> {
    const { value, buyer, seller } = locked;
    const note = { value, rho: randomBytes(32) };
    const out = noteOf(value, this.owner, note.rho);
    const proof = this.#prover.prove('settle', {
      locked: noteOf(value, escrowOwner(buyer, seller), locked.rho), out, refund,
      value, buyer, seller, rho_locked: locked.rho, secret: this.#secret, rho_out: note.rho,
    });
    await this.#client.request(route(locked.id, refund ? '/refund' : '/claim'), { out: out.toString('hex'), proof: proof.toString('hex') });
    return note;
  }
}
