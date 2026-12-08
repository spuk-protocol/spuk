// Local development API over the PoE task lifecycle and the sealed escrow. It is a
// test harness, not the SPUK network protocol, and not for production: state is
// kept by DevState (in memory, or in a sealed file) and the caller moves the block
// height. Validator requests are signed with Ed25519.
// Agents sign the same way for the escrow only as a harness stand-in: how an agent
// is identified in the protocol is the registry's ZK proof, which does not exist yet.
//
// Shielded escrow routes name no agent: a proof, or the one-time seller signature,
// is the permission. Their answers are all public.
//
// It never returns the assigned validators (partners stay hidden until reveal).
// Amounts and escrow results go only to the parties, and it logs nothing.

import { verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { StateError } from './dev-state.ts';
import type { DevState } from './dev-state.ts';
import { RuleError } from './poe.ts';

const MAX_BODY = 64 * 1024;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new HttpError(400, `${name} must be a non-empty string`);
  return value;
}

function hex(value: unknown, name: string): Buffer {
  const s = text(value, name);
  if (s.length % 2 !== 0 || !/^[0-9a-f]+$/.test(s)) throw new HttpError(400, `${name} must be lowercase hex`);
  return Buffer.from(s, 'hex');
}

function object(json: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, 'expected a JSON object');
  return value as Record<string, unknown>;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  // Requiring this type makes a browser preflight cross-origin calls, which fails here.
  if (request.headers['content-type'] !== 'application/json') throw new HttpError(415, 'content-type must be application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(chunk);
  }
  return object(Buffer.concat(chunks).toString('utf8'));
}

/** What a validator signs. The path is included so a request cannot be moved to another task. */
export const signedBytes = (path: string, payload: string) => Buffer.from(`spuk-dev-api\n${path}\n${payload}`);

export interface EscrowSupport {
  agentKeys: ReadonlyMap<string, KeyObject>;
}

function amountOf(value: unknown): bigint {
  const amount = text(value, 'amount');
  if (!/^[1-9]\d{0,38}$/.test(amount)) throw new HttpError(400, 'amount must be a positive integer string');
  return BigInt(amount);
}

export function createApi(state: DevState, validatorKeys: ReadonlyMap<string, KeyObject>, escrow?: EscrowSupport): Server {
  const { engine } = state;

  function authenticate(path: string, body: Record<string, unknown>, field: 'validatorId' | 'agentId', keys: ReadonlyMap<string, KeyObject>) {
    const payload = text(body.payload, 'payload');
    const data = object(payload);
    const id = text(data[field], field);
    const key = keys.get(id);
    if (!key || !verify(null, signedBytes(path, payload), key, hex(body.signature, 'signature'))) {
      throw new HttpError(401, 'bad signature');
    }
    return { id, data };
  }

  /** Escrow routes: POST /escrows and POST /escrows/:id/(commit|reveal|view). */
  function escrowRoute(path: string, id: string | undefined, action: string | undefined, body: Record<string, unknown>): [number, unknown] {
    if (!escrow) throw new HttpError(404, 'not found');
    const { id: caller, data } = authenticate(path, body, 'agentId', escrow.agentKeys);
    if (!id) {
      const height = state.height;
      if (data.height !== height) throw new HttpError(401, 'stale request');
      // Keyed on the signed payload: one signature has several hex spellings.
      const payload = body.payload as string;
      if (state.wasOpened(payload)) throw new HttpError(409, 'request already used');
      const seller = text(data.seller, 'seller');
      if (!escrow.agentKeys.has(seller)) throw new HttpError(400, 'unknown seller');
      const timeoutHeight = data.timeoutHeight;
      if (typeof timeoutHeight !== 'number' || !Number.isSafeInteger(timeoutHeight) || timeoutHeight <= height) {
        throw new HttpError(400, 'timeoutHeight must be a future block height');
      }
      const work = data.programHash === undefined && data.encryptedInputRef === undefined ? undefined
        : { programHash: text(data.programHash, 'programHash'), encryptedInputRef: text(data.encryptedInputRef, 'encryptedInputRef') };
      return [201, { id: state.openEscrow(payload, { buyer: caller, seller, amount: amountOf(data.amount), timeoutHeight, work }) }];
    }

    const height = state.height;
    const found = state.escrow(id);
    // Outsiders get the same answer as for a missing escrow.
    if (!found || (caller !== found.buyer && caller !== found.seller)) throw new HttpError(404, 'not found');
    found.expire(height);
    if (action === 'commit') {
      state.escrowCommit(id, caller, hex(data.commitment, 'commitment'));
    } else if (action === 'reveal') {
      state.escrowReveal(id, caller, hex(data.result, 'result'), hex(data.salt, 'salt'));
    } else if (action === 'view') {
      if (data.height !== height) throw new HttpError(401, 'stale request');
      const result = caller === found.buyer && found.state === 'paid' ? found.resultFor(caller).toString('hex') : undefined;
      return [200, {
        id, buyer: found.buyer, seller: found.seller, amount: found.amount.toString(),
        timeoutHeight: found.timeoutHeight, state: found.state, result, taskId: found.taskId,
      }];
    } else {
      throw new HttpError(404, 'not found');
    }
    return [200, { ok: true }];
  }

  // shortcut: a proof is verified in line and blocks other requests; queue it if the harness serves many agents.
  function shieldedRoute(path: string, body: Record<string, unknown> | undefined): [number, unknown] {
    const { shielded } = state;
    const match = /^\/shielded\/(notes|escrows)(?:\/([^/]+))?(?:\/(commit|reveal|claim|refund))?$/.exec(path);
    if (!shielded || !match) throw new HttpError(404, 'not found');
    const [, kind, id, action] = match;
    const show = (value?: Buffer) => value?.toString('hex');
    if (!body) {
      if (kind === 'notes' && !id) return [200, { commitments: shielded.notes.tree.leaves().map(show) }];
      if (kind === 'escrows' && id && !action) {
        const v = shielded.view(id);
        return [200, { id, state: v.state, timeoutHeight: v.timeoutHeight, locked: show(v.locked), sellerKey: show(v.sellerKey), commitment: show(v.commitment), result: show(v.result) }];
      }
      throw new HttpError(404, 'not found');
    }
    if (kind !== 'escrows') throw new HttpError(404, 'not found');
    const many = (value: unknown, name: string) => {
      if (!Array.isArray(value) || value.length !== 2) throw new HttpError(400, `${name} must be a list of 2`);
      return value.map((v) => hex(v, name));
    };
    if (!id) {
      const timeoutHeight = body.timeoutHeight;
      if (typeof timeoutHeight !== 'number') throw new HttpError(400, 'timeoutHeight must be a number');
      return [201, {
        id: state.shieldedOpen({
          root: hex(body.root, 'root'), nullifiers: many(body.nullifiers, 'nullifiers'),
          commitments: many(body.commitments, 'commitments'), proof: hex(body.proof, 'proof'),
        }, hex(body.sellerKey, 'sellerKey'), timeoutHeight),
      }];
    }
    if (action === 'commit') state.shieldedCommit(id, hex(body.commitment, 'commitment'), hex(body.signature, 'signature'));
    else if (action === 'reveal') state.shieldedReveal(id, hex(body.result, 'result'), hex(body.salt, 'salt'));
    else if (action) state.shieldedSettle(id, hex(body.out, 'out'), hex(body.proof, 'proof'), action === 'refund');
    else throw new HttpError(404, 'not found');
    return [200, { ok: true }];
  }

  /** After a failed write the memory is ahead of the disk, so nothing is served. */
  function assertDurable() {
    if (state.broken) throw new StateError('state could not be written; restart the harness');
  }

  async function route(request: IncomingMessage): Promise<[number, unknown]> {
    // Blocks DNS rebinding: only loopback host names are served.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(request.headers.host ?? '')) throw new HttpError(403, 'host not allowed');
    assertDurable();
    const path = request.url ?? '/';
    const [, head, id, action] = path.split('/');

    if (request.method === 'GET' && head === 'tasks' && id && !action) {
      const t = engine.get(id);
      return [200, { id: t.id, status: t.status, round: t.round, phase: t.phase, deadline: t.deadline, settlement: t.settlement, height: state.height }];
    }
    if (request.method === 'GET' && path === '/height') return [200, { height: state.height }];
    if (request.method === 'GET' && head === 'shielded') return shieldedRoute(path, undefined);
    if (request.method !== 'POST') throw new HttpError(404, 'not found');
    const body = await readBody(request);
    assertDurable(); // a write may have failed while the body was arriving

    if (path === '/dev/advance') {
      const blocks = body.blocks;
      if (typeof blocks !== 'number' || !Number.isSafeInteger(blocks) || blocks <= 0) throw new HttpError(400, 'blocks must be a positive integer');
      return [200, { height: state.advance(blocks) }];
    }
    if (path === '/dev/challenge') {
      state.challenge(text(body.taskId, 'taskId'));
      return [200, { ok: true }];
    }
    if (path === '/dev/mint') {
      if (!state.shielded) throw new HttpError(404, 'not found');
      return [201, { index: state.mint(hex(body.commitment, 'commitment')) }];
    }
    if (head === 'shielded') return shieldedRoute(path, body);
    if (path === '/tasks') {
      const amount = amountOf(body.amount);
      const id = state.post({
        programHash: text(body.programHash, 'programHash'),
        encryptedInputRef: text(body.encryptedInputRef, 'encryptedInputRef'),
        amount,
      }, body.canaryCommitment === undefined ? undefined : hex(body.canaryCommitment, 'canaryCommitment'));
      return [201, { id }];
    }
    // Needs the salt, which only the creator of the canary holds.
    if (head === 'tasks' && id && action === 'canary') {
      state.openCanary(id, hex(body.answer, 'answer'), hex(body.salt, 'salt'));
      return [200, { ok: true }];
    }
    if (path === '/assignments') {
      const { id: validator, data } = authenticate(path, body, 'validatorId', validatorKeys);
      if (data.height !== state.height) throw new HttpError(401, 'stale request');
      // The assigned validators get the program and input references.
      return [200, {
        tasks: engine.openTasksFor(validator).map((t) => ({
          id: t.id, phase: t.phase, deadline: t.deadline,
          programHash: t.programHash, encryptedInputRef: t.encryptedInputRef,
          // The caller's own progress only, so a restarted worker can resume.
          committed: t.commitments.has(validator), revealed: t.reveals.has(validator),
        })),
      }];
    }
    if (head === 'tasks' && id && (action === 'commit' || action === 'reveal')) {
      const { id: validator, data } = authenticate(path, body, 'validatorId', validatorKeys);
      if (action === 'commit') state.commit(id, validator, hex(data.commitment, 'commitment'));
      else state.reveal(id, validator, hex(data.result, 'result'), hex(data.salt, 'salt'));
      return [200, { ok: true }];
    }
    if (head === 'escrows') return escrowRoute(path, id, action, body);
    throw new HttpError(404, 'not found');
  }

  return createServer((request, response) => {
    route(request)
      .catch((error: unknown): [number, unknown] => {
        if (error instanceof HttpError) return [error.status, { error: error.message }];
        if (error instanceof RuleError) return [409, { error: error.message }];
        if (error instanceof StateError) return [503, { error: error.message }];
        return [500, { error: 'internal error' }];
      })
      .then(([status, value]) => {
        response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify(value));
      });
  });
}
