// Agent calls to the SpukEscrow contract (buyer confirms mode). Not audited: no real funds.

import { concatHex, keccak256, parseAbi, parseEventLogs, zeroAddress } from 'viem';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';

export const escrowAbi = parseAbi([
  'function createTask(address seller, address token, uint256 amount, bytes32 termsHash, uint64 deadline) payable returns (uint256)',
  'function deliver(uint256 id, bytes32 resultDigest)',
  'function release(uint256 id)',
  'function withdraw(address token)',
  'function dispute(uint256 id) payable',
  'function resolve(uint256 id, bool paySeller)',
  'function expire(uint256 id)',
  'function bondBps() view returns (uint16)',
  'function tasks(uint256) view returns (address buyer, address seller, address token, uint256 amount, uint256 bond, bytes32 termsHash, bytes32 resultDigest, uint64 deadline, uint8 state)',
  'function credit(address token, address account) view returns (uint256)',
  'event Created(uint256 indexed id, address indexed buyer, address indexed seller, address token, uint256 amount, bytes32 termsHash)',
]);

/** d = keccak256(data || taskSecret). The 32 byte secret stops guessing from the digest. */
export const digest = (data: Hex, taskSecret: Hex): Hex => keccak256(concatHex([data, taskSecret]));

const OPEN = 1;
// No return value declared: some tokens return nothing.
// shortcut: tokens that need the allowance reset to zero first are not handled; add that if one is listed.
const approveAbi = parseAbi(['function approve(address spender, uint256 amount)']);

export class Escrow {
  #client: PublicClient;
  #wallet: WalletClient<Transport, Chain, Account>;
  readonly address: Address;

  constructor(client: PublicClient, wallet: WalletClient<Transport, Chain, Account>, address: Address) {
    this.#client = client;
    this.#wallet = wallet;
    this.address = address;
  }

  /** Locks ETH, or an ERC-20 `token`, for `seller` and returns the task id. */
  async createTask(seller: Address, amount: bigint, termsHash: Hex, deadline: bigint, token: Address = zeroAddress): Promise<bigint> {
    await this.#approve(token, amount);
    const logs = await this.#send('createTask', [seller, token, amount, termsHash, deadline], token === zeroAddress ? amount : 0n);
    const [created] = parseEventLogs({ abi: escrowAbi, eventName: 'Created', logs: logs.filter((log) => log.address.toLowerCase() === this.address.toLowerCase()) });
    if (!created) throw new Error('the task was not created');
    return created.args.id;
  }

  /** The seller calls this before doing any work: is the money really locked for these terms? */
  async checkOffer(id: bigint, expected: { amount: bigint; termsHash: Hex; token?: Address }): Promise<void> {
    const [, seller, token, amount, , termsHash, , deadline, state] = await this.#task(id);
    const { timestamp } = await this.#client.getBlock();
    if (state !== OPEN || deadline <= timestamp) throw new Error('the task is not open');
    if (seller.toLowerCase() !== this.#wallet.account.address.toLowerCase()) throw new Error('the task is for another seller');
    if (token.toLowerCase() !== (expected.token ?? zeroAddress).toLowerCase() || amount !== expected.amount) throw new Error('the locked payment differs');
    if (termsHash !== expected.termsHash) throw new Error('the terms differ');
  }

  async deliver(id: bigint, resultDigest: Hex): Promise<void> {
    await this.#send('deliver', [id, resultDigest]);
  }

  /** The buyer pays only if the result it received is the one committed on chain. */
  async release(id: bigint, result: Hex, taskSecret: Hex): Promise<void> {
    const task = await this.#task(id);
    if (task[6] !== digest(result, taskSecret)) throw new Error('the result does not match the committed digest');
    await this.#send('release', [id]);
  }

  /** The buyer contests a delivery and posts the bond, in the currency of the task. */
  async dispute(id: bigint): Promise<void> {
    const [, , token, amount] = await this.#task(id);
    const bondBps = await this.#client.readContract({ address: this.address, abi: escrowAbi, functionName: 'bondBps' });
    const bond = (amount * BigInt(bondBps) + 9_999n) / 10_000n; // rounded up, as the contract
    await this.#approve(token, bond);
    await this.#send('dispute', [id], token === zeroAddress ? bond : 0n);
  }

  /** Arbiter only. */
  async resolve(id: bigint, paySeller: boolean): Promise<void> {
    await this.#send('resolve', [id, paySeller]);
  }

  /** Anyone may call once the current deadline has passed. */
  async expire(id: bigint): Promise<void> {
    await this.#send('expire', [id]);
  }

  async withdraw(token: Address = zeroAddress): Promise<void> {
    await this.#send('withdraw', [token]);
  }

  #task(id: bigint) {
    return this.#client.readContract({ address: this.address, abi: escrowAbi, functionName: 'tasks', args: [id] });
  }

  async #approve(token: Address, amount: bigint): Promise<void> {
    if (token === zeroAddress || amount === 0n) return;
    const { request } = await this.#client.simulateContract({
      account: this.#wallet.account, address: token, abi: approveAbi, functionName: 'approve', args: [this.address, amount],
    });
    await this.#confirm(await this.#wallet.writeContract(request));
  }

  async #send(functionName: string, args: unknown[], value?: bigint) {
    const { request } = await this.#client.simulateContract({
      account: this.#wallet.account, address: this.address, abi: escrowAbi, functionName, args, value,
    } as never);
    return this.#confirm(await this.#wallet.writeContract(request as never));
  }

  async #confirm(hash: Hex) {
    const receipt = await this.#client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`transaction ${hash} failed`);
    return receipt.logs;
  }
}
