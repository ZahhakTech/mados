// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { DOMAIN_TOOLS, E, LOG_TOOLS, MARKETING_TOOLS, SENDER_TOOLS, domain, emails, marketingReady, ownSender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { scopedKey } from '../_support/platform.ts';
import { USER, without } from '../_support/messaging.ts';
import { ADMIN, ada, call, done, forbidden, mentions, refused, rest, withRole } from '../_support/steps.ts';
import { DAY, M, SAM } from '../marketing/helpers.ts';
import { audience, campaignNow, jobIdOf, later, mailsTo, onceEach, settled, template, untilJob } from '../marketing/email-sends.ts';

export const uses: BindingFile['uses'] = {
  'email.warm-up.ac1': [...SENDER_TOOLS, ...MARKETING_TOOLS, ...LOG_TOOLS, 'contacts.create', 'email-templates.create', 'email-campaigns.create', 'email-campaigns.schedule', 'email-campaigns.get', 'email-campaigns.results.get', 'records.bulk.get'],
  'email.warm-up.ac2': [...SENDER_TOOLS, 'keys.create', 'contacts.create', 'email.send'],
  'email.warm-up.ac3': [...DOMAIN_TOOLS],
  'email.warm-up.ac4': [...DOMAIN_TOOLS, 'email-domains.warm-up.set'],
};

export default {
  'email.warm-up.ac1': async ({ h, expect }) => {
    h.clock.freeze();
    const own = await ownSender(h, expect);
    await marketingReady(h, expect);
    const name = own.address.split('@')[1] ?? '';
    const d = await domain(h, expect, name);
    const limit = d.warmUp?.dailyLimit ?? 0;
    expect.ok(d.warmUp?.day === 1 && limit > 0 && d.warmUp.remainingToday === limit, `${name} was verified today, with its first day's limit unused (${JSON.stringify(d.warmUp)})`);
    const days = (d.warmUp?.schedule ?? []).map((s) => s.limit);
    const to = await audience(h, expect, 4 * limit);
    const t = await template(h, expect);
    const draft = await done(expect, rest(h, SAM), M.EmailCampaignCreate, { templateId: t.id, subject: 'Our spring news', from: own.address, audience: { tags: [to.tag] } }, `a Campaign to ${to.ids.length} Contacts from ${own.address}`);
    const mark = fake(h, 'email').sent.length;
    const schedulingDay = Math.floor(h.clock.now() / DAY);
    const sent = await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: draft.id }, 'sending the Campaign');
    await untilJob(h, expect, jobIdOf(expect, sent), settled, 'the send finishing');
    await later(h, 60_000);
    expect.equal(mailsTo(h, mark, to).length, limit, `${limit} go today`);
    const plan = new Map<number, { addresses: string[]; lastDueAt: number }>();
    for (const address of to.emails) {
      const [record] = await emails(h, expect, address);
      if (record?.status !== 'held') {
        expect.equal(Math.floor(Date.parse(record?.sentAt ?? '') / DAY), schedulingDay, `the email to ${address} went on the scheduling day`);
        continue;
      }
      expect.ok(record.blockReason === 'warm-up' && record.dueAt !== null, `a held email waits for warm-up, with its day (${JSON.stringify({ status: record.status, blockReason: record.blockReason, dueAt: record.dueAt })})`);
      const dueAt = Date.parse(record.dueAt ?? '');
      const day = Math.floor(dueAt / DAY) - schedulingDay;
      const batch = plan.get(day);
      if (batch) {
        batch.addresses.push(address);
        batch.lastDueAt = Math.max(batch.lastDueAt, dueAt);
      } else {
        plan.set(day, { addresses: [address], lastDueAt: dueAt });
      }
    }
    const planned = [...plan].sort(([a], [b]) => a - b);
    expect.equal([...plan.values()].reduce((n, batch) => n + batch.addresses.length, 0), 3 * limit, 'the rest wait, each with the day it goes');
    expect.ok(planned.every(([day, batch]) => day >= 1 && batch.addresses.length <= (days[day] ?? 0)), `scheduled over the following days, each within that day's limit (${JSON.stringify(days.slice(0, 4))}): ${JSON.stringify(planned.map(([day, batch]) => [day, batch.addresses.length]))}`);
    const dateOf = (day: number) => new Date((schedulingDay + day) * DAY).toISOString().slice(0, 10);
    const shown = JSON.stringify([await campaignNow(expect, rest(h, SAM), draft.id), await done(expect, rest(h, SAM), M.EmailCampaignResults, { id: draft.id }, "reading the Campaign's results")]);
    expect.ok(
      planned.length > 0 && planned.every(([day]) => shown.includes(dateOf(day))),
      `the Campaign shows the plan, with each following day a part goes (${planned.map(([day, batch]) => `${batch.addresses.length} on ${dateOf(day)}`).join(', ')}): ${shown}`,
    );
    for (const [day, batch] of planned) {
      const before = mailsTo(h, mark, to).length;
      await later(h, Math.max(0, batch.lastDueAt - h.clock.now()));
      expect.equal(mailsTo(h, mark, to).length - before, batch.addresses.length, `${batch.addresses.length} go on ${dateOf(day)}`);
      const { missing, twice } = onceEach(h, mark, batch.addresses);
      expect.ok(!missing.length && !twice.length, `each planned recipient got one email by ${dateOf(day)}`);
    }
    expect.equal(mailsTo(h, mark, to).length, to.emails.length, 'every Contact got the Campaign in the end');
    const { missing, twice } = onceEach(h, mark, to.emails);
    expect.ok(!missing.length && !twice.length, 'each Contact received the Campaign exactly once');
  },
  'email.warm-up.ac2': async ({ h, expect }) => {
    const own = await ownSender(h, expect);
    const name = own.address.split('@')[1] ?? '';
    const d = await domain(h, expect, name);
    expect.ok(d.warmUp !== null, `${name} is warming up`);
    const app = (await scopedKey(h, expect, { conversations: ['send'], contacts: ['view'] })).driver;
    const to = `ada.warm.${Date.now()}@example.com`;
    const a = await ada(h, expect, { email: to });
    const limit = d.warmUp?.dailyLimit ?? 0;
    for (let i = 0; i < limit + 1; i++) {
      const sent = await done(expect, app, E.EmailSend, { to: `warm.${i}.${Date.now()}@example.com`, from: own.address, subject: `News ${i}`, text: 'News', purpose: 'marketing' }, `marketing email ${i + 1}`);
      if (sent.status === 'held') break;
    }
    const used = await done(expect, rest(h, 'Acme Admin'), E.DomainGet, { id: d.id }, 'reading the warm-up schedule');
    expect.equal(used.warmUp?.remainingToday, 0, `${name} has used today's limit`);
    const receipt = await done(expect, app, E.EmailSend, { to, contactId: a.id, from: own.address, subject: 'Your receipt', text: 'Thanks', purpose: 'informational:receipts' }, 'the App sending Ada an order receipt');
    expect.ok(receipt.status !== 'held' && receipt.status !== 'blocked' && receipt.status !== 'failed', `the receipt goes at once (${receipt.status}: ${receipt.statusDetail ?? ''})`);
    expect.equal(receipt.dueAt, null, 'it is not held for later');
  },
  'email.warm-up.ac3': async ({ h, expect }) => {
    const d = await domain(h, expect);
    expect.ok(d.warmUp !== null, 'acme.example is warming up');
    await withRole(h, USER, without('email', ['view']), async () => {
      forbidden(expect, await call(rest(h, USER), E.DomainGet, { id: d.id }), 'a Role without view in Email opens its schedule');
    });
  },
  'email.warm-up.ac4': async ({ h, expect }) => {
    const d = await domain(h, expect);
    const today = d.warmUp?.dailyLimit ?? 0;
    expect.ok(d.warmUp !== null && today > 0, `acme.example is warming up (${JSON.stringify(d.warmUp)})`);
    const message = refused(expect, await call(rest(h, ADMIN), E.DomainWarmUpSet, { id: d.id, dailyLimit: today + 500 }), 'invalid_input', "raising today's limit above the schedule", 'dailyLimit');
    mentions(expect, message, ['raised by hand'], 'the error says warm-up limits cannot be raised by hand');
    const after = await done(expect, rest(h, ADMIN), E.DomainGet, { id: d.id }, 'reading the schedule again');
    expect.equal(after.warmUp?.dailyLimit, today, "today's limit is unchanged");
  },
} satisfies Bindings;
