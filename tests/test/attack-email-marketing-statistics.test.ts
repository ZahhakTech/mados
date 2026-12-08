// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { tokenIn } from './attack-email.ts';
import { ADMIN, DAY, HOUR, MINUTE, OWNER, SAM, allSettled, bootMarketing, campaign, code, delivered, later, mailsTo, ok, readers, report, rest, results, sendNow, sender, sentMails, word, type Audience, type OutboundEmail, type Readers, type Sent } from './attack-email-marketing.ts';
import { asRole } from './attack-records.ts';

let h: Harness;
const ZONE = 'America/New_York';
const HARBOR_OWNER = 'Owner of Harbor';
let W = { from: '', to: '' };

beforeAll(async () => {
  h = await bootMarketing();
  await sender(h);
  ok(await rest(h, OWNER).call('settings.general.set', { key: 'general.time-zone', value: ZONE }), 'putting Acme on New York time');
  const today = localDay(h.clock.now(), ZONE);
  W = { from: shift(today, -5), to: shift(today, 25) };
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type Figure = { value: number | null; previous: number | null; change: number | null };
interface KindRow {
  kind: string;
  sent: number;
  delivered: number;
  opened: number | null;
  clicked: number | null;
  bounced: number;
  unsubscribed: number;
  complained: number;
}
interface DayRow {
  date: string;
  sent: number;
  delivered: number;
  opened: number | null;
  clicked: number | null;
  openRate: number | null;
  clickRate: number | null;
}
interface TopRow {
  id: string;
  kind: string;
  name: string;
  sent: number;
  delivered: number;
  opened: number | null;
  clicked: number | null;
  clicks: number | null;
  openRate: number | null;
  clickRate: number | null;
}
interface Stats {
  timeZone: string;
  period: { from: string; to: string };
  previous: { from: string; to: string };
  kind: string | null;
  totals: Record<string, Figure>;
  kinds: KindRow[];
  days: DayRow[];
  previousDays: DayRow[];
  top: TopRow[];
  expired: boolean;
}
interface Summary {
  emails: number;
  delivered: number;
  opened: number;
  clicked: number;
  opens: { unique: number; total: number };
  clicks: { unique: number; total: number };
  bounced: number;
  bounces: { hard: number; soft: number };
  unsubscribed: number;
  complained: number;
  machineOpens: number;
  machineClicks: number;
  expired: boolean;
}

function localDay(ms: number, zone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}
function localTime(ms: number, zone: string): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? NaN);
  return { hour: n('hour'), minute: n('minute') };
}
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

async function stats(input: Record<string, unknown> = W, d: Driver = rest(h, SAM)): Promise<Stats> {
  await h.engine?.settle();
  return ok<Stats>(await d.call('email-campaigns.statistics.get', input), `reading the Statistics ${JSON.stringify(input)}`);
}
async function summary(jobIds: string[], d: Driver = rest(h, SAM)): Promise<Summary> {
  return ok<Summary>(await d.call('email-logs.summary', { bulkJobIds: jobIds }), 'reading the sends’ results');
}
const jobsOf = async (id: string) => (await results(h, id)).sends.map((s) => s.jobId);

const COUNTS = ['emails', 'sent', 'delivered', 'opened', 'opens', 'clicked', 'clicks', 'bounced', 'hardBounces', 'softBounces', 'unsubscribed', 'complained', 'machineOpens', 'machineClicks'] as const;
type Counts = Record<(typeof COUNTS)[number], number>;
const countsOf = (s: Stats): Counts => Object.fromEntries(COUNTS.map((k) => [k, s.totals[k]?.value ?? 0])) as Counts;
const less = (a: Counts, b: Counts): Counts => Object.fromEntries(COUNTS.map((k) => [k, a[k] - b[k]])) as Counts;
const KIND_KEYS = ['sent', 'delivered', 'opened', 'clicked', 'bounced', 'unsubscribed', 'complained'] as const;
const kindOf = (s: Stats, kind: string) => {
  const row = s.kinds.find((k) => k.kind === kind);
  return Object.fromEntries(KIND_KEYS.map((k) => [k, row?.[k] ?? 0])) as Record<(typeof KIND_KEYS)[number], number>;
};
const kindsLess = (a: Stats, b: Stats) => Object.fromEntries(a.kinds.map((k) => [k.kind, Object.fromEntries(KIND_KEYS.map((key) => [key, (k[key] ?? 0) - (kindOf(b, k.kind)[key] ?? 0)]))]));
const unsplit = (s: Stats) => Object.fromEntries(KIND_KEYS.map((k) => [k, (s.totals[k]?.value ?? 0) - s.kinds.reduce((sum, row) => sum + (row[k] ?? 0), 0)]));
const ZERO_SPLIT = Object.fromEntries(KIND_KEYS.map((k) => [k, 0]));

const mailTo = (mails: readonly OutboundEmail[], email: string | undefined): OutboundEmail => {
  const found = mails.find((m) => email !== undefined && m.to.includes(email));
  if (!found) throw new Error(`no email to ${email ?? 'the reader'}`);
  return found;
};
const person = (to: Readers, i: number) => {
  const p = to.people[i];
  if (!p) throw new Error(`no reader ${i}`);
  return p;
};

async function mailsArrive(mark: number, to: Audience): Promise<OutboundEmail[]> {
  const end = Date.now() + 60_000;
  for (;;) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    const got = mailsTo(h, mark, to);
    if (to.emails.every((e) => got.some((m) => m.to.includes(e)))) return got;
    if (Date.now() > end) throw new Error(`only ${got.length} of ${to.emails.length} emails went`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe("days counted in the Sub-account's time zone", () => {
  const seen = {
    late: { hour: -1, day: '', utcDay: '' },
    early: { day: '' },
    onD: null as Counts | null,
    onNext: null as Counts | null,
    nextPrevious: null as number | null,
    nextDays: [] as string[],
    dayRow: null as DayRow | null,
    preset: { to: '', from: '', zone: '' },
  };
  beforeAll(async () => {
    const { hour, minute } = localTime(h.clock.now(), ZONE);
    const toLate = (((23 * 60 + 30 - (hour * 60 + minute)) % 1440) + 1440) % 1440;
    await later(h, toLate * MINUTE);
    const D = localDay(h.clock.now(), ZONE);
    const before = { d: countsOf(await stats({ from: D, to: D })), next: countsOf(await stats({ from: shift(D, 1), to: shift(D, 1) })) };
    const lateReaders = await readers(h, 2);
    const lateCampaign = await campaign(h, 'Late supper club', lateReaders);
    const { mails } = await sendNow(h, lateCampaign, lateReaders);
    await delivered(h, mails);
    const sentAt = (await h.pools.admin.query<{ at: Date }>('SELECT coalesce(sent_at, created_at) AS at FROM email_messages WHERE bulk_job_id = ANY ($1::uuid[]) ORDER BY 1 LIMIT 1', [await jobsOf(lateCampaign.id)])).rows[0]?.at;
    const at = sentAt?.getTime() ?? NaN;
    seen.late = { hour: localTime(at, ZONE).hour, day: localDay(at, ZONE), utcDay: localDay(at, 'UTC') };
    await later(h, HOUR);
    const earlyReaders = await readers(h, 1);
    const earlyCampaign = await campaign(h, 'Breakfast at the bakery', earlyReaders);
    const early = await sendNow(h, earlyCampaign, earlyReaders);
    await delivered(h, early.mails);
    seen.early.day = localDay(h.clock.now(), ZONE);
    const onD = await stats({ from: D, to: D });
    const onNext = await stats({ from: shift(D, 1), to: shift(D, 1) });
    seen.onD = less(countsOf(onD), before.d);
    seen.onNext = less(countsOf(onNext), before.next);
    seen.nextPrevious = (onNext.totals['sent']?.previous ?? 0) - (before.d.sent ?? 0);
    seen.nextDays = onNext.days.map((d) => d.date);
    seen.dayRow = onD.days.find((d) => d.date === D) ?? null;
    const preset = await stats({ preset: 'last-7-days' });
    seen.preset = { to: preset.period.to, from: preset.period.from, zone: preset.timeZone };
  }, 10 * 60_000);

  it('regression: the scene: the first Campaign went at 23:xx in New York, on a local day that is not the UTC day, and the second after midnight on the next', () => {
    expect({ hour: seen.late.hour, differs: seen.late.day !== seen.late.utcDay, next: seen.early.day === shift(seen.late.day, 1) }).toEqual({ hour: 23, differs: true, next: true });
  });

  it("regression: a one-day period counts the email sent at 23:30 local on that day, and the one sent at 00:30 on the next day's", () => {
    expect({ d: [seen.onD?.sent, seen.onD?.delivered], next: [seen.onNext?.sent, seen.onNext?.delivered] }).toEqual({ d: [2, 2], next: [1, 1] });
  });

  it("regression: the next day's period shows the 23:30 send under the period before it, and its days are that one day", () => {
    expect({ previous: seen.nextPrevious, days: seen.nextDays, row: seen.dayRow === null ? null : [seen.dayRow.sent, seen.dayRow.delivered] }).toEqual({ previous: 2, days: [shift(seen.late.day, 1)], row: [2, 2] });
  });

  it("regression: the last 7 days end on today in the Sub-account's zone and start six days before", () => {
    expect(seen.preset).toEqual({ to: seen.early.day, from: shift(seen.early.day, -6), zone: ZONE });
  });
});

describe("one Campaign's figures, against the results its page reads", () => {
  const seen = {
    delta: null as Counts | null,
    kindDelta: {} as Record<string, unknown>,
    split: {} as Record<string, number>,
    summary: null as Summary | null,
    top: null as TopRow | null,
    unsubscribe: '',
  };
  let jobs: string[] = [];
  beforeAll(async () => {
    const before = await stats();
    const to = await readers(h, 7);
    const c = await campaign(h, 'Autumn tasting evening', to);
    const { mails } = await sendNow(h, c, to);
    const [p0, p1, p2, p3, p4, p5, p6] = to.people.map((p) => mailTo(mails, p.email));
    if (!p0 || !p1 || !p2 || !p3 || !p4 || !p5 || !p6) throw new Error('seven emails did not go');
    await report(h, [p0, p1, p2, p3, p6], 'delivered');
    await report(h, [p2], 'opened', { scanner: true });
    await report(h, [p2], 'clicked', { scanner: true, url: 'https://acme.example/spring-menu' });
    await report(h, [p4, p5], 'bounced', { bounce: 'temporary' });
    await later(h, 10 * MINUTE);
    await report(h, [p5], 'delivered');
    await report(h, [p0, p0, p0, p1], 'opened');
    await report(h, [p0, p0], 'clicked', { url: 'https://acme.example/spring-menu' });
    seen.unsubscribe = code(await h.anonymous('Harbor Digital', 'Acme').driver('rest').call('email.unsubscribe', { token: tokenIn(p6.headers?.['List-Unsubscribe'] ?? '', 'unsubscribe') }));
    await later(h, MINUTE);
    jobs = await jobsOf(c.id);
    const after = await stats();
    seen.delta = less(countsOf(after), countsOf(before));
    seen.kindDelta = kindsLess(after, before);
    seen.split = unsplit(after);
    seen.summary = await summary(jobs);
    seen.top = after.top.find((t) => t.id === c.id) ?? null;
  }, 10 * 60_000);

  it('regression: the scene: seven readers, one Campaign of one send, the unsubscribe taken', () => {
    expect({ jobs: jobs.length, emails: seen.summary?.emails, unsubscribe: seen.unsubscribe }).toEqual({ jobs: 1, emails: 7, unsubscribe: 'ok' });
  });

  it("regression: the Campaign's results count people's opens and clicks unique and total, a machine's apart, and the soft bounce delivered after as none", () => {
    const s = seen.summary;
    expect(s && { delivered: s.delivered, opens: s.opens, clicks: s.clicks, machineOpens: s.machineOpens, machineClicks: s.machineClicks, bounces: s.bounces, unsubscribed: s.unsubscribed }).toEqual({
      delivered: 6,
      opens: { unique: 2, total: 4 },
      clicks: { unique: 1, total: 2 },
      machineOpens: 1,
      machineClicks: 1,
      bounces: { hard: 0, soft: 1 },
      unsubscribed: 1,
    });
  });

  it('regression: the Statistics rise by exactly what the results count', () => {
    const s = seen.summary;
    expect(seen.delta).toEqual({
      emails: s?.emails,
      sent: 7,
      delivered: s?.delivered,
      opened: s?.opens.unique,
      opens: s?.opens.total,
      clicked: s?.clicks.unique,
      clicks: s?.clicks.total,
      bounced: s?.bounced,
      hardBounces: s?.bounces.hard,
      softBounces: s?.bounces.soft,
      unsubscribed: s?.unsubscribed,
      complained: s?.complained,
      machineOpens: s?.machineOpens,
      machineClicks: s?.machineClicks,
    });
  });

  it('regression: all of it is the one-off Campaigns’ kind, and the split by kind adds up to the totals', () => {
    const none = { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0, complained: 0 };
    expect({ kinds: seen.kindDelta, split: seen.split }).toEqual({
      kinds: { campaign: { sent: 7, delivered: 6, opened: 2, clicked: 1, bounced: 1, unsubscribed: 1, complained: 0 }, 'ab-test': none, rss: none, workflow: none, bulk: none },
      split: ZERO_SPLIT,
    });
  });

  it('regression: the Campaign is among the most clicked with its own figures', () => {
    const t = seen.top;
    expect(t && { kind: t.kind, sent: t.sent, delivered: t.delivered, opened: t.opened, clicked: t.clicked, clicks: t.clicks, openRate: t.openRate, clickRate: t.clickRate }).toEqual({
      kind: 'campaign',
      sent: 7,
      delivered: 6,
      opened: 2,
      clicked: 1,
      clicks: 2,
      openRate: Math.round((2 / 6) * 10_000) / 10_000,
      clickRate: Math.round((1 / 6) * 10_000) / 10_000,
    });
  });
});

describe('each kind of send named as the kind it is', () => {
  const seen = { kinds: {} as Record<string, Record<string, number>>, split: {} as Record<string, number>, narrowed: {} as Record<string, unknown>, abSent: 0, outside: null as Counts | null, others: [] as string[] };
  beforeAll(async () => {
    const from = await sender(h);
    const before = await stats();
    const ab = await readers(h, 4);
    const abCampaign = await campaign(h, 'Harvest supper', ab, { subject: 'Harvest supper this Friday' });
    ok(await rest(h, SAM).call('email-campaigns.ab-test.set', { id: abCampaign.id, variant: { subject: 'Your seat at the harvest supper' }, testPercent: 50, waitHours: 1, judgeBy: 'opens' }), 'adding the second version');
    const abMark = sentMails(h).length;
    const test = ok<Sent>(await rest(h, SAM).call('email-campaigns.schedule', { id: abCampaign.id }), 'sending the test');
    await allSettled(h, test);
    await delivered(h, mailsTo(h, abMark, ab));
    await later(h, HOUR + MINUTE);
    const end = Date.now() + 60_000;
    let all = await results(h, abCampaign.id);
    while (all.sends.length < 3 && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      all = await results(h, abCampaign.id);
    }
    await allSettled(h, all);
    seen.abSent = mailsTo(h, abMark, ab).length;
    const one = await readers(h, 2);
    const oneCampaign = await campaign(h, 'Cider pressing day', one);
    const first = await sendNow(h, oneCampaign, one);
    await delivered(h, first.mails);
    await report(h, [mailTo(first.mails, person(one, 0).email)], 'opened');
    const again = ok<Sent>(await rest(h, SAM).call('email-campaigns.resend', { id: oneCampaign.id, subject: 'In case you missed cider pressing day' }), 'resending');
    await allSettled(h, again);
    const bulk = await readers(h, 2);
    const bulkMark = sentMails(h).length;
    ok(await rest(h, SAM).call('records.bulk.start', { kind: 'contact', selection: { ids: bulk.ids }, action: { type: 'send', channel: 'email', subject: 'Our winter opening hours', body: 'Hi {{contact.first_name|there}}, we open at nine through the winter.', from } }), 'a bulk email');
    await mailsArrive(bulkMark, bulk);
    const flow = await readers(h, 1);
    const flowMark = sentMails(h).length;
    const step = { id: `mail${word()}`, kind: 'send', channel: 'email', subject: 'Thanks for joining our supper club', body: 'We will see you at the next supper.', from, next: null };
    const wf = ok<{ id: string }>(await rest(h, OWNER).call('workflows.create', { name: `Supper club welcome ${word()}`, type: 'marketing', from: { format: 1, triggers: [], steps: [step], settings: {} } }), 'making the workflow');
    ok(await rest(h, OWNER).call('workflows.publish', { id: wf.id }), 'publishing it');
    ok(await rest(h, OWNER).call('workflows.enrol', { workflowId: wf.id, recordIds: flow.ids }), 'enrolling the reader');
    await mailsArrive(flowMark, flow);
    const tpl = ok<{ id: string }>(await rest(h, SAM).call('email-templates.create', { name: `Supper menu ${word()}`, subject: 'Our supper menu', document: [{ type: 'text', props: { text: 'Soup, bread and a pie.' } }] }), 'a template');
    seen.others = [
      code(await rest(h, SAM).call('email-templates.send-test', { id: tpl.id, to: [person(flow, 0).email] })),
      code(await rest(h, SAM).call('conversations.send', { contactId: person(flow, 0).id, channel: 'email', subject: 'About your booking', body: 'Your table is booked for eight.' })),
    ];
    await later(h, MINUTE);
    const after = await stats();
    seen.kinds = kindsLess(after, before);
    seen.split = unsplit(after);
    seen.outside = less(countsOf(after), countsOf(before));
    for (const kind of ['campaign', 'ab-test', 'workflow', 'bulk']) {
      const narrowed = await stats({ ...W, kind });
      const row = kindOf(narrowed, kind);
      seen.narrowed[kind] = Object.fromEntries(KIND_KEYS.map((k) => [k, (narrowed.totals[k]?.value ?? 0) - row[k]]));
    }
  }, 12 * 60_000);

  it('regression: the scene: the A/B test sent four, the bulk send and the workflow each reached their readers, the test email and the one-to-one email went', () => {
    expect({ ab: seen.abSent, others: seen.others }).toEqual({ ab: 4, others: ['ok', 'ok'] });
  });

  it('regression: the A/B test counts as an A/B test (its winner too), the one-off and its resend as Campaigns, the list send as a bulk send and the workflow email as a workflow’s', () => {
    expect(Object.fromEntries(Object.entries(seen.kinds).map(([k, v]) => [k, v['sent']]))).toEqual({ campaign: 3, 'ab-test': 4, rss: 0, workflow: 1, bulk: 2 });
  });

  it("regression: the template's test email and the one-to-one email count nowhere, and the split adds up to the totals", () => {
    expect({ sent: seen.outside?.sent, split: seen.split }).toEqual({ sent: 10, split: ZERO_SPLIT });
  });

  it('regression: a period narrowed to one kind totals exactly that kind', () => {
    expect(seen.narrowed).toEqual({ campaign: ZERO_SPLIT, 'ab-test': ZERO_SPLIT, workflow: ZERO_SPLIT, bulk: ZERO_SPLIT });
  });
});

describe('an A/B test taken back before it went, the Campaign then sent as one version', () => {
  const steps: string[] = [];
  const why: string[] = [];
  const seen = { kinds: {} as Record<string, Record<string, number>>, mails: 0, abTest: 'unread' as unknown };
  beforeAll(async () => {
    const before = await stats();
    const to = await readers(h, 4);
    const c = await campaign(h, 'Chestnut market stall', to, { subject: 'Chestnuts at the market' });
    const step = async (what: string, outcome: Promise<Outcome>) => {
      const got = await outcome;
      steps.push(`${what}: ${code(got)}`);
      if (!got.ok) why.push(`${what}: ${JSON.stringify(got.error).slice(0, 300)}`);
    };
    await step('test set', rest(h, SAM).call('email-campaigns.ab-test.set', { id: c.id, variant: { subject: 'Roast chestnuts this Saturday' }, testPercent: 50, waitHours: 1, judgeBy: 'opens' }));
    await step('scheduled for tomorrow', rest(h, SAM).call('email-campaigns.schedule', { id: c.id, at: new Date(h.clock.now() + DAY).toISOString() }));
    await step('approval asked', rest(h, SAM).call('campaigns.approval.request', { id: c.id, approverIds: [h.world.user(OWNER).id] }));
    await step('test removed', rest(h, SAM).call('email-campaigns.ab-test.set', { id: c.id, variant: null }));
    await step('approved', rest(h, OWNER).call('campaigns.approval.decide', { id: c.id, decision: 'approve' }));
    const mark = sentMails(h).length;
    const sent = await rest(h, SAM).call('email-campaigns.schedule', { id: c.id });
    steps.push(`sent now: ${code(sent)}`);
    if (sent.ok) await allSettled(h, sent.data as Sent);
    seen.mails = mailsTo(h, mark, to).length;
    seen.abTest = ok<{ abTest: unknown }>(await rest(h, SAM).call('email-campaigns.get', { id: c.id }), 'reading the Campaign').abTest;
    seen.kinds = kindsLess(await stats(), before);
  }, 10 * 60_000);

  it('regression: the scene: every step answered ok, the Campaign holds no test and sent its one version to all four', () => {
    expect({ steps, mails: seen.mails, abTest: seen.abTest }, why.join(' | ')).toEqual({ steps: ['test set: ok', 'scheduled for tomorrow: ok', 'approval asked: ok', 'test removed: ok', 'approved: ok', 'sent now: ok'], mails: 4, abTest: null });
  });

  it('regression: a Campaign whose A/B test was taken back before it went, then sent as one version, counts as an A/B test', () => {
    expect({ campaign: seen.kinds['campaign']?.['sent'], ab: seen.kinds['ab-test']?.['sent'] }).toEqual({ campaign: 4, ab: 0 });
  });
});

describe('a Role that sees only its assigned Contacts', () => {
  const VIEW = { rights: { marketing: ['view'], email: ['view'] }, onlyAssigned: true } as const;
  const seen = { delta: null as Counts | null, kinds: {} as Record<string, unknown>, top: [] as string[], topRow: null as TopRow | null, zone: '', logs: 0, sam: null as Counts | null, mine: '', split: {} as Record<string, number> };
  beforeAll(async () => {
    const kim = h.world.user('Kim').id;
    const stamp = word();
    const made: { id: string; email: string }[] = [];
    const tag = `${stamp}-kim`;
    for (const [first, last, mine] of [
      ['Rosalind', 'Pemberton', true],
      ['Augustin', 'Delacroix', false],
      ['Philippa', 'Strand', false],
    ] as const) {
      const email = `${first}.${last}@${stamp}.example.com`.toLowerCase();
      const c = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName: first, lastName: last, email, tags: [tag], ...(mine ? { ownerId: kim } : {}) }), `adding ${first}`);
      made.push({ id: c.id, email });
    }
    const to: Audience = { ids: made.map((m) => m.id), emails: made.map((m) => m.email), tag };
    const kimRead = (input: Record<string, unknown> = W) => asRole(h, 'Kim', VIEW, () => stats(input, rest(h, 'Kim')));
    const beforeKim = await kimRead();
    const beforeSam = await stats();
    const c = await campaign(h, 'Members’ wine evening', to);
    const { mails } = await sendNow(h, c, to);
    await delivered(h, mails);
    await report(h, mails, 'opened');
    await later(h, MINUTE);
    const afterKim = await kimRead();
    const afterSam = await stats();
    seen.delta = less(countsOf(afterKim), countsOf(beforeKim));
    seen.sam = less(countsOf(afterSam), countsOf(beforeSam));
    seen.kinds = kindsLess(afterKim, beforeKim);
    seen.split = unsplit(afterKim);
    seen.top = afterKim.top.map((t) => t.name);
    seen.topRow = afterKim.top.find((t) => t.id === c.id) ?? null;
    seen.zone = afterKim.timeZone;
    seen.mine = mails.find((m) => m.to.includes(made[0]?.email ?? ''))?.id ?? '';
    const day = localDay(h.clock.now(), ZONE);
    const logs = await asRole(h, 'Kim', VIEW, async () =>
      ok<{ days: { bulkJobId: string | null; emails: number }[] }>(
        await rest(h, 'Kim').call('email-logs.stats', { from: new Date(h.clock.now() - DAY).toISOString(), to: new Date(h.clock.now() + DAY).toISOString(), timeZone: ZONE }),
        `Kim reading email-logs.stats around ${day}`,
      ),
    );
    const jobs = await jobsOf(c.id);
    seen.logs = logs.days.filter((d) => d.bulkJobId !== null && jobs.includes(d.bulkJobId)).reduce((n, d) => n + d.emails, 0);
  }, 10 * 60_000);

  it('regression: the scene: Sam sees all three emails go and be opened', () => {
    expect([seen.sam?.sent, seen.sam?.opened]).toEqual([3, 3]);
  });

  it("regression: Kim's Statistics rise by her one Contact's email alone, in totals and by kind, and the split adds up", () => {
    expect({ sent: seen.delta?.sent, delivered: seen.delta?.delivered, opened: seen.delta?.opened, opens: seen.delta?.opens, campaign: (seen.kinds['campaign'] as Record<string, number> | undefined)?.['sent'], split: seen.split }).toEqual({
      sent: 1,
      delivered: 1,
      opened: 1,
      opens: 1,
      campaign: 1,
      split: ZERO_SPLIT,
    });
  });

  it("regression: Kim's most clicked list holds the Campaign with her one reader's figures, and no Campaign none of her Contacts got", () => {
    expect({ row: seen.topRow && [seen.topRow.sent, seen.topRow.delivered, seen.topRow.opened], others: seen.top.filter((n) => n !== 'Members’ wine evening') }).toEqual({ row: [1, 1, 1], others: [] });
  });

  it("regression: email-logs.stats gives Kim only her Contact's email", () => {
    expect(seen.logs).toBe(1);
  });

  it("regression: a Role without the settings view right gets the Statistics in UTC days, not the Sub-account's zone", () => {
    expect(seen.zone).toBe(ZONE);
  });
});

describe("an RSS email Campaign set up by a Role without the settings view right", () => {
  const seen = { sam: '', kim: '', kimMade: '' };
  beforeAll(async () => {
    const from = await sender(h);
    const host = `blog-${word()}.example`;
    h.fakes.http.serve(host, () => ({
      status: 200,
      headers: { 'content-type': 'application/rss+xml' },
      body: `<?xml version="1.0"?><rss version="2.0"><channel><title>Acme kitchen blog</title><link>https://${host}</link><item><guid>first-${host}</guid><title>Our opening week</title><link>https://${host}/opening</link><pubDate>${new Date(h.clock.now() - 30 * DAY).toUTCString()}</pubDate><description>Our opening week, in short.</description></item></channel></rss>`,
    }));
    const tpl = ok<{ id: string }>(await rest(h, SAM).call('email-templates.create', { name: `Kitchen blog digest ${word()}`, subject: 'New on our kitchen blog', document: [{ type: 'text', props: { text: 'Hi {{contact.first_name|there}}, new on our blog: {{rss.items}}' } }] }), 'a digest template');
    const input = (name: string) => ({ name, feedUrl: `https://${host}/feed.xml`, templateId: tpl.id, from, audience: { tags: [`${word()}-blog`] }, mode: 'digest', schedule: { every: 'day', time: '09:00' } });
    seen.sam = ok<{ schedule: { timeZone: string } }>(await rest(h, SAM).call('email-campaigns.rss.create', input(`Kitchen blog daily ${word()}`)), 'Sam making a daily digest').schedule.timeZone;
    const made = await asRole(h, 'Kim', { rights: { marketing: ['view', 'create', 'edit', 'send'], email: ['view'] } }, async () => rest(h, 'Kim').call('email-campaigns.rss.create', input(`Kitchen blog daily ${word()}`)));
    seen.kimMade = code(made);
    seen.kim = made.ok ? (made.data as { schedule: { timeZone: string } }).schedule.timeZone : '';
  }, 5 * 60_000);

  it("regression: the scene: Kim may set one up, and Sam's daily digest at 09:00 goes by the Sub-account's zone", () => {
    expect({ kimMade: seen.kimMade, sam: seen.sam }).toEqual({ kimMade: 'ok', sam: ZONE });
  });

  it("regression: a daily RSS digest set up by a Role without the settings view right goes by UTC, not the Sub-account's zone", () => {
    expect(seen.kim).toBe(ZONE);
  });
});

describe('a period whose events the retention run removed', () => {
  const seen = { delta: null as Counts | null, expired: false, summary: null as Summary | null, purgedRows: 0 };
  beforeAll(async () => {
    const admin = rest(h, ADMIN);
    const was = ok<{ settings: { kind: string; keep: number }[] }>(await admin.call('retention.get', {}), 'reading retention').settings.find((s) => s.kind === 'message-events');
    ok(await admin.call('retention.set', { kind: 'message-events', keep: 90 }), 'keeping message events 3 months');
    try {
      const before = await stats();
      const to = await readers(h, 3);
      const c = await campaign(h, 'Midwinter feast', to);
      const { mails } = await sendNow(h, c, to);
      const [p0, p1, p2] = to.people.map((p) => mailTo(mails, p.email));
      if (!p0 || !p1 || !p2) throw new Error('three emails did not go');
      const longAgo = Date.now() - 122 * DAY;
      const at = (ms: number) => ({ at: new Date(longAgo + ms).toISOString() });
      for (const m of [p0, p1, p2]) await h.fakes.email.report(m.id, 'delivered', at(0));
      for (let i = 1; i <= 3; i++) await h.fakes.email.report(p0.id, 'opened', at(i * MINUTE));
      await h.fakes.email.report(p0.id, 'clicked', { ...at(5 * MINUTE), url: 'https://acme.example/spring-menu' });
      await h.fakes.email.report(p1.id, 'opened', { ...at(0), scanner: true });
      await later(h, DAY + HOUR);
      const jobs = await jobsOf(c.id);
      seen.purgedRows = (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM email_messages WHERE bulk_job_id = ANY ($1::uuid[]) AND events_purged', [jobs])).rows[0]?.n ?? 0;
      const after = await stats();
      seen.delta = less(countsOf(after), countsOf(before));
      seen.expired = after.expired;
      seen.summary = await summary(jobs);
    } finally {
      if (was) await admin.call('retention.set', { kind: 'message-events', keep: was.keep });
    }
  }, 10 * 60_000);

  it('regression: the scene: the run removed the three emails’ events', () => {
    expect(seen.purgedRows).toBe(3);
  });

  it('regression: delivered, opened and clicked people and the machine-only open stay counted; total opens fall short and expired says so', () => {
    const d = seen.delta;
    expect({ delivered: d?.delivered, opened: d?.opened, clicked: d?.clicked, machineOpens: d?.machineOpens, opens: d?.opens, expired: seen.expired }).toEqual({ delivered: 3, opened: 1, clicked: 1, machineOpens: 1, opens: 1, expired: true });
  });

  it('regression: the Statistics and the results agree after the run', () => {
    const s = seen.summary;
    const d = seen.delta;
    expect({ delivered: d?.delivered, opened: d?.opened, opens: d?.opens, clicked: d?.clicked, clicks: d?.clicks, machineOpens: d?.machineOpens }).toEqual({
      delivered: s?.delivered,
      opened: s?.opens.unique,
      opens: s?.opens.total,
      clicked: s?.clicks.unique,
      clicks: s?.clicks.total,
      machineOpens: s?.machineOpens,
    });
  });
});

describe('a Campaign in the trash, the three surfaces and the refusals', () => {
  const seen = {
    undo: '',
    trashedBy: '',
    counts: null as Counts | null,
    listed: true,
    stillCampaign: 0,
    surfaces: [] as string[],
    refusals: [] as string[],
    empty: null as unknown,
  };
  beforeAll(async () => {
    const to = await readers(h, 2);
    const c = await campaign(h, 'Bonfire night menu', to);
    const { mails } = await sendNow(h, c, to);
    await delivered(h, mails);
    await report(h, mails.slice(0, 1), 'clicked', { url: 'https://acme.example/spring-menu' });
    await later(h, MINUTE);
    const before = await stats();
    const entry = (await h.pools.admin.query<{ id: string }>(
      `SELECT e.id FROM activity_log e WHERE e.action = 'email-campaigns.create' AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $1) ORDER BY e.at DESC LIMIT 1`,
      [c.id],
    )).rows[0]?.id;
    seen.undo = entry === undefined ? 'no entry' : code(await rest(h, SAM).call('activity-log.undo', { entryId: entry }));
    const gone = (await h.pools.admin.query<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM campaigns WHERE id = $1', [c.id])).rows[0]?.deleted === true;
    if (!gone) await h.pools.admin.query('UPDATE campaigns SET deleted_at = now() WHERE id = $1', [c.id]);
    seen.trashedBy = gone ? 'undo' : 'hand';
    const after = await stats();
    seen.counts = less(countsOf(after), countsOf(before));
    seen.listed = after.top.some((t) => t.id === c.id);
    seen.stillCampaign = kindOf(after, 'campaign').sent - kindOf(before, 'campaign').sent;
    const answers: string[] = [];
    const drivers = [rest(h, SAM), h.as(SAM, { subAccount: 'Acme' }).driver('cli'), h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp')];
    for (const d of drivers) answers.push(JSON.stringify(ok(await d.call('email-campaigns.statistics.get', W), `reading over ${d.surface}`)));
    seen.surfaces = answers;
    const refuse = async (input: Record<string, unknown>) => code(await rest(h, SAM).call('email-campaigns.statistics.get', input));
    seen.refusals = [
      await refuse({ preset: 'last-7-days', from: W.from, to: W.to }),
      await refuse({ from: W.from }),
      await refuse({ from: W.to, to: W.from }),
      await refuse({ from: shift(W.to, -366), to: W.to }),
      await refuse({ from: '2026-02-30', to: '2026-03-01' }),
    ];
    const birch = ok<Stats>(await rest(h, HARBOR_OWNER, 'Birch').call('email-campaigns.statistics.get', { preset: 'last-90-days' }), "reading Birch's Statistics");
    seen.empty = {
      counts: COUNTS.map((k) => birch.totals[k]?.value ?? 'missing'),
      rates: ['deliveryRate', 'openRate', 'clickRate', 'bounceRate'].map((k) => birch.totals[k]?.value),
      kinds: birch.kinds.every((k) => k.sent === 0 && k.delivered === 0 && (k.opened ?? 0) === 0),
      days: birch.days.length,
      busyDays: birch.days.filter((d) => d.sent !== 0 || d.delivered !== 0 || (d.opened ?? 0) !== 0).length,
      top: birch.top.length,
      expired: birch.expired,
    };
  }, 10 * 60_000);

  it('regression: a Campaign in the trash still counts, as the one-off kind, but is not listed among the most clicked', () => {
    expect({ counts: seen.counts && Object.values(seen.counts).every((n) => n === 0), stillCampaign: seen.stillCampaign, listed: seen.listed }, `put in the trash by ${seen.trashedBy} (undo answered ${seen.undo})`).toEqual({ counts: true, stillCampaign: 0, listed: false });
  });

  it('regression: REST, MCP and the CLI answer the same Statistics', () => {
    const [restAnswer, ...others] = seen.surfaces.map((t) => JSON.parse(t) as Record<string, unknown>);
    const differs = others.map((o, i) => [['cli', 'mcp'][i], Object.keys({ ...restAnswer, ...o }).filter((k) => !isDeepStrictEqual(o[k], restAnswer?.[k])).map((k) => `${k}: rest ${JSON.stringify(restAnswer?.[k]).slice(0, 200)} / ${JSON.stringify(o[k]).slice(0, 200)}`)]);
    expect({ surfaces: seen.surfaces.length, differs }).toEqual({ surfaces: 3, differs: [['cli', []], ['mcp', []]] });
  });

  it('regression: a preset with days, a start alone, an end before the start, a period over 366 days and a day that does not exist are refused as invalid', () => {
    expect(seen.refusals).toEqual(['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input']);
  });

  it('regression: a Sub-account that sent nothing answers zeros, no rates, every day empty and no Campaign: never an example figure', () => {
    expect(seen.empty).toEqual({ counts: COUNTS.map(() => 0), rates: [null, null, null, null], kinds: true, days: 90, busyDays: 0, top: 0, expired: false });
  });
});

describe('the Statistics tab', () => {
  const seen = { tiles: {} as Record<string, string>, tool: {} as Record<string, number | null>, birchEmpty: false, birchDigits: [] as string[] };
  beforeAll(async () => {
    const tool = await stats({ preset: 'last-30-days' });
    for (const m of ['delivered', 'opened', 'clicked', 'bounced', 'unsubscribed']) seen.tool[m] = tool.totals[m]?.value ?? null;
    const browser = await h.browser();
    const page = await browser.page({ as: SAM, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', 'marketing?type=email-stats'));
    await page.getByTestId('email-stats-tiles').waitFor({ state: 'visible', timeout: 30_000 });
    await page.getByTestId('email-stats-delivered').getByTestId('kpi-value').waitFor({ state: 'visible', timeout: 30_000 });
    for (const m of Object.keys(seen.tool)) seen.tiles[m] = (await page.getByTestId(`email-stats-${m}`).getByTestId('kpi-value').innerText()).trim();
    const other = await browser.page({ as: HARBOR_OWNER, subAccount: 'Birch' });
    await other.goto(browser.path('Birch', 'marketing?type=email-stats'));
    seen.birchEmpty = await other
      .getByTestId('email-stats-empty')
      .waitFor({ state: 'visible', timeout: 30_000 })
      .then(
        () => true,
        () => false,
      );
    seen.birchDigits = [
      ...((await other.getByTestId('email-stats-empty').innerText()).match(/\d[\d,.]*%?/g) ?? []),
      ...(await Promise.all(['email-stats-tiles', 'email-stats-engagement', 'email-stats-trend', 'email-stats-top'].map(async (id) => ((await other.getByTestId(id).count()) > 0 ? id : null)))).flatMap((id) => (id === null ? [] : [id])),
    ];
  }, 5 * 60_000);

  it("regression: the tiles show the tool's figures for the last 30 days", () => {
    const shown = Object.fromEntries(Object.entries(seen.tiles).map(([k, v]) => [k, Number(v.replace(/[^\d.]/g, ''))]));
    expect(shown).toEqual(seen.tool);
  });

  it('regression: a Sub-account that sent nothing shows the empty state with no figure', () => {
    expect({ empty: seen.birchEmpty, digits: seen.birchDigits }).toEqual({ empty: true, digits: [] });
  });
});

describe('a period holding sends with open tracking and sends without', () => {
  const seen = { untracked: { delivered: 0, opened: null as number | null }, opened: 0, delivered: 0, openRate: null as number | null };
  beforeAll(async () => {
    const admin = rest(h, ADMIN);
    const was = ok<{ opens: boolean }>(await admin.call('tracking.set', {}), 'reading the tracking settings');
    ok(await admin.call('tracking.set', { opens: false }), 'open tracking off');
    try {
      const to = await readers(h, 2);
      const c = await campaign(h, 'Quiet Sunday roast', to);
      const { mails } = await sendNow(h, c, to);
      await delivered(h, mails);
      const r = await summary(await jobsOf(c.id));
      seen.untracked = { delivered: r.delivered, opened: (await results(h, c.id)).opened.count };
    } finally {
      await admin.call('tracking.set', { opens: was.opens });
    }
    const all = await stats();
    seen.opened = all.totals['opened']?.value ?? 0;
    seen.delivered = all.totals['delivered']?.value ?? 0;
    seen.openRate = all.totals['openRate']?.value ?? null;
  }, 10 * 60_000);

  it('regression: the scene: the untracked Campaign was delivered to both and its opens read as not tracked', () => {
    expect(seen.untracked).toEqual({ delivered: 2, opened: null });
  });

  it('regression: the open rate counts emails sent without open tracking as delivered and not opened', () => {
    expect(seen.openRate).toBe(Math.round((seen.opened / (seen.delivered - seen.untracked.delivered)) * 10_000) / 10_000);
  });
});

describe('a hard bounce and a complaint', () => {
  const seen = { delta: null as Counts | null, summary: null as Summary | null, split: {} as Record<string, number> };
  beforeAll(async () => {
    const before = await stats();
    const to = await readers(h, 4);
    const c = await campaign(h, 'New year brunch', to);
    const { mails } = await sendNow(h, c, to);
    const [p0, p1, p2, p3] = to.people.map((p) => mailTo(mails, p.email));
    if (!p0 || !p1 || !p2 || !p3) throw new Error('four emails did not go');
    await report(h, [p1, p2, p3], 'delivered');
    await report(h, [p0], 'bounced', { bounce: 'mailbox-does-not-exist' });
    await later(h, MINUTE);
    await report(h, [p1], 'complained');
    await later(h, MINUTE);
    const after = await stats();
    seen.delta = less(countsOf(after), countsOf(before));
    seen.split = unsplit(after);
    seen.summary = await summary(await jobsOf(c.id));
  }, 10 * 60_000);

  it('regression: the hard bounce and the complaint count once each, apart from the delivered, as the results count them, and the split adds up', () => {
    const s = seen.summary;
    const d = seen.delta;
    expect({ bounced: d?.bounced, hard: d?.hardBounces, soft: d?.softBounces, complained: d?.complained, delivered: d?.delivered, split: seen.split }).toEqual({
      bounced: s?.bounced,
      hard: s?.bounces.hard,
      soft: s?.bounces.soft,
      complained: s?.complained,
      delivered: s?.delivered,
      split: ZERO_SPLIT,
    });
    expect([d?.bounced, d?.hardBounces, d?.complained, d?.delivered]).toEqual([1, 1, 1, 3]);
  });
});
