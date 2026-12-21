// SPUK for agents: both payment modes, buyer and seller, each on its own machine. Test chains only.
// An agent has a wallet, a private folder and a "card" (inbox and key hash on the relay) that the
// other side needs. Task terms, inputs, secrets and results travel sealed to that card; whatever
// arrives is believed only as far as the chain confirms it. Every call returns quickly, so a
// long step is finished by calling it again.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { keccak256, parseAbi, parseEventLogs, toHex, zeroAddress } from 'viem';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';
import { suite } from './channel.ts';
import { drandSignature } from './evm-beacon.ts';
import { Escrow, digest } from './evm-escrow.ts';
import {
  checkEntangledOffer, commitment, entanglementAbi, execute, inputHash, keyHash, open, programHash, sendEntangled, sendPackage, sendSealed,
} from './evm-verifier.ts';
import type { Runtime, TaskPackage, VerifierKey } from './evm-verifier.ts';
import { inboxId, post, take } from './relay.ts';

// SpukEscrow.State
const STATES = ['none', 'open', 'delivered', 'disputed', 'closed', 'sealed', 'committed', 'assigned', 'revealing', 'escalated'] as const;
const [OPEN, SEALED, COMMITTED, ASSIGNED, REVEALING] = [1, 5, 6, 7, 8];
const ZERO = /^0x0+$/;

const registryAbi = parseAbi(['function info(address) view returns (bytes32 keyHash, string endpoint)']);
const createdAbi = parseAbi([
  'event Created(uint256 indexed id, address indexed buyer, address indexed seller, address token, uint256 amount, bytes32 termsHash)',
]);

export interface SpukAgentOptions {
  client: PublicClient;
  wallet: WalletClient<Transport, Chain, Account>;
  /** SpukEntanglement serves both modes. SpukEscrow serves "buyer confirms" only. */
  escrow: Address;
  registry?: Address;
  relayUrl: string;
  /** Private and permanent: the agent's keys and the secrets of its tasks. */
  dir: string;
  /** Needed for Proof of Entanglement sellers. */
  runtime?: Runtime;
  /** The beacon signature of a round, or an error when it is not published yet. */
  signature?: (round: bigint) => Promise<Hex>;
}

/** What this agent knows about one task. Stored in its folder. */
export interface TaskRecord {
  id: string;
  mode: 'confirm' | 'entangled';
  role: 'buyer' | 'seller';
  taskSecret: Hex;
  terms?: string;
  program?: Hex;
  input?: string[];
  /** The other side's card. */
  peer: string;
  result?: string;
  claimed?: Hex;
  sent?: boolean;
}

export interface Status {
  id: string;
  mode?: 'confirm' | 'entangled';
  state: (typeof STATES)[number];
  amountWei: string;
  deadline: string;
  result?: string;
  /** The result matches the digest on chain. */
  verified?: boolean;
  note?: string;
}

export async function createSpukAgent(options: SpukAgentOptions) {
  const { client, wallet, escrow: address, relayUrl, dir, runtime, signature = (round) => drandSignature(round, 0) } = options;
  const me = wallet.account.address;
  const contract = { address, abi: entanglementAbi } as const;
  const escrow = new Escrow(client, wallet, address);

  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'seed'), randomBytes(32), { flag: 'wx', mode: 0o600 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const seed = await readFile(join(dir, 'seed'));
  assert.equal(seed.length, 32, 'the seed file is damaged');
  const derive = (...parts: string[]) => createHash('sha256').update(seed).update(parts.join('/')).digest();
  const pair = await suite.DeriveKeyPair(derive('agent'), false);
  const key: VerifierKey = { publicKey: Buffer.from(await suite.SerializePublicKey(pair.publicKey)), privateKey: pair.privateKey };
  const inboxSecret = derive('agent-inbox').toString('hex').slice(0, 32);
  const card = `${relayUrl}/inbox/${inboxId(inboxSecret)}#${keyHash(key.publicKey)}`;
  const saltFor = (id: string) => `0x${derive('salt', address.toLowerCase(), id).toString('hex')}` as Hex;

  /** Only cards on our own relay: a stranger's text must not choose where we send. */
  const parseCard = (text: string) => {
    const [endpoint, hash] = String(text).split('#');
    assert.ok(endpoint?.startsWith(`${relayUrl}/inbox/`) && /^0x[0-9a-f]{64}$/.test(hash ?? ''), 'not an agent card of this relay');
    return { endpoint: endpoint!, keyHash: hash as Hex };
  };

  async function publish(): Promise<void> {
    const found = await fetch(new URL(`/key/${keyHash(key.publicKey)}`, relayUrl), { redirect: 'error' });
    if (found.status !== 200) await post(`${relayUrl}/key`, key.publicKey);
  }

  const file = (id: string) => join(dir, `task-${address.toLowerCase()}-${id}.json`);
  const save = (record: TaskRecord) => writeFile(file(record.id), JSON.stringify(record), { mode: 0o600 });
  const load = async (id: string): Promise<TaskRecord | undefined> =>
    readFile(file(id), 'utf8').then(JSON.parse, (error) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });

  const read = (id: bigint) => client.readContract({ ...contract, functionName: 'tasks', args: [id] });
  const entangled = (id: bigint) => client.readContract({ ...contract, functionName: 'getEntangled', args: [id] });
  const send = (functionName: string, args: unknown[], value?: bigint) =>
    sendEntangled(client, wallet, address, functionName, args, value);
  const now = async () => (await client.getBlock()).timestamp;

  /** Stores a received task only if the chain says it is ours and locked for exactly this content. */
  async function acceptTask(message: Record<string, unknown>): Promise<void> {
    const { id, mode, taskSecret, terms, program, input, reply } = message as unknown as TaskRecord & { reply: string };
    if (!/^[1-9]\d{0,30}$/.test(id) || !/^0x[0-9a-fA-F]{64}$/.test(taskSecret) || (await load(id))) return;
    parseCard(reply);
    const [, seller, , , , termsHash, , , state] = await read(BigInt(id));
    if (seller.toLowerCase() !== me.toLowerCase()) return;
    if (mode === 'confirm') {
      if (state !== OPEN || typeof terms !== 'string' || digest(toHex(terms), taskSecret) !== termsHash) return;
      await save({ id, mode, role: 'seller', taskSecret, terms, peer: reply });
    } else if (mode === 'entangled' && program && Array.isArray(input)) {
      const extra = await entangled(BigInt(id));
      if (state !== SEALED || programHash(program) !== extra.programHash || inputHash(input, taskSecret) !== extra.inputHash) return;
      await save({ id, mode, role: 'seller', taskSecret, program, input, peer: reply });
    }
  }

  /** Empties the inbox into the folder and lists every task this agent knows. */
  async function inbox(): Promise<TaskRecord[]> {
    await publish();
    for (;;) {
      let sealed: Buffer;
      try {
        sealed = await take(`${relayUrl}/inbox/${inboxSecret}`);
      } catch {
        break; // empty
      }
      try {
        const message = (await open(key, sealed)) as Record<string, unknown>;
        if (message.type === 'task') await acceptTask(message);
        if (message.type === 'result' && /^[1-9]\d{0,30}$/.test(String(message.id))) {
          const record = await load(String(message.id));
          if (record?.role === 'buyer' && typeof message.result === 'string') await save({ ...record, result: message.result });
        }
      } catch {
        // not for us, or nonsense: anyone can post here
      }
    }
    const prefix = `task-${address.toLowerCase()}-`;
    const names = (await readdir(dir)).filter((name) => name.startsWith(prefix));
    return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as TaskRecord));
  }

  async function announce(record: TaskRecord): Promise<void> {
    const { role, peer, ...task } = record;
    await save(record);
    await sendSealed(parseCard(peer), { type: 'task', ...task, reply: card });
  }

  /** Buyer confirms mode: lock the payment and send the seller the terms and the task secret. */
  async function createTask(task: { seller: Address; sellerCard: string; amountWei: bigint; terms: string; seconds: number }): Promise<string> {
    parseCard(task.sellerCard);
    await publish();
    const taskSecret = toHex(randomBytes(32));
    const id = String(await escrow.createTask(task.seller, task.amountWei, digest(toHex(task.terms), taskSecret), (await now()) + BigInt(task.seconds)));
    await announce({ id, mode: 'confirm', role: 'buyer', taskSecret, terms: task.terms, peer: task.sellerCard });
    return id;
  }

  /** Proof of Entanglement: lock payment and fee, send the seller the program and its input. */
  async function createEntangledTask(task: {
    seller: Address; sellerCard: string; amountWei: bigint; feeWei: bigint; program: Hex; input: string[]; seconds: number;
  }): Promise<string> {
    parseCard(task.sellerCard);
    await publish();
    const taskSecret = toHex(randomBytes(32));
    const logs = await send('createEntangled', [
      task.seller, zeroAddress, task.amountWei, task.feeWei, keccak256(toHex('spuk entangled task')),
      programHash(task.program), inputHash(task.input, taskSecret), (await now()) + BigInt(task.seconds),
    ], task.amountWei + task.feeWei);
    const [created] = parseEventLogs({ abi: createdAbi, eventName: 'Created', logs: logs.filter((l) => l.address.toLowerCase() === address.toLowerCase()) });
    assert.ok(created, 'the task was not created');
    const id = String(created.args.id);
    await announce({ id, mode: 'entangled', role: 'buyer', taskSecret, program: task.program, input: task.input, peer: task.sellerCard });
    return id;
  }

  /** Seller. Buyer confirms: commit `result`. Entanglement: run the program and commit, `result` unused. */
  async function deliver(id: string, result?: string): Promise<Status> {
    await inbox();
    const record = await load(id);
    assert.ok(record?.role === 'seller', 'no such task was received');
    const [, , , amount, , , , deadline, state] = await read(BigInt(id));
    if (record.mode === 'confirm') {
      assert.ok(result !== undefined, 'give the result');
      await escrow.deliver(BigInt(id), digest(toHex(result), record.taskSecret));
      await save({ ...record, result });
      await sendSealed(parseCard(record.peer), { type: 'result', id, result });
    } else if (state === SEALED) {
      assert.ok(runtime, 'this agent has no Wasmtime runtime');
      const extra = await entangled(BigInt(id));
      const offered: TaskPackage = { program: record.program!, input: record.input!, taskSecret: record.taskSecret };
      // The amount is what the chain holds: the seller reads it in the status before delivering.
      checkEntangledOffer(
        { seller: me, token: zeroAddress, amount, deadline, state, programHash: extra.programHash, inputHash: extra.inputHash, fee: extra.fee },
        { seller: me, token: zeroAddress, amount, fee: extra.fee, task: offered },
        await now(),
      );
      const output = await execute(runtime, offered, extra);
      const claimed = digest(toHex(output), record.taskSecret);
      await save({ ...record, result: output.toString(), claimed });
      await send('commitResult', [BigInt(id), commitment(claimed, saltFor(id), me, BigInt(id))]);
      await sendSealed(parseCard(record.peer), { type: 'result', id, result: output.toString() });
    }
    return status(id);
  }

  /**
   * Where a task stands. For a Proof of Entanglement seller it also does the next step (assign the
   * verifiers, send them the task, reveal), so call it until the state is closed or escalated.
   */
  async function status(id: string): Promise<Status> {
    await inbox();
    const task = BigInt(id);
    let record = await load(id);
    let note: string | undefined;
    if (record?.role === 'seller' && record.mode === 'entangled' && record.claimed) {
      const [, , , , , , , deadline, state] = await read(task);
      if (state === COMMITTED && (await now()) <= deadline) {
        const { round } = await entangled(task);
        const signed = await signature(round).catch(() => undefined);
        if (signed) await send('assign', [task, signed]);
        else note = `waiting for beacon round ${round}`;
      }
      const after = (await read(task))[8];
      if (after === ASSIGNED && !record.sent) {
        assert.ok(options.registry, 'set the registry address');
        for (const verifier of (await entangled(task)).verifier) {
          const [hash, endpoint] = await client.readContract({ address: options.registry, abi: registryAbi, functionName: 'info', args: [verifier] });
          await sendPackage({ keyHash: hash, endpoint }, task, { program: record.program!, input: record.input!, taskSecret: record.taskSecret });
        }
        record = { ...record, sent: true };
        await save(record);
      }
      if (after === REVEALING && ZERO.test((await entangled(task)).sellerDigest)) {
        await send('reveal', [task, record.claimed, saltFor(id)]);
      }
    }
    const [, , , amount, , , resultDigest, deadline, state] = await read(task);
    assert.ok(state, 'there is no task with that number');
    let onChain = resultDigest;
    if (record?.mode === 'entangled' && ZERO.test(onChain)) onChain = (await entangled(task)).sellerDigest;
    const verified = record?.result !== undefined && !ZERO.test(onChain) ? digest(toHex(record.result), record.taskSecret) === onChain : undefined;
    return { id, mode: record?.mode, state: STATES[state]!, amountWei: String(amount), deadline: String(deadline), result: record?.result, verified, note };
  }

  /** Buyer confirms mode: pay, only if the result received is the one committed on chain. */
  async function release(id: string): Promise<void> {
    await inbox();
    const record = await load(id);
    assert.ok(record?.role === 'buyer' && record.result !== undefined, 'no result has arrived for this task');
    await escrow.release(BigInt(id), toHex(record.result), record.taskSecret);
  }

  /** After the deadline of the current step, in either mode. Anyone may call. */
  async function settleExpired(id: string): Promise<Status> {
    const state = (await read(BigInt(id)))[8];
    if (state >= SEALED) await send('timeout', [BigInt(id)]);
    else await escrow.expire(BigInt(id));
    return status(id);
  }

  await publish();
  return {
    address: me, card, inbox, createTask, createEntangledTask, deliver, status, release, settleExpired,
    dispute: (id: string) => escrow.dispute(BigInt(id)),
    withdraw: () => escrow.withdraw(),
  };
}

export type SpukAgent = Awaited<ReturnType<typeof createSpukAgent>>;
