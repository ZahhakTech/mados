// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendAction, runAction, SnapshotRelay, type OutboxEvent, type TenantContext } from '../src/index.ts';
import { createTestDb, HAS_DATABASE, tenant, type TestDb } from './db.ts';
import { createRecord } from './records.ts';

describe.skipIf(!HAS_DATABASE)('snapshot relay', () => {
  let db: TestDb;
  let n = 0;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db?.drop();
  });

  function newRelay(options: { batchSize?: number; name?: string; fail?: () => boolean } = {}) {
    const name = options.name ?? `relay-${++n}`;
    const published: OutboxEvent[] = [];
    const relay = new SnapshotRelay({
      name,
      batchSize: options.batchSize ?? 100,
      connect: () => db.connect(`outbox-relay-${db.schema}-${name}`),
      publish: (events) => {
        if (options.fail?.()) return Promise.reject(new Error('broker unavailable'));
        published.push(...events);
        return Promise.resolve();
      },
    });
    return { relay, name, published, ids: () => published.map((e) => e.eventId) };
  }

  async function drain(relay: SnapshotRelay): Promise<void> {
    for (let i = 0; i < 1000; i++) {
      const result = await relay.pollOnce();
      if (result.state === 'published' && result.caughtUp) return;
    }
    throw new Error('relay did not drain');
  }

  async function commitEvent(ctx: TenantContext, label: string): Promise<string[]> {
    const { recorded } = await runAction(db.pool, ctx, () =>
      Promise.resolve({
        result: null,
        action: { action: 'test.event', actionClass: 'irreversible' as const, lines: [], events: [{ type: 'test.happened', schemaVersion: 1, data: { label } }] },
      }),
    );
    return recorded.eventIds;
  }

  async function openWriter(ctx: TenantContext, label: string): Promise<{ client: pg.Client; eventIds: string[] }> {
    const client = await db.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_current_xact_id()');
    const recorded = await appendAction(client, ctx, {
      action: 'test.event',
      actionClass: 'irreversible',
      lines: [],
      events: [{ type: 'test.happened', schemaVersion: 1, data: { label } }],
    });
    return { client, eventIds: recorded.eventIds };
  }

  it('publishes a committed action’s change notice and business event once, with their tenant', async () => {
    const { relay, published } = newRelay();
    await drain(relay);
    published.length = 0;
    const ctx = tenant();
    const { recorded } = await runAction(db.pool, ctx, async (tx) => {
      const line = await createRecord(tx, ctx, { name: 'Ada Lovelace' });
      return {
        result: null,
        action: {
          action: 'contacts.create',
          actionClass: 'reversible',
          lines: [line],
          events: [{ type: 'contact.created', schemaVersion: 2, recordKind: 'contact', recordId: line.recordId, data: { via: 'test' } }],
        },
      };
    });
    await drain(relay);
    await relay.close();

    expect(published.map((e) => e.eventId)).toEqual(recorded.eventIds);
    expect(published[0]).toMatchObject({
      kind: 'change',
      accountId: ctx.accountId,
      subAccountId: ctx.subAccountId,
      orderingKey: ctx.subAccountId,
      activityId: recorded.entryId,
      recordKind: 'contact',
      version: 1,
      tombstone: false,
    });
    expect(published[1]).toMatchObject({ kind: 'business', type: 'contact.created', schemaVersion: 2, data: { via: 'test' } });
  });

  it('publishes later commits while an older transaction is still open, and the older one once it commits', async () => {
    const { relay, ids } = newRelay();
    await drain(relay);
    const ctx = tenant();

    const a = await openWriter(ctx, 'A');
    const b = await commitEvent(ctx, 'B');

    const seqOf = async (ids: string[]) =>
      Number((await db.pool.query<{ seq: string }>('SELECT max(seq) AS seq FROM outbox_events WHERE event_id = ANY($1)', [ids])).rows[0]?.seq);
    const naiveSeen: string[] = [];
    let naiveLast = (await seqOf(b)) - 1;
    const naivePoll = async () => {
      const rows = await db.pool.query<{ seq: string; event_id: string }>(
        'SELECT seq, event_id FROM outbox_events WHERE seq > $1 ORDER BY seq',
        [naiveLast],
      );
      for (const row of rows.rows) {
        naiveSeen.push(row.event_id);
        naiveLast = Number(row.seq);
      }
    };

    await drain(relay);
    await naivePoll();
    expect(ids()).toEqual(expect.arrayContaining(b));
    expect(ids()).not.toEqual(expect.arrayContaining(a.eventIds));

    await a.client.query('COMMIT');
    await a.client.end();
    await drain(relay);
    await naivePoll();
    await relay.close();

    expect(ids().filter((id) => a.eventIds.includes(id))).toEqual(a.eventIds);
    expect(new Set(ids()).size).toBe(ids().length);
    expect(await seqOf(a.eventIds)).toBeLessThan(await seqOf(b));
    expect(naiveSeen).toEqual(b);
  });

  it('never publishes events from rolled-back transactions, rolled-back savepoints or failed statements', async () => {
    const { relay, ids } = newRelay();
    await drain(relay);
    const ctx = tenant();
    const write = (client: pg.ClientBase, label: string) =>
      appendAction(client, ctx, {
        action: 'test.event',
        actionClass: 'irreversible',
        lines: [],
        events: [{ type: 'test.happened', schemaVersion: 1, data: { label } }],
      }).then((r) => r.eventIds);

    const client = await db.connect();
    const lost: string[] = [];
    const kept: string[] = [];

    await client.query('BEGIN');
    lost.push(...(await write(client, 'rolled back')));
    kept.push(...(await commitEvent(ctx, 'committed meanwhile')));
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    kept.push(...(await write(client, 'before savepoint')));
    await client.query('SAVEPOINT s');
    lost.push(...(await write(client, 'inside savepoint')));
    await client.query('ROLLBACK TO SAVEPOINT s');
    kept.push(...(await write(client, 'after savepoint')));
    await client.query('COMMIT');

    await client.query('BEGIN');
    lost.push(...(await write(client, 'then failed')));
    await expect(client.query('SELECT 1 / 0')).rejects.toThrow();
    await client.query('ROLLBACK');
    await client.end();

    await drain(relay);
    await relay.close();
    expect(ids()).toEqual(expect.arrayContaining(kept));
    expect(ids().filter((id) => lost.includes(id))).toEqual([]);
    const inTable = await db.pool.query('SELECT 1 FROM outbox_events WHERE event_id = ANY($1)', [lost]);
    expect(inTable.rowCount).toBe(0);
  });

  it('splits a large transaction across batches, saving its place, and publishes each event once in order', async () => {
    const { relay, name, ids, published } = newRelay({ batchSize: 3 });
    await drain(relay);
    published.length = 0;
    const ctx = tenant();
    const { recorded } = await runAction(db.pool, ctx, () =>
      Promise.resolve({
        result: null,
        action: {
          action: 'test.bulk',
          actionClass: 'irreversible' as const,
          lines: [],
          events: Array.from({ length: 10 }, (_, i) => ({ type: 'test.happened', schemaVersion: 1, data: { i } })),
        },
      }),
    );

    expect(await relay.pollOnce()).toEqual({ state: 'published', count: 3, caughtUp: false });
    const mid = await db.pool.query<{ target: string | null; after_seq: string }>(
      'SELECT target::text AS target, after_seq::text AS after_seq FROM outbox_relay_positions WHERE relay = $1',
      [name],
    );
    expect(mid.rows[0]?.target).not.toBeNull();
    expect(mid.rows[0]?.after_seq).not.toBe('0');

    await relay.close();
    await drain(relay);
    await relay.close();
    expect(ids()).toEqual(recorded.eventIds);
  });

  it('keeps a second relay of the same name on standby until the first lets go', async () => {
    const first = newRelay();
    const second = newRelay({ name: first.name });
    expect((await first.relay.pollOnce()).state).toBe('published');
    expect(await second.relay.pollOnce()).toEqual({ state: 'standby' });
    await first.relay.close();
    expect((await second.relay.pollOnce()).state).toBe('published');
    await second.relay.close();
  });

  it('saves nothing when publishing fails, so the next poll publishes the same events', async () => {
    let failing = true;
    const { relay, ids, published } = newRelay({ fail: () => failing });
    failing = false;
    await drain(relay);
    published.length = 0;
    failing = true;
    const ctx = tenant();
    const events = await commitEvent(ctx, 'retried');
    await expect(relay.pollOnce()).rejects.toThrow('broker unavailable');
    await expect(relay.pollOnce()).rejects.toThrow('broker unavailable');
    failing = false;
    await drain(relay);
    await relay.close();
    expect(ids()).toEqual(events);
  });

  it('reloads its position from the database after a reconnect, never keeping the old one in memory', async () => {
    const { relay, name, ids } = newRelay();
    const ctx = tenant();
    await commitEvent(ctx, 'first');
    await drain(relay);
    const before = await db.pool.query<{ base: string }>('SELECT base::text AS base FROM outbox_relay_positions WHERE relay = $1', [name]);
    const second = await commitEvent(ctx, 'second');
    await drain(relay);
    expect(ids().filter((id) => second.includes(id))).toEqual(second);

    await db.pool.query('UPDATE outbox_relay_positions SET base = $2::text::pg_snapshot, target = NULL WHERE relay = $1', [
      name,
      before.rows[0]?.base,
    ]);
    expect(await db.terminate(`outbox-relay-${db.schema}-${name}`)).toBe(1);

    await expect(relay.pollOnce()).rejects.toThrow();
    await drain(relay);
    await relay.close();
    expect(ids().filter((id) => second.includes(id))).toEqual([...second, ...second]);
  });
});
