import assert from 'node:assert/strict';
import { generateKeyPairSync, hkdfSync } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApi } from '../src/api.ts';
import { devCommitments } from '../src/dev-providers.ts';
import { DevState } from '../src/dev-state.ts';
import { ApiError, SpukClient, ValidatorAgent, acceptOffer, completeOffer, createOffer } from '../src/sdk.ts';
import type { KeyCombiner } from '../src/sdk.ts';
import type { OpeningStore, StoredOpening } from '../src/opening-store.ts';
import { ValidatorWorker } from '../src/worker.ts';

const ids = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'];
const keys = new Map(ids.map((id) => [id, generateKeyPairSync('ed25519')]));
const state = new DevState({ scheme: devCommitments, selector: { select: (_id, e, n) => e.slice(0, n) }, windows: { commitWindowBlocks: 5, revealWindowBlocks: 5 }, validators: ids });
const { engine } = state;
const server = createApi(state, new Map([...keys].map(([id, p]) => [id, p.publicKey])));
let client: SpukClient;

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  client = new SpukClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
after(() => server.close());

const agent = (id: string, signer = id) => new ValidatorAgent(client, id, keys.get(signer)!.privateKey, devCommitments);
// The file store has its own tests.
function memoryStore(): OpeningStore {
  const records = new Map<string, StoredOpening>();
  return {
    load: async (id) => records.get(id),
    save: async (id, opening) => { records.set(id, opening); },
    remove: async (id) => { records.delete(id); },
  };
}
const workers = (answer: (id: string) => string) =>
  ids.map((id) => new ValidatorWorker(agent(id), { execute: async () => Buffer.from(answer(id)) }, memoryStore()));

async function stepAll(list: ValidatorWorker[]) {
  const reports = [];
  for (const worker of list) reports.push(await worker.step());
  return reports;
}

test('agents agree terms over a channel, post a task, and validators complete it', async () => {
  // TEST ONLY combiner.
  const combiner: KeyCombiner = {
    combine({ x25519Secret, mlkemSecret, transcript }) {
      const okm = Buffer.from(hkdfSync('sha256', Buffer.concat([x25519Secret, mlkemSecret]), transcript, 'test', 64));
      return { initiatorToResponder: okm.subarray(0, 32), responderToInitiator: okm.subarray(32) };
    },
  };
  const [b, s] = [1, 2].map(() => generateKeyPairSync('ed25519'));
  const state = createOffer();
  const seller = acceptOffer(state.offer, combiner, 'chacha20-poly1305', { key: s.privateKey, peer: b.publicKey });
  const buyer = completeOffer(state, seller.answer, combiner, 'chacha20-poly1305', { key: b.privateKey, peer: s.publicKey });
  assert.equal(seller.confirm(buyer.confirmation).open(buyer.session.seal(Buffer.from('price 100'))).toString(), 'price 100');

  const id = await client.postTask({ programHash: 'program', encryptedInputRef: 'input', amount: 100n });
  const list = workers(() => '42');
  const commits = await stepAll(list);
  assert.deepEqual(commits.flatMap((r) => r.committed), [id, id]); // only the assigned pair
  await stepAll(list);
  const view = await client.getTask(id);
  assert.equal(view.status, 'accepted');
  assert.equal(view.settlement, 'released');
});

test('a disagreeing pair goes to the committee, which decides', async () => {
  const id = await client.postTask({ programHash: 'program', encryptedInputRef: 'input', amount: 1n });
  const list = workers((v) => (v === 'v2' ? 'wrong' : 'right'));
  await stepAll(list); // pair commits
  await stepAll(list); // pair reveals, committee is chosen
  assert.equal((await client.getTask(id)).round, 'committee');
  await stepAll(list); // anyone not yet committed does so
  await stepAll(list);
  await stepAll(list);
  assert.equal((await client.getTask(id)).status, 'accepted');
  assert.deepEqual(engine.get(id).slashes, [{ validator: 'v2', reason: 'losing_side' }]);
});

test('the worker reports a failing executor and does not commit', async () => {
  const id = await client.postTask({ programHash: 'program', encryptedInputRef: 'input', amount: 1n });
  const worker = new ValidatorWorker(agent('v1'), { execute: async () => { throw new Error('sandbox failed'); } }, memoryStore());
  assert.deepEqual(await worker.step(), { committed: [], revealed: [], failed: [{ taskId: id, reason: 'sandbox failed' }] });
  assert.equal(engine.get(id).commitments.size, 0);
});

test('an assigned validator gets the task references, with fresh salts per opening', async () => {
  const id = await client.postTask({ programHash: 'prog-x', encryptedInputRef: 'input-x', amount: 1n });
  const mine = (await agent('v1').assignments()).find((a) => a.id === id);
  assert.equal(mine?.programHash, 'prog-x');
  assert.equal(mine?.encryptedInputRef, 'input-x');
  assert.deepEqual(await agent('v7').assignments().then((list) => list.filter((a) => a.id === id)), []);
  assert.notDeepEqual(agent('v1').prepare(Buffer.from('r')).salt, agent('v1').prepare(Buffer.from('r')).salt);
});

test('errors carry the status, and only a local API is accepted', async () => {
  await assert.rejects(agent('v1', 'v2').assignments(), (e: unknown) => e instanceof ApiError && e.status === 401);
  await assert.rejects(client.postTask({ programHash: 'p', encryptedInputRef: 'i', amount: 0n }), ApiError);
  await assert.rejects(client.getTask('../height'), ApiError);
  assert.throws(() => new SpukClient('http://example.com'));
  assert.throws(() => new SpukClient('http://127.0.0.1.example.com'));
});
