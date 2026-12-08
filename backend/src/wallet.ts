// An agent's side of the shielded escrow. It keeps the spend secret, builds proofs
// locally and sends the ledger only public values. Development only.
// With a wallet file, every opening is on disk before the request that creates its
// note, so a crash cannot lose money. Without one, a restart loses everything.

import { randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { MerkleTree } from './merkle.ts';
import type { Noir } from './noir.ts';
import { escrowOwner, noteHasher, noteOf, nullifierOf, ownerOf } from './note.ts';
import type { CommitmentScheme } from './ports.ts';
import type { SpukClient } from './sdk.ts';
import { commitBytes, escrowTerms } from './shielded-escrow.ts';
import type { LockedNote, Note, WalletData, WalletFile } from './wallet-file.ts';

export type { LockedNote, Note } from './wallet-file.ts';

const DEPTH = 16; // fixed by the transfer circuit

const route = (id: string, action = '') => `/shielded/escrows/${encodeURIComponent(id)}${action}`;

export class ShieldedWallet {
  readonly owner: Buffer;
  #client: SpukClient;
  #prover: Noir;
  #scheme: CommitmentScheme;
  #data: WalletData;
  #file?: WalletFile;

  constructor(client: SpukClient, prover: Noir, scheme: CommitmentScheme, file?: WalletFile) {
    this.#client = client;
    this.#prover = prover;
    this.#scheme = scheme;
    this.#file = file;
    const stored = file?.load();
    this.#data = stored ?? { secret: randomBytes(32), notes: [], escrows: [] };
    if (!stored) this.#save();
    this.owner = ownerOf(this.#data.secret);
  }

  /** Notes that are on the ledger and not known to be spent. */
  async notes(): Promise<Note[]> {
    const leaves = new Set(await this.#leaves());
    return this.#data.notes
      .filter((n) => !n.spent && n.value > 0n && leaves.has(noteOf(n.value, this.owner, n.rho).toString('hex')))
      .map(({ value, rho }) => ({ value, rho }));
  }

  /** Escrows this wallet opened or accepted. */
  async escrows(): Promise<LockedNote[]> {
    // An answer can be lost after the ledger accepted an escrow: find its id again.
    const lost = this.#data.escrows.filter((e) => !e.id);
    // shortcut: asks for one escrow after another; use a lookup by commitment on a busy ledger.
    for (let i = 1; lost.some((e) => !e.id); i++) {
      const view = await this.view(`escrow-${i}`).catch((error: { status?: number }) => {
        if (error.status === 409) return undefined; // past the last escrow
        throw error;
      });
      if (!view) break;
      const found = lost.find((e) => noteOf(e.value, escrowOwner(e.buyer, e.seller), e.rho).toString('hex') === view.locked);
      if (found) {
        found.id = `escrow-${i}`;
        this.#save();
      }
    }
    return this.#data.escrows.filter((e) => e.id).map((e) => ({ ...e }));
  }

  /** DEVELOPMENT ONLY: creates value from nothing. */
  async mint(value: bigint): Promise<Note> {
    const rho = randomBytes(32);
    this.#keep({ value, rho });
    await this.#client.request('/dev/mint', { commitment: noteOf(value, this.owner, rho).toString('hex') });
    return { value, rho };
  }

  /** Lock `amount` out of `note` for a seller; the rest comes back as change. */
  async lock(note: Note, amount: bigint, seller: Buffer, sellerKey: KeyObject, timeoutHeight: number): Promise<{ locked: LockedNote; change: Note }> {
    if (amount <= 0n || amount > note.value) throw new Error('the note does not cover the amount');
    const leaves = await this.#leaves();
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
      nullifiers: [nullifierOf(this.#data.secret, note.rho), nullifierOf(filler.secret, filler.rho)],
      commitments: [noteOf(amount, owners[0], locked.rho), noteOf(change.value, owners[1], change.rho)],
    };
    const sellerKeyBytes = sellerKey.export({ type: 'spki', format: 'der' });
    const bits = (i: number) => Array.from({ length: DEPTH }, (_, d) => Boolean((i >> d) & 1));
    const proof = await this.#prover.prove('transfer', {
      ...statement,
      context: escrowTerms(sellerKeyBytes, timeoutHeight),
      secret: [this.#data.secret, filler.secret], value_in: [note.value, 0n], rho_in: [note.rho, filler.rho],
      bits: [bits(index), bits(0)], path: [tree.path(index), Array.from({ length: DEPTH }, () => Buffer.alloc(32))],
      value_out: [amount, change.value], owner_out: owners, rho_out: [locked.rho, change.rho],
    });
    const record = { ...locked, id: '' };
    this.#data.escrows.push(record);
    this.#keep(change);
    const { id } = await this.#client.request<{ id: string }>('/shielded/escrows', {
      root: statement.root.toString('hex'), proof: proof.toString('hex'), timeoutHeight,
      nullifiers: statement.nullifiers.map((v) => v.toString('hex')),
      commitments: statement.commitments.map((v) => v.toString('hex')),
      sellerKey: sellerKeyBytes.toString('hex'),
    });
    record.id = id;
    for (const n of this.#data.notes) if (n.rho.equals(note.rho)) n.spent = true;
    this.#save();
    return { locked: { ...record }, change };
  }

  view(id: string) {
    return this.#client.request<{ state: string; timeoutHeight: number; locked: string; sellerKey: string; commitment?: string; result?: string }>(route(id));
  }

  /**
   * The seller calls this before doing any work. `blocks` is the time it needs: a
   * reveal sent after the timeout is refused although everyone has then seen it.
   */
  async check(locked: LockedNote, sellerKey: KeyObject, blocks: number): Promise<void> {
    const expected = noteOf(locked.value, escrowOwner(locked.buyer, locked.seller), locked.rho).toString('hex');
    const view = await this.view(locked.id);
    if (!locked.seller.equals(this.owner) || view.locked !== expected || view.state !== 'locked'
      || view.sellerKey !== sellerKey.export({ type: 'spki', format: 'der' }).toString('hex')) {
      throw new Error('the payment is not locked for this wallet');
    }
    if (view.timeoutHeight - await this.#client.height() < blocks) throw new Error('the timeout is too close');
    this.#data.escrows.push({ ...locked });
    this.#save();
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
    this.#keep(note);
    const proof = await this.#prover.prove('settle', {
      locked: noteOf(value, escrowOwner(buyer, seller), locked.rho), out, refund,
      value, buyer, seller, rho_locked: locked.rho, secret: this.#data.secret, rho_out: note.rho,
    });
    await this.#client.request(route(locked.id, refund ? '/refund' : '/claim'), { out: out.toString('hex'), proof: proof.toString('hex') });
    return note;
  }

  async #leaves(): Promise<string[]> {
    return (await this.#client.request<{ commitments: string[] }>('/shielded/notes')).commitments;
  }

  /** Written before the ledger can create the note. */
  #keep(note: Note): void {
    this.#data.notes.push({ ...note, spent: false });
    this.#save();
  }

  #save(): void {
    this.#file?.save(this.#data);
  }
}
