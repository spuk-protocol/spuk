import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApi, signedBytes } from '../src/api.ts';
import { devCommitments } from '../src/dev-providers.ts';
import { DevState } from '../src/dev-state.ts';
import { ApiError, SpukClient, TradingAgent, ValidatorAgent } from '../src/sdk.ts';

const validators = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'];
const keys = new Map([...validators, 'alice', 'bob', 'eve'].map((id) => [id, generateKeyPairSync('ed25519')]));
const publicKeys = (ids: string[]) => new Map(ids.map((id) => [id, keys.get(id)!.publicKey]));
const state = new DevState({ scheme: devCommitments, selector: { select: (_id, e, n) => e.slice(0, n) }, windows: { commitWindowBlocks: 5, revealWindowBlocks: 5 }, validators: validators });
const server = createApi(state, publicKeys(validators), { agentKeys: publicKeys(['alice', 'bob', 'eve']) });
let client: SpukClient;

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  client = new SpukClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
after(() => server.close());

const agent = (id: string) => new TradingAgent(client, id, keys.get(id)!.privateKey, devCommitments);
const status = (code: number) => (e: unknown) => e instanceof ApiError && e.status === code;
const result = Buffer.from('the answer');

test('buyer locks, seller commits and reveals, only the buyer receives the result', async () => {
  const [alice, bob, eve] = ['alice', 'bob', 'eve'].map(agent);
  const id = await alice.openEscrow({ seller: 'bob', amount: 10n ** 20n, timeoutHeight: 50 });
  const opening = bob.prepare(result);
  await assert.rejects(alice.commit(id, opening), status(409)); // only the seller commits
  await bob.commit(id, opening);
  assert.equal((await alice.view(id)).result, undefined);
  await assert.rejects(bob.reveal(id, bob.prepare(result)), status(409)); // other salt
  await bob.reveal(id, opening);

  const mine = await alice.view(id);
  assert.equal(mine.state, 'paid');
  assert.equal(mine.amount, 10n ** 20n);
  assert.ok(mine.result?.equals(result));
  assert.equal((await bob.view(id)).result, undefined);
  await assert.rejects(eve.view(id), status(404));
  await assert.rejects(eve.view('escrow-999'), status(404));
});

test('an unrevealed escrow expires and stays that way', async () => {
  const [alice, bob] = ['alice', 'bob'].map(agent);
  const now = await client.height();
  const id = await alice.openEscrow({ seller: 'bob', amount: 1n, timeoutHeight: now + 2 });
  const opening = bob.prepare(result);
  await bob.commit(id, opening);
  await client.request('/dev/advance', { blocks: 3 });
  await assert.rejects(bob.reveal(id, opening), status(409));
  assert.equal((await alice.view(id)).state, 'expired');
});

/** Buyer and seller trade verified work; validators v1 and v2 answer. */
async function verified(sellerResult: Buffer, validatorResult: Buffer) {
  const [alice, bob] = ['alice', 'bob'].map(agent);
  const now = await client.height();
  const id = await alice.openEscrow({ seller: 'bob', amount: 5n, timeoutHeight: now + 20, programHash: 'p', encryptedInputRef: 'i' });
  assert.equal((await alice.view(id)).taskId, undefined); // nobody is assigned before the seller commits
  const opening = bob.prepare(sellerResult);
  await bob.commit(id, opening);
  const taskId = (await alice.view(id)).taskId!;
  await bob.reveal(id, opening);
  assert.equal((await alice.view(id)).state, 'revealed');
  assert.equal((await alice.view(id)).result, undefined); // not before the verdict
  assert.equal((await client.getTask(taskId)).settlement, 'locked');
  const pair = ['v1', 'v2'].map((v) => new ValidatorAgent(client, v, keys.get(v)!.privateKey, devCommitments));
  const openings = pair.map((v) => v.prepare(validatorResult));
  for (const [i, v] of pair.entries()) await v.commit(taskId, openings[i]);
  for (const [i, v] of pair.entries()) await v.reveal(taskId, openings[i]);
  return { view: await alice.view(id), task: await client.getTask(taskId) };
}

test('verified work: the seller is paid only when validators confirm the revealed result', async () => {
  const good = await verified(result, result);
  assert.equal(good.view.state, 'paid');
  assert.ok(good.view.result?.equals(result));
  assert.equal(good.task.settlement, 'released');

  const bad = await verified(Buffer.from('made up'), result);
  assert.equal(bad.view.state, 'refunded');
  assert.equal(bad.view.result, undefined);
  assert.equal(bad.task.settlement, 'refunded');
});

test('verified work: a seller who misses the timeout is refunded to the buyer', async () => {
  const alice = agent('alice');
  const now = await client.height();
  const id = await alice.openEscrow({ seller: 'bob', amount: 5n, timeoutHeight: now + 2, programHash: 'p', encryptedInputRef: 'i' });
  await client.request('/dev/advance', { blocks: 3 });
  assert.equal((await alice.view(id)).state, 'refunded');
});

test('a canary is posted and opened through the API', async () => {
  const salt = Buffer.alloc(32, 3);
  const taskId = await client.postTask({ programHash: 'p', encryptedInputRef: 'i', amount: 1n }, devCommitments.canary(result, salt));
  await assert.rejects(client.openCanary(taskId, result, salt), status(409)); // still open
  await client.request('/dev/advance', { blocks: 30 });
  await client.openCanary(taskId, result, salt);
  assert.deepEqual(Object.keys(await client.getTask(taskId)).filter((k) => k.startsWith('canary')), []);
});

test('rejects bad terms, a replayed open request and a validator posing as an agent', async () => {
  const alice = agent('alice');
  const height = await client.height();
  await assert.rejects(alice.openEscrow({ seller: 'nobody', amount: 1n, timeoutHeight: height + 5 }), status(400));
  await assert.rejects(alice.openEscrow({ seller: 'bob', amount: 1n, timeoutHeight: height }), status(400));
  await assert.rejects(alice.openEscrow({ seller: 'alice', amount: 1n, timeoutHeight: height + 5 }), status(409));
  const payload = JSON.stringify({ agentId: 'alice', seller: 'bob', amount: '1', timeoutHeight: height + 5, height });
  const body = { payload, signature: sign(null, signedBytes('/escrows', payload), keys.get('alice')!.privateKey).toString('hex') };
  await client.request('/escrows', body);
  await assert.rejects(client.request('/escrows', body), status(409));
  await assert.rejects(client.request('/escrows', { ...body, signature: body.signature.toUpperCase() }),
    (e: unknown) => e instanceof ApiError && (e.status === 409 || e.status === 400));
  await assert.rejects(new TradingAgent(client, 'v1', keys.get('v1')!.privateKey, devCommitments)
    .openEscrow({ seller: 'bob', amount: 1n, timeoutHeight: height + 5 }), status(401));
});
