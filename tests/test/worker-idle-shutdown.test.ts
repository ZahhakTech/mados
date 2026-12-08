// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { setTimeout as delay } from 'node:timers/promises';
import { createDispatcher, createEngine, enrolEvent, publishWorkflowVersion, type DispatcherOptions } from '@mados/engine';
import { newId } from '@mados/shared';
import { defineTool } from '@mados/tools';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as z from 'zod';
import { boot, defaultTools, type Harness } from '../src/boot.ts';
import { ok, readyToText, rest } from './attack-bulk-send.ts';

let h: Harness;
let working = false;
const release = Promise.withResolvers<void>();
const step = defineTool({
  name: 'fixture-worker.finish-step', title: 'Finish a workflow step', description: 'Records the work completed during shutdown.',
  input: z.object({}), output: z.object({}), scope: 'sub-account', tables: ['outbox_events'],
  actionClass: 'reversible', undo: { tool: 'activity-log.undo' }, caps: {}, spends: false, permission: { module: 'contacts', action: 'edit' },
  principals: ['workflow'], sensitive: false, consent: false, exposure: 'all', copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
  examples: [{}],
  handler: async (_input, context) => {
    working = true;
    await release.promise;
    context.activity.event({ type: 'fixture-worker.step-finished', schemaVersion: 1, data: {} });
    return {};
  },
});

beforeAll(async () => {
  h = await boot({ tools: (deps) => [...defaultTools(deps), step] });
});
afterAll(async () => { await h?.close(); });

function engine() {
  return createEngine({ system: h.pools.migrator, database: h.db, registry: h.registry, permissions: h.workerParts.permissions, operations: h.workerParts.operations, loops: 1 });
}

it('stops an idle worker without spending its grace period waiting for maintenance and retention', async () => {
  const worker = engine();
  await worker.start();
  const start = performance.now();
  await worker.stop(4_000);
  expect(performance.now() - start).toBeLessThan(2_000);
});

it('waits for a running workflow step and its committed outcome when stopping within grace', async () => {
  const worker = engine();
  const tenant = await h.tenant('Owner of Harbor', 'Acme');
  const workflowId = newId();
  const enrollmentId = newId();
  const subAccountId = h.world.subAccount('Acme').id;
  await publishWorkflowVersion(h.pools.migrator, {
    workflowId, accountId: tenant.accountId, subAccountId, publisherRole: { builtIn: 'admin' },
    definition: { format: 2, trigger: null, steps: [{ id: 'step', kind: 'tool', tool: step.name, input: {}, alone: true, next: null }] },
  });
  await h.db.withTenantClient({ ...tenant, subAccountId }, async (db) => {
    await enrolEvent(db, { workflowId, enrollmentId, recordId: null, eventId: null, startStepId: 'step' });
  });
  await worker.start();
  let stopping: Promise<void> | undefined;
  try {
    await expect.poll(() => working, { timeout: 10_000 }).toBe(true);
    stopping = worker.stop(4_000);
    const returned = await Promise.race([stopping.then(() => true), delay(100, false)]);
    expect(returned, 'the workflow step is still in progress').toBe(false);
    release.resolve();
    await stopping;
    const { rows } = await h.pools.migrator.query('SELECT event_id FROM outbox_events WHERE event_type = $1 AND sub_account_id = $2', ['fixture-worker.step-finished', subAccountId]);
    expect(rows).toHaveLength(1);
    expect(worker.stats.completed).toBe(1);
  } finally {
    release.resolve();
    await (stopping ?? worker.stop(4_000));
  }
});

function dispatcher(options: Partial<DispatcherOptions>) {
  return createDispatcher({
    system: h.pools.migrator, database: h.db, registry: h.registry, permissions: h.workerParts.permissions,
    operations: h.workerParts.operations, reservations: h.workerParts.reservations, loops: 1,
    providers: {}, now: () => h.clock.now(), ...options,
  });
}

it('wakes a dispatcher parked between attempts when its database is unavailable', async () => {
  const disconnected = new pg.Pool(h.pools.migrator.options);
  await disconnected.end();
  const failedPass = Promise.withResolvers<void>();
  const worker = dispatcher({ system: disconnected, log: (entry) => {
    if (entry['ev'] === 'dispatch0_error') failedPass.resolve();
  } });
  await worker.start();
  try {
    await failedPass.promise;
    const start = performance.now();
    await worker.stop(4_000);
    expect(performance.now() - start).toBeLessThan(350);
  } finally {
    await worker.stop();
  }
});

describe('a dispatcher awaiting the provider’s reply', () => {
  beforeAll(async () => { await readyToText(h); });

  it.each([
    { outcome: 'drains a send that finishes within grace', expires: false, phone: '+12025550181' },
    { outcome: 'returns when its grace expires on an unfinished send', expires: true, phone: '+12025550182' },
  ])('$outcome', async ({ expires, phone }) => {
    const admin = rest(h, 'Acme Admin');
    const contact = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Robin', phone }), 'adding a recipient');
    ok(await admin.call('conversations.send', { contactId: contact.id, channel: 'sms', body: 'Your service update.' }), 'queuing a message');

    const reply = Promise.withResolvers<void>();
    const sms = h.fakes.sendProviders()['sms']!;
    const worker = dispatcher({ providers: { sms: {
      lookup: (ref) => sms.lookup(ref),
      send: async (request, options) => {
        const accepted = await sms.send(request, options);
        await reply.promise;
        return accepted;
      },
    } } });
    const deliveries = () => h.fakes.sms.sent.filter((message) => message.to === phone);
    let stopping: Promise<void> | undefined;
    try {
      await worker.start();
      await expect.poll(deliveries, { timeout: 10_000 }).toHaveLength(1);
      stopping = worker.stop(expires ? 150 : 4_000);
      const ended = stopping.then(() => true);
      if (expires) {
        expect(await Promise.race([ended, delay(1_500, false)]), 'the worker must respect its grace deadline').toBe(true);
        expect(worker.stats.sent).toBe(0);
      } else {
        expect(await Promise.race([ended, delay(100, false)]), 'the reply is still outstanding').toBe(false);
      }
      reply.resolve();
      await stopping;
      if (expires) await expect.poll(() => worker.stats.sent).toBe(1);
      expect(worker.stats.sent).toBe(1);
      expect(deliveries()).toHaveLength(1);
    } finally {
      reply.resolve();
      await (stopping ?? worker.stop());
    }
  });
});
