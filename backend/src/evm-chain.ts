// The chains SPUK may run on: a local chain, Robinhood Chain testnet and Robinhood Chain mainnet (real funds, no independent audit).

import assert from 'node:assert/strict';
import { createPublicClient, http } from 'viem';
import type { Chain, HttpTransport, PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry, robinhood, robinhoodTestnet } from 'viem/chains';

export async function connect(
  chainId: number = foundry.id,
  rpc?: string,
): Promise<{ chain: Chain; transport: HttpTransport; client: PublicClient }> {
  const chain = [foundry, robinhoodTestnet, robinhood].find((c) => c.id === chainId);
  assert.ok(chain, `chain ${chainId} is not allowed: local, Robinhood testnet (46630) and Robinhood Chain mainnet (4663) only`);
  const transport = http(rpc ?? chain.rpcUrls.default.http[0]);
  const client = createPublicClient({ chain, transport });
  assert.equal(await client.getChainId(), chain.id, 'the RPC serves another chain');
  return { chain, transport, client };
}

/** The account of the private key in environment variable `name`. The key is never printed. */
export function keyAccount(name: string) {
  const key = process.env[name] ?? '';
  assert.ok(/^0x[0-9a-fA-F]{64}$/.test(key), `set ${name} to a private key: 0x and 64 hex characters`);
  return privateKeyToAccount(key as `0x${string}`);
}
