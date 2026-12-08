// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, EXAMPLE_ID, Id, placeOf, recordTool, rows } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { Instant } from '../schemas.ts';
import { MODULE, messageSightSql } from '../store.ts';

export const WORKFLOW_MESSAGES = 'conversations.workflow-messages.report';

const EMAIL_ENGAGEMENT = 'email-logs.engagement';

const REPLIED_SQL = `EXISTS (SELECT 1 FROM messages r
  WHERE r.sub_account_id = m.sub_account_id AND r.account_id = m.account_id AND r.conversation_id = m.conversation_id
    AND r.direction = 'inbound' AND r.deleted_at IS NULL AND r.at > m.at
    AND (r.channel = m.channel OR (r.channel IN ('sms', 'mms') AND m.channel IN ('sms', 'mms'))))`;

const SENT_SQL = `m.status NOT IN ('scheduled', 'queued', 'blocked', 'cancelled')`;
const DELIVERED_SQL = `m.status IN ('delivered', 'read', 'complained')`;
const FAILED_SQL = `m.status IN ('failed', 'undelivered')`;
const BOUNCED_SQL = `(${FAILED_SQL} AND m.status_history @> '[{"status": "sent"}]'::jsonb)`;

const Count = z.number().int().nonnegative();

export function workflowMessageTools(): AnyTool[] {
  const report = recordTool({
    name: WORKFLOW_MESSAGES,
    title: "Read what a workflow's messages came to",
    description:
      "For the Workflows list's stats only: of the emails and texts a workflow's steps sent (in a period, by when each was sent), how many left, were delivered, failed, bounced (an email) and were replied to on the same Channel since, and how many emails a person opened and clicked (Email's figures; null when Email cannot say). Texts' clicks are not tracked yet (null). Only messages the caller sees count.",
    input: z.object({ workflowId: Id, from: Instant.optional(), to: Instant.optional() }),
    output: z.object({
      email: z.object({ sent: Count, delivered: Count, opened: Count.nullable(), clicked: Count.nullable(), replied: Count, bounced: Count, failed: Count }),
      sms: z.object({ sent: Count, delivered: Count, clicked: Count.nullable(), failed: Count }),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    nestedIn: ['workflows.messages.stats'],
    examples: [{ workflowId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const params: unknown[] = [place.subAccountId, place.accountId, input.workflowId, input.from ?? null, input.to ?? null];
      const sight = await messageSightSql(context, place, params);
      const sent = `FROM messages m
        WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.direction = 'outbound' AND m.deleted_at IS NULL
          AND ((m.author_kind = 'workflow' AND m.author_id = $3::text) OR (m.author_kind = 'workflow-ai-step' AND m.author_id LIKE $3::text || '/%'))
          AND m.channel IN ('email', 'sms', 'mms') AND ($4::timestamptz IS NULL OR m.at >= $4) AND ($5::timestamptz IS NULL OR m.at <= $5) AND ${sight}`;
      const [counts] = await rows<Record<string, string>>(
        db,
        `SELECT count(*) FILTER (WHERE x.email AND x.sent) AS email_sent, count(*) FILTER (WHERE x.email AND x.delivered) AS email_delivered,
                count(*) FILTER (WHERE x.email AND x.replied) AS email_replied, count(*) FILTER (WHERE x.email AND x.bounced) AS email_bounced,
                count(*) FILTER (WHERE x.email AND x.failed) AS email_failed,
                count(*) FILTER (WHERE NOT x.email AND x.sent) AS sms_sent, count(*) FILTER (WHERE NOT x.email AND x.delivered) AS sms_delivered,
                count(*) FILTER (WHERE NOT x.email AND x.failed) AS sms_failed
           FROM (SELECT m.channel = 'email' AS email, ${SENT_SQL} AS sent, ${DELIVERED_SQL} AS delivered, ${FAILED_SQL} AS failed, ${BOUNCED_SQL} AS bounced, ${REPLIED_SQL} AS replied ${sent}) x`,
        params,
      );
      const n = (key: string) => Number(counts?.[key] ?? 0);
      const emailIds = await rows<{ id: string }>(db, `SELECT m.id ${sent} AND m.channel = 'email' AND ${SENT_SQL}`, params);
      let opened: number | null = null;
      let clicked: number | null = null;
      if (emailIds.length > 0) {
        const answer = await context.tools.call(EMAIL_ENGAGEMENT, { messageIds: emailIds.map((r) => r.id) });
        if (answer.ok) {
          const figures = answer.data as { opened: number; clicked: number; openTracking: boolean; clickTracking: boolean };
          opened = figures.openTracking ? figures.opened : null;
          clicked = figures.clickTracking ? figures.clicked : null;
        }
      } else {
        opened = 0;
        clicked = 0;
      }
      return {
        email: { sent: n('email_sent'), delivered: n('email_delivered'), opened, clicked, replied: n('email_replied'), bounced: n('email_bounced'), failed: n('email_failed') },
        sms: { sent: n('sms_sent'), delivered: n('sms_delivered'), clicked: null, failed: n('sms_failed') },
      };
    },
  });
  return [report];
}
