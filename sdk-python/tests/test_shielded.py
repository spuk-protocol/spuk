"""Two Python agents trade through the shielded escrow of the Node.js development API.

Skipped unless SPUK_ZK_NARGO and SPUK_ZK_BB are set (and SPUK_ZK_WSL for WSL).
"""

import json
import os
import shutil
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from spuk_sdk import ApiError, SpukClient
from spuk_sdk.dev import DevCommitments
from spuk_sdk.shielded import Prover, ShieldedWallet, WalletFile

BACKEND = Path(__file__).resolve().parents[2] / "backend"
NARGO, BB = os.environ.get("SPUK_ZK_NARGO"), os.environ.get("SPUK_ZK_BB")


@unittest.skipUnless(NARGO and BB, "the proof tools are not set")
class Shielded(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        validators = Path(folder.name) / "validators.json"
        validators.write_text(json.dumps({f"v{i}": Ed25519PrivateKey.generate().public_key().public_bytes(
            Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode() for i in range(1, 36)}))
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        env = {**os.environ, "SPUK_DEV_PROVIDERS": "1", "SPUK_COMMIT_WINDOW": "5", "SPUK_REVEAL_WINDOW": "5", "SPUK_CHALLENGE_WINDOW": "5",
               "SPUK_PORT": str(port), "SPUK_VALIDATORS": str(validators)}
        server = subprocess.Popen([shutil.which("node"), "src/main.ts"], cwd=BACKEND, env=env,
                                  stdout=subprocess.PIPE, text=True)
        self.addCleanup(server.stdout.close)
        self.addCleanup(server.wait, 30)
        self.addCleanup(server.terminate)
        self.assertIn("SPUK dev API", server.stdout.readline())
        self.client = SpukClient(f"http://127.0.0.1:{port}")
        self.prover = Prover(NARGO, BB, os.environ.get("SPUK_ZK_WSL") or None)
        self.addCleanup(self.prover.close)

    def test_paid_then_refunded(self):
        wallet_key = os.urandom(32)

        def wallet(name, key=wallet_key):
            return ShieldedWallet(self.client, self.prover, DevCommitments(), WalletFile(self.folder / name, key))

        buyer, seller = wallet("buyer"), wallet("seller")
        key = Ed25519PrivateKey.generate()
        buyer.mint(7)  # another note first, so the spent one is not the first leaf
        locked, change = buyer.lock(buyer.mint(100), 40, seller.owner, key.public_key(), 50)
        with self.assertRaisesRegex(ValueError, "too close"):
            seller.check(locked, key.public_key(), 51)
        with self.assertRaisesRegex(ValueError, "not locked"):
            seller.check(locked, Ed25519PrivateKey.generate().public_key(), 10)
        seller.check(locked, key.public_key(), 10)
        salt = seller.commit(locked.id, b"ciphertext", key)
        with self.assertRaises(ApiError):
            seller.claim(locked)  # not revealed yet
        seller.reveal(locked.id, b"ciphertext", salt)
        owner, seller = seller.owner, wallet("seller")  # a restarted agent
        self.assertEqual(seller.owner, owner)
        earned = seller.claim(seller.escrows()[0])
        seller, buyer = wallet("seller"), wallet("buyer")
        self.assertEqual(seller.notes(), [earned])
        self.assertIn(change, buyer.notes())
        with self.assertRaises(InvalidTag):
            wallet("buyer", os.urandom(32))
        self.assertEqual(buyer.view(locked.id)["state"], "paid")

        second, _ = seller.lock(earned, 40, buyer.owner, key.public_key(), 2)
        self.client.request("/dev/advance", {"blocks": 3})
        seller.refund(second)
        self.assertEqual(buyer.view(second.id)["state"], "refunded")
        buyer.lock(change, 60, seller.owner, key.public_key(), 50)
        self.assertEqual(repr(change), "Note()")


if __name__ == "__main__":
    unittest.main()
