// Test helper: a relay and two real TypeScript verifiers on the local chain.
// Reads one JSON line {escrow, verifiers}, prints {relayUrl, verifiers}; then each input line is one tick.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createWalletClient } from '../../backend/node_modules/viem/_esm/index.js';
import { connect } from '../../backend/src/evm-chain.ts';
import { createRelay } from '../../backend/src/relay.ts';
import { createVerifier } from '../../backend/src/verifier-service.ts';
import { wslPath } from '../../backend/src/wasm-executor.ts';

const distribution = process.env.SPUK_WASMTIME_WSL;
const path = process.env.SPUK_WASMTIME;
const runtime = {
  command: distribution ? ['wsl.exe', '-d', distribution, '--exec', path] : [path],
  guestPath: distribution ? wslPath : undefined,
  fuel: 100_000,
};
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const setup = JSON.parse((await lines.next()).value);
const { chain, transport, client } = await connect();
const relay = createRelay().listen(0, '127.0.0.1');
await once(relay, 'listening');
const relayUrl = `http://127.0.0.1:${relay.address().port}`;
const root = await mkdtemp(join(tmpdir(), `spuk-peer-${randomBytes(4).toString('hex')}-`));
const logs = [];
const verifiers = await Promise.all(setup.verifiers.map((account, i) => createVerifier({
  client, escrow: setup.escrow, relayUrl, runtime,
  wallet: createWalletClient({ account, chain, transport }),
  stateDir: join(root, String(i)),
  log: (line) => logs.push(line),
})));
for (const v of verifiers) await v.publish();
console.log(JSON.stringify({ verifiers: verifiers.map((v) => ({ address: v.address, keyHash: v.keyHash, endpoint: v.endpoint })) }));
try {
  for (let next = await lines.next(); !next.done; next = await lines.next()) {
    for (const v of verifiers) await v.tick();
    console.log(JSON.stringify({ logs }));
  }
} finally {
  relay.close();
  await rm(root, { recursive: true, force: true });
}
