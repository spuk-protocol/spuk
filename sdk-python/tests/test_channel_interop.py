"""The Python and Node.js channels must work together, in both directions."""

import json
import shutil
import subprocess
import unittest
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from spuk_sdk import Answer, Offer, accept_offer, complete_offer, create_offer

AEADS = ("chacha20-poly1305", "aes-256-gcm")


class TestCombiner:
    """TEST ONLY combiner. tests/node_peer.mjs has the same one."""

    def combine(self, x25519_secret, mlkem_secret, transcript):
        okm = HKDF(SHA256(), 64, transcript, b"test").derive(x25519_secret + mlkem_secret)
        return okm[:32], okm[32:]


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

    def python_initiates(self, aead, tamper=False):
        state = create_offer()
        reply = self.node("accept", x25519=state.offer.x25519.hex(), mlkem=state.offer.mlkem.hex(), aead=aead)
        ciphertext = bytearray.fromhex(reply["ciphertext"])
        if tamper:
            ciphertext[0] ^= 1
        answer = Answer(bytes.fromhex(reply["x25519"]), bytes(ciphertext))
        return complete_offer(state, answer, TestCombiner(), aead)

    def node_initiates(self, aead, tamper=False):
        reply = self.node("offer")
        offer = Offer(bytes.fromhex(reply["x25519"]), bytes.fromhex(reply["mlkem"]))
        answer, session = accept_offer(offer, TestCombiner(), aead)
        ciphertext = bytearray(answer.ciphertext)
        if tamper:
            ciphertext[0] ^= 1
        self.assertEqual(self.node("complete", x25519=answer.x25519.hex(), ciphertext=ciphertext.hex(), aead=aead), {})
        return session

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

                    broken = connect(aead, tamper=True)  # wrong ML-KEM secret, so other keys
                    self.assertIn("error", self.node("open", data=broken.seal(b"x").hex()))

    def test_a_wrong_key_type_is_rejected(self):
        offer = create_offer().offer
        with self.assertRaises(ValueError):
            accept_offer(Offer(offer.mlkem, offer.mlkem), TestCombiner(), "aes-256-gcm")
        with self.assertRaises(ValueError):
            accept_offer(Offer(offer.x25519, offer.x25519), TestCombiner(), "aes-256-gcm")
        self.assertIn("error", self.node("accept", x25519=offer.mlkem.hex(), mlkem=offer.mlkem.hex(), aead="aes-256-gcm"))


if __name__ == "__main__":
    unittest.main()
