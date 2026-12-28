// Runs Proof of Entanglement tasks against the deployed escrow. The team plays buyer and seller,
// so it knows every right answer: a random one in ten is checked as a canary. Verifiers must be running (verifier-service.ts) on the same relay.
// Needs SPUK_BUYER_KEY, SPUK_SELLER_KEY, SPUK_RELAY_URL, SPUK_WASMTIME (and SPUK_WASMTIME_WSL),
// SPUK_FUEL and web/public/deployment.json (or its path in SPUK_DEPLOYMENT). Optional: SPUK_OWNER_KEY (removes wrong verifiers),
// SPUK_RPC, SPUK_DIR. Run: node src/evm-run-poe.ts [tasks]
// shortcut: one task at a time, about 6 minutes each. Run them in parallel (with several seller
// wallets) before a 1,000 task testnet run. The sample program is always the same, so a verifier
// could tell these tasks from a stranger's.

import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createWalletClient, parseAbi } from 'viem';
import type { Hex } from 'viem';
import { checkPositiveInteger } from './config.ts';
import { connect, keyAccount } from './evm-chain.ts';
import { entanglementAbi, verdict } from './evm-verifier.ts';
import { createSpukAgent } from './spuk-agent.ts';
import { env, runtimeFromEnv } from './verifier-service.ts';

// (func (export "run") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)
const program: Hex = '0x0061736d0100000001070160027f7f017f030201000707010372756e00000a09010700200020016a0b';
const removeAbi = parseAbi(['function remove(address verifier)']);

const tasks = checkPositiveInteger(Number(process.argv[2] ?? 1), 'tasks');
const deployment = JSON.parse(await readFile(process.env.SPUK_DEPLOYMENT ?? new URL('../../web/public/deployment.json', import.meta.url), 'utf8'));
assert.ok(deployment.entanglement, 'Proof of Entanglement is not deployed (set SPUK_REGISTRY_OWNER when deploying)');
const { chain, transport, client } = await connect(deployment.chainId, process.env.SPUK_RPC);
const wallet = (name: string) => createWalletClient({ account: keyAccount(name), chain, transport });

const agent = (name: 'buyer' | 'seller') => createSpukAgent({
  client,
  wallet: wallet(`SPUK_${name.toUpperCase()}_KEY`),
  escrow: deployment.entanglement,
  registry: deployment.registry,
  relayUrl: env('SPUK_RELAY_URL').replace(/\/$/, ''),
  dir: join(process.env.SPUK_DIR ?? join(homedir(), '.spuk-team'), name),
  runtime: runtimeFromEnv(),
});
const buyer = await agent('buyer');
const seller = await agent('seller');

for (let n = 1; n <= tasks; n++) {
  const canary = randomInt(10) === 0;
  const input = [String(randomInt(1_000_000)), String(randomInt(1_000_000))];
  const id = await buyer.createEntangledTask({
    seller: seller.address, sellerCard: seller.card, program, input, seconds: 3600,
    amountWei: 1_000_000_000_000n, // 0.000001 ETH
    feeWei: 200_000_000_000n,
  });
  console.log(`task ${id}: created`);
  let status = await seller.deliver(id);
  let note: string | undefined;
  while (status.state !== 'closed' && status.state !== 'escalated') {
    assert.ok(BigInt(Math.floor(Date.now() / 1000)) <= BigInt(status.deadline), `task ${id}: the step timed out`);
    if (status.note && status.note !== note) console.log(`task ${id}: ${(note = status.note)}`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
    status = await seller.status(id);
  }
  console.log(`task ${id}: ${status.state}`);
  if (!canary && status.state === 'closed') continue;
  // The team knows the answer: name whoever revealed another one.
  const record = (await buyer.inbox()).find((task) => task.id === id)!;
  const extra = await client.readContract({ address: deployment.entanglement, abi: entanglementAbi, functionName: 'getEntangled', args: [BigInt(id)] });
  const correct = await verdict(runtimeFromEnv(), { program, input, taskSecret: record.taskSecret }, extra);
  const wrong = extra.verifier.filter((_, i) => !/^0x0+$/.test(extra.digest[i]!) && extra.digest[i] !== correct);
  console.log(`task ${id}: checked, ${wrong.length} wrong verifier(s)`);
  for (const address of wrong) {
    if (!process.env.SPUK_OWNER_KEY) {
      console.log(`the registry owner should remove ${address}: node src/evm-register.ts remove ${address}`);
      continue;
    }
    const owner = wallet('SPUK_OWNER_KEY');
    const { request } = await client.simulateContract({ account: owner.account, address: deployment.registry, abi: removeAbi, functionName: 'remove', args: [address] });
    await client.waitForTransactionReceipt({ hash: await owner.writeContract(request) });
    console.log(`removed ${address}`);
  }
}
