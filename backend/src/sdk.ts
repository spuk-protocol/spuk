// TypeScript agent SDK for the local development API, plus the secure channel.
// It adds no protocol rule: the commitment scheme is supplied by the caller because
// it is undecided.

import { randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { signedBytes } from './api.ts';
import type { CommitmentScheme } from './ports.ts';

export { Session, acceptOffer, completeOffer, createOffer } from './channel.ts';
export type { Aead, Answer, Identity, Offer, OfferState } from './channel.ts';
export type { CommitmentScheme } from './ports.ts';
export { ShieldedWallet } from './wallet.ts';
export type { LockedNote, Note } from './wallet.ts';
export { WalletFile } from './wallet-file.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface TaskView {
  id: string;
  status: 'open' | 'accepted' | 'failed';
  round: 'quorum' | 'committee' | 'challenge';
  phase: 'commit' | 'reveal' | 'window';
  deadline: number;
  settlement: 'locked' | 'released' | 'refunded';
  height: number;
}

export interface Assignment {
  id: string;
  phase: 'commit' | 'reveal';
  deadline: number;
  programHash: string;
  encryptedInputRef: string;
  /** What the server already holds from this validator. */
  committed: boolean;
  revealed: boolean;
}

/** Secret until reveal. Keep it: without it the validator cannot reveal. */
export interface Opening {
  result: Buffer;
  salt: Buffer;
}

export class SpukClient {
  #base: string;

  constructor(baseUrl: string) {
    const url = new URL(baseUrl);
    // The development API has no transport security, so only loopback is allowed.
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
      throw new Error('only a local development API is supported');
    }
    this.#base = url.origin;
  }

  async request<T>(path: string, body?: object): Promise<T> {
    const response = await fetch(this.#base + path, body === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const value = (await response.json()) as T & { error?: string };
    if (!response.ok) throw new ApiError(response.status, value.error ?? 'request failed');
    return value;
  }

  /** A canary is posted like any task, with a commitment to its known answer. */
  async postTask(task: { programHash: string; encryptedInputRef: string; amount: bigint }, canary?: Buffer): Promise<string> {
    return (await this.request<{ id: string }>('/tasks', {
      ...task, amount: task.amount.toString(), canaryCommitment: canary?.toString('hex'),
    })).id;
  }

  async openCanary(taskId: string, answer: Buffer, salt: Buffer): Promise<void> {
    await this.request(`/tasks/${encodeURIComponent(taskId)}/canary`, { answer: answer.toString('hex'), salt: salt.toString('hex') });
  }

  getTask(id: string): Promise<TaskView> {
    return this.request(`/tasks/${encodeURIComponent(id)}`);
  }

  async height(): Promise<number> {
    return (await this.request<{ height: number }>('/height')).height;
  }
}

/** An identity that signs requests, and builds openings for its own commitments. */
class Signer {
  readonly id: string;
  protected client: SpukClient;
  protected scheme: CommitmentScheme;
  #key: KeyObject;
  #field: 'validatorId' | 'agentId';

  constructor(field: 'validatorId' | 'agentId', client: SpukClient, id: string, privateKey: KeyObject, scheme: CommitmentScheme) {
    this.#field = field;
    this.client = client;
    this.id = id;
    this.#key = privateKey;
    this.scheme = scheme;
  }

  /** A fresh 256-bit salt each call. Store the opening before sending the commitment. */
  prepare(result: Buffer): Opening {
    return { result: Buffer.from(result), salt: randomBytes(32) };
  }

  protected signed<T>(path: string, data: object): Promise<T> {
    const payload = JSON.stringify({ [this.#field]: this.id, ...data });
    return this.client.request<T>(path, { payload, signature: sign(null, signedBytes(path, payload), this.#key).toString('hex') });
  }
}

export class ValidatorAgent extends Signer {
  constructor(client: SpukClient, id: string, privateKey: KeyObject, scheme: CommitmentScheme) {
    super('validatorId', client, id, privateKey, scheme);
  }

  async assignments(): Promise<Assignment[]> {
    const height = await this.client.height();
    return (await this.signed<{ tasks: Assignment[] }>('/assignments', { height })).tasks;
  }

  async commit(taskId: string, { result, salt }: Opening): Promise<void> {
    const commitment = this.scheme.validator(result, salt, this.id).toString('hex');
    await this.signed(`/tasks/${encodeURIComponent(taskId)}/commit`, { commitment });
  }

  async reveal(taskId: string, { result, salt }: Opening): Promise<void> {
    await this.signed(`/tasks/${encodeURIComponent(taskId)}/reveal`, {
      result: result.toString('hex'), salt: salt.toString('hex'),
    });
  }
}

export interface EscrowView {
  id: string;
  buyer: string;
  seller: string;
  amount: bigint;
  timeoutHeight: number;
  state: 'locked' | 'committed' | 'revealed' | 'paid' | 'refunded' | 'expired';
  /** The task that verifies the work, once the seller has committed. */
  taskId?: string;
  /** Present only for the buyer, after payment. */
  result?: Buffer;
}

/** A buyer or seller using the sealed escrow. */
export class TradingAgent extends Signer {
  constructor(client: SpukClient, id: string, privateKey: KeyObject, scheme: CommitmentScheme) {
    super('agentId', client, id, privateKey, scheme);
  }

  async openEscrow(terms: { seller: string; amount: bigint; timeoutHeight: number; programHash?: string; encryptedInputRef?: string }): Promise<string> {
    const height = await this.client.height();
    const nonce = randomBytes(16).toString('hex'); // keeps two equal requests distinct
    return (await this.signed<{ id: string }>('/escrows', { ...terms, amount: terms.amount.toString(), height, nonce })).id;
  }

  async commit(escrowId: string, { result, salt }: Opening): Promise<void> {
    const commitment = this.scheme.seller(result, salt).toString('hex');
    await this.signed(`/escrows/${encodeURIComponent(escrowId)}/commit`, { commitment });
  }

  async reveal(escrowId: string, { result, salt }: Opening): Promise<void> {
    await this.signed(`/escrows/${encodeURIComponent(escrowId)}/reveal`, {
      result: result.toString('hex'), salt: salt.toString('hex'),
    });
  }

  async view(escrowId: string): Promise<EscrowView> {
    const height = await this.client.height();
    const view = await this.signed<Omit<EscrowView, 'amount' | 'result'> & { amount: string; result?: string }>(
      `/escrows/${encodeURIComponent(escrowId)}/view`, { height });
    return {
      ...view, amount: BigInt(view.amount),
      result: view.result === undefined ? undefined : Buffer.from(view.result, 'hex'),
    };
  }
}
