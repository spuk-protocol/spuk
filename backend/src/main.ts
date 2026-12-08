// Start the local development API. PowerShell, from backend/:
//   $env:SPUK_DEV_PROVIDERS='1'; $env:SPUK_VALIDATORS='validators.json'
//   $env:SPUK_COMMIT_WINDOW='10'; $env:SPUK_REVEAL_WINDOW='10'
//   node src/main.ts
// validators.json maps each validator id to an Ed25519 public key in PEM form
// (public keys only). At least 7 validators are needed.
// Optional: SPUK_AGENTS, a file of the same form, turns on the sealed escrow.
// Optional: SPUK_STATE_FILE keeps the state across restarts; it then also needs
// SPUK_STATE_KEY (64 hex characters; do not store it in this project). Without
// SPUK_STATE_FILE the state is in memory only. A development harness, not for
// production.
// Optional shielded escrow, on when SPUK_ZK_NARGO is set; it also needs SPUK_ZK_BB
// and, if those programs run in WSL, SPUK_ZK_WSL (see noir.ts). Its /dev/mint
// route creates value from nothing: development only.
// Optional canary tasks, off unless SPUK_CANARY_PROGRAMS is set:
//   SPUK_CANARY_PROGRAMS   program hashes in the content directory, comma separated
//   SPUK_CANARY_PER_MILLE  chance of a canary per real task, in thousandths
//   SPUK_CANARY_TICK_MS    optional, default 1000
// They need SPUK_WASMTIME, SPUK_FUEL and SPUK_CONTENT_DIR, set as for the
// validators (see validator-main.ts), with the same fuel.

import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApi } from './api.ts';
import { checkPositiveInteger } from './config.ts';
import { DevCanaries } from './dev-canary.ts';
import { DevContentStore } from './dev-content-store.ts';
import { devCommitments, devSelector } from './dev-providers.ts';
import { DevState } from './dev-state.ts';
import { Noir } from './noir.ts';
import { wasmtimeFromEnv } from './wasm-executor.ts';

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

if (env('SPUK_DEV_PROVIDERS') !== '1') throw new Error('only development providers exist; set SPUK_DEV_PROVIDERS=1');

function publicKeys(path: string) {
  const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
  return new Map(Object.entries(file).map(([id, pem]) => {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${id} needs an Ed25519 key`);
    return [id, key] as const;
  }));
}

const keys = publicKeys(env('SPUK_VALIDATORS'));
const escrow = process.env.SPUK_AGENTS ? { agentKeys: publicKeys(process.env.SPUK_AGENTS) } : undefined;

function persistence() {
  if (!process.env.SPUK_STATE_FILE) return undefined;
  const key = env('SPUK_STATE_KEY');
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error('SPUK_STATE_KEY must be 64 hex characters');
  return { path: process.env.SPUK_STATE_FILE, key: Buffer.from(key, 'hex') };
}

function shielded() {
  if (!process.env.SPUK_ZK_NARGO) return undefined;
  const noir = new Noir(process.env.SPUK_ZK_NARGO, env('SPUK_ZK_BB'), process.env.SPUK_ZK_WSL || undefined);
  process.on('exit', () => noir.close());
  return { verifier: noir, options: { depth: 16, rootHistory: 32 } };
}

const state = new DevState({
  scheme: devCommitments,
  selector: devSelector,
  windows: {
    commitWindowBlocks: checkPositiveInteger(Number(env('SPUK_COMMIT_WINDOW')), 'SPUK_COMMIT_WINDOW'),
    revealWindowBlocks: checkPositiveInteger(Number(env('SPUK_REVEAL_WINDOW')), 'SPUK_REVEAL_WINDOW'),
    challengeWindowBlocks: checkPositiveInteger(Number(env('SPUK_CHALLENGE_WINDOW')), 'SPUK_CHALLENGE_WINDOW'),
  },
  validators: [...keys.keys()],
  shielded: shielded(),
}, persistence());

if (process.env.SPUK_CANARY_PROGRAMS) {
  const content = new DevContentStore(env('SPUK_CONTENT_DIR'));
  const canaries = new DevCanaries({
    state, executor: wasmtimeFromEnv(content), content,
    perMille: Number(env('SPUK_CANARY_PER_MILLE')),
  });
  for (const programHash of process.env.SPUK_CANARY_PROGRAMS.split(',')) await canaries.admit(programHash.trim());
  const tickMs = checkPositiveInteger(Number(process.env.SPUK_CANARY_TICK_MS ?? 1000), 'SPUK_CANARY_TICK_MS');
  // The message only: never which task is a canary, nor an answer.
  setInterval(() => canaries.tick().catch((error: Error) => console.error(`canary: ${error.message}`)), tickMs);
}

const port = checkPositiveInteger(Number(process.env.SPUK_PORT ?? 8787), 'SPUK_PORT');
// Loopback only, on purpose: task posting and the /dev/ routes are not authenticated.
createApi(state, keys, escrow).listen(port, '127.0.0.1', () => console.log(`SPUK dev API on http://127.0.0.1:${port}`));
