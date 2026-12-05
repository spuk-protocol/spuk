// Validator openings on disk, so that a restarted worker can still reveal.
// An opening is secret until reveal, so each record is sealed with AES-256-GCM.
// The 32-byte key is supplied by the caller and is never written here; keep it
// outside the data directory. The record is bound to one validator and one task.
//
// A write goes to a temporary file, is flushed, then renamed over the target, so
// a crashed process leaves the old record or the new one, never half of one.
// shortcut: the directory entry is not flushed (Node cannot do that on Windows),
// so a power cut may lose the latest rename; revisit before real stake is at risk.

import { createHash, randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { SEAL_VERSION, seal, sealingKey, unseal } from './sealed.ts';

export interface StoredOpening {
  /** The task references tell apart two tasks that happen to share an id. */
  programHash: string;
  encryptedInputRef: string;
  result: Buffer;
  salt: Buffer;
}

export interface OpeningStore {
  load(taskId: string): Promise<StoredOpening | undefined>;
  /** Returns only after the record is on disk. */
  save(taskId: string, opening: StoredOpening): Promise<void>;
  remove(taskId: string): Promise<void>;
}

/** The record exists but cannot be trusted: damaged, wrong key or misplaced. */
export class CorruptOpeningError extends Error {}

export class FileOpeningStore implements OpeningStore {
  #directory: string;
  #validatorId: string;
  #key: KeyObject;

  constructor(directory: string, validatorId: string, key: Buffer) {
    this.#directory = directory;
    this.#validatorId = validatorId;
    this.#key = sealingKey(key);
  }

  /** Public so that operators and tests can find a record. The id is hashed: it comes from the server. */
  pathFor(taskId: string): string {
    return join(this.#directory, `${createHash('sha256').update(this.#binding(taskId)).digest('hex')}.opening`);
  }

  async load(taskId: string): Promise<StoredOpening | undefined> {
    let file: Buffer;
    try {
      file = await readFile(this.pathFor(taskId));
    } catch (error) {
      // Only "not there" means absent. Any other read error must not look like it.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      const record = JSON.parse(unseal(this.#key, this.#aad(taskId), file)) as Record<string, string>;
      return {
        programHash: record.programHash,
        encryptedInputRef: record.encryptedInputRef,
        result: Buffer.from(record.result, 'hex'),
        salt: Buffer.from(record.salt, 'hex'),
      };
    } catch {
      throw new CorruptOpeningError('stored opening cannot be read');
    }
  }

  async save(taskId: string, { programHash, encryptedInputRef, result, salt }: StoredOpening): Promise<void> {
    const plain = JSON.stringify({ programHash, encryptedInputRef, result: result.toString('hex'), salt: salt.toString('hex') });
    const sealed = seal(this.#key, this.#aad(taskId), plain);

    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const target = this.pathFor(taskId);
    const temporary = `${target}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(sealed);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true }); // already gone after a successful rename
    }
  }

  async remove(taskId: string): Promise<void> {
    await rm(this.pathFor(taskId), { force: true });
  }

  #binding(taskId: string): string {
    return JSON.stringify([this.#validatorId, taskId]);
  }

  #aad(taskId: string): string {
    return `spuk-opening\n${SEAL_VERSION}\n${this.#binding(taskId)}`;
  }
}
