// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { ToolError } from '@mados/tools';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { attackHooks, bootWithAttackTools, callDb, resetHooks } from './attack-tools.ts';
import { oneEntryAndNoticePerWrite } from './attack-checks.ts';

const hooks = attackHooks();
let h: Harness;

beforeAll(async () => {
  h = await bootWithAttackTools(hooks);
});
afterAll(async () => {
  await h.close();
});
afterEach(async () => {
  resetHooks(hooks);
  await h.clearFaults();
  await h.pools.admin.query('DROP TRIGGER IF EXISTS e2e_fail_outbox ON outbox_events');
});

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>(sql, params);
  return Number(rows[0]?.n ?? 0);
}

const acme = () => h.world.subAccount('Acme').id;
const notesIn = (sub: string) => count('SELECT count(*) AS n FROM notes WHERE sub_account_id = $1', [sub]);
const entriesIn = (sub: string) => count('SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1', [sub]);
const eventsIn = (sub: string) => count('SELECT count(*) AS n FROM outbox_events WHERE sub_account_id = $1', [sub]);

async function insertNote(context: Parameters<typeof hooks.peek>[0]): Promise<string> {
  const id = newId();
  await callDb(context).query(
    `INSERT INTO notes (sub_account_id, account_id, id, body, created_at, created_by_kind, created_by_id)
     VALUES ($1, $2, $3, 'written by a read', now(), 'user', 'attack')`,
    [context.tenant.subAccountId, context.tenant.accountId, id],
  );
  return id;
}

describe('a change and its Activity log entry and events commit together', () => {
  it(
    'regression: a read tool runs in a read-write transaction, so a change it makes commits with no Activity log entry and no outbox event',
    async () => {
      const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
      const before = { notes: await notesIn(acme()), entries: await entriesIn(acme()), events: await eventsIn(acme()) };
      hooks.peek = async (context) => ({ result: await insertNote(context) });
      await owner.call('attack.peek', {});
      expect({ notes: await notesIn(acme()), entries: await entriesIn(acme()), events: await eventsIn(acme()) }).toEqual(before);
    },
  );

  it('keeps neither the change nor its entry when its outbox events cannot be written', async () => {
    await h.pools.admin.query(`CREATE OR REPLACE FUNCTION e2e_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'e2e: the harness refused this outbox event on purpose'; END $$`);
    await h.pools.admin.query('CREATE TRIGGER e2e_fail_outbox BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION e2e_fail_outbox()');
    const before = { notes: await notesIn(acme()), entries: await entriesIn(acme()), events: await eventsIn(acme()) };
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' });
    for (const driver of owner.drivers) {
      const outcome = await driver.call('notes.add', { body: `lost over ${driver.surface}` });
      expect(outcome).toMatchObject({ ok: false, error: { code: 'internal' } });
    }
    expect({ notes: await notesIn(acme()), entries: await entriesIn(acme()), events: await eventsIn(acme()) }).toEqual(before);
  });

  it('keeps nothing from a write that fails after its change, and its operation id stays free for the retry', async () => {
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    const before = { notes: await notesIn(acme()), entries: await entriesIn(acme()), events: await eventsIn(acme()) };
    hooks.poke = async (context) => {
      await insertNote(context);
      throw new ToolError({ code: 'invalid_input', message: 'refused after the change' });
    };
    const operationId = `attack-${newId()}`;
    expect(await owner.call('attack.poke', {}, { operationId })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    hooks.poke = async () => Promise.reject(new Error('a secret detail that must not leak'));
    expect(await owner.call('attack.poke', {}, { operationId })).toEqual({
      ok: false,
      status: 500,
      error: { code: 'internal', message: 'Something went wrong on our side.' },
    });
    expect({ notes: await notesIn(acme()), entries: await entriesIn(acme()), events: await eventsIn(acme()) }).toEqual(before);
    expect(await count('SELECT count(*) AS n FROM tool_operations WHERE operation_id = $1', [operationId])).toBe(0);

    hooks.poke = async (context) => {
      const id = await insertNote(context);
      context.activity.change({ recordKind: 'note', recordId: id, before: null, after: { id }, versionBefore: null, versionAfter: 1 });
      return { result: id };
    };
    const done = await owner.call('attack.poke', {}, { operationId });
    expect(done).toMatchObject({ ok: true, operation: { id: operationId, replayed: false } });
    expect(await notesIn(acme())).toBe(before.notes + 1);
  });

  it('refuses a write that records nothing, keeping its change out', async () => {
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    const before = await notesIn(acme());
    hooks.poke = async (context) => ({ result: await insertNote(context) });
    expect(await owner.call('attack.poke', {})).toMatchObject({ ok: false, error: { code: 'internal' } });
    expect(await notesIn(acme())).toBe(before);
  });

  it('gives every committed write one entry, a line and a change notice per changed Record, all naming the caller', async () => {
    await oneEntryAndNoticePerWrite(h);
  });
});
