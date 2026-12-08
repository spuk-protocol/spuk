// Shielded escrow with real proofs. Skipped unless SPUK_ZK_NARGO and
// SPUK_ZK_BB name the programs (SPUK_ZK_WSL: the WSL distribution that runs them).
import assert from 'node:assert/strict';
import { generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import { test } from 'node:test';
import { devCommitments } from '../src/dev-providers.ts';
import { Noir } from '../src/noir.ts';
import type { Input } from '../src/noir.ts';
import { escrowOwner, noteHasher, noteOf, nullifierOf, ownerOf } from '../src/note.ts';
import { ShieldedNotes } from '../src/notes.ts';
import { RuleError } from '../src/poe.ts';
import { acceptOffer, completeOffer, createOffer } from '../src/sdk.ts';
import type { KeyCombiner } from '../src/sdk.ts';
import { ShieldedEscrows, commitBytes } from '../src/shielded-escrow.ts';

const { SPUK_ZK_NARGO: nargo, SPUK_ZK_BB: bb, SPUK_ZK_WSL: distribution } = process.env;

// TEST ONLY combiner. The real construction is not settled.
const combiner: KeyCombiner = {
  combine({ x25519Secret, mlkemSecret, transcript }) {
    const okm = Buffer.from(hkdfSync('sha256', Buffer.concat([x25519Secret, mlkemSecret]), transcript, 'test', 64));
    return { initiatorToResponder: okm.subarray(0, 32), responderToInitiator: okm.subarray(32) };
  },
};

interface Note { value: bigint; rho: Buffer; secret: Buffer; index: number }

test('shielded escrow: paid and refunded trades with real proofs, with no public link', { skip: !nargo || !bb }, (t) => {
  const noir = new Noir(nargo!, bb!, distribution || undefined);
  t.after(() => noir.close());
  const notes = new ShieldedNotes(noteHasher, { transfer: (s, p) => noir.transfer(s, p), membership: () => false }, { depth: 16, rootHistory: 4 });
  const ledger = new ShieldedEscrows(notes, devCommitments, noir);
  const posted: Buffer[] = []; // every byte string an observer of the ledger sees from the trades

  const [buyerSecret, sellerSecret] = [randomBytes(32), randomBytes(32)];
  const [buyer, seller] = [ownerOf(buyerSecret), ownerOf(sellerSecret)];
  // DEVNET ONLY: how value enters the pool is not designed.
  const rho = randomBytes(32);
  const funds: Note = { value: 1000n, rho, secret: buyerSecret, index: notes.tree.append(noteOf(1000n, buyer, rho)) };

  /** Spend `note` into a locked note of `amount` and change for the same owner. */
  function lockProof(note: Note, amount: bigint, recipient: Buffer, change = note.value - amount) {
    const filler = { secret: randomBytes(32), rho: randomBytes(32) };
    const lockedRho = randomBytes(32);
    const changeRho = randomBytes(32);
    const owner = ownerOf(note.secret);
    const root = notes.tree.root();
    const nullifiers = [nullifierOf(note.secret, note.rho), nullifierOf(filler.secret, filler.rho)];
    const commitments = [noteOf(amount, escrowOwner(owner, recipient), lockedRho), noteOf(change, owner, changeRho)];
    const position = (index: number) => Array.from({ length: 16 }, (_, d) => Boolean((index >> d) & 1));
    const empty = Array.from({ length: 16 }, () => Buffer.alloc(32));
    const proof = noir.prove('transfer', {
      root, nullifiers, commitments,
      secret: [note.secret, filler.secret], value_in: [note.value, 0n], rho_in: [note.rho, filler.rho],
      bits: [position(note.index), position(0)], path: [notes.tree.path(note.index), empty],
      value_out: [amount, change], owner_out: [escrowOwner(owner, recipient), owner], rho_out: [lockedRho, changeRho],
    } satisfies Record<string, Input>);
    return { transfer: { root, nullifiers, commitments, proof }, lockedRho, changeRho };
  }

  const settleProof = (value: bigint, payer: Buffer, payee: Buffer, lockedRho: Buffer, secret: Buffer, refund: boolean) => {
    const rhoOut = randomBytes(32);
    const out = noteOf(value, refund ? payer : payee, rhoOut);
    const locked = noteOf(value, escrowOwner(payer, payee), lockedRho);
    const proof = noir.prove('settle', { locked, out, refund, value, buyer: payer, seller: payee, rho_locked: lockedRho, secret, rho_out: rhoOut });
    return { out, proof, rho: rhoOut };
  };

  // Channel with one-time keys; the task, the price and the note opening travel on it.
  const [b, s] = [1, 2].map(() => generateKeyPairSync('ed25519'));
  const offer = createOffer();
  const accepted = acceptOffer(offer.offer, combiner, 'chacha20-poly1305', { key: s.privateKey, peer: b.publicKey });
  const buyerSide = completeOffer(offer, accepted.answer, combiner, 'chacha20-poly1305', { key: b.privateKey, peer: s.publicKey });
  const sellerSide = accepted.confirm(buyerSide.confirmation);
  const sellerKey = s.publicKey.export({ type: 'spki', format: 'der' });

  // Money cannot be made, and a note of someone else cannot be spent.
  assert.throws(() => lockProof(funds, 30n, seller, 971n), /value is not conserved/);
  assert.throws(() => lockProof({ ...funds, secret: sellerSecret }, 30n, seller), /input note is not in the tree/);

  const first = lockProof(funds, 30n, seller);
  const bad = Buffer.from(first.transfer.proof);
  bad[100] ^= 1;
  assert.throws(() => ledger.open({ ...first.transfer, proof: bad }, sellerKey, 50, 1), RuleError);
  const id = ledger.open(first.transfer, sellerKey, 50, 1);
  assert.throws(() => ledger.open(first.transfer, sellerKey, 50, 1), RuleError); // double spend

  // The seller checks that the payment is really locked before doing the work.
  const sent = sellerSide.open(buyerSide.session.seal(first.lockedRho));
  assert.ok(ledger.view(id).locked.equals(noteOf(30n, escrowOwner(buyer, seller), sent)));

  // No payment before the reveal, and the result exists only once payment is locked.
  const claim = settleProof(30n, buyer, seller, sent, sellerSecret, false);
  assert.throws(() => settleProof(30n, buyer, seller, sent, buyerSecret, false), /not the recipient/); // the buyer cannot claim
  // A proof holds only for the statement it was made for.
  const statement = { locked: ledger.view(id).locked, out: claim.out, refund: false };
  assert.equal(noir.settle(statement, claim.proof), true);
  assert.equal(noir.settle({ ...statement, refund: true }, claim.proof), false);
  assert.equal(noir.settle({ ...statement, out: randomBytes(32) }, claim.proof), false);
  assert.equal(noir.settle({ ...statement, locked: randomBytes(32) }, claim.proof), false);
  assert.throws(() => ledger.claim(id, claim.out, claim.proof), RuleError);
  const answer = Buffer.from('the private result');
  const sealed = sellerSide.seal(answer);
  const salt = randomBytes(32);
  const commitment = devCommitments.seller(sealed, salt);
  assert.throws(() => ledger.commit(id, commitment, sign(null, commitBytes(id, commitment), b.privateKey), 2), RuleError);
  ledger.commit(id, commitment, sign(null, commitBytes(id, commitment), s.privateKey), 2);
  assert.throws(() => ledger.claim(id, claim.out, claim.proof), RuleError);
  ledger.reveal(id, sealed, salt, 3);
  assert.ok(buyerSide.session.open(ledger.view(id).result!).equals(answer));
  assert.throws(() => ledger.refund(id, claim.out, claim.proof, 99), RuleError); // revealed work is not refunded
  const received = ledger.claim(id, claim.out, claim.proof);
  assert.equal(ledger.view(id).state, 'paid');

  // The seller really owns the payment: it can be spent, here into a trade that is refunded.
  const earned: Note = { value: 30n, rho: claim.rho, secret: sellerSecret, index: received };
  const other = ownerOf(randomBytes(32));
  const second = lockProof(earned, 30n, other);
  const refundKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' });
  const id2 = ledger.open(second.transfer, refundKey, 10, 4);
  const refund = settleProof(30n, seller, other, second.lockedRho, sellerSecret, true);
  assert.throws(() => ledger.refund(id2, refund.out, refund.proof, 10), RuleError); // not before the timeout
  ledger.refund(id2, refund.out, refund.proof, 11);
  assert.equal(ledger.view(id2).state, 'refunded');

  // Nothing on the ledger names a party or the work, and the two trades share no value.
  const trade = (x: typeof first.transfer, escrow: string, out: Buffer) =>
    [...x.nullifiers, ...x.commitments, out, ...[ledger.view(escrow).commitment].filter((c) => c !== undefined)];
  const one = trade(first.transfer, id, claim.out);
  const two = trade(second.transfer, id2, refund.out);
  posted.push(...one, ...two, ledger.view(id).result!, sellerKey, refundKey);
  for (const secret of [buyer, seller, buyerSecret, sellerSecret, answer]) {
    assert.ok(!posted.some((value) => value.includes(secret)));
  }
  const seen = new Set(one.map((v) => v.toString('hex')));
  assert.ok(two.every((v) => !seen.has(v.toString('hex'))));
});
