// Two agents, two MCP server processes, two verifier services: one task in each mode on a local
// anvil with a mock beacon. Needs built contracts, SPUK_WASMTIME (and SPUK_WASMTIME_WSL).
// SPUK_MCP_SERVER points it at an installed package instead of the sources.
// Run: node src/mcp-check.ts

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createWalletClient, parseEther } from 'viem';
import type { Abi, Address, Hex } from 'viem';
import { connect } from './evm-chain.ts';
import { createRelay } from './relay.ts';
import { createVerifier, runtimeFromEnv } from './verifier-service.ts';

process.env.SPUK_FUEL ??= '100000';
// (func (export "run") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)
const program: Hex = '0x0061736d0100000001070160027f7f017f030201000707010372756e00000a09010700200020016a0b';
const serverFile = process.env.SPUK_MCP_SERVER ?? fileURLToPath(new URL('./mcp-server.ts', import.meta.url));

const { chain, transport, client } = await connect();
const wallet = createWalletClient({ chain, transport });
const [team, buyer, seller, ...others] = (await wallet.getAddresses()) as Address[];

const artifact = (file: string, name: string) =>
  JSON.parse(readFileSync(new URL(`../../contracts/out/${file}/${name}.json`, import.meta.url), 'utf8')) as
    { abi: Abi; bytecode: { object: Hex } };

async function deploy(file: string, name: string, args: unknown[] = []): Promise<Address> {
  const { abi, bytecode } = artifact(file, name);
  const hash = await wallet.deployContract({ account: team!, abi, bytecode: bytecode.object, args });
  return (await client.waitForTransactionReceipt({ hash })).contractAddress!;
}

const registry = await deploy('VerifierRegistry.sol', 'VerifierRegistry', [team]);
const beacon = await deploy('SpukEntanglement.t.sol', 'MockBeacon');
const escrow = await deploy('SpukEntanglement.sol', 'SpukEntanglement', [team, 500, registry, beacon]);

const relay = createRelay({ postsPerMinute: Infinity }).listen(0, '127.0.0.1');
await once(relay, 'listening');
const relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
const root = await mkdtemp(join(tmpdir(), 'spuk-mcp-'));
const deploymentFile = join(root, 'deployment.json');
await writeFile(deploymentFile, JSON.stringify({ chainId: chain.id, escrow, registry }));
const clients: Client[] = [];

async function agent(account: string, name: string) {
  const mcp = new Client({ name: 'check', version: '0.1.0' });
  const env: Record<string, string> = {
    SPUK_DEPLOYMENT: deploymentFile, SPUK_ACCOUNT: account, SPUK_RELAY_URL: relayUrl, SPUK_DIR: join(root, name),
    SPUK_FUEL: process.env.SPUK_FUEL!, SPUK_WASMTIME: process.env.SPUK_WASMTIME!,
  };
  if (process.env.SPUK_WASMTIME_WSL) env.SPUK_WASMTIME_WSL = process.env.SPUK_WASMTIME_WSL;
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [serverFile], env }));
  clients.push(mcp);
  return async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await mcp.callTool({ name: `spuk.${tool}`, arguments: args });
    const [{ text }] = result.content as [{ text: string }];
    return result.isError ? { error: text } : JSON.parse(text);
  };
}

try {
  const verifiers = await Promise.all(others.slice(0, 2).map((address, i) => createVerifier({
    client, escrow, relayUrl, runtime: runtimeFromEnv(), stateDir: join(root, `verifier-${i}`), log: () => {},
    wallet: createWalletClient({ account: address, chain, transport }) as never,
  })));
  for (const v of verifiers) {
    await v.publish();
    const hash = await wallet.writeContract({
      account: team!, address: registry, abi: artifact('VerifierRegistry.sol', 'VerifierRegistry').abi,
      functionName: 'add', args: [v.address, v.keyHash, v.endpoint],
    });
    await client.waitForTransactionReceipt({ hash });
  }

  const buying = await agent(buyer!, 'buyer');
  const selling = await agent(seller!, 'seller');
  const { card } = await selling('whoami');
  const task = { seller, sellerCard: card, amountWei: String(parseEther('0.05')) };

  // Buyer confirms.
  const first = (await buying('createTask', { ...task, terms: 'translate a page' })).id;
  assert.ok(first, 'the task was not created');
  assert.match((await buying('createTask', { ...task, terms: 'x', amountWei: String(parseEther('2')) })).error, /above the limit/);
  assert.equal((await selling('inbox')).tasks[0].terms, 'translate a page');
  assert.equal((await selling('deliver', { id: first, result: 'done' })).state, 'delivered');
  const received = await buying('status', { id: first });
  assert.deepEqual([received.result, received.verified], ['done', true]);
  assert.match((await selling('release', { id: first })).error, /no result/, 'the seller cannot release');
  assert.deepEqual(await buying('release', { id: first }), { released: first });
  assert.deepEqual(await selling('withdraw'), { withdrawn: true });

  // Proof of Entanglement.
  const made = await buying('createEntangledTask', { ...task, feeWei: '2000', programHex: program, input: ['2', '3'] });
  assert.ok(made.id, made.error);
  await selling('inbox');
  let state = await selling('deliver', { id: made.id });
  for (let i = 0; i < 20; i++) {
    assert.equal(state.error, undefined, state.error);
    if (state.state === 'closed' || state.state === 'escalated') break;
    for (const v of verifiers) await v.tick();
    state = await selling('status', { id: made.id });
  }
  assert.equal(state.state, 'closed');
  const answer = await buying('status', { id: made.id });
  assert.deepEqual([answer.result, answer.verified], ['ok:5', true]);
  assert.deepEqual(await selling('withdraw'), { withdrawn: true });
  console.log(`tasks ${first} (buyer confirms) and ${made.id} (entanglement) paid through two MCP servers. OK`);
} finally {
  for (const mcp of clients) await mcp.close();
  relay.close();
  await rm(root, { recursive: true, force: true });
}
