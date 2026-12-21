"""A Python buyer and seller complete a Proof of Entanglement task with two TypeScript verifiers.

Needs requirements-evm.txt, built contracts, Node, anvil on 127.0.0.1:8545 and, for the full task,
SPUK_WASMTIME (and SPUK_WASMTIME_WSL). Mock beacon, local accounts only.
"""

import importlib.util
import json
import os
import re
import secrets
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
# (func (export "run") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)
PROGRAM = bytes.fromhex("0061736d0100000001070160027f7f017f030201000707010372756e00000a09010700200020016a0b")


def _chain():
    if not importlib.util.find_spec("web3"):
        return None
    from web3 import Web3

    w3 = Web3(Web3.HTTPProvider("http://127.0.0.1:8545"))
    return w3 if w3.is_connected() and w3.eth.chain_id == 31337 else None


W3 = _chain()


@unittest.skipUnless(importlib.util.find_spec("web3"), "needs web3")
class Uncompress(unittest.TestCase):
    def test_real_drand_signatures(self):
        from spuk_sdk.entanglement import _P, uncompress

        source = (ROOT / "contracts" / "test" / "DrandFixtures.sol").read_text()
        points = [bytes.fromhex(found) for found in re.findall(r'hex"([0-9a-fA-F]{192})"', source)]
        self.assertGreaterEqual(len(points), 2)
        for point in points:
            y = int.from_bytes(point[48:], "big")
            flags = 0x80 | (0x20 if y > (_P - 1) // 2 else 0)
            compressed = bytes([point[0] | flags]) + point[1:48]
            self.assertEqual(uncompress(compressed), point)
            # The other sign bit gives the negated point.
            other = uncompress(bytes([compressed[0] ^ 0x20]) + compressed[1:])
            self.assertEqual(int.from_bytes(other[48:], "big"), _P - y)


@unittest.skipUnless(W3 and os.environ.get("SPUK_WASMTIME"), "needs a local anvil and SPUK_WASMTIME")
class Entangled(unittest.TestCase):
    def deploy(self, file, name, *args):
        built = json.loads((ROOT / "contracts" / "out" / file / f"{name}.json").read_text())
        factory = W3.eth.contract(abi=built["abi"], bytecode=built["bytecode"]["object"])
        sent = factory.constructor(*args).transact({"from": self.team})
        address = W3.eth.wait_for_transaction_receipt(sent)["contractAddress"]
        return W3.eth.contract(address=address, abi=built["abi"])

    def test_seller_and_verifiers_are_paid(self):
        from spuk_sdk import evm
        from spuk_sdk.entanglement import ASSIGNED, REVEALING, Entanglement

        self.team, buyer, seller, first, second = W3.eth.accounts[:5]
        registry = self.deploy("VerifierRegistry.sol", "VerifierRegistry", self.team)
        beacon = self.deploy("SpukEntanglement.t.sol", "MockBeacon")
        escrow = self.deploy("SpukEntanglement.sol", "SpukEntanglement", self.team, 500,
                             registry.address, beacon.address).address

        peer = subprocess.Popen([shutil.which("node"), str(Path(__file__).with_name("entanglement_peer.mjs"))],
                                cwd=ROOT / "backend", stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

        def stop():
            peer.stdin.close()
            peer.wait(timeout=30)
            peer.stdout.close()

        self.addCleanup(stop)

        def ask(value):
            peer.stdin.write(json.dumps(value) + "\n")
            peer.stdin.flush()
            return json.loads(peer.stdout.readline())

        for verifier in ask({"escrow": escrow, "verifiers": [first, second]})["verifiers"]:
            W3.eth.wait_for_transaction_receipt(registry.functions.add(
                verifier["address"], verifier["keyHash"], verifier["endpoint"]).transact({"from": self.team}))

        buying, selling = Entanglement(W3, buyer, escrow), Entanglement(W3, seller, escrow)
        secret, values, amount, fee = secrets.token_bytes(32), ["2", "3"], 1000, 20
        deadline = W3.eth.get_block("latest")["timestamp"] + 3600
        task_id = buying.create_entangled(seller, amount, fee, PROGRAM, values, secret, deadline)

        with self.assertRaises(ValueError):
            selling.check_entangled_offer(task_id, amount, fee, PROGRAM, ["9", "9"], secret)
        selling.check_entangled_offer(task_id, amount, fee, PROGRAM, values, secret)
        salt = selling.commit_result(task_id, b"ok:5", secret)
        selling.assign(task_id, secrets.token_bytes(96))  # the mock beacon accepts any bytes
        self.assertEqual(selling.state(task_id), ASSIGNED)
        selling.send_package(task_id, registry.address, PROGRAM, values, secret)

        logs = ask({})["logs"]  # the verifiers run the program and commit
        self.assertEqual(selling.state(task_id), REVEALING, logs)
        selling.reveal(task_id, b"ok:5", secret, salt)
        logs = ask({})["logs"]  # the verifiers reveal and the task settles

        self.assertEqual(selling.state(task_id), 4, logs)
        self.assertEqual(selling.credit(seller, evm.ZERO), amount)
        for who in (first, second):
            self.assertEqual(selling.credit(who), fee // 2)


if __name__ == "__main__":
    unittest.main()
