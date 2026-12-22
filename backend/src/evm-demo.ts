// Two reference agents, each in its own process, complete one paid task over the relay.
// Then the other paths run through the SDK: ERC-20, dispute and expiry.
// Needs anvil on 127.0.0.1:8545 and built contracts (contracts/out). Local accounts only.

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createPublicClient, createWalletClient, decodeFunctionData, http, keccak256, parseEther, toHex, zeroAddress } from 'viem';
import type { Abi, Address, Hex } from 'viem';
import { foundry } from 'viem/chains';
import type { AgentSettings } from './evm-agent.ts';
import { Escrow, digest, escrowAbi } from './evm-escrow.ts';
import { createRelay } from './relay.ts';

const transport = http('http://127.0.0.1:8545');
const client = createPublicClient({ chain: foundry, transport });
assert.equal(await client.getChainId(), foundry.id, 'the demo runs on a local chain only');

const [buyerAddress, sellerAddress, arbiter] = await createWalletClient({ chain: foundry, transport }).getAddresses() as [Address, Address, Address];
const wallet = (account: Address) => createWalletClient({ account, chain: foundry, transport });

const artifact = (name: string) => {
  const file = name === 'DemoToken' ? 'DemoToken.sol' : 'SpukEscrow.sol';
  return JSON.parse(readFileSync(new URL(`../../contracts/out/${file}/${name}.json`, import.meta.url), 'utf8')) as
    { abi: Abi; bytecode: { object: Hex } };
};

async function deploy(name: string, args: unknown[]): Promise<Address> {
  const { abi, bytecode } = artifact(name);
  const hash = await wallet(arbiter).deployContract({ abi, bytecode: bytecode.object, args });
  return (await client.waitForTransactionReceipt({ hash })).contractAddress!;
}

const address = await deploy('SpukEscrow', [arbiter, 500]);
const first = (await client.getBlockNumber({ cacheTime: 0 })) + 1n;

// The two agents. This process only introduces them and runs the relay.
const relay = createRelay().listen(0, '127.0.0.1');
await once(relay, 'listening');
const relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
const toSeller = randomBytes(16).toString('hex');
const toBuyer = randomBytes(16).toString('hex');
const next = async <T>(child: ChildProcess) => (await once(child, 'message'))[0] as T;
const agents = ['buyer', 'seller'].map((role) => fork(new URL('./evm-agent.ts', import.meta.url), [role]));
const [buyerAgent, sellerAgent] = agents as [ChildProcess, ChildProcess];
const hellos = await Promise.all(agents.map((agent) => next<{ publicKey: string }>(agent)));
const secrets = next<{ secrets: Hex[] }>(buyerAgent);
const exits = agents.map((agent) => once(agent, 'exit'));
const price = parseEther('0.05'); // below the 0.1 ether limit the contract starts with
const shared = { relayUrl, seller: sellerAddress, escrow: address, price: String(price) };
buyerAgent.send({ ...shared, account: buyerAddress, inbox: toBuyer, outbox: toSeller, peerKey: hellos[1]!.publicKey } satisfies AgentSettings);
sellerAgent.send({ ...shared, account: sellerAddress, inbox: toSeller, outbox: toBuyer, peerKey: hellos[0]!.publicKey } satisfies AgentSettings);
const report = await secrets;
for (const [code] of await Promise.all(exits)) assert.equal(code, 0, 'an agent failed');
relay.close();
assert.equal(await client.getBalance({ address }), 0n);

// No task content on chain: decode every call, then search all calldata and event data.
const published: string[] = [];
const calls: string[] = [];
for (let number = first; number <= (await client.getBlockNumber({ cacheTime: 0 })); number++) {
  const block = await client.getBlock({ blockNumber: number, includeTransactions: true });
  for (const tx of block.transactions) {
    assert.equal(tx.to?.toLowerCase(), address.toLowerCase());
    calls.push(decodeFunctionData({ abi: artifact('SpukEscrow').abi, data: tx.input }).functionName);
    const receipt = await client.getTransactionReceipt({ hash: tx.hash });
    published.push(tx.input, ...receipt.logs.flatMap((log) => [...log.topics, log.data]));
  }
}
assert.deepEqual(calls, ['createTask', 'deliver', 'release', 'withdraw']);
const everything = published.join(' ').toLowerCase();
for (const secret of report.secrets) assert.ok(!everything.includes(secret.slice(2).toLowerCase()), 'task content was published');
console.log(`chain: ${calls.join(', ')}; no task content in calldata or events`);

// The other SDK paths, with an ERC-20 token.
const token = await deploy('DemoToken', []);
const tokenAbi = artifact('DemoToken').abi;
const mint = await wallet(arbiter).writeContract({ address: token, abi: tokenAbi, functionName: 'mint', args: [buyerAddress, 1000n] });
await client.waitForTransactionReceipt({ hash: mint });
// A token is not accepted until the arbiter sets a limit for it.
await client.waitForTransactionReceipt({
  hash: await wallet(arbiter).writeContract({ address, abi: artifact('SpukEscrow').abi, functionName: 'setMaxAmount', args: [token, 1000n] }),
});
const buyer = new Escrow(client, wallet(buyerAddress), address);
const seller = new Escrow(client, wallet(sellerAddress), address);
const referee = new Escrow(client, wallet(arbiter), address);
const credit = (who: Address) => client.readContract({ address, abi: escrowAbi, functionName: 'credit', args: [token, who] });
const secret = keccak256(toHex('demo secret'));
const terms = digest(toHex('terms'), secret);
const lock = async () => {
  const { timestamp } = await client.getBlock();
  const id = await buyer.createTask(sellerAddress, 100n, terms, timestamp + 3600n, token);
  await seller.checkOffer(id, { amount: 100n, termsHash: terms, token });
  await assert.rejects(seller.checkOffer(id, { amount: 100n, termsHash: terms }), /payment/);
  return id;
};

const disputed = await lock();
await seller.deliver(disputed, digest(toHex('bad'), secret));
await buyer.dispute(disputed);
await referee.resolve(disputed, false);
assert.equal(await credit(buyerAddress), 105n); // payment and bond

const missed = await lock();
await client.request({ method: 'evm_increaseTime', params: [3601] } as never);
await client.request({ method: 'evm_mine', params: [] } as never);
await seller.expire(missed);
assert.equal(await credit(buyerAddress), 205n);
await buyer.withdraw(token);
assert.equal(await credit(buyerAddress), 0n);
assert.equal(await credit(zeroAddress), 0n);
console.log('ERC-20: dispute won by the buyer, missed deadline refunded, withdrawn. OK');
