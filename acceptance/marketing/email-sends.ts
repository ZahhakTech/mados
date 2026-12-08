// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_DOMAIN, E, MARKETING_TOOLS, SENDER_TOOLS, mailTo, marketingReady, sender } from '../_support/email.ts';
import type { OutboundEmail } from '../_support/fakes-email.ts';
import { fake } from '../_support/fakes.ts';
import { ADMIN, OWNER, R, done, poll, rest, type Job } from '../_support/steps.ts';
import * as C from '../contracts/contacts.ts';
import type { In, Out, z } from '../contracts/shared.ts';
import { DAY, HOUR, M, MINUTE, SAM, now } from './helpers.ts';

export { DAY, HOUR, MINUTE };

export type Sent = z.output<typeof M.EmailCampaignSent>;

export const SPRING = 'https://acme.example/spring';
export const MENU = 'https://acme.example/menu';

export const SEND_TOOLS: readonly string[] = ['contacts.create', 'email-templates.create', 'email-campaigns.get', 'email-domains.get', 'records.bulk.get', ...SENDER_TOOLS, ...MARKETING_TOOLS];

export interface Audience {
  ids: string[];
  emails: string[];
  tag: string;
}

let sets = 0;

export async function audience(h: Harness, expect: Expect, n: number, subAccount = 'Acme'): Promise<Audience> {
  const stamp = `${now(h).toString(36)}${++sets}${Math.random().toString(36).slice(2, 6)}`;
  const tag = `campaign-${stamp}`;
  const owner = rest(h, subAccount === 'Acme' ? OWNER : `${subAccount} Admin`, subAccount);
  const ids: string[] = [];
  const emails: string[] = [];
  for (let i = 0; i < n; i++) {
    const email = `camp.${stamp}.${i}@example.com`;
    ids.push((await done(expect, owner, C.ContactCreate, { firstName: `Reader${i}`, email, tags: [tag] }, `adding recipient ${i + 1} of ${n}`)).id);
    emails.push(email);
  }
  return { ids, emails, tag };
}

const ready = new WeakMap<Harness, string>();

export async function campaignSender(h: Harness, expect: Expect): Promise<string> {
  const known = ready.get(h);
  if (known !== undefined) return known;
  const hello = await sender(h, expect);
  await marketingReady(h, expect);
  const d = await done(expect, rest(h, ADMIN), E.DomainGet, { domain: CAST_DOMAIN }, `reading ${CAST_DOMAIN}`);
  if (d.warmUp !== null) {
    const daysLeft = d.warmUp.schedule.length - d.warmUp.day + 1;
    await h.clock.advance(daysLeft * DAY + HOUR);
    await h.engine?.settle();
    const after = await done(expect, rest(h, ADMIN), E.DomainGet, { domain: CAST_DOMAIN }, `reading ${CAST_DOMAIN} again`);
    expect.equal(after.warmUp, null, `${CAST_DOMAIN} has finished warming up`);
  }
  ready.set(h, hello.address);
  return hello.address;
}

export async function template(h: Harness, expect: Expect, who = SAM, subAccount = 'Acme') {
  return done(
    expect,
    rest(h, who, subAccount),
    E.TemplateCreate,
    {
      name: `Spring news ${now(h)}${Math.random().toString(36).slice(2, 6)}`,
      subject: 'Our spring news',
      document: [
        { type: 'text', props: { text: 'Hi {{contact.first_name|there}}, our spring menu is here, with soups made in house and fresh bread every morning.' } },
        { type: 'button', props: { text: 'See the spring menu', href: SPRING } },
        { type: 'button', props: { text: 'The full menu', href: MENU } },
      ],
    },
    'an Email template with two links',
  );
}

export async function campaign(h: Harness, expect: Expect, to: Audience, extra: Partial<In<typeof M.EmailCampaignCreate>> = {}, who = SAM) {
  const from = await campaignSender(h, expect);
  const t = await template(h, expect, who);
  return done(expect, rest(h, who), M.EmailCampaignCreate, { templateId: t.id, subject: 'Our spring news', from, audience: { tags: [to.tag] }, ...extra }, `an email Campaign to ${to.ids.length} Contacts`);
}

export function mailsTo(h: Harness, mark: number, to: Audience): OutboundEmail[] {
  return to.emails.flatMap((address) => mailTo(h, mark, address));
}

export function onceEach(h: Harness, mark: number, addresses: readonly string[]): { missing: string[]; twice: string[] } {
  const counts = new Map<string, number>();
  for (const m of fake(h, 'email').sent.slice(mark)) for (const to of m.to) if (addresses.includes(to)) counts.set(to, (counts.get(to) ?? 0) + 1);
  return { missing: addresses.filter((a) => !counts.has(a)), twice: [...counts].filter(([, n]) => n > 1).map(([a]) => a) };
}

export async function campaignNow(expect: Expect, d: Driver, id: string) {
  return done(expect, d, M.EmailCampaignGet, { id }, 'reading the Campaign');
}

export async function jobOf(expect: Expect, d: Driver, id: string): Promise<Job> {
  return done(expect, d, R.BulkGet, { id, results: true }, 'reading the send');
}

export async function untilJob(h: Harness, expect: Expect, id: string, until: (job: Job) => boolean, what: string, d: Driver = rest(h, SAM)): Promise<Job> {
  return poll(async () => {
    await h.engine?.settle();
    const job = await jobOf(expect, d, id);
    return until(job) ? job : null;
  }, what);
}

export const settled = (job: Job): boolean => job.status === 'finished' || job.status === 'cancelled';

export function jobIdOf(expect: Expect, sent: Sent, n = 0): string {
  const id = sent.sends[n]?.jobId;
  expect.ok(id !== undefined, `the Campaign has send ${n + 1} (${JSON.stringify(sent.sends)})`);
  return id ?? '';
}

export async function untilMails(h: Harness, mark: number, to: Audience, count: number, what: string): Promise<void> {
  await poll(async () => {
    await h.engine?.settle();
    return mailsTo(h, mark, to).length >= count ? true : null;
  }, what);
}

export async function later(h: Harness, ms: number): Promise<void> {
  await h.clock.advance(ms);
  await h.engine?.settle();
}

export async function sentNow(h: Harness, expect: Expect, id: string, to: Audience): Promise<{ sent: Sent; mails: OutboundEmail[] }> {
  const mark = fake(h, 'email').sent.length;
  const sent = await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id }, 'sending the Campaign now');
  await untilJob(h, expect, jobIdOf(expect, sent), settled, 'the send finishing');
  return { sent, mails: mailsTo(h, mark, to) };
}

export async function delivered(h: Harness, mails: readonly OutboundEmail[]): Promise<void> {
  for (const m of mails) await fake(h, 'email').report(m.id, 'delivered');
  await later(h, MINUTE);
}

export async function opened(h: Harness, mails: readonly OutboundEmail[]): Promise<void> {
  for (const m of mails) await fake(h, 'email').report(m.id, 'opened');
}

export async function clicked(h: Harness, mails: readonly OutboundEmail[], url: string): Promise<void> {
  for (const m of mails) await fake(h, 'email').report(m.id, 'clicked', { url });
}

export async function resultsWhen(h: Harness, expect: Expect, id: string, until: (r: Out<typeof M.EmailCampaignResults>) => boolean, what: string, d: Driver = rest(h, SAM)) {
  let last: Out<typeof M.EmailCampaignResults> | null = null;
  try {
    return await poll(async () => {
      await h.engine?.settle();
      last = await done(expect, d, M.EmailCampaignResults, { id }, "reading the Campaign's results");
      return until(last) ? last : null;
    }, what, 30_000);
  } catch (error) {
    throw new Error(`${(error as Error).message}; last results ${JSON.stringify(last)}`);
  }
}

export const SENT_TOOLS: readonly string[] = [...SEND_TOOLS, 'email-campaigns.create', 'email-campaigns.schedule'];
