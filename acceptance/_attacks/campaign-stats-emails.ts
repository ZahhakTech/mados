// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { E, sender } from '../_support/email.ts';
import { ADMIN, done, rest } from '../_support/steps.ts';
import { audience, campaign, campaignSender, jobIdOf, sentNow, settled, untilJob } from '../marketing/email-sends.ts';
import { DAY, M, SAM } from '../marketing/helpers.ts';

const checks: AttackChecks = {
  async 'the sender is ready'({ h, expect }) {
    await campaignSender(h, expect);
  },

  async 'a Campaign sent whole and another held then cancelled'({ h, expect }) {
    const today = expect.done<{ period: { to: string } }>(await rest(h, SAM).call('email-campaigns.statistics.get', { preset: 'last-7-days' }), 'reading the statistics').period.to;
    const day = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
    const window = { from: day(-2), to: day(2), kind: 'campaign' };
    const statistics = async () => {
      const s = expect.done<{ totals: Record<string, { value: number | null }> }>(await rest(h, SAM).call('email-campaigns.statistics.get', window), 'reading the statistics');
      return { emails: s.totals['emails']?.value ?? null, sent: s.totals['sent']?.value ?? null };
    };
    const results = async (id: string) => {
      const r = await done(expect, rest(h, SAM), M.EmailCampaignResults, { id }, 'reading its results');
      return { emails: r.emails, failed: r.sends.map((x) => x.failed) };
    };
    const before = await statistics();

    const wholeTo = await audience(h, expect, 2);
    const whole = await campaign(h, expect, wholeTo, { name: 'Spring newsletter, sent whole' });
    const { mails } = await sentNow(h, expect, whole.id, wholeTo);

    const own = await sender(h, expect, `hello@r${Math.random().toString(36).slice(2, 8)}.acme.example`);
    await done(expect, rest(h, ADMIN), E.DomainWarmUpSet, { id: own.domainId, dailyLimit: 0 }, 'setting its daily limit to 0');
    const heldTo = await audience(h, expect, 2);
    const held = await campaign(h, expect, heldTo, { name: 'Summer check-up reminder, cancelled', from: own.address });
    const scheduled = await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: held.id }, 'sending it now');
    const jobId = jobIdOf(expect, scheduled);
    await untilJob(h, expect, jobId, settled, 'its send finishing');
    const statuses = async () => (await h.pools.admin.query<{ status: string }>('SELECT status FROM email_messages WHERE bulk_job_id = $1 ORDER BY status', [jobId])).rows.map((r) => r.status);
    const heldBefore = await statuses();
    const heldResults = await results(held.id);
    const cancelled = await rest(h, SAM).call('email-campaigns.cancel', { id: held.id });
    expect.ok(cancelled.ok, `cancelling the held Campaign: ${cancelled.ok ? 'ok' : JSON.stringify(cancelled.error)}`);
    await h.engine?.settle();
    return {
      reached: mails.length,
      heldBefore,
      heldAfter: await statuses(),
      results: { whole: await results(whole.id), heldBeforeCancel: heldResults, cancelled: await results(held.id) },
      statistics: { before, after: await statistics() },
    };
  },
};

export default checks;
