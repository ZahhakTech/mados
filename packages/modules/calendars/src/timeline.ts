// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, mayDo, rows, type Place, type TimelineEntry, type TimelineSubject } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import { BOOKING_COLUMNS, visibleOnly, type BookingRow } from './booking.ts';
import { KINDS } from './store.ts';

export const BOOKING_TIMELINE = 'calendars-booking';

function bookingWords(status: string, name: string): string {
  const said: Record<string, string> = { booked: 'Booked', confirmed: 'Confirmed', showed: 'Showed up for', 'no-show': 'No-show for', cancelled: 'Cancelled' };
  const verb = said[status];
  return verb ? `${verb} ${name}` : `${name}: ${status}`;
}

export async function bookingTimeline(context: ToolContext, place: Place, subject: TimelineSubject): Promise<TimelineEntry[]> {
  if (!subject.types.includes('appointment') || subject.record.kind !== 'contact') return [];
  if (!(await mayDo(context, place, 'calendars', 'view'))) return [];
  const db = dbOf(context);
  const found = await rows<BookingRow & { calendar_name: string | null }>(
    db,
    `SELECT ${BOOKING_COLUMNS.split(',').map((c) => `b.${c.trim()}`).join(', ')}, c.data ->> 'name' AS calendar_name
       FROM bookings b
       LEFT JOIN calendar_objects c ON c.sub_account_id = b.sub_account_id AND c.account_id = b.account_id AND c.kind = $4 AND c.id = b.calendar_id
      WHERE b.sub_account_id = $1 AND b.account_id = $2 AND b.contact_id = $3 AND b.status <> 'held'
        AND NOT EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = b.sub_account_id AND r.account_id = b.account_id AND r.kind = 'booking' AND r.id = b.id AND r.deleted_at IS NOT NULL)
      ORDER BY b.start_at DESC, b.id DESC LIMIT 200`,
    [place.subAccountId, place.accountId, subject.record.id, KINDS.calendar],
  );
  const names = new Map(found.map((b) => [b.id, b.calendar_name ?? 'a Calendar']));
  return (await visibleOnly(context, db, place, found)).map((b) => {
    const name = names.get(b.id) ?? 'a Calendar';
    return {
      id: `booking:${b.id}`,
      type: 'appointment',
      at: new Date(b.start_at).toISOString(),
      refId: b.id,
      field: null,
      summary: `${bookingWords(b.status, name)}${b.imported ? ', imported' : ''}`,
    };
  });
}
