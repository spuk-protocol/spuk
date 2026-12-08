import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApi } from '../src/api.ts';
import { devCommitments } from '../src/dev-providers.ts';
import { DevState, StateError } from '../src/dev-state.ts';
import type { DevStateConfig } from '../src/dev-state.ts';
import { RuleError } from '../src/poe.ts';
import type { ProofVerifier, TreeHasher, ValidatorSelector } from '../src/ports.ts';
import { seal, sealingKey, unseal } from '../src/sealed.ts';
import { ApiError, SpukClient, TradingAgent, ValidatorAgent } from '../src/sdk.ts';

let root: string;
before(async () => { root = await mkdtemp(join(tmpdir(), 'spuk-state-')); });
after(() => rm(root, { recursive: true, force: true }));

const ids = Array.from({ length: 35 }, (_, i) => `v${i + 1}`);
const key = randomBytes(32);
const salt = Buffer.alloc(32, 1);

// TEST ONLY hash and verifier.
const sha = (...parts: Buffer[]) => createHash('sha3-256').update(Buffer.concat(parts)).digest();
const hasher: TreeHasher = { empty: Buffer.alloc(32), leaf: (d) => sha(Buffer.of(0), d), node: (l, r) => sha(Buffer.of(1), l, r) };
const accepts = (proof: Buffer) => proof.toString() === 'ok';
const verifier: ProofVerifier = { membership: (_s, p) => accepts(p), transfer: (_s, p) => accepts(p) };

const first: ValidatorSelector = { select: (_id, e, n) => e.slice(0, n) };
const last: ValidatorSelector = { select: (_id, e, n) => e.slice(-n) };
/** After a restart the live selector must not be asked about the past. */
const forbidden: ValidatorSelector = { select: () => { throw new Error('asked again'); } };

const config = (selector = first): DevStateConfig => ({
  scheme: devCommitments, selector, validators: ids, windows: { commitWindowBlocks: 5, revealWindowBlocks: 5, challengeWindowBlocks: 5 },
  pool: { hasher, verifier, options: { depth: 3, rootHistory: 4 } },
});
const open = (name: string, selector = forbidden, k = key) => new DevState(config(selector), { path: join(root, name), key: k });
const commitment = (result: string, v: string) => devCommitments.validator(Buffer.from(result), salt, v);
const c = (n: number) => Buffer.alloc(32, n);
const spec = { programHash: 'program-marker', encryptedInputRef: 'input-marker', amount: 10n ** 20n };
const stateError = (pattern: RegExp) => (e: unknown) => e instanceof StateError && pattern.test(e.message);

test('a task resumes mid-phase, and the stored validator choice survives', () => {
  const before = open('poe', last);
  const id = before.post(spec);
  before.commit(id, 'v33', commitment('right', 'v33'));

  const middle = open('poe', last);
  assert.deepEqual(middle.engine.get(id).quorum, ['v33', 'v34', 'v35']);
  middle.commit(id, 'v34', commitment('right', 'v34'));
  middle.commit(id, 'v35', commitment('wrong', 'v35'));
  middle.reveal(id, 'v33', Buffer.from('right'), salt);
  middle.reveal(id, 'v34', Buffer.from('right'), salt);
  middle.reveal(id, 'v35', Buffer.from('wrong'), salt); // mismatch: a committee is chosen
  const committee = middle.engine.get(id).committee;
  for (const v of committee.slice(0, 4)) middle.commit(id, v, commitment('right', v));

  const restored = open('poe');
  assert.deepEqual(restored.engine.get(id), middle.engine.get(id));
  assert.equal(restored.engine.get(id).amount, spec.amount);
  assert.throws(() => restored.commit(id, committee[0], commitment('right', committee[0])), RuleError);
});

test('height and timeouts are restored, including the choice made by a timeout', () => {
  const before = open('time', first);
  const id = before.post(spec);
  before.advance(6); // nobody committed: to the reveal phase
  before.advance(6); // and on to the committee
  assert.equal(before.engine.get(id).round, 'committee');
  const restored = open('time');
  assert.equal(restored.height, 12);
  assert.deepEqual(restored.engine.get(id), before.engine.get(id));
});

test('a challenge and the validators drawn for it survive a restart', () => {
  const before = open('challenge', last);
  const id = before.post(spec);
  const quorum = before.engine.get(id).quorum;
  for (const v of quorum) before.commit(id, v, commitment('right', v));
  for (const v of quorum) before.reveal(id, v, Buffer.from('right'), salt);
  before.challenge(id);
  const restored = open('challenge');
  assert.equal(restored.engine.get(id).challengers.length, 21);
  assert.deepEqual(restored.engine.get(id), before.engine.get(id));
});

test('escrow state, result and replay protection are restored', () => {
  const before = open('escrow');
  const terms = { buyer: 'alice', seller: 'bob', amount: 7n, timeoutHeight: 3 };
  const paid = before.openEscrow('request-1', terms);
  const stuck = before.openEscrow('request-2', terms);
  const result = Buffer.from('escrow-secret-result');
  before.escrowCommit(paid, 'bob', devCommitments.seller(result, salt));
  before.escrowCommit(stuck, 'bob', devCommitments.seller(result, salt));

  const middle = open('escrow');
  assert.equal(middle.escrow(paid)!.state, 'committed');
  middle.escrowReveal(paid, 'bob', result, salt);
  middle.advance(10);
  assert.throws(() => middle.escrowReveal(stuck, 'bob', result, salt), RuleError);

  const restored = open('escrow');
  assert.ok(restored.escrow(paid)!.resultFor('alice').equals(result));
  restored.escrow(stuck)!.expire(restored.height);
  assert.equal(restored.escrow(stuck)!.state, 'expired');
  assert.equal(restored.wasOpened('request-1'), true);
  assert.throws(() => restored.openEscrow('request-1', { ...terms, timeoutHeight: 99 }), RuleError);
  assert.equal(restored.openEscrow('request-3', { ...terms, timeoutHeight: 99 }), 'escrow-3');
});

test('registry and shielded notes are restored, and refused operations are not stored', () => {
  const before = open('pool');
  before.register(c(1));
  const memberRoot = before.registry!.tree.root();
  before.useProof('job', c(9), memberRoot, Buffer.from('ok'));
  assert.throws(() => before.useProof('job', c(8), memberRoot, Buffer.from('bad')), RuleError);
  const transfer = { root: before.notes!.tree.root(), nullifiers: [c(2)], commitments: [c(3), c(4)], proof: Buffer.from('ok') };
  before.transfer(transfer);
  assert.throws(() => before.transfer(transfer), RuleError);

  const restored = open('pool');
  assert.ok(restored.registry!.tree.root().equals(memberRoot));
  assert.ok(restored.notes!.tree.root().equals(before.notes!.tree.root()));
  assert.equal(restored.notes!.isSpent(c(2)), true);
  assert.throws(() => restored.register(c(1)), RuleError);
  assert.throws(() => restored.useProof('job', c(9), memberRoot, Buffer.from('ok')), RuleError);
  restored.useProof('job', c(8), memberRoot, Buffer.from('ok')); // the refused one did not burn it
});

test('nothing is plaintext on disk', async () => {
  const state = open('secret', first);
  const id = state.post(spec);
  const escrow = state.openEscrow('request-marker', { buyer: 'alice', seller: 'bob', amount: 7n, timeoutHeight: 9 });
  const result = Buffer.from('escrow-secret-result');
  state.escrowCommit(escrow, 'bob', devCommitments.seller(result, salt));
  state.escrowReveal(escrow, 'bob', result, salt);
  assert.ok(id);
  const raw = await readFile(join(root, 'secret'));
  for (const text of ['program-marker', 'request-marker', 'escrow-secret-result', result.toString('hex'), 'alice']) {
    assert.equal(raw.indexOf(text), -1, text);
  }
});

test('damaged files, wrong keys and other settings are refused and left untouched', async () => {
  const path = join(root, 'damage');
  open('damage', first).post(spec);
  const good = await readFile(path);
  const refused = stateError(/damaged or the key is wrong/);

  const flipped = Buffer.from(good);
  flipped[good.length - 1] ^= 1;
  for (const bad of [Buffer.alloc(0), good.subarray(0, 10), good.subarray(0, good.length - 3), flipped, Buffer.from('{}')]) {
    await writeFile(path, bad);
    assert.throws(() => open('damage'), refused);
    assert.ok((await readFile(path)).equals(bad));
  }
  await writeFile(path, good);
  assert.throws(() => open('damage', forbidden, randomBytes(32)), refused);
  assert.throws(() => new DevState({ ...config(), windows: { commitWindowBlocks: 6, revealWindowBlocks: 5, challengeWindowBlocks: 5 } }, { path, key }),
    stateError(/other settings/));
  assert.ok(open('damage'));
});

test('a readable file whose history breaks a rule is refused', async () => {
  const path = join(root, 'forged');
  const state = open('forged', first);
  state.post(spec);
  const sealing = sealingKey(key);
  const good = JSON.parse(unseal(sealing, 'spuk-dev-state\n1', await readFile(path)));
  const forge = (entries: unknown) => writeFile(path, seal(sealing, 'spuk-dev-state\n1', JSON.stringify({ ...good, entries })));
  const posted = good.entries[0];

  const cases: unknown[] = [
    [posted, { op: 'reveal', taskId: 'task-1', validator: 'v1', result: 'aa', salt: 'bb' }], // reveal before commit
    [posted, { op: 'commit', taskId: 'task-1', validator: 'v5', commitment: '00'.repeat(32) }], // not assigned
    [{ ...posted, picks: undefined }], // the validator choice is missing
    [{ ...posted, picks: [['v1', 'v1']] }], // not a valid set
    [{ ...posted, picks: [...posted.picks, ['v3', 'v4']] }], // a choice too many
    [{ ...posted, amount: -1 }],
    [{ op: 'unknown' }],
    [null],
  ];
  for (const entries of cases) {
    await forge(entries);
    assert.throws(() => open('forged'), stateError(/does not replay at operation/), JSON.stringify(entries));
  }
  await forge('not a list');
  assert.throws(() => open('forged'), stateError(/no operation list/));
});

test('a leftover temporary file from an interrupted write is ignored', async () => {
  const state = open('partial', first);
  const id = state.post(spec);
  await writeFile(join(root, 'partial.deadbeef.tmp'), 'half written');
  assert.equal(open('partial').engine.get(id).status, 'open');
});

test('a failed write stops the harness, and a restart returns to the last stored state', async () => {
  await mkdir(join(root, 'failing'));
  const path = join(root, 'failing', 'state');
  const state = new DevState(config(), { path, key });
  const keys = new Map(ids.map((id) => [id, generateKeyPairSync('ed25519')]));
  const server = createApi(state, new Map([...keys].map(([id, p]) => [id, p.publicKey])));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new SpukClient(base);
  const unavailable = (e: unknown) => e instanceof ApiError && e.status === 503;
  try {
    const id = await client.postTask(spec);
    // A request whose body is still arriving when the write fails.
    const held = request(`${base}/assignments`, { method: 'POST', headers: { 'content-type': 'application/json' } });
    const answered = once(held, 'response');
    held.write('{');
    await once(server, 'request');
    await copyFile(path, `${path}.copy`);
    await rm(path);
    await mkdir(path); // the rename over a directory fails
    await assert.rejects(client.postTask(spec), unavailable);
    held.end('}');
    assert.equal((await answered)[0].statusCode, 503);
    await assert.rejects(client.height(), unavailable);
    await assert.rejects(client.getTask(id), unavailable);
    assert.throws(() => state.advance(1), StateError);
    assert.deepEqual((await readdir(join(root, 'failing'))).filter((f) => f.endsWith('.tmp')), []);
    await rm(path, { recursive: true });
    await copyFile(`${path}.copy`, path);
    const restored = new DevState(config(forbidden), { path, key });
    assert.equal(restored.engine.get(id).status, 'open');
    assert.throws(() => restored.engine.get('task-2'), RuleError); // never acknowledged
  } finally {
    server.close();
  }
});

test('the real server process is killed and restarted with its state', async () => {
  const keys = new Map([...ids, 'alice', 'bob'].map((id) => [id, generateKeyPairSync('ed25519')]));
  const keyFile = async (name: string, names: string[]) => {
    const path = join(root, name);
    await writeFile(path, JSON.stringify(Object.fromEntries(names.map((n) => [n, keys.get(n)!.publicKey.export({ type: 'spki', format: 'pem' })]))));
    return path;
  };
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as AddressInfo).port;
  probe.close();
  const env = {
    ...process.env, SPUK_DEV_PROVIDERS: '1', SPUK_COMMIT_WINDOW: '50', SPUK_REVEAL_WINDOW: '50', SPUK_CHALLENGE_WINDOW: '2', SPUK_PORT: String(port),
    SPUK_VALIDATORS: await keyFile('validators.json', ids), SPUK_AGENTS: await keyFile('agents.json', ['alice', 'bob']),
    SPUK_STATE_FILE: join(root, 'process-state'), SPUK_STATE_KEY: key.toString('hex'),
  };
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const running: ChildProcess[] = [];
  async function start() {
    const child = spawn(process.execPath, [main], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    running.push(child);
    await once(child.stdout!, 'data');
    return async () => { child.kill('SIGKILL'); await once(child, 'exit'); };
  }
  const client = new SpukClient(`http://127.0.0.1:${port}`);
  const validator = (id: string) => new ValidatorAgent(client, id, keys.get(id)!.privateKey, devCommitments);
  const trader = (id: string) => new TradingAgent(client, id, keys.get(id)!.privateKey, devCommitments);

  try {
    const kill = await start();
    const task = await client.postTask(spec);
    const pair = [];
    for (const id of ids) if ((await validator(id).assignments()).some((a) => a.id === task)) pair.push(validator(id));
    const openings = pair.map((v) => v.prepare(Buffer.from('42')));
    for (const [i, v] of pair.entries()) await v.commit(task, openings[i]);
    const escrow = await trader('alice').openEscrow({ seller: 'bob', amount: 5n, timeoutHeight: 40 });
    const sale = trader('bob').prepare(Buffer.from('goods'));
    await trader('bob').commit(escrow, sale);
    await client.request('/dev/advance', { blocks: 3 });
    await kill();

    await start();
    assert.equal(await client.height(), 3);
    for (const [i, v] of pair.entries()) await v.reveal(task, openings[i]);
    await client.request('/dev/advance', { blocks: 3 });
    assert.equal((await client.getTask(task)).status, 'accepted');
    await trader('bob').reveal(escrow, sale);
    assert.equal((await trader('alice').view(escrow)).result?.toString(), 'goods');
  } finally {
    for (const child of running) child.kill('SIGKILL');
  }
});

test('verified escrow, canary and verdict survive a restart', () => {
  const before = open('verified', first);
  const result = Buffer.from('right');
  const escrow = before.openEscrow('request-1', {
    buyer: 'alice', seller: 'bob', amount: 5n, timeoutHeight: 50, work: { programHash: 'p', encryptedInputRef: 'i' },
  });
  before.escrowCommit(escrow, 'bob', devCommitments.seller(result, salt));
  const task = before.escrow(escrow)!.taskId!;
  before.escrowReveal(escrow, 'bob', result, salt);
  const canary = before.post(spec, devCommitments.canary(result, salt));
  for (const id of [task, canary]) {
    for (const v of ['v1', 'v2', 'v3']) before.commit(id, v, commitment('right', v));
    for (const v of ['v1', 'v2', 'v3']) before.reveal(id, v, result, salt);
  }
  before.advance(6); // both challenge windows close
  before.openCanary(canary, result, salt);

  const restored = open('verified');
  assert.equal(restored.escrow(escrow)!.state, 'paid');
  assert.equal(restored.escrow(escrow)!.taskId, task);
  assert.deepEqual(restored.engine.get(task), before.engine.get(task));
  assert.deepEqual(restored.engine.get(canary), before.engine.get(canary));
  assert.throws(() => restored.openCanary(canary, result, salt), RuleError);
});
