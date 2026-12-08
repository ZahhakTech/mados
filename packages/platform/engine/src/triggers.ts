// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readEvents, type OutboxEvent } from '@mados/outbox';
import { newId, type TenantContext } from '@mados/shared';
import type { Runtime, ToolErrorBody } from '@mados/tools';
import type pg from 'pg';
import * as z from 'zod';
import { checkout } from './checkout.ts';
import { PARKED, frozenAmong, frozenWhy, thaw } from './frozen.ts';

export const TRIGGERS: TenantContext['principal'] = { kind: 'system', id: 'triggers' };

export const DUE_EVENTS: TenantContext['principal'] = { kind: 'system', id: 'due-events' };

export const EVENTS: TenantContext['principal'] = { kind: 'system', id: 'events' };

export const RECORDS_CHANGED = 'records.changed';

export const HOOK_EVENT = 'workflows.inbound-webhook.received';
export const HOOK_TOOL = 'workflows.inbound-webhooks.enrol';

export const IMPORT_EVENTS: readonly string[] = ['platform.import.started', 'platform.import.continued'];
export const IMPORT_TOOL = 'imports.run';

function hookWorkflow(event: Pick<TriggerEvent, 'type' | 'data'>): string | null {
  if (event.type !== HOOK_EVENT) return null;
  const hook = event.data['hook'];
  const id = hook !== null && typeof hook === 'object' ? (hook as Record<string, unknown>)['workflowId'] : undefined;
  return typeof id === 'string' ? id : null;
}

export const TRIGGER_TOOL = 'workflows.triggers.fire';

export interface TriggerEvent {
  eventId: string;
  type: string;
  recordKind: string | null;
  recordId: string | null;
  data: Record<string, unknown>;
  activityId: string | null;
  occurredAt: string;
}

export const DueEvent = z.object({
  eventId: z.uuid(),
  type: z.string().min(1),
  recordKind: z.string().nullable(),
  recordId: z.uuid().nullable(),
  data: z.record(z.string(), z.unknown()),
  activityId: z.uuid().nullable(),
  occurredAt: z.string(),
  missed: z.boolean().optional(),
});

interface Placed extends TriggerEvent {
  accountId: string;
  subAccountId: string;
}

export function triggerEvents(events: readonly OutboxEvent[]): Placed[] {
  const out: Placed[] = [];
  for (const event of events) {
    if (event.subAccountId === null) continue;
    const base = { eventId: event.eventId, accountId: event.accountId, subAccountId: event.subAccountId, activityId: event.activityId, occurredAt: new Date(event.createdAt).toISOString() };
    if (event.kind === 'business') out.push({ ...base, type: event.type, recordKind: event.recordKind, recordId: event.recordId, data: event.data });
    else if (!event.tombstone) out.push({ ...base, type: RECORDS_CHANGED, recordKind: event.recordKind, recordId: event.recordId, data: { version: event.version } });
  }
  return out;
}

async function listenedTo(system: pg.Pool, events: readonly Placed[]): Promise<Placed[]> {
  if (events.length === 0) return [];
  const { rows } = await system.query<{ n: number }>(
    `SELECT t.n::int AS n FROM unnest($1::uuid[], $2::uuid[], $3::text[]) WITH ORDINALITY AS t(sub, account, type, n)
      WHERE EXISTS (SELECT 1 FROM engine.workflow_version v
                     WHERE v.retired_at IS NULL AND v.trigger_events IS NOT NULL AND v.account_id = t.account
                       AND t.type = ANY (v.trigger_events)
                       AND (v.sub_account_id = t.sub
                            OR (v.sub_account_id IS NULL AND engine.publisher_reaches(v.account_id, v.publisher_user_id, t.sub))))
         OR EXISTS (SELECT 1 FROM engine.trigger_listener l WHERE l.sub_account_id = t.sub AND l.account_id = t.account AND t.type = ANY (l.types))`,
    [events.map((e) => e.subAccountId), events.map((e) => e.accountId), events.map((e) => e.type)],
  );
  const keep = new Set(rows.map((row) => row.n - 1));
  return events.filter((_, n) => keep.has(n));
}

const HAND_CONCURRENCY = 8;

async function perSubAccount(events: readonly Placed[], handle: (event: Placed) => Promise<void>): Promise<void> {
  const groups = new Map<string, Placed[]>();
  for (const event of events) {
    const group = groups.get(event.subAccountId);
    if (group) group.push(event);
    else groups.set(event.subAccountId, [event]);
  }
  const queue = [...groups.values()];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(HAND_CONCURRENCY, queue.length) }, async () => {
      for (let i = next++; i < queue.length; i = next++) for (const event of queue[i] ?? []) await handle(event);
    }),
  );
}

export const GIVE_UP_TRIES = 10;
export const GIVE_UP_MS = 5 * 60_000;

const PLATFORM_DUE_LOOK = 10_000;

type Due = Omit<Placed, 'subAccountId'> & { subAccountId: string | null; key: string; tool: string | null; missed: boolean };

type Handed = 'taken' | 'refused' | 'failed';

type Handable = Omit<Placed, 'subAccountId'> & { subAccountId: string | null; missed?: boolean };

export interface TriggerRunner {
  fire(events: readonly OutboxEvent[], retried?: readonly string[]): Promise<number>;
  raiseDue(limit?: number): Promise<number>;
  redeliver(claimed?: (eventIds: readonly string[]) => void): Promise<number>;
}

export function createTriggerRunner(options: {
  system: pg.Pool;
  runtime: Runtime;
  tool: string;
  registered: (name: string) => boolean;
  settling: () => readonly string[];
  eventTools?: (type: string) => readonly string[];
  workflowVersion?: (accountId: string, subAccountId: string | null, workflowId: string) => Promise<number>;
  now?: () => number;
  log: (entry: Record<string, unknown>) => void;
}): TriggerRunner {
  const { system, runtime, tool, log } = options;
  const now = options.now ?? Date.now;
  const lastError = new Map<string, { tool: string; error: ToolErrorBody }>();
  const failing = new Map<string, { tries: number; first: number }>();

  async function handed(name: string, event: Handable, operationId: string, principal = TRIGGERS, frozenKept = false): Promise<Handed> {
    const { accountId, subAccountId } = event;
    const missed = event.missed === true ? { missed: true } : {};
    const input =
      principal === EVENTS || principal.kind === 'import'
        ? { eventId: event.eventId, type: event.type, recordKind: event.recordKind, recordId: event.recordId, ...missed }
        : { eventId: event.eventId, type: event.type, recordKind: event.recordKind, recordId: event.recordId, data: event.data, activityId: event.activityId, occurredAt: event.occurredAt, ...missed };
    const permissionVersion = principal.kind === 'workflow' && options.workflowVersion ? await options.workflowVersion(accountId, subAccountId, principal.id) : 1;
    const result = await runtime.run(name, input, {
      tenant: { accountId, subAccountId, principal, permissionVersion },
      surface: 'workflow',
      operationId,
    });
    if (result.ok) {
      if (principal === DUE_EVENTS && result.operation !== null && result.operation.entryId === undefined && !result.operation.replayed) {
        log({ ev: 'due_kept', tool: name, eventId: event.eventId, type: event.type, recordKind: event.recordKind, recordId: event.recordId });
      }
      return 'taken';
    }
    const refused = result.error.code === 'not_found' || result.error.code === 'invalid_input' || result.error.code === 'forbidden';
    const frozen = refused ? await frozenWhy(system, { sub_account_id: subAccountId, account_id: accountId }) : null;
    if (frozen !== null && frozenKept) return 'failed';
    if (frozen !== null) {
      log({ ev: 'trigger_frozen_kept', tool: name, eventId: event.eventId, type: event.type, frozen });
      return 'refused';
    }
    log({ ev: result.error.code === 'operation_in_progress' ? 'trigger_retry' : 'trigger_error', tool: name, eventId: event.eventId, type: event.type, error: result.error });
    const later = result.error.code === 'operation_in_progress' || result.error.code === 'quota_exceeded' || result.error.retryAfterSeconds !== undefined || result.error.waitsFor !== undefined;
    if (!refused && !later) lastError.set(event.eventId, { tool: name, error: result.error });
    return refused && !(later && principal !== DUE_EVENTS) ? 'refused' : 'failed';
  }

  const handTo = async (name: string, event: Handable, operationId: string, principal = TRIGGERS): Promise<boolean> => (await handed(name, event, operationId, principal)) !== 'failed';

  const hand = (event: Placed): Promise<boolean> => {
    const workflowId = hookWorkflow(event);
    if (workflowId === null) return handTo(tool, event, `trigger.${event.eventId}`);
    if (!options.registered(HOOK_TOOL)) return Promise.resolve(false);
    return handTo(HOOK_TOOL, event, `trigger.${event.eventId}`, { kind: 'workflow', id: workflowId });
  };

  async function fireAll(events: readonly Placed[]): Promise<{ taken: number; failed: Placed[] }> {
    if (!options.registered(tool)) return { taken: 0, failed: [] };
    const listened = await listenedTo(system, events);
    let taken = 0;
    const failed: Placed[] = [];
    await perSubAccount(listened, async (event) => {
      if (await hand(event)) taken++;
      else failed.push(event);
    });
    return { taken, failed };
  }

  async function onEvents(events: readonly Placed[]): Promise<Placed[]> {
    const failed: Placed[] = [];
    await perSubAccount(
      events.filter((event) => event.type !== RECORDS_CHANGED && (options.eventTools?.(event.type) ?? []).length > 0),
      async (event) => {
        for (const name of options.eventTools?.(event.type) ?? []) {
          if (!(await handTo(name, event, `on.${name}.${event.eventId}`, EVENTS)) && !failed.includes(event)) failed.push(event);
        }
      },
    );
    return failed;
  }

  async function imports(events: readonly Placed[]): Promise<Placed[]> {
    const failed: Placed[] = [];
    for (const event of events) {
      if (!IMPORT_EVENTS.includes(event.type) || event.recordKind !== 'import' || event.recordId === null) continue;
      if (!options.registered(IMPORT_TOOL) || !(await handTo(IMPORT_TOOL, event, `import.${event.eventId}`, { kind: 'import', id: event.recordId }))) failed.push(event);
    }
    return failed;
  }

  async function giveUp(failed: readonly Placed[]): Promise<Placed[]> {
    const at = now();
    const given: { event: Placed; tries: number; first: number; tool: string; error: ToolErrorBody }[] = [];
    for (const event of failed) {
      const last = lastError.get(event.eventId);
      if (last === undefined) continue;
      const seen = failing.get(event.eventId) ?? { tries: 0, first: at };
      seen.tries++;
      failing.set(event.eventId, seen);
      if (seen.tries >= GIVE_UP_TRIES && at - seen.first >= GIVE_UP_MS) given.push({ event, ...seen, ...last });
    }
    if (given.length === 0) return [...failed];
    await system.query(
      `INSERT INTO engine.failed_event (sub_account_id, account_id, event_id, type, tool, tries, error, first_failed_at)
       SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::integer[], $7::jsonb[], $8::timestamptz[])
       ON CONFLICT (sub_account_id, account_id, event_id) DO UPDATE SET tries = excluded.tries, error = excluded.error, given_up_at = now()`,
      [
        given.map((g) => g.event.subAccountId),
        given.map((g) => g.event.accountId),
        given.map((g) => g.event.eventId),
        given.map((g) => g.event.type),
        given.map((g) => g.tool),
        given.map((g) => g.tries),
        given.map((g) => JSON.stringify({ code: g.error.code, message: g.error.message })),
        given.map((g) => new Date(g.first).toISOString()),
      ],
    );
    for (const g of given) log({ ev: 'trigger_given_up_error', tool: g.tool, eventId: g.event.eventId, type: g.event.type, tries: g.tries, error: g.error });
    return failed.filter((event) => !given.some((g) => g.event === event));
  }

  return {
    async fire(events, retried = []) {
      const all = triggerEvents(events);
      const frozen = await frozenAmong(system, all.map((event) => ({ sub_account_id: event.subAccountId, account_id: event.accountId })));
      const placed = frozen.size === 0 ? all : all.filter((event) => !frozen.has(event.subAccountId));
      for (const event of placed) lastError.delete(event.eventId);
      const { taken, failed } = await fireAll(placed);
      for (const item of (await onEvents(placed)).filter((event) => !failed.includes(event))) failed.push(item);
      for (const item of (await imports(placed)).filter((event) => !failed.includes(event))) failed.push(item);
      const left = await giveUp(failed);
      if (left.length > 0 || retried.length > 0) {
        await system.query(
          `WITH done AS (DELETE FROM engine.event_retry WHERE event_id = ANY ($1::uuid[]) AND NOT (event_id = ANY ($2::uuid[])))
           INSERT INTO engine.event_retry (event_id, tries, first_failed_at, run_at)
           SELECT id, (id = ANY ($4::uuid[]))::int, $3::timestamptz, $3::timestamptz FROM unnest($2::uuid[]) AS id
           ON CONFLICT (event_id) DO UPDATE SET tries = event_retry.tries + excluded.tries,
             first_failed_at = CASE WHEN event_retry.tries = 0 AND excluded.tries = 1 THEN $3::timestamptz ELSE event_retry.first_failed_at END,
             run_at = $3::timestamptz + make_interval(secs => least(30, greatest(1, extract(epoch FROM $3::timestamptz - event_retry.first_failed_at))))`,
          [retried, left.map((event) => event.eventId), new Date(now()).toISOString(), left.filter((event) => lastError.has(event.eventId)).map((event) => event.eventId)],
        );
      }
      for (const id of [...all.map((event) => event.eventId), ...retried]) {
        failing.delete(id);
        lastError.delete(id);
      }
      return taken;
    },

    async redeliver(claimed) {
      const { rows } = await system.query<{ id: string; tries: number; first: Date }>(
        `UPDATE engine.event_retry SET run_at = $1::timestamptz + interval '5 minutes'
          WHERE run_at <= $1 AND event_id IN (
            SELECT event_id FROM (SELECT r.event_id, r.run_at, row_number() OVER (PARTITION BY o.sub_account_id ORDER BY r.run_at) AS n
                                    FROM engine.event_retry r LEFT JOIN outbox_events o ON o.event_id = r.event_id WHERE r.run_at <= $1) due
             WHERE n <= 100 ORDER BY run_at LIMIT 1000)
          RETURNING event_id::text AS id, tries, first_failed_at AS first`,
        [new Date(now()).toISOString()],
      );
      if (rows.length === 0) return 0;
      for (const row of rows) if (row.tries > 0) failing.set(row.id, { tries: row.tries, first: row.first.getTime() });
      claimed?.(rows.map((row) => row.id));
      await this.fire(await readEvents(system, rows.map((row) => row.id)), rows.map((row) => row.id));
      return rows.length;
    },

    async raiseDue(limit = 500) {
      const back = await thaw(system);
      await system.query('SELECT engine.raise_platform_due($1::integer)', [PLATFORM_DUE_LOOK]);
      const { client, done } = await checkout(system);
      let due: Due[];
      try {
        await client.query('BEGIN');
        const { rows } = await client.query<{
          sub_account_id: string | null;
          account_id: string;
          key: string;
          type: string;
          record_kind: string | null;
          record_id: string | null;
          data: Record<string, unknown>;
          run_at: Date;
          event_id: string | null;
          tool: string | null;
          missed: boolean;
          platform: boolean;
        }>(
          `SELECT s.sub_account_id, s.account_id, s.key, s.type, s.record_kind, s.record_id, s.data, s.run_at, s.event_id::text, s.tool,
                  s.missed_at IS NOT DISTINCT FROM s.run_at AS missed,
                  EXISTS (SELECT 1 FROM engine.platform_tools pt WHERE pt.tool = s.tool) AS platform
             FROM engine.scheduled_event s WHERE s.run_at <= now() ORDER BY s.run_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
          [limit],
        );
        const settling = options.settling();
        const goesAnyway = (r: { platform: boolean; tool: string | null }) => r.platform || (r.tool !== null && settling.includes(r.tool));
        const frozen = await frozenAmong(client, rows.filter((r) => !goesAnyway(r)));
        if (frozen.size > 0) {
          await client.query(
            `UPDATE engine.scheduled_event s SET missed_at = s.run_at, run_at = '${PARKED}', event_id = NULL
              WHERE s.sub_account_id = ANY ($1::uuid[]) AND s.run_at <= now()
                AND NOT EXISTS (SELECT 1 FROM engine.platform_tools pt WHERE pt.tool = s.tool)
                AND NOT (s.tool IS NOT NULL AND s.tool = ANY ($2::text[]))`,
            [[...frozen.keys()], [...settling]],
          );
        }
        const ready = rows.filter((r) => (goesAnyway(r) || r.sub_account_id === null || !frozen.has(r.sub_account_id)) && options.registered(r.tool ?? tool));
        const fresh = ready.filter((r) => r.event_id === null).map((r) => ({ ...r, event_id: newId() }));
        if (fresh.length) {
          await client.query(
            `UPDATE engine.scheduled_event s SET event_id = x.id, attempts = s.attempts + 1
               FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::uuid[]) AS x(sub, account, key, id)
              WHERE s.sub_account_id IS NOT DISTINCT FROM x.sub AND s.account_id = x.account AND s.key = x.key`,
            [fresh.map((r) => r.sub_account_id), fresh.map((r) => r.account_id), fresh.map((r) => r.key), fresh.map((r) => r.event_id)],
          );
        }
        await client.query('COMMIT');
        const ids = new Map(fresh.map((r) => [`${r.sub_account_id ?? ''}/${r.key}`, r.event_id]));
        due = ready.map((r) => ({
          key: r.key,
          tool: r.tool,
          eventId: r.event_id ?? ids.get(`${r.sub_account_id ?? ''}/${r.key}`) ?? newId(),
          accountId: r.account_id,
          subAccountId: r.sub_account_id,
          type: r.type,
          recordKind: r.record_kind,
          recordId: r.record_id,
          data: r.data,
          activityId: null,
          occurredAt: new Date(r.run_at).toISOString(),
          missed: r.missed,
        }));
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        done();
      }
      if (due.length === 0) return back;
      const forWorkflows = due.filter((d): d is Due & Placed => d.tool === null && d.subAccountId !== null);
      const { failed } = await fireAll(forWorkflows.filter((d) => !d.missed));
      for (const item of (await onEvents(forWorkflows)).filter((d) => !failed.includes(d))) failed.push(item);
      for (const d of due) {
        if (d.tool !== null && (await handed(d.tool, d, `due.${d.eventId}`, DUE_EVENTS, true)) === 'failed') failed.push(d as Due & Placed);
      }
      for (const d of due) lastError.delete(d.eventId);
      const gone = due.filter((d) => !failed.includes(d as Due & Placed));
      if (gone.length) {
        await system.query(
          `DELETE FROM engine.scheduled_event s USING unnest($1::uuid[], $2::uuid[], $3::text[], $4::uuid[]) AS x(sub, account, key, id)
            WHERE s.sub_account_id IS NOT DISTINCT FROM x.sub AND s.account_id = x.account AND s.key = x.key AND s.event_id = x.id`,
          [gone.map((d) => d.subAccountId), gone.map((d) => d.accountId), gone.map((d) => d.key), gone.map((d) => d.eventId)],
        );
      }
      if (failed.length) {
        await system.query(
          `UPDATE engine.scheduled_event s
              SET run_at = now() + make_interval(secs => least(300, 5 * s.attempts)), attempts = s.attempts + 1,
                  missed_at = CASE WHEN s.missed_at = s.run_at THEN now() + make_interval(secs => least(300, 5 * s.attempts)) ELSE s.missed_at END
             FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::uuid[]) AS x(sub, account, key, id)
            WHERE s.sub_account_id IS NOT DISTINCT FROM x.sub AND s.account_id = x.account AND s.key = x.key AND s.event_id = x.id`,
          [failed.map((d) => d.subAccountId), failed.map((d) => d.accountId), failed.map((d) => (d as Due).key), failed.map((d) => d.eventId)],
        );
      }
      return due.length + back;
    },
  };
}
