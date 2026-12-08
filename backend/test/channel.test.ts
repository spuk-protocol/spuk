import assert from 'node:assert/strict';
import { generateKeyPairSync, hkdfSync } from 'node:crypto';
import { test } from 'node:test';
import { acceptOffer, completeOffer, createOffer } from '../src/channel.ts';
import type { Aead } from '../src/channel.ts';
import type { KeyCombiner } from '../src/ports.ts';

// TEST ONLY combiner. The real construction is not settled.
const combiner: KeyCombiner = {
  combine({ x25519Secret, mlkemSecret, transcript }) {
    const okm = Buffer.from(hkdfSync('sha256', Buffer.concat([x25519Secret, mlkemSecret]), transcript, 'test', 64));
    return { initiatorToResponder: okm.subarray(0, 32), responderToInitiator: okm.subarray(32) };
  },
};

const [a, b, m] = [1, 2, 3].map(() => generateKeyPairSync('ed25519'));
const asAlice = { key: a.privateKey, peer: b.publicKey };
const asBob = { key: b.privateKey, peer: a.publicKey };

function connect(aead: Aead) {
  const state = createOffer();
  const { answer, confirm } = acceptOffer(state.offer, combiner, aead, asBob);
  const { session: alice, confirmation } = completeOffer(state, answer, combiner, aead, asAlice);
  return { alice, bob: confirm(confirmation), state, answer };
}

for (const aead of ['chacha20-poly1305', 'aes-256-gcm'] as const) {
  test(`${aead}: both directions work; changed and replayed messages fail`, () => {
    const { alice, bob } = connect(aead);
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

test('a changed ML-KEM ciphertext or a wrong key type does not give a working channel', () => {
  const { state, answer } = connect('aes-256-gcm');
  const ciphertext = Buffer.from(answer.ciphertext);
  ciphertext[0] ^= 1;
  assert.throws(() => completeOffer(state, { ...answer, ciphertext }, combiner, 'aes-256-gcm', asAlice), /expected/);
  assert.throws(() => acceptOffer({ x25519: state.offer.mlkem, mlkem: state.offer.mlkem }, combiner, 'aes-256-gcm', asBob));
});

test('an impostor on either side is refused', () => {
  const state = createOffer();
  // Mallory answers in Bob's place.
  const fake = acceptOffer(state.offer, combiner, 'aes-256-gcm', { key: m.privateKey, peer: a.publicKey });
  assert.throws(() => completeOffer(state, fake.answer, combiner, 'aes-256-gcm', asAlice), /expected/);
  // Mallory cannot take Alice's place: Bob's answer is bound to Alice's key.
  const real = acceptOffer(state.offer, combiner, 'aes-256-gcm', asBob);
  assert.throws(() => completeOffer(state, real.answer, combiner, 'aes-256-gcm', { key: m.privateKey, peer: b.publicKey }), /expected/);
  // Neither Bob's own signature nor Alice's confirmation of another handshake is accepted.
  assert.throws(() => real.confirm(real.answer.signature), /expected/);
  const earlier = acceptOffer(state.offer, combiner, 'aes-256-gcm', asBob);
  const { confirmation } = completeOffer(state, earlier.answer, combiner, 'aes-256-gcm', asAlice);
  assert.throws(() => real.confirm(confirmation), /expected/);
  // The two sides must have agreed the same cipher.
  assert.throws(() => completeOffer(state, real.answer, combiner, 'chacha20-poly1305', asAlice), /expected/);
});
