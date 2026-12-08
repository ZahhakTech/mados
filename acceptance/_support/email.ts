// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import * as V from '../contracts/conversations.ts';
import * as E from '../contracts/email.ts';
import * as PL from '../contracts/platform.ts';
import * as WA from '../contracts/wallet.ts';
import type { In, Out } from '../contracts/shared.ts';
import { fake } from './fakes.ts';
import { waitFor } from './messaging.ts';
import type { OutboundEmail } from './fakes-email.ts';
import { ADMIN, OWNER, call, done, entries, ident, poll, rest, userId } from './steps.ts';

export { E };

export type Domain = Out<typeof E.DomainGet>;
export type EmailRecord = Out<typeof E.LogGet>;
export type Mailbox = Out<typeof E.MailboxList>['mailboxes'][number];

export const CAST_DOMAIN = 'acme.example';
export const CAST_REPLY_DOMAIN = 'reply.acme.example';
export const CAST_SENDER = 'hello@acme.example';
export const SAM_MAILBOX = 'sam@acme.example';
export const KIM_MAILBOX = 'kim@acme.example';

export const FUND_TOOLS = ['wallet.topups.create'] as const;

const fundedAccounts = new WeakMap<Harness, Set<string>>();

export async function funded(h: Harness, expect: Expect, subAccount = 'Acme'): Promise<void> {
  const owner = subAccount === 'Juniper' ? 'Owner of Juniper' : OWNER;
  const done_ = fundedAccounts.get(h) ?? new Set<string>();
  fundedAccounts.set(h, done_);
  if (done_.has(owner)) return;
  await done(expect, rest(h, owner, null), WA.TopUpCreate, { amount: { amountMicros: 100_000_000, currency: 'USD' } }, `${owner} tops up the Wallet`);
  done_.add(owner);
}

export const MARKETING_TOOLS = ['sending-businesses.update'] as const;

export async function marketingReady(h: Harness, expect: Expect, subAccount = 'Acme'): Promise<void> {
  const admin = `${subAccount} Admin`;
  await done(
    expect,
    rest(h, admin, subAccount),
    CS.SendingBusinessUpdate,
    { postalAddress: { lines: ['1 Harbor Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' } },
    `${subAccount}'s Sending business gets a postal address`,
  );
}

export const DOMAIN_TOOLS = ['email-domains.get', 'email-domains.create', 'email-domains.verify'] as const;

export function publish(h: Harness, domain: Domain, except: readonly string[] = []): void {
  fake(h, 'dns').publish(domain.records.filter((r) => !except.includes(r.kind)).map((r) => ({ type: r.type, host: r.host, value: r.value })));
}

export async function domain(h: Harness, expect: Expect, name = CAST_DOMAIN, subAccount = 'Acme'): Promise<Domain> {
  const admin = subAccount === 'Acme' ? rest(h, ADMIN) : rest(h, `${subAccount} Admin`, subAccount);
  const found = await call(admin, E.DomainGet, { domain: name });
  let current: Domain = found.ok ? E.DomainGet.output.parse(found.data) : await done(expect, admin, E.DomainCreate, { domain: name }, `adding ${name}`);
  if (!current.canSend) {
    publish(h, current);
    current = await done(expect, admin, E.DomainVerify, { id: current.id }, `verifying ${name}`);
    expect.ok(current.canSend, `${name} can send once its records are published: ${current.statusReason ?? ''}`);
  }
  return current;
}

export async function withoutDomain(h: Harness, expect: Expect, name = CAST_DOMAIN): Promise<void> {
  const admin = rest(h, ADMIN);
  const found = await call(admin, E.DomainGet, { domain: name });
  if (found.ok) await done(expect, admin, E.DomainDelete, { id: E.DomainGet.output.parse(found.data).id }, `removing ${name} first`);
}

export async function byAssistant(h: Harness, expect: Expect, recordId: string, sponsor: string, what: string): Promise<void> {
  const last = (await entries(h, recordId)).at(-1);
  expect.equal({ kind: last?.principalKind, onBehalfOf: last?.onBehalfOf }, { kind: 'connected-assistant', onBehalfOf: userId(h, sponsor) }, `${what}: the Activity log names the assistant and ${sponsor}`);
}

export const SENDER_TOOLS: readonly string[] = [...DOMAIN_TOOLS, 'email-senders.create', ...FUND_TOOLS];

export interface CastSender {
  id: string;
  address: string;
  domainId: string;
  replyDomain: string;
}

export async function sender(h: Harness, expect: Expect, address = CAST_SENDER, subAccount = 'Acme'): Promise<CastSender> {
  const name = address.split('@')[1] ?? CAST_DOMAIN;
  const d = await domain(h, expect, name, subAccount);
  await funded(h, expect, subAccount);
  const found = d.senders.find((s) => s.address === address);
  const admin = subAccount === 'Acme' ? rest(h, ADMIN) : rest(h, `${subAccount} Admin`, subAccount);
  const s = found ?? (await done(expect, admin, E.SenderCreate, { address, displayName: subAccount }, `adding the sender ${address}`));
  expect.ok(s.ready, `${address} is ready to send from`);
  return { id: s.id, address: s.address, domainId: d.id, replyDomain: d.replyDomain };
}

export function ownSender(h: Harness, expect: Expect, subAccount = 'Acme'): Promise<CastSender> {
  return sender(h, expect, `hello@${ident(h, CAST_DOMAIN)}`, subAccount);
}

export const MAILBOX_TOOLS = ['mailboxes.list', 'mailboxes.sign-in-link', 'mailboxes.connect'] as const;

export async function linkState(h: Harness, expect: Expect, who: string, provider: 'gmail' | 'outlook'): Promise<string> {
  const link = await rest(h, who).call('mailboxes.sign-in-link', { provider });
  const url = link.ok ? (link.data as { url: string | null }).url : null;
  expect.ok(url !== null, `${who} is given ${provider}'s sign-in link (${JSON.stringify(link)})`);
  return new URL(url ?? 'https://none.invalid/').searchParams.get('state') ?? '';
}

export async function connected(h: Harness, expect: Expect, who: string, provider: 'gmail' | 'outlook', address: string): Promise<Mailbox> {
  const session = rest(h, who);
  const list = await done(expect, session, E.MailboxList, {}, `listing ${who}'s mailboxes`);
  const found = list.mailboxes.find((m) => m.address === address && m.status === 'connected');
  if (found) return found;
  const state = await linkState(h, expect, who, provider);
  const code = fake(h, provider).consent(address);
  return done(expect, session, E.MailboxConnect, { provider, credentials: { code, state } }, `connecting ${who}'s ${provider === 'gmail' ? 'Gmail' : 'Outlook'} mailbox ${address}`);
}

export async function imapConnected(h: Harness, expect: Expect, who: string, address: string, options: { maxConnections?: number } = {}): Promise<Mailbox> {
  const session = rest(h, who);
  const list = await done(expect, session, E.MailboxList, {}, `listing ${who}'s mailboxes`);
  const found = list.mailboxes.find((m) => m.address === address && m.status === 'connected');
  if (found) return found;
  const server = await fake(h, 'imap').account(address, options);
  return done(expect, session, E.MailboxConnect, { provider: 'imap', credentials: server }, `connecting ${who}'s IMAP mailbox ${address} with its server details`);
}

export const mailbox = (h: Harness, expect: Expect): Promise<Mailbox> => connected(h, expect, 'Sam', 'gmail', SAM_MAILBOX);

export const kimMailbox = (h: Harness, expect: Expect): Promise<Mailbox> => connected(h, expect, 'Kim', 'outlook', KIM_MAILBOX);

export async function mailboxNow(h: Harness, expect: Expect, who: string, id: string): Promise<Mailbox | undefined> {
  return (await done(expect, rest(h, who), E.MailboxList, {}, `listing ${who}'s mailboxes`)).mailboxes.find((m) => m.id === id);
}

export const LOG_TOOLS = ['email-logs.list'] as const;

export async function emails(h: Harness, expect: Expect, recipient: string, who = ADMIN, subAccount = 'Acme', extra: Partial<In<typeof E.LogList>> = {}): Promise<EmailRecord[]> {
  const page = await done(expect, rest(h, who, subAccount), E.LogList, { recipient, limit: 200, ...extra }, `${who} searches the email log for ${recipient}`);
  return page.emails.map((e) => ({ ...e, events: [] }));
}

export async function recordOf(h: Harness, expect: Expect, recipient: string, messageId: string, who = ADMIN, subAccount = 'Acme'): Promise<EmailRecord> {
  return poll(async () => (await emails(h, expect, recipient, who, subAccount)).find((e) => e.messageId === messageId) ?? null, 'the email in the log');
}

export const SENT_TOOLS: readonly string[] = [...SENDER_TOOLS, ...LOG_TOOLS, 'conversations.send'];

export async function sent(h: Harness, expect: Expect, contactId: string, address: string, who = ADMIN, extra: { subject?: string; purpose?: string } = {}): Promise<EmailRecord & { providerId: string }> {
  await sender(h, expect);
  const message = await done(
    expect,
    rest(h, who),
    V.Send,
    { contactId, channel: 'email', from: CAST_SENDER, subject: extra.subject ?? `Hello ${Date.now()}`, body: 'Hello, see https://acme.example/offer', ...(extra.purpose ? { purpose: extra.purpose } : {}) },
    `${who} emails ${address}`,
  );
  const record = await recordOf(h, expect, address, message.id);
  if (!record.providerId) throw new Error(`the email to ${address} has no provider id`);
  return { ...record, providerId: record.providerId };
}

export function mailTo(h: Harness, mark: number, to: string): OutboundEmail[] {
  return fake(h, 'email').sent.slice(mark).filter((m) => m.to.includes(to));
}

export function tokenIn(text: string): string {
  const match = /[?&]token=([^&>"'\s]+)/.exec(text);
  if (!match?.[1]) throw new Error(`no link with a token in: ${text.slice(0, 300)}`);
  return decodeURIComponent(match[1]);
}

export function unsubscribeToken(expect: Expect, email: OutboundEmail): string {
  const header = Object.entries(email.headers).find(([k]) => k.toLowerCase() === 'list-unsubscribe')?.[1];
  expect.ok(header, 'the email carries a List-Unsubscribe header');
  const post = Object.entries(email.headers).find(([k]) => k.toLowerCase() === 'list-unsubscribe-post')?.[1];
  expect.equal(post, 'List-Unsubscribe=One-Click', 'and the one-click header of RFC 8058');
  return tokenIn(header ?? '');
}

export function recipient(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous('Harbor Digital', subAccount).driver('rest');
}

export interface BusinessEvent {
  type: string;
  data: Record<string, unknown>;
  at: Date;
}

export async function businessEvents(h: Harness, type: string, since: Date, subAccount = 'Acme'): Promise<BusinessEvent[]> {
  const { rows } = await h.pools.migrator.query<{ type: string; data: Record<string, unknown>; at: Date }>(
    `SELECT event_type AS type, data, created_at AS at FROM outbox_events
     WHERE kind = 'business' AND event_type = $1 AND sub_account_id = $2 AND created_at >= $3 ORDER BY created_at`,
    [type, h.world.subAccount(subAccount).id, since],
  );
  return rows;
}

export async function emailEvents(h: Harness, since: Date, subAccount = 'Acme'): Promise<BusinessEvent[]> {
  const { rows } = await h.pools.migrator.query<{ type: string; data: Record<string, unknown>; at: Date }>(
    `SELECT event_type AS type, data, created_at AS at FROM outbox_events
     WHERE kind = 'business' AND event_type LIKE 'email.%' AND sub_account_id = $1 AND created_at >= $2 ORDER BY created_at`,
    [h.world.subAccount(subAccount).id, since],
  );
  return rows;
}

export const ATTENTION_TOOLS = ['needs-attention.list'] as const;

export async function attention(h: Harness, expect: Expect, who: string, words: readonly string[], what: string, subAccount: string | null = 'Acme'): Promise<void> {
  await poll(async () => {
    const text = JSON.stringify(await done(expect, rest(h, who, subAccount), PL.NeedsAttentionList, {}, 'reading Needs attention')).toLowerCase();
    return words.every((word) => text.includes(word.toLowerCase())) ? true : null;
  }, `${what}: Needs attention naming ${words.join(', ')}`, 10_000);
}

export async function mailToSam(h: Harness, expect: Expect, contactId: string, from: string, subject: string, ms = 60_000) {
  await fake(h, 'gmail').deliver(SAM_MAILBOX, { from, subject, text: `About ${subject}` });
  return waitFor(h, expect, contactId, (m) => m.direction === 'inbound' && m.subject === subject, `the email '${subject}' in the conversation for Sam`, ms);
}

export async function mailToKim(h: Harness, expect: Expect, contactId: string, from: string, subject: string, ms = 60_000) {
  await fake(h, 'outlook').deliver(KIM_MAILBOX, { from, subject, text: `About ${subject}` });
  return waitFor(h, expect, contactId, (m) => m.direction === 'inbound' && m.subject === subject, `the email '${subject}' in the conversation for Kim`, ms, 'Kim');
}
