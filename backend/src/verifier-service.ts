#!/usr/bin/env node
// A long running Proof of Entanglement verifier. It publishes its key to the relay, watches the
// escrow for tasks it was picked for, runs them, commits and reveals. Test chains only.
// Needs SPUK_VERIFIER_KEY, SPUK_RELAY_URL, SPUK_VERIFIER_DIR (keep it private and back it up),
// SPUK_WASMTIME (and SPUK_WASMTIME_WSL), SPUK_FUEL and web/public/deployment.json.
// Optional: SPUK_RPC. Run: node src/verifier-service.ts

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createWalletClient } from 'viem';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';
import { suite } from './channel.ts';
import { checkPositiveInteger } from './config.ts';
import { connect, keyAccount } from './evm-chain.ts';
import { commitment, entanglementAbi, keyHash, openPackage, sendEntangled, verdict } from './evm-verifier.ts';
import type { Runtime, TaskPackage, VerifierKey } from './evm-verifier.ts';
import { inboxId, post, take } from './relay.ts';
import { wslPath } from './wasm-executor.ts';

// SpukEscrow.State
const CLOSED = 4;
const ASSIGNED = 7;
const REVEALING = 8;
const MAX_PACKAGES = 100;

export interface VerifierOptions {
  client: PublicClient;
  wallet: WalletClient<Transport, Chain, Account>;
  escrow: Address;
  relayUrl: string;
  stateDir: string;
  runtime: Runtime;
  /** How the result digest is made. Tests swap it to simulate a verifier that is wrong. */
  verdictOf?: typeof verdict;
  log?: (line: string) => void;
}

/** 32 random bytes, made on the first start. Keys, inbox and salts all come from it. */
async function loadSeed(dir: string): Promise<Buffer> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'seed');
  await writeFile(file, randomBytes(32), { flag: 'wx', mode: 0o600 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const seed = await readFile(file);
  assert.equal(seed.length, 32, 'the seed file is damaged');
  return seed;
}

export async function createVerifier({ client, wallet, escrow, relayUrl, stateDir, runtime, verdictOf = verdict, log = console.log }: VerifierOptions) {
  const seed = await loadSeed(stateDir);
  const derive = (...parts: string[]) => createHash('sha256').update(seed).update(parts.join('/')).digest();
  const pair = await suite.DeriveKeyPair(derive('hpke'), false);
  const key: VerifierKey = { publicKey: Buffer.from(await suite.SerializePublicKey(pair.publicKey)), privateKey: pair.privateKey };
  const inboxSecret = derive('inbox').toString('hex').slice(0, 32);
  const endpoint = `${relayUrl}/inbox/${inboxId(inboxSecret)}`;
  const me = wallet.account.address;
  const contract = { address: escrow, abi: entanglementAbi } as const;

  // shortcut: packages live in memory. One lost by a restart before the commit escalates that task.
  let packages: TaskPackage[] = [];
  const closed = new Set<bigint>();
  const ids: bigint[] = []; // every task id, in order of creation

  async function publish(): Promise<void> {
    // The relay forgets everything on restart, so look before posting.
    const found = await fetch(new URL(`/key/${keyHash(key.publicKey)}`, relayUrl), { redirect: 'error' });
    if (found.status !== 200) await post(`${relayUrl}/key`, key.publicKey);
  }

  async function collect(): Promise<void> {
    for (;;) {
      let sealed: Buffer;
      try {
        sealed = await take(`${relayUrl}/inbox/${inboxSecret}`);
      } catch {
        return; // empty
      }
      try {
        packages = [...packages, await openPackage(key, sealed)].slice(-MAX_PACKAGES);
      } catch {
        // not for this key, or not a package
      }
    }
  }

  const send = (functionName: 'commitVerdict' | 'reveal', args: unknown[]) =>
    sendEntangled(client, wallet, escrow, functionName, args);

  async function handle(id: bigint): Promise<void> {
    const task = await client.readContract({ ...contract, functionName: 'tasks', args: [id] });
    const deadline = task[7];
    const state = task[8];
    if (state === CLOSED) return void closed.add(id);
    if (state !== ASSIGNED && state !== REVEALING) return;
    const extra = await client.readContract({ ...contract, functionName: 'getEntangled', args: [id] });
    const seat = extra.verifier.findIndex((v) => v.toLowerCase() === me.toLowerCase());
    if (seat < 0 || (await client.getBlock()).timestamp > deadline) return;

    const file = join(stateDir, `digest-${escrow.toLowerCase()}-${id}`);
    const salt: Hex = `0x${derive('salt', escrow.toLowerCase(), String(id)).toString('hex')}`;
    const empty = /^0x0+$/;
    if (state === ASSIGNED && empty.test(extra.commit[seat]!)) {
      // Anyone can post to the inbox: try every package that claims this id.
      for (const candidate of packages.filter((p) => p.id === String(id))) {
        let result: Hex;
        try {
          result = await verdictOf(runtime, candidate, extra);
        } catch (error) {
          log(`task ${id}: ${(error as Error).message}`);
          continue;
        }
        await writeFile(file, result, { mode: 0o600 }); // before the commit, so a restart can reveal
        await send('commitVerdict', [id, commitment(result, salt, me, id)]);
        packages = packages.filter((p) => p.id !== String(id));
        log(`task ${id}: committed`);
        return;
      }
    } else if (state === REVEALING && empty.test(extra.digest[seat]!)) {
      await send('reveal', [id, (await readFile(file, 'utf8')) as Hex, salt]);
      log(`task ${id}: revealed`);
    }
  }

  /** One pass over the relay and the chain. A failing task does not stop the others. */
  async function tick(): Promise<void> {
    await publish();
    await collect();
    const count = await client.readContract({ ...contract, functionName: 'taskCount' });
    while (ids.length < count) {
      ids.push(await client.readContract({ ...contract, functionName: 'taskIds', args: [BigInt(ids.length + 1)] }));
    }
    // shortcut: reads every task that is not closed. Follow the Assigned events once there are many.
    for (const id of ids) {
      if (closed.has(id)) continue;
      await handle(id).catch((error) => log(`task ${id}: ${error.shortMessage ?? error.message}`));
    }
  }

  return { publicKey: key.publicKey, keyHash: keyHash(key.publicKey), endpoint, address: me, publish, tick };
}

export function env(name: string): string {
  const value = process.env[name];
  assert.ok(value, `set ${name}`);
  return value;
}

/** Wasmtime from SPUK_WASMTIME, SPUK_WASMTIME_WSL and SPUK_FUEL. All parties must use one fuel value. */
export function runtimeFromEnv(): Runtime {
  const distribution = process.env.SPUK_WASMTIME_WSL;
  const path = env('SPUK_WASMTIME');
  return {
    command: distribution ? ['wsl.exe', '-d', distribution, '--exec', path] : [path],
    guestPath: distribution ? wslPath : undefined,
    fuel: checkPositiveInteger(Number(env('SPUK_FUEL')), 'SPUK_FUEL'),
  };
}

if (import.meta.main) {
  const deployment = JSON.parse(await readFile(process.env.SPUK_DEPLOYMENT ?? new URL('../../web/public/deployment.json', import.meta.url), 'utf8'));
  assert.ok(deployment.entanglement, 'Proof of Entanglement is not deployed (set SPUK_REGISTRY_OWNER when deploying)');
  const { chain, transport, client } = await connect(deployment.chainId, process.env.SPUK_RPC);
  const verifier = await createVerifier({
    client,
    wallet: createWalletClient({ account: keyAccount('SPUK_VERIFIER_KEY'), chain, transport }),
    escrow: deployment.entanglement,
    relayUrl: env('SPUK_RELAY_URL').replace(/\/$/, ''),
    stateDir: env('SPUK_VERIFIER_DIR'),
    runtime: runtimeFromEnv(),
  });
  console.log(`verifier ${verifier.address}\nThe registry owner adds it once, with:
  node src/evm-register.ts add ${verifier.address} ${verifier.keyHash} ${verifier.endpoint}`);
  for (;;) {
    await verifier.tick().catch((error) => console.log(`tick failed: ${error.shortMessage ?? error.message}`));
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}
