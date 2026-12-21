"""Proof of Entanglement for buyers and sellers: two verifiers must reproduce the seller's result
digest before the seller is paid. The Python form of the seller and buyer calls in
backend/src/spuk-agent.ts and evm-verifier.ts. Not audited: no real funds.

The SDK does not run programs. The seller passes the result bytes, and they must be exactly what
the verifiers get from Wasmtime: b"ok:<value>", b"trap" or b"out-of-fuel". The verifiers themselves
run from the npm package.
"""

import hashlib
import json
import secrets
import time
import urllib.error
import urllib.request
from urllib.parse import urljoin

from cryptography.hazmat.primitives.asymmetric import mlkem, x25519
from cryptography.hazmat.primitives import hpke
from web3 import Web3

from .channel import _MLKEM_BYTES, _SUITE, _XChaCha
from .evm import _HTTP, _fn, ESCROW_ABI, ZERO, Escrow, RelayBox, digest

SEALED, COMMITTED, ASSIGNED, REVEALING = 5, 6, 7, 8
TERMS = bytes(Web3.keccak(b"spuk entangled task"))
# A reveal or assign can cost more when it runs than when it was estimated (see evm-verifier.ts).
_GAS_HEADROOM = 250_000
_PACKAGE_INFO = b"spuk-task-package"
_DRAND = "https://api.drand.sh/52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971/public/"
# The BLS12-381 base field. Only public drand points are handled with it.
_P = int("1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f624"
         "1eabfffeb153ffffb9feffffffffaaab", 16)

_STRUCT = [{"name": name, "type": kind} for name, kind in (
    ("programHash", "bytes32"), ("inputHash", "bytes32"), ("fee", "uint256"), ("sellerCommit", "bytes32"),
    ("sellerDigest", "bytes32"), ("round", "uint64"), ("verifier", "address[2]"), ("commit", "bytes32[2]"),
    ("digest", "bytes32[2]"))]

ENTANGLEMENT_ABI = ESCROW_ABI + [
    _fn("createEntangled", "address seller,address token,uint256 amount,uint256 fee,bytes32 termsHash,"
        "bytes32 programHash,bytes32 inputHash,uint64 deadline", "uint256", "payable"),
    _fn("commitResult", "uint256 id,bytes32 sellerCommit"),
    _fn("assign", "uint256 id,bytes signature"),
    _fn("reveal", "uint256 id,bytes32 digest,bytes32 salt"),
    _fn("timeout", "uint256 id"),
    {"type": "function", "name": "getEntangled", "stateMutability": "view",
     "inputs": [{"name": "id", "type": "uint256"}],
     "outputs": [{"name": "", "type": "tuple", "components": _STRUCT}]},
]
_REGISTRY_ABI = [_fn("info", "address verifier", "bytes32 keyHash,string endpoint", "view")]


def program_hash(program: bytes) -> bytes:
    return hashlib.sha3_256(program).digest()


def input_hash(values: list[str], task_secret: bytes) -> bytes:
    # The same text as JSON.stringify, which the verifiers hash.
    return digest(json.dumps(values, separators=(",", ":"), ensure_ascii=False).encode(), task_secret)


def seal_package(public_key: bytes, message: dict) -> bytes:
    """HPKE (X-Wing) seals a one time key; XChaCha20-Poly1305 carries the message."""
    public = hpke.MLKEM768X25519PublicKey(
        mlkem.MLKEM768PublicKey.from_public_bytes(public_key[:_MLKEM_BYTES]),
        x25519.X25519PublicKey.from_public_bytes(public_key[_MLKEM_BYTES:]))
    key, nonce = secrets.token_bytes(32), secrets.token_bytes(24)
    return (_SUITE.encrypt(key, public, _PACKAGE_INFO) + nonce
            + _XChaCha(key).encrypt(nonce, json.dumps(message).encode(), None))


def uncompress(signature: bytes) -> bytes:
    """A compressed BLS12-381 G1 point (48 bytes) as x then y (96 bytes), as DrandBeacon wants it.
    The contract verifies the signature, so a wrong point only makes the call fail."""
    if len(signature) != 48 or signature[0] & 0xC0 != 0x80:
        raise ValueError("not a compressed point")
    x = int.from_bytes(signature, "big") & ((1 << 381) - 1)
    square = (x * x * x + 4) % _P
    y = pow(square, (_P + 1) // 4, _P)  # p is 3 mod 4
    if x >= _P or y * y % _P != square:
        raise ValueError("not a point on the curve")
    if (y > (_P - 1) // 2) != bool(signature[0] & 0x20):
        y = _P - y
    return x.to_bytes(48, "big") + y.to_bytes(48, "big")


def drand_signature(round_number: int, wait_seconds: float = 900) -> bytes:
    """The signature of a drand quicknet round, waiting until it is published."""
    end = time.monotonic() + wait_seconds
    while True:
        try:
            request = urllib.request.Request(f"{_DRAND}{round_number}", headers={"User-Agent": "spuk-sdk"})
            with _HTTP.open(request, timeout=10) as response:
                return uncompress(bytes.fromhex(json.load(response)["signature"]))
        except (urllib.error.URLError, TimeoutError):
            pass  # not published yet, or network trouble
        if time.monotonic() >= end:
            raise TimeoutError(f"drand round {round_number} is not available")
        time.sleep(3)


class Entanglement(Escrow):
    """A SpukEntanglement contract. It also serves every "buyer confirms" call of Escrow.

    Buyer: create_entangled, then send the seller the task id, program, input and task secret
    over a Link. Seller: check_entangled_offer, commit_result, assign, send_package, reveal.
    """

    ABI = ENTANGLEMENT_ABI

    def create_entangled(self, seller: str, amount: int, fee: int, program: bytes, values: list[str],
                         task_secret: bytes, deadline: int, token: str = ZERO) -> int:
        """Locks the payment and the verifier fee and returns the task id."""
        self._approve(token, amount + fee)
        receipt = self._send("createEntangled", seller, token, amount, fee, TERMS, program_hash(program),
                             input_hash(values, task_secret), deadline,
                             value=amount + fee if token == ZERO else 0)
        for log in receipt["logs"]:
            if log["address"] == self.contract.address:
                return self.contract.events.Created().process_log(log)["args"]["id"]
        raise RuntimeError("the task was not created")

    def entangled(self, task_id: int) -> dict:
        values = self.contract.functions.getEntangled(task_id).call()
        return dict(zip((part["name"] for part in _STRUCT), values))

    def state(self, task_id: int) -> int:
        """SpukEscrow.State: 4 is closed, 9 is escalated to the arbiter."""
        return self._task(task_id)[8]

    def check_entangled_offer(self, task_id: int, amount: int, fee: int, program: bytes, values: list[str],
                              task_secret: bytes, token: str = ZERO) -> None:
        """The seller calls this before doing any work."""
        _, seller, paid_token, locked, _, _, _, deadline, state = self._task(task_id)
        extra = self.entangled(task_id)
        if state != SEALED or deadline <= self._w3.eth.get_block("latest")["timestamp"]:
            raise ValueError("the task is not open")
        if seller != self.account:
            raise ValueError("the task is for another seller")
        if paid_token.lower() != token.lower() or locked != amount:
            raise ValueError("the locked payment differs")
        if extra["fee"] != fee:
            raise ValueError("the verifier fee differs")
        if extra["programHash"] != program_hash(program):
            raise ValueError("the program differs")
        if extra["inputHash"] != input_hash(values, task_secret):
            raise ValueError("the input differs")

    def commit_result(self, task_id: int, result: bytes, task_secret: bytes) -> bytes:
        """Commits to the result without showing its digest. Keep the returned salt for reveal."""
        salt = secrets.token_bytes(32)
        self._send("commitResult", task_id, self._commitment(task_id, digest(result, task_secret), salt))
        return salt

    def assign(self, task_id: int, signature: bytes | None = None) -> None:
        """Picks the two verifiers with the drand signature of the task's round. Anyone may call."""
        self._send("assign", task_id, signature or drand_signature(self.entangled(task_id)["round"]))

    def send_package(self, task_id: int, registry: str, program: bytes, values: list[str],
                     task_secret: bytes) -> None:
        """Seller, after assign: sends both verifiers the task."""
        if self.state(task_id) != ASSIGNED:
            raise ValueError("no verifiers are waiting for this task")
        info = self._w3.eth.contract(address=Web3.to_checksum_address(registry), abi=_REGISTRY_ABI).functions.info
        message = {"program": "0x" + program.hex(), "input": values, "taskSecret": "0x" + task_secret.hex(),
                   "id": str(task_id)}
        for verifier in self.entangled(task_id)["verifier"]:
            key_hash, endpoint = info(verifier).call()
            relay, _, inbox = endpoint.rpartition("/inbox/")
            RelayBox(relay)  # refuses plain http to another machine
            with _HTTP.open(urljoin(endpoint, f"/key/0x{key_hash.hex()}"), timeout=30) as response:
                public_key = response.read(4096)
            if bytes(Web3.keccak(public_key)) != key_hash:
                raise ValueError("the key is not the registered one")
            request = urllib.request.Request(endpoint, data=seal_package(public_key, message), method="POST")
            with _HTTP.open(request, timeout=30) as response:
                if response.status != 201:
                    raise RuntimeError("the relay refused the message")

    def reveal(self, task_id: int, result: bytes, task_secret: bytes, salt: bytes) -> None:
        """Seller, once both verifiers have committed (state 8). The last reveal pays."""
        self._send("reveal", task_id, digest(result, task_secret), salt)

    def timeout(self, task_id: int) -> None:
        """After the deadline of the current step. Anyone may call."""
        self._send("timeout", task_id)

    def _commitment(self, task_id: int, result_digest: bytes, salt: bytes) -> bytes:
        """H(digest, salt, seller, id), as the contract computes it."""
        return bytes(Web3.keccak(self._w3.codec.encode(
            ["bytes32", "bytes32", "address", "uint256"], [result_digest, salt, self.account, task_id])))

    def _send(self, name: str, *args, value: int = 0):
        call = getattr(self.contract.functions, name)(*args)
        tx = {"from": self.account, "value": value}
        tx["gas"] = call.estimate_gas(tx) + _GAS_HEADROOM  # reverts here if not allowed
        return self._wait(call.transact(tx))
