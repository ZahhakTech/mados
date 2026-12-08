// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cancelEvents, scheduleEvent } from '@mados/engine';
import { KINDS, loadFields, rows, standardValues, type Place } from '@mados/record-core';
import { addDays, dateOf, instantAt, isLocalDate, isLocalTime, isTimeZone, weekdayOf, type LocalDate } from '@mados/shared/local-time';
import { contactZone } from '@mados/shared/phone';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { Definition } from './schemas.ts';
import { own as ownKey } from '@mados/shared';

export const TIMED_TOOL = 'workflows.timed.fire';
export const TIMED_EVENT = 'workflows.timed.due';

export const TIMED_KINDS = ['schedule', 'record.date', 'task.due', 'opportunity.stale'] as const;

let clock: () => number = Date.now;

export const timedNow = (): number => clock();

export function setTimedClock(now: () => number): void {
  clock = now;
}

type Trigger = Definition['triggers'][number];

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_MS = 86_400_000;
const LAST_MS = 8.64e15;

const TIMED_SHIFT_DAYS = 36_500;

const timeOf = (options: Record<string, unknown>): string => (typeof options['at'] === 'string' && isLocalTime(options['at']) ? options['at'] : '09:00');
const zoneOr = (zone: unknown, fallback = 'UTC'): string => (typeof zone === 'string' && isTimeZone(zone) ? zone : fallback);

export function readsPlaceZone(definition: Definition): boolean {
  const own: string = definition.settings.timeZone;
  return !(own !== 'contact' && own !== 'sub-account' && isTimeZone(own));
}

export function workflowZone(definition: Definition, placeZone?: string): string {
  const own: string = definition.settings.timeZone;
  return own !== 'contact' && own !== 'sub-account' && isTimeZone(own) ? own : zoneOr(placeZone);
}

export const ZONE_READ = 'settings.get';

export async function placeZoneOf(context: ToolContext): Promise<string | undefined> {
  if (context.tenant.subAccountId === null) return undefined;
  const read = await context.tools.call(ZONE_READ, { key: 'general.time-zone' });
  const value = read.ok ? (read.data as { value?: unknown }).value : undefined;
  return typeof value === 'string' && isTimeZone(value) ? value : undefined;
}

export function onceDate(options: Record<string, unknown>): LocalDate | null {
  const date = options['date'];
  return options['every'] === 'once' && typeof date === 'string' && isLocalDate(date) ? date : null;
}

export function nextScheduled(options: Record<string, unknown>, zone: string, after: number): number | null {
  const every = options['every'];
  const day = onceDate(options);
  if (day !== null) {
    const at = instantAt(day, timeOf(options), zone);
    return at > after ? at : null;
  }
  const days = Array.isArray(options['days']) ? options['days'].map((d) => String(d).slice(0, 3).toLowerCase()) : [];
  const monthDay = typeof options['dayOfMonth'] === 'number' ? options['dayOfMonth'] : 1;
  let date = dateOf(after, zone);
  for (let i = 0; i < 400; i++, date = addDays(date, 1)) {
    const fits =
      every === 'daily' || every === 'once' ? true : every === 'weekly' ? days.includes(WEEKDAYS[weekdayOf(date)] ?? '') : every === 'monthly' ? Number(date.slice(8, 10)) === monthDay : false;
    if (!fits) continue;
    const at = instantAt(date, timeOf(options), zone);
    if (at > after) return at;
  }
  return null;
}

function inYear(value: LocalDate, year: number): LocalDate {
  const md = value.slice(5);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return `${String(year).padStart(4, '0')}-${md === '02-29' && !leap ? '02-28' : md}` as LocalDate;
}

export function nextDated(value: string, options: Record<string, unknown>, zone: string, after: number): number | null {
  const date = value.slice(0, 10);
  if (!isLocalDate(date)) return null;
  const offset = typeof options['offsetDays'] === 'number' ? options['offsetDays'] : 0;
  if (!(Math.abs(offset) <= TIMED_SHIFT_DAYS)) return null;
  const at = (day: LocalDate) => {
    const moved = addDays(day, offset);
    return isLocalDate(moved) ? instantAt(moved, timeOf(options), zone) : null;
  };
  if (options['yearly'] !== true) {
    const once = at(date);
    return once !== null && once > after ? once : null;
  }
  const year = Number(dateOf(after, zone).slice(0, 4));
  for (let y = year - 1; y <= year + 2; y++) {
    const next = at(inYear(date, y));
    if (next !== null && next > after) return next;
  }
  return null;
}

export function nextDue(dueAt: string, options: Record<string, unknown>, after: number): number | null {
  const due = Date.parse(dueAt);
  if (!Number.isFinite(due)) return null;
  const at = due + (typeof options['offsetMinutes'] === 'number' ? options['offsetMinutes'] : 0) * 60_000;
  return at > after ? at : null;
}

const keyOf = (workflowId: string, triggerId: string, recordId?: string) => `workflows.timed:${workflowId}:${triggerId}${recordId === undefined ? '' : `:${recordId}`}`;

async function keep(db: ClientBase, key: string, at: number | null, data: Record<string, unknown>, recordKind: string | null = null, recordId: string | null = null): Promise<void> {
  if (at === null || !(Math.abs(at) <= LAST_MS)) {
    await cancelEvents(db, key);
    return;
  }
  await scheduleEvent(db, { key, type: TIMED_EVENT, at: new Date(at), now: timedNow(), tool: TIMED_TOOL, recordKind, recordId, data: { ...data, at: new Date(at).toISOString() } });
}

interface Dated {
  id: string;
  value: string;
  zone: string;
}

export async function datesOf(db: ClientBase, place: Place, definition: Definition, trigger: Trigger, ids?: readonly string[], placeZone?: string): Promise<Dated[]> {
  const kind = trigger.kind === 'task.due' ? 'task' : 'contact';
  const named = trigger.options['field'];
  const field = trigger.kind === 'task.due' ? 'dueAt' : typeof named === 'string' ? named : '';
  const wanted =
    ids ??
    (await rows<{ id: string }>(db, 'SELECT id FROM records WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, kind])).map(
      (r) => r.id,
    );
  if (wanted.length === 0) return [];
  const own = workflowZone(definition, placeZone);
  const byContact = definition.settings.timeZone === 'contact' && kind === 'contact';
  const standard = ownKey(ownKey(KINDS, kind)?.columns, field) !== undefined;
  const out: Dated[] = [];
  for (let i = 0; i < wanted.length; i += 1000) {
    const slice = wanted.slice(i, i + 1000);
    const values = await standardValues(db, place, kind, slice, [...(standard ? [field] : []), ...(byContact ? ['timeZone', 'phone'] : [])]);
    let custom = new Map<string, unknown>();
    if (!standard) {
      const def = (await loadFields(db, place, kind)).find((d) => d.key === field && d.type === 'date');
      if (!def) return [];
      const found = await rows<{ record_id: string; value: unknown }>(
        db,
        'SELECT s.record_id, s.fields -> $4 AS value FROM record_state s JOIN records r ON r.sub_account_id = s.sub_account_id AND r.account_id = s.account_id AND r.id = s.record_id WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.record_id = ANY ($3::uuid[]) AND r.deleted_at IS NULL',
        [place.subAccountId, place.accountId, slice, def.id],
      );
      custom = new Map(found.map((f) => [f.record_id, f.value]));
    }
    for (const id of slice) {
      const row = values.get(id);
      const raw = standard ? row?.[field] : custom.get(id);
      const value = raw instanceof Date ? raw.toISOString() : typeof raw === 'string' ? raw : null;
      if (value === null || value === '') continue;
      out.push({ id, value, zone: byContact ? (contactZone({ timeZone: row?.['timeZone'], phone: row?.['phone'] }, timedNow()) ?? own) : own });
    }
  }
  return out;
}

function nextFor(trigger: Trigger, dated: Dated, after: number): number | null {
  return trigger.kind === 'task.due' ? nextDue(dated.value, trigger.options, after) : nextDated(dated.value, trigger.options, dated.zone, after);
}

export async function staleOf(db: ClientBase, place: Place, trigger: Trigger, ids?: readonly string[]): Promise<string[]> {
  const wanted =
    ids ??
    (await rows<{ id: string }>(db, "SELECT id FROM records WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'opportunity' AND deleted_at IS NULL", [place.subAccountId, place.accountId])).map((r) => r.id);
  const out: string[] = [];
  for (let i = 0; i < wanted.length; i += 1000) {
    const slice = wanted.slice(i, i + 1000);
    const live = new Set((await rows<{ id: string }>(db, 'SELECT id FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL', [place.subAccountId, place.accountId, slice])).map((r) => r.id));
    const values = await standardValues(db, place, 'opportunity', slice, ['pipelineId', 'stageId', 'status']);
    for (const id of slice) {
      const v = values.get(id);
      if (live.has(id) && v?.['status'] === 'open' && v['pipelineId'] === trigger.options['pipelineId'] && v['stageId'] === trigger.options['stageId']) out.push(id);
    }
  }
  return out;
}

function staleAt(trigger: Trigger, from: number): number {
  const days = typeof trigger.options['days'] === 'number' && trigger.options['days'] > 0 ? trigger.options['days'] : 1;
  return from + days * DAY_MS;
}

export async function replanStale(db: ClientBase, place: Place, workflowId: string, trigger: Trigger, ids: readonly string[]): Promise<void> {
  const watched = new Set(await staleOf(db, place, trigger, ids));
  const now = timedNow();
  for (const id of ids) {
    await keep(db, keyOf(workflowId, trigger.id, id), watched.has(id) ? staleAt(trigger, now) : null, { workflowId, triggerId: trigger.id, recordId: id }, 'opportunity', id);
  }
}

export async function keepTimed(db: ClientBase, place: { accountId: string; subAccountId: string | null }, workflowId: string, definition: Definition | null, placeZone?: string, zoneUnread = false): Promise<void> {
  if (place.subAccountId === null) return;
  await cancelEvents(db, `workflows.timed:${workflowId}:%`);
  if (definition === null) return;
  const here = { accountId: place.accountId, subAccountId: place.subAccountId };
  const now = timedNow();
  const atOnce = zoneUnread && readsPlaceZone(definition);
  for (const trigger of definition.triggers) {
    if (trigger.kind === 'schedule') {
      await keep(db, keyOf(workflowId, trigger.id), atOnce ? now : nextScheduled(trigger.options, workflowZone(definition, placeZone), now), { workflowId, triggerId: trigger.id });
    } else if (trigger.kind === 'record.date' || trigger.kind === 'task.due') {
      for (const dated of await datesOf(db, here, definition, trigger, undefined, placeZone)) {
        await keep(db, keyOf(workflowId, trigger.id, dated.id), atOnce && trigger.kind === 'record.date' ? now : nextFor(trigger, dated, now), { workflowId, triggerId: trigger.id, recordId: dated.id }, trigger.kind === 'task.due' ? 'task' : 'contact', dated.id);
      }
    } else if (trigger.kind === 'opportunity.stale') {
      for (const id of await staleOf(db, here, trigger)) await keep(db, keyOf(workflowId, trigger.id, id), staleAt(trigger, now), { workflowId, triggerId: trigger.id, recordId: id }, 'opportunity', id);
    }
  }
}

export async function replanInZone(db: ClientBase, place: Place, workflowId: string, definition: Definition, placeZone?: string): Promise<void> {
  const own: string = definition.settings.timeZone;
  if (own !== 'contact' && own !== 'sub-account' && isTimeZone(own)) return;
  const now = timedNow();
  const move = async (key: string, at: number | null, data: Record<string, unknown>, recordKind?: string, recordId?: string) => {
    if ((await cancelEvents(db, key)) > 0) await keep(db, key, at, data, recordKind ?? null, recordId ?? null);
  };
  for (const trigger of definition.triggers) {
    if (trigger.kind === 'schedule') await move(keyOf(workflowId, trigger.id), nextScheduled(trigger.options, workflowZone(definition, placeZone), now), { workflowId, triggerId: trigger.id });
    else if (trigger.kind === 'record.date' && (own === 'sub-account' || own === 'contact')) {
      for (const dated of await datesOf(db, place, definition, trigger, undefined, placeZone)) {
        await move(keyOf(workflowId, trigger.id, dated.id), nextFor(trigger, dated, now), { workflowId, triggerId: trigger.id, recordId: dated.id }, 'contact', dated.id);
      }
    }
  }
}

export async function replanDates(db: ClientBase, place: Place, workflowId: string, definition: Definition, trigger: Trigger, ids: readonly string[], placeZone?: string): Promise<void> {
  const dated = new Map((await datesOf(db, place, definition, trigger, ids, placeZone)).map((d) => [d.id, d]));
  const now = timedNow();
  for (const id of ids) {
    const d = dated.get(id);
    await keep(db, keyOf(workflowId, trigger.id, id), d ? nextFor(trigger, d, now) : null, { workflowId, triggerId: trigger.id, recordId: id }, trigger.kind === 'task.due' ? 'task' : 'contact', id);
  }
}

export function stillAt(trigger: Trigger, dated: Dated, at: number): boolean {
  const next = nextFor(trigger, dated, at - 60_000);
  return next !== null && Math.abs(next - at) <= 60_000;
}

export function nextAfter(trigger: Trigger, definition: Definition, dated: Dated | null, at: number, placeZone?: string): number | null {
  if (trigger.kind === 'schedule') return trigger.options['every'] === 'once' ? null : nextScheduled(trigger.options, workflowZone(definition, placeZone), at + 1_000);
  if (dated === null || trigger.kind === 'task.due' || trigger.options['yearly'] !== true) return null;
  return nextDated(dated.value, trigger.options, dated.zone, at + DAY_MS);
}

export { keep as keepTimedEvent, keyOf as timedKey };
