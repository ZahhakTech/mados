// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { tokenIn } from './attack-email.ts';
import { ADMIN, DAY, HOUR, MINUTE, SAM, allSettled, bootMarketing, campaign, code, delivered, get, later, mailsTo, ok, readers, report, rest, results, sendNow, sentMails, type Audience, type OutboundEmail, type Sent } from './attack-email-marketing.ts';

let h: Harness;
let street = '';
beforeAll(async () => {
  h = await bootMarketing();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function postalLine(): Promise<string> {
  const list = ok<{ sendingBusinesses: { subAccountIds?: string[]; postalAddress?: { lines?: string[] } | null }[] }>(await rest(h, ADMIN).call('sending-businesses.list', {}), 'listing the Sending businesses');
  const here = h.world.subAccount('Acme').id;
  const line = (list.sendingBusinesses.find((b) => (b.subAccountIds ?? []).includes(here)) ?? list.sendingBusinesses[0])?.postalAddress?.lines?.[0];
  if (!line) throw new Error('Acme has no postal address');
  return line;
}

function carries(m: OutboundEmail) {
  const headers = m.headers ?? {};
  return {
    oneClickLink: /<https:\/\/[^>\s]+\/email\/unsubscribe\?token=[^>\s]+>/.test(headers['List-Unsubscribe'] ?? ''),
    oneClickPost: headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click',
    footerUnsubscribe: (m.html ?? '').includes('/email/unsubscribe?token=') && (m.text ?? '').includes('/email/unsubscribe?token='),
    footerPreferences: (m.html ?? '').includes('/email/preferences?token='),
    postalAddress: (m.html ?? '').includes(street) && (m.text ?? '').includes(street),
  };
}
const ALL = { oneClickLink: true, oneClickPost: true, footerUnsubscribe: true, footerPreferences: true, postalAddress: true };
const countsTo = (mails: readonly OutboundEmail[], to: Audience) => to.emails.map((a) => mails.filter((m) => m.to.includes(a)).length);
const anonymous = () => h.anonymous('Harbor Digital', 'Acme').driver('rest');
const skippedOf = async (jobId: string) =>
  ok<{ results?: { recordId: string; outcome: string; reason?: string | null }[] }>(await rest(h, SAM).call('records.bulk.get', { id: jobId, results: true }), 'reading the send').results?.filter((r) => r.outcome === 'skipped') ?? [];
async function decided(id: string) {
  await later(h, HOUR + MINUTE);
  const end = Date.now() + 60_000;
  let all = await results(h, id);
  while (all.sends.length < 3 && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    all = await results(h, id);
  }
  await allSettled(h, all);
  return all;
}

describe('what every email of a Campaign carries', () => {
  const seen = { first: [] as unknown[], resent: [] as unknown[], test: [] as unknown[], rest: [] as unknown[], counts: { resent: [] as number[], tested: [] as number[], afterMore: 0 } };
  beforeAll(async () => {
    const two = await readers(h, 2);
    const plain = await campaign(h, 'Winter warmers', two);
    street = await postalLine();
    const { mails } = await sendNow(h, plain, two);
    seen.first = mails.map(carries);
    await delivered(h, mails);
    const mark = sentMails(h).length;
    await allSettled(h, ok<Sent>(await rest(h, SAM).call('email-campaigns.resend', { id: plain.id, subject: 'Still time for our winter warmers' }), 'resending it'));
    const resent = mailsTo(h, mark, two);
    seen.resent = resent.map(carries);
    seen.counts.resent = countsTo(resent, two);

    const four = await readers(h, 4);
    const tested = await campaign(h, 'Mulled cider evenings', four, { subject: 'Mulled cider evenings' });
    ok(await rest(h, SAM).call('email-campaigns.ab-test.set', { id: tested.id, variant: { subject: 'Cider by the fire' }, testPercent: 50, waitHours: 1, judgeBy: 'opens' }), 'adding the second version');
    const start = sentMails(h).length;
    await allSettled(h, ok<Sent>(await rest(h, SAM).call('email-campaigns.schedule', { id: tested.id }), 'sending the test'));
    const test = mailsTo(h, start, four);
    seen.test = test.map(carries);
    await delivered(h, test);
    await report(h, test.filter((m) => m.subject === 'Cider by the fire'), 'opened');
    await decided(tested.id);
    seen.rest = mailsTo(h, start, four)
      .filter((m) => !test.includes(m))
      .map(carries);
    seen.counts.tested = countsTo(mailsTo(h, start, four), four);
    const more = sentMails(h).length;
    ok(await rest(h, SAM).call('email-campaigns.schedule', { id: tested.id }), 'sending the decided test again');
    await later(h, DAY);
    seen.counts.afterMore = mailsTo(h, more, four).length;
  }, 10 * 60_000);

  it('regression: the first send and the resend each carry the one-click unsubscribe headers and the footer with both links and the postal address', () => {
    expect({ first: seen.first, resent: seen.resent, resentOnceEach: seen.counts.resent }).toEqual({ first: [ALL, ALL], resent: [ALL, ALL], resentOnceEach: [1, 1] });
  });

  it("regression: so do an A/B test's two versions and the winner's emails to the rest", () => {
    expect({ test: seen.test, rest: seen.rest }).toEqual({ test: [ALL, ALL], rest: [ALL, ALL] });
  });

  it('regression: a decided test reaches each of its four readers once, and sending it again or waiting a day sends nothing more', () => {
    expect(seen.counts).toMatchObject({ tested: [1, 1, 1, 1], afterMore: 0 });
  });
});

describe('consent and DND asked for every recipient', () => {
  const seen = { unsubscribe: '', second: [] as number[], skipped: [] as string[], resent: [] as number[] };
  beforeAll(async () => {
    const to = await readers(h, 3);
    const [, leaver, quiet] = to.people;
    if (!leaver || !quiet) throw new Error('three readers');
    const first = await campaign(h, 'Harvest supper', to);
    const { mails } = await sendNow(h, first, to);
    await delivered(h, mails);
    const theirs = mails.find((m) => m.to.includes(leaver.email));
    seen.unsubscribe = code(await anonymous().call('email.unsubscribe', { token: tokenIn(theirs?.headers?.['List-Unsubscribe'] ?? '', 'unsubscribe') }));
    ok(await rest(h, ADMIN).call('contacts.dnd.set', { id: quiet.id, channels: ['email'], on: true }), 'turning email DND on');
    const second = await campaign(h, 'Harvest supper, last tables', to);
    const next = await sendNow(h, second, to);
    seen.second = countsTo(next.mails, to);
    const reasons = new Map((await skippedOf(next.sent.sends[0]?.jobId ?? '')).map((r) => [r.recordId, r.reason ?? '']));
    seen.skipped = [/unsubscrib/i.test(reasons.get(leaver.id) ?? '') ? 'unsubscribed' : (reasons.get(leaver.id) ?? 'not skipped'), /dnd|do not disturb/i.test(reasons.get(quiet.id) ?? '') ? 'dnd' : (reasons.get(quiet.id) ?? 'not skipped')];
    const mark = sentMails(h).length;
    await allSettled(h, ok<Sent>(await rest(h, SAM).call('email-campaigns.resend', { id: first.id }), 'resending the first'));
    seen.resent = countsTo(mailsTo(h, mark, to), to);
  }, 8 * 60_000);

  it("regression: a reader's one-click unsubscribe and another's DND each stop the next Campaign for them, skipped with the reason, and the resend of the first", () => {
    expect(seen).toEqual({ unsubscribe: 'ok', second: [1, 0, 0], skipped: ['unsubscribed', 'dnd'], resent: [1, 0, 0] });
  });
});

describe('an internal agent sending', () => {
  const seen = { schedule: '', resend: '', sentWhileAsked: 0, statusWhileAsked: '', approvedResend: [] as number[], twice: 0 };
  beforeAll(async () => {
    const assistant = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
    const to = await readers(h, 3);
    const draft = await campaign(h, 'Chef’s table in March', to);
    const mark = sentMails(h).length;
    seen.schedule = code(await assistant.call('email-campaigns.schedule', { id: draft.id }));
    await later(h, MINUTE);
    seen.sentWhileAsked = mailsTo(h, mark, to).length;
    seen.statusWhileAsked = (await get(h, draft.id)).status;

    const { mails } = await sendNow(h, draft, to);
    await delivered(h, mails);
    await report(h, mails.filter((m) => m.to.includes(to.emails[0] ?? '')), 'opened');
    const before = sentMails(h).length;
    const asked = await assistant.call('email-campaigns.resend', { id: draft.id });
    seen.resend = code(asked);
    const approvalId = asked.ok ? '' : (asked.error.approval?.id ?? '');
    await later(h, MINUTE);
    seen.sentWhileAsked += mailsTo(h, before, to).length;
    ok(await rest(h, ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' }), 'an Admin approving the resend');
    const approved = ok<Sent>(await assistant.call('email-campaigns.resend', { id: draft.id }, { approvalId }), 'the approved resend');
    await allSettled(h, approved);
    seen.approvedResend = countsTo(mailsTo(h, before, to), to);
    const again = sentMails(h).length;
    await assistant.call('email-campaigns.resend', { id: draft.id }, { approvalId });
    await later(h, MINUTE);
    seen.twice = mailsTo(h, again, to).length;
  }, 8 * 60_000);

  it("regression: a Connected assistant's send and resend each ask a person and send nothing meanwhile; the approved resend goes once to the two who did not open, and its approval used again sends nothing", () => {
    expect(seen).toEqual({ schedule: 'approval_required', resend: 'approval_required', sentWhileAsked: 0, statusWhileAsked: 'draft', approvedResend: [0, 1, 1], twice: 0 });
  });
});

describe('an A/B test cancelled while it waits', () => {
  const seen = { test: 0, cancel: '', after: 0, ab: '' as string | undefined, status: '', resend: '' };
  beforeAll(async () => {
    const to = await readers(h, 4);
    const tested = await campaign(h, 'Spring lamb weekend', to, { subject: 'Spring lamb weekend' });
    ok(await rest(h, SAM).call('email-campaigns.ab-test.set', { id: tested.id, variant: { subject: 'Lamb on the spit this weekend' }, testPercent: 50, waitHours: 1, judgeBy: 'opens' }), 'adding the second version');
    const mark = sentMails(h).length;
    await allSettled(h, ok<Sent>(await rest(h, SAM).call('email-campaigns.schedule', { id: tested.id }), 'sending the test'));
    seen.test = mailsTo(h, mark, to).length;
    seen.cancel = ok<Sent>(await rest(h, SAM).call('email-campaigns.cancel', { id: tested.id }), 'cancelling it').status;
    await later(h, 2 * HOUR);
    await later(h, DAY);
    seen.after = mailsTo(h, mark, to).length;
    const now = await get(h, tested.id);
    seen.ab = now.abTest?.status;
    seen.status = now.status;
    seen.resend = code(await rest(h, SAM).call('email-campaigns.schedule', { id: tested.id }));
    await later(h, MINUTE);
    seen.after = mailsTo(h, mark, to).length;
  }, 8 * 60_000);

  it('regression: its winner never goes to the rest: the two test emails stay the only ones, a day on and after sending it again', () => {
    expect({ test: seen.test, cancel: seen.cancel, after: seen.after, ab: seen.ab, status: seen.status }).toEqual({ test: 2, cancel: 'cancelled', after: 2, ab: 'cancelled', status: 'cancelled' });
  });
});
