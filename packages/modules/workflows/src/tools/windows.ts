// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addDays, dateOf, DEFAULT_SEND_HOURS, instantAt, isTimeZone, shutUntil, startOfDay } from '@mados/shared/local-time';
import { contactZone } from '@mados/shared/phone';
import type { ToolContext } from '@mados/tools';
import type { EnrollmentRow } from '../enrollments.ts';
import { HELD, type Pinned } from '../program.ts';
import type { Step } from '../schemas.ts';
import { windowsOf } from '../send-windows.ts';
import { dbOf } from '../store.ts';
import { timedNow } from '../timed.ts';
import { plainOf, type Done } from './acting.ts';

export function inWords(at: number, zone: string): string {
  const parts: Record<string, string> = {};
  const format = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  for (const part of format.formatToParts(new Date(at))) if (part.type !== 'literal') parts[part.type] = part.value;
  return `${parts['weekday'] ?? ''} ${parts['day'] ?? ''} ${parts['month'] ?? ''} ${parts['year'] ?? ''} at ${parts['hour'] ?? ''}:${parts['minute'] ?? ''} (${zone} time)`;
}

export async function windowShut(context: ToolContext, row: EnrollmentRow, pinned: Pinned, contact: Record<string, unknown>): Promise<{ until: string; reason: string } | null> {
  const purpose = pinned.type === '' ? 'marketing' : pinned.type;
  const quiet = new Set<string>(pinned.definition.settings.quietDates);
  const rules = (await windowsOf(dbOf(context), { accountId: row.account_id, subAccountId: row.sub_account_id })).find((w) => w.purpose === purpose);
  const window = rules?.window ?? null;
  const cap = row.record_kind === 'contact' && row.record_id !== null ? (rules?.capPerDay ?? null) : null;
  if (window === null && quiet.size === 0 && cap === null) return null;
  let zone = contactZone(contact, context.now());
  if (zone === null) {
    const setting = await context.tools.call('settings.get', { key: 'general.time-zone' });
    const value = setting.ok ? (setting.data as { value?: unknown }).value : undefined;
    zone = typeof value === 'string' && isTimeZone(value) ? value : 'UTC';
  }
  const now = timedNow();
  const today = dateOf(now, zone);
  const opens = shutUntil(window, quiet, zone, now);
  if (opens !== null) {
    const until = new Date(opens).toISOString();
    const why = quiet.has(today) ? `${today} is a quiet date of this workflow` : `it is outside the ${purpose} send window (${window?.opens ?? ''} to ${window?.closes ?? ''})`;
    return { until, reason: `Waiting for the send window: ${why} in ${zone}; it sends ${inWords(opens, zone)}.` };
  }
  if (cap !== null && row.record_id !== null && (await sentToday(context, row.record_id, purpose, startOfDay(today, zone))) >= cap) {
    const from = instantAt(addDays(today, 1), (window ?? DEFAULT_SEND_HOURS).opens, zone);
    const until = new Date(from).toISOString();
    return { until, reason: `Waiting for tomorrow: this Contact already got ${cap} ${purpose} message${cap === 1 ? '' : 's'} today, the most the send window allows in a day (${zone}); it sends from ${inWords(from, zone)}.` };
  }
  return null;
}

async function sentToday(context: ToolContext, contactId: string, purpose: string, from: number): Promise<number> {
  const { rows } = await dbOf(context).query<{ n: string }>(
    `SELECT count(*) AS n FROM workflow_enrollments e
       JOIN workflows w ON w.account_id = e.account_id AND w.id = e.workflow_id
       CROSS JOIN LATERAL jsonb_array_elements(e.log) l
      WHERE e.account_id = $1 AND e.sub_account_id = $2 AND e.record_id = $3 AND NOT e.test
        AND coalesce(nullif(w.type, ''), 'marketing') = $4
        AND l ->> 'messageId' IS NOT NULL AND l ->> 'outcome' IN ('done', 'waiting', 'branched') AND (l ->> 'at')::timestamptz >= $5`,
    [context.tenant.accountId, context.tenant.subAccountId, contactId, purpose, new Date(from)],
  );
  return Number(rows[0]?.n ?? 0);
}

export async function windowWait(run: { context: ToolContext; row: EnrollmentRow; pinned: Pinned; record: Record<string, unknown> }, step: Step, extra: Partial<Done> = {}): Promise<Done | null> {
  const { context, row, pinned, record } = run;
  const shut = await windowShut(context, row, pinned, row.record_kind === 'contact' ? record : {});
  if (!shut) return null;
  return { ...plainOf(step.id)('waiting', shut.reason, extra), waiting: { kind: 'send-window', until: shut.until, reason: shut.reason, requestId: null }, until: shut.until, engineBranch: HELD.wait };
}
