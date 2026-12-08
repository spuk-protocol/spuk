// Shielded escrow with real proofs. Skipped unless SPUK_ZK_NARGO and
// SPUK_ZK_BB name the programs (SPUK_ZK_WSL: the WSL distribution that runs them).
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApi } from '../src/api.ts';
import { devCommitments, devSelector } from '../src/dev-providers.ts';
import { DevState } from '../src/dev-state.ts';
import { Noir } from '../src/noir.ts';
import type { Input } from '../src/noir.ts';
import { escrowOwner, noteHasher, noteOf, nullifierOf, ownerOf } from '../src/note.ts';
import { ShieldedNotes } from '../src/notes.ts';
import { RuleError } from '../src/poe.ts';
import { ShieldedWallet, SpukClient, WalletFile, acceptOffer, completeOffer, createOffer } from '../src/sdk.ts';
import { ShieldedEscrows, commitBytes, escrowTerms } from '../src/shielded-escrow.ts';

const { SPUK_ZK_NARGO: nargo, SPUK_ZK_BB: bb, SPUK_ZK_WSL: distribution } = process.env;

interface Note { value: bigint; rho: Buffer; secret: Buffer; index: number }

test('shielded escrow: paid and refunded trades with real proofs, with no public link', { skip: !nargo || !bb }, async (t) => {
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
  async function lockProof(note: Note, amount: bigint, recipient: Buffer, key: Buffer, timeout: number, change = note.value - amount) {
    const filler = { secret: randomBytes(32), rho: randomBytes(32) };
    const lockedRho = randomBytes(32);
    const changeRho = randomBytes(32);
    const owner = ownerOf(note.secret);
    const root = notes.tree.root();
    const nullifiers = [nullifierOf(note.secret, note.rho), nullifierOf(filler.secret, filler.rho)];
    const commitments = [noteOf(amount, escrowOwner(owner, recipient), lockedRho), noteOf(change, owner, changeRho)];
    const position = (index: number) => Array.from({ length: 16 }, (_, d) => Boolean((index >> d) & 1));
    const empty = Array.from({ length: 16 }, () => Buffer.alloc(32));
    const proof = await noir.prove('transfer', {
      root, nullifiers, commitments, context: escrowTerms(key, timeout),
      secret: [note.secret, filler.secret], value_in: [note.value, 0n], rho_in: [note.rho, filler.rho],
      bits: [position(note.index), position(0)], path: [notes.tree.path(note.index), empty],
      value_out: [amount, change], owner_out: [escrowOwner(owner, recipient), owner], rho_out: [lockedRho, changeRho],
    } satisfies Record<string, Input>);
    return { transfer: { root, nullifiers, commitments, proof }, lockedRho, changeRho };
  }

  const settleProof = async (value: bigint, payer: Buffer, payee: Buffer, lockedRho: Buffer, secret: Buffer, refund: boolean) => {
    const rhoOut = randomBytes(32);
    const out = noteOf(value, refund ? payer : payee, rhoOut);
    const locked = noteOf(value, escrowOwner(payer, payee), lockedRho);
    const proof = await noir.prove('settle', { locked, out, refund, value, buyer: payer, seller: payee, rho_locked: lockedRho, secret, rho_out: rhoOut });
    return { out, proof, rho: rhoOut };
  };

  // Channel with one-time keys; the task, the price and the note opening travel on it.
  const [b, s] = [1, 2].map(() => generateKeyPairSync('ed25519'));
  const offer = await createOffer();
  const accepted = await acceptOffer(offer.offer, 'chacha20-poly1305', { key: s.privateKey, peer: b.publicKey });
  const buyerSide = await completeOffer(offer, accepted.answer, 'chacha20-poly1305', { key: b.privateKey, peer: s.publicKey });
  const sellerSide = accepted.confirm(buyerSide.confirmation);
  const sellerKey = s.publicKey.export({ type: 'spki', format: 'der' });

  // Money cannot be made, and a note of someone else cannot be spent.
  await assert.rejects(lockProof(funds, 30n, seller, sellerKey, 50, 971n), /value is not conserved/);
  await assert.rejects(lockProof({ ...funds, secret: sellerSecret }, 30n, seller, sellerKey, 50), /input note is not in the tree/);

  const first = await lockProof(funds, 30n, seller, sellerKey, 50);
  const bad = Buffer.from(first.transfer.proof);
  bad[100] ^= 1;
  assert.throws(() => ledger.open({ ...first.transfer, proof: bad }, sellerKey, 50, 1), RuleError);
  // A copied proof is useless with another seller key or timeout.
  const thief = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' });
  assert.throws(() => ledger.open(first.transfer, thief, 50, 1), /invalid proof/);
  assert.throws(() => ledger.open(first.transfer, sellerKey, 5000, 1), /invalid proof/);
  const id = ledger.open(first.transfer, sellerKey, 50, 1);
  assert.throws(() => ledger.open(first.transfer, sellerKey, 50, 1), RuleError); // double spend

  // The seller checks that the payment is really locked before doing the work.
  const sent = sellerSide.open(buyerSide.session.seal(first.lockedRho));
  assert.ok(ledger.view(id).locked.equals(noteOf(30n, escrowOwner(buyer, seller), sent)));

  // No payment before the reveal, and the result exists only once payment is locked.
  const claim = await settleProof(30n, buyer, seller, sent, sellerSecret, false);
  await assert.rejects(settleProof(30n, buyer, seller, sent, buyerSecret, false), /not the recipient/); // the buyer cannot claim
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
  const refundKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' });
  const second = await lockProof(earned, 30n, other, refundKey, 10);
  const id2 = ledger.open(second.transfer, refundKey, 10, 4);
  const refund = await settleProof(30n, seller, other, second.lockedRho, sellerSecret, true);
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

test('shielded escrow over the API: two wallets trade, and the state survives a restart', { skip: !nargo || !bb }, async (t) => {
  const noir = new Noir(nargo!, bb!, distribution || undefined);
  const folder = mkdtempSync(join(tmpdir(), 'spuk-shielded-'));
  const config = {
    scheme: devCommitments, selector: devSelector, windows: { commitWindowBlocks: 5, revealWindowBlocks: 5, challengeWindowBlocks: 5 },
    validators: Array.from({ length: 35 }, (_, i) => `v${i + 1}`), shielded: { verifier: noir, options: { depth: 16, rootHistory: 4 } },
  };
  const persistence = { path: join(folder, 'dev.state'), key: randomBytes(32) };
  const state = new DevState(config, persistence);
  const server = createApi(state, new Map());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    noir.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const client = new SpukClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const walletKey = randomBytes(32);
  const open = (name: string, using = client) =>
    new ShieldedWallet(using, noir, devCommitments, new WalletFile(join(folder, name), walletKey));
  let [buyer, seller] = ['buyer', 'seller'].map((name) => open(name));
  const sellerKeys = generateKeyPairSync('ed25519');

  const { locked, change } = await buyer.lock(await buyer.mint(100n), 40n, seller.owner, sellerKeys.publicKey, 50);
  const check = (opening = locked, key = sellerKeys.publicKey, blocks = 10) => seller.check(opening, key, blocks);
  await assert.rejects(check({ ...locked, value: 41n }), /not locked/);
  await assert.rejects(check(locked, generateKeyPairSync('ed25519').publicKey), /not locked/); // the buyer named another key
  await assert.rejects(check(locked, sellerKeys.publicKey, 51), /too close/);
  await check();
  const result = Buffer.from('ciphertext stands here');
  const salt = await seller.commit(locked.id, result, sellerKeys.privateKey);
  await assert.rejects(seller.claim(locked), /not accepted/); // not revealed yet
  await seller.reveal(locked.id, result, salt);
  // A restarted agent has the same identity and still knows the escrow.
  const owner = seller.owner;
  seller = open('seller');
  assert.ok(seller.owner.equals(owner));
  const [known] = await seller.escrows();
  const earned = await seller.claim(known);
  seller = open('seller');
  assert.deepEqual(await seller.notes(), [earned]);
  buyer = open('buyer');
  assert.deepEqual(await buyer.notes(), [change]); // the spent note is not offered again
  assert.throws(() => new ShieldedWallet(client, noir, devCommitments, new WalletFile(join(folder, 'buyer'), randomBytes(32))), /key is wrong/);

  // Both the payment and the change can be spent; the second trade is refunded.
  const second = await seller.lock(earned, 40n, buyer.owner, sellerKeys.publicKey, 2);
  await client.request('/dev/advance', { blocks: 3 });
  await seller.refund(second.locked);
  // The answer is lost after the ledger accepted the escrow: nothing is lost with it.
  const lossy = new SpukClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const send = lossy.request.bind(lossy);
  lossy.request = async <T>(path: string, body?: object): Promise<T> => {
    const answer = await send<T>(path, body);
    if (path === '/shielded/escrows') throw new Error('connection lost');
    return answer;
  };
  await assert.rejects(open('buyer', lossy).lock(change, 25n, seller.owner, sellerKeys.publicKey, 50), /connection lost/);
  buyer = open('buyer');
  assert.deepEqual((await buyer.escrows()).map((e) => [e.id, e.value]), [['escrow-1', 40n], ['escrow-3', 25n]]);
  assert.ok((await buyer.notes()).some((n) => n.value === 35n));

  // A malformed key is refused as a rule, not as a server fault.
  await assert.rejects(client.request('/shielded/escrows', {
    root: '00', nullifiers: ['00', '01'], commitments: ['02', '03'], proof: '00', sellerKey: '00', timeoutHeight: 99,
  }), (e: unknown) => (e as { status: number }).status === 409);

  const restored = new DevState(config, persistence);
  assert.equal(restored.shielded!.view(locked.id).state, 'paid');
  assert.equal(restored.shielded!.view(second.locked.id).state, 'refunded');
  assert.ok(restored.shielded!.notes.tree.root().equals(state.shielded!.notes.tree.root()));
});
