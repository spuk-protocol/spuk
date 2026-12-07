/** Sizes of the validator pair and of the committee that settles a dispute. */
export const PAIR_SIZE = 2;
export const COMMITTEE_SIZE = 5;
export const COMMITMENT_BYTES = 32;

/**
 * The result validators commit when the task itself cannot be run. Without it an
 * honest validator would stay silent and be slashed for a fault of the poster.
 */
export const INVALID_TASK = Buffer.from('invalid-task');

/** The program or input is unusable, the same for every validator. Not a host failure. */
export class InvalidTaskError extends Error {}

/** The result a validator commits when it cannot get the program or the input. */
export const DATA_UNAVAILABLE = Buffer.from('data-unavailable');

/** This validator cannot get the data. Others may be able to. */
export class DataUnavailableError extends Error {}

/** Timeouts in blocks. No value is settled, so there is no default. */
export interface Windows {
  commitWindowBlocks: number;
  revealWindowBlocks: number;
}

export function checkPositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
  return value;
}
