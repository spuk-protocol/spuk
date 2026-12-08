// Test helper: the Node.js side of the channel, driven by one JSON command per line.
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { createInterface } from 'node:readline';
import { acceptOffer, completeOffer, createOffer } from '../../backend/src/channel.ts';

const bytes = (hex) => Buffer.from(hex, 'hex');
const hex = (object) => Object.fromEntries(Object.entries(object).map(([k, v]) => [k, v.toString('hex')]));
const own = generateKeyPairSync('ed25519');
const me = (peer) => ({ key: own.privateKey, peer: createPublicKey({ key: bytes(peer), type: 'spki', format: 'der' }) });
let state;
let session;
let confirm;

const commands = {
  identity() { return { key: own.publicKey.export({ type: 'spki', format: 'der' }).toString('hex') }; },
  async offer() { state = await createOffer(); return hex(state.offer); },
  async accept({ key, aead, peer }) {
    const accepted = await acceptOffer({ key: bytes(key) }, aead, me(peer));
    confirm = accepted.confirm;
    return hex(accepted.answer);
  },
  confirm({ confirmation }) { session = confirm(bytes(confirmation)); return {}; },
  async complete({ sealed, signature, aead, peer }) {
    const done = await completeOffer(state, { sealed: bytes(sealed), signature: bytes(signature) }, aead, me(peer));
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
    reply = await commands[cmd](args);
  } catch (error) {
    reply = { error: error.message };
  }
  console.log(JSON.stringify(reply));
}
