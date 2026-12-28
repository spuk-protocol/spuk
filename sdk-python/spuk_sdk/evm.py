"""Agent calls to the SpukEscrow contract (buyer confirms mode) and the relay link.
The Python form of backend/src/evm-escrow.ts, relay.ts and evm-link.ts. No independent audit.

Needs requirements-evm.txt. No keys are handled here: `account` is an address that the
given Web3 object can already sign for.
"""

import base64
import json
import re
import secrets
import time
import urllib.error
from urllib.parse import urlsplit
import urllib.request

from web3 import Web3

from .channel import Answer, Identity, Offer, accept_offer, complete_offer, create_offer

ZERO = "0x" + "00" * 20
_OPEN = 1
_AEAD = "xchacha20-poly1305"


def _fn(name: str, inputs: str = "", outputs: str = "", mutability: str = "nonpayable") -> dict:
    def params(text):
        return [dict(zip(("type", "name"), (part.split() + [""])[:2])) for part in text.split(",") if part]

    return {"type": "function", "name": name, "inputs": params(inputs), "outputs": params(outputs),
            "stateMutability": mutability}


ESCROW_ABI = [
    _fn("createTask", "address seller,address token,uint256 amount,bytes32 termsHash,uint64 deadline",
        "uint256", "payable"),
    _fn("deliver", "uint256 id,bytes32 resultDigest"),
    _fn("release", "uint256 id"),
    _fn("dispute", "uint256 id", mutability="payable"),
    _fn("resolve", "uint256 id,bool paySeller"),
    _fn("expire", "uint256 id"),
    _fn("withdraw", "address token"),
    _fn("bondBps", outputs="uint16", mutability="view"),
    _fn("credit", "address token,address account", "uint256", "view"),
    _fn("tasks", "uint256 id",
        "address buyer,address seller,address token,uint256 amount,uint256 bond,bytes32 termsHash,"
        "bytes32 resultDigest,uint64 deadline,uint8 state", "view"),
    {"type": "event", "name": "Created", "anonymous": False, "inputs": [
        {"type": kind, "name": name, "indexed": indexed} for kind, name, indexed in (
            ("uint256", "id", True), ("address", "buyer", True), ("address", "seller", True),
            ("address", "token", False), ("uint256", "amount", False), ("bytes32", "termsHash", False))]},
]
# No return value declared: some tokens return nothing.
_APPROVE_ABI = [_fn("approve", "address spender,uint256 amount")]


def digest(data: bytes, task_secret: bytes) -> bytes:
    """d = keccak256(data || taskSecret)."""
    return bytes(Web3.keccak(data + task_secret))


_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"  # Crockford base32: no I, L, O or U


def task_code(task_id: int) -> str:
    """The task id as people write it, as SpukEscrow.taskCode."""
    if not 0 <= task_id < 1 << 60:
        raise ValueError("not a task id")
    return "SPUK-" + "".join(_ALPHABET[task_id >> shift & 31] for shift in range(55, -1, -5))


def parse_task_id(text: str) -> int:
    """Reads a code, or the plain number a block explorer shows. O counts as 0, I and L as 1."""
    clean = text.strip().upper()
    if re.fullmatch(r"[1-9][0-9]{0,30}", clean):
        return int(clean)
    if not re.fullmatch(r"SPUK-[0-9A-TV-Z]{12}", clean):
        raise ValueError("not a task id: it looks like SPUK-28T5CY4GNF6Y")
    task_id = 0
    for letter in clean[5:].translate(str.maketrans("OIL", "011")):
        task_id = task_id * 32 + _ALPHABET.index(letter)
    return task_id


class Escrow:
    ABI = ESCROW_ABI

    def __init__(self, w3: Web3, account: str, address: str) -> None:
        self._w3 = w3
        self.account = Web3.to_checksum_address(account)
        self.contract = w3.eth.contract(address=Web3.to_checksum_address(address), abi=self.ABI)

    def create_task(self, seller: str, amount: int, terms_hash: bytes, deadline: int, token: str = ZERO) -> int:
        """Locks ETH, or an ERC-20 token, for `seller` and returns the task id."""
        self._approve(token, amount)
        receipt = self._send("createTask", seller, token, amount, terms_hash, deadline,
                             value=amount if token == ZERO else 0)
        for log in receipt["logs"]:
            if log["address"] == self.contract.address:
                return self.contract.events.Created().process_log(log)["args"]["id"]
        raise RuntimeError("the task was not created")

    def check_offer(self, task_id: int, amount: int, terms_hash: bytes, token: str = ZERO) -> None:
        """The seller calls this before doing any work."""
        _, seller, paid_token, locked, _, terms, _, deadline, state = self._task(task_id)
        if state != _OPEN or deadline <= self._w3.eth.get_block("latest")["timestamp"]:
            raise ValueError("the task is not open")
        if seller != self.account:
            raise ValueError("the task is for another seller")
        if paid_token.lower() != token.lower() or locked != amount:
            raise ValueError("the locked payment differs")
        if terms != terms_hash:
            raise ValueError("the terms differ")

    def deliver(self, task_id: int, result_digest: bytes) -> None:
        self._send("deliver", task_id, result_digest)

    def release(self, task_id: int, result: bytes, task_secret: bytes) -> None:
        """The buyer pays only if the result it received is the one committed on chain."""
        if self._task(task_id)[6] != digest(result, task_secret):
            raise ValueError("the result does not match the committed digest")
        self._send("release", task_id)

    def dispute(self, task_id: int) -> None:
        task = self._task(task_id)
        token, bond = task[2], (task[3] * self.contract.functions.bondBps().call() + 9_999) // 10_000
        self._approve(token, bond)
        self._send("dispute", task_id, value=bond if token == ZERO else 0)

    def resolve(self, task_id: int, pay_seller: bool) -> None:
        self._send("resolve", task_id, pay_seller)

    def expire(self, task_id: int) -> None:
        self._send("expire", task_id)

    def withdraw(self, token: str = ZERO) -> None:
        self._send("withdraw", token)

    def credit(self, account: str, token: str = ZERO) -> int:
        return self.contract.functions.credit(token, account).call()

    def _task(self, task_id: int):
        return self.contract.functions.tasks(task_id).call()

    def _approve(self, token: str, amount: int) -> None:
        if token != ZERO and amount:
            approve = self._w3.eth.contract(address=token, abi=_APPROVE_ABI).functions.approve
            self._wait(approve(self.contract.address, amount).transact({"from": self.account}))

    def _send(self, name: str, *args, value: int = 0):
        call = getattr(self.contract.functions, name)(*args)
        return self._wait(call.transact({"from": self.account, "value": value}))

    def _wait(self, tx_hash):
        receipt = self._w3.eth.wait_for_transaction_receipt(tx_hash)
        if receipt["status"] != 1:
            raise RuntimeError("the transaction failed")
        return receipt


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


_HTTP = urllib.request.build_opener(_NoRedirect)


class RelayBox:
    def __init__(self, relay_url: str, name: str | None = None) -> None:
        parsed = urlsplit(relay_url)
        loopback = parsed.hostname in ("127.0.0.1", "localhost", "::1")
        if not (parsed.scheme == "https" or (parsed.scheme == "http" and loopback)):
            raise ValueError("a remote relay must use https")
        self._url = f"{relay_url}/box/{name or secrets.token_hex(16)}"

    def put(self, message: bytes) -> None:
        with _HTTP.open(urllib.request.Request(self._url, data=message, method="POST"), timeout=30) as response:
            if response.status != 201:
                raise RuntimeError("the relay refused the message")

    def take(self, wait_seconds: float = 0) -> bytes:
        end = time.monotonic() + wait_seconds
        while True:
            with _HTTP.open(self._url, timeout=30) as response:
                if response.status == 200:
                    return response.read(256 * 1024)
                if response.status != 204 or time.monotonic() >= end:
                    raise TimeoutError("no message in the box")
            time.sleep(0.1)


class Link:
    """An encrypted link between two agents over the relay: JSON messages."""

    WAIT = 30

    def __init__(self, session, inbox: RelayBox, outbox: RelayBox) -> None:
        self._session, self._inbox, self._outbox = session, inbox, outbox

    def send(self, value: dict) -> None:
        self._outbox.put(self._session.seal(json.dumps(value).encode()))

    def receive(self) -> dict:
        return json.loads(self._session.open(self._inbox.take(self.WAIT)))


def initiate(inbox: RelayBox, outbox: RelayBox, me: Identity) -> Link:
    state = create_offer()
    outbox.put(state.offer.key)
    answer = json.loads(inbox.take(Link.WAIT))
    session, confirmation = complete_offer(
        state, Answer(base64.b64decode(answer["sealed"]), base64.b64decode(answer["signature"])), _AEAD, me)
    outbox.put(confirmation)
    return Link(session, inbox, outbox)


def respond(inbox: RelayBox, outbox: RelayBox, me: Identity) -> Link:
    answer, confirm = accept_offer(Offer(inbox.take(Link.WAIT)), _AEAD, me)
    outbox.put(json.dumps({"sealed": base64.b64encode(answer.sealed).decode(),
                           "signature": base64.b64encode(answer.signature).decode()}).encode())
    return Link(confirm(inbox.take(Link.WAIT)), inbox, outbox)
