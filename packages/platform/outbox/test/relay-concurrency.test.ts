// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendAction, runAction, SnapshotRelay, type OutboxEvent, type TenantContext } from '../src/index.ts';
import { createTestDb, HAS_DATABASE, tenant, type TestDb } from './db.ts';
import { createRecord } from './records.ts';

const WRITERS = 6;
const TRANSACTIONS_PER_WRITER = 60;

interface Ledger {
  committed: Set<string>;
  rolledBack: Set<string>;
  accounts: Set<string>;
}

const pause = (maxMs: number) => sleep(Math.floor(Math.random() * maxMs));

describe.skipIf(!HAS_DATABASE)('snapshot relay under concurrent writers', () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db?.drop();
  });

  function event(label: string) {
    return { type: 'test.happened', schemaVersion: 1, data: { label } };
  }

  async function writer(ctx: TenantContext, ledger: Ledger): Promise<void> {
    for (let i = 0; i < TRANSACTIONS_PER_WRITER; i++) {
      const roll = Math.random();
      if (roll < 0.3) {
        const { recorded } = await runAction(db.pool, ctx, async (tx) => ({
          result: null,
          action: { action: 'contacts.create', actionClass: 'reversible', lines: [await createRecord(tx, ctx, { i })], events: [event('quick')] },
        }));
        recorded.eventIds.forEach((id) => ledger.committed.add(id));
        continue;
      }
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        if (roll < 0.7) {
          await client.query('SELECT pg_current_xact_id()');
          await pause(25);
          const { eventIds } = await appendAction(client, ctx, { action: 'test.late', actionClass: 'irreversible', lines: [], events: [event('late')] });
          await pause(25);
          await client.query('COMMIT');
          eventIds.forEach((id) => ledger.committed.add(id));
        } else if (roll < 0.85) {
          const { eventIds } = await appendAction(client, ctx, { action: 'test.lost', actionClass: 'irreversible', lines: [], events: [event('lost')] });
          await pause(15);
          await client.query('ROLLBACK');
          eventIds.forEach((id) => ledger.rolledBack.add(id));
        } else {
          const kept = await appendAction(client, ctx, { action: 'test.kept', actionClass: 'irreversible', lines: [], events: [event('kept')] });
          await client.query('SAVEPOINT s');
          const lost = await appendAction(client, ctx, { action: 'test.lost', actionClass: 'irreversible', lines: [], events: [event('lost')] });
          await pause(10);
          await client.query('ROLLBACK TO SAVEPOINT s');
          await client.query('COMMIT');
          kept.eventIds.forEach((id) => ledger.committed.add(id));
          lost.eventIds.forEach((id) => ledger.rolledBack.add(id));
        }
      } finally {
        client.release();
      }
    }
  }

  async function writeEverything(ledger: Ledger): Promise<void> {
    const longCtx = tenant();
    ledger.accounts.add(longCtx.accountId);
    const long = await db.connect();
    await long.query('BEGIN');
    await long.query('SELECT pg_current_xact_id()');
    const early = await appendAction(long, longCtx, { action: 'test.long', actionClass: 'irreversible', lines: [], events: [event('long-early')] });

    const contexts = Array.from({ length: WRITERS }, () => tenant());
    contexts.forEach((ctx) => ledger.accounts.add(ctx.accountId));
    await Promise.all(contexts.map((ctx) => writer(ctx, ledger)));

    const late = await appendAction(long, longCtx, { action: 'test.long', actionClass: 'irreversible', lines: [], events: [event('long-late')] });
    await long.query('COMMIT');
    await long.end();
    [...early.eventIds, ...late.eventIds].forEach((id) => ledger.committed.add(id));
  }

  async function eventIdsInTable(accounts: Set<string>): Promise<Set<string>> {
    const rows = await db.pool.query<{ event_id: string }>('SELECT event_id FROM outbox_events WHERE account_id = ANY($1)', [[...accounts]]);
    return new Set(rows.rows.map((r) => r.event_id));
  }

  async function drain(relay: SnapshotRelay): Promise<void> {
    for (let i = 0; i < 10_000; i++) {
      const result = await relay.pollOnce();
      if (result.state === 'published' && result.caughtUp) return;
    }
    throw new Error('relay did not drain');
  }

  it('leaves no gap, and publishes nothing rolled back, while writers commit late and out of order', async () => {
    const ledger: Ledger = { committed: new Set(), rolledBack: new Set(), accounts: new Set() };
    const published: OutboxEvent[] = [];
    const relay = new SnapshotRelay({
      name: 'concurrent',
      batchSize: 7,
      idleMs: 1,
      connect: () => db.connect(),
      publish: (events) => {
        published.push(...events);
        return Promise.resolve();
      },
    });

    const naive = new Set<string>();
    let naiveLast = 0;
    let writing = true;
    const naiveLoop = (async () => {
      while (writing) {
        const rows = await db.pool.query<{ seq: string; event_id: string }>(
          'SELECT seq, event_id FROM outbox_events WHERE seq > $1 ORDER BY seq LIMIT 50',
          [naiveLast],
        );
        for (const row of rows.rows) {
          naive.add(row.event_id);
          naiveLast = Number(row.seq);
        }
        await sleep(2);
      }
    })();

    const stop = new AbortController();
    const running = relay.run(stop.signal);
    await writeEverything(ledger);
    writing = false;
    await naiveLoop;
    stop.abort();
    await running;
    await drain(relay);
    await relay.close();

    const mine = published.filter((e) => ledger.accounts.has(e.accountId)).map((e) => e.eventId);
    const inTable = await eventIdsInTable(ledger.accounts);
    expect(ledger.committed.size).toBeGreaterThan(WRITERS * TRANSACTIONS_PER_WRITER * 0.5);
    expect(ledger.rolledBack.size).toBeGreaterThan(0);
    expect(inTable).toEqual(ledger.committed);
    expect(new Set(mine)).toEqual(ledger.committed);
    expect(mine).toHaveLength(ledger.committed.size);
    expect(mine.filter((id) => ledger.rolledBack.has(id))).toEqual([]);
    const naiveMissed = [...ledger.committed].filter((id) => !naive.has(id) && inTable.has(id));
    expect(naiveMissed.length).toBeGreaterThan(0);
  });

  it('leaves no gap across relay crashes and restarts while writers run', async () => {
    const ledger: Ledger = { committed: new Set(), rolledBack: new Set(), accounts: new Set() };
    const published: OutboxEvent[] = [];
    const appName = `outbox-relay-${db.schema}-restarts`;
    let crashAfterPublish = false;
    let crashes = 0;
    const newRelay = () =>
      new SnapshotRelay({
        name: 'restarts',
        batchSize: 7,
        connect: () => db.connect(appName),
        publish: (events) => {
          published.push(...events);
          if (crashAfterPublish) {
            crashAfterPublish = false;
            crashes += 1;
            return Promise.reject(new Error('crashed after publishing'));
          }
          return Promise.resolve();
        },
      });

    const warm = newRelay();
    await drain(warm);
    await warm.close();
    published.length = 0;

    let writing = true;
    const restarts: string[] = [];
    const relayLoop = (async () => {
      while (writing) {
        const relay = newRelay();
        const polls = 1 + Math.floor(Math.random() * 4);
        for (let i = 0; i < polls; i++) {
          await relay.pollOnce().catch(() => undefined);
          await sleep(2);
        }
        const mode = ['terminate', 'kill-during-poll', 'crash-after-publish', 'close'][restarts.length % 4] ?? 'close';
        restarts.push(mode);
        if (mode === 'terminate') {
          await db.terminate(appName);
        } else if (mode === 'kill-during-poll') {
          await Promise.allSettled([relay.pollOnce(), db.terminate(appName)]);
          await db.terminate(appName);
        } else if (mode === 'crash-after-publish') {
          crashAfterPublish = true;
          for (let i = 0; i < 100 && crashAfterPublish; i++) {
            await relay.pollOnce().catch(() => undefined);
            await sleep(2);
          }
          crashAfterPublish = false;
          await db.terminate(appName);
        } else {
          await relay.close();
        }
      }
    })();

    await writeEverything(ledger);
    writing = false;
    await relayLoop;
    const last = newRelay();
    await drain(last);
    await last.close();

    const mine = published.filter((e) => ledger.accounts.has(e.accountId)).map((e) => e.eventId);
    const inTable = await eventIdsInTable(ledger.accounts);
    expect(restarts.length).toBeGreaterThanOrEqual(8);
    expect(crashes).toBeGreaterThan(0);
    expect(inTable).toEqual(ledger.committed);
    expect(new Set(mine)).toEqual(ledger.committed);
    expect(mine.filter((id) => ledger.rolledBack.has(id))).toEqual([]);
    const duplicates = published.length - new Set(published.map((e) => e.eventId)).size;
    expect(duplicates).toBeGreaterThanOrEqual(crashes);
    console.log(`restarts: ${restarts.length}; crashes after publishing: ${crashes}; duplicates: ${duplicates}`);
  });
});
