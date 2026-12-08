import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { acceptOffer, completeOffer, createOffer } from '../src/channel.ts';
import type { Aead } from '../src/channel.ts';

const [a, b, m] = [1, 2, 3].map(() => generateKeyPairSync('ed25519'));
const asAlice = { key: a.privateKey, peer: b.publicKey };
const asBob = { key: b.privateKey, peer: a.publicKey };

async function connect(aead: Aead) {
  const state = await createOffer();
  const { answer, confirm } = await acceptOffer(state.offer, aead, asBob);
  const { session: alice, confirmation } = await completeOffer(state, answer, aead, asAlice);
  return { alice, bob: confirm(confirmation), state, answer };
}

for (const aead of ['chacha20-poly1305', 'aes-256-gcm'] as const) {
  test(`${aead}: both directions work; changed and replayed messages fail`, async () => {
    const { alice, bob } = await connect(aead);
    const one = alice.seal(Buffer.from('terms'));
    const changed = Buffer.from(one);
    changed[0] ^= 1;
    assert.throws(() => bob.open(changed));
    assert.equal(bob.open(one).toString(), 'terms');
    assert.throws(() => bob.open(one)); // replay
    assert.equal(alice.open(bob.seal(Buffer.from('ok'))).toString(), 'ok');
    assert.ok(!alice.seal(Buffer.from('terms')).equals(one));
  });
}

test('a changed sealed key or a malformed public key does not give a channel', async () => {
  const { state, answer } = await connect('aes-256-gcm');
  const sealed = Buffer.from(answer.sealed);
  sealed[0] ^= 1;
  await assert.rejects(completeOffer(state, { ...answer, sealed }, 'aes-256-gcm', asAlice), /expected/);
  assert.equal(state.offer.key.length, 1216); // ML-KEM-768 and X25519 together
  await assert.rejects(acceptOffer({ key: state.offer.key.subarray(1) }, 'aes-256-gcm', asBob));
});

test('an impostor on either side is refused', async () => {
  const state = await createOffer();
  // Mallory answers in Bob's place.
  const fake = await acceptOffer(state.offer, 'aes-256-gcm', { key: m.privateKey, peer: a.publicKey });
  await assert.rejects(completeOffer(state, fake.answer, 'aes-256-gcm', asAlice), /expected/);
  // Mallory cannot take Alice's place: Bob's answer is bound to Alice's key.
  const real = await acceptOffer(state.offer, 'aes-256-gcm', asBob);
  await assert.rejects(completeOffer(state, real.answer, 'aes-256-gcm', { key: m.privateKey, peer: b.publicKey }), /expected/);
  // Neither Bob's own signature nor Alice's confirmation of another handshake is accepted.
  assert.throws(() => real.confirm(real.answer.signature), /expected/);
  const earlier = await acceptOffer(state.offer, 'aes-256-gcm', asBob);
  const { confirmation } = await completeOffer(state, earlier.answer, 'aes-256-gcm', asAlice);
  assert.throws(() => real.confirm(confirmation), /expected/);
  // The two sides must have agreed the same cipher.
  await assert.rejects(completeOffer(state, real.answer, 'chacha20-poly1305', asAlice), /expected/);
});
