// The registry owner adds or removes a verifier. verifier-service.ts prints the add command.
// Needs SPUK_OWNER_KEY and web/public/deployment.json. Optional: SPUK_RPC.
// Run: node src/evm-register.ts add <address> <keyHash> <endpoint>
//      node src/evm-register.ts remove <address>

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createWalletClient, getAddress, parseAbi } from 'viem';
import type { Hex } from 'viem';
import { connect, keyAccount } from './evm-chain.ts';

const abi = parseAbi([
  'function add(address verifier, bytes32 keyHash, string endpoint)',
  'function remove(address verifier)',
  'error NotAllowed()',
]);

const [action, address, keyHash, endpoint] = process.argv.slice(2);
assert.ok((action === 'add' && address && keyHash && endpoint) || (action === 'remove' && address), 'see the top of this file');
const deployment = JSON.parse(await readFile(new URL('../../web/public/deployment.json', import.meta.url), 'utf8'));
assert.ok(deployment.registry, 'no registry is deployed');
const { chain, transport, client } = await connect(deployment.chainId, process.env.SPUK_RPC);
const wallet = createWalletClient({ account: keyAccount('SPUK_OWNER_KEY'), chain, transport });
const { request } = await client.simulateContract({
  account: wallet.account, address: deployment.registry, abi, functionName: action,
  args: action === 'add' ? [getAddress(address), keyHash as Hex, endpoint!] : [getAddress(address)],
} as never);
const receipt = await client.waitForTransactionReceipt({ hash: await wallet.writeContract(request as never) });
assert.equal(receipt.status, 'success');
console.log(`${action} ${address}: done`);
