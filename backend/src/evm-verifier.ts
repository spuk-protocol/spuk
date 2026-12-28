// The verifier side of Proof of Entanglement: open the task package, check it against the
// chain, run the WASM program in Wasmtime, and report the result digest.
// The seller sends the package.

import { randomBytes } from 'node:crypto';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { concatHex, encodeAbiParameters, hexToBytes, keccak256, parseAbi, toHex } from 'viem';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';
import type { Key } from 'hpke';
import { suite } from './channel.ts';
import { digest } from './evm-escrow.ts';
import { post, take } from './relay.ts';
import { WasmtimeExecutor, programHashOf } from './wasm-executor.ts';
import type { WasmtimeOptions } from './wasm-executor.ts';

export const entanglementAbi = parseAbi([
  'struct Entangled { bytes32 programHash; bytes32 inputHash; uint256 fee; bytes32 sellerCommit; bytes32 sellerDigest; uint64 round; address[2] verifier; bytes32[2] commit; bytes32[2] digest; }',
  'function createEntangled(address seller, address token, uint256 amount, uint256 fee, bytes32 termsHash, bytes32 programHash, bytes32 inputHash, uint64 deadline) payable returns (uint256)',
  'function getEntangled(uint256 id) view returns (Entangled)',
  'function commitResult(uint256 id, bytes32 sellerCommit)',
  'function assign(uint256 id, bytes signature)',
  'function commitVerdict(uint256 id, bytes32 verdictCommit)',
  'function reveal(uint256 id, bytes32 digest, bytes32 salt)',
  'function arbitrate(uint256 id, bool paySeller, bool[2] verifierRight)',
  'function timeout(uint256 id)',
  'function taskCount() view returns (uint256)',
  'function taskIds(uint256 n) view returns (uint256)',
  'function credit(address token, address account) view returns (uint256)',
  'function tasks(uint256) view returns (address buyer, address seller, address token, uint256 amount, uint256 bond, bytes32 termsHash, bytes32 resultDigest, uint64 deadline, uint8 state)',
]);

// Both verifiers, and then everyone revealing, send at about the same time. A transaction estimated
// before another one is mined can cost more when it runs: the later one also moves the task on or
// settles it. Unused gas is not charged.
const GAS_HEADROOM = 250_000n;

/** Sends one call to the escrow, waits for it and returns its logs. */
export async function sendEntangled(
  client: PublicClient,
  wallet: WalletClient<Transport, Chain, Account>,
  escrow: Address,
  functionName: string,
  args: unknown[],
  value?: bigint,
) {
  const call = { address: escrow, abi: entanglementAbi, account: wallet.account, functionName, args, value } as never;
  const gas = (await client.estimateContractGas(call)) + GAS_HEADROOM; // reverts here if not allowed
  const hash = await wallet.writeContract({ ...(call as object), chain: wallet.chain, gas } as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${functionName} failed`);
  return receipt.logs;
}

export interface TaskPackage {
  id?: string; // set when the package is sent
  program: Hex;
  input: string[];
  taskSecret: Hex;
}

export interface VerifierKey {
  publicKey: Buffer;
  privateKey: Key;
}

const ENC_BYTES = 1120; // X-Wing encapsulation
const info = Buffer.from('spuk-task-package');

export async function generateVerifierKey(): Promise<VerifierKey> {
  const pair = await suite.GenerateKeyPair(false);
  return { publicKey: Buffer.from(await suite.SerializePublicKey(pair.publicKey)), privateKey: pair.privateKey };
}

/** The registry stores only this hash of the ML-KEM public key. */
export const keyHash = (publicKey: Buffer): Hex => keccak256(toHex(publicKey));

const NONCE_BYTES = 24;
const SEALED_KEY_BYTES = 48; // a 32 byte message key and its tag
const exporter = Buffer.from('spuk-message-key');

/** Hybrid ML-KEM-768 and X25519 to agree a key, XChaCha20-Poly1305 for the message. */
export async function seal(publicKey: Buffer, message: object): Promise<Buffer> {
  const { encapsulatedSecret, ctx } = await suite.SetupSender(await suite.DeserializePublicKey(publicKey), { info });
  const nonce = randomBytes(NONCE_BYTES);
  const box = xchacha20poly1305(await ctx.Export(exporter, 32), nonce).encrypt(Buffer.from(JSON.stringify(message)));
  return Buffer.concat([encapsulatedSecret, nonce, box]);
}

/** Throws when the message is not for this key or was changed. The sender is not authenticated. */
export async function open(key: VerifierKey, sealed: Buffer): Promise<unknown> {
  const enc = sealed.subarray(0, ENC_BYTES);
  let messageKey: Uint8Array;
  let rest = sealed.subarray(ENC_BYTES);
  try {
    // The Python SDK form: HPKE seals a one time key, because `cryptography` has no HPKE export.
    messageKey = await suite.Open(key.privateKey, enc, rest.subarray(0, SEALED_KEY_BYTES), { info });
    rest = rest.subarray(SEALED_KEY_BYTES);
  } catch {
    messageKey = await (await suite.SetupRecipient(key.privateKey, enc, { info })).Export(exporter, 32);
  }
  const plain = xchacha20poly1305(messageKey, rest.subarray(0, NONCE_BYTES)).decrypt(rest.subarray(NONCE_BYTES));
  return JSON.parse(Buffer.from(plain).toString());
}

export const sealPackage = (publicKey: Buffer, task: TaskPackage): Promise<Buffer> => seal(publicKey, task);
export const openPackage = async (key: VerifierKey, sealed: Buffer): Promise<TaskPackage> => (await open(key, sealed)) as TaskPackage;

/** The key hash and inbox address of a recipient: a verifier in the registry, or an agent. */
export interface RegisteredVerifier { keyHash: Hex; endpoint: string }

/** Fetches the recipient's key, checks it against its hash and posts the sealed message. */
export async function sendSealed(to: RegisteredVerifier, message: object): Promise<void> {
  const response = await fetch(new URL(`/key/${to.keyHash}`, to.endpoint), { redirect: 'error' });
  if (response.status !== 200) throw new Error('the recipient has not published its key');
  const publicKey = Buffer.from(await response.arrayBuffer());
  if (keyHash(publicKey) !== to.keyHash) throw new Error('the key is not the registered one');
  await post(to.endpoint, await seal(publicKey, message));
}

/** Seller: send a verifier the package of task `id`. */
export const sendPackage = (to: RegisteredVerifier, id: bigint, task: TaskPackage): Promise<void> =>
  sendSealed(to, { ...task, id: String(id) });

/** Verifier: take packages until the one for task `id`. Anyone can post here, so skip the rest. */
export async function receivePackage(key: VerifierKey, inboxUrl: string, id: bigint, waitMs = 30_000): Promise<TaskPackage> {
  for (;;) {
    const sealed = await take(inboxUrl, waitMs);
    try {
      const task = await openPackage(key, sealed);
      if (task.id === String(id)) return task;
    } catch {
      // not for this key, or not a package
    }
  }
}

export const inputHash = (input: string[], taskSecret: Hex): Hex => digest(toHex(JSON.stringify(input)), taskSecret);
export const programHash = (program: Hex): Hex => `0x${programHashOf(hexToBytes(program))}`;

/** H(digest, salt, who, id), as the contract computes it. */
export const commitment = (resultDigest: Hex, salt: Hex, who: Address, id: bigint): Hex =>
  keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }],
    [resultDigest, salt, who, id],
  ));

export type Runtime = Pick<WasmtimeOptions, 'command' | 'guestPath' | 'fuel'>;

/** Runs the task. Refuses a package the chain does not describe. */
export async function execute(
  runtime: Runtime,
  task: TaskPackage,
  onChain: { programHash: Hex; inputHash: Hex },
): Promise<Buffer> {
  if (programHash(task.program) !== onChain.programHash) throw new Error('the program is not the agreed one');
  if (inputHash(task.input, task.taskSecret) !== onChain.inputHash) throw new Error('the input is not the agreed one');
  const executor = new WasmtimeExecutor({
    ...runtime,
    loadProgram: async () => Buffer.from(hexToBytes(task.program)),
    loadInput: async () => task.input.map(BigInt),
  });
  return executor.execute({ programHash: onChain.programHash.slice(2), encryptedInputRef: '' });
}

/** d = H(result || taskSecret) of running the task. */
export const verdict = async (runtime: Runtime, task: TaskPackage, onChain: { programHash: Hex; inputHash: Hex }): Promise<Hex> =>
  keccak256(concatHex([toHex(await execute(runtime, task, onChain)), task.taskSecret]));

const SEALED = 5;

export interface Offer { seller: Address; token: Address; amount: bigint; fee: bigint; task: TaskPackage }

/**
 * The seller calls this before doing any work. A buyer that locked other hashes than the
 * package it sent would otherwise get the task escalated after the work is done.
 */
export function checkEntangledOffer(
  chain: { seller: Address; token: Address; amount: bigint; deadline: bigint; state: number; programHash: Hex; inputHash: Hex; fee: bigint },
  offer: Offer,
  now: bigint,
): void {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (chain.state !== SEALED || chain.deadline <= now) throw new Error('the task is not open');
  if (!same(chain.seller, offer.seller)) throw new Error('the task is for another seller');
  if (!same(chain.token, offer.token) || chain.amount !== offer.amount) throw new Error('the locked payment differs');
  if (chain.fee !== offer.fee) throw new Error('the verifier fee differs');
  if (chain.programHash !== programHash(offer.task.program)) throw new Error('the program differs');
  if (chain.inputHash !== inputHash(offer.task.input, offer.task.taskSecret)) throw new Error('the input differs');
}
