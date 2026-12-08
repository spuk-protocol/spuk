// Test helper: the Node.js side of the channel, driven by one JSON command per line.
import { createPublicKey, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { createInterface } from 'node:readline';
import { acceptOffer, completeOffer, createOffer } from '../../backend/src/channel.ts';

// TEST ONLY combiner. The Python test has the same one.
const combiner = {
  combine({ x25519Secret, mlkemSecret, transcript }) {
    const okm = Buffer.from(hkdfSync('sha256', Buffer.concat([x25519Secret, mlkemSecret]), transcript, 'test', 64));
    return { initiatorToResponder: okm.subarray(0, 32), responderToInitiator: okm.subarray(32) };
  },
};
const bytes = (hex) => Buffer.from(hex, 'hex');
const hex = (object) => Object.fromEntries(Object.entries(object).map(([k, v]) => [k, v.toString('hex')]));
const own = generateKeyPairSync('ed25519');
const me = (peer) => ({ key: own.privateKey, peer: createPublicKey({ key: bytes(peer), type: 'spki', format: 'der' }) });
let state;
let session;
let confirm;

const commands = {
  identity() { return { key: own.publicKey.export({ type: 'spki', format: 'der' }).toString('hex') }; },
  offer() { state = createOffer(); return hex(state.offer); },
  accept({ x25519, mlkem, aead, peer }) {
    const accepted = acceptOffer({ x25519: bytes(x25519), mlkem: bytes(mlkem) }, combiner, aead, me(peer));
    confirm = accepted.confirm;
    return hex(accepted.answer);
  },
  confirm({ confirmation }) { session = confirm(bytes(confirmation)); return {}; },
  complete({ x25519, ciphertext, signature, aead, peer }) {
    const answer = { x25519: bytes(x25519), ciphertext: bytes(ciphertext), signature: bytes(signature) };
    const done = completeOffer(state, answer, combiner, aead, me(peer));
    session = done.session;
    return { confirmation: done.confirmation.toString('hex') };
  },
  seal({ data }) { return { data: session.seal(bytes(data)).toString('hex') }; },
  open({ data }) { return { data: session.open(bytes(data)).toString('hex') }; },
};

for await (const line of createInterface({ input: process.stdin })) {
  const { cmd, ...args } = JSON.parse(line);
  let reply;
  try {
    reply = commands[cmd](args);
  } catch (error) {
    reply = { error: error.message };
  }
  console.log(JSON.stringify(reply));
}
