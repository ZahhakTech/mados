// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { canSee, dbOf, findRecords, Id, placeOf, recordTool, rows } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';

const MESSAGES_LIMIT = 50_000;

interface Kept {
  humanOpen?: boolean;
  humanClick?: boolean;
}

export const ENGAGEMENT_TOOL = 'email-logs.engagement';

export function engagementTools(): AnyTool[] {
  const engagement = recordTool({
    name: ENGAGEMENT_TOOL,
    title: 'Count opens and clicks of sent emails',
    description: `For Conversations' report of a workflow's messages only: of the emails sent as these conversation messages (at most ${MESSAGES_LIMIT.toLocaleString('en')}), how many a person opened and how many a person clicked a link in, apart from opens and clicks a machine made. openTracking and clickTracking say whether any of them was tracked, so an untracked figure reads as not tracked rather than 0. Only emails to Contacts the caller may see count.`,
    input: z.object({ messageIds: z.array(Id).max(MESSAGES_LIMIT) }),
    output: z.object({
      emails: z.number().int(),
      opened: z.number().int(),
      clicked: z.number().int(),
      openTracking: z.boolean(),
      clickTracking: z.boolean(),
      expired: z.boolean(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    nestedIn: ['conversations.workflow-messages.report'],
    examples: [{ messageIds: [] }],
    handler: async (input, context) => {
      const none = { emails: 0, opened: 0, clicked: 0, openTracking: false, clickTracking: false, expired: false };
      if (input.messageIds.length === 0) return none;
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<{ contact_id: string | null; track_opens: boolean; track_clicks: boolean; events_purged: boolean; kept_facts: Kept | null; human_open: boolean; human_click: boolean }>(
        db,
        `SELECT m.contact_id, m.track_opens, m.track_clicks, m.events_purged, m.kept_facts,
                coalesce(bool_or(e.type = 'opened' AND NOT e.automated), false) AS human_open,
                coalesce(bool_or(e.type = 'clicked' AND NOT e.automated), false) AS human_click
           FROM email_messages m
           LEFT JOIN email_events e ON e.sub_account_id = m.sub_account_id AND e.account_id = m.account_id AND e.email_id = m.id
          WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.message_id = ANY ($3::uuid[]) AND m.via IS DISTINCT FROM 'mailbox'
          GROUP BY m.sub_account_id, m.account_id, m.id`,
        [place.subAccountId, place.accountId, [...new Set(input.messageIds)]],
      );
      const records = await findRecords(db, place, [...new Set(found.flatMap((r) => (r.contact_id === null ? [] : [r.contact_id])))]);
      const seen = found.filter((r) => {
        if (r.contact_id === null) return true;
        const record = records.get(r.contact_id);
        return record === undefined || canSee(context, record);
      });
      return {
        emails: seen.length,
        opened: seen.filter((r) => r.human_open || r.kept_facts?.humanOpen === true).length,
        clicked: seen.filter((r) => r.human_click || r.kept_facts?.humanClick === true).length,
        openTracking: seen.some((r) => r.track_opens),
        clickTracking: seen.some((r) => r.track_clicks),
        expired: seen.some((r) => r.events_purged),
      };
    },
  });
  return [engagement];
}
