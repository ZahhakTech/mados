// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { applyOnce, SnapshotRelay, type OutboxEvent } from '@mados/outbox';
import { newId } from '@mados/shared';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { attackHooks, bootWithAttackTools, callDb, resetHooks } from './attack-tools.ts';

const hooks = attackHooks();
let h: Harness;

beforeAll(async () => {
  h = await bootWithAttackTools(hooks);
  await h.pools.admin.query('CREATE TABLE e2e_applied (consumer text NOT NULL, event_id uuid NOT NULL)');
  await h.pools.admin.query('GRANT INSERT, SELECT ON e2e_applied TO mados_migrator');
});
afterAll(async () => {
  await h.close();
});
afterEach(() => {
  resetHooks(hooks);
});

type Query = (...args: unknown[]) => Promise<unknown>;
type Tamper = (text: string, params: unknown[], query: Query) => Promise<unknown> | null;

function relay(name: string, publish: (events: OutboxEvent[]) => Promise<void>, tamper?: Tamper): SnapshotRelay {
  return new SnapshotRelay({
    name,
    batchSize: 3,
    publish,
    connect: async () => {
      const client = new pg.Client({ connectionString: h.database.migrator, application_name: `e2e-relay-${name}` });
      await client.connect();
      if (!tamper) return client;
      const query = client.query.bind(client) as Query;
      return new Proxy(client, {
        get(target, key, receiver) {
          if (key !== 'query') return Reflect.get(target, key, receiver) as unknown;
          return (...args: unknown[]) => {
            const text = typeof args[0] === 'string' ? args[0] : '';
            return tamper(text, (args[1] as unknown[] | undefined) ?? [], query) ?? query(...args);
          };
        },
      });
    },
  });
}

async function drain(r: SnapshotRelay): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const result = await r.pollOnce();
    if (result.state === 'published' && result.caughtUp) return;
  }
  throw new Error('the relay did not catch up');
}

async function terminate(name: string): Promise<void> {
  await h.pools.admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [`e2e-relay-${name}`]);
}

async function eventsSince(since: Date): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT event_id AS id FROM outbox_events WHERE created_at >= $1 ORDER BY txid, seq', [since]);
  return rows.map((row) => row.id);
}

const owner = () => h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');

async function addNotes(n: number): Promise<void> {
  for (let i = 0; i < n; i++) expect(await owner().call('notes.add', { body: `relay ${i}` })).toMatchObject({ ok: true });
}

function fail(message: string): never {
  throw new Error(message);
}

async function noGapAcrossAnOpenTransaction(tamper?: Tamper): Promise<void> {
  const name = `gap-${newId()}`;
  const published: string[] = [];
  const r = relay(name, (events) => Promise.resolve(void published.push(...events.map((e) => e.eventId))), tamper);
  try {
    await drain(r);
    published.length = 0;
    const since = new Date(Date.now() - 1);
    let reached: () => void = () => undefined;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    hooks.poke = async (context) => {
      const id = newId();
      await callDb(context).query(
        `INSERT INTO notes (sub_account_id, account_id, id, body, created_at, created_by_kind, created_by_id) VALUES ($1, $2, $3, 'slow', now(), 'user', 'x')`,
        [context.tenant.subAccountId, context.tenant.accountId, id],
      );
      reached();
      await gate;
      context.activity.change({ recordKind: 'note', recordId: id, before: null, after: { id }, versionBefore: null, versionAfter: 1 });
      return { result: id };
    };
    const slow = owner().call('attack.poke', {});
    await atGate;
    await addNotes(2);
    await drain(r);
    open();
    expect(await slow).toMatchObject({ ok: true });
    hooks.poke = async (context) => {
      await callDb(context).query(`INSERT INTO notes (sub_account_id, account_id, id, body, created_at, created_by_kind, created_by_id) VALUES ($1, $2, $3, 'lost', now(), 'user', 'x')`, [
        context.tenant.subAccountId,
        context.tenant.accountId,
        newId(),
      ]);
      throw new Error('rolled back on purpose');
    };
    await owner().call('attack.poke', {});
    await addNotes(1);
    await drain(r);
    const committed = await eventsSince(since);
    if (committed.length < 4) fail(`expected at least 4 committed events, found ${committed.length}`);
    const missing = committed.filter((id) => !published.includes(id));
    if (missing.length > 0) fail(`the relay never published ${missing.length} committed events`);
    if (published.length !== new Set(published).size) fail('the relay published an event twice with no restart');
    const extra = published.filter((id) => !committed.includes(id));
    if (extra.length > 0) fail(`the relay published ${extra.length} events that never committed`);
  } finally {
    await r.close();
  }
}

async function onceAcrossCrashes(consume: (event: OutboxEvent) => Promise<void>): Promise<void> {
  const name = `crash-${newId()}`;
  let crashNext = false;
  let crashes = 0;
  const delivered: string[] = [];
  const publish = async (events: OutboxEvent[]) => {
    for (const event of events) {
      delivered.push(event.eventId);
      await consume(event);
    }
    if (crashNext) {
      crashNext = false;
      crashes++;
      throw new Error('crashed after publishing');
    }
  };
  const warm = relay(name, () => Promise.resolve());
  await drain(warm);
  await warm.close();
  const since = new Date(Date.now() - 1);
  await addNotes(7);
  for (let round = 0; round < 3; round++) {
    const r = relay(name, publish);
    crashNext = true;
    await r.pollOnce().catch(() => undefined);
    await r.pollOnce().catch(() => undefined);
    await terminate(name);
    await r.close();
  }
  const last = relay(name, publish);
  await drain(last);
  await last.close();
  const committed = await eventsSince(since);
  if (crashes === 0) fail('no crash happened');
  const missing = committed.filter((id) => !delivered.includes(id));
  if (missing.length > 0) fail(`${missing.length} committed events were never delivered`);
  if (delivered.length === new Set(delivered).size) fail('no batch was delivered twice, so the crash window was not exercised');
  const { rows } = await h.pools.admin.query<{ event_id: string; n: string }>(
    `SELECT event_id, count(*) AS n FROM e2e_applied WHERE event_id = ANY($1::uuid[]) GROUP BY event_id HAVING count(*) > 1`,
    [committed],
  );
  if (rows.length > 0) fail(`the consumer applied ${rows.length} events more than once`);
}

async function reloadsPositionAfterReconnect(tamper?: Tamper): Promise<void> {
  const name = `reload-${newId()}`;
  const published: string[] = [];
  const r = relay(name, (events) => Promise.resolve(void published.push(...events.map((e) => e.eventId))), tamper);
  try {
    await drain(r);
    const { rows } = await h.pools.admin.query<{ base: string }>('SELECT base::text AS base FROM outbox_relay_positions WHERE relay = $1', [name]);
    const since = new Date(Date.now() - 1);
    await addNotes(2);
    await drain(r);
    const second = await eventsSince(since);
    await h.pools.admin.query('UPDATE outbox_relay_positions SET base = $2::text::pg_snapshot, target = NULL WHERE relay = $1', [name, rows[0]?.base]);
    await terminate(name);
    await r.pollOnce().catch(() => undefined);
    await drain(r);
    const twice = second.filter((id) => published.filter((p) => p === id).length === 2);
    if (twice.length !== second.length) fail(`after the reconnect the relay kept its own position: ${second.length - twice.length} events after the database's position were not published again`);
  } finally {
    await r.close();
  }
}

const forgetsRunning: Tamper = (text, params, query) => (text.includes('pg_visible_in_snapshot') ? query(text, ['{}', ...params.slice(1)]) : null);

function keepsPositionInMemory(): Tamper {
  let remembered: { base: string; target: string | null; after_txid: string; after_seq: string } | null = null;
  return (text, params, query) => {
    if (text.startsWith('UPDATE outbox_relay_positions')) {
      remembered = { base: String(params[1]), target: (params[2] as string | null) ?? null, after_txid: String(params[3]), after_seq: String(params[4]) };
      return null;
    }
    if (remembered && text.includes('FROM outbox_relay_positions WHERE relay')) return Promise.resolve({ rows: [remembered], rowCount: 1 });
    return query(text, params);
  };
}

const viaReceipts = (event: OutboxEvent) =>
  applyOnce(h.pools.migrator, 'e2e-consumer', event, async (tx) => {
    await tx.query(`INSERT INTO e2e_applied (consumer, event_id) VALUES ('e2e-consumer', $1)`, [event.eventId]);
  }).then(() => undefined);

const withoutReceipts = async (event: OutboxEvent) => {
  await h.pools.migrator.query(`INSERT INTO e2e_applied (consumer, event_id) VALUES ('no-receipts', $1)`, [event.eventId]);
};

describe('the relay and its consumers, on events from tool calls', () => {
  it('publish every committed event, including one whose transaction stayed open across polls, and nothing rolled back', async () => {
    await noGapAcrossAnOpenTransaction();
  });

  it('deliver a batch again after a crash between publishing and saving, and apply each event once through applyOnce', async () => {
    await onceAcrossCrashes(viaReceipts);
  });

  it('reload the position from the database after a reconnect, as after a promoted replica', async () => {
    await reloadsPositionAfterReconnect();
  });
});

describe('the relay checks catch broken variants', () => {
  it('catches a relay that forgets the transactions running at its last snapshot', async () => {
    await expect(noGapAcrossAnOpenTransaction(forgetsRunning)).rejects.toThrow(/never published \d+ committed events/);
  });

  it('catches a consumer that applies events without receipts', async () => {
    await expect(onceAcrossCrashes(withoutReceipts)).rejects.toThrow(/applied \d+ events more than once/);
  });

  it('catches a relay that keeps its position in memory across a reconnect', async () => {
    await expect(reloadsPositionAfterReconnect(keepsPositionInMemory())).rejects.toThrow(/kept its own position/);
  });
});
