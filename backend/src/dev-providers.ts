// DEVELOPMENT ONLY. Stand-ins so the engine can run before the real components
// exist. They decide nothing and must not become the protocol by default.

import { createHash, randomInt } from 'node:crypto';
import type { CommitmentScheme, TaskExecutor, ValidatorSelector } from './ports.ts';

function sha3(...fields: Buffer[]): Buffer {
  const hash = createHash('sha3-256'); // provisional hash
  for (const field of fields) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(field.length));
    hash.update(length).update(field); // provisional encoding
  }
  return hash.digest();
}

export const devCommitments: CommitmentScheme = {
  validator: (result, salt, validatorId) => sha3(result, salt, Buffer.from(validatorId)),
  seller: (result, salt) => sha3(result, salt),
  canary: (answer, salt) => sha3(Buffer.from('spuk-canary'), answer, salt),
};

/** Local randomness, not a randomness beacon. Never use it in consensus code. */
export const devSelector: ValidatorSelector = {
  select(_taskId, eligible, count) {
    const pool = [...eligible];
    return Array.from({ length: count }, () => pool.splice(randomInt(pool.length), 1)[0]);
  },
};

/** NOT a sandbox: it runs no program and reads no input. Same references, same bytes. */
export const devExecutor: TaskExecutor = {
  execute: async ({ programHash, encryptedInputRef }) => sha3(Buffer.from(programHash), Buffer.from(encryptedInputRef)),
};
