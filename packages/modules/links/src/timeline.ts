// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, mayDo, rows, type Place, type TimelineEntry, type TimelineSubject } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import { MODULE } from './store.ts';

export const CLICK_ENTRY = 'link-click';
const LIMIT = 200;

export async function linkTimeline(context: ToolContext, place: Place, subject: TimelineSubject): Promise<TimelineEntry[]> {
  if (subject.record.kind !== 'contact' || !subject.types.includes(CLICK_ENTRY) || !(await mayDo(context, place, MODULE, 'view'))) return [];
  const found = await rows<{ id: string; link_id: string; name: string; at: Date }>(
    dbOf(context),
    `SELECT h.id, h.link_id, l.name, h.at FROM link_hits h JOIN links l ON l.sub_account_id = h.sub_account_id AND l.account_id = h.account_id AND l.id = h.link_id
      WHERE h.sub_account_id = $1 AND h.account_id = $2 AND h.contact_id = $3 AND NOT h.scanner ORDER BY h.at DESC, h.id DESC LIMIT ${LIMIT}`,
    [place.subAccountId, place.accountId, subject.record.id],
  );
  return found.map((h) => ({ id: `${CLICK_ENTRY}:${h.id}`, type: CLICK_ENTRY, at: h.at.toISOString(), refId: h.link_id, field: null, summary: `Clicked the link '${h.name}'`.slice(0, 140) }));
}
