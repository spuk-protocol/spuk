// One paid task between the two reference agents, against the escrow in web/public/deployment.json.
// Run it after a deployment. Needs SPUK_BUYER_KEY and SPUK_SELLER_KEY, both funded with testnet ETH.
// Optional: SPUK_DEPLOYMENT (another deployment.json), SPUK_RPC, and SPUK_RELAY_URL (otherwise a relay runs inside this process).
// Run: node src/evm-run.ts

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { parseEther } from 'viem';
import type { AgentSettings } from './evm-agent.ts';
import { keyAccount } from './evm-chain.ts';
import { createRelay } from './relay.ts';

const roles = ['buyer', 'seller'] as const;
const [buyer, seller] = [keyAccount('SPUK_BUYER_KEY'), keyAccount('SPUK_SELLER_KEY')];
const { chainId, escrow } = JSON.parse(readFileSync(process.env.SPUK_DEPLOYMENT ?? new URL('../../web/public/deployment.json', import.meta.url), 'utf8'));

let relayUrl = process.env.SPUK_RELAY_URL;
const relay = relayUrl ? undefined : createRelay().listen(0, '127.0.0.1');
if (relay) {
  await once(relay, 'listening');
  relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
}

// Each agent gets its own key only.
const { SPUK_BUYER_KEY, SPUK_SELLER_KEY, ...env } = process.env;
const agents = roles.map((role) => fork(new URL('./evm-agent.ts', import.meta.url), [role], {
  env: { ...env, SPUK_AGENT_KEY: role === 'buyer' ? SPUK_BUYER_KEY : SPUK_SELLER_KEY },
}));
const [buyerAgent, sellerAgent] = agents as [ChildProcess, ChildProcess];
const exits = agents.map((agent) => once(agent, 'exit'));
const hellos = await Promise.all(agents.map(async (agent) => (await once(agent, 'message'))[0] as { publicKey: string }));
const [toSeller, toBuyer] = [randomBytes(16).toString('hex'), randomBytes(16).toString('hex')];
const shared = { relayUrl: relayUrl!, chainId, rpcUrl: process.env.SPUK_RPC, seller: seller.address, escrow, price: String(parseEther('0.000001')) };
buyerAgent.send({ ...shared, account: buyer.address, inbox: toBuyer, outbox: toSeller, peerKey: hellos[1]!.publicKey } satisfies AgentSettings);
sellerAgent.send({ ...shared, account: seller.address, inbox: toSeller, outbox: toBuyer, peerKey: hellos[0]!.publicKey } satisfies AgentSettings);
for (const [code] of await Promise.all(exits)) assert.equal(code, 0, 'an agent failed');
relay?.close();
console.log('one task paid and withdrawn');
