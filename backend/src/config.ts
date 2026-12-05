/** Sizes of the validator pair and of the committee that settles a dispute. */
export const PAIR_SIZE = 2;
export const COMMITTEE_SIZE = 5;
export const COMMITMENT_BYTES = 32;

/** Timeouts in blocks. No value is settled, so there is no default. */
export interface Windows {
  commitWindowBlocks: number;
  revealWindowBlocks: number;
}

export function checkPositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
  return value;
}
