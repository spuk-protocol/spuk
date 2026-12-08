import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createApi } from '../src/api.ts';
import { devCommitments, devExecutor } from '../src/dev-providers.ts';
import { FileOpeningStore } from '../src/opening-store.ts';
import { DevState } from '../src/dev-state.ts';
import { SpukClient, ValidatorAgent } from '../src/sdk.ts';
import { ValidatorWorker } from '../src/worker.ts';
import type { StepReport } from '../src/worker.ts';

const ids = Array.from({ length: 35 }, (_, i) => `v${i + 1}`);
const keys = new Map(ids.map((id) => [id, generateKeyPairSync('ed25519')]));
// v1, v2 and v3 are always the first group.
const state = new DevState({ scheme: devCommitments, selector: { select: (_id, e, n) => e.slice(0, n) }, windows: { commitWindowBlocks: 50, revealWindowBlocks: 50, challengeWindowBlocks: 50 }, validators: ids });
const { engine } = state;
const server = createApi(state, new Map([...keys].map(([id, p]) => [id, p.publicKey])));
const key = randomBytes(32);
let root: string;
let url: string;
let client: SpukClient;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'spuk-restart-'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  client = new SpukClient(url);
});
after(async () => {
  server.close();
  await rm(root, { recursive: true, force: true });
});

const agent = (id: string) => new ValidatorAgent(client, id, keys.get(id)!.privateKey, devCommitments);
const store = (name: string, id = 'v1') => new FileOpeningStore(join(root, name), id, key);
/** A new object each time: only the disk survives, as after a restart. */
const worker = (name: string, a = agent('v1'), executor = devExecutor) => new ValidatorWorker(a, executor, store(name));
const post = () => client.postTask({ programHash: 'p', encryptedInputRef: 'i', amount: 1n });
/** Reports are filtered by task, because earlier tests leave open tasks behind. */
const about = (r: StepReport, id: string) => ({
  committed: r.committed.includes(id), revealed: r.revealed.includes(id),
  failed: r.failed.find((f) => f.taskId === id)?.reason,
});
async function partnerCommits(id: string) {
  for (const partner of [agent('v2'), agent('v3')]) {
    await partner.commit(id, partner.prepare(await devExecutor.execute({ programHash: 'p', encryptedInputRef: 'i' })));
  }
}
const mustNotRun = { execute: async (): Promise<Buffer> => { throw new Error('executed again'); } };

test('a restarted worker reveals from disk and then removes the record', async () => {
  const id = await post();
  assert.equal(about(await worker('one').step(), id).committed, true);
  await access(store('one').pathFor(id));
  await partnerCommits(id);
  const restarted = await worker('one', agent('v1'), mustNotRun).step();
  assert.equal(about(restarted, id).revealed, true);
  assert.ok(engine.get(id).reveals.has('v1'));
  assert.equal(await store('one').load(id), undefined);
});

test('crash after saving but before sending: the same opening is sent later', async () => {
  const id = await post();
  const dying = agent('v1');
  dying.commit = async () => { throw new Error('process died'); };
  assert.equal(about(await worker('two', dying).step(), id).failed, 'process died');
  const saved = await store('two').load(id);
  assert.equal(about(await worker('two', agent('v1'), mustNotRun).step(), id).committed, true);
  assert.ok(engine.get(id).commitments.get('v1')!.equals(devCommitments.validator(saved!.result, saved!.salt, 'v1')));
});

test('commit accepted but the answer was lost: no second commit, reveal still works', async () => {
  const id = await post();
  const flaky = agent('v1');
  const send = flaky.commit.bind(flaky);
  flaky.commit = async (task, opening) => { await send(task, opening); throw new Error('connection lost'); };
  assert.equal(about(await worker('three', flaky).step(), id).failed, 'connection lost');
  assert.deepEqual(about(await worker('three', agent('v1'), mustNotRun).step(), id), { committed: false, revealed: false, failed: undefined });
  await partnerCommits(id);
  assert.equal(about(await worker('three', agent('v1'), mustNotRun).step(), id).revealed, true);
});

test('a damaged record is replaced before commit, and kept and reported after commit', async () => {
  const id = await post();
  await plantCorruptRecord('four', id, 'garbage');
  assert.equal(about(await worker('four').step(), id).committed, true);
  assert.ok(await store('four').load(id));

  await writeFile(store('four').pathFor(id), 'garbage again');
  await partnerCommits(id);
  const report = await worker('four').step();
  assert.equal(about(report, id).failed, 'stored opening cannot be read');
  assert.equal(engine.get(id).reveals.has('v1'), false);
  await access(store('four').pathFor(id));
});

async function plantCorruptRecord(name: string, taskId: string, content: string) {
  await store(name).save(taskId, { programHash: '', encryptedInputRef: '', result: Buffer.alloc(0), salt: Buffer.alloc(0) });
  await writeFile(store(name).pathFor(taskId), content);
}

test('a lost record is reported, and a record from another task is not reused', async () => {
  const id = await post();
  await worker('five').step();
  await store('five').remove(id);
  await partnerCommits(id);
  assert.equal(about(await worker('five').step(), id).failed, 'no stored opening for this commitment');

  const next = await post();
  const stale = { programHash: 'other', encryptedInputRef: 'other', result: Buffer.from('old'), salt: randomBytes(32) };
  await store('six').save(next, stale);
  await worker('six').step();
  assert.notEqual((await store('six').load(next))!.result.toString(), 'old');
});

test('nothing is committed when the record cannot be written, and overlapping steps run once', async () => {
  const id = await post();
  await writeFile(join(root, 'blocked'), 'a file where the directory should be');
  assert.ok(about(await worker('blocked').step(), id).failed);
  assert.equal(engine.get(id).commitments.has('v1'), false);

  let runs = 0;
  const counted = worker('seven', agent('v1'), { execute: async (task) => { runs++; return devExecutor.execute(task); } });
  const [a, b] = await Promise.all([counted.step(), counted.step()]);
  assert.equal(a, b);
  assert.equal(runs, a.committed.length);
});

test('two real processes: one commits and exits, the next one reveals', async () => {
  const id = await post();
  const passphrase = 'test-only passphrase';
  const keyFile = join(root, 'v1.pem');
  await writeFile(keyFile, keys.get('v1')!.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }));
  const env = {
    ...process.env, SPUK_DEV_PROVIDERS: '1', SPUK_API: url, SPUK_VALIDATOR_ID: 'v1', SPUK_KEY_FILE: keyFile,
    SPUK_KEY_PASSPHRASE: passphrase, SPUK_OPENING_KEY: key.toString('hex'), SPUK_OPENING_DIR: join(root, 'process'),
  };
  const main = fileURLToPath(new URL('../src/validator-main.ts', import.meta.url));
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath, [main, '--once'], { env })).stdout) as StepReport;

  assert.equal(about(await run(), id).committed, true);
  assert.ok((await readdir(join(root, 'process'))).length > 0);
  await partnerCommits(id);
  assert.equal(about(await run(), id).revealed, true);
  assert.ok(engine.get(id).reveals.has('v1'));

  await writeFile(keyFile, keys.get('v1')!.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  await assert.rejects(run(), /passphrase-encrypted/);
});
