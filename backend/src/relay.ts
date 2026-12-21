#!/usr/bin/env node
// A mailbox relay for channel messages. It stores ciphertext in memory and nothing else.
// Run it: node src/relay.ts (RELAY_HOST, RELAY_PORT, RELAY_CLIENT_HEADER).
// shortcut: no accounts. It speaks plain HTTP, so put an HTTPS proxy in front for remote use.
// Whoever knows a box name can take from it, so names are random and messages are encrypted.
// Those names are in the URL: keep request logs off or private.
// An inbox has a public address for posting and a private secret for taking (verifiers use it).
// shortcut: anyone can post to a known inbox. The limits below bound it; sender accounts would stop it.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { keccak256 } from 'viem';

const MAX_MESSAGE = 256 * 1024;
const MAX_QUEUED = 100;
const MAX_BOXES = 1000;
const MAX_STORED = 64 * 1024 * 1024; // the per box limits alone would allow gigabytes
const MAX_KEY = 4096; // an X-Wing public key is 1216 bytes
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The public address of the inbox that `secret` can read. */
export const inboxId = (secret: string): string => createHash('sha256').update(secret).digest('hex').slice(0, 32);

export interface RelayOptions {
  /** How long an untaken message is kept. */
  ttlMs?: number;
  /** How long a public key is kept after it was last published or read. */
  keyTtlMs?: number;
  postsPerMinute?: number;
  bytesPerClient?: number;
  /** A header with the caller's address. Set it only behind a proxy that overwrites it. */
  clientHeader?: string;
  now?: () => number;
}

export function createRelay({
  ttlMs = 3_600_000,
  keyTtlMs = 7 * 24 * 3_600_000,
  postsPerMinute = 120,
  bytesPerClient = 8 * 1024 * 1024,
  clientHeader,
  now = Date.now,
}: RelayOptions = {}) {
  type Message = { data: Buffer; from: string; expires: number };
  const boxes = new Map<string, Message[]>();
  const keys = new Map<string, { key: Buffer; expires: number }>(); // public keys, stored under their own hash
  const held = new Map<string, number>(); // stored bytes per client
  const rates = new Map<string, { posts: number; resets: number }>();
  let stored = 0;

  const drop = (name: string, queue: Message[]): Message => {
    const message = queue.shift()!;
    const left = held.get(message.from)! - message.data.length;
    if (left) held.set(message.from, left);
    else held.delete(message.from);
    stored -= message.data.length;
    if (queue.length === 0) boxes.delete(name);
    return message;
  };
  // Queues are in arrival order, so only their first entries can have expired.
  const sweep = (time: number): void => {
    for (const [name, queue] of boxes) while (queue.length && queue[0]!.expires <= time) drop(name, queue);
    for (const [id, entry] of keys) if (entry.expires <= time) keys.delete(id);
    for (const [client, rate] of rates) if (rate.resets <= time) rates.delete(client);
  };

  const server = createServer((request, response) => {
    const url = request.url ?? '';
    const [, kind, part] = /^\/(box|inbox)\/([0-9a-f]{32})$/.exec(url) ?? [];
    const hash = /^\/key\/(0x[0-9a-f]{64})$/.exec(url)?.[1];
    const end = (status: number, body?: Buffer) => response.writeHead(status).end(body);
    const time = now();
    sweep(time);
    if (request.method === 'GET' && hash) {
      const entry = keys.get(hash);
      if (!entry) return void end(404);
      entry.expires = time + keyTtlMs;
      return void end(200, entry.key);
    }
    const publishing = request.method === 'POST' && url === '/key';
    if (!part && !publishing) return void end(404);
    if (request.method === 'GET') {
      const name = `${kind}/${kind === 'inbox' ? inboxId(part!) : part}`;
      const queue = boxes.get(name);
      return void (queue ? end(200, drop(name, queue).data) : end(204));
    }
    if (request.method !== 'POST') return void end(405);
    const forwarded = clientHeader ? request.headers[clientHeader] : undefined;
    const client = String(forwarded ?? request.socket.remoteAddress);
    const rate = rates.get(client) ?? { posts: 0, resets: time + 60_000 };
    rates.set(client, rate);
    if (++rate.posts > postsPerMinute) return void end(429);
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_MESSAGE) chunks.push(chunk);
    });
    request.on('end', () => {
      if (size > (publishing ? MAX_KEY : MAX_MESSAGE)) return void end(413);
      const data = Buffer.concat(chunks);
      if (publishing) {
        const id = keccak256(data);
        if (!keys.has(id) && keys.size >= MAX_BOXES) return void end(429);
        keys.set(id, { key: data, expires: now() + keyTtlMs });
        return void end(201);
      }
      const name = `${kind}/${part}`;
      const queue = boxes.get(name) ?? [];
      const mine = (held.get(client) ?? 0) + size;
      if (queue.length >= MAX_QUEUED || mine > bytesPerClient || stored + size > MAX_STORED) return void end(429);
      if (!boxes.has(name) && boxes.size >= MAX_BOXES) return void end(429);
      stored += size;
      held.set(client, mine);
      queue.push({ data, from: client, expires: now() + ttlMs });
      boxes.set(name, queue);
      end(201);
    });
  });
  // Slow senders must not hold connections open.
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.maxConnections = 1000;
  return server;
}

/** Refuses plain HTTP to another machine: box names and inbox secrets travel in the URL. */
function checked(url: string): string {
  const { protocol, hostname } = new URL(url);
  assert.ok(protocol === 'https:' || (protocol === 'http:' && LOOPBACK.has(hostname)), 'a remote relay must use https');
  return url;
}

export async function post(url: string, message: Buffer): Promise<void> {
  const response = await fetch(checked(url), { method: 'POST', body: new Uint8Array(message), redirect: 'error' });
  if (response.status !== 201) throw new Error(`the relay refused the message: ${response.status}`);
}

/** The next message at `url`, or an error when there is none within `waitMs`. */
export async function take(url: string, waitMs = 0): Promise<Buffer> {
  const end = Date.now() + waitMs;
  for (;;) {
    const response = await fetch(checked(url), { redirect: 'error' });
    if (response.status === 200) return Buffer.from(await response.arrayBuffer());
    if (response.status !== 204 || Date.now() >= end) throw new Error('no message in the box');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export class RelayBox {
  #url: string;

  constructor(relayUrl: string, name = randomBytes(16).toString('hex')) {
    this.#url = `${relayUrl}/box/${name}`;
  }

  put(message: Buffer): Promise<void> {
    return post(this.#url, message);
  }

  take(waitMs = 0): Promise<Buffer> {
    return take(this.#url, waitMs);
  }
}

if (import.meta.main) {
  const host = process.env.RELAY_HOST ?? '127.0.0.1';
  const port = Number(process.env.RELAY_PORT ?? 8787);
  createRelay({ clientHeader: process.env.RELAY_CLIENT_HEADER?.toLowerCase() }).listen(port, host, () =>
    console.log(`relay listening on ${host}:${port}`),
  );
}
