// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, MOVED_SINCE, derivedId, filterEnv, findRecords, loadSmartList, queryRecords, standardValues, takeAgain, takeRecords, workflowSees, type Filter, type Place } from '@mados/record-core';
import { EventJobInput, ToolError, fixPage, kept, type RecordVisibility, type ToolContext } from '@mados/tools';
import { isTimeZone } from '@mados/shared/local-time';
import * as z from 'zod';
import { Definition, Id, Key } from '../schemas.ts';
import { dbOf } from '../store.ts';
import { TIMED_KINDS, TIMED_TOOL, ZONE_READ, datesOf, keepTimedEvent, nextAfter, nextScheduled, placeZoneOf, replanDates, replanInZone, staleOf, stillAt, timedKey, timedNow, workflowZone } from '../timed.ts';
import { MODULE, workflowTool } from './common.ts';
import { enrolOne, workflowSight, type Listener } from './running.ts';

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It acts on Enrollments, which are never copied.' } as const;

const ALL: RecordVisibility = { viewerId: null, onlyAssigned: false, hiddenFields: [] };

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

export const ZONE_CHANGED = 'clients.time-zone.changed';
const CLIENT_READ = 'clients.get';

const LEEWAY_MS = 60_000;

function listGone(context: ToolContext, workflowId: string, name: string): void {
  context.activity.event({
    type: 'workflows.schedule.list-missing',
    schemaVersion: 1,
    data: {
      workflowId,
      attention: {
        key: `workflow-schedule-list:${workflowId}`,
        kind: 'workflow-schedule-list',
        title: `${name}: its schedule's smart list is missing`,
        detail: `The smart list ${name} starts on its schedule was deleted, so nobody is enrolled. Choose another smart list and publish ${name} again.`,
        about: { kind: 'workflow', id: workflowId },
        fix: { label: `Edit ${name}`, tool: 'workflows.update', input: { id: workflowId }, url: fixPage(context.tenant.subAccountId, `automation/workflows/${workflowId}`) },
        right: { module: MODULE, action: 'edit' },
      },
    },
  });
}

async function listIds(context: ToolContext, place: Place, kind: string, filter: Filter | null): Promise<string[]> {
  const db = dbOf(context);
  const env = await filterEnv(db, place, kind, ALL);
  const out: string[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await queryRecords(db, env, ALL, { filter, limit: 1000, offset });
    for (const entry of page.ids) out.push(entry);
    if (page.ids.length < 1000) break;
  }
  return out;
}

export function timedTools() {
  const fire = workflowTool({
    name: TIMED_TOOL,
    title: 'Start a workflow on its schedule or a date',
    description:
      "Starts a workflow whose schedule or date trigger came due: a schedule enrols every Record of its smart list the workflow sees, a date its Record while the date still holds; then keeps the next start. The engine hands it each due event; only the platform calls it.",
    input: DueEvent,
    output: z.object({ enrolled: z.array(z.object({ workflowId: Id, triggerId: Key, recordId: Id, enrollmentId: Id })) }),
    tables: ['workflow_enrollments'],
    actionClass: 'compensatable',
    undo: { none: 'An Enrollment a trigger started is ended with workflows.enrollments.remove.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    platformCalls: [ZONE_READ],
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: 'workflows.timed.due', recordKind: null, recordId: null, data: { workflowId: EXAMPLE_ID, triggerId: 'schedule' }, activityId: null, occurredAt: '2026-11-06T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      if (!(await takeDue(db, input.eventId))) return kept(context, { enrolled: [] });
      const sub = context.tenant.subAccountId;
      const workflowId = str(input.data['workflowId']);
      const triggerId = str(input.data['triggerId']);
      const at = Date.parse(str(input.data['at']) ?? input.occurredAt);
      if (sub === null || workflowId === null || triggerId === null || !Number.isFinite(at)) return kept(context, { enrolled: [] });
      const place = { subAccountId: sub, accountId: context.tenant.accountId };
      const { rows } = await db.query<Listener & { name: string; status: string }>(
        `SELECT w.id, w.name, w.status, w.live_version, v.definition FROM workflows w
           JOIN workflow_versions v ON v.account_id = w.account_id AND v.workflow_id = w.id AND v.number = w.live_version
          WHERE w.account_id = $1 AND w.sub_account_id = $2 AND w.id = $3 AND w.status IN ('published', 'paused') AND w.deleted_at IS NULL`,
        [place.accountId, sub, workflowId],
      );
      const row = rows[0];
      if (!row) return kept(context, { enrolled: [] });
      const definition = Definition.parse(row.definition);
      const trigger = definition.triggers.find((t) => t.id === triggerId && (TIMED_KINDS as readonly string[]).includes(t.kind));
      if (!trigger) return kept(context, { enrolled: [] });
      const live = row.status === 'published';
      const placeZone = await placeZoneOf(context);
      const came = at <= timedNow() + LEEWAY_MS;
      const sees = await workflowSees(db, place.accountId, row.id);
      const enrolled: { workflowId: string; triggerId: string; recordId: string; enrollmentId: string }[] = [];
      const sight = workflowSight(context, place, row.id);
      const taken = async (ids: readonly string[]) => {
        if (live) await takeRecords(db, place, ids);
        return findRecords(db, place, ids);
      };
      const enrol = async (
        record: { id: string; kind: string; ownerId: string | null; followerIds: readonly string[]; deletedAt: string | null },
        facts: Record<string, unknown>,
        values?: Readonly<Record<string, readonly string[]>>,
      ) => {
        if (!live || record.deletedAt !== null || !sees(record)) return;
        const shown = await sight.seen({ kind: trigger.kind, recordKind: record.kind, recordId: record.id, facts, ...(values === undefined ? {} : { values }) });
        const eventId = trigger.kind === 'schedule' ? derivedId('workflows.schedule', row.id, trigger.id, new Date(at).toISOString(), record.id) : input.eventId;
        const made = await enrolOne(context, row, definition, trigger, { id: record.id, kind: record.kind }, { ...shown.facts, eventId, at: new Date(at).toISOString() }, eventId, shown.needs);
        if (made) enrolled.push({ workflowId: row.id, triggerId: trigger.id, recordId: record.id, enrollmentId: made.id });
      };

      if (trigger.kind === 'schedule') {
        const next = nextScheduled(trigger.options, workflowZone(definition, placeZone), at - LEEWAY_MS);
        if (input.missed === true || !came || next === null || Math.abs(next - at) > LEEWAY_MS) {
          await keepTimedEvent(db, timedKey(row.id, trigger.id), nextScheduled(trigger.options, workflowZone(definition, placeZone), timedNow()), { workflowId: row.id, triggerId: trigger.id });
          return kept(context, { enrolled: [] });
        }
        const listId = str(trigger.options['smartListId']);
        const list = live && listId !== null ? await loadSmartList(db, place, listId) : null;
        if (live && (!list || list.deletedAt !== null)) listGone(context, row.id, row.name);
        else if (list) {
          const records = await takeAgain(db, `The workflow's smart list kept changing as its scheduled start read it. It starts again shortly.`, async () => {
            const ids = await listIds(context, place, list.kind, list.filter);
            const found = await taken(ids);
            if (![...found.values()].some((record) => record.deletedAt !== null)) return found;
            const now = await listIds(context, place, list.kind, list.filter);
            return now.some((id) => !found.has(id)) ? MOVED_SINCE : found;
          });
          for (const record of records.values()) await enrol(record, { runAt: new Date(at).toISOString() });
        }
        await keepTimedEvent(db, timedKey(row.id, trigger.id), nextAfter(trigger, definition, null, at, placeZone), { workflowId: row.id, triggerId: trigger.id });
        return context.activity.recorded ? { enrolled } : kept(context, { enrolled });
      }

      const recordId = str(input.data['recordId']);
      if (recordId === null) return kept(context, { enrolled: [] });
      if (trigger.kind === 'opportunity.stale') {
        const key = timedKey(row.id, trigger.id, recordId);
        if (!came) {
          await keepTimedEvent(db, key, at, { workflowId: row.id, triggerId: trigger.id, recordId }, 'opportunity', recordId);
          return kept(context, { enrolled: [] });
        }
        if ((await staleOf(db, place, trigger, [recordId])).length === 1) {
          const record = (await taken([recordId])).get(recordId);
          if (record) await enrol(record, { opportunityId: recordId, pipelineId: trigger.options['pipelineId'] ?? null, stageId: trigger.options['stageId'] ?? null, days: trigger.options['days'] ?? null });
        }
        return enrolled.length === 0 ? kept(context, { enrolled }) : { enrolled };
      }
      const dated = (await datesOf(db, place, definition, trigger, [recordId], placeZone))[0] ?? null;
      const key = timedKey(row.id, trigger.id, recordId);
      const recordKind = trigger.kind === 'task.due' ? 'task' : 'contact';
      if (dated !== null && (!stillAt(trigger, dated, at) || !came)) {
        await replanDates(db, place, row.id, definition, trigger, [recordId], placeZone);
        return kept(context, { enrolled: [] });
      }
      if (dated !== null && stillAt(trigger, dated, at)) {
        const record = (await taken([recordId])).get(recordId);
        if (record) {
          const field = trigger.options['field'];
          const facts: Record<string, unknown> =
            trigger.kind === 'task.due'
              ? { taskId: recordId, dueAt: dated.value, title: (await standardValues(db, place, 'task', [recordId], ['title'])).get(recordId)?.['title'] ?? null }
              : { field: field ?? null, date: dated.value };
          const values: Readonly<Record<string, readonly string[]>> | undefined =
            trigger.kind === 'task.due' ? { dueAt: ['dueAt'], title: ['title'] } : typeof field === 'string' ? { date: [field] } : undefined;
          await enrol(record, facts, values);
        }
        await keepTimedEvent(db, key, nextAfter(trigger, definition, dated, at, placeZone), { workflowId: row.id, triggerId: trigger.id, recordId }, recordKind, recordId);
      }
      return enrolled.length === 0 ? kept(context, { enrolled }) : { enrolled };
    },
  });
  const zoneChanged = workflowTool({
    name: 'workflows.timed.zone-changed',
    title: "Plan schedules again in the Sub-account's new time zone",
    description:
      "For the platform's event relay only, once a Sub-account's time zone changes: plans again, in its zone as it is now, the next start of each schedule of its live workflows that keep no zone of their own, of each date trigger on the Sub-account's time, and of each date trigger on the Contact's time for a Contact who keeps no zone of her own and whose phone number implies none.",
    input: EventJobInput,
    output: z.object({ workflows: z.number().int() }),
    tables: ['engine.scheduled_event'],
    actionClass: 'compensatable',
    undo: { none: 'The next starts follow the zone again when it changes again.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    onEvents: [ZONE_CHANGED],
    platformCalls: [CLIENT_READ],
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: ZONE_CHANGED, recordKind: 'client', recordId: EXAMPLE_ID }],
    handler: async (_input, context) => {
      const sub = context.tenant.subAccountId;
      if (sub === null) return kept(context, { workflows: 0 });
      const db = dbOf(context);
      const place = { subAccountId: sub, accountId: context.tenant.accountId };
      const { rows } = await db.query<Listener>(
        `SELECT w.id, w.live_version, v.definition FROM workflows w
           JOIN workflow_versions v ON v.account_id = w.account_id AND v.workflow_id = w.id AND v.number = w.live_version
          WHERE w.account_id = $1 AND w.sub_account_id = $2 AND w.status IN ('published', 'paused') AND w.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v.definition -> 'triggers', '[]')) t WHERE t ->> 'kind' IN ('schedule', 'record.date'))`,
        [place.accountId, sub],
      );
      if (rows.length === 0) return kept(context, { workflows: 0 });
      const read = await context.tools.call(CLIENT_READ, { id: sub });
      if (!read.ok && read.error.code !== 'unknown_tool') throw new ToolError(read.error);
      const zone = read.ok ? (read.data as { timeZone?: unknown }).timeZone : undefined;
      if (typeof zone !== 'string' || !isTimeZone(zone)) return kept(context, { workflows: 0 });
      const placeZone = zone;
      for (const row of rows) await replanInZone(db, place, row.id, Definition.parse(row.definition), placeZone);
      return kept(context, { workflows: rows.length });
    },
  });
  return [fire, zoneChanged];
}
