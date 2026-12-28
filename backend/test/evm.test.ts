import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { uncompress } from '../src/evm-beacon.ts';
import { acceptOffer, completeOffer, createOffer } from '../src/channel.ts';
import { checkEntangledOffer, generateVerifierKey, inputHash, keyHash, openPackage, programHash, receivePackage, sealPackage, sendPackage } from '../src/evm-verifier.ts';
import { parseTaskId, taskCode } from '../src/task-code.ts';
import { RelayBox, createRelay, inboxId, post, take } from '../src/relay.ts';

test('XChaCha20 session carries messages in order and rejects changes and replays', async () => {
  const a = generateKeyPairSync('ed25519');
  const b = generateKeyPairSync('ed25519');
  const offer = await createOffer();
  const accepted = await acceptOffer(offer.offer, 'xchacha20-poly1305', { key: b.privateKey, peer: a.publicKey });
  const done = await completeOffer(offer, accepted.answer, 'xchacha20-poly1305', { key: a.privateKey, peer: b.publicKey });
  const other = accepted.confirm(done.confirmation);

  const first = done.session.seal(Buffer.from('one'));
  const second = done.session.seal(Buffer.from('one'));
  assert.notDeepEqual(first, second, 'the nonce must change');
  const changed = Buffer.from(first);
  changed[0] ^= 1;
  assert.throws(() => other.open(changed));
  assert.equal(other.open(first).toString(), 'one');
  assert.throws(() => other.open(first));
  assert.equal(other.open(second).toString(), 'one');
});

test('relay returns messages in order and refuses oversized ones and bad names', async (t) => {
  const relay = createRelay().listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => relay.close());
  const url = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  const box = new RelayBox(url);
  await box.put(Buffer.from('a'));
  await box.put(Buffer.from('b'));
  assert.equal((await box.take()).toString(), 'a');
  assert.equal((await box.take()).toString(), 'b');
  await assert.rejects(box.take(), /no message/);
  await assert.rejects(box.put(Buffer.alloc(256 * 1024 + 1)), /413/);
  await assert.rejects(new RelayBox(url, '../x').put(Buffer.from('a')), /404/);
});

test('relay forgets old messages and limits each sender', async (t) => {
  let time = 0;
  const relay = createRelay({ ttlMs: 1000, keyTtlMs: 5000, postsPerMinute: 4, bytesPerClient: 10, clientHeader: 'x-client', now: () => time });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => relay.close());
  const url = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  const box = `${url}/box/${'0'.repeat(32)}`;
  const send = async (client: string, body: string, to = box) =>
    (await fetch(to, { method: 'POST', body, headers: { 'x-client': client } })).status;

  assert.equal(await send('a', '12345678'), 201);
  assert.equal(await send('a', '123'), 429, 'over the byte quota');
  assert.equal(await send('b', 'ok', `${url}/key`), 201);
  time = 999;
  assert.equal((await take(box)).toString(), '12345678');
  assert.equal(await send('a', '1234567890'), 201, 'taking a message frees the quota');
  time = 1999;
  await assert.rejects(take(box), /no message/);
  assert.equal(await send('a', '1'), 201, 'expiry frees the quota');
  assert.equal(await send('a', '1'), 429, 'over the post rate');
  assert.equal(await send('b', '1'), 201, 'another sender is not affected');
  time = 60_000;
  assert.equal(await send('a', '1'), 201, 'the rate window resets');
  assert.equal((await fetch(`${url}/key/${keyHash(Buffer.from('ok'))}`)).status, 404, 'an unused key expires');
});

test('clients refuse plain HTTP to another machine', async () => {
  await assert.rejects(post('http://relay.example/key', Buffer.from('a')), /https/);
  await assert.rejects(take('http://10.0.0.1/box/x'), /https/);
});

test('only the chosen verifier can open a task package', async () => {
  const mine = await generateVerifierKey();
  const other = await generateVerifierKey();
  const task = { program: '0x00' as const, input: ['2', '3'], taskSecret: `0x${'11'.repeat(32)}` as const };
  const sealed = await sealPackage(mine.publicKey, task);
  assert.deepEqual(await openPackage(mine, sealed), task);
  await assert.rejects(openPackage(other, sealed));
  assert.notEqual(inputHash(['2', '3'], task.taskSecret), inputHash(['23'], task.taskSecret));
});

test('a package reaches a verifier through its inbox, and only its owner can read it', async (t) => {
  const relay = createRelay().listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => relay.close());
  const url = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  const key = await generateVerifierKey();
  const secret = 'ab'.repeat(16);
  const to = { keyHash: keyHash(key.publicKey), endpoint: `${url}/inbox/${inboxId(secret)}` };
  const task = { program: '0x00' as const, input: ['2', '3'], taskSecret: `0x${'11'.repeat(32)}` as const };

  await assert.rejects(sendPackage(to, 7n, task), /not published/);
  await post(`${url}/key`, key.publicKey);
  await post(to.endpoint, Buffer.from('junk'));
  await sendPackage(to, 7n, task);
  // Knowing the public address is not enough to take the messages.
  await assert.rejects(take(to.endpoint), /no message/);
  await assert.rejects(take(`${url}/box/${inboxId(secret)}`), /no message/);
  assert.deepEqual(await receivePackage(key, `${url}/inbox/${secret}`, 7n, 0), { ...task, id: '7' });
});

test('the seller refuses a task that differs from the offer', () => {
  const task = { program: '0x00' as const, input: ['2', '3'], taskSecret: `0x${'11'.repeat(32)}` as const };
  const seller = `0x${'5e'.repeat(20)}` as const;
  const token = `0x${'00'.repeat(20)}` as const;
  const offer = { seller, token, amount: 1000n, fee: 20n, task };
  const chain = {
    seller, token, amount: 1000n, fee: 20n, deadline: 100n, state: 5,
    programHash: programHash(task.program), inputHash: inputHash(task.input, task.taskSecret),
  };
  checkEntangledOffer(chain, offer, 99n);
  for (const [change, message] of [
    [{ state: 1 }, /not open/], [{ deadline: 99n }, /not open/], [{ seller: token }, /another seller/],
    [{ amount: 999n }, /payment/], [{ fee: 0n }, /fee/],
    [{ programHash: chain.inputHash }, /program/], [{ inputHash: chain.programHash }, /input/],
  ] as const) {
    assert.throws(() => checkEntangledOffer({ ...chain, ...change }, offer, 99n), message);
  }
});

test('a compressed drand signature becomes the point DrandBeacon verifies', () => {
  // Quicknet round 34865808, as published by drand; the result is the contract test fixture.
  const published = '895bbfadc9d5ecc82b5b4acd9b7b3752dbdb0c66786d40428ad973f27474ef78c92c498c1c0be3b748170334dd58df0b';
  const fixture = /SIG_A = hex"([0-9a-f]+)"/.exec(readFileSync(new URL('../../contracts/test/DrandFixtures.sol', import.meta.url), 'utf8'))![1];
  assert.equal(uncompress(published), `0x${fixture}`);
});

test('a task code and the number on chain are the same id', () => {
  assert.equal(taskCode(0x1234567890abcden), 'SPUK-28T5CY4GNF6Y'); // the same value as in SpukEscrow.t.sol
  assert.equal(taskCode((1n << 60n) - 1n), 'SPUK-ZZZZZZZZZZZZ');
  assert.throws(() => taskCode(1n << 60n));
  for (const text of ['SPUK-28T5CY4GNF6Y', ' spuk-28t5cy4gnf6y ', String(0x1234567890abcden)]) {
    assert.equal(parseTaskId(text), 0x1234567890abcden);
  }
  assert.equal(parseTaskId('SPUK-OOOOOOOOOOIL'), 33n);
  for (const text of ['', '0', 'SPUK-', '28T5CY4GNF6Y', 'SPUK-28T5CY4GNF6', 'SPUK-28T5CY4GNF6U']) {
    assert.throws(() => parseTaskId(text), /not a task id/);
  }
});
