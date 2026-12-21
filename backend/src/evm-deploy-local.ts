// Deploys SpukEscrow to a local anvil and tells the website where it is.
// Needs anvil on 127.0.0.1:8545 and built contracts. Run: node src/evm-deploy-local.ts

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http } from 'viem';
import type { Hex } from 'viem';
import { foundry } from 'viem/chains';

const rpc = 'http://127.0.0.1:8545';
const client = createPublicClient({ chain: foundry, transport: http(rpc) });
assert.equal(await client.getChainId(), foundry.id, 'this deploys to a local chain only');
const wallet = createWalletClient({ chain: foundry, transport: http(rpc) });
const arbiter = (await wallet.getAddresses())[2]!;
const { abi, bytecode } = JSON.parse(readFileSync(new URL('../../contracts/out/SpukEscrow.sol/SpukEscrow.json', import.meta.url), 'utf8'));
const hash = await wallet.deployContract({ account: arbiter, abi, bytecode: bytecode.object as Hex, args: [arbiter, 500] });
const escrow = (await client.waitForTransactionReceipt({ hash })).contractAddress!;
writeFileSync(new URL('../../web/public/deployment.json', import.meta.url), `${JSON.stringify({ chainId: foundry.id, rpc, escrow })}\n`);
console.log(`SpukEscrow at ${escrow}; web/public/deployment.json written`);
