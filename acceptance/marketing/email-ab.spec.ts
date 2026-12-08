// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { unsubscribed } from '../contacts/sends.ts';
import { fake } from '../_support/fakes.ts';
import type { OutboundEmail } from '../_support/fakes-email.ts';
import { ADMIN, R, approvalOf, many, poll } from '../_support/steps.ts';
import { M, P, SAM, asLacking, call, done, mentions, refused, rest } from './helpers.ts';
import { HOUR, MINUTE, SENT_TOOLS, SPRING, type Audience, audience, campaign, campaignNow, delivered, jobOf, later, settled, untilJob } from './email-sends.ts';

const A = 'Our spring news';
const B = 'Fresh bread, every morning';
const TOOLS = [...SENT_TOOLS, 'email-campaigns.ab-test.set', 'email-campaigns.results.get'];

const thousands = new WeakMap<Harness, Audience>();

async function thousand(h: Harness, expect: Expect): Promise<Audience> {
  const known = thousands.get(h);
  if (known) return known;
  const tag = `ab-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const emails = Array.from({ length: 1000 }, (_, i) => `ab.${tag}.${i}@example.com`);
  const ids = await many(h, expect, 1000, (i) => ({ firstName: `Reader${i}`, email: emails[i] ?? '' }), 'Acme', [tag]);
  const made = { ids, emails, tag };
  thousands.set(h, made);
  return made;
}

function bySubject(h: Harness, mark: number, to: Audience, subject: string): OutboundEmail[] {
  return fake(h, 'email').sent.slice(mark).filter((m) => m.subject === subject && m.to.some((a) => to.emails.includes(a)));
}

async function tested(h: Harness, expect: Expect, to: Audience, options: { judgeBy?: 'opens' | 'clicks'; testPercent?: number; waitHours?: number } = {}) {
  const draft = await campaign(h, expect, to, { subject: A });
  const set = await done(
    expect,
    rest(h, SAM),
    M.EmailCampaignAbTestSet,
    { id: draft.id, variant: { subject: B }, testPercent: options.testPercent ?? 20, waitHours: options.waitHours ?? 4, judgeBy: options.judgeBy ?? 'clicks' },
    `testing '${B}' against '${A}'`,
  );
  expect.equal(set.abTest?.status, 'draft', 'the test is set');
  return draft;
}

async function testSent(h: Harness, expect: Expect, id: string, to: Audience) {
  const mark = fake(h, 'email').sent.length;
  const sent = await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id }, 'sending the Campaign');
  expect.equal(sent.sends.length, 2, 'two test sends start, one per version');
  for (const s of sent.sends) await untilJob(h, expect, s.jobId, settled, 'a test send finishing');
  return { mark, a: bySubject(h, mark, to, A), b: bySubject(h, mark, to, B) };
}

async function clicks(h: Harness, mails: readonly OutboundEmail[]): Promise<void> {
  for (const m of mails) await fake(h, 'email').report(m.id, 'clicked', { url: SPRING });
}

async function decided(h: Harness, expect: Expect, id: string, waitHours: number) {
  await later(h, waitHours * HOUR + MINUTE);
  const third = await poll(async () => {
    await h.engine?.settle();
    const c = await done(expect, rest(h, SAM), M.EmailCampaignResults, { id }, "reading the Campaign's results");
    return c.sends[2] ?? null;
  }, 'the winner going to the rest', 60_000);
  return untilJob(h, expect, third.jobId, settled, "the rest's send finishing");
}

export const uses: BindingFile['uses'] = {
  'marketing.email-campaign.ab-test.ac1': TOOLS,
  'marketing.email-campaign.ab-test.ac2': TOOLS,
  'marketing.email-campaign.ab-test.ac3': [...TOOLS, 'tracking.set'],
  'marketing.email-campaign.ab-test.ac4': TOOLS,
  'marketing.email-campaign.ab-test.ac5': [...TOOLS, 'consent.withdraw'],
  'marketing.email-campaign.ab-test.ac6': [...TOOLS, 'approvals.get'],
};

export default {
  'marketing.email-campaign.ab-test.ac1': async ({ h, expect }) => {
    const to = await thousand(h, expect);
    const draft = await tested(h, expect, to, { judgeBy: 'clicks', testPercent: 20, waitHours: 4 });
    const { mark, a, b } = await testSent(h, expect, draft.id, to);
    expect.equal([a.length, b.length], [100, 100], 'the 20% test sends each subject to 100 Contacts');
    await delivered(h, [...a, ...b]);
    await clicks(h, b.slice(0, 12));
    await clicks(h, a.slice(0, 3));
    const job = await decided(h, expect, draft.id, 4);
    const tested1 = new Set([...a, ...b].flatMap((m) => m.to));
    const rest800 = bySubject(h, mark, to, B).filter((m) => !b.includes(m));
    expect.equal([rest800.length, job.total], [800, 800], 'after 4 hours the remaining 800 Contacts get the second subject');
    expect.ok(rest800.every((m) => !m.to.some((x) => tested1.has(x))), 'none of them was in the test');
    expect.equal(bySubject(h, mark, to, A).length, 100, 'and the first subject goes to no one else');
    const now = await campaignNow(expect, rest(h, SAM), draft.id);
    expect.equal([now.abTest?.status, now.abTest?.winner], ['decided', 'b'], 'the second version won');
  },

  'marketing.email-campaign.ab-test.ac2': async ({ h, expect }) => {
    const to = await audience(h, expect, 3);
    const draft = await campaign(h, expect, to, { subject: A });
    await asLacking(h, 'marketing', ['create'], async (d) => refused(expect, await call(d, M.EmailCampaignAbTestSet, { id: draft.id, variant: { subject: B } }), 'forbidden', 'adding a second version'));
    expect.equal((await campaignNow(expect, rest(h, SAM), draft.id)).abTest, null, 'the draft has no test');
  },

  'marketing.email-campaign.ab-test.ac3': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const before = await done(expect, admin, P.TrackingSet, {}, 'reading the tracking settings');
    await done(expect, admin, P.TrackingSet, { opens: false }, 'open tracking off');
    try {
      const to = await audience(h, expect, 3);
      const draft = await campaign(h, expect, to, { subject: A });
      const message = refused(expect, await call(rest(h, SAM), M.EmailCampaignAbTestSet, { id: draft.id, variant: { subject: B }, judgeBy: 'opens' }), 'invalid_input', 'choosing opens to pick the winner', 'judgeBy');
      mentions(expect, message, ['not tracked'], 'saying opens are not tracked');
    } finally {
      await done(expect, admin, P.TrackingSet, { opens: before.opens }, 'open tracking as it was, for later steps');
    }
  },

  'marketing.email-campaign.ab-test.ac4': async ({ h, expect }) => {
    const to = await audience(h, expect, 20);
    const draft = await tested(h, expect, to, { judgeBy: 'clicks', testPercent: 50, waitHours: 1 });
    const { mark, a, b } = await testSent(h, expect, draft.id, to);
    expect.equal([a.length, b.length], [5, 5], 'the 50% test sends each subject to 5 Contacts');
    await delivered(h, [...a, ...b]);
    await clicks(h, a.slice(0, 2));
    await clicks(h, b.slice(0, 2));
    await decided(h, expect, draft.id, 1);
    const restA = bySubject(h, mark, to, A).filter((m) => !a.includes(m));
    expect.equal([restA.length, bySubject(h, mark, to, B).length], [10, 5], 'on the same click rate, the first version goes to the other 10');
  },

  'marketing.email-campaign.ab-test.ac5': async ({ h, expect }) => {
    const to = await audience(h, expect, 10);
    const draft = await tested(h, expect, to, { judgeBy: 'clicks', testPercent: 40, waitHours: 2 });
    const { mark, a, b } = await testSent(h, expect, draft.id, to);
    const index = to.emails.findIndex((address) => ![...a, ...b].some((m) => m.to.includes(address)));
    const bob = to.emails[index] ?? '';
    await later(h, HOUR);
    await unsubscribed(h, expect, bob);
    const job = await decided(h, expect, draft.id, 1);
    expect.equal(fake(h, 'email').sent.slice(mark).filter((m) => m.to.includes(bob)).length, 0, 'Bob gets no email of the Campaign');
    const result = (await jobOf(expect, rest(h, SAM), job.id)).results?.find((r) => r.recordId === to.ids[index]);
    expect.equal(result?.outcome, 'skipped', `he is skipped as the winner goes out (${JSON.stringify(result)})`);
    mentions(expect, result?.reason ?? '', ['unsubscribe'], 'with the unsubscribe reason');
  },

  'marketing.email-campaign.ab-test.ac6': async ({ h, expect }) => {
    const to = await thousand(h, expect);
    const draft = await tested(h, expect, to, { judgeBy: 'clicks', testPercent: 20, waitHours: 4 });
    const assistant = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
    const mark = fake(h, 'email').sent.length;
    const outcome = await call(assistant, M.EmailCampaignSchedule, { id: draft.id });
    const approvalId = approvalOf(expect, outcome, 'the assistant sending the Campaign');
    const words = outcome.ok ? '' : outcome.error.message;
    mentions(expect, words, [A, B], 'one approval names both versions');
    const asked = await done(expect, rest(h, ADMIN), R.ApprovalGet, { id: approvalId }, 'reading the approval');
    expect.equal([asked.status, asked.count], ['waiting', 1000], `and all 1,000 Contacts (${words})`);
    await h.engine?.settle();
    await later(h, MINUTE);
    expect.equal(fake(h, 'email').sent.length - mark, 0, 'nothing goes until a person approves');
  },
} satisfies Bindings;
