"""A Python agent and a TypeScript agent complete a paid task, in both roles.

Needs requirements-evm.txt, built contracts (contracts/out), Node, and anvil on
127.0.0.1:8545. Skipped when anvil or web3 is missing. Local accounts only.
"""

import importlib.util
import json
import secrets
import shutil
import subprocess
import unittest
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat, load_pem_public_key

ROOT = Path(__file__).resolve().parents[2]
RPC = "http://127.0.0.1:8545"


def _chain():
    if not importlib.util.find_spec("web3"):
        return None
    from web3 import Web3

    w3 = Web3(Web3.HTTPProvider(RPC))
    return w3 if w3.is_connected() and w3.eth.chain_id == 31337 else None


W3 = _chain()


@unittest.skipUnless(W3, "needs web3 and a local anvil")
class EvmInterop(unittest.TestCase):
    def setUp(self):
        from spuk_sdk import evm

        self.evm = evm
        self.buyer, self.seller, self.arbiter = W3.eth.accounts[:3]
        self.escrow_address = self.deploy("SpukEscrow.sol", "SpukEscrow", self.arbiter, 500)
        relay = self.node("--input-type=module", "-e",
                          "import { createRelay } from './src/relay.ts';"
                          "const s = createRelay().listen(0, '127.0.0.1', () => console.log(s.address().port));")
        self.relay_url = f"http://127.0.0.1:{int(relay.stdout.readline())}"

    def node(self, *args):
        process = subprocess.Popen([shutil.which("node"), *args], cwd=ROOT / "backend",
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

        def stop():
            process.kill()
            process.wait()
            process.stdin.close()
            process.stdout.close()

        self.addCleanup(stop)
        return process

    def deploy(self, file, name, *args):
        built = json.loads((ROOT / "contracts" / "out" / file / f"{name}.json").read_text())
        factory = W3.eth.contract(abi=built["abi"], bytecode=built["bytecode"]["object"])
        sent = factory.constructor(*args).transact({"from": self.arbiter})
        return W3.eth.wait_for_transaction_receipt(sent)["contractAddress"]

    def pair(self, node_role):
        """Start the TypeScript agent in `node_role`; return it, and this side's link."""
        agent = self.node("src/evm-agent.ts", node_role)
        peer = load_pem_public_key(json.loads(agent.stdout.readline())["publicKey"].encode())
        key = Ed25519PrivateKey.generate()
        to_node, to_python = secrets.token_hex(16), secrets.token_hex(16)
        agent.stdin.write(json.dumps({
            "relayUrl": self.relay_url, "inbox": to_node, "outbox": to_python,
            "peerKey": key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode(),
            "account": self.buyer if node_role == "buyer" else self.seller,
            "seller": self.seller, "escrow": self.escrow_address, "price": str(5 * 10**16),
        }) + "\n")
        agent.stdin.flush()
        connect = self.evm.respond if node_role == "buyer" else self.evm.initiate
        link = connect(self.evm.RelayBox(self.relay_url, to_python), self.evm.RelayBox(self.relay_url, to_node),
                       self.evm.Identity(key, peer))
        return agent, link

    def test_python_seller_with_typescript_buyer(self):
        agent, link = self.pair("buyer")
        escrow = self.evm.Escrow(W3, self.seller, self.escrow_address)
        task = link.receive()
        secret = bytes.fromhex(task["taskSecret"][2:])
        escrow.check_offer(int(task["id"]), 5 * 10**16, self.evm.digest(task["terms"].encode(), secret))
        result = str(sum(task["input"]))
        escrow.deliver(int(task["id"]), self.evm.digest(result.encode(), secret))
        link.send({"result": result})
        self.assertEqual(link.receive(), {"paid": True})
        self.assertEqual(escrow.credit(self.seller), 5 * 10**16)
        escrow.withdraw()
        self.assertEqual(escrow.credit(self.seller), 0)
        self.assertEqual(agent.wait(timeout=30), 0)

    def test_python_buyer_with_typescript_seller(self):
        agent, link = self.pair("seller")
        escrow = self.evm.Escrow(W3, self.buyer, self.escrow_address)
        secret = secrets.token_bytes(32)
        deadline = W3.eth.get_block("latest")["timestamp"] + 3600
        task_id = escrow.create_task(self.seller, 5 * 10**16, self.evm.digest(b"sum", secret), deadline)
        link.send({"id": str(task_id), "terms": "sum", "input": [2, 3], "taskSecret": "0x" + secret.hex()})
        result = link.receive()["result"]
        self.assertEqual(result, "5")
        with self.assertRaises(ValueError):
            escrow.release(task_id, b"6", secret)
        escrow.release(task_id, result.encode(), secret)
        link.send({"paid": True})
        self.assertEqual(agent.wait(timeout=30), 0)
        self.assertEqual(W3.eth.get_balance(self.escrow_address), 0)

    def test_token_dispute_and_missed_deadline(self):
        token_address = self.deploy("DemoToken.sol", "DemoToken")
        token = W3.eth.contract(address=token_address, abi=json.loads(
            (ROOT / "contracts" / "out" / "DemoToken.sol" / "DemoToken.json").read_text())["abi"])
        W3.eth.wait_for_transaction_receipt(token.functions.mint(self.buyer, 1000).transact({"from": self.arbiter}))
        # A token is not accepted until the arbiter sets a limit for it.
        limit = W3.eth.contract(address=self.escrow_address, abi=[{
            "type": "function", "name": "setMaxAmount", "stateMutability": "nonpayable", "outputs": [],
            "inputs": [{"type": "address", "name": "token"}, {"type": "uint256", "name": "max"}]}])
        W3.eth.wait_for_transaction_receipt(limit.functions.setMaxAmount(token_address, 1000).transact({"from": self.arbiter}))
        buyer, seller, arbiter = (self.evm.Escrow(W3, who, self.escrow_address)
                                  for who in (self.buyer, self.seller, self.arbiter))
        terms = self.evm.digest(b"terms", bytes(32))

        def lock():
            deadline = W3.eth.get_block("latest")["timestamp"] + 3600
            task_id = buyer.create_task(self.seller, 100, terms, deadline, token_address)
            seller.check_offer(task_id, 100, terms, token_address)
            with self.assertRaises(ValueError):
                seller.check_offer(task_id, 100, terms)
            return task_id

        disputed = lock()
        seller.deliver(disputed, self.evm.digest(b"bad", bytes(32)))
        buyer.dispute(disputed)
        arbiter.resolve(disputed, False)
        self.assertEqual(buyer.credit(self.buyer, token_address), 105)

        missed = lock()
        W3.provider.make_request("evm_increaseTime", [3601])
        W3.provider.make_request("evm_mine", [])
        seller.expire(missed)
        buyer.withdraw(token_address)
        self.assertEqual(token.functions.balanceOf(self.buyer).call(), 1000)


@unittest.skipUnless(importlib.util.find_spec("web3"), "needs web3")
class TaskCode(unittest.TestCase):
    def test_code_and_number_are_the_same_id(self):
        from spuk_sdk.evm import parse_task_id, task_code

        self.assertEqual(task_code(0x1234567890ABCDE), "SPUK-28T5CY4GNF6Y")  # as in SpukEscrow.t.sol
        for text in ("SPUK-28T5CY4GNF6Y", " spuk-28t5cy4gnf6y ", str(0x1234567890ABCDE)):
            self.assertEqual(parse_task_id(text), 0x1234567890ABCDE)
        self.assertEqual(parse_task_id("SPUK-OOOOOOOOOOIL"), 33)
        for text in ("", "0", "28T5CY4GNF6Y", "SPUK-28T5CY4GNF6", "SPUK-28T5CY4GNF6U"):
            with self.assertRaises(ValueError):
                parse_task_id(text)


if __name__ == "__main__":
    unittest.main()
