// Agent-to-agent channel: hybrid X25519 and ML-KEM-768,
// then AEAD. All primitives come from Node's OpenSSL.
//
// Provisional: each side signs the handshake with its Ed25519 agent key and checks
// it against the peer key it already expects. A membership proof is meant to replace this
// later. Not reviewed, and the key combiner is not settled: no real data.

import {
  createCipheriv, createDecipheriv, createPublicKey, decapsulate, diffieHellman,
  encapsulate, generateKeyPairSync, sign, verify,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { KeyCombiner } from './ports.ts';

/** Both are supported; the choice between them is not settled. */
export type Aead = 'chacha20-poly1305' | 'aes-256-gcm';

export interface Offer { x25519: Buffer; mlkem: Buffer }
export interface Answer { x25519: Buffer; ciphertext: Buffer; signature: Buffer }
/** My Ed25519 private key, and the public key the other side must hold. */
export interface Identity { key: KeyObject; peer: KeyObject }
export interface OfferState { offer: Offer; x25519Key: KeyObject; mlkemKey: KeyObject }

const TAG_BYTES = 16;
const encodeKey = (key: KeyObject) => key.export({ type: 'spki', format: 'der' });

function decodeKey(der: Buffer, type: 'x25519' | 'ml-kem-768'): KeyObject {
  const key = createPublicKey({ key: der, type: 'spki', format: 'der' });
  if (key.asymmetricKeyType !== type) throw new Error(`expected a ${type} public key`);
  return key;
}

// Length-prefixed so field boundaries are unambiguous.
function prefixed(parts: Buffer[]): Buffer {
  return Buffer.concat(parts.flatMap((part) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(part.length);
    return [length, part];
  }));
}

// The combiner decides how to use it.
const transcriptOf = (offer: Offer, answer: Omit<Answer, 'signature'>) =>
  prefixed([offer.x25519, offer.mlkem, answer.x25519, answer.ciphertext]);

// The role stops one side's signature being echoed back; both identities are covered.
const signedHandshake = (role: 'initiator' | 'responder', aead: Aead, transcript: Buffer, initiator: KeyObject, responder: KeyObject) =>
  prefixed([Buffer.from(`spuk-dev-channel\n${role}`), Buffer.from(aead), transcript, encodeKey(initiator), encodeKey(responder)]);

export class Session {
  #aead: Aead;
  #sendKey: Buffer;
  #receiveKey: Buffer;
  #sent = 0n;
  #received = 0n;

  constructor(aead: Aead, sendKey: Buffer, receiveKey: Buffer) {
    if (sendKey.length !== 32 || receiveKey.length !== 32) throw new Error('keys must be 256 bits');
    if (sendKey.equals(receiveKey)) throw new Error('each direction needs its own key');
    this.#aead = aead;
    this.#sendKey = Buffer.from(sendKey);
    this.#receiveKey = Buffer.from(receiveKey);
  }

  // The nonce is a per-direction message counter, so it never repeats under a key.
  #nonce(counter: bigint): Buffer {
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(counter, 4);
    return nonce;
  }

  seal(plaintext: Buffer): Buffer {
    const cipher = createCipheriv(this.#aead as 'chacha20-poly1305', this.#sendKey, this.#nonce(this.#sent), { authTagLength: TAG_BYTES });
    const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    this.#sent += 1n;
    return body;
  }

  /** Messages must arrive in order; replayed, reordered or changed messages throw. */
  open(message: Buffer): Buffer {
    if (message.length < TAG_BYTES) throw new Error('message too short');
    const decipher = createDecipheriv(this.#aead as 'chacha20-poly1305', this.#receiveKey, this.#nonce(this.#received), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(message.subarray(message.length - TAG_BYTES));
    const plaintext = Buffer.concat([decipher.update(message.subarray(0, message.length - TAG_BYTES)), decipher.final()]);
    this.#received += 1n;
    return plaintext;
  }
}

export function createOffer(): OfferState {
  const x = generateKeyPairSync('x25519');
  const m = generateKeyPairSync('ml-kem-768');
  return { offer: { x25519: encodeKey(x.publicKey), mlkem: encodeKey(m.publicKey) }, x25519Key: x.privateKey, mlkemKey: m.privateKey };
}

/** The session is returned only once the initiator has proved who it is. */
export function acceptOffer(offer: Offer, combiner: KeyCombiner, aead: Aead, me: Identity): { answer: Answer; confirm(confirmation: Buffer): Session } {
  const x = generateKeyPairSync('x25519');
  const x25519Secret = diffieHellman({ privateKey: x.privateKey, publicKey: decodeKey(offer.x25519, 'x25519') });
  const { sharedKey, ciphertext } = encapsulate(decodeKey(offer.mlkem, 'ml-kem-768'));
  const reply = { x25519: encodeKey(x.publicKey), ciphertext };
  const transcript = transcriptOf(offer, reply);
  const keys = combiner.combine({ x25519Secret, mlkemSecret: sharedKey, transcript });
  const signed = (role: 'initiator' | 'responder') => signedHandshake(role, aead, transcript, me.peer, createPublicKey(me.key));
  return {
    answer: { ...reply, signature: sign(null, signed('responder'), me.key) },
    confirm(confirmation) {
      if (!verify(null, signed('initiator'), me.peer, confirmation)) throw new Error('the peer is not who was expected');
      return new Session(aead, keys.responderToInitiator, keys.initiatorToResponder);
    },
  };
}

/** Send the confirmation to the responder before any message. */
export function completeOffer(state: OfferState, answer: Answer, combiner: KeyCombiner, aead: Aead, me: Identity): { session: Session; confirmation: Buffer } {
  const transcript = transcriptOf(state.offer, answer);
  const signed = (role: 'initiator' | 'responder') => signedHandshake(role, aead, transcript, createPublicKey(me.key), me.peer);
  if (!verify(null, signed('responder'), me.peer, answer.signature)) throw new Error('the peer is not who was expected');
  const x25519Secret = diffieHellman({ privateKey: state.x25519Key, publicKey: decodeKey(answer.x25519, 'x25519') });
  const mlkemSecret = decapsulate(state.mlkemKey, answer.ciphertext);
  const keys = combiner.combine({ x25519Secret, mlkemSecret, transcript });
  return {
    session: new Session(aead, keys.initiatorToResponder, keys.responderToInitiator),
    confirmation: sign(null, signed('initiator'), me.key),
  };
}
