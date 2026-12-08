// Interfaces for the components that are not settled yet. The core takes these
// as arguments and ships no production implementation of any of them.

/** Commitments. The hash and the byte encoding are not settled. */
export interface CommitmentScheme {
  /** H(result || salt || validator_id), 256-bit output. */
  validator(result: Buffer, salt: Buffer, validatorId: string): Buffer;
  /** H(result || salt), 256-bit output. */
  seller(result: Buffer, salt: Buffer): Buffer;
  /** Known answer of a canary task. Kept apart from the seller form. */
  canary(answer: Buffer, salt: Buffer): Buffer;
}

/** Validator assignment. The randomness source is not settled. */
export interface ValidatorSelector {
  select(taskId: string, eligible: readonly string[], count: number): string[];
}

/** Turns the two shared secrets into channel keys. The construction is not settled. */
export interface KeyCombiner {
  combine(input: { x25519Secret: Buffer; mlkemSecret: Buffer; transcript: Buffer }): {
    initiatorToResponder: Buffer;
    responderToInitiator: Buffer;
  };
}

/** Merkle tree hash. It must suit the proof system, which is not chosen. */
export interface TreeHasher {
  /** Value of an unused leaf position. */
  readonly empty: Buffer;
  leaf(data: Buffer): Buffer;
  node(left: Buffer, right: Buffer): Buffer;
}

/** Zero-knowledge proof checks. No proof system or circuit is chosen. */
export interface ProofVerifier {
  /** The prover is a registered agent in good standing, without saying which one. */
  membership(statement: { root: Buffer; context: string; nullifier: Buffer }, proof: Buffer): boolean;
  /** JoinSplit: the inputs exist under root, are unspent by their owner, and value is conserved. */
  transfer(statement: { root: Buffer; nullifiers: Buffer[]; commitments: Buffer[] }, proof: Buffer): boolean;
}

/** Proof that a locked escrow note moved into a note of the right party. */
export interface SettleVerifier {
  settle(statement: { locked: Buffer; out: Buffer; refund: boolean }, proof: Buffer): boolean;
}

/**
 * Runs a task. It must be a deterministic WASM sandbox with no network and fixed
 * gas. The runtime and input decryption are not settled.
 */
export interface TaskExecutor {
  execute(task: { programHash: string; encryptedInputRef: string }): Promise<Buffer>;
}

// Not declared yet, because no code calls them: input encryption, canary
// generation, channel peer authentication, slash amounts.
