"""An agent's side of the shielded escrow, the Python form of backend/src/wallet.ts.

PROVISIONAL, development only and not reviewed. Hashes must match backend/circuits.
Proofs are made locally with Noir and Barretenberg. Proof inputs hold secrets: they
are written to a private temporary folder and removed after use.
shortcut: notes are held by the caller in memory; losing one loses the money.
"""

import hashlib
import secrets
import shutil
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import quote

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from .client import CommitmentScheme, SpukClient

DEPTH = 16  # fixed by the transfer circuit
CIRCUITS = Path(__file__).resolve().parents[2] / "backend" / "circuits"


def _hash(tag: int, *parts: bytes) -> bytes:
    return hashlib.blake2s(bytes([tag]) + b"".join(parts)).digest()


def owner_of(secret: bytes) -> bytes:
    return _hash(1, secret)


def note_of(value: int, owner: bytes, rho: bytes) -> bytes:
    return _hash(2, value.to_bytes(8, "big"), owner, rho)


def nullifier_of(secret: bytes, rho: bytes) -> bytes:
    return _hash(3, secret, rho)


def escrow_owner(buyer: bytes, seller: bytes) -> bytes:
    return _hash(4, buyer, seller)


def tree_path(leaves: list[bytes], index: int) -> tuple[bytes, list[bytes]]:
    """Return the root and the sibling hashes of one leaf. Same tree as backend/src/merkle.ts."""
    level, empty, siblings = list(leaves), bytes(32), []
    for depth in range(DEPTH):
        at = index >> depth
        siblings.append(level[at ^ 1] if at ^ 1 < len(level) else empty)
        level = [_hash(5, level[i], level[i + 1] if i + 1 < len(level) else empty) for i in range(0, len(level), 2)]
        empty = _hash(5, empty, empty)
    return (level[0] if level else empty), siblings


def _toml(value) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return f'"{value}"'
    if isinstance(value, bytes):
        return "[" + ",".join(map(str, value)) + "]"
    return "[" + ",".join(map(_toml, value)) + "]"


class Prover:
    """Runs nargo and bb, in WSL if a distribution is named."""

    def __init__(self, nargo: str, bb: str, distribution: str | None = None) -> None:
        self._nargo, self._bb, self._distribution = nargo, bb, distribution
        self._folder = tempfile.TemporaryDirectory(prefix="spuk-zk-")
        self._dir = Path(self._folder.name)
        shutil.copytree(CIRCUITS, self._dir, dirs_exist_ok=True)
        for name in ("transfer", "settle"):
            self._run(nargo, "compile", "--program-dir", self._path(name))
            self._run(bb, "write_vk", "-t", "noir-recursive", "-b", self._path(name, "target", f"{name}.json"),
                      "-o", self._path(name, "key"))

    def close(self) -> None:
        self._folder.cleanup()

    def prove(self, circuit: str, inputs: dict) -> bytes:
        """Raise subprocess.CalledProcessError if the inputs do not satisfy the circuit."""
        run = f"run-{secrets.token_hex(8)}"
        secret = self._dir / circuit / f"{run}.toml"
        try:
            secret.write_text("".join(f"{key} = {_toml(value)}\n" for key, value in inputs.items()))
            self._run(self._nargo, "execute", "--program-dir", self._path(circuit), "--prover-name", run, run)
            self._run(self._bb, "prove", "-t", "noir-recursive",
                      "-b", self._path(circuit, "target", f"{circuit}.json"),
                      "-w", self._path(circuit, "target", f"{run}.gz"),
                      "-k", self._path(circuit, "key", "vk"), "-o", self._path(circuit, run))
            return (self._dir / circuit / run / "proof").read_bytes()
        finally:
            secret.unlink(missing_ok=True)
            (self._dir / circuit / "target" / f"{run}.gz").unlink(missing_ok=True)

    def _path(self, *parts: str) -> str:
        path = self._dir.joinpath(*parts)
        if not self._distribution:
            return str(path)
        return f"/mnt/{path.drive[0].lower()}/" + "/".join(path.parts[1:])

    def _run(self, program: str, *args: str) -> None:
        prefix = ["wsl.exe", "-d", self._distribution, "--exec"] if self._distribution else []
        subprocess.run([*prefix, program, *args], check=True, capture_output=True, timeout=300)


@dataclass(frozen=True)
class Note:
    value: int = field(repr=False)
    rho: bytes = field(repr=False)


@dataclass(frozen=True)
class LockedNote:
    """Opening of a locked note. The buyer sends it to the seller off the ledger."""

    id: str
    value: int = field(repr=False)
    rho: bytes = field(repr=False)
    buyer: bytes = field(repr=False)
    seller: bytes = field(repr=False)


def _escrow(escrow_id: str, action: str = "") -> str:
    return f"/shielded/escrows/{quote(escrow_id, safe='')}{action}"


class ShieldedWallet:
    def __init__(self, client: SpukClient, prover: Prover, scheme: CommitmentScheme,
                 secret: bytes | None = None) -> None:
        self._client, self._prover, self._scheme = client, prover, scheme
        self._secret = secret or secrets.token_bytes(32)
        self.owner = owner_of(self._secret)

    def mint(self, value: int) -> Note:
        """DEVELOPMENT ONLY: creates value from nothing."""
        note = Note(value, secrets.token_bytes(32))
        self._client.request("/dev/mint", {"commitment": note_of(value, self.owner, note.rho).hex()})
        return note

    def lock(self, note: Note, amount: int, seller: bytes, seller_key: Ed25519PublicKey,
             timeout_height: int) -> tuple[LockedNote, Note]:
        """Lock `amount` out of `note` for a seller. Return the locked note and the change."""
        if not 0 < amount <= note.value:
            raise ValueError("the note does not cover the amount")
        leaves = [bytes.fromhex(v) for v in self._client.request("/shielded/notes")["commitments"]]
        index = leaves.index(note_of(note.value, self.owner, note.rho))
        root, path = tree_path(leaves, index)
        filler_secret, filler_rho = secrets.token_bytes(32), secrets.token_bytes(32)
        locked_rho, change = secrets.token_bytes(32), Note(note.value - amount, secrets.token_bytes(32))
        owners = [escrow_owner(self.owner, seller), self.owner]
        nullifiers = [nullifier_of(self._secret, note.rho), nullifier_of(filler_secret, filler_rho)]
        commitments = [note_of(amount, owners[0], locked_rho), note_of(change.value, owners[1], change.rho)]
        proof = self._prover.prove("transfer", {
            "root": root, "nullifiers": nullifiers, "commitments": commitments,
            "secret": [self._secret, filler_secret], "value_in": [note.value, 0], "rho_in": [note.rho, filler_rho],
            "bits": [[bool(index >> d & 1) for d in range(DEPTH)], [False] * DEPTH],
            "path": [path, [bytes(32)] * DEPTH],
            "value_out": [amount, change.value], "owner_out": owners, "rho_out": [locked_rho, change.rho],
        })
        escrow_id = self._client.request("/shielded/escrows", {
            "root": root.hex(), "proof": proof.hex(), "timeoutHeight": timeout_height,
            "nullifiers": [v.hex() for v in nullifiers], "commitments": [v.hex() for v in commitments],
            "sellerKey": seller_key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo).hex(),
        })["id"]
        return LockedNote(escrow_id, amount, locked_rho, self.owner, seller), change

    def view(self, escrow_id: str) -> dict:
        return self._client.request(_escrow(escrow_id))

    def check(self, locked: LockedNote) -> None:
        """The seller calls this before doing any work."""
        expected = note_of(locked.value, escrow_owner(locked.buyer, locked.seller), locked.rho).hex()
        view = self.view(locked.id)
        if locked.seller != self.owner or view["locked"] != expected or view["state"] != "locked":
            raise ValueError("the payment is not locked for this wallet")

    def commit(self, escrow_id: str, result: bytes, seller_key: Ed25519PrivateKey) -> bytes:
        """Send ciphertext as the result: the ledger shows it to everyone. Return the salt."""
        salt = secrets.token_bytes(32)
        commitment = self._scheme.seller(result, salt).hex()
        signature = seller_key.sign(f"spuk-escrow\n{escrow_id}\n{commitment}".encode())
        self._client.request(_escrow(escrow_id, "/commit"), {"commitment": commitment, "signature": signature.hex()})
        return salt

    def reveal(self, escrow_id: str, result: bytes, salt: bytes) -> None:
        self._client.request(_escrow(escrow_id, "/reveal"), {"result": result.hex(), "salt": salt.hex()})

    def claim(self, locked: LockedNote) -> Note:
        return self._settle(locked, False)

    def refund(self, locked: LockedNote) -> Note:
        return self._settle(locked, True)

    def _settle(self, locked: LockedNote, refund: bool) -> Note:
        note = Note(locked.value, secrets.token_bytes(32))
        out = note_of(note.value, self.owner, note.rho)
        proof = self._prover.prove("settle", {
            "locked": note_of(locked.value, escrow_owner(locked.buyer, locked.seller), locked.rho),
            "out": out, "refund": refund, "value": locked.value, "buyer": locked.buyer, "seller": locked.seller,
            "rho_locked": locked.rho, "secret": self._secret, "rho_out": note.rho,
        })
        self._client.request(_escrow(locked.id, "/refund" if refund else "/claim"),
                             {"out": out.hex(), "proof": proof.hex()})
        return note
