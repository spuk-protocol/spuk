// Local simulation of Proof of Entanglement: 5 verifiers, one of them dishonest, honest and
// cheating sellers, and canary tasks. Real Wasmtime runs, contracts on anvil, mock beacon.
// Needs: anvil on 127.0.0.1:8545, contracts built, SPUK_WASMTIME (and SPUK_WASMTIME_WSL).
// Run: node src/evm-sim.ts [tasks]

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createPublicClient, createWalletClient, http, keccak256, toHex, zeroAddress } from 'viem';
import type { Abi, Address, Hex } from 'viem';
import { foundry } from 'viem/chains';
import { checkPositiveInteger } from './config.ts';
import {
  checkEntangledOffer, commitment, entanglementAbi, generateVerifierKey, inputHash, keyHash, programHash, receivePackage, sendPackage, verdict,
} from './evm-verifier.ts';
import { createRelay, inboxId, post } from './relay.ts';
import type { Runtime, TaskPackage } from './evm-verifier.ts';
import { wslPath } from './wasm-executor.ts';

const TASKS = checkPositiveInteger(Number(process.argv[2] ?? 20), 'tasks');
const CANARY_EVERY = 10; // the approved 10% starting rate

const path = process.env.SPUK_WASMTIME;
assert.ok(path, 'set SPUK_WASMTIME');
const distribution = process.env.SPUK_WASMTIME_WSL;
const runtime: Runtime = {
  command: distribution ? ['wsl.exe', '-d', distribution, '--exec', path] : [path],
  guestPath: distribution ? wslPath : undefined,
  fuel: 100_000,
};

// (func (export "run") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)
const program: Hex = '0x0061736d0100000001070160027f7f017f030201000707010372756e00000a09010700200020016a0b';

const transport = http('http://127.0.0.1:8545');
const client = createPublicClient({ chain: foundry, transport, pollingInterval: 100 });
assert.equal(await client.getChainId(), foundry.id, 'the simulation runs on a local chain only');
const accounts = await createWalletClient({ chain: foundry, transport }).getAddresses();
const [team, buyer, seller, ...rest] = accounts as Address[];
const addresses = rest.slice(0, 5);
const wallet = createWalletClient({ chain: foundry, transport });

const artifact = (file: string, name: string) =>
  JSON.parse(readFileSync(new URL(`../../contracts/out/${file}/${name}.json`, import.meta.url), 'utf8')) as
    { abi: Abi; bytecode: { object: Hex } };

async function deploy(file: string, name: string, args: unknown[] = []): Promise<Address> {
  const { abi, bytecode } = artifact(file, name);
  const hash = await wallet.deployContract({ account: team, abi, bytecode: bytecode.object, args });
  return (await client.waitForTransactionReceipt({ hash })).contractAddress!;
}

const published: string[] = [];
let scanned = 0;

/** No task content may appear in any calldata or event. */
function assertNotPublished(secrets: Hex[]) {
  const everything = published.splice(0).join(' ').toLowerCase();
  assert.ok(everything.length > 0);
  for (const secret of secrets) assert.ok(!everything.includes(secret.slice(2).toLowerCase()), 'task content was published');
  scanned++;
}

async function send(account: Address, address: Address, abi: Abi, functionName: string, args: unknown[], value?: bigint) {
  const { request } = await client.simulateContract({ account, address, abi, functionName, args, value } as never);
  const hash = await wallet.writeContract(request as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, 'success');
  // Everything this transaction made public, for the leak check below.
  published.push((await client.getTransaction({ hash })).input, ...receipt.logs.flatMap((log) => [...log.topics, log.data]));
}

const registryAbi = artifact('VerifierRegistry.sol', 'VerifierRegistry').abi;
const registry = await deploy('VerifierRegistry.sol', 'VerifierRegistry', [team]);
const beacon = await deploy('SpukEntanglement.t.sol', 'MockBeacon');
const escrow = await deploy('SpukEntanglement.sol', 'SpukEntanglement', [team, 500, registry, beacon]);

const verifiers = new Map(await Promise.all(addresses.map(async (address, i) =>
  [address, { key: await generateVerifierKey(), lazy: i === 0, inbox: randomBytes(16).toString('hex') }] as const)));
// Every actor posts from this one machine, so the per sender rate limit is off here.
const relay = createRelay({ postsPerMinute: Infinity }).listen(0, '127.0.0.1');
await once(relay, 'listening');
const relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
for (const [address, v] of verifiers) {
  await post(`${relayUrl}/key`, v.key.publicKey);
  await send(team, registry, registryAbi, 'add', [address, keyHash(v.key.publicKey), `${relayUrl}/inbox/${inboxId(v.inbox)}`]);
}

const secret = () => toHex(randomBytes(32));
const read = (id: bigint) => client.readContract({ address: escrow, abi: entanglementAbi, functionName: 'getEntangled', args: [id] });
const call = (from: Address, functionName: string, args: unknown[], value?: bigint) =>
  send(from, escrow, entanglementAbi as Abi, functionName, args, value);

const removed = new Set<Address>();
async function remove(address: Address) {
  if (removed.has(address)) return;
  removed.add(address);
  await send(team, registry, registryAbi, 'remove', [address]);
}

const counts = { paid: 0, refunded: 0, arbitrated: 0, canaries: 0, wrongPaid: 0, wrongSellers: 0 };

const sellerCredit = () =>
  client.readContract({ address: escrow, abi: entanglementAbi, functionName: 'credit', args: [zeroAddress, seller] });

for (let n = 1; n <= TASKS; n++) {
  const canary = n % CANARY_EVERY === 0; // the team knows the answer; verifiers cannot tell
  const sellerCheats = n % 3 === 0;
  const task: TaskPackage = { program, input: [String(n), String(n + 1)], taskSecret: secret() };
  const onChain = { programHash: programHash(program), inputHash: inputHash(task.input, task.taskSecret) };
  const correct = await verdict(runtime, task, onChain);
  const claimed = sellerCheats ? keccak256(toHex(`wrong ${n}`)) : correct;

  const before = await sellerCredit();
  const { timestamp } = await client.getBlock();
  await call(buyer, 'createEntangled',
    [seller, zeroAddress, 1000n, 20n, keccak256(toHex('terms')), onChain.programHash, onChain.inputHash, timestamp + 3600n], 1020n);
  const count = await client.readContract({ address: escrow, abi: entanglementAbi, functionName: 'taskCount' });
  const id = await client.readContract({ address: escrow, abi: entanglementAbi, functionName: 'taskIds', args: [count] });
  const sellerSalt = secret();
  const chainTask = await client.readContract({ address: escrow, abi: entanglementAbi, functionName: 'tasks', args: [id] });
  const chainExtra = await read(id);
  checkEntangledOffer(
    { seller: chainTask[1], token: chainTask[2], amount: chainTask[3], deadline: chainTask[7], state: chainTask[8], programHash: chainExtra.programHash, inputHash: chainExtra.inputHash, fee: chainExtra.fee },
    { seller, token: zeroAddress, amount: 1000n, fee: 20n, task },
    timestamp,
  );
  await call(seller, 'commitResult', [id, commitment(claimed, sellerSalt, seller, id)]);
  await call(team, 'assign', [id, secret()]);

  const pair = (await read(id)).verifier;
  // The seller sends each chosen verifier the package, found through the registry and the relay.
  for (const address of pair) {
    const [hash, endpoint] = await client.readContract({ address: registry, abi: registryAbi, functionName: 'info', args: [address] }) as [Hex, string];
    await sendPackage({ keyHash: hash, endpoint }, id, task);
  }
  const answers = await Promise.all(pair.map(async (address) => {
    const v = verifiers.get(address)!;
    const received = await receivePackage(v.key, `${relayUrl}/inbox/${v.inbox}`, id);
    // A lazy verifier skips the work and guesses.
    const d = v.lazy ? keccak256(toHex(`lazy ${n}`)) : await verdict(runtime, received, onChain);
    return { address, d, salt: secret() };
  }));
  for (const a of answers) await call(a.address, 'commitVerdict', [id, commitment(a.d, a.salt, a.address, id)]);
  await call(seller, 'reveal', [id, claimed, sellerSalt]);
  for (const a of answers) await call(a.address, 'reveal', [id, a.d, a.salt]);

  const state = (await client.readContract({ address: escrow, abi: entanglementAbi, functionName: 'tasks', args: [id] }))[8];
  const escalated = state === 9;
  if (escalated) {
    // The arbiter reruns the task, decides, and removes whoever was wrong.
    await call(team, 'arbitrate', [id, !sellerCheats, answers.map((a) => a.d === correct)]);
    counts.arbitrated++;
  }
  // Measured on chain, not predicted: did the seller's balance grow?
  const paid = (await sellerCredit()) > before;
  counts[paid ? 'paid' : 'refunded']++;
  if (sellerCheats) {
    counts.wrongSellers++;
    if (paid) counts.wrongPaid++;
  }
  if (canary) counts.canaries++;
  assertNotPublished([
    task.taskSecret,
    toHex(JSON.stringify(task.input)),
    toHex(`ok:${n + (n + 1)}`),
    program,
  ]);
  if (n % 100 === 0) console.log(`${n} tasks done`);
  if (canary || escalated) {
    for (const a of answers) if (a.d !== correct) await remove(a.address);
  }
}

console.log(`tasks ${TASKS}`, counts, `verifiers removed ${removed.size}, tasks checked for leaks ${scanned}`);
relay.close();
assert.equal(counts.wrongPaid, 0, 'a wrong result was paid');
for (const address of removed) assert.ok(verifiers.get(address)!.lazy, 'an honest verifier was removed');
console.log('OK');
