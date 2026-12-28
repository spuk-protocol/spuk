// Checks verifier-service.ts on a local chain: two services, junk in an inbox, a restart between
// commit and reveal, then the seller and both verifiers are paid. Mock beacon, real Wasmtime.
// Needs: anvil on 127.0.0.1:8545, contracts built, SPUK_WASMTIME (and SPUK_WASMTIME_WSL).
// Run: node src/verifier-check.ts

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWalletClient, keccak256, toHex, zeroAddress } from 'viem';
import type { Abi, Address, Hex } from 'viem';
import { connect } from './evm-chain.ts';
import { commitment, entanglementAbi, inputHash, programHash, sealPackage, sendEntangled, sendPackage, verdict } from './evm-verifier.ts';
import type { Runtime, TaskPackage } from './evm-verifier.ts';
import { createRelay, post } from './relay.ts';
import { createVerifier } from './verifier-service.ts';
import { wslPath } from './wasm-executor.ts';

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

const { chain, transport, client } = await connect();
const [team, buyer, seller, ...others] = (await createWalletClient({ chain, transport }).getAddresses()) as Address[];
const wallet = createWalletClient({ chain, transport });

const artifact = (file: string, name: string) =>
  JSON.parse(readFileSync(new URL(`../../contracts/out/${file}/${name}.json`, import.meta.url), 'utf8')) as
    { abi: Abi; bytecode: { object: Hex } };

async function deploy(file: string, name: string, args: unknown[] = []): Promise<Address> {
  const { abi, bytecode } = artifact(file, name);
  const hash = await wallet.deployContract({ account: team!, abi, bytecode: bytecode.object, args });
  return (await client.waitForTransactionReceipt({ hash })).contractAddress!;
}

async function send(account: Address, address: Address, abi: Abi, functionName: string, args: unknown[], value?: bigint) {
  const { request } = await client.simulateContract({ account, address, abi, functionName, args, value } as never);
  const receipt = await client.waitForTransactionReceipt({ hash: await wallet.writeContract(request as never) });
  assert.equal(receipt.status, 'success');
}

const registryAbi = artifact('VerifierRegistry.sol', 'VerifierRegistry').abi;
const registry = await deploy('VerifierRegistry.sol', 'VerifierRegistry', [team]);
const beacon = await deploy('SpukEntanglement.t.sol', 'MockBeacon');
const escrow = await deploy('SpukEntanglement.sol', 'SpukEntanglement', [team, 500, registry, beacon]);
const call = (from: Address, functionName: string, args: unknown[], value?: bigint) =>
  send(from, escrow, entanglementAbi as Abi, functionName, args, value);

const relay = createRelay().listen(0, '127.0.0.1');
await once(relay, 'listening');
const relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
const root = await mkdtemp(join(tmpdir(), 'spuk-verifier-'));
const logs: string[] = [];
const start = (address: Address, i: number) => createVerifier({
  client, escrow, relayUrl, runtime,
  wallet: createWalletClient({ account: address, chain, transport }) as never,
  stateDir: join(root, String(i)),
  log: (line) => logs.push(line),
});

/** Transactions sent inside `work` are estimated before any of them is mined. */
async function together(work: () => Promise<unknown>): Promise<void> {
  const rpc = (method: string, params: unknown[]) => client.request({ method, params } as never);
  await rpc('evm_setAutomine', [false]);
  await rpc('evm_setIntervalMining', [3]);
  try {
    await work();
  } finally {
    await rpc('evm_setIntervalMining', [0]);
    await rpc('evm_setAutomine', [true]);
  }
}

try {
  let verifiers = await Promise.all(others.slice(0, 2).map(start));
  for (const v of verifiers) {
    await v.publish();
    await send(team!, registry, registryAbi, 'add', [v.address, v.keyHash, v.endpoint]);
  }

  const task: TaskPackage = { program, input: ['2', '3'], taskSecret: toHex(randomBytes(32)) };
  const onChain = { programHash: programHash(program), inputHash: inputHash(task.input, task.taskSecret) };
  const result = await verdict(runtime, task, onChain);
  const salt = toHex(randomBytes(32));
  const { timestamp } = await client.getBlock();
  await call(buyer!, 'createEntangled',
    [seller, zeroAddress, 1000n, 20n, keccak256(toHex('terms')), onChain.programHash, onChain.inputHash, timestamp + 3600n], 1020n);
  const count = await client.readContract({ address: escrow, abi: entanglementAbi, functionName: 'taskCount' });
  const id = await client.readContract({ address: escrow, abi: entanglementAbi, functionName: 'taskIds', args: [count] });
  await call(seller!, 'commitResult', [id, commitment(result, salt, seller!, id)]);
  await call(team!, 'assign', [id, toHex(randomBytes(32))]);

  for (const v of verifiers) {
    // A stranger's junk and a package with another input come first.
    await post(v.endpoint, randomBytes(64));
    await post(v.endpoint, await sealPackage(v.publicKey, { ...task, id: String(id), input: ['9', '9'] }));
    await sendPackage({ keyHash: v.keyHash, endpoint: v.endpoint }, id, task);
  }
  await together(() => Promise.all(verifiers.map((v) => v.tick())));
  assert.ok(!logs.some((line) => line.includes('failed')), `a transaction failed: ${logs.join('; ')}`);

  // Restart: the same directories give the same keys and salts, and the saved digest.
  const before = verifiers.map((v) => v.keyHash);
  verifiers = await Promise.all(others.slice(0, 2).map(start));
  assert.deepEqual(verifiers.map((v) => v.keyHash), before);
  // Everyone reveals at once, as on a real chain: the last one also settles and needs more gas.
  await together(() => Promise.all([
    sendEntangled(client, createWalletClient({ account: seller!, chain, transport }) as never, escrow, 'reveal', [id, result, salt]), ...verifiers.map((v) => v.tick())]));
  assert.ok(!logs.some((line) => line.includes('failed')), `a transaction failed: ${logs.join('; ')}`);

  const credit = (who: Address) =>
    client.readContract({ address: escrow, abi: entanglementAbi, functionName: 'credit', args: [zeroAddress, who] });
  assert.equal(await credit(seller!), 1000n, `the seller was not paid: ${logs.join('; ')}`);
  for (const v of verifiers) assert.equal(await credit(v.address), 10n, 'a verifier was not paid');
  assert.equal(logs.filter((l) => l.includes('the input is not the agreed one')).length, 2);
  console.log('OK');
} finally {
  relay.close();
  await rm(root, { recursive: true, force: true });
}
