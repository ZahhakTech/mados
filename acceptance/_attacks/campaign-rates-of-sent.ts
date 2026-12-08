// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { E, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { ADMIN, done, rest } from '../_support/steps.ts';
import { audience, campaign, campaignSender, jobIdOf, later, mailsTo, settled, untilJob } from '../marketing/email-sends.ts';
import { DAY, M, MINUTE, SAM } from '../marketing/helpers.ts';

export interface Read {
  results: { emails: number; sent: unknown; delivered: { count: number; rate: number | null }; bounced: { count: number; rate: number | null; hard: number; soft: number } };
  summary: { emails: number; sent: unknown; delivered: number; bounced: number };
}

const checks: AttackChecks = {
  async 'the sender is ready'({ h, expect }) {
    await campaignSender(h, expect);
  },

  async 'a Campaign partly sent, then cancelled, and one cancelled whole'({ h, expect }) {
    const today = expect.done<{ period: { to: string } }>(await rest(h, SAM).call('email-campaigns.statistics.get', { preset: 'last-7-days' }), 'reading the statistics').period.to;
    const day = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
    const window = { from: day(-2), to: day(2), kind: 'campaign' };
    const statistics = async () => {
      await h.engine?.settle();
      const s = expect.done<{ totals: Record<string, { value: number | null }> }>(await rest(h, SAM).call('email-campaigns.statistics.get', window), 'reading the statistics');
      const v = (k: string) => s.totals[k]?.value ?? null;
      return { emails: v('emails'), sent: v('sent'), delivered: v('delivered'), bounced: v('bounced'), deliveryRate: v('deliveryRate'), bounceRate: v('bounceRate') };
    };
    const read = async (id: string, jobId: string): Promise<Read> => {
      await h.engine?.settle();
      const r = await rest(h, SAM).call('email-campaigns.results.get', { id });
      expect.ok(r.ok, `reading the Campaign's results: ${r.ok ? 'ok' : JSON.stringify(r.error)}`);
      const s = await rest(h, SAM).call('email-logs.summary', { bulkJobIds: [jobId] });
      expect.ok(s.ok, `reading its send's summary: ${s.ok ? 'ok' : JSON.stringify(s.error)}`);
      const results = (r.ok ? r.data : {}) as Read['results'];
      const summary = (s.ok ? s.data : {}) as Read['summary'];
      return {
        results: { emails: results.emails, sent: results.sent, delivered: results.delivered, bounced: { count: results.bounced.count, rate: results.bounced.rate, hard: results.bounced.hard, soft: results.bounced.soft } },
        summary: { emails: summary.emails, sent: summary.sent, delivered: summary.delivered, bounced: summary.bounced },
      };
    };
    const statuses = async (jobId: string) => (await h.pools.admin.query<{ status: string }>('SELECT status FROM email_messages WHERE bulk_job_id = $1 ORDER BY status', [jobId])).rows.map((r) => r.status);
    const before = await statistics();

    const stamp = Math.random().toString(36).slice(2, 8);
    const partOwn = await sender(h, expect, `hello@p${stamp}.acme.example`);
    await done(expect, rest(h, ADMIN), E.DomainWarmUpSet, { id: partOwn.domainId, dailyLimit: 2 }, 'setting its daily limit to 2');
    const partTo = await audience(h, expect, 4);
    const part = await campaign(h, expect, partTo, { name: 'Autumn menu, two of four sent', from: partOwn.address });
    const mark = fake(h, 'email').sent.length;
    const partJob = jobIdOf(expect, await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: part.id }, 'sending it now'));
    await untilJob(h, expect, partJob, settled, 'its send finishing');
    const went = mailsTo(h, mark, partTo);
    const [deliveredMail, bouncedMail] = went;
    if (deliveredMail) await fake(h, 'email').report(deliveredMail.id, 'delivered');
    if (bouncedMail) await fake(h, 'email').report(bouncedMail.id, 'bounced', { bounce: 'mailbox-does-not-exist' });
    await later(h, MINUTE);
    const partBefore = await statuses(partJob);
    const partCancel = await rest(h, SAM).call('email-campaigns.cancel', { id: part.id });
    expect.ok(partCancel.ok, `cancelling the partly sent Campaign: ${partCancel.ok ? 'ok' : JSON.stringify(partCancel.error)}`);

    const wholeOwn = await sender(h, expect, `hello@w${stamp}.acme.example`);
    await done(expect, rest(h, ADMIN), E.DomainWarmUpSet, { id: wholeOwn.domainId, dailyLimit: 0 }, 'setting its daily limit to 0');
    const wholeTo = await audience(h, expect, 2);
    const whole = await campaign(h, expect, wholeTo, { name: 'Winter hours, cancelled before any went', from: wholeOwn.address });
    const wholeJob = jobIdOf(expect, await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: whole.id }, 'sending it now'));
    await untilJob(h, expect, wholeJob, settled, 'its send finishing');
    const wholeBefore = await statuses(wholeJob);
    const wholeCancel = await rest(h, SAM).call('email-campaigns.cancel', { id: whole.id });
    expect.ok(wholeCancel.ok, `cancelling the held Campaign: ${wholeCancel.ok ? 'ok' : JSON.stringify(wholeCancel.error)}`);
    await h.engine?.settle();

    return {
      went: went.length,
      statuses: { part: { before: partBefore, after: await statuses(partJob) }, whole: { before: wholeBefore, after: await statuses(wholeJob) } },
      part: await read(part.id, partJob),
      whole: await read(whole.id, wholeJob),
      statistics: { before, after: await statistics() },
    };
  },
};

export default checks;
