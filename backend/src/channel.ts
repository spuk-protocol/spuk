// Agent-to-agent channel: hybrid X25519 and ML-KEM-768,
// then AEAD. All primitives come from Node's OpenSSL.
//
// WARNING: peers are NOT authenticated, so an active attacker can
// sit in the middle. Do not use this with real data.

import {
  createCipheriv, createDecipheriv, createPublicKey, decapsulate, diffieHellman,
  encapsulate, generateKeyPairSync,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { KeyCombiner } from './ports.ts';

/** Both are supported; the choice between them is not settled. */
export type Aead = 'chacha20-poly1305' | 'aes-256-gcm';

export interface Offer { x25519: Buffer; mlkem: Buffer }
export interface Answer { x25519: Buffer; ciphertext: Buffer }
export interface OfferState { offer: Offer; x25519Key: KeyObject; mlkemKey: KeyObject }

const TAG_BYTES = 16;
const encodeKey = (key: KeyObject) => key.export({ type: 'spki', format: 'der' });

function decodeKey(der: Buffer, type: 'x25519' | 'ml-kem-768'): KeyObject {
  const key = createPublicKey({ key: der, type: 'spki', format: 'der' });
  if (key.asymmetricKeyType !== type) throw new Error(`expected a ${type} public key`);
  return key;
}

// Length-prefixed so field boundaries are unambiguous. The combiner decides how to use it.
function transcriptOf(offer: Offer, answer: Answer): Buffer {
  return Buffer.concat([offer.x25519, offer.mlkem, answer.x25519, answer.ciphertext].flatMap((part) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(part.length);
    return [length, part];
  }));
}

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

export function acceptOffer(offer: Offer, combiner: KeyCombiner, aead: Aead): { answer: Answer; session: Session } {
  const x = generateKeyPairSync('x25519');
  const x25519Secret = diffieHellman({ privateKey: x.privateKey, publicKey: decodeKey(offer.x25519, 'x25519') });
  const { sharedKey, ciphertext } = encapsulate(decodeKey(offer.mlkem, 'ml-kem-768'));
  const answer = { x25519: encodeKey(x.publicKey), ciphertext };
  const keys = combiner.combine({ x25519Secret, mlkemSecret: sharedKey, transcript: transcriptOf(offer, answer) });
  return { answer, session: new Session(aead, keys.responderToInitiator, keys.initiatorToResponder) };
}

export function completeOffer(state: OfferState, answer: Answer, combiner: KeyCombiner, aead: Aead): Session {
  const x25519Secret = diffieHellman({ privateKey: state.x25519Key, publicKey: decodeKey(answer.x25519, 'x25519') });
  const mlkemSecret = decapsulate(state.mlkemKey, answer.ciphertext);
  const keys = combiner.combine({ x25519Secret, mlkemSecret, transcript: transcriptOf(state.offer, answer) });
  return new Session(aead, keys.initiatorToResponder, keys.responderToInitiator);
}
