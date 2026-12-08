"""Client for the local development API, the Python form of backend/src/sdk.ts."""

import json
import secrets
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Protocol
from urllib.parse import quote, urlsplit

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey


class CommitmentScheme(Protocol):
    """Commitments. The hash and the byte encoding are not settled."""

    def validator(self, result: bytes, salt: bytes, validator_id: str) -> bytes: ...

    def seller(self, result: bytes, salt: bytes) -> bytes: ...


class ApiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class TaskView:
    id: str
    status: str  # open | accepted | failed
    round: str  # quorum | committee | challenge
    phase: str  # commit | reveal | window
    deadline: int
    settlement: str  # locked | released | refunded
    height: int


@dataclass(frozen=True)
class Assignment:
    id: str
    phase: str
    deadline: int
    program_hash: str
    encrypted_input_ref: str
    committed: bool
    revealed: bool


@dataclass(frozen=True)
class Opening:
    """Secret until reveal. Keep it: without it a commitment cannot be revealed."""

    result: bytes = field(repr=False)
    salt: bytes = field(repr=False)


@dataclass(frozen=True)
class EscrowView:
    id: str
    buyer: str
    seller: str
    amount: int = field(repr=False)
    timeout_height: int
    state: str  # locked | committed | revealed | paid | refunded | expired
    result: bytes | None = field(default=None, repr=False)  # buyer only, after payment
    task_id: str | None = None  # the task that verifies the work, once the seller has committed


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class SpukClient:
    def __init__(self, base_url: str) -> None:
        url = urlsplit(base_url)
        # The development API has no transport security, so only loopback is allowed.
        if url.scheme != "http" or url.hostname not in ("127.0.0.1", "localhost"):
            raise ValueError("only a local development API is supported")
        self._base = f"http://{url.hostname}:{url.port or 80}"
        # No proxy and no redirect: a request must not leave this machine.
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)

    def request(self, path: str, body: dict | None = None) -> dict:
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(self._base + path, data=data, headers={"content-type": "application/json"})
        try:
            with self._opener.open(request, timeout=30) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            with error:
                try:
                    message = json.load(error).get("error", "request failed")
                except ValueError:
                    message = "request failed"
            raise ApiError(error.code, message) from None

    def post_task(self, program_hash: str, encrypted_input_ref: str, amount: int) -> str:
        body = {"programHash": program_hash, "encryptedInputRef": encrypted_input_ref, "amount": str(amount)}
        return self.request("/tasks", body)["id"]

    def get_task(self, task_id: str) -> TaskView:
        return TaskView(**self.request(f"/tasks/{quote(task_id, safe='')}"))

    def height(self) -> int:
        return self.request("/height")["height"]


class _Signer:
    """An identity that signs requests, and builds openings for its own commitments."""

    _id_field: str

    def __init__(self, client: SpukClient, agent_id: str, private_key: Ed25519PrivateKey,
                 scheme: CommitmentScheme) -> None:
        self.id = agent_id
        self._client = client
        self._key = private_key
        self._scheme = scheme

    def prepare(self, result: bytes) -> Opening:
        """A fresh 256-bit salt each call. Store the opening before sending the commitment."""
        return Opening(bytes(result), secrets.token_bytes(32))

    def _signed(self, path: str, data: dict) -> dict:
        payload = json.dumps({self._id_field: self.id, **data})
        signature = self._key.sign(f"spuk-dev-api\n{path}\n{payload}".encode())
        return self._client.request(path, {"payload": payload, "signature": signature.hex()})


class ValidatorAgent(_Signer):
    _id_field = "validatorId"

    def assignments(self) -> list[Assignment]:
        tasks = self._signed("/assignments", {"height": self._client.height()})["tasks"]
        return [Assignment(t["id"], t["phase"], t["deadline"], t["programHash"], t["encryptedInputRef"],
                           t["committed"], t["revealed"]) for t in tasks]

    def commit(self, task_id: str, opening: Opening) -> None:
        commitment = self._scheme.validator(opening.result, opening.salt, self.id)
        self._signed(f"/tasks/{quote(task_id, safe='')}/commit", {"commitment": commitment.hex()})

    def reveal(self, task_id: str, opening: Opening) -> None:
        self._signed(f"/tasks/{quote(task_id, safe='')}/reveal",
                     {"result": opening.result.hex(), "salt": opening.salt.hex()})


class TradingAgent(_Signer):
    """A buyer or seller using the sealed escrow."""

    _id_field = "agentId"

    def open_escrow(self, seller: str, amount: int, timeout_height: int,
                    program_hash: str | None = None, encrypted_input_ref: str | None = None) -> str:
        """Name both the program and the input to have validators verify the work before payment."""
        work = {"programHash": program_hash, "encryptedInputRef": encrypted_input_ref}
        return self._signed("/escrows", {
            **{key: value for key, value in work.items() if value is not None},
            "seller": seller, "amount": str(amount), "timeoutHeight": timeout_height,
            "height": self._client.height(),
            "nonce": secrets.token_hex(16),  # keeps two equal requests distinct
        })["id"]

    def commit(self, escrow_id: str, opening: Opening) -> None:
        commitment = self._scheme.seller(opening.result, opening.salt)
        self._signed(f"/escrows/{quote(escrow_id, safe='')}/commit", {"commitment": commitment.hex()})

    def reveal(self, escrow_id: str, opening: Opening) -> None:
        self._signed(f"/escrows/{quote(escrow_id, safe='')}/reveal",
                     {"result": opening.result.hex(), "salt": opening.salt.hex()})

    def view(self, escrow_id: str) -> EscrowView:
        view = self._signed(f"/escrows/{quote(escrow_id, safe='')}/view", {"height": self._client.height()})
        result = view.get("result")
        return EscrowView(view["id"], view["buyer"], view["seller"], int(view["amount"]), view["timeoutHeight"],
                          view["state"], None if result is None else bytes.fromhex(result), view.get("taskId"))
