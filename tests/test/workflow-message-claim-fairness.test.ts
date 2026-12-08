// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createEngine, enrolEvent, publishWorkflowVersion } from '@mados/engine';
import { newId } from '@mados/shared';
import { defineTool } from '@mados/tools';
import { expect, it } from 'vitest';
import * as z from 'zod';
import { boot, defaultTools } from '../src/boot.ts';

const eventType = 'fixture-batches.workflow-stepped';
const record = defineTool({
  name: 'fixture-batches.workflow-step', title: 'Record a workflow step', description: 'Records the step in its real workflow transaction.',
  input: z.object({ kind: z.enum(['message', 'ordinary']) }), output: z.object({}), scope: 'sub-account', tables: ['outbox_events'],
  actionClass: 'reversible', undo: { tool: 'activity-log.undo' }, caps: {}, spends: false, permission: { module: 'contacts', action: 'edit' },
  principals: ['workflow'], sensitive: false, consent: false, exposure: 'all', copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
  examples: [{ kind: 'ordinary' }],
  handler: async (input, context) => {
    if (!context.db) throw new Error('the workflow step needs a transaction');
    const { rows } = await context.db.query<{ id: string }>('SELECT pg_current_xact_id()::text AS id');
    context.activity.event({ type: eventType, schemaVersion: 1, data: { kind: input.kind, transaction: rows[0]!.id } });
    return {};
  },
});

it('commits queued message steps separately from the ordinary steps following them in lock order', async () => {
  const h = await boot({ tools: (deps) => [...defaultTools(deps), record] });
  const worker = createEngine({ system: h.pools.migrator, database: h.db, registry: h.registry, permissions: h.workerParts.permissions, operations: h.workerParts.operations });
  try {
    const tenant = await h.tenant('Owner of Harbor', 'Acme');
    const workflowId = newId();
    const subAccountId = h.world.subAccount('Acme').id;
    await publishWorkflowVersion(h.pools.migrator, {
      workflowId, accountId: tenant.accountId, subAccountId, publisherRole: { builtIn: 'admin' },
      definition: {
        format: 2, trigger: null, steps: [
          { id: 'message', kind: 'tool', contract: { kind: 'send', number: 1 }, tool: record.name, input: { kind: 'message' }, next: null },
          { id: 'ordinary', kind: 'tool', contract: { kind: 'formatter', number: 1 }, tool: record.name, input: { kind: 'ordinary' }, next: null },
        ],
      },
    });
    const ids = Array.from({ length: 20 }, () => newId()).sort();
    await h.db.withTenantClient({ ...tenant, subAccountId }, async (client) => {
      for (const [i, enrollmentId] of ids.entries()) {
        await enrolEvent(client, { workflowId, enrollmentId, recordId: null, eventId: null, startStepId: i < 4 ? 'message' : 'ordinary' });
      }
    });
    expect(await worker.promoteOnce()).toBe(20);
    expect(await worker.runOnce()).toBe(20);
    const { rows } = await h.pools.migrator.query<{ messages: number; ordinary: number }>(
      `SELECT count(*) FILTER (WHERE data->>'kind' = 'message')::int AS messages,
              count(*) FILTER (WHERE data->>'kind' = 'ordinary')::int AS ordinary
         FROM outbox_events WHERE event_type = $1 AND sub_account_id = $2 GROUP BY data->>'transaction' ORDER BY messages DESC`, [eventType, subAccountId]);
    expect(rows).toEqual([{ messages: 4, ordinary: 0 }, { messages: 0, ordinary: 16 }]);
  } finally {
    await worker.stop();
    await h.close();
  }
}, 120_000);
