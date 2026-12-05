"""DEVELOPMENT ONLY. Must match backend/src/dev-providers.ts. It decides nothing."""

import hashlib


def _sha3(*fields: bytes) -> bytes:
    digest = hashlib.sha3_256()  # provisional hash
    for value in fields:
        digest.update(len(value).to_bytes(8, "big") + value)  # provisional encoding
    return digest.digest()


class DevCommitments:
    def validator(self, result: bytes, salt: bytes, validator_id: str) -> bytes:
        return _sha3(result, salt, validator_id.encode())

    def seller(self, result: bytes, salt: bytes) -> bytes:
        return _sha3(result, salt)
