// Agent-to-agent channel: hybrid X25519 and ML-KEM-768 (X-Wing, "MLKEM768-X25519")
// inside HPKE from the `hpke` package, then AEAD. The initiator sends a one-time
// public key; the responder seals two fresh channel keys to it.
//
// Provisional: each side signs the handshake with its Ed25519 agent key and checks
// it against the peer key it already expects. A membership proof is meant to replace
// this later. The handshake is not reviewed: no real data.

import { createCipheriv, createDecipheriv, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { AEAD_ChaCha20Poly1305, CipherSuite, KDF_HKDF_SHA256, KEM_MLKEM768_X25519 } from 'hpke';
import type { Key } from 'hpke';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';

/** The EVM escrow uses XChaCha20-Poly1305; the other two serve the older development API. */
export type Aead = 'xchacha20-poly1305' | 'chacha20-poly1305' | 'aes-256-gcm';

export interface Offer { key: Buffer }
export interface Answer { sealed: Buffer; signature: Buffer }
/** My Ed25519 private key, and the public key the other side must hold. */
export interface Identity { key: KeyObject; peer: KeyObject }
export interface OfferState { offer: Offer; privateKey: Key }

const TAG_BYTES = 16;
const ENC_BYTES = 1120; // X-Wing encapsulation
const KEY_BYTES = 32;
// This suite protects the channel keys only; messages use the agreed AEAD.
export const suite = new CipherSuite(KEM_MLKEM768_X25519, KDF_HKDF_SHA256, AEAD_ChaCha20Poly1305);
const info = Buffer.from('spuk-dev-channel');
const encodeKey = (key: KeyObject) => key.export({ type: 'spki', format: 'der' });

// Length-prefixed so field boundaries are unambiguous.
function prefixed(parts: Buffer[]): Buffer {
  return Buffer.concat(parts.flatMap((part) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(part.length);
    return [length, part];
  }));
}

// The role stops one side's signature being echoed back; both identities are covered.
const signedHandshake = (role: 'initiator' | 'responder', aead: Aead, offer: Offer, sealed: Buffer, initiator: KeyObject, responder: KeyObject) =>
  prefixed([Buffer.from(`spuk-dev-channel\n${role}`), Buffer.from(aead), offer.key, sealed, encodeKey(initiator), encodeKey(responder)]);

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
    const nonce = Buffer.alloc(this.#aead === 'xchacha20-poly1305' ? 24 : 12);
    nonce.writeBigUInt64BE(counter, nonce.length - 8);
    return nonce;
  }

  seal(plaintext: Buffer): Buffer {
    if (this.#aead === 'xchacha20-poly1305') {
      const sealed = Buffer.from(xchacha20poly1305(this.#sendKey, this.#nonce(this.#sent)).encrypt(plaintext));
      this.#sent += 1n;
      return sealed;
    }
    const cipher = createCipheriv(this.#aead as 'chacha20-poly1305', this.#sendKey, this.#nonce(this.#sent), { authTagLength: TAG_BYTES });
    const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    this.#sent += 1n;
    return body;
  }

  /** Messages must arrive in order; replayed, reordered or changed messages throw. */
  open(message: Buffer): Buffer {
    if (message.length < TAG_BYTES) throw new Error('message too short');
    if (this.#aead === 'xchacha20-poly1305') {
      const opened = Buffer.from(xchacha20poly1305(this.#receiveKey, this.#nonce(this.#received)).decrypt(message));
      this.#received += 1n;
      return opened;
    }
    const decipher = createDecipheriv(this.#aead as 'chacha20-poly1305', this.#receiveKey, this.#nonce(this.#received), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(message.subarray(message.length - TAG_BYTES));
    const plaintext = Buffer.concat([decipher.update(message.subarray(0, message.length - TAG_BYTES)), decipher.final()]);
    this.#received += 1n;
    return plaintext;
  }
}

export async function createOffer(): Promise<OfferState> {
  const { publicKey, privateKey } = await suite.GenerateKeyPair(false);
  return { offer: { key: Buffer.from(await suite.SerializePublicKey(publicKey)) }, privateKey };
}

/** The session is returned only once the initiator has proved who it is. */
export async function acceptOffer(offer: Offer, aead: Aead, me: Identity): Promise<{ answer: Answer; confirm(confirmation: Buffer): Session }> {
  const keys = randomBytes(2 * KEY_BYTES); // initiator to responder, then back
  const box = await suite.Seal(await suite.DeserializePublicKey(offer.key), keys, { info });
  const sealed = Buffer.concat([box.encapsulatedSecret, box.ciphertext]);
  const signed = (role: 'initiator' | 'responder') => signedHandshake(role, aead, offer, sealed, me.peer, createPublicKey(me.key));
  return {
    answer: { sealed, signature: sign(null, signed('responder'), me.key) },
    confirm(confirmation) {
      if (!verify(null, signed('initiator'), me.peer, confirmation)) throw new Error('the peer is not who was expected');
      return new Session(aead, keys.subarray(KEY_BYTES), keys.subarray(0, KEY_BYTES));
    },
  };
}

/** Send the confirmation to the responder before any message. */
export async function completeOffer(state: OfferState, answer: Answer, aead: Aead, me: Identity): Promise<{ session: Session; confirmation: Buffer }> {
  const signed = (role: 'initiator' | 'responder') => signedHandshake(role, aead, state.offer, answer.sealed, createPublicKey(me.key), me.peer);
  if (!verify(null, signed('responder'), me.peer, answer.signature)) throw new Error('the peer is not who was expected');
  const keys = Buffer.from(await suite.Open(state.privateKey, answer.sealed.subarray(0, ENC_BYTES), answer.sealed.subarray(ENC_BYTES), { info }));
  if (keys.length !== 2 * KEY_BYTES) throw new Error('bad channel keys');
  return {
    session: new Session(aead, keys.subarray(0, KEY_BYTES), keys.subarray(KEY_BYTES)),
    confirmation: sign(null, signed('initiator'), me.key),
  };
}
