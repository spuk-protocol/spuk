// AES-256-GCM envelope for local files that must not be plaintext on disk.
// Layout: version (1) || nonce (12) || tag (16) || ciphertext.

import { createCipheriv, createDecipheriv, createSecretKey, randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const SEAL_VERSION = 1;
const NONCE = 12;
const TAG = 16;
const HEADER = 1 + NONCE + TAG;

export function sealingKey(key: Buffer): KeyObject {
  if (key.length !== 32) throw new Error('a sealing key must be 32 bytes');
  return createSecretKey(key);
}

export function seal(key: KeyObject, aad: string, plaintext: string): Buffer {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG });
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.of(SEAL_VERSION), nonce, cipher.getAuthTag(), body]);
}

/** Throws on damage, truncation, a wrong key or other associated data. */
export function unseal(key: KeyObject, aad: string, file: Buffer): string {
  if (file.length < HEADER || file[0] !== SEAL_VERSION) throw new Error('bad header');
  const decipher = createDecipheriv('aes-256-gcm', key, file.subarray(1, 1 + NONCE), { authTagLength: TAG });
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(file.subarray(1 + NONCE, HEADER));
  return Buffer.concat([decipher.update(file.subarray(HEADER)), decipher.final()]).toString();
}

/** Flush to a temporary file, then rename: a crash leaves the old file or the new one. */
export function replaceFile(path: string, data: Buffer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const handle = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(handle, data);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
