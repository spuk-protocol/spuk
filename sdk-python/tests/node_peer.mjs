// Test helper: the Node.js side of the channel, driven by one JSON command per line.
import { hkdfSync } from 'node:crypto';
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
let state;
let session;

const commands = {
  offer() { state = createOffer(); return hex(state.offer); },
  accept({ x25519, mlkem, aead }) {
    const accepted = acceptOffer({ x25519: bytes(x25519), mlkem: bytes(mlkem) }, combiner, aead);
    session = accepted.session;
    return hex(accepted.answer);
  },
  complete({ x25519, ciphertext, aead }) {
    session = completeOffer(state, { x25519: bytes(x25519), ciphertext: bytes(ciphertext) }, combiner, aead);
    return {};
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
