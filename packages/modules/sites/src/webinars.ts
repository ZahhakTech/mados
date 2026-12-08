// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { changed, one, rows, type MergeCheck, type Place, type RecordMerge, type RecordUndoTarget } from '@mados/record-core';
import { dateOf, instantAt, isTimeZone, type LocalDate } from '@mados/shared/local-time';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import rrule from 'rrule';

export const WEBINAR_TOKEN = 'sites.webinar';
export const REGISTRANT_KIND = 'sites-webinar-registrant';

export function registrantLoggedAs(_context: ToolContext, _place: Place, snapshot: unknown, hidden: ReadonlySet<string>): Promise<unknown> {
  if (!hidden.has('email') || snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return Promise.resolve(snapshot);
  return Promise.resolve(Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'email')));
}

export async function registrantMergeCheck(context: ToolContext, place: Place, merge: RecordMerge): Promise<MergeCheck> {
  if (merge.kind !== 'contact') return {};
  const counted = await one<{ n: string }>(context.db as ClientBase, 'SELECT count(*) AS n FROM sites_webinar_registrants WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [
    place.subAccountId,
    place.accountId,
    merge.mergedId,
  ]);
  return { moves: { registrations: Number(counted?.n ?? 0) } };
}

export async function followRegistrantMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind !== 'contact') return;
  const db = context.db as ClientBase;
  const found = await rows<{ id: string; version: string }>(
    db,
    'SELECT id, version::text AS version FROM sites_webinar_registrants WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id FOR UPDATE',
    [place.subAccountId, place.accountId, merge.mergedId],
  );
  for (const row of found) {
    const moved = await one<{ version: string }>(
      db,
      'UPDATE sites_webinar_registrants SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
      [place.subAccountId, place.accountId, row.id, merge.keptId],
    );
    changed(context, REGISTRANT_KIND, row.id, { value: { contactId: merge.mergedId }, version: Number(row.version) }, { value: { contactId: merge.keptId }, version: Number(moved?.version ?? Number(row.version) + 1) });
  }
}

export const registrantUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM sites_webinar_registrants WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const contactId = state !== null && typeof state === 'object' ? (state as { contactId?: unknown }).contactId : undefined;
    if (typeof contactId !== 'string') throw new Error(`a webinar registrant's line names no Contact to put back (${id})`);
    const row = await one<{ version: string }>(
      db,
      'UPDATE sites_webinar_registrants SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
      [place.subAccountId, place.accountId, id, contactId],
    );
    if (!row) throw new Error(`webinar registrant ${id} is gone`);
    return { version: Number(row.version) };
  },
};
export const ROOM_KIND = 'sites-webinar-room';
export const REGISTERED = 'sites.webinar.registered';
export const REGISTERED_AGAIN = 'sites.webinar.registered-again';
export const REMINDER_DUE = 'sites.webinar.reminder-due';
export const JOIN_EARLY_MS = 10 * 60_000;
export const WATCH_GRACE_MS = 2 * 3_600_000;
export const REMINDERS_MS = [24 * 3_600_000, 3_600_000] as const;
export const DEFAULT_MINUTES = 60;

export interface Recurrence {
  rule: string;
  timeZone: string;
  startsAt: string;
}

export interface Session {
  id: string;
  startsAt: string | null;
  recurrence: Recurrence | null;
  mode: 'live' | 'recording';
  recordingVideoId: string | null;
  durationMinutes: number;
  since: string | null;
}

export function sessionsOf(settings: Record<string, unknown>): Session[] {
  const raw = (settings['webinar'] as { sessions?: unknown } | undefined)?.sessions;
  return Array.isArray(raw) ? (raw as Session[]) : [];
}

export function sessionOut(session: Session) {
  return { id: session.id, startsAt: session.startsAt, recurrence: session.recurrence, mode: session.mode, recordingVideoId: session.recordingVideoId, durationMinutes: session.durationMinutes };
}

const LOCAL_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const { rrulestr } = rrule;

export function ruleProblem(rule: string): string | null {
  const text = rule.trim().replace(/^RRULE:/i, '');
  if (!/(^|;)FREQ=/i.test(text)) return 'A repeating rule names how often, such as FREQ=WEEKLY;BYDAY=TU.';
  if (/(^|;)(BYHOUR|BYMINUTE|BYSECOND)=/i.test(text)) return 'The rule repeats days; the session\'s time of day is its own startsAt, such as 18:00.';
  try {
    rrulestr(text, { dtstart: new Date(Date.UTC(2026, 0, 1)) });
    return null;
  } catch (error) {
    return `The rule cannot be read: ${(error as Error).message}.`;
  }
}

export function localTimeProblem(time: string): string | null {
  return LOCAL_TIME.test(time) ? null : 'A local time of day, such as 18:00.';
}

export function timeZoneProblem(zone: string): string | null {
  return isTimeZone(zone) ? null : 'A named IANA time zone, such as Europe/Paris.';
}

function floating(date: string): Date {
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function isOccurrence(session: Session, at: number): boolean {
  if (session.startsAt !== null) return Date.parse(session.startsAt) === at;
  const recurrence = session.recurrence;
  if (recurrence === null) return false;
  const day: LocalDate = dateOf(at, recurrence.timeZone);
  if (instantAt(day, recurrence.startsAt, recurrence.timeZone) !== at) return false;
  const since = session.since ?? day;
  if (day < since) return false;
  const rule = rrulestr(recurrence.rule.trim().replace(/^RRULE:/i, ''), { dtstart: floating(since) });
  const midnight = floating(day).getTime();
  return rule.between(new Date(midnight - 1), new Date(midnight + 1), true).length > 0;
}

export function nextOccurrence(session: Session, from: number): number | null {
  if (session.startsAt !== null) {
    const at = Date.parse(session.startsAt);
    return at >= from ? at : null;
  }
  const recurrence = session.recurrence;
  if (recurrence === null) return null;
  const since = session.since ?? dateOf(from, recurrence.timeZone);
  const rule = rrulestr(recurrence.rule.trim().replace(/^RRULE:/i, ''), { dtstart: floating(since) });
  let cursor = floating(dateOf(from, recurrence.timeZone));
  for (let guard = 0; guard < 400; guard++) {
    const next = rule.after(cursor, guard === 0);
    if (next === null) return null;
    const at = instantAt(next.toISOString().slice(0, 10) as LocalDate, recurrence.startsAt, recurrence.timeZone);
    if (at >= from) return at;
    cursor = next;
  }
  return null;
}

export function todayIn(zone: string, now: number): string {
  return dateOf(now, zone);
}

export function watchToken(key: Buffer, projectId: string, registrantId: string): string {
  const mac = createHmac('sha256', createHmac('sha256', key).update('sites.webinar.watch').digest()).update(registrantId).digest('base64url');
  return `${projectId.replace(/-/g, '')}${mac}`;
}

export function webinarOfToken(token: string): string | null {
  const hex = /^([0-9a-f]{32})[A-Za-z0-9_-]{43}$/.exec(token)?.[1];
  if (hex === undefined) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function roomName(projectId: string, sessionId: string, startsAt: number): string {
  return `webinar-${projectId}-${sessionId}-${startsAt}`;
}
