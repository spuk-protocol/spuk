// Deploys the SPUK escrow to Robinhood testnet and writes web/public/deployment.json.
// With SPUK_REGISTRY_OWNER set the escrow is SpukEntanglement (with registry and beacon).
// Needs built contracts (forge build), SPUK_DEPLOYER_KEY and SPUK_ARBITER. Optional: SPUK_RPC.
// Run: node src/evm-deploy-testnet.ts

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createWalletClient, formatEther, getAddress } from 'viem';
import type { Abi, Address, Hex } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import { connect, keyAccount } from './evm-chain.ts';

const BOND_BPS = 500;
const account = keyAccount('SPUK_DEPLOYER_KEY');
// Both addresses are immutable on chain, so a typing error must fail here (the checksum catches it).
const address = (name: string): Address => {
  assert.ok(process.env[name], `set ${name} to an address`);
  return getAddress(process.env[name]!);
};
const arbiter = address('SPUK_ARBITER');
const owner = process.env.SPUK_REGISTRY_OWNER ? address('SPUK_REGISTRY_OWNER') : undefined;

const { chain, transport, client } = await connect(robinhoodTestnet.id, process.env.SPUK_RPC);
const balance = await client.getBalance({ address: account.address });
assert.ok(balance > 0n, `${account.address} has no testnet ETH`);
console.log(`deployer ${account.address} holds ${formatEther(balance)} ETH`);
const wallet = createWalletClient({ account, chain, transport });

async function deploy(name: string, args: unknown[] = []): Promise<Address> {
  const { abi, bytecode } = JSON.parse(readFileSync(new URL(`../../contracts/out/${name}.sol/${name}.json`, import.meta.url), 'utf8')) as
    { abi: Abi; bytecode: { object: Hex } };
  const hash = await wallet.deployContract({ abi, bytecode: bytecode.object, args });
  const receipt = await client.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, 'success', `${name} was not deployed`);
  console.log(`${name} at ${receipt.contractAddress}`);
  return receipt.contractAddress!;
}

// The website gets the public RPC, never SPUK_RPC: that one may carry an API key.
const deployment: Record<string, unknown> = { chainId: chain.id, rpc: chain.rpcUrls.default.http[0] };
const save = () => writeFileSync(new URL('../../web/public/deployment.json', import.meta.url), `${JSON.stringify(deployment)}\n`);
// One escrow per deployment. SpukEntanglement inherits SpukEscrow, so it serves both modes.
if (owner) {
  deployment.registry = await deploy('VerifierRegistry', [owner]);
  deployment.beacon = await deploy('DrandBeacon');
  deployment.escrow = await deploy('SpukEntanglement', [arbiter, BOND_BPS, deployment.registry, deployment.beacon]);
  deployment.entanglement = deployment.escrow;
} else {
  deployment.escrow = await deploy('SpukEscrow', [arbiter, BOND_BPS]);
}
save();
console.log('web/public/deployment.json written');
