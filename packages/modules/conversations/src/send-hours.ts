// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DEFAULT_SEND_HOURS, isTimeZone, shutUntil, type LocalTime } from '@mados/shared/local-time';
import { contactZone } from '@mados/shared/phone';
import type { ToolContext } from '@mados/tools';
import { callTool } from './calls.ts';

export const BULK_SENDING = 'records.bulk.sending';
export const SEND_WINDOWS = 'workflows.send-windows.get';
export const SETTINGS_GET = 'settings.get';

const NO_QUIET: ReadonlySet<string> = new Set();

export interface SendHours {
  opening: (at: number) => number;
  zone: string;
}

export async function sendHoursOf(context: ToolContext, g: { bulkJobId: string | null; contactId: string; purpose: string; reach: { timeZone?: string | null | undefined; phone?: string | null }; to: string; now: number }): Promise<SendHours> {
  let zone: string | null = null;
  let hours: { opens: LocalTime; closes: LocalTime } | null = null;
  let days: ReadonlySet<number> | undefined;
  if (g.bulkJobId !== null) {
    const read = await callTool(context, BULK_SENDING, { jobId: g.bulkJobId, recordId: g.contactId });
    const own = read.ok ? (read.data as { zone: string | null; hours: { opens: string; closes: string; days: number[] } | null }) : null;
    if (own?.zone && isTimeZone(own.zone)) zone = own.zone;
    if (own?.hours && own.hours.opens < own.hours.closes) {
      hours = { opens: own.hours.opens, closes: own.hours.closes };
      days = new Set(own.hours.days);
    }
  }
  if (hours === null) {
    const read = await callTool(context, SEND_WINDOWS, {});
    const windows = read.ok ? (read.data as { windows?: { purpose: string; window: { opens: string; closes: string } | null }[] }).windows : undefined;
    const window = windows?.find((w) => w.purpose === g.purpose)?.window ?? null;
    hours = window !== null && window.opens < window.closes ? window : DEFAULT_SEND_HOURS;
  }
  zone ??= contactZone({ timeZone: g.reach.timeZone, phone: g.to }, g.now) ?? (await subAccountZone(context)) ?? 'UTC';
  const open = hours;
  const where = zone;
  return { zone: where, opening: (at) => shutUntil(open, NO_QUIET, where, at, days) ?? at };
}

async function subAccountZone(context: ToolContext): Promise<string | null> {
  const read = await callTool(context, SETTINGS_GET, { key: 'general.time-zone' });
  const value = read.ok ? (read.data as { value?: unknown }).value : undefined;
  return typeof value === 'string' && isTimeZone(value) ? value : null;
}

export function whenSaid(at: number, zone: string): string {
  const parts: Record<string, string> = {};
  const format = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  for (const part of format.formatToParts(new Date(at))) if (part.type !== 'literal') parts[part.type] = part.value;
  return `${parts['weekday'] ?? ''} ${parts['day'] ?? ''} ${parts['month'] ?? ''} at ${parts['hour'] ?? ''}:${parts['minute'] ?? ''} (${zone} time)`;
}
