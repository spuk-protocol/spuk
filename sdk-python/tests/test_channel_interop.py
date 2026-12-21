"""The Python and Node.js channels must work together, in both directions."""

import importlib.util
import json
import shutil
import subprocess
import unittest
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat, load_der_public_key

from spuk_sdk import Answer, Identity, Offer, accept_offer, complete_offer, create_offer

AEADS = ("chacha20-poly1305", "aes-256-gcm")
if importlib.util.find_spec("nacl"):  # requirements-evm.txt
    AEADS += ("xchacha20-poly1305",)


class NodePeer:
    def __init__(self):
        self.process = subprocess.Popen(
            [shutil.which("node"), str(Path(__file__).with_name("node_peer.mjs"))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

    def __call__(self, cmd, **args):
        self.process.stdin.write(json.dumps({"cmd": cmd, **args}) + "\n")
        self.process.stdin.flush()
        return json.loads(self.process.stdout.readline())

    def close(self):
        self.process.stdin.close()
        self.process.wait(timeout=30)
        self.process.stdout.close()


class ChannelInterop(unittest.TestCase):
    def setUp(self):
        self.node = NodePeer()
        self.addCleanup(self.node.close)
        key = Ed25519PrivateKey.generate()
        self.me = Identity(key, load_der_public_key(bytes.fromhex(self.node("identity")["key"])))
        self.mine = key.public_key().public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo).hex()

    def python_initiates(self, aead):
        state = create_offer()
        reply = self.node("accept", key=state.offer.key.hex(), aead=aead, peer=self.mine)
        answer = Answer(bytes.fromhex(reply["sealed"]), bytes.fromhex(reply["signature"]))
        session, confirmation = complete_offer(state, answer, aead, self.me)
        self.assertEqual(self.node("confirm", confirmation=confirmation.hex()), {})
        return session

    def node_initiates(self, aead):
        offer = Offer(bytes.fromhex(self.node("offer")["key"]))
        answer, confirm = accept_offer(offer, aead, self.me)
        done = self.node("complete", sealed=answer.sealed.hex(), signature=answer.signature.hex(), aead=aead,
                         peer=self.mine)
        return confirm(bytes.fromhex(done["confirmation"]))

    def test_both_directions_and_both_ciphers(self):
        for aead in AEADS:
            for connect in (self.python_initiates, self.node_initiates):
                with self.subTest(aead=aead, connect=connect.__name__):
                    session = connect(aead)
                    for text in (b"terms", b"", b"terms", b"x" * 5000):  # the counters move together
                        sealed = session.seal(text)
                        self.assertEqual(self.node("open", data=sealed.hex()), {"data": text.hex()})
                        back = bytes.fromhex(self.node("seal", data=text.hex())["data"])
                        self.assertEqual(session.open(back), text)
                    self.assertIn("error", self.node("open", data=sealed.hex()))  # replay at Node
                    with self.assertRaises(InvalidTag):
                        session.open(back)  # replay at Python

    def test_changed_messages_and_ciphertexts_fail_on_both_sides(self):
        for aead in AEADS:
            for connect in (self.python_initiates, self.node_initiates):
                with self.subTest(aead=aead, connect=connect.__name__):
                    session = connect(aead)
                    changed = bytearray(session.seal(b"terms"))
                    changed[0] ^= 1
                    self.assertIn("error", self.node("open", data=changed.hex()))
                    from_node = bytearray.fromhex(self.node("seal", data=b"ok".hex())["data"])
                    from_node[-1] ^= 1
                    with self.assertRaises(InvalidTag):
                        session.open(bytes(from_node))

    def test_an_impostor_is_refused_on_both_sides(self):
        impostor = Identity(Ed25519PrivateKey.generate(), self.me.peer)
        offer = Offer(bytes.fromhex(self.node("offer")["key"]))
        answer, _ = accept_offer(offer, "aes-256-gcm", impostor)
        self.assertIn("error", self.node("complete", sealed=answer.sealed.hex(), signature=answer.signature.hex(),
                                         aead="aes-256-gcm", peer=self.mine))
        _, confirm = accept_offer(offer, "aes-256-gcm", self.me)
        with self.assertRaises(ValueError):
            confirm(bytes(64))
        state = create_offer()
        reply = self.node("accept", key=state.offer.key.hex(), aead="aes-256-gcm", peer=self.mine)
        changed = bytearray.fromhex(reply["sealed"])
        changed[0] ^= 1
        forged = Answer(bytes(changed), bytes.fromhex(reply["signature"]))
        with self.assertRaises(ValueError):
            complete_offer(state, forged, "aes-256-gcm", self.me)

    def test_a_malformed_public_key_is_rejected(self):
        short = create_offer().offer.key[1:]
        with self.assertRaises(ValueError):
            accept_offer(Offer(short), "aes-256-gcm", self.me)
        self.assertIn("error", self.node("accept", key=short.hex(), aead="aes-256-gcm", peer=self.mine))


if __name__ == "__main__":
    unittest.main()
