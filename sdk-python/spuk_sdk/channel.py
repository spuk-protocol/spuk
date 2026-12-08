"""Agent-to-agent channel: hybrid X25519 and ML-KEM-768, then AEAD.

Same wire format as backend/src/channel.ts. All primitives come from `cryptography`.

Provisional: each side signs the handshake with its Ed25519 agent key and checks
it against the peer key it already expects. Not reviewed, and the key combiner is
not settled: no real data.
"""

import threading
from dataclasses import dataclass, field
from typing import Callable, Literal, Protocol

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric import ed25519, mlkem, x25519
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
    signature: bytes


@dataclass(frozen=True)
class Identity:
    """My Ed25519 private key, and the public key the other side must hold."""

    key: ed25519.Ed25519PrivateKey = field(repr=False)
    peer: ed25519.Ed25519PublicKey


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


# Length-prefixed so field boundaries are unambiguous.
def _prefixed(*parts: bytes) -> bytes:
    return b"".join(len(part).to_bytes(4, "big") + part for part in parts)


# The role stops one side's signature being echoed back; both identities are covered.
def _signed_handshake(role: str, aead: Aead, transcript: bytes, initiator, responder) -> bytes:
    return _prefixed(f"spuk-dev-channel\n{role}".encode(), aead.encode(), transcript,
                     _encode(initiator), _encode(responder))


def _check(peer: ed25519.Ed25519PublicKey, signature: bytes, data: bytes) -> None:
    try:
        peer.verify(signature, data)
    except InvalidSignature:
        raise ValueError("the peer is not who was expected") from None


def create_offer() -> OfferState:
    x_key = x25519.X25519PrivateKey.generate()
    m_key = mlkem.MLKEM768PrivateKey.generate()
    offer = Offer(_encode(x_key.public_key()), _encode(m_key.public_key()))
    return OfferState(offer, x_key, m_key)


def accept_offer(offer: Offer, combiner: KeyCombiner, aead: Aead,
                 me: Identity) -> tuple[Answer, Callable[[bytes], Session]]:
    """Return the answer and confirm(confirmation), which gives the session once the initiator is proved."""
    x_key = x25519.X25519PrivateKey.generate()
    x_secret = x_key.exchange(_decode(offer.x25519, x25519.X25519PublicKey))
    m_secret, ciphertext = _decode(offer.mlkem, mlkem.MLKEM768PublicKey).encapsulate()
    x_public = _encode(x_key.public_key())
    transcript = _prefixed(offer.x25519, offer.mlkem, x_public, ciphertext)
    to_responder, to_initiator = combiner.combine(x_secret, m_secret, transcript)

    def signed(role: str) -> bytes:
        return _signed_handshake(role, aead, transcript, me.peer, me.key.public_key())

    def confirm(confirmation: bytes) -> Session:
        _check(me.peer, confirmation, signed("initiator"))
        return Session(aead, to_initiator, to_responder)

    return Answer(x_public, ciphertext, me.key.sign(signed("responder"))), confirm


def complete_offer(state: OfferState, answer: Answer, combiner: KeyCombiner, aead: Aead,
                   me: Identity) -> tuple[Session, bytes]:
    """Return the session and the confirmation to send to the responder before any message."""
    transcript = _prefixed(state.offer.x25519, state.offer.mlkem, answer.x25519, answer.ciphertext)

    def signed(role: str) -> bytes:
        return _signed_handshake(role, aead, transcript, me.key.public_key(), me.peer)

    _check(me.peer, answer.signature, signed("responder"))
    x_secret = state.x25519_key.exchange(_decode(answer.x25519, x25519.X25519PublicKey))
    m_secret = state.mlkem_key.decapsulate(answer.ciphertext)
    to_responder, to_initiator = combiner.combine(x_secret, m_secret, transcript)
    return Session(aead, to_responder, to_initiator), me.key.sign(signed("initiator"))
