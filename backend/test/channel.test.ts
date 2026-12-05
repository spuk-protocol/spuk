import assert from 'node:assert/strict';
import { hkdfSync } from 'node:crypto';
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

function connect(aead: Aead) {
  const state = createOffer();
  const { answer, session: bob } = acceptOffer(state.offer, combiner, aead);
  return { alice: completeOffer(state, answer, combiner, aead), bob, state, answer };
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
  const { bob, state, answer } = connect('aes-256-gcm');
  const ciphertext = Buffer.from(answer.ciphertext);
  ciphertext[0] ^= 1;
  const mallory = completeOffer(state, { ...answer, ciphertext }, combiner, 'aes-256-gcm');
  assert.throws(() => bob.open(mallory.seal(Buffer.from('x'))));
  assert.throws(() => acceptOffer({ x25519: state.offer.mlkem, mlkem: state.offer.mlkem }, combiner, 'aes-256-gcm'));
});
