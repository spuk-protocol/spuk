// The task id as people write it: "SPUK-" and 12 characters of Crockford base32 (no I, L, O or U).
// It is the same number the contract uses, so nothing has to be looked up. See SpukEscrow.taskCode.

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function taskCode(id: bigint | string): string {
  let rest = BigInt(id);
  if (rest < 0n || rest >= 1n << 60n) throw new Error('not a task id');
  let code = '';
  for (let i = 0; i < 12; i++, rest >>= 5n) code = ALPHABET[Number(rest & 31n)] + code;
  return `SPUK-${code}`;
}

/** Reads a code, or the plain number a block explorer shows. O counts as 0, I and L as 1. */
export function parseTaskId(text: string): bigint {
  const clean = text.trim().toUpperCase();
  if (/^[1-9]\d{0,30}$/.test(clean)) return BigInt(clean);
  const code = /^SPUK-([0-9A-TV-Z]{12})$/.exec(clean)?.[1]?.replace(/O/g, '0').replace(/[IL]/g, '1');
  if (!code) throw new Error('not a task id: it looks like SPUK-28T5CY4GNF6Y');
  return [...code].reduce((id, letter) => id * 32n + BigInt(ALPHABET.indexOf(letter)), 0n);
}
