// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { operationsQueue } from '@mados/engine';
import { OPERATOR_DUTY_PREFIX, operatorOnDuty, type TenantContext } from '@mados/shared';
import { loggedPath } from '@mados/shared/log';
import { ToolError, type AnyTool, type Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import * as z from 'zod';
import { EXAMPLE_ID, Id, Instant, dbOf, forbidden, invalid, notFound, one, platformTool } from '../util.ts';

const KINDS = ['unknown-outcome', 'failed-send', 'paused-sender', 'job', 'duty', 'failed-event'] as const;

const DUTY_TOOLS = ['memberships.posts.hide', 'a2p-brands.requests.decide', 'sender-names.registrations.decide'];

const DUTY_RUN = 'operations.duties.run';

const CLAIM_SECONDS = 120;

const OperationsItem = z.object({
  id: Id,
  kind: z.enum(KINDS),
  subAccountId: Id.nullable(),
  channel: z.string(),
  messageId: Id.nullable(),
  stepId: z.string().nullable(),
  providerRef: z.string().nullable(),
  providerStatus: z.string().nullable(),
  amount: z.object({ amountMicros: z.number().int(), currency: z.string() }).nullable(),
  since: Instant,
  duty: z.object({ tool: z.string(), objectId: Id, title: z.string() }).nullable(),
});

const INBOUND = ['received', 'processed', 'rejected', 'failed'] as const;

const TIMED = ['stripe-signature', 'telnyx-timestamp', 'x-slack-request-timestamp', 'x-zm-request-timestamp', 'webhook-timestamp'];

export function operationsTools(deps: { migrator: Pool; runtime?: () => Runtime; front?: (request: Request) => Promise<Response> }): AnyTool[] {
  const list = platformTool({
    name: 'operations.queue.list',
    title: 'Open our operations queue',
    description:
      "Operators only: our operations queue of sends whose outcome was unknown, sends that failed, paused senders, long jobs that stopped, failed somewhere or stopped moving, duties (work a module left for us in a Sub-account, which operations.duties.do does), and business events the engine gave up handing on after a tool kept failing on them (failed-event: the event's type as channel, the tool as providerRef), newest first, with ids and the provider's state, never message text or a Contact's details. Customers never see it.",
    input: z.object({
      kind: z.enum(KINDS).optional(),
      subAccountId: Id.optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ items: z.array(OperationsItem), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'operations', action: 'view' },
    principals: ['operator', 'user'],
    examples: [{ kind: 'unknown-outcome' }],
    handler: async (input, context) => {
      if (context.tenant.principal.kind !== 'operator') throw forbidden('Only our own support staff (Operators) open the operations queue.');
      const items = await operationsQueue(deps.migrator, {
        accountId: context.tenant.accountId,
        now: new Date(context.now()),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.subAccountId === undefined ? {} : { subAccountId: input.subAccountId }),
      });
      const offset = Math.max(0, Number(input.cursor ?? 0) || 0);
      const limit = input.limit ?? 50;
      return { items: items.slice(offset, offset + limit).map((item) => ({ ...item, duty: item.duty ?? null })), cursor: offset + limit < items.length ? String(offset + limit) : null };
    },
  });

  const doDuty = platformTool({
    name: 'operations.duties.do',
    title: 'Do a duty from our operations queue',
    description:
      "Operators only, with no customer's approval: does a duty our operations queue holds (kind duty). The platform runs the duty's one tool, on its one object, in its Sub-account, as this Operator's duty (operator-duty:<their id>), once; that tool's own checks decide (a reported post is hidden from the neutral member apps only once its report has waited 24 hours) and it answers as that tool does. The Sub-account's Activity log names the Operator, and its staff undo the change there as any other. A duty done, or closed by the business meanwhile, is not done again.",
    input: z.object({ itemId: Id }),
    output: z.object({ itemId: Id, subAccountId: Id, tool: z.string(), result: z.record(z.string(), z.unknown()) }),
    tables: ['operator_duties'],
    scope: 'account',
    actionClass: 'irreversible',
    undo: { none: "Its change is the Sub-account's own entry, which the Sub-account's staff undo there." },
    permission: { module: 'operations', action: 'edit' },
    principals: ['operator'],
    examples: [{ itemId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (context.tenant.principal.kind !== 'operator') throw forbidden('Only our own support staff (Operators) do duties from the operations queue.');
      const operatorId = context.tenant.principal.id;
      const runtime = deps.runtime?.();
      if (!runtime) throw new ToolError({ code: 'internal', message: 'Duties cannot be done on this server; nothing changed.' });
      const accountId = context.tenant.accountId;
      const { rows: taken } = await deps.migrator.query<{ sub_account_id: string; tool: string }>(
        `UPDATE operator_duties SET claimed_at = now(), claimed_by = $3
          WHERE account_id = $1 AND id = $2 AND done_at IS NULL AND closed_at IS NULL
            AND (claimed_at IS NULL OR claimed_at < now() - make_interval(secs => $4))
          RETURNING sub_account_id::text, tool`,
        [accountId, input.itemId, operatorId, CLAIM_SECONDS],
      );
      const duty = taken[0];
      if (!duty) {
        const { rows } = await deps.migrator.query<{ state: string }>(
          `SELECT CASE WHEN done_at IS NOT NULL THEN 'done' WHEN closed_at IS NOT NULL THEN 'closed' ELSE 'taken' END AS state FROM operator_duties WHERE account_id = $1 AND id = $2`,
          [accountId, input.itemId],
        );
        const state = rows[0]?.state;
        if (state === undefined) throw notFound();
        throw invalid('itemId', state === 'done' ? 'This duty was done already; it is not done again.' : state === 'closed' ? 'The business dealt with this already, so the duty is closed.' : 'Another Operator is doing this duty now.');
      }
      const tenant: TenantContext = {
        accountId,
        subAccountId: duty.sub_account_id,
        principal: { kind: 'system', id: `${OPERATOR_DUTY_PREFIX}${operatorId}` },
        permissionVersion: 1,
        limitedTo: { tools: [DUTY_RUN], object: input.itemId },
      };
      const run = () => runtime.run(DUTY_RUN, { itemId: input.itemId }, { tenant, surface: 'workflow', operationId: `operator-duty:${input.itemId}` });
      const result = typeof context.outside === 'function' ? await context.outside(run, { again: 'kept-answers' }) : await run();
      if (!result.ok) {
        await deps.migrator.query('UPDATE operator_duties SET claimed_at = NULL, claimed_by = NULL WHERE account_id = $1 AND id = $2 AND claimed_by = $3 AND done_at IS NULL', [accountId, input.itemId, operatorId]);
        throw new ToolError(result.error);
      }
      await deps.migrator.query('UPDATE operator_duties SET done_at = now(), done_by = $3 WHERE account_id = $1 AND id = $2 AND done_at IS NULL', [accountId, input.itemId, operatorId]);
      context.activity.change({ recordKind: 'operator-duty', recordId: input.itemId, before: { done: false }, after: { done: true, subAccountId: duty.sub_account_id, tool: duty.tool }, versionBefore: 1, versionAfter: 2 });
      const answer = (result.data as { result?: unknown }).result;
      return { itemId: input.itemId, subAccountId: duty.sub_account_id, tool: duty.tool, result: answer !== null && typeof answer === 'object' ? (answer as Record<string, unknown>) : {} };
    },
  });

  const runDuty = platformTool({
    name: DUTY_RUN,
    title: "Run an Operator's duty",
    description:
      "The platform's own, for operations.duties.do alone: runs a duty's one tool, on its one object, in its Sub-account, as the Operator's duty, while the duty is open. Nothing else calls it.",
    input: z.object({ itemId: Id }),
    output: z.object({ result: z.record(z.string(), z.unknown()) }),
    tables: ['operator_duties'],
    scope: 'sub-account',
    actionClass: 'reversible',
    permission: { module: 'operations', action: 'edit' },
    principals: ['system'],
    platformCalls: DUTY_TOOLS,
    limitedObject: (input) => input.itemId,
    examples: [{ itemId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (operatorOnDuty(context.tenant.principal) === null) throw notFound();
      const db = dbOf(context);
      const duty = await one<{ tool: string; input: Record<string, unknown> }>(
        db,
        'SELECT tool, input FROM operator_duties WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND done_at IS NULL AND closed_at IS NULL',
        [context.tenant.subAccountId, context.tenant.accountId, input.itemId],
      );
      if (!duty || !DUTY_TOOLS.includes(duty.tool)) throw notFound();
      const result = await context.tools.call(duty.tool, duty.input);
      if (!result.ok) throw new ToolError(result.error);
      const data = result.data;
      return { result: data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {} };
    },
  });

  const inboundList = platformTool({
    name: 'operations.inbound.list',
    title: "List providers' kept posts",
    description:
      "Operators only: providers' posts to the hook host of the last 30 days with one status (received, processed, rejected or failed), kept raw before they were taken, newest first: id, when, path (a token in it masked), status and the HTTP status it was answered with. Never what one carried. operations.inbound.replay sends one again.",
    input: z.object({ status: z.enum(INBOUND), limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({ items: z.array(z.object({ id: Id, receivedAt: Instant, path: z.string(), status: z.enum(INBOUND), responseStatus: z.number().int().nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'operations', action: 'view' },
    principals: ['operator'],
    examples: [{ status: 'failed' }],
    handler: async (input) => {
      const { rows } = await deps.migrator.query<{ id: string; received_at: Date; path: string; status: (typeof INBOUND)[number]; response_status: number | null }>(
        'SELECT id::text, received_at, path, status, response_status FROM inbound_requests WHERE status = $1 ORDER BY received_at DESC LIMIT $2',
        [input.status, input.limit ?? 50],
      );
      return { items: rows.map((r) => ({ id: r.id, receivedAt: r.received_at.toISOString(), path: loggedPath(r.path), status: r.status, responseStatus: r.response_status })) };
    },
  });

  const inboundReplay = platformTool({
    name: 'operations.inbound.replay',
    title: "Send a provider's kept post again",
    description:
      "Operators only: sends a provider's post kept raw (operations.inbound.list) through the same front again, in this server, with the method, path, headers and body it came with, and marks it from the answer. Its signature is checked again: one that signs no time (Meta's, Twilio's) passes again; one that signs when it was sent (Stripe's, Telnyx's, Slack's) is refused once that time is past, and the answer says so. Only a failed or rejected one is sent again, by one Operator at a time. Answers its status and HTTP status, never what it carried.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, status: z.enum(INBOUND), responseStatus: z.number().int().nullable(), note: z.string().nullable() }),
    tables: ['inbound_requests'],
    actionClass: 'irreversible',
    undo: { none: "What the post changed is undone where it changed, as any provider event's change." },
    permission: { module: 'operations', action: 'edit' },
    principals: ['operator'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { rows } = await deps.migrator.query<{ method: string; host: string; path: string; headers: Record<string, string>; body: Buffer | null; status: string }>(
        'SELECT method, host, path, headers, body, status FROM inbound_requests WHERE id = $1',
        [input.id],
      );
      const kept = rows[0];
      if (kept === undefined) throw notFound();
      if (kept.status === 'processed') throw invalid('id', 'It was processed already, so it is not sent again.');
      if (kept.status === 'received') throw invalid('id', 'It has no answer yet (it is being taken, or sent again, now); send it again once it has failed.');
      if (kept.body === null) throw invalid('id', 'Its body was not kept (over 1 MiB, or a Google Ads lead, whose body carries its key), so it cannot be sent again.');
      const front = deps.front;
      if (front === undefined) throw new ToolError({ code: 'internal', message: 'Kept posts cannot be sent again on this server; nothing changed.' });
      const claimed = await deps.migrator.query("UPDATE inbound_requests SET status = 'received' WHERE id = $1 AND status = $2", [input.id, kept.status]);
      if (claimed.rowCount !== 1) throw invalid('id', 'Another Operator is sending it again now.');
      const body = new Uint8Array(kept.body);
      const send = async () => {
        try {
          const answer = await front(new Request(`http://${kept.host}${kept.path}`, { method: kept.method, headers: { ...kept.headers, host: kept.host }, body }));
          return { code: answer.status, words: answer.ok ? null : (await answer.text()).slice(0, 2000) };
        } catch (error) {
          return { code: null, words: error instanceof Error ? error.message : String(error) };
        }
      };
      const { code, words } = typeof context.outside === 'function' ? await context.outside(send, { again: 'kept-answers' }) : await send();
      const status: (typeof INBOUND)[number] = code === null ? 'failed' : code >= 200 && code < 300 ? 'processed' : code === 401 || code === 403 ? 'rejected' : 'failed';
      await deps.migrator.query('UPDATE inbound_requests SET status = $2, response_status = $3, error = $4 WHERE id = $1', [input.id, status, code, words]);
      context.activity.change({ recordKind: 'inbound-request', recordId: input.id, subAccountId: null, before: { status: kept.status }, after: { status, responseStatus: code }, versionBefore: 1, versionAfter: 2 });
      const timed = status !== 'processed' && TIMED.some((name) => name in kept.headers);
      return { id: input.id, status, responseStatus: code, note: timed ? 'Refused again: its signature names when it was sent, which is now too long ago. Ask the provider to send it again.' : null };
    },
  });

  return [list, doDuty, runDuty, inboundList, inboundReplay];
}
