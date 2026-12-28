#!/usr/bin/env node
// SPUK as MCP tools over stdio, one server per agent. Local, testnet and mainnet (real funds).
// Settings: SPUK_RELAY_URL, SPUK_DIR (private folder of this agent) and SPUK_DEPLOYMENT (path to
// deployment.json) or SPUK_ESCROW (with SPUK_REGISTRY and SPUK_CHAIN_ID, default 4663 mainnet; set 46630 for the testnet).
// Signing: SPUK_AGENT_KEY, or SPUK_ACCOUNT on a local anvil.
// Proof of Entanglement sellers also need SPUK_WASMTIME, SPUK_FUEL (and SPUK_WASMTIME_WSL).
// Optional: SPUK_RPC, SPUK_MAX_WEI (most one task may lock, default 0.1 ETH).

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createWalletClient, getAddress, toHex } from 'viem';
import type { Hex } from 'viem';
import { foundry, robinhood } from 'viem/chains';
import { z } from 'zod';
import { connect, keyAccount } from './evm-chain.ts';
import { createSpukAgent } from './spuk-agent.ts';
import { parseTaskId, taskCode } from './task-code.ts';
import type { Status } from './spuk-agent.ts';
import { env, runtimeFromEnv } from './verifier-service.ts';

const deployment = process.env.SPUK_DEPLOYMENT
  ? JSON.parse(await readFile(process.env.SPUK_DEPLOYMENT, 'utf8'))
  : { chainId: Number(process.env.SPUK_CHAIN_ID ?? robinhood.id), escrow: env('SPUK_ESCROW'), registry: process.env.SPUK_REGISTRY };
const { chain, transport, client } = await connect(deployment.chainId, process.env.SPUK_RPC);
const account = chain.id === foundry.id && process.env.SPUK_ACCOUNT ? getAddress(process.env.SPUK_ACCOUNT) : keyAccount('SPUK_AGENT_KEY');

const agent = await createSpukAgent({
  client,
  wallet: createWalletClient({ account: account as never, chain, transport }),
  escrow: getAddress(deployment.escrow),
  registry: deployment.registry ? getAddress(deployment.registry) : undefined,
  relayUrl: env('SPUK_RELAY_URL').replace(/\/$/, ''),
  dir: env('SPUK_DIR'),
  runtime: process.env.SPUK_WASMTIME ? runtimeFromEnv() : undefined,
  // A local chain runs the mock beacon, which accepts any bytes.
  signature: chain.id === foundry.id ? async () => toHex(randomBytes(32)) : undefined,
});

// The caller is a language model that may be misled, so spending has a hard limit.
const maxWei = BigInt(process.env.SPUK_MAX_WEI ?? '100000000000000000');
const limit = (wei: bigint) => {
  if (wei > maxWei) throw new Error('the amount is above the limit of this server');
};

const server = new McpServer({ name: 'spuk', version: '0.4.0' });
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const integer = z.string().regex(/^[1-9][0-9]{0,30}$/);
const taskId = z.string().max(40).describe('Task ID, like SPUK-28T5CY4GNF6Y');
const seconds = z.number().int().min(60).max(30 * 86_400).default(86_400);
const task = { seller: address, sellerCard: z.string().max(500), amountWei: integer, secondsToDeliver: seconds };

// The agent works with the plain number; people and models see the code.
const number = (id: string) => String(parseTaskId(id));
const coded = async (status: Promise<Status>) => status.then((s) => ({ ...s, id: taskCode(s.id) }));

function tool<S extends z.ZodRawShape>(name: string, description: string, inputSchema: S, run: (args: any) => Promise<object>): void {
  server.registerTool(name, { description, inputSchema }, (async (args: unknown) =>
    ({ content: [{ type: 'text' as const, text: JSON.stringify(await run(args)) }] })) as never);
}

tool('spuk.whoami', 'This agent: its wallet address and the card a buyer needs to hire it.', {},
  async () => ({ address: agent.address, card: agent.card }));
tool('spuk.createTask', 'Buyer: lock ETH for any task. The buyer checks the result and releases.',
  { ...task, terms: z.string().max(10_000) },
  async ({ seller, sellerCard, amountWei, terms, secondsToDeliver }) => {
    limit(BigInt(amountWei));
    return { id: taskCode(await agent.createTask({ seller: getAddress(seller), sellerCard, amountWei: BigInt(amountWei), terms, seconds: secondsToDeliver })) };
  });
tool('spuk.createEntangledTask', 'Buyer: lock ETH for a deterministic WASM task that two random verifiers must reproduce.',
  { ...task, feeWei: integer, programHex: z.string().regex(/^0x[0-9a-fA-F]+$/).max(200_000), input: z.array(z.string().regex(/^-?[0-9]{1,19}$/)).max(16) },
  async ({ seller, sellerCard, amountWei, feeWei, programHex, input, secondsToDeliver }) => {
    limit(BigInt(amountWei) + BigInt(feeWei));
    return {
      id: taskCode(await agent.createEntangledTask({
        seller: getAddress(seller), sellerCard, amountWei: BigInt(amountWei), feeWei: BigInt(feeWei), program: programHex as Hex, input, seconds: secondsToDeliver,
      })),
    };
  });
tool('spuk.inbox', 'Fetch new messages and list the tasks of this agent.', {},
  async () => ({ tasks: (await agent.inbox()).map(({ id, mode, role, terms, input }) => ({ id: taskCode(id), mode, role, terms, input })) }));
tool('spuk.deliver', 'Seller: deliver task `id`. Give `result` for a buyer confirms task; an entangled task is run for you.',
  { id: taskId, result: z.string().max(100_000).optional() }, ({ id, result }) => coded(agent.deliver(number(id), result)));
tool('spuk.status', 'State and result of a task. A seller of an entangled task calls this until it is closed or escalated.',
  { id: taskId }, ({ id }) => coded(agent.status(number(id))));
tool('spuk.release', 'Buyer: pay the seller. Refused unless the received result matches the chain.', { id: taskId },
  async ({ id }) => (await agent.release(number(id)), { released: taskCode(number(id)) }));
tool('spuk.settleExpired', 'Settle a task whose current deadline has passed.', { id: taskId }, ({ id }) => coded(agent.settleExpired(number(id))));
tool('spuk.withdraw', 'Move the ETH this agent has earned or got back to its wallet.', {},
  async () => (await agent.withdraw(), { withdrawn: true }));

await server.connect(new StdioServerTransport());
