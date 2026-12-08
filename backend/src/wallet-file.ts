// A shielded wallet on disk: the spend secret and every note opening, sealed with
// AES-256-GCM. The 32-byte key is supplied by the caller and is never written here.
// An unreadable file is never replaced by an empty wallet.
// shortcut: no protection against two processes using one file, or against an older
// copy being put back; revisit before any value matters.

import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { replaceFile, seal, sealingKey, unseal } from './sealed.ts';

const AAD = 'spuk-wallet\n1';

export interface Note { value: bigint; rho: Buffer }
/** Opening of a locked note. The buyer sends it to the seller off the ledger. */
export interface LockedNote extends Note { id: string; buyer: Buffer; seller: Buffer }

export interface WalletData {
  secret: Buffer;
  notes: (Note & { spent: boolean })[];
  escrows: LockedNote[];
}

export class WalletFile {
  #path: string;
  #key: KeyObject;

  constructor(path: string, key: Buffer) {
    this.#path = path;
    this.#key = sealingKey(key);
  }

  load(): WalletData | undefined {
    let file: Buffer;
    try {
      file = readFileSync(this.#path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      // Byte strings were written as {"hex": ...} and amounts as {"int": ...}.
      return JSON.parse(unseal(this.#key, AAD, file), (_key, v) =>
        v?.hex !== undefined ? Buffer.from(v.hex, 'hex') : v?.int !== undefined ? BigInt(v.int) : v) as WalletData;
    } catch {
      throw new Error('the wallet file is damaged or the key is wrong');
    }
  }

  /** Returns only after the data is on disk. */
  save(data: WalletData): void {
    const text = JSON.stringify(data, function (this: Record<string, unknown>, name, value) {
      const raw = this[name]; // before Buffer's own toJSON
      return Buffer.isBuffer(raw) ? { hex: raw.toString('hex') } : typeof raw === 'bigint' ? { int: raw.toString() } : value;
    });
    replaceFile(this.#path, seal(this.#key, AAD, text));
  }
}
