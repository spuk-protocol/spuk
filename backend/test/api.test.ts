import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApi, signedBytes } from '../src/api.ts';
import { devCommitments } from '../src/dev-providers.ts';
import { DevState } from '../src/dev-state.ts';

const ids = Array.from({ length: 35 }, (_, i) => `v${i + 1}`);
const pairs = new Map(ids.map((id) => [id, generateKeyPairSync('ed25519')]));
const state = new DevState({ scheme: devCommitments, selector: { select: (_id, e, n) => e.slice(0, n) }, windows: { commitWindowBlocks: 5, revealWindowBlocks: 5, challengeWindowBlocks: 5 }, validators: ids });
const server = createApi(state, new Map([...pairs].map(([id, p]) => [id, p.publicKey])));
let base = '';

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function post(path: string, body: unknown, type = 'application/json') {
  const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as any };
}

function signed(path: string, data: object, signer: string) {
  const payload = JSON.stringify(data);
  return post(path, { payload, signature: sign(null, signedBytes(path, payload), pairs.get(signer)!.privateKey).toString('hex') });
}

test('three matching results complete a task over HTTP without exposing partners, result or amount', async () => {
  const created = await post('/tasks', { programHash: 'p', encryptedInputRef: 'i', amount: '100' });
  assert.equal(created.status, 201);
  const path = `/tasks/${created.body.id}`;
  const mine = await signed('/assignments', { validatorId: 'v1', height: 0 }, 'v1');
  assert.equal(mine.body.tasks[0].id, created.body.id);

  const result = Buffer.from('42');
  const salt = Buffer.alloc(32, 3);
  for (const v of ['v1', 'v2', 'v3']) {
    const commitment = devCommitments.validator(result, salt, v).toString('hex');
    assert.equal((await signed(`${path}/commit`, { validatorId: v, commitment }, v)).status, 200);
  }
  for (const v of ['v1', 'v2', 'v3']) {
    const opening = { validatorId: v, result: result.toString('hex'), salt: salt.toString('hex') };
    assert.equal((await signed(`${path}/reveal`, opening, v)).status, 200);
  }
  const get = async () => (await (await fetch(base + path)).json()) as Record<string, unknown>;
  assert.equal((await get()).phase, 'window');
  assert.equal((await post('/dev/advance', { blocks: 6 })).status, 200);
  const view = await get();
  assert.equal(view.status, 'accepted');
  assert.deepEqual(Object.keys(view).sort(), ['deadline', 'height', 'id', 'phase', 'round', 'settlement', 'status']);
});

test('rejects forged, unsigned-for-path, stale and malformed requests', async () => {
  const { body } = await post('/tasks', { programHash: 'p', encryptedInputRef: 'i', amount: '1' });
  const path = `/tasks/${body.id}/commit`;
  const data = { validatorId: 'v1', commitment: '00'.repeat(32) };
  assert.equal((await signed(path, data, 'v2')).status, 401); // signed by someone else
  const payload = JSON.stringify(data);
  const elsewhere = sign(null, signedBytes('/tasks/task-1/commit', payload), pairs.get('v1')!.privateKey).toString('hex');
  assert.equal((await post(path, { payload, signature: elsewhere })).status, 401);
  assert.equal((await signed('/assignments', { validatorId: 'v1', height: 99 }, 'v1')).status, 401);
  assert.equal((await signed(path, { validatorId: 'v4', commitment: '00'.repeat(32) }, 'v4')).status, 409);
  assert.equal((await post('/tasks', {}, 'text/plain')).status, 415);
  assert.equal((await post('/tasks', { programHash: 'p', encryptedInputRef: 'i', amount: '-1' })).status, 400);
  assert.equal((await post('/tasks', 'x'.repeat(70_000))).status, 413);
  assert.equal((await post('/dev/advance', { blocks: 0 })).status, 400);
});

test('the development route challenges a standing result, once', async () => {
  const { body } = await post('/tasks', { programHash: 'p', encryptedInputRef: 'i', amount: '1' });
  const salt = Buffer.alloc(32, 3);
  const result = Buffer.from('42');
  assert.equal((await post('/dev/challenge', { taskId: body.id })).status, 409); // no result yet
  for (const v of ['v1', 'v2', 'v3']) state.commit(body.id, v, devCommitments.validator(result, salt, v));
  for (const v of ['v1', 'v2', 'v3']) state.reveal(body.id, v, result, salt);
  assert.equal((await post('/dev/challenge', { taskId: body.id })).status, 200);
  assert.equal(state.engine.get(body.id).challengers.length, 21);
  assert.equal((await post('/dev/challenge', { taskId: body.id })).status, 409);
});

test('refuses a foreign Host header', async () => {
  const status = await new Promise((resolve) => {
    request(`${base}/tasks/task-1`, { headers: { host: 'attacker.example' } }, (r) => { r.resume(); resolve(r.statusCode); }).end();
  });
  assert.equal(status, 403);
});
