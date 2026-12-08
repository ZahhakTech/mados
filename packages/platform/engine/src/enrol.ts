// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { OutboxEvent } from '@mados/outbox';
import { uuidv7Time } from '@mados/outbox';
import { isUuidV7, newId } from '@mados/shared';
import type pg from 'pg';
import { checkout } from './checkout.ts';
import { STATE } from './codes.ts';
import { addDemand, takeTags, type TagDemand } from './fairness.ts';

interface LiveVersion {
  id: string;
  workflow_id: string;
  sub_account_id: string;
  account_id: string;
  trigger_event: string;
  start: number;
}

interface Candidate {
  day: string;
  subAccountId: string;
  accountId: string;
  eventId: string;
  type: string;
  workflowId: string;
  enrollmentId: string;
  versionId: string;
  recordId: string | null;
  start: number;
}

export function eventDay(eventId: string, fallback: Date): string {
  const ms = isUuidV7(eventId) ? uuidv7Time(eventId) : fallback.getTime();
  return new Date(ms).toISOString().slice(0, 10);
}

export async function enrolEvents(system: pg.Pool, events: readonly OutboxEvent[], v = 0): Promise<number> {
  const business = events.filter(
    (event): event is Extract<OutboxEvent, { kind: 'business' }> & { subAccountId: string } =>
      event.kind === 'business' && event.subAccountId !== null,
  );
  if (business.length === 0) return 0;

  const { rows: versions } = await system.query<LiveVersion>(
    `WITH t AS MATERIALIZED (SELECT DISTINCT * FROM unnest($1::uuid[], $2::uuid[], $3::text[]) AS t(sub, account, type))
     SELECT v.id, v.workflow_id, t.sub AS sub_account_id, v.account_id, v.trigger_event, engine.start_step(v.definition) AS start
       FROM t JOIN engine.workflow_version v
         ON v.sub_account_id = t.sub AND v.trigger_event = t.type AND v.retired_at IS NULL AND v.account_id = t.account
     UNION ALL
     SELECT v.id, v.workflow_id, t.sub, v.account_id, v.trigger_event, engine.start_step(v.definition)
       FROM t JOIN engine.workflow_version v
         ON v.sub_account_id IS NULL AND v.account_id = t.account AND v.trigger_event = t.type AND v.retired_at IS NULL
      WHERE engine.publisher_reaches(v.account_id, v.publisher_user_id, t.sub)`,
    [business.map((event) => event.subAccountId), business.map((event) => event.accountId), business.map((event) => event.type)],
  );
  if (versions.length === 0) return 0;

  const candidates: Candidate[] = [];
  for (const event of business) {
    for (const version of versions) {
      if (version.sub_account_id !== event.subAccountId || version.account_id !== event.accountId || version.trigger_event !== event.type) continue;
      const start = version.start;
      candidates.push({
        day: eventDay(event.eventId, event.createdAt),
        subAccountId: event.subAccountId,
        accountId: event.accountId,
        eventId: event.eventId,
        type: event.type,
        workflowId: version.workflow_id,
        enrollmentId: newId(),
        versionId: version.id,
        recordId: event.recordId,
        start,
      });
    }
  }
  if (candidates.length === 0) return 0;

  const { client, done } = await checkout(system);
  try {
    await client.query('BEGIN');
    const { rows: keys } = await client.query<{ enrollment_id: string }>(
      `INSERT INTO engine.enrollment_key (day, sub_account_id, account_id, event_id, workflow_id, enrollment_id)
       SELECT * FROM unnest($1::date[], $2::uuid[], $3::uuid[], $4::uuid[], $5::uuid[], $6::uuid[])
       ON CONFLICT DO NOTHING
       RETURNING enrollment_id`,
      [
        candidates.map((c) => c.day),
        candidates.map((c) => c.subAccountId),
        candidates.map((c) => c.accountId),
        candidates.map((c) => c.eventId),
        candidates.map((c) => c.workflowId),
        candidates.map((c) => c.enrollmentId),
      ],
    );
    const made = new Set(keys.map((row) => row.enrollment_id));
    const fresh = candidates.filter((c) => made.has(c.enrollmentId));
    if (fresh.length) {
      const demand: TagDemand = new Map();
      for (const c of fresh) addDemand(demand, c.subAccountId, c.accountId);
      const tags = await takeTags(system, demand, v);
      const vts = fresh.map((c) => {
        const t = tags.get(c.subAccountId);
        if (!t) throw new Error(`no fairness clock for Sub-account ${c.subAccountId}`);
        return t.next();
      });
      const column = <T>(pick: (c: Candidate) => T) => fresh.map(pick);
      await client.query(
        `INSERT INTO engine.pending (sub_account_id, account_id, enrollment_id, workflow_version_id, event_id, record_id,
                                    step, state, run_at, vt)
         SELECT sub, acc, enr, ver, evt, rec, st, $9, now(), vt
           FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::uuid[], $6::uuid[], $7::float8[], $8::smallint[])
                AS u(sub, acc, enr, ver, evt, rec, vt, st)`,
        [
          column((c) => c.subAccountId),
          column((c) => c.accountId),
          column((c) => c.enrollmentId),
          column((c) => c.versionId),
          column((c) => c.eventId),
          column((c) => c.recordId),
          vts,
          column((c) => c.start),
          STATE.ready,
        ],
      );
      await client.query(
        `INSERT INTO engine.enrollment (day, sub_account_id, account_id, id, workflow_id, workflow_version_id, record_id, event_id, started_by)
         SELECT (now() AT TIME ZONE 'UTC')::date, sub, acc, enr, wf, ver, rec, evt,
                jsonb_build_object('kind', 'trigger', 'eventId', evt, 'type', type)
           FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::uuid[], $6::uuid[], $7::uuid[], $8::text[])
                AS u(sub, acc, enr, wf, ver, rec, evt, type)`,
        [
          column((c) => c.subAccountId),
          column((c) => c.accountId),
          column((c) => c.enrollmentId),
          column((c) => c.workflowId),
          column((c) => c.versionId),
          column((c) => c.recordId),
          column((c) => c.eventId),
          column((c) => c.type),
        ],
      );
    }
    await client.query('COMMIT');
    return fresh.length;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    done();
  }
}
