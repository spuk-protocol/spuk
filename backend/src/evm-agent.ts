// One reference agent in its own process: `buyer` or `seller`. Its starter (evm-demo.ts over
// IPC, or the Python test over stdin) only passes settings and identity public keys.
// Task content travels over the relay.
// Local chain: the node signs for `account`. Testnet: the key in SPUK_AGENT_KEY signs.

import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createWalletClient, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { foundry } from 'viem/chains';
import { connect, keyAccount } from './evm-chain.ts';
import { Escrow, digest } from './evm-escrow.ts';
import { initiate, respond } from './evm-link.ts';
import { RelayBox } from './relay.ts';

export interface AgentSettings {
  relayUrl: string;
  inbox: string;
  outbox: string;
  peerKey: string; // PEM
  account: Address;
  seller: Address;
  escrow: Address;
  price: string;
  chainId?: number; // local when left out
  rpcUrl?: string;
}

/** The task package, encrypted to the counterparty by the channel. */
interface Package { id: string; terms: string; input: number[]; taskSecret: Hex }

const role = process.argv[2];
assert.ok(role === 'buyer' || role === 'seller', 'the role is buyer or seller');

const keys = generateKeyPairSync('ed25519');
const tell = (value: object) => void (process.send ? process.send(value) : console.log(JSON.stringify(value)));
const message: Promise<AgentSettings> = process.send
  ? once(process, 'message').then(([value]) => value as AgentSettings)
  : once(createInterface({ input: process.stdin }), 'line').then(([line]) => JSON.parse(line as string) as AgentSettings);
tell({ publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }) });
const settings = await message;

const { chain, transport, client } = await connect(settings.chainId, settings.rpcUrl);
const account = chain.id === foundry.id ? settings.account : keyAccount('SPUK_AGENT_KEY');
const escrow = new Escrow(client, createWalletClient({ account, chain, transport }), settings.escrow);
const me = { key: keys.privateKey, peer: createPublicKey(settings.peerKey) };
const inbox = new RelayBox(settings.relayUrl, settings.inbox);
const outbox = new RelayBox(settings.relayUrl, settings.outbox);
const price = BigInt(settings.price);

if (role === 'buyer') {
  const link = await initiate(inbox, outbox, me);
  const taskSecret = toHex(randomBytes(32));
  const terms = 'sum these numbers';
  const input = [randomBytes(4).readUInt32BE(), randomBytes(4).readUInt32BE()];
  const { timestamp } = await client.getBlock();
  const id = await escrow.createTask(settings.seller, price, digest(toHex(terms), taskSecret), timestamp + 86_400n);
  await link.send({ id: String(id), terms, input, taskSecret } satisfies Package);
  const { result } = await link.receive<{ result: string }>();
  assert.equal(result, String(input[0]! + input[1]!));
  await assert.rejects(escrow.release(id, toHex(`${result}0`), taskSecret), /does not match/);
  await escrow.release(id, toHex(result), taskSecret);
  await link.send({ paid: true });
  console.log(`buyer: task ${id} released`);
  // For the demo's leak check only: what must not appear on chain.
  if (process.send) tell({ secrets: [taskSecret, toHex(terms), toHex(JSON.stringify(input)), toHex(result)] });
} else {
  const link = await respond(inbox, outbox, me);
  const task = await link.receive<Package>();
  const id = BigInt(task.id);
  await escrow.checkOffer(id, { amount: price, termsHash: digest(toHex(task.terms), task.taskSecret) });
  const result = String(task.input.reduce((a, b) => a + b, 0));
  await escrow.deliver(id, digest(toHex(result), task.taskSecret));
  await link.send({ result });
  await link.receive<{ paid: boolean }>();
  await escrow.withdraw();
  console.log(`seller: task ${id} paid and withdrawn`);
}
process.disconnect?.();
process.stdin.destroy();
