"""Agent-to-agent channel: hybrid X25519 and ML-KEM-768 (X-Wing, "MLKEM768-X25519")
inside HPKE, then AEAD. The initiator sends a one-time public key; the responder
seals two fresh channel keys to it.

Same wire format as backend/src/channel.ts. Primitives come from `cryptography`, and XChaCha20 from PyNaCl.

Provisional: each side signs the handshake with its Ed25519 agent key and checks
it against the peer key it already expects. The handshake is not reviewed: no real
data.
"""

import secrets
import threading
from dataclasses import dataclass, field
from typing import Callable, Literal

from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives import hpke
from cryptography.hazmat.primitives.asymmetric import ed25519, mlkem, x25519
from cryptography.hazmat.primitives.ciphers.aead import AESGCM, ChaCha20Poly1305
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat



class _XChaCha:
    """XChaCha20-Poly1305 from libsodium (requirements-evm.txt), shaped like the `cryptography` AEADs."""

    def __init__(self, key: bytes) -> None:
        from nacl import bindings, exceptions

        self._key, self._nacl, self._failed = key, bindings, exceptions.CryptoError

    def encrypt(self, nonce: bytes, data: bytes, aad: None) -> bytes:
        return self._nacl.crypto_aead_xchacha20poly1305_ietf_encrypt(data, aad, nonce, self._key)

    def decrypt(self, nonce: bytes, data: bytes, aad: None) -> bytes:
        try:
            return self._nacl.crypto_aead_xchacha20poly1305_ietf_decrypt(data, aad, nonce, self._key)
        except self._failed:
            raise InvalidTag from None


# The EVM escrow uses XChaCha20-Poly1305; the other two serve the older development API.
Aead = Literal["xchacha20-poly1305", "chacha20-poly1305", "aes-256-gcm"]
_AEADS = {"xchacha20-poly1305": _XChaCha, "chacha20-poly1305": ChaCha20Poly1305, "aes-256-gcm": AESGCM}
_NONCE_BYTES = {"xchacha20-poly1305": 24}  # the others use 12

# This suite protects the channel keys only; messages use the agreed AEAD.
_SUITE = hpke.Suite(hpke.KEM.MLKEM768_X25519, hpke.KDF.HKDF_SHA256, hpke.AEAD.CHACHA20_POLY1305)
_INFO = b"spuk-dev-channel"
_MLKEM_BYTES = 1184  # the public key is the ML-KEM-768 key, then the X25519 key


@dataclass(frozen=True)
class Offer:
    key: bytes


@dataclass(frozen=True)
class Answer:
    sealed: bytes
    signature: bytes


@dataclass(frozen=True)
class Identity:
    """My Ed25519 private key, and the public key the other side must hold."""

    key: ed25519.Ed25519PrivateKey = field(repr=False)
    peer: ed25519.Ed25519PublicKey


@dataclass(frozen=True)
class OfferState:
    offer: Offer
    private_key: hpke.MLKEM768X25519PrivateKey = field(repr=False)


class Session:
    """Messages must arrive in order; replayed, reordered or changed messages raise."""

    def __init__(self, aead: Aead, send_key: bytes, receive_key: bytes) -> None:
        if len(send_key) != 32 or len(receive_key) != 32:
            raise ValueError("keys must be 256 bits")
        if send_key == receive_key:
            raise ValueError("each direction needs its own key")
        self._nonce_bytes = _NONCE_BYTES.get(aead, 12)
        self._send = _AEADS[aead](send_key)
        self._receive = _AEADS[aead](receive_key)
        self._sent = 0
        self._received = 0
        # Two threads must never take the same counter: that would repeat a nonce.
        self._lock = threading.Lock()

    def seal(self, plaintext: bytes) -> bytes:
        with self._lock:
            # The nonce is a per-direction message counter.
            nonce = self._sent.to_bytes(self._nonce_bytes, "big")
            self._sent += 1
        return self._send.encrypt(nonce, plaintext, None)

    def open(self, message: bytes) -> bytes:
        with self._lock:
            plaintext = self._receive.decrypt(self._received.to_bytes(self._nonce_bytes, "big"), message, None)
            self._received += 1
        return plaintext


def _encode(key) -> bytes:
    return key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)


# Length-prefixed so field boundaries are unambiguous.
def _prefixed(*parts: bytes) -> bytes:
    return b"".join(len(part).to_bytes(4, "big") + part for part in parts)


# The role stops one side's signature being echoed back; both identities are covered.
def _signed_handshake(role: str, aead: Aead, offer: Offer, sealed: bytes, initiator, responder) -> bytes:
    return _prefixed(f"spuk-dev-channel\n{role}".encode(), aead.encode(), offer.key, sealed,
                     _encode(initiator), _encode(responder))


def _check(peer: ed25519.Ed25519PublicKey, signature: bytes, data: bytes) -> None:
    try:
        peer.verify(signature, data)
    except InvalidSignature:
        raise ValueError("the peer is not who was expected") from None


def create_offer() -> OfferState:
    m_key = mlkem.MLKEM768PrivateKey.generate()
    x_key = x25519.X25519PrivateKey.generate()
    public = m_key.public_key().public_bytes_raw() + x_key.public_key().public_bytes_raw()
    return OfferState(Offer(public), hpke.MLKEM768X25519PrivateKey(m_key, x_key))


def accept_offer(offer: Offer, aead: Aead, me: Identity) -> tuple[Answer, Callable[[bytes], Session]]:
    """Return the answer and confirm(confirmation), which gives the session once the initiator is proved."""
    public = hpke.MLKEM768X25519PublicKey(
        mlkem.MLKEM768PublicKey.from_public_bytes(offer.key[:_MLKEM_BYTES]),
        x25519.X25519PublicKey.from_public_bytes(offer.key[_MLKEM_BYTES:]))
    keys = secrets.token_bytes(64)  # initiator to responder, then back
    sealed = _SUITE.encrypt(keys, public, _INFO)

    def signed(role: str) -> bytes:
        return _signed_handshake(role, aead, offer, sealed, me.peer, me.key.public_key())

    def confirm(confirmation: bytes) -> Session:
        _check(me.peer, confirmation, signed("initiator"))
        return Session(aead, keys[32:], keys[:32])

    return Answer(sealed, me.key.sign(signed("responder"))), confirm


def complete_offer(state: OfferState, answer: Answer, aead: Aead, me: Identity) -> tuple[Session, bytes]:
    """Return the session and the confirmation to send to the responder before any message."""

    def signed(role: str) -> bytes:
        return _signed_handshake(role, aead, state.offer, answer.sealed, me.key.public_key(), me.peer)

    _check(me.peer, answer.signature, signed("responder"))
    keys = _SUITE.decrypt(answer.sealed, state.private_key, _INFO)
    if len(keys) != 64:
        raise ValueError("bad channel keys")
    return Session(aead, keys[:32], keys[32:]), me.key.sign(signed("initiator"))
