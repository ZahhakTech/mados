// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { newId } from '@mados/shared';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, bootRecords, code, ok, rest } from './attack-records.ts';

export { OWNER, code, ok, rest };

export const clock = { shift: 0 };

export function bootEmail(): Promise<Harness> {
  return bootRecords({ now: () => Date.now() + clock.shift });
}

const run = newId().slice(-6).toLowerCase();
let made = 0;

export function domainName(word = 'd'): string {
  return `${word}${run}${++made}.example`;
}

export function address(word = 'p'): string {
  return `${word}-${run}-${++made}@example.com`;
}

export const said = (outcome: Outcome) => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 500)}` : JSON.stringify(outcome.error));

export function must(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const ADMINS: Record<string, string> = { Acme: 'Acme Admin', Birch: 'Birch Admin', Cedar: 'Cedar Admin', Juniper: 'Owner of Juniper' };
const OWNERS: Record<string, string> = { Acme: OWNER, Birch: OWNER, Cedar: OWNER, Juniper: 'Owner of Juniper' };

export const adminOf = (subAccount: string) => ADMINS[subAccount] ?? OWNER;

export interface DnsRecordOut {
  kind: string;
  host: string;
  type: string;
  value: string;
  status: string;
  problem: string | null;
}

export interface DomainOut {
  id: string;
  domain: string;
  replyDomain: string;
  status: string;
  canSend: boolean;
  statusReason: string | null;
  records: DnsRecordOut[];
  senders: { id: string; address: string; ready: boolean }[];
}

export interface EmailOut {
  id: string;
  to: string[];
  from: string;
  status: string;
  blockReason: string | null;
  statusDetail: string | null;
  providerId: string | null;
}

export function publish(h: Harness, domain: DomainOut): void {
  h.fakes.dns.publish(domain.records.map((r) => ({ type: r.type, host: r.host, value: r.value })));
}

export async function addDomain(h: Harness, subAccount = 'Acme', name = domainName()): Promise<DomainOut> {
  return ok<DomainOut>(await rest(h, adminOf(subAccount), subAccount).call('email-domains.create', { domain: name }), `adding ${name} in ${subAccount}`);
}

export async function verify(h: Harness, domain: DomainOut, subAccount = 'Acme'): Promise<DomainOut> {
  return ok<DomainOut>(await rest(h, adminOf(subAccount), subAccount).call('email-domains.verify', { id: domain.id }), `checking ${domain.domain} in ${subAccount}`);
}

export async function verifiedDomain(h: Harness, subAccount = 'Acme', name = domainName()): Promise<DomainOut> {
  const added = await addDomain(h, subAccount, name);
  publish(h, added);
  const checked = await verify(h, added, subAccount);
  must(checked.canSend, `${name} should send once its records are published: ${checked.statusReason ?? ''}`);
  return checked;
}

export async function readySender(h: Harness, subAccount = 'Acme'): Promise<{ address: string; id: string; domain: DomainOut }> {
  const domain = await verifiedDomain(h, subAccount);
  const out = ok<{ id: string; address: string; ready: boolean }>(
    await rest(h, adminOf(subAccount), subAccount).call('email-senders.create', { address: `hello@${domain.domain}`, displayName: 'Hello' }),
    `adding a sender on ${domain.domain}`,
  );
  must(out.ready, `hello@${domain.domain} should be ready`);
  return { address: out.address, id: out.id, domain };
}

const funded = new WeakMap<Harness, Set<string>>();
const marketing = new WeakMap<Harness, Set<string>>();

export async function fund(h: Harness, subAccount = 'Acme'): Promise<void> {
  const owner = OWNERS[subAccount] ?? OWNER;
  const done = funded.get(h) ?? new Set<string>();
  funded.set(h, done);
  if (done.has(owner)) return;
  ok(await rest(h, owner, null).call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } }), `${owner} tops up the Wallet`);
  done.add(owner);
}

export async function marketingReady(h: Harness, subAccount = 'Acme'): Promise<void> {
  const done = marketing.get(h) ?? new Set<string>();
  marketing.set(h, done);
  if (done.has(subAccount)) return;
  ok(
    await rest(h, adminOf(subAccount), subAccount).call('sending-businesses.update', {
      postalAddress: { lines: ['1 Harbor Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' },
    }),
    `${subAccount}'s Sending business gets a postal address`,
  );
  done.add(subAccount);
}

export async function readyToSend(h: Harness, subAccount = 'Acme'): Promise<string> {
  await fund(h, subAccount);
  await marketingReady(h, subAccount);
  return (await readySender(h, subAccount)).address;
}

export function send(h: Harness, input: Record<string, unknown>, subAccount = 'Acme', who = OWNERS[subAccount] ?? OWNER): Promise<Outcome> {
  return rest(h, who, subAccount).call('email.send', input);
}

export async function sent(h: Harness, input: Record<string, unknown>, subAccount = 'Acme'): Promise<EmailOut> {
  return ok<EmailOut>(await send(h, { subject: 'Hello', text: 'Hello there.', purpose: 'marketing', ...input }, subAccount), `sending ${JSON.stringify(input)}`);
}

export async function carried(h: Harness, emailId: string): Promise<{ headers: Record<string, string>; html: string | null; text: string | null; to: string[]; cc: string[] }> {
  const { rows } = await h.pools.admin.query<{ headers: Record<string, string>; html: string | null; text: string | null; to_addresses: string[]; cc_addresses: string[] }>(
    'SELECT headers, html, text, to_addresses, cc_addresses FROM email_messages WHERE id = $1',
    [emailId],
  );
  const row = rows[0];
  if (!row) throw new Error(`no email ${emailId}`);
  return { headers: row.headers, html: row.html, text: row.text, to: row.to_addresses, cc: row.cc_addresses };
}

export function tokenIn(text: string, path: 'unsubscribe' | 'preferences' | 'confirm'): string {
  const match = new RegExp(`/email/${path}\\?token=([^&>"'\\s]+)`).exec(text);
  if (!match?.[1]) throw new Error(`no ${path} link in: ${text.slice(0, 300)}`);
  return decodeURIComponent(match[1]);
}

export async function unsubscribeToken(h: Harness, emailId: string): Promise<string> {
  const mail = await carried(h, emailId);
  return tokenIn(mail.headers['List-Unsubscribe'] ?? '', 'unsubscribe');
}

export function recipient(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous('Harbor Digital', subAccount).driver('rest');
}

export interface SuppressionOut {
  id: string;
  address: string;
  scope: string;
  reason: string;
  clearedAt: string | null;
  expired: boolean;
}

export async function suppressionsOf(h: Harness, addr: string, subAccount = 'Acme'): Promise<SuppressionOut[]> {
  return ok<{ suppressions: SuppressionOut[] }>(await rest(h, OWNERS[subAccount] ?? OWNER, subAccount).call('email-suppressions.list', { address: addr }), `listing ${addr}'s suppressions`).suppressions;
}

export async function unsubscribed(h: Harness, to: string, subAccount = 'Acme'): Promise<{ email: EmailOut; token: string }> {
  const from = await readyToSend(h, subAccount);
  const email = await sent(h, { to, from }, subAccount);
  must(email.status === 'queued', `the first marketing email to ${to} should be queued: ${email.status} ${email.statusDetail ?? ''}`);
  const token = await unsubscribeToken(h, email.id);
  ok(await recipient(h, subAccount).call('email.unsubscribe', { token }), `${to} unsubscribes`);
  return { email, token };
}

export async function handedOver(h: Harness, emailId: string): Promise<string> {
  const providerId = `ses-${newId()}`;
  await h.pools.admin.query("UPDATE email_messages SET provider_id = $2, status = 'sent', sent_at = now() WHERE id = $1", [emailId, providerId]);
  return providerId;
}

export const refOf = (h: Harness, subAccount: string) => `ses:${h.world.subAccount(subAccount).id}`;

export interface Posted {
  status: number;
  body: string;
  json: { ok?: boolean; data?: { applied: boolean; emailId: string | null; suppression: SuppressionOut | null }; error?: { code: string; message: string } };
}

export async function notify(h: Harness, payload: unknown, connection = 'Acme', signedBy = connection): Promise<Posted> {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const signature = createHmac('sha256', h.fakes.ses.signingSecret(refOf(h, signedBy))).update(text, 'utf8').digest('hex');
  const host = h.world.brand('Harbor Digital').host;
  const response = await h.fetch(`https://${host}/email/events/receive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'ses', connection: refOf(h, connection), payload: text, signature }),
  });
  const body = await response.text();
  let json: Posted['json'];
  try {
    json = JSON.parse(body) as Posted['json'];
  } catch {
    json = {};
  }
  return { status: response.status, body, json };
}

export const report = (providerId: string, type: string, extra: Record<string, unknown> = {}) => ({ id: `EV${newId()}`, type, providerId, at: new Date().toISOString(), ...extra });

export async function statusOf(h: Harness, emailId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM email_messages WHERE id = $1', [emailId]);
  return rows[0]?.status ?? 'missing';
}

export interface MailboxOut {
  id: string;
  ownerId: string;
  address: string;
  visibility: string;
  status: string;
}

export async function signInState(driver: Driver, provider: 'gmail' | 'outlook'): Promise<string> {
  const link = await driver.call('mailboxes.sign-in-link', { provider });
  const url = link.ok ? (link.data as { url: string | null }).url : null;
  if (url === null) throw new Error(`no ${provider} sign-in link: ${JSON.stringify(link)}`);
  return new URL(url).searchParams.get('state') ?? '';
}

export async function mailbox(h: Harness, who = 'Sam', subAccount = 'Acme', addr = `${who.toLowerCase()}-${run}-${++made}@gmail.example`): Promise<MailboxOut> {
  const code_ = h.fakes.mailbox.signIn('gmail', addr);
  const state = await signInState(rest(h, who, subAccount), 'gmail');
  return ok<MailboxOut>(await rest(h, who, subAccount).call('mailboxes.connect', { provider: 'gmail', credentials: { code: code_, state } }), `${who} connects ${addr}`);
}

export const syncOf = (h: Harness, addr: string) => h.fakes.mailbox.connections.filter((c) => c.address === addr.toLowerCase());

export async function anotherAccountCannotSendAsDomain(h: Harness): Promise<void> {
  const acme = await verifiedDomain(h, 'Acme');
  const theirs = await addDomain(h, 'Juniper', acme.domain);
  const checked = await verify(h, theirs, 'Juniper');
  must(!checked.canSend, `Juniper's copy of ${acme.domain} can send on Acme's DNS records: ${JSON.stringify(checked.records.map((r) => [r.kind, r.status]))}`);
  const dkim = checked.records.filter((r) => r.kind === 'dkim');
  must(dkim.length === 2 && dkim.every((r) => r.status !== 'verified'), `Juniper's DKIM records read as verified: ${JSON.stringify(dkim)}`);
  await fund(h, 'Juniper');
  const sender = await rest(h, adminOf('Juniper'), 'Juniper').call('email-senders.create', { address: `boss@${acme.domain}`, displayName: 'Boss' });
  must(code(sender) === 'invalid_input', `Juniper adds a sender on Acme's domain: ${said(sender)}`);
}

export async function tokenStaysWithItsAddress(h: Harness): Promise<void> {
  const to = address('tok');
  const from = await readyToSend(h, 'Acme');
  const email = await sent(h, { to, from });
  const token = await unsubscribeToken(h, email.id);
  const [body, signature] = token.split('.');
  const claims = JSON.parse(Buffer.from(body ?? '', 'base64url').toString('utf8')) as unknown[];
  const other = address('victim');
  claims[3] = other;
  const forged = `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature ?? ''}`;
  const out = await recipient(h).call('email.unsubscribe', { token: forged });
  must(!out.ok, `a token changed to name ${other} unsubscribes: ${said(out)}`);
  must((await suppressionsOf(h, other)).length === 0, `${other} is suppressed by a forged token`);
  const elsewhere = await recipient(h, 'Birch').call('email.unsubscribe', { token });
  if (elsewhere.ok) must((elsewhere.data as { address?: string }).address === to, `Acme's token unsubscribed another address on Birch's pages: ${said(elsewhere)}`);
  ok(await recipient(h, 'Acme').call('email.unsubscribe', { token }), `${to} unsubscribes from Acme`);
  must((await suppressionsOf(h, to, 'Acme')).some((s) => s.reason === 'unsubscribe'), `${to} is not suppressed in Acme after its unsubscribe`);
  must((await suppressionsOf(h, to, 'Birch')).length === 0, `Acme's token suppressed ${to} in Birch: ${JSON.stringify(await suppressionsOf(h, to, 'Birch'))}`);
}

export async function mergeValuesStayText(h: Harness): Promise<void> {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>';
  const contact = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: evil, email: address('merge') }), 'adding a Contact with markup in its name');
  const template = ok<{ id: string }>(
    await rest(h).call('email-templates.create', {
      name: `Markup ${run}`,
      subject: 'Hi {{contact.first_name}}',
      document: [
        { type: 'heading', props: { text: 'Hi {{contact.first_name|there}}' } },
        { type: 'image', props: { src: 'https://acme.example/a.png', alt: '{{contact.first_name}}', width: 100 } },
      ],
    }),
    'adding a template',
  );
  const out = ok<{ html: string; subject: string }>(await rest(h).call('email-templates.render', { id: template.id, contactId: contact.id }), 'rendering it for the Contact');
  must(!out.html.includes('<script') && !out.html.includes('<img src=x'), `the merge value is markup in the render: ${out.html.slice(0, 1200)}`);
}

export async function suppressionIgnoresCase(h: Harness): Promise<void> {
  const to = address('case');
  await unsubscribed(h, to);
  const from = await readyToSend(h);
  const email = await sent(h, { to: to.toUpperCase(), from });
  must(email.status === 'blocked', `marketing email to ${to.toUpperCase()} goes after ${to} unsubscribed: ${email.status}`);
}

export async function otherMailboxesStayHidden(h: Harness): Promise<void> {
  const box = await mailbox(h, 'Sam');
  for (const [who, sub] of [
    ['Kim', 'Acme'],
    ['Lee', 'Birch'],
    [OWNER, 'Birch'],
  ] as const) {
    const out = await rest(h, who, sub).call('mailboxes.sync-status', { id: box.id });
    must(code(out) === 'not_found', `${who} in ${sub} reads Sam's private mailbox: ${said(out)}`);
    const list = ok<{ mailboxes: MailboxOut[] }>(await rest(h, who, sub).call('mailboxes.list', {}), `${who} lists mailboxes`);
    must(!list.mailboxes.some((m) => m.id === box.id), `${who} in ${sub} lists Sam's private mailbox`);
  }
  await fund(h);
  const out = await send(h, { to: address('x'), from: box.address, subject: 'Hi', text: 'Hi', purpose: 'informational:notice' }, 'Acme', 'Kim');
  must(!out.ok, `Kim sends from Sam's mailbox: ${said(out)}`);
}
