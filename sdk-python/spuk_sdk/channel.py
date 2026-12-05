"""Agent-to-agent channel: hybrid X25519 and ML-KEM-768, then AEAD.

Same wire format as backend/src/channel.ts. All primitives come from `cryptography`.

WARNING: peers are NOT authenticated, so an active attacker can sit
in the middle. Do not use this with real data.
"""

import threading
from dataclasses import dataclass, field
from typing import Literal, Protocol

from cryptography.hazmat.primitives.asymmetric import mlkem, x25519
from cryptography.hazmat.primitives.ciphers.aead import AESGCM, ChaCha20Poly1305
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat, load_der_public_key

# Both are supported; the choice between them is not settled.
Aead = Literal["chacha20-poly1305", "aes-256-gcm"]
_AEADS = {"chacha20-poly1305": ChaCha20Poly1305, "aes-256-gcm": AESGCM}


class KeyCombiner(Protocol):
    """Turns the two shared secrets into channel keys. The construction is not settled."""

    def combine(self, x25519_secret: bytes, mlkem_secret: bytes, transcript: bytes) -> tuple[bytes, bytes]:
        """Return (initiator_to_responder, responder_to_initiator), 32 bytes each."""
        ...


@dataclass(frozen=True)
class Offer:
    x25519: bytes
    mlkem: bytes


@dataclass(frozen=True)
class Answer:
    x25519: bytes
    ciphertext: bytes


@dataclass(frozen=True)
class OfferState:
    offer: Offer
    x25519_key: x25519.X25519PrivateKey = field(repr=False)
    mlkem_key: mlkem.MLKEM768PrivateKey = field(repr=False)


class Session:
    """Messages must arrive in order; replayed, reordered or changed messages raise."""

    def __init__(self, aead: Aead, send_key: bytes, receive_key: bytes) -> None:
        if len(send_key) != 32 or len(receive_key) != 32:
            raise ValueError("keys must be 256 bits")
        if send_key == receive_key:
            raise ValueError("each direction needs its own key")
        self._send = _AEADS[aead](send_key)
        self._receive = _AEADS[aead](receive_key)
        self._sent = 0
        self._received = 0
        # Two threads must never take the same counter: that would repeat a nonce.
        self._lock = threading.Lock()

    def seal(self, plaintext: bytes) -> bytes:
        with self._lock:
            # The nonce is a per-direction message counter.
            nonce = self._sent.to_bytes(12, "big")
            self._sent += 1
        return self._send.encrypt(nonce, plaintext, None)

    def open(self, message: bytes) -> bytes:
        with self._lock:
            plaintext = self._receive.decrypt(self._received.to_bytes(12, "big"), message, None)
            self._received += 1
        return plaintext


def _encode(key) -> bytes:
    return key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)


def _decode(der: bytes, kind: type):
    key = load_der_public_key(der)
    if not isinstance(key, kind):
        raise ValueError(f"expected a {kind.__name__}")
    return key


# Length-prefixed so field boundaries are unambiguous. The combiner decides how to use it.
def _transcript(offer: Offer, answer: Answer) -> bytes:
    parts = (offer.x25519, offer.mlkem, answer.x25519, answer.ciphertext)
    return b"".join(len(part).to_bytes(4, "big") + part for part in parts)


def create_offer() -> OfferState:
    x_key = x25519.X25519PrivateKey.generate()
    m_key = mlkem.MLKEM768PrivateKey.generate()
    offer = Offer(_encode(x_key.public_key()), _encode(m_key.public_key()))
    return OfferState(offer, x_key, m_key)


def accept_offer(offer: Offer, combiner: KeyCombiner, aead: Aead) -> tuple[Answer, Session]:
    x_key = x25519.X25519PrivateKey.generate()
    x_secret = x_key.exchange(_decode(offer.x25519, x25519.X25519PublicKey))
    m_secret, ciphertext = _decode(offer.mlkem, mlkem.MLKEM768PublicKey).encapsulate()
    answer = Answer(_encode(x_key.public_key()), ciphertext)
    to_responder, to_initiator = combiner.combine(x_secret, m_secret, _transcript(offer, answer))
    return answer, Session(aead, to_initiator, to_responder)


def complete_offer(state: OfferState, answer: Answer, combiner: KeyCombiner, aead: Aead) -> Session:
    x_secret = state.x25519_key.exchange(_decode(answer.x25519, x25519.X25519PublicKey))
    m_secret = state.mlkem_key.decapsulate(answer.ciphertext)
    to_responder, to_initiator = combiner.combine(x_secret, m_secret, _transcript(state.offer, answer))
    return Session(aead, to_responder, to_initiator)
