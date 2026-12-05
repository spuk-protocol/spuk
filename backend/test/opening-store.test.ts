import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CorruptOpeningError, FileOpeningStore } from '../src/opening-store.ts';

const root = await mkdtemp(join(tmpdir(), 'spuk-store-'));
after(() => rm(root, { recursive: true, force: true }));

const key = randomBytes(32);
const make = (name: string, id = 'v1', k = key) => new FileOpeningStore(join(root, name), id, k);
const opening = {
  programHash: 'program-marker', encryptedInputRef: 'input-marker',
  result: Buffer.from('very-secret-result'), salt: randomBytes(32),
};

test('a new instance reads back what was saved, and nothing is plaintext on disk', async () => {
  await make('a').save('task-1', opening);
  await make('a').save('task-1', opening); // overwrite in place
  assert.deepEqual(await make('a').load('task-1'), opening);
  assert.equal(await make('a').load('task-2'), undefined);

  assert.equal((await readdir(join(root, 'a'))).length, 1); // no temporary file left
  const raw = await readFile(make('a').pathFor('task-1'));
  for (const secret of [opening.result, opening.salt, Buffer.from('program-marker'), key]) {
    for (const form of [secret, Buffer.from(secret.toString('hex')), Buffer.from(secret.toString('base64'))]) {
      assert.equal(raw.indexOf(form), -1);
    }
  }
});

test('damaged, truncated, wrong-key and misplaced records are rejected', async () => {
  const store = make('b');
  await store.save('task-1', opening);
  const path = store.pathFor('task-1');
  const good = await readFile(path);
  const corrupt = (e: unknown) => e instanceof CorruptOpeningError;

  for (const index of [0, 1, 13, good.length - 1]) { // version, nonce, tag, ciphertext
    const bad = Buffer.from(good);
    bad[index] ^= 1;
    await writeFile(path, bad);
    await assert.rejects(store.load('task-1'), corrupt);
  }
  for (const length of [0, 1, 20, good.length - 1]) {
    await writeFile(path, good.subarray(0, length));
    await assert.rejects(store.load('task-1'), corrupt);
  }
  await writeFile(path, good);
  await assert.rejects(make('b', 'v1', randomBytes(32)).load('task-1'), corrupt);

  // A valid record moved to another task or validator does not open there.
  await copyFile(path, store.pathFor('task-2'));
  await assert.rejects(store.load('task-2'), corrupt);
  await copyFile(path, make('b', 'v2').pathFor('task-1'));
  await assert.rejects(make('b', 'v2').load('task-1'), corrupt);
});

test('a leftover temporary file is ignored, hostile ids stay inside, remove can repeat', async () => {
  const store = make('c');
  await store.save('../../escape', opening);
  await writeFile(`${store.pathFor('../../escape')}.dead.tmp`, 'half written');
  assert.deepEqual(await store.load('../../escape'), opening);
  assert.equal((await readdir(join(root, 'c'))).length, 2);
  await store.remove('../../escape');
  await store.remove('../../escape');
  assert.equal(await store.load('../../escape'), undefined);
  assert.throws(() => make('c', 'v1', randomBytes(16)));
});
