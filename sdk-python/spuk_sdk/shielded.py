"""An agent's side of the shielded escrow, the Python form of backend/src/wallet.ts.

PROVISIONAL, development only and not reviewed. Hashes must match backend/circuits.
Proofs are made locally with Noir and Barretenberg. Proof inputs hold secrets: they
are written to a private temporary folder and removed after use.
With a wallet file, every opening is on disk before the request that creates its
note. Without one, a restart loses everything. The file is sealed with AES-256-GCM
under a key the caller supplies; each SDK reads only its own files.
shortcut: no protection against two processes using one file.
"""

import hashlib
import json
import os
import secrets
import shutil
import subprocess
import tempfile
from dataclasses import asdict, dataclass, field
from pathlib import Path
from urllib.parse import quote

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from .client import ApiError, CommitmentScheme, SpukClient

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


def escrow_terms(seller_key: bytes, timeout_height: int) -> bytes:
    """What an escrow's transfer proof is made for. Same as backend/src/shielded-escrow.ts."""
    fields = (b"spuk-escrow-terms", seller_key, timeout_height.to_bytes(8, "big"))
    return hashlib.sha3_256(b"".join(len(f).to_bytes(8, "big") + f for f in fields)).digest()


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


class WalletFile:
    """The spend secret and every opening. An unreadable file is never replaced by an empty wallet."""

    _AAD = b"spuk-wallet-py\n1"

    def __init__(self, path: str | Path, key: bytes) -> None:
        if len(key) != 32:
            raise ValueError("a sealing key must be 32 bytes")
        self._path, self._aead = Path(path), AESGCM(key)

    def load(self) -> dict | None:
        try:
            sealed = self._path.read_bytes()
        except FileNotFoundError:
            return None
        # A wrong key or a damaged file raises cryptography.exceptions.InvalidTag.
        return json.loads(self._aead.decrypt(sealed[:12], sealed[12:], self._AAD))

    def save(self, data: dict) -> None:
        """Return only after the data is on disk."""
        nonce = secrets.token_bytes(12)
        self._path.parent.mkdir(parents=True, exist_ok=True)
        handle, temporary = tempfile.mkstemp(dir=self._path.parent, suffix=".tmp")
        try:
            with os.fdopen(handle, "wb") as out:
                out.write(nonce + self._aead.encrypt(nonce, json.dumps(data).encode(), self._AAD))
                out.flush()
                os.fsync(out.fileno())
            os.replace(temporary, self._path)
        finally:
            Path(temporary).unlink(missing_ok=True)


def _plain(item) -> dict:
    return {key: value.hex() if isinstance(value, bytes) else value for key, value in asdict(item).items()}


def _note(data: dict) -> Note:
    return Note(data["value"], bytes.fromhex(data["rho"]))


def _locked(data: dict) -> LockedNote:
    return LockedNote(data["id"], data["value"], *(bytes.fromhex(data[k]) for k in ("rho", "buyer", "seller")))


def _escrow(escrow_id: str, action: str = "") -> str:
    return f"/shielded/escrows/{quote(escrow_id, safe='')}{action}"


class ShieldedWallet:
    def __init__(self, client: SpukClient, prover: Prover, scheme: CommitmentScheme,
                 file: WalletFile | None = None) -> None:
        self._client, self._prover, self._scheme, self._file = client, prover, scheme, file
        stored = file.load() if file else None
        self._data = stored or {"secret": secrets.token_hex(32), "notes": [], "escrows": []}
        self._secret = bytes.fromhex(self._data["secret"])
        if not stored:
            self._save()
        self.owner = owner_of(self._secret)

    def notes(self) -> list[Note]:
        """Notes that are on the ledger and not known to be spent."""
        leaves = set(self._leaves())
        return [_note(n) for n in self._data["notes"] if not n["spent"] and n["value"] > 0
                and note_of(n["value"], self.owner, bytes.fromhex(n["rho"])) in leaves]

    def escrows(self) -> list[LockedNote]:
        """Escrows this wallet opened or accepted."""
        # An answer can be lost after the ledger accepted an escrow: find its id again.
        # shortcut: asks for one escrow after another.
        number = 0
        while any(not e["id"] for e in self._data["escrows"]):
            number += 1
            try:
                locked = self.view(f"escrow-{number}")["locked"]
            except ApiError as error:
                if error.status == 409:  # past the last escrow
                    break
                raise
            for e in self._data["escrows"]:
                item = _locked(e)
                if not e["id"] and note_of(item.value, escrow_owner(item.buyer, item.seller), item.rho).hex() == locked:
                    e["id"] = f"escrow-{number}"
                    self._save()
        return [_locked(e) for e in self._data["escrows"] if e["id"]]

    def _leaves(self) -> list[bytes]:
        return [bytes.fromhex(v) for v in self._client.request("/shielded/notes")["commitments"]]

    def _keep(self, note: Note) -> None:
        """Written before the ledger can create the note."""
        self._data["notes"].append({**_plain(note), "spent": False})
        self._save()

    def _save(self) -> None:
        if self._file:
            self._file.save(self._data)

    def mint(self, value: int) -> Note:
        """DEVELOPMENT ONLY: creates value from nothing."""
        note = Note(value, secrets.token_bytes(32))
        self._keep(note)
        self._client.request("/dev/mint", {"commitment": note_of(value, self.owner, note.rho).hex()})
        return note

    def lock(self, note: Note, amount: int, seller: bytes, seller_key: Ed25519PublicKey,
             timeout_height: int) -> tuple[LockedNote, Note]:
        """Lock `amount` out of `note` for a seller. Return the locked note and the change."""
        if not 0 < amount <= note.value:
            raise ValueError("the note does not cover the amount")
        leaves = self._leaves()
        index = leaves.index(note_of(note.value, self.owner, note.rho))
        root, path = tree_path(leaves, index)
        filler_secret, filler_rho = secrets.token_bytes(32), secrets.token_bytes(32)
        locked_rho, change = secrets.token_bytes(32), Note(note.value - amount, secrets.token_bytes(32))
        owners = [escrow_owner(self.owner, seller), self.owner]
        nullifiers = [nullifier_of(self._secret, note.rho), nullifier_of(filler_secret, filler_rho)]
        commitments = [note_of(amount, owners[0], locked_rho), note_of(change.value, owners[1], change.rho)]
        key = seller_key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
        proof = self._prover.prove("transfer", {
            "root": root, "nullifiers": nullifiers, "commitments": commitments,
            "context": escrow_terms(key, timeout_height),
            "secret": [self._secret, filler_secret], "value_in": [note.value, 0], "rho_in": [note.rho, filler_rho],
            "bits": [[bool(index >> d & 1) for d in range(DEPTH)], [False] * DEPTH],
            "path": [path, [bytes(32)] * DEPTH],
            "value_out": [amount, change.value], "owner_out": owners, "rho_out": [locked_rho, change.rho],
        })
        record = _plain(LockedNote("", amount, locked_rho, self.owner, seller))
        self._data["escrows"].append(record)
        self._keep(change)
        escrow_id = self._client.request("/shielded/escrows", {
            "root": root.hex(), "proof": proof.hex(), "timeoutHeight": timeout_height,
            "nullifiers": [v.hex() for v in nullifiers], "commitments": [v.hex() for v in commitments],
            "sellerKey": key.hex(),
        })["id"]
        record["id"] = escrow_id
        for n in self._data["notes"]:
            if n["rho"] == note.rho.hex():
                n["spent"] = True
        self._save()
        return _locked(record), change

    def view(self, escrow_id: str) -> dict:
        return self._client.request(_escrow(escrow_id))

    def check(self, locked: LockedNote, seller_key: Ed25519PublicKey, blocks: int) -> None:
        """The seller calls this before doing any work. `blocks` is the time it needs: a
        reveal sent after the timeout is refused although everyone has then seen it."""
        expected = note_of(locked.value, escrow_owner(locked.buyer, locked.seller), locked.rho).hex()
        view = self.view(locked.id)
        key = seller_key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo).hex()
        if locked.seller != self.owner or view["locked"] != expected or view["state"] != "locked" \
                or view["sellerKey"] != key:
            raise ValueError("the payment is not locked for this wallet")
        if view["timeoutHeight"] - self._client.height() < blocks:
            raise ValueError("the timeout is too close")
        self._data["escrows"].append(_plain(locked))
        self._save()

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
        self._keep(note)
        proof = self._prover.prove("settle", {
            "locked": note_of(locked.value, escrow_owner(locked.buyer, locked.seller), locked.rho),
            "out": out, "refund": refund, "value": locked.value, "buyer": locked.buyer, "seller": locked.seller,
            "rho_locked": locked.rho, "secret": self._secret, "rho_out": note.rho,
        })
        self._client.request(_escrow(locked.id, "/refund" if refund else "/claim"),
                             {"out": out.hex(), "proof": proof.hex()})
        return note
