// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { fund, marketingReady, notify, readySender } from './attack-email.ts';
import { code, ok, rest } from './attack-records.ts';

export { code, ok, rest };

export const SAM = 'Sam';
export const ADMIN = 'Acme Admin';
export const OWNER = 'Acme Owner';
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export type OutboundEmail = Harness['fakes']['email']['sent'][number];
export interface Audience {
  ids: string[];
  emails: string[];
  tag: string;
}

export function bootMarketing(): Promise<Harness> {
  return acceptanceTemplate().then((template) => boot({ template, engine: true }));
}

export async function later(h: Harness, ms: number): Promise<void> {
  await h.clock.advance(ms);
  await h.engine?.settle();
}

const PEOPLE: readonly (readonly [string, string])[] = [
  ['Marisol', 'Ortega'],
  ['Desmond', 'Achebe'],
  ['Ingrid', 'Halvorsen'],
  ['Tobias', 'Lindqvist'],
  ['Priya', 'Raghunathan'],
  ['Callum', 'Fairweather'],
  ['Noor', 'Haddad'],
  ['Beatrix', 'Vandermeer'],
  ['Kofi', 'Mensah'],
  ['Elodie', 'Marchetti'],
  ['Hamish', 'Abernathy'],
  ['Yuki', 'Tanabe'],
];
const WORDS = ['harbor', 'maple', 'willow', 'copper', 'juniper', 'meadow', 'ember', 'saffron', 'linden', 'orchard', 'pebble', 'heron', 'clover', 'thistle', 'lantern', 'marigold'];
let sets = 0;

export function word(): string {
  const letters = randomUUID().replace(/[^a-f]/g, '').slice(0, 5) || 'abcde';
  return `${WORDS[sets++ % WORDS.length] ?? 'harbor'}${letters}`;
}

export interface Reader {
  id: string;
  firstName: string;
  email: string;
}
export type Readers = Audience & { people: Reader[] };

export async function readers(h: Harness, n: number): Promise<Readers> {
  const stamp = word();
  const tag = `${stamp}-readers`;
  const people: Reader[] = [];
  for (let i = 0; i < n; i++) {
    const [firstName, lastName] = PEOPLE[i % PEOPLE.length] ?? ['Marisol', 'Ortega'];
    const round = i < PEOPLE.length ? '' : `.${WORDS[Math.floor(i / PEOPLE.length) % WORDS.length] ?? 'maple'}`;
    const email = `${firstName}.${lastName}${round}@${stamp}.example.com`.toLowerCase();
    const made = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email, tags: [tag] }), `adding ${firstName} ${lastName}`);
    people.push({ id: made.id, firstName, email });
  }
  return { ids: people.map((p) => p.id), emails: people.map((p) => p.email), tag, people };
}

export const GREETING = 'our spring menu is here, with soups made in house and fresh bread every morning.';
export const MENU = 'https://acme.example/spring-menu';

export const body = (href = MENU): Record<string, unknown>[] => [
  { type: 'text', props: { text: `Hi {{contact.first_name|there}}, ${GREETING}` } },
  { type: 'button', props: { text: 'See the spring menu', href } },
];

export async function template(h: Harness, name: string, document: Record<string, unknown>[] = body(), subject = 'Our spring menu'): Promise<{ id: string; name: string }> {
  return ok<{ id: string; name: string }>(await rest(h, SAM).call('email-templates.create', { name: `${name} ${word()}`, subject, document }), `the Email template ${name}`);
}

export interface Campaign {
  id: string;
  name: string;
  status: string;
  abTest: { status: string; winner: string | null } | null;
}
export interface Send {
  jobId: string;
  status: string;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  notStarted: number;
}
export type Sent = Campaign & { sends: Send[] };

export async function campaign(h: Harness, name: string, to: Audience, extra: Record<string, unknown> = {}): Promise<Campaign> {
  const from = await sender(h);
  const templateId = typeof extra['templateId'] === 'string' ? extra['templateId'] : (await template(h, name)).id;
  return ok<Campaign>(await rest(h, SAM).call('email-campaigns.create', { name, subject: 'Our spring menu', from, audience: { tags: [to.tag] }, ...extra, templateId }), `the email Campaign ${name}`);
}

const senders = new WeakMap<Harness, string>();

export async function sender(h: Harness): Promise<string> {
  const known = senders.get(h);
  if (known !== undefined) return known;
  await fund(h);
  await marketingReady(h);
  const made = await readySender(h);
  const domain = ok<{ warmUp: { day: number; schedule: unknown[] } | null }>(await rest(h, ADMIN).call('email-domains.get', { id: made.domain.id }), 'reading the sending domain');
  if (domain.warmUp !== null) await later(h, (domain.warmUp.schedule.length - domain.warmUp.day + 1) * DAY + HOUR);
  senders.set(h, made.address);
  return made.address;
}

export const sentMails = (h: Harness): OutboundEmail[] => h.fakes.email.sent;

export function mailsTo(h: Harness, mark: number, to: Audience): OutboundEmail[] {
  return sentMails(h)
    .slice(mark)
    .filter((m) => m.to.some((a) => to.emails.includes(a)));
}

export async function allSettled(h: Harness, sent: { sends: { jobId: string }[] }): Promise<void> {
  const end = Date.now() + 120_000;
  for (const s of sent.sends) {
    for (;;) {
      await h.engine?.settle();
      const job = ok<{ status: string }>(await rest(h, SAM).call('records.bulk.get', { id: s.jobId }), 'reading a send');
      if (job.status === 'finished' || job.status === 'cancelled') break;
      if (Date.now() > end) throw new Error(`the send ${s.jobId} is still ${job.status}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

export async function sendNow(h: Harness, c: { id: string }, to: Audience, by: Driver = rest(h, SAM)): Promise<{ sent: Sent; mails: OutboundEmail[] }> {
  const mark = sentMails(h).length;
  const sent = ok<Sent>(await by.call('email-campaigns.schedule', { id: c.id }), 'sending the Campaign now');
  await allSettled(h, sent);
  return { sent, mails: mailsTo(h, mark, to) };
}

export const get = async (h: Harness, id: string, by: Driver = rest(h, SAM)) => ok<Campaign>(await by.call('email-campaigns.get', { id }), 'reading the Campaign');

export interface Results {
  emails: number;
  delivered: { count: number | null };
  opened: { count: number | null };
  clicked: { count: number | null };
  bounced: { count: number | null };
  machineOpens: number;
  machineClicks: number;
  sends: Send[];
  versions: { version: string; winner: boolean; opened: number | null; delivered: number }[];
  [key: string]: unknown;
}
export async function results(h: Harness, id: string): Promise<Results> {
  await h.engine?.settle();
  return ok<Results>(await rest(h, SAM).call('email-campaigns.results.get', { id }), "reading the Campaign's results");
}

type Report = Parameters<Harness['fakes']['email']['report']>;
export async function report(h: Harness, mails: readonly OutboundEmail[], event: Report[1], options?: Report[2]): Promise<void> {
  for (const m of mails) await h.fakes.email.report(m.id, event, options);
}

export async function delivered(h: Harness, mails: readonly OutboundEmail[]): Promise<void> {
  await report(h, mails, 'delivered');
  await later(h, MINUTE);
}

export async function sesNotice(h: Harness, mail: OutboundEmail, eventType: 'Open' | 'Bounce' | 'Delivery' | 'Click', part: Record<string, unknown>): Promise<{ status: number; body: string }> {
  const at = new Date(h.clock.now()).toISOString();
  const key = eventType.charAt(0).toLowerCase() + eventType.slice(1);
  const text = JSON.stringify({ eventType, eventId: `ses-${randomUUID()}`, mail: { messageId: mail.id, timestamp: at }, [key]: { timestamp: at, ...part } });
  const posted = await notify(h, text, 'Acme');
  return { status: posted.status, body: posted.body };
}

export const said = (outcome: Outcome) => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 400)}` : JSON.stringify(outcome.error));
