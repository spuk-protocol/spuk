// DEVELOPMENT ONLY. Task programs and inputs as files in a local directory. Inputs
// are PLAINTEXT: encryption for the assigned validators is not implemented, so
// never put private data here. Each file is named by the SHA3-256 of its bytes
// (a provisional choice), checked again on every read.

import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DataUnavailableError, InvalidTaskError } from './config.ts';
import { programHashOf } from './wasm-executor.ts';
import { LIMITS } from './wasm-profile.ts';

const MAX_INPUT_BYTES = 1024;

export class DevContentStore {
  #directory: string;
  constructor(directory: string) {
    this.#directory = directory;
  }

  putProgram(program: Buffer): Promise<string> {
    return this.#put(program, LIMITS.moduleBytes);
  }

  /** Returns the reference to post with the task. */
  putInput(values: bigint[]): Promise<string> {
    return this.#put(Buffer.from(JSON.stringify(values.map(String))), MAX_INPUT_BYTES);
  }

  loadProgram = (programHash: string): Promise<Buffer> => this.#get(programHash, LIMITS.moduleBytes);

  loadInput = async (reference: string): Promise<bigint[]> => {
    // A missing or altered file is a host failure; bytes that match their name are the input.
    const text = (await this.#get(reference, MAX_INPUT_BYTES)).toString('utf8');
    let values: unknown;
    try {
      values = JSON.parse(text);
    } catch {
      throw new InvalidTaskError('input is not a list of integers');
    }
    if (!Array.isArray(values) || !values.every((v) => typeof v === 'string' && /^-?\d{1,20}$/.test(v))) {
      throw new InvalidTaskError('input is not a list of integers');
    }
    return values.map((v) => BigInt(v));
  };

  async #put(bytes: Buffer, limit: number): Promise<string> {
    if (bytes.length > limit) throw new Error('content too large');
    const hash = programHashOf(bytes);
    await mkdir(this.#directory, { recursive: true });
    await writeFile(join(this.#directory, hash), bytes);
    return hash;
  }

  async #get(hash: string, limit: number): Promise<Buffer> {
    // The name comes from a task, so it must not be able to leave the directory.
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new InvalidTaskError('not a content hash');
    const handle = await open(join(this.#directory, hash), 'r').catch((error: NodeJS.ErrnoException) => {
      throw error.code === 'ENOENT' ? new DataUnavailableError('content is not available') : error;
    });
    try {
      // Read at most one byte over the limit, however large the file is.
      const buffer = Buffer.alloc(limit + 1);
      let length = 0;
      for (let read = 1; read > 0 && length < buffer.length; length += read) {
        ({ bytesRead: read } = await handle.read(buffer, length, buffer.length - length, length));
      }
      if (length > limit) throw new InvalidTaskError('content too large');
      const bytes = buffer.subarray(0, length);
      if (programHashOf(bytes) !== hash) throw new DataUnavailableError('content does not match its hash');
      return bytes;
    } finally {
      await handle.close();
    }
  }
}
