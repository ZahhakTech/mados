// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, Id, invalid, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { addDays, dateOf, isLocalDate, startOfDay, type LocalDate } from '@mados/shared/local-time';
import type { AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { text } from '../objects.ts';
import { MARKETING, zoneHere } from './common.ts';
import { read } from './email-campaigns.ts';

export const STATS_READ = 'email-logs.stats';
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Reads what was sent; holds nothing to copy.' } as const;

export const KINDS = ['campaign', 'ab-test', 'rss', 'workflow', 'bulk'] as const;
type Kind = (typeof KINDS)[number];
const PRESET_DAYS = { 'last-7-days': 7, 'last-30-days': 30, 'last-90-days': 90 } as const;
const MAX_DAYS = 366;
const TOP = 10;

interface Day {
  date: string;
  bulkJobId: string | null;
  source: 'bulk' | 'workflow';
  emails: number;
  sent: number;
  delivered: number;
  opened: number;
  opens: number;
  clicked: number;
  clicks: number;
  bounced: number;
  hardBounces: number;
  softBounces: number;
  unsubscribed: number;
  complained: number;
  machineOpens: number;
  machineClicks: number;
  openTracked: number;
  clickTracked: number;
  deliveredOpenTracked: number;
  deliveredClickTracked: number;
}

type Counts = Omit<Day, 'date' | 'bulkJobId' | 'source'>;
const COUNT_KEYS = ['emails', 'sent', 'delivered', 'opened', 'opens', 'clicked', 'clicks', 'bounced', 'hardBounces', 'softBounces', 'unsubscribed', 'complained', 'machineOpens', 'machineClicks', 'openTracked', 'clickTracked', 'deliveredOpenTracked', 'deliveredClickTracked'] as const satisfies readonly (keyof Counts)[];
const zero = (): Counts => Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as unknown as Counts;
function add(into: Counts, from: Counts): Counts {
  for (const k of COUNT_KEYS) into[k] += from[k];
  return into;
}

const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000);

const Figure = z.object({
  value: z.number().nullable(),
  previous: z.number().nullable(),
  change: z.number().nullable().describe('(value − previous) ÷ previous; null when the period before had none or either is not known.'),
});
const MEASURES = [
  'emails',
  'sent',
  'delivered',
  'opened',
  'opens',
  'clicked',
  'clicks',
  'bounced',
  'hardBounces',
  'softBounces',
  'unsubscribed',
  'complained',
  'machineOpens',
  'machineClicks',
  'deliveryRate',
  'openRate',
  'clickRate',
  'clickToOpenRate',
  'bounceRate',
  'unsubscribeRate',
  'complaintRate',
] as const;
type Measure = (typeof MEASURES)[number];

function measuresOf(c: Counts): Record<Measure, number | null> {
  const opens = c.openTracked > 0 || c.emails === 0;
  const clicks = c.clickTracked > 0 || c.emails === 0;
  return {
    emails: c.emails,
    sent: c.sent,
    delivered: c.delivered,
    opened: opens ? c.opened : null,
    opens: opens ? c.opens : null,
    clicked: clicks ? c.clicked : null,
    clicks: clicks ? c.clicks : null,
    bounced: c.bounced,
    hardBounces: c.hardBounces,
    softBounces: c.softBounces,
    unsubscribed: c.unsubscribed,
    complained: c.complained,
    machineOpens: c.machineOpens,
    machineClicks: c.machineClicks,
    deliveryRate: ratio(c.delivered, c.sent),
    openRate: opens ? ratio(c.opened, c.deliveredOpenTracked) : null,
    clickRate: clicks ? ratio(c.clicked, c.deliveredClickTracked) : null,
    clickToOpenRate: opens && clicks ? ratio(c.clicked, c.opened) : null,
    bounceRate: ratio(c.bounced, c.sent),
    unsubscribeRate: ratio(c.unsubscribed, c.delivered),
    complaintRate: ratio(c.complained, c.delivered),
  };
}

const change = (value: number | null, previous: number | null): number | null => (value === null || previous === null || previous === 0 ? null : Math.round(((value - previous) / previous) * 10_000) / 10_000);

const KindFigures = z.object({
  kind: z.enum(KINDS),
  sent: z.number().int(),
  delivered: z.number().int(),
  opened: z.number().int().nullable(),
  clicked: z.number().int().nullable(),
  bounced: z.number().int(),
  unsubscribed: z.number().int(),
  complained: z.number().int(),
});
const DayFigures = z.object({
  date: z.string(),
  sent: z.number().int(),
  delivered: z.number().int(),
  opened: z.number().int().nullable(),
  clicked: z.number().int().nullable(),
  openRate: z.number().nullable(),
  clickRate: z.number().nullable(),
});
const TopCampaign = z.object({
  id: Id,
  kind: z.enum(['campaign', 'ab-test', 'rss']),
  name: z.string(),
  sent: z.number().int(),
  delivered: z.number().int(),
  opened: z.number().int().nullable(),
  clicked: z.number().int().nullable(),
  clicks: z.number().int().nullable(),
  openRate: z.number().nullable(),
  clickRate: z.number().nullable(),
});

interface Owner {
  id: string;
  kind: 'campaign' | 'ab-test' | 'rss';
  name: string;
  deleted: boolean;
}

export function emailStatsTools(): AnyTool[] {
  const statistics = recordTool({
    name: 'email-campaigns.statistics.get',
    title: "Read email Campaigns' statistics",
    description:
      "What the email sent to many came to over a period (preset last-7-days, last-30-days or last-90-days, or from and to as local days, inclusive, in the Sub-account's zone), each figure with the period of the same length before it and the change: emails made for the recipients (emails: whether each went or not, cancelled ones too), emails sent, delivered, opened and clicked by people (unique: each email once; opens and clicks: every one), bounced (hard and soft apart), unsubscribed and complained, with rates of the delivered (delivery and bounce rates of the sent; open and click rates of those delivered with open and click tracking on, notTracked counting the rest); by kind (one-off Campaign, A/B test, RSS email Campaign, workflow emails, bulk send from a list); open and click rates by day; and the 10 Campaigns most clicked. kind narrows the totals, days and top Campaigns to one kind. Opens and clicks by machines (scanners, Apple's privacy proxy) count apart, and only emails to Contacts you may see count. Opens and clicks are null where none was tracked. A Campaign in the trash still counts, but is not listed.",
    input: z.object({
      preset: z.enum(['last-7-days', 'last-30-days', 'last-90-days']).optional(),
      from: z.string().optional().describe('The first local day (YYYY-MM-DD), with to.'),
      to: z.string().optional().describe('The last local day (YYYY-MM-DD), inclusive.'),
      kind: z.enum(KINDS).optional(),
    }),
    output: z.object({
      timeZone: z.string(),
      period: z.object({ from: z.string(), to: z.string() }).describe('The local days counted, both inclusive.'),
      previous: z.object({ from: z.string(), to: z.string() }),
      kind: z.enum(KINDS).nullable(),
      totals: z.record(z.enum(MEASURES), Figure),
      kinds: z.array(KindFigures).describe('This period by kind, every kind (whatever kind narrows to).'),
      days: z.array(DayFigures).describe('Every day of the period, in order.'),
      previousDays: z.array(DayFigures).describe('Every day of the period before, in order.'),
      top: z.array(TopCampaign).describe('The Campaigns most clicked this period (then most opened, then most delivered), at most 10.'),
      expired: z.boolean().describe('Some emails’ events are past the keeping time, so total opens and clicks are short.'),
      notTracked: z
        .object({ opens: z.number().int(), clicks: z.number().int() })
        .describe('Emails delivered this period (of kind, when given) with open (click) tracking off: left out of the open (click) rate, so say "opens not tracked for N emails" beside it.'),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: [STATS_READ, 'settings.get'],
    copy: COPY,
    examples: [{ preset: 'last-30-days' }, { from: '2026-10-01', to: '2026-10-31', kind: 'campaign' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const zone = await zoneHere(context);
      let first: LocalDate;
      let last: LocalDate;
      if (input.from !== undefined || input.to !== undefined) {
        if (input.preset !== undefined) throw invalid('preset', 'Give a preset or from and to, not both.');
        if (input.from === undefined || !isLocalDate(input.from)) throw invalid('from', 'Give the first day as YYYY-MM-DD.');
        if (input.to === undefined || !isLocalDate(input.to)) throw invalid('to', 'Give the last day as YYYY-MM-DD.');
        if (input.to < input.from) throw invalid('to', `The period ends (${input.to}) before it starts (${input.from}).`);
        first = input.from;
        last = input.to;
      } else {
        const today = dateOf(context.now(), zone);
        last = today;
        first = addDays(today, 1 - PRESET_DAYS[input.preset ?? 'last-30-days']);
      }
      const length = dayCount(first, last);
      if (length > MAX_DAYS) throw invalid('to', `A period covers at most ${MAX_DAYS} days.`);
      const before = { from: addDays(first, -length), to: addDays(first, -1) };
      const got = await read<{ days: Day[]; expired: boolean }>(context, STATS_READ, {
        from: new Date(startOfDay(before.from, zone)).toISOString(),
        to: new Date(startOfDay(addDays(last, 1), zone)).toISOString(),
        timeZone: zone,
      });
      const owners = await ownersOf(db, place, [...new Set(got.days.flatMap((d) => (d.bulkJobId === null ? [] : [d.bulkJobId])))]);
      const kindOf = (d: Day): Kind => (d.bulkJobId === null ? 'workflow' : (owners.get(d.bulkJobId)?.kind ?? 'bulk'));
      const now = got.days.filter((d) => d.date >= first && d.date <= last);
      const then = got.days.filter((d) => d.date >= before.from && d.date <= before.to);
      const narrowed = (list: Day[]) => (input.kind === undefined ? list : list.filter((d) => kindOf(d) === input.kind));
      const sum = (list: Day[]) => list.reduce((c, d) => add(c, d), zero());
      const counted = sum(narrowed(now));
      const current = measuresOf(counted);
      const previous = measuresOf(sum(narrowed(then)));
      const totals = Object.fromEntries(MEASURES.map((m) => [m, { value: current[m], previous: previous[m], change: change(current[m], previous[m]) }])) as Record<Measure, z.infer<typeof Figure>>;
      const kinds = KINDS.map((kind) => {
        const m = measuresOf(sum(now.filter((d) => kindOf(d) === kind)));
        return { kind, sent: m.sent ?? 0, delivered: m.delivered ?? 0, opened: m.opened, clicked: m.clicked, bounced: m.bounced ?? 0, unsubscribed: m.unsubscribed ?? 0, complained: m.complained ?? 0 };
      });
      const series = (from: LocalDate, count: number, list: Day[]) =>
        Array.from({ length: count }, (_, i) => {
          const date = addDays(from, i);
          const m = measuresOf(sum(list.filter((d) => d.date === date)));
          return { date, sent: m.sent ?? 0, delivered: m.delivered ?? 0, opened: m.opened, clicked: m.clicked, openRate: m.openRate, clickRate: m.clickRate };
        });
      const byOwner = new Map<string, { owner: Owner; counts: Counts }>();
      for (const d of narrowed(now)) {
        const owner = d.bulkJobId === null ? undefined : owners.get(d.bulkJobId);
        if (owner === undefined || owner.deleted) continue;
        const was = byOwner.get(owner.id) ?? { owner, counts: zero() };
        add(was.counts, d);
        byOwner.set(owner.id, was);
      }
      const top = [...byOwner.values()]
        .filter((o) => o.counts.sent > 0)
        .sort((a, b) => b.counts.clicked - a.counts.clicked || b.counts.opened - a.counts.opened || b.counts.delivered - a.counts.delivered || a.owner.name.localeCompare(b.owner.name))
        .slice(0, TOP)
        .map(({ owner, counts }) => {
          const m = measuresOf(counts);
          return { id: owner.id, kind: owner.kind, name: owner.name, sent: counts.sent, delivered: counts.delivered, opened: m.opened, clicked: m.clicked, clicks: m.clicks, openRate: m.openRate, clickRate: m.clickRate };
        });
      return {
        timeZone: zone,
        period: { from: first, to: last },
        previous: before,
        kind: input.kind ?? null,
        totals,
        kinds,
        days: series(first, length, narrowed(now)),
        previousDays: series(before.from, length, narrowed(then)),
        top,
        expired: got.expired,
        notTracked: { opens: counted.delivered - counted.deliveredOpenTracked, clicks: counted.delivered - counted.deliveredClickTracked },
      };
    },
  });
  return [statistics];
}

function dayCount(first: LocalDate, last: LocalDate): number {
  return Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86_400_000) + 1;
}

async function ownersOf(db: ClientBase, place: Place, jobIds: readonly string[]): Promise<Map<string, Owner>> {
  const out = new Map<string, Owner>();
  if (jobIds.length === 0) return out;
  const campaigns = await rows<{ id: string; name: unknown; deleted: boolean; jobs: string[]; ab: boolean }>(
    db,
    `SELECT c.id, c.name, c.deleted_at IS NOT NULL AS deleted, c.bulk_job_ids AS jobs,
            EXISTS (SELECT 1 FROM email_ab_tests t WHERE t.sub_account_id = c.sub_account_id AND t.account_id = c.account_id AND t.campaign_id = c.id AND t.job_a = ANY (c.bulk_job_ids)) AS ab
       FROM campaigns c
      WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.type = 'email' AND c.bulk_job_ids && $3::uuid[]`,
    [place.subAccountId, place.accountId, jobIds],
  );
  const feeds = await rows<{ id: string; name: unknown; deleted: boolean; jobs: string[] }>(
    db,
    `SELECT r.id, r.name, r.deleted_at IS NOT NULL AS deleted, r.bulk_job_ids AS jobs
       FROM email_rss_campaigns r
      WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.bulk_job_ids && $3::uuid[]`,
    [place.subAccountId, place.accountId, jobIds],
  );
  for (const c of campaigns) for (const job of c.jobs) out.set(job, { id: c.id, kind: c.ab ? 'ab-test' : 'campaign', name: text(c.name), deleted: c.deleted });
  for (const r of feeds) for (const job of r.jobs) out.set(job, { id: r.id, kind: 'rss', name: text(r.name), deleted: r.deleted });
  return out;
}
