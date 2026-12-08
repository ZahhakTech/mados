// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { withdrawSends } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, invalid, jsonParam, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { ToolError, type AnyTool } from '@mados/tools';
import { hiddenAddresses, hidesAny, normaliseEmail } from '@mados/shared';
import * as z from 'zod';
import type { ClientBase } from 'pg';
import type { Row } from '../objects.ts';
import { forgetSendText, messageSightSql, messagesOut, setStatus } from '../store.ts';

const Outcome = z.enum(['done', 'skipped', 'failed', 'not-started']);
const By = jsonParam(z.object({ kind: z.string().min(1), id: z.string().min(1) }));

const OUTCOME_SQL = `CASE WHEN m.status IN ('failed', 'undelivered') THEN 'failed' WHEN m.status = 'blocked' THEN 'skipped' WHEN m.status = 'cancelled' THEN 'not-started' ELSE 'done' END`;

const EMAIL_CANCEL = 'email.bulk.cancel';

const CANCELLED = 'Not sent: the bulk send was cancelled before it went.';

const REPLIED_SQL = `EXISTS (SELECT 1 FROM messages r
  WHERE r.sub_account_id = m.sub_account_id AND r.account_id = m.account_id AND r.conversation_id = m.conversation_id
    AND r.direction = 'inbound' AND r.deleted_at IS NULL AND r.at > m.at
    AND (r.channel = m.channel OR (r.channel IN ('sms', 'mms') AND m.channel IN ('sms', 'mms'))))`;

export async function onceInBulk(db: ClientBase, place: Place, g: { jobId: string; contactId: string; channel: string; to: string }): Promise<void> {
  const where = g.channel === 'email' ? (normaliseEmail(g.to) ?? g.to.trim().toLowerCase()) : g.to.trim().toLowerCase();
  const held = await one<{ got: boolean }>(db, "SELECT pg_try_advisory_xact_lock(hashtextextended('conversations.bulk-destination:' || $1 || ':' || $2, 0)) AS got", [g.jobId, where]);
  if (held?.got !== true) throw new ToolError({ code: 'operation_in_progress', message: 'Another message of this bulk send is going to the same address now; this one is tried again shortly.', retryAfterSeconds: 1 });
  const twin = await one(
    db,
    `SELECT 1 FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND bulk_job_id = $3 AND lower(to_addresses[1]) = $4 AND contact_id IS DISTINCT FROM $5 AND direction = 'outbound' AND status NOT IN ('blocked', 'cancelled') LIMIT 1`,
    [place.subAccountId, place.accountId, g.jobId, where, g.contactId],
  );
  const what = g.channel === 'email' ? 'email address' : g.channel === 'sms' || g.channel === 'mms' || g.channel === 'whatsapp' ? 'phone number' : 'address';
  if (twin) throw invalid('to', `Not sent: another Contact in this bulk send has the same ${what}, and it goes there once.`);
}

export function bulkTools(): AnyTool[] {
  const report = recordTool({
    name: 'conversations.bulk.report',
    title: "Read what a bulk send's messages came to",
    description:
      "For a bulk job's own reads only: how many of a bulk send's messages went, were skipped or failed, and how many recipients replied on the same Channel since, with each message's outcome and reason when asked.",
    input: z.object({ jobId: Id, by: By, messages: z.boolean().optional() }),
    output: z.object({
      done: z.number().int(),
      skipped: z.number().int(),
      failed: z.number().int(),
      notStarted: z.number().int(),
      replied: z.number().int(),
      messages: z.array(z.object({ id: Id, contactId: Id, outcome: Outcome, reason: z.string().nullable(), replied: z.boolean() })).optional(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    nestedIn: ['records.bulk.get', 'records.bulk.list', 'records.bulk.cancel', 'records.bulk.resume'],
    examples: [{ jobId: EXAMPLE_ID, by: { kind: 'user', id: EXAMPLE_ID } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const params: unknown[] = [place.subAccountId, place.accountId, input.jobId, input.by.kind, input.by.id];
      const sight = await messageSightSql(context, place, params);
      const sent = `FROM messages m
        WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.bulk_job_id = $3 AND m.author_kind = $4 AND m.author_id = $5
          AND m.direction = 'outbound' AND ${sight}`;
      if (input.messages === true) {
        const found = await rows<{ id: string; contact_id: string; outcome: z.infer<typeof Outcome>; reason: string | null; replied: boolean }>(
          db,
          `SELECT m.id, m.contact_id, ${OUTCOME_SQL} AS outcome, CASE WHEN ${OUTCOME_SQL} = 'done' THEN NULL ELSE m.status_detail END AS reason, ${REPLIED_SQL} AS replied ${sent}`,
          params,
        );
        const count = (outcome: string) => found.filter((m) => m.outcome === outcome).length;
        const shown = new Map<string, string | null>();
        const worded = found.filter((m) => m.reason !== null).map((m) => m.id);
        if (hidesAny(hiddenAddresses(context.visibility.hiddenFields)) && worded.length > 0) {
          const full = await rows<Row>(db, 'SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, worded]);
          for (const m of await messagesOut(db, place, full, context)) shown.set(m.id, m.statusDetail);
        }
        return {
          done: count('done'),
          skipped: count('skipped'),
          failed: count('failed'),
          notStarted: count('not-started'),
          replied: found.filter((m) => m.replied).length,
          messages: found.map((m) => ({ id: m.id, contactId: m.contact_id, outcome: m.outcome, reason: shown.has(m.id) ? (shown.get(m.id) ?? null) : m.reason, replied: m.replied })),
        };
      }
      const [counts] = await rows<{ done: string; skipped: string; failed: string; not_started: string; replied: string }>(
        db,
        `SELECT count(*) FILTER (WHERE x.outcome = 'done') AS done, count(*) FILTER (WHERE x.outcome = 'skipped') AS skipped,
                count(*) FILTER (WHERE x.outcome = 'failed') AS failed, count(*) FILTER (WHERE x.outcome = 'not-started') AS not_started,
                count(*) FILTER (WHERE x.replied) AS replied
           FROM (SELECT ${OUTCOME_SQL} AS outcome, ${REPLIED_SQL} AS replied ${sent}) x`,
        params,
      );
      return {
        done: Number(counts?.done ?? 0),
        skipped: Number(counts?.skipped ?? 0),
        failed: Number(counts?.failed ?? 0),
        notStarted: Number(counts?.not_started ?? 0),
        replied: Number(counts?.replied ?? 0),
      };
    },
  });

  const cancel = recordTool({
    name: 'conversations.bulk.cancel',
    title: "Cancel a bulk send's messages not yet sent",
    description:
      "For records.bulk.cancel only: cancels the bulk send's messages that are still waiting to go (queued, waiting out a network's slow-down, or an email Email holds for a later day or until sending resumes), so none of them is sent. Messages already sent stay sent.",
    input: z.object({ jobId: Id, by: By }),
    output: z.object({ cancelled: z.number().int() }),
    tables: ['messages'],
    actionClass: 'irreversible',
    undo: { none: 'A cancelled message is not sent; send it again to reach the person.' },
    permission: { module: 'contacts', action: 'edit' },
    nestedIn: ['records.bulk.cancel'],
    includes: [EMAIL_CANCEL],
    examples: [{ jobId: EXAMPLE_ID, by: { kind: 'user', id: EXAMPLE_ID } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const waiting = await rows<Row>(
        db,
        `SELECT * FROM messages m
          WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.bulk_job_id = $3 AND m.author_kind = $4 AND m.author_id = $5
            AND m.direction = 'outbound' AND m.status IN ('queued', 'scheduled')
          FOR UPDATE`,
        [place.subAccountId, place.accountId, input.jobId, input.by.kind, input.by.id],
      );
      const stoppable = new Set(await withdrawSends(db, 'conversations', waiting.map((m) => m.id)));
      if (waiting.some((m) => m['channel'] === 'email' && !stoppable.has(m.id))) {
        const emails = await context.tools.call(EMAIL_CANCEL, { bulkJobIds: [input.jobId] });
        if (!emails.ok && emails.error.code !== 'unknown_tool') throw new ToolError(emails.error);
        if (emails.ok) for (const id of (emails.data as { messageIds?: string[] }).messageIds ?? []) stoppable.add(id);
      }
      const cancelled = waiting.filter((m) => stoppable.has(m.id));
      if (cancelled.length === 0) return kept(context, { cancelled: 0 });
      for (const message of cancelled) await setStatus(context, db, place, message, 'cancelled', CANCELLED);
      await forgetSendText(db, place, cancelled.map((m) => m.id));
      return { cancelled: cancelled.length };
    },
  });
  return [report, cancel];
}
