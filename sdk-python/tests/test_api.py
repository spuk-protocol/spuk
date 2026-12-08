"""The Python SDK against the real Node.js development API, started as a process."""

import json
import os
import shutil
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from spuk_sdk import ApiError, SpukClient, TradingAgent, ValidatorAgent
from spuk_sdk.dev import DevCommitments

BACKEND = Path(__file__).resolve().parents[2] / "backend"
VALIDATORS = [f"v{i}" for i in range(1, 36)]
AGENTS = ["alice", "bob", "eve"]


class Api(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.keys = {name: Ed25519PrivateKey.generate() for name in VALIDATORS + AGENTS}
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)

        def public_keys(file, names):
            path = Path(folder.name) / file
            path.write_text(json.dumps({n: cls.keys[n].public_key().public_bytes(
                Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode() for n in names}))
            return str(path)

        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        env = {**os.environ, "SPUK_DEV_PROVIDERS": "1", "SPUK_COMMIT_WINDOW": "50", "SPUK_REVEAL_WINDOW": "50",
               "SPUK_CHALLENGE_WINDOW": "2",
               "SPUK_PORT": str(port), "SPUK_VALIDATORS": public_keys("validators.json", VALIDATORS),
               "SPUK_AGENTS": public_keys("agents.json", AGENTS)}
        server = subprocess.Popen([shutil.which("node"), "src/main.ts"], cwd=BACKEND, env=env,
                                  stdout=subprocess.PIPE, text=True)
        cls.addClassCleanup(server.stdout.close)
        cls.addClassCleanup(server.wait, 30)
        cls.addClassCleanup(server.terminate)
        assert "SPUK dev API" in server.stdout.readline(), "the API did not start"
        cls.client = SpukClient(f"http://127.0.0.1:{port}")

    def validator(self, name, signer=None):
        return ValidatorAgent(self.client, name, self.keys[signer or name], DevCommitments())

    def trader(self, name):
        return TradingAgent(self.client, name, self.keys[name], DevCommitments())

    def assigned(self, task_id):
        """The validators are chosen at random, so ask every one."""
        found = []
        for name in VALIDATORS:
            agent = self.validator(name)
            found += [(agent, a) for a in agent.assignments() if a.id == task_id]
        return found

    def test_post_commit_reveal_and_payment(self):
        task_id = self.client.post_task("program", "input", 10**20)
        pair = self.assigned(task_id)
        self.assertEqual(len(pair), 3)
        self.assertEqual(pair[0][1].program_hash, "program")
        self.assertEqual(pair[0][1].encrypted_input_ref, "input")
        openings = [(agent, agent.prepare(b"42")) for agent, _ in pair]
        for agent, opening in openings:
            agent.commit(task_id, opening)
        self.assertTrue(all(a.committed and a.phase == "reveal" for _, a in self.assigned(task_id)))
        for agent, opening in openings:
            agent.reveal(task_id, opening)
        self.assertEqual(self.client.get_task(task_id).phase, "window")
        self.client.request("/dev/advance", {"blocks": 3})
        view = self.client.get_task(task_id)
        self.assertEqual((view.status, view.settlement), ("accepted", "released"))

    def test_wrong_opening_is_refused_and_disagreement_goes_to_committee(self):
        task_id = self.client.post_task("program", "input", 1)
        pair = [agent for agent, _ in self.assigned(task_id)]
        openings = [pair[0].prepare(b"right"), pair[1].prepare(b"wrong"), pair[2].prepare(b"right")]
        for agent, opening in zip(pair, openings):
            agent.commit(task_id, opening)
        with self.assertRaises(ApiError) as caught:
            pair[0].reveal(task_id, pair[0].prepare(b"right"))  # other salt
        self.assertEqual(caught.exception.status, 409)
        for agent, opening in zip(pair, openings):
            agent.reveal(task_id, opening)
        self.assertEqual(self.client.get_task(task_id).round, "committee")

    def test_sealed_escrow_gives_the_result_to_the_buyer_only(self):
        alice, bob, eve = (self.trader(n) for n in AGENTS)
        escrow = alice.open_escrow("bob", 10**20, self.client.height() + 20)
        opening = bob.prepare(b"the answer")
        bob.commit(escrow, opening)
        bob.reveal(escrow, opening)
        mine = alice.view(escrow)
        self.assertEqual((mine.state, mine.amount, mine.result), ("paid", 10**20, b"the answer"))
        self.assertIsNone(bob.view(escrow).result)
        with self.assertRaises(ApiError) as caught:
            eve.view(escrow)
        self.assertEqual(caught.exception.status, 404)

    def test_verified_work_is_paid_only_after_validators_agree(self):
        alice, bob = self.trader("alice"), self.trader("bob")
        escrow = alice.open_escrow("bob", 5, self.client.height() + 20, "program", "input")
        self.assertIsNone(alice.view(escrow).task_id)
        opening = bob.prepare(b"42")
        bob.commit(escrow, opening)
        bob.reveal(escrow, opening)
        self.assertEqual((alice.view(escrow).state, alice.view(escrow).result), ("revealed", None))
        task_id = alice.view(escrow).task_id
        pair = [(agent, agent.prepare(b"42")) for agent, _ in self.assigned(task_id)]
        for agent, own in pair:
            agent.commit(task_id, own)
        for agent, own in pair:
            agent.reveal(task_id, own)
        self.client.request("/dev/advance", {"blocks": 3})
        mine = alice.view(escrow)
        self.assertEqual((mine.state, mine.result), ("paid", b"42"))

    def test_half_named_work_is_refused(self):
        with self.assertRaises(ApiError) as caught:
            self.trader("alice").open_escrow("bob", 5, self.client.height() + 20, program_hash="program")
        self.assertEqual(caught.exception.status, 400)

    def test_errors_loopback_only_and_secrets_stay_out_of_repr(self):
        with self.assertRaises(ApiError) as caught:
            self.validator("v1", signer="v2").assignments()
        self.assertEqual(caught.exception.status, 401)
        with self.assertRaises(ApiError):
            self.client.post_task("program", "input", 0)
        with self.assertRaises(ApiError):
            self.client.get_task("../height")
        for url in ("http://example.com", "https://127.0.0.1", "http://127.0.0.1.example.com",
                    "http://127.0.0.1@example.com"):
            with self.assertRaises(ValueError):
                SpukClient(url)
        opening = self.validator("v1").prepare(b"private-result")
        self.assertNotIn("private-result", repr(opening))
        self.assertNotEqual(opening.salt, self.validator("v1").prepare(b"private-result").salt)


if __name__ == "__main__":
    unittest.main()
