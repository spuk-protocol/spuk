// An encrypted link between two agents over the relay: handshake, then JSON messages.
// Each side knows the other's Ed25519 public key in advance.

import { acceptOffer, completeOffer, createOffer } from './channel.ts';
import type { Identity, Session } from './channel.ts';
import type { RelayBox } from './relay.ts';

const WAIT = 30_000;

export interface Link {
  send(value: object): Promise<void>;
  receive<T>(): Promise<T>;
}

const link = (session: Session, inbox: RelayBox, outbox: RelayBox): Link => ({
  send: (value) => outbox.put(session.seal(Buffer.from(JSON.stringify(value)))),
  receive: async <T>() => JSON.parse(session.open(await inbox.take(WAIT)).toString()) as T,
});

export async function initiate(inbox: RelayBox, outbox: RelayBox, me: Identity): Promise<Link> {
  const offer = await createOffer();
  await outbox.put(offer.offer.key);
  const answer = JSON.parse((await inbox.take(WAIT)).toString()) as { sealed: string; signature: string };
  const done = await completeOffer(
    offer,
    { sealed: Buffer.from(answer.sealed, 'base64'), signature: Buffer.from(answer.signature, 'base64') },
    'xchacha20-poly1305',
    me,
  );
  await outbox.put(done.confirmation);
  return link(done.session, inbox, outbox);
}

export async function respond(inbox: RelayBox, outbox: RelayBox, me: Identity): Promise<Link> {
  const accepted = await acceptOffer({ key: await inbox.take(WAIT) }, 'xchacha20-poly1305', me);
  const { sealed, signature } = accepted.answer;
  await outbox.put(Buffer.from(JSON.stringify({ sealed: sealed.toString('base64'), signature: signature.toString('base64') })));
  return link(accepted.confirm(await inbox.take(WAIT)), inbox, outbox);
}
