// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { canSee, dbOf, findRecords, Id, invalid, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { isTimeZone } from '@mados/shared/local-time';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Instant } from '../schemas.ts';

const MAX_DAYS = 800;
const DAY_MS = 86_400_000;

const WORKFLOW_SENDERS = ['workflow', 'workflow-ai-step'];

const Day = z.object({
  date: z.string().describe('The local day (YYYY-MM-DD, in timeZone) the emails went (or were made, for one that never went).'),
  bulkJobId: Id.nullable().describe("The bulk send the emails belong to; null for a workflow's emails."),
  source: z.enum(['bulk', 'workflow']),
  emails: z.number().int().describe('The emails the sends made for their recipients, whether each went or not (blocked, held, failed and cancelled ones too; a recipient skipped before an email was made, such as a deleted Contact, is not among them); sent counts those that went.'),
  sent: z.number().int().describe('Emails that went to the receiving server (not blocked, held or failed).'),
  delivered: z.number().int(),
  opened: z.number().int().describe('Emails a person opened at least once (unique opens).'),
  opens: z.number().int().describe('Every open a person made (total opens).'),
  clicked: z.number().int().describe('Emails a person clicked at least once (unique clicks).'),
  clicks: z.number().int().describe('Every click a person made (total clicks).'),
  bounced: z.number().int(),
  hardBounces: z.number().int(),
  softBounces: z.number().int(),
  unsubscribed: z.number().int(),
  complained: z.number().int(),
  machineOpens: z.number().int().describe('Emails only a machine opened (a scanner or privacy proxy), not counted in opened.'),
  machineClicks: z.number().int().describe('Emails only a machine clicked, not counted in clicked.'),
  openTracked: z.number().int().describe('Emails sent with open tracking on.'),
  clickTracked: z.number().int().describe('Emails sent with click tracking on.'),
  deliveredOpenTracked: z.number().int().describe('Delivered emails sent with open tracking on: what an open rate is taken of (an email whose opens could not be seen is never counted unopened).'),
  deliveredClickTracked: z.number().int().describe('Delivered emails sent with click tracking on: what a click rate is taken of.'),
});

interface DayRow {
  date: string;
  bulk_job_id: string | null;
  emails: number;
  sent: number;
  delivered: number;
  opened: number;
  opens: number;
  clicked: number;
  clicks: number;
  bounced: number;
  hard: number;
  soft: number;
  unsubscribed: number;
  complained: number;
  machine_opens: number;
  machine_clicks: number;
  open_tracked: number;
  click_tracked: number;
  delivered_open_tracked: number;
  delivered_click_tracked: number;
  expired: boolean;
}

const PICKED = `m.sub_account_id = $1 AND m.account_id = $2 AND NOT m.test AND m.via <> 'mailbox'
   AND (m.bulk_job_id IS NOT NULL OR m.created_by_kind = ANY ($5::text[]))
   AND m.created_at < $4 AND coalesce(m.sent_at, m.created_at) >= $3 AND coalesce(m.sent_at, m.created_at) < $4`;

async function unseenContacts(context: ToolContext, db: ClientBase, place: Place, from: Date, to: Date): Promise<string[] | null> {
  if (!context.visibility.onlyAssigned) return null;
  const ids = await rows<{ contact_id: string }>(db, `SELECT DISTINCT m.contact_id FROM email_messages m WHERE ${PICKED} AND m.contact_id IS NOT NULL`, [
    place.subAccountId,
    place.accountId,
    from,
    to,
    WORKFLOW_SENDERS,
  ]);
  const records = await findRecords(
    db,
    place,
    ids.map((r) => r.contact_id),
  );
  return ids.flatMap((r) => {
    const record = records.get(r.contact_id);
    return record !== undefined && !canSee(context, record) ? [r.contact_id] : [];
  });
}

export function statsTools(): AnyTool[] {
  const stats = recordTool({
    name: 'email-logs.stats',
    title: 'Read email sent to many, by day',
    description:
      "What the email sent to many over a period came to, by the local day each email went and by bulk send (records.bulk.start's jobs, such as an email Campaign's), with a workflow's emails apart: emails made for the recipients (emails: whether each went or not, cancelled ones too), sent (those that went), delivered, opened and clicked by people (unique: each email once; opens and clicks: every one), bounced (hard and soft apart; a soft bounce delivered after is none), unsubscribed, complained, opens and clicks only a machine made, and how many emails had open and click tracking on (and of the delivered, how many: what open and click rates are taken of). Tests, synced mailbox mail and one-to-one email are left out. Only emails to Contacts the caller may see count. expired says the retention run removed some emails' events, so total opens and clicks are short.",
    input: z.object({
      from: Instant.describe('The period starts (inclusive).'),
      to: Instant.describe('The period ends (exclusive).'),
      timeZone: z.string().describe("The zone the days are counted in, such as the Sub-account's (Europe/London)."),
    }),
    output: z.object({ timeZone: z.string(), days: z.array(Day).describe('One row per day and bulk send (or workflow emails) with any email, by day then send.'), expired: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z', timeZone: 'Europe/London' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!isTimeZone(input.timeZone)) throw invalid('timeZone', `${input.timeZone} is not a time zone; name one such as Europe/London.`);
      const from = new Date(input.from);
      const to = new Date(input.to);
      if (to.getTime() <= from.getTime()) throw invalid('to', `The period ends (${input.to}) before it starts (${input.from}).`);
      if (to.getTime() - from.getTime() > MAX_DAYS * DAY_MS) throw invalid('to', `A period covers at most ${MAX_DAYS} days.`);
      const unseen = await unseenContacts(context, db, place, from, to);
      const found = await rows<DayRow>(
        db,
        `WITH facts AS (
           SELECT m.bulk_job_id, m.track_opens, m.track_clicks, m.events_purged,
                  to_char(coalesce(m.sent_at, m.created_at) AT TIME ZONE $6, 'YYYY-MM-DD') AS date,
                  m.status IN ('sent', 'delivered', 'bounced', 'complained') AS went,
                  (m.status = 'delivered' OR ev.delivered OR coalesce((m.kept_facts ->> 'delivered')::boolean, false)) AS delivered,
                  (m.status = 'bounced' OR ev.hard) AS hard,
                  (coalesce(m.bounce ->> 'kind', '') = 'temporary' OR ev.soft) AS soft,
                  (m.status = 'complained' OR ev.complained) AS complained,
                  ev.unsubscribed,
                  (ev.human_open OR coalesce((m.kept_facts ->> 'humanOpen')::boolean, false)) AS opened,
                  (ev.machine_open OR coalesce((m.kept_facts ->> 'machineOpen')::boolean, false)) AS machine_open,
                  (ev.human_click OR coalesce((m.kept_facts ->> 'humanClick')::boolean, false)) AS clicked,
                  (ev.machine_click OR coalesce((m.kept_facts ->> 'machineClick')::boolean, false)) AS machine_click,
                  ev.opens, ev.clicks
             FROM email_messages m
             CROSS JOIN LATERAL (
               SELECT coalesce(bool_or(e.type = 'delivered'), false) AS delivered,
                      coalesce(bool_or(e.type = 'bounced' AND coalesce(e.bounce_kind, '') <> 'temporary'), false) AS hard,
                      coalesce(bool_or(e.type = 'bounced' AND e.bounce_kind = 'temporary'), false) AS soft,
                      coalesce(bool_or(e.type = 'complained'), false) AS complained,
                      coalesce(bool_or(e.type = 'unsubscribed'), false) AS unsubscribed,
                      coalesce(bool_or(e.type = 'opened' AND NOT e.automated), false) AS human_open,
                      coalesce(bool_or(e.type = 'opened' AND e.automated), false) AS machine_open,
                      coalesce(bool_or(e.type = 'clicked' AND NOT e.automated), false) AS human_click,
                      coalesce(bool_or(e.type = 'clicked' AND e.automated), false) AS machine_click,
                      count(*) FILTER (WHERE e.type = 'opened' AND NOT e.automated)::int AS opens,
                      count(*) FILTER (WHERE e.type = 'clicked' AND NOT e.automated)::int AS clicks
                 FROM email_events e
                WHERE e.sub_account_id = m.sub_account_id AND e.account_id = m.account_id AND e.email_id = m.id
             ) ev
            WHERE ${PICKED}
              AND ($7::uuid[] IS NULL OR m.contact_id IS NULL OR NOT (m.contact_id = ANY ($7::uuid[])))
         )
         SELECT date, bulk_job_id,
                count(*)::int AS emails,
                count(*) FILTER (WHERE went)::int AS sent,
                count(*) FILTER (WHERE delivered)::int AS delivered,
                count(*) FILTER (WHERE opened)::int AS opened,
                coalesce(sum(greatest(opens, CASE WHEN opened THEN 1 ELSE 0 END)), 0)::int AS opens,
                count(*) FILTER (WHERE clicked)::int AS clicked,
                coalesce(sum(greatest(clicks, CASE WHEN clicked THEN 1 ELSE 0 END)), 0)::int AS clicks,
                count(*) FILTER (WHERE hard OR (soft AND NOT delivered))::int AS bounced,
                count(*) FILTER (WHERE hard)::int AS hard,
                count(*) FILTER (WHERE NOT hard AND soft AND NOT delivered)::int AS soft,
                count(*) FILTER (WHERE unsubscribed)::int AS unsubscribed,
                count(*) FILTER (WHERE complained)::int AS complained,
                count(*) FILTER (WHERE machine_open AND NOT opened)::int AS machine_opens,
                count(*) FILTER (WHERE machine_click AND NOT clicked)::int AS machine_clicks,
                count(*) FILTER (WHERE track_opens)::int AS open_tracked,
                count(*) FILTER (WHERE track_clicks)::int AS click_tracked,
                count(*) FILTER (WHERE delivered AND track_opens)::int AS delivered_open_tracked,
                count(*) FILTER (WHERE delivered AND track_clicks)::int AS delivered_click_tracked,
                bool_or(events_purged) AS expired
           FROM facts
          GROUP BY date, bulk_job_id
          ORDER BY date, bulk_job_id NULLS LAST`,
        [place.subAccountId, place.accountId, from, to, WORKFLOW_SENDERS, input.timeZone, unseen],
      );
      return {
        timeZone: input.timeZone,
        days: found.map((r) => ({
          date: r.date,
          bulkJobId: r.bulk_job_id,
          source: r.bulk_job_id === null ? ('workflow' as const) : ('bulk' as const),
          emails: r.emails,
          sent: r.sent,
          delivered: r.delivered,
          opened: r.opened,
          opens: r.opens,
          clicked: r.clicked,
          clicks: r.clicks,
          bounced: r.bounced,
          hardBounces: r.hard,
          softBounces: r.soft,
          unsubscribed: r.unsubscribed,
          complained: r.complained,
          machineOpens: r.machine_opens,
          machineClicks: r.machine_clicks,
          openTracked: r.open_tracked,
          clickTracked: r.click_tracked,
          deliveredOpenTracked: r.delivered_open_tracked,
          deliveredClickTracked: r.delivered_click_tracked,
        })),
        expired: found.some((r) => r.expired),
      };
    },
  });
  return [stats];
}
