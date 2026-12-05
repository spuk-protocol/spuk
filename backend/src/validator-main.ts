// Run one validator worker against the local development API. PowerShell, from backend/:
//   node src/validator-main.ts          (polls until stopped)
//   node src/validator-main.ts --once   (one step, then exit)
// Settings, all from the environment:
//   SPUK_DEV_PROVIDERS=1   required: everything here is a development stand-in
//   SPUK_API               for example http://127.0.0.1:8787
//   SPUK_VALIDATOR_ID      id known to the API
//   SPUK_KEY_FILE          Ed25519 private key, passphrase-encrypted PKCS#8 PEM
//   SPUK_KEY_PASSPHRASE    passphrase for that key
//   SPUK_OPENING_KEY       64 hex characters, encrypts openings on disk
//   SPUK_OPENING_DIR       where openings are kept
//   SPUK_POLL_MS           optional, default 1000
// To run task programs (without these, no program is run at all):
//   SPUK_WASMTIME          path of Wasmtime 48; setting it turns execution on
//   SPUK_WASMTIME_WSL      optional WSL distribution that the path is inside
//   SPUK_CONTENT_DIR       programs and plaintext inputs, see dev-content-store.ts
//   SPUK_FUEL              fuel per task; the same for every validator
// Do not write the passphrase or the opening key into files in this project.

import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkPositiveInteger } from './config.ts';
import { DevContentStore } from './dev-content-store.ts';
import { devCommitments, devExecutor } from './dev-providers.ts';
import { FileOpeningStore } from './opening-store.ts';
import { SpukClient, ValidatorAgent } from './sdk.ts';
import { WasmtimeExecutor, wslPath } from './wasm-executor.ts';
import { ValidatorWorker } from './worker.ts';

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

if (env('SPUK_DEV_PROVIDERS') !== '1') throw new Error('only development providers exist; set SPUK_DEV_PROVIDERS=1');

const pem = readFileSync(env('SPUK_KEY_FILE'), 'utf8');
if (!pem.includes('BEGIN ENCRYPTED PRIVATE KEY')) throw new Error('the private key file must be passphrase-encrypted');
const key = createPrivateKey({ key: pem, passphrase: env('SPUK_KEY_PASSPHRASE') });
if (key.asymmetricKeyType !== 'ed25519') throw new Error('an Ed25519 key is required');

const openingKey = env('SPUK_OPENING_KEY');
if (!/^[0-9a-f]{64}$/i.test(openingKey)) throw new Error('SPUK_OPENING_KEY must be 64 hex characters');

const id = env('SPUK_VALIDATOR_ID');
const pollMs = checkPositiveInteger(Number(process.env.SPUK_POLL_MS ?? 1000), 'SPUK_POLL_MS');

function taskExecutor() {
  const path = process.env.SPUK_WASMTIME;
  if (!path) return devExecutor;
  const distribution = process.env.SPUK_WASMTIME_WSL;
  const content = new DevContentStore(env('SPUK_CONTENT_DIR'));
  return new WasmtimeExecutor({
    command: distribution ? ['wsl.exe', '-d', distribution, '--exec', path] : [path],
    guestPath: distribution ? wslPath : undefined,
    fuel: checkPositiveInteger(Number(env('SPUK_FUEL')), 'SPUK_FUEL'),
    loadProgram: content.loadProgram,
    loadInput: content.loadInput,
  });
}

const worker = new ValidatorWorker(
  new ValidatorAgent(new SpukClient(env('SPUK_API')), id, key, devCommitments),
  taskExecutor(),
  new FileOpeningStore(env('SPUK_OPENING_DIR'), id, Buffer.from(openingKey, 'hex')),
);

const once = process.argv.includes('--once');
do {
  try {
    const report = await worker.step();
    // Task ids and error messages only: never results, salts or keys.
    if (once || report.committed.length || report.revealed.length || report.failed.length) console.log(JSON.stringify(report));
  } catch (error) {
    if (once) throw error;
    console.error(error instanceof Error ? error.message : 'unknown error'); // for example, the API is down
  }
  if (!once) await sleep(pollMs);
} while (!once);
