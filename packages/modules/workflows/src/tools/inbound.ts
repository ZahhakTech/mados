// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findProviderConnection } from '@mados/db';
import { ToolError, signatureMatches, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { Pool } from 'pg';
import * as z from 'zod';
import { HOOK_PROVIDER, INBOUND_EVENT, addressUnsigned, takesUnsigned } from '../inbound.ts';

export const HOOK_RECEIVE = 'workflows.inbound-webhooks.receive';
import { Definition, Id, SIGNATURE_HEADER } from '../schemas.ts';
import { dbOf, versionOf } from '../store.ts';
import { MODULE, workflowTool } from './common.ts';
import { own } from '@mados/shared';

const PER_MINUTE = 100;
export const HOOK_PATH = '/hooks/workflows/:token';

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function at(payload: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((value, part) => (isObject(value) ? own(value, part) : undefined), payload);
}

function keptOf(payload: Record<string, unknown>, keep: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const path of keep) {
    const parts = path.split('.');
    const last = parts.pop();
    if (last === undefined || [...parts, last].some((part) => part === '__proto__' || part === 'constructor' || part === 'prototype')) continue;
    let into = out;
    for (const part of parts) {
      const next = own(into, part);
      if (isObject(next)) into = next;
      else into = into[part] = {};
    }
    into[last] = at(payload, path) ?? null;
  }
  return out;
}

async function refuseOverLimit(context: ToolContext): Promise<void> {
  const { rows } = await dbOf(context).query<{ n: string; oldest: Date | null }>(
    `SELECT count(*) AS n, min(received_at) AS oldest FROM workflow_inbound_requests
      WHERE sub_account_id = tenancy.sub_account_id() AND account_id = tenancy.account_id() AND received_at > now() - interval '1 minute'`,
  );
  if (Number(rows[0]?.n ?? 0) < PER_MINUTE) return;
  const oldest = rows[0]?.oldest ? new Date(rows[0].oldest).getTime() : context.now();
  const retryAfterSeconds = Math.max(1, Math.ceil((oldest + 60_000 - context.now()) / 1000));
  throw new ToolError({ code: 'quota_exceeded', message: `Too many inbound webhook requests in this Sub-account; try again in ${retryAfterSeconds} seconds.`, retryAfterSeconds });
}

export function inboundTools(deps: { migrator?: Pool }): AnyTool[] {
  const connection = async (token: string) => (deps.migrator ? findProviderConnection(deps.migrator, HOOK_PROVIDER, token) : null);

  const receive = workflowTool({
    name: HOOK_RECEIVE,
    title: 'Take a request to an inbound webhook',
    description:
      "A JSON request to an inbound webhook trigger's own address starts its workflow for the Contact its mapping finds (or adds, when the trigger may), with the values the trigger keeps. Only the address's own Sub-account is reached; a trigger that requires signatures takes only requests signed with its secret.",
    input: z.object({ token: z.string().min(1).max(200), payload: z.unknown() }),
    output: z.object({ accepted: z.boolean(), contactId: Id.nullable(), reason: z.string().nullable() }),
    tables: ['workflow_inbound_requests'],
    actionClass: 'irreversible',
    undo: { none: 'A request that arrived stays in the trigger’s log; end the Enrollment it started to undo its effect.' },
    principals: ['provider'],
    permission: { module: MODULE, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It takes requests; it is no setup.' },
    examples: [{ token: 'example-token', payload: { email: 'ada@example.com' } }],
    ingress: {
      async verify(input, request) {
        const found = await connection(input.token);
        if (!found) return null;
        const signed = !takesUnsigned(found.secrets);
        if (signed && !signatureMatches(request.body ?? '', request.headers[SIGNATURE_HEADER] ?? '', found.secrets)) return null;
        const eventId = request.headers['idempotency-key'] ?? uuidv7();
        return { connectionId: found.id, accountId: found.accountId, subAccountId: found.subAccountId, eventId };
      },
      address: {
        path: HOOK_PATH,
        input: (params, body) => ({ token: params['token'] ?? '', payload: body }),
        exists: async (params) => (await connection(params['token'] ?? '')) !== null,
      },
    },
    handler: async (input, context) => {
      const db = dbOf(context);
      if (context.tenant.subAccountId === null) throw new ToolError({ code: 'not_found', message: 'Not found.' });
      await refuseOverLimit(context);
      const { rows } = await db.query<{ id: string; live_version: number | null; status: string; trigger_id: string }>(
        `SELECT w.id, w.live_version, w.status, e.key AS trigger_id FROM workflows w, jsonb_each(w.inbound) e
          WHERE w.account_id = tenancy.account_id() AND w.sub_account_id = tenancy.sub_account_id() AND w.deleted_at IS NULL AND e.value ->> 'token' = $1`,
        [input.token],
      );
      const row = rows[0];
      if (!row) throw new ToolError({ code: 'not_found', message: 'Not found.' });
      const log = async (outcome: 'accepted' | 'no-contact', contactId: string | null) => {
        const id = uuidv7();
        await db.query(
          `INSERT INTO workflow_inbound_requests (sub_account_id, account_id, id, workflow_id, trigger_id, outcome, contact_id)
           VALUES (tenancy.sub_account_id(), tenancy.account_id(), $1, $2, $3, $4, $5)`,
          [id, row.id, row.trigger_id, outcome, contactId],
        );
        context.activity.change({ recordKind: 'workflow-inbound-request', recordId: id, before: null, after: { workflowId: row.id, triggerId: row.trigger_id, outcome, contactId }, versionBefore: null, versionAfter: 1 });
      };
      if (!isObject(input.payload)) throw new ToolError({ code: 'invalid_input', message: 'The body must be a JSON object.', fields: [{ path: 'payload', message: 'Send a JSON object.' }] });
      const version = row.live_version === null ? null : await versionOf(db, { account_id: context.tenant.accountId, id: row.id }, row.live_version);
      const trigger = version ? Definition.parse(version.definition).triggers.find((t) => t.id === row.trigger_id && t.kind === 'inbound-webhook') : undefined;
      if (row.status !== 'published' || !trigger) {
        await log('no-contact', null);
        return { accepted: false, contactId: null, reason: 'The workflow is not published, so nothing starts.' };
      }
      if (trigger.options['requireSignature'] === true && (await addressUnsigned(db, input.token))) {
        await log('no-contact', null);
        return { accepted: false, contactId: null, reason: 'This webhook requires a signed request, and its address takes unsigned ones: make a new address for it.' };
      }
      const mapping = isObject(trigger.options['mapping']) ? trigger.options['mapping'] : {};
      const value = (field: string) => {
        const path = mapping[field];
        const got = typeof path === 'string' ? at(input.payload as Record<string, unknown>, path) : undefined;
        return typeof got === 'string' && got.trim() !== '' ? got.trim() : null;
      };
      const email = value('email');
      const phone = value('phone');
      const keep = Array.isArray(trigger.options['keep']) ? trigger.options['keep'].filter((k): k is string => typeof k === 'string') : [];
      const kept = keptOf(input.payload, keep);
      await log('accepted', null);
      context.activity.event({
        type: INBOUND_EVENT,
        schemaVersion: 1,
        data: { ...kept, ...(email ? { email } : {}), ...(phone ? { phone } : {}), hook: { workflowId: row.id, triggerId: row.trigger_id } },
      });
      return { accepted: true, contactId: null, reason: null };
    },
  });

  return [receive];
}
