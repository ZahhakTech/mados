// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { applyOnce, pruneOutbox, pruneReceipts, type OutboxEvent } from '@mados/outbox';
import { newId } from '@mados/shared';
import type { PermissionCheck, ToolContext } from '@mados/tools';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { attackHooks, bootWithAttackTools, callDb, resetHooks } from './attack-tools.ts';

const hooks = attackHooks();
let h: Harness;
let allowAll = false;
const permissions = (check: PermissionCheck): PermissionCheck => ({
  check: (request) => (allowAll ? Promise.resolve({ outcome: 'allow' }) : check.check(request)),
});

beforeAll(async () => {
  h = await bootWithAttackTools(hooks, { permissions });
});
afterAll(async () => {
  await h.close();
});
afterEach(() => {
  resetHooks(hooks);
  allowAll = false;
});

const sub = (name: string) => h.world.subAccount(name).id;

async function insertNote(context: ToolContext, subAccountId: string): Promise<string> {
  const id = newId();
  await callDb(context).query(
    `INSERT INTO notes (sub_account_id, account_id, id, body, created_at, created_by_kind, created_by_id) VALUES ($1, $2, $3, 'outbox', now(), 'user', 'x')`,
    [subAccountId, context.tenant.accountId, id],
  );
  return id;
}

async function entryOf(recordId: string) {
  const { rows } = await h.pools.admin.query<{ id: string; sub_account_id: string | null; principal_kind: string; principal_id: string }>(
    `SELECT a.id, a.sub_account_id, a.principal_kind, a.principal_id FROM activity_log a
     JOIN activity_log_lines l ON l.account_id = a.account_id AND l.entry_id = a.id WHERE l.record_id = $1`,
    [recordId],
  );
  return rows;
}

describe('what a write records', () => {
  it('a tombstone for a Record it deleted, and its business events with their facts', async () => {
    hooks.poke = async (context) => {
      const id = await insertNote(context, sub('Acme'));
      context.activity.change({ recordKind: 'note', recordId: id, before: { id }, after: null, versionBefore: 1, versionAfter: 2 });
      context.activity.event({ type: 'note.purged', schemaVersion: 2, recordKind: 'note', recordId: id, data: { reason: 'test' } });
      return { result: id };
    };
    const done = await h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest').call('attack.poke', {});
    if (!done.ok) throw new Error(JSON.stringify(done));
    const id = (done.data as { result: string }).result;
    const { rows } = await h.pools.admin.query<{ kind: string; tombstone: boolean; record_version: string | null; event_type: string | null; schema_version: number | null; data: unknown }>(
      `SELECT kind, tombstone, record_version::text, event_type, schema_version, data FROM outbox_events WHERE record_id = $1 ORDER BY seq`,
      [id],
    );
    expect(rows).toEqual([
      { kind: 'change', tombstone: true, record_version: '2', event_type: null, schema_version: null, data: null },
      { kind: 'business', tombstone: false, record_version: null, event_type: 'note.purged', schema_version: 2, data: { reason: 'test' } },
    ]);
  });

  it('in Account scope, one entry with a line and a change notice in each Sub-account it touched', async () => {
    hooks.poke = async (context) => {
      const ids: string[] = [];
      for (const name of ['Acme', 'Birch']) {
        const id = await insertNote(context, sub(name));
        context.activity.change({ recordKind: 'note', recordId: id, subAccountId: sub(name), before: null, after: { id }, versionBefore: null, versionAfter: 1 });
        ids.push(id);
      }
      return { result: ids };
    };
    const done = await h.as('Owner of Harbor', { subAccount: null }).driver('rest').call('attack.poke', {});
    if (!done.ok) throw new Error(JSON.stringify(done));
    const [acme, birch] = (done.data as { result: string[] }).result;
    const entries = [...(await entryOf(acme ?? '')), ...(await entryOf(birch ?? ''))];
    expect(new Set(entries.map((e) => e.id)).size).toBe(1);
    expect(entries[0]?.sub_account_id).toBeNull();
    const { rows } = await h.pools.admin.query<{ record_id: string; sub_account_id: string }>(
      `SELECT record_id, sub_account_id FROM outbox_events WHERE activity_id = $1 ORDER BY sub_account_id`,
      [entries[0]?.id],
    );
    expect(new Map(rows.map((r) => [r.record_id, r.sub_account_id]))).toEqual(new Map([[acme, sub('Acme')], [birch, sub('Birch')]]));
  });

  it('nothing at all when a line names a Sub-account outside the call: another Sub-account, or one beyond the User’s reach', async () => {
    const before = Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM notes')).rows[0]?.n);
    hooks.poke = async (context) => {
      const id = await insertNote(context, context.tenant.subAccountId ?? sub('Birch'));
      context.activity.change({ recordKind: 'note', recordId: id, subAccountId: sub('Acme'), before: null, after: { id }, versionBefore: null, versionAfter: 1 });
      return { result: id };
    };
    expect(await h.as('Owner of Harbor', { subAccount: 'Birch' }).driver('rest').call('attack.poke', {})).toMatchObject({ ok: false, error: { code: 'internal' } });
    expect(await h.as('Lee', { subAccount: null }).driver('rest').call('attack.poke', {})).toMatchObject({ ok: false, error: { code: 'internal' } });
    expect(Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM notes')).rows[0]?.n)).toBe(before);
  });

  it('names a workflow AI step as the principal of its entry', async () => {
    allowAll = true;
    hooks.poke = async (context) => {
      const id = await insertNote(context, sub('Acme'));
      context.activity.change({ recordKind: 'note', recordId: id, before: null, after: { id }, versionBefore: null, versionAfter: 1 });
      return { result: id };
    };
    const tenant = { ...(await h.tenant('Owner of Harbor', 'Acme')), principal: { kind: 'workflow-ai-step' as const, id: 'step-1' } };
    const done = await h.runtime.run('attack.poke', {}, { tenant, surface: 'workflow', operationId: `step-${newId()}` });
    if (!done.ok) throw new Error(JSON.stringify(done));
    expect(await entryOf((done.data as { result: string }).result)).toMatchObject([{ principal_kind: 'workflow-ai-step', principal_id: 'step-1' }]);
  });
});

describe('retention', () => {
  it('prunes outbox rows after 7 days and receipts after 8, keeping younger ones', async () => {
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    const ids: string[] = [];
    for (const body of ['old', 'young']) {
      const done = await owner.call('notes.add', { body: `retention ${body}` });
      if (!done.ok) throw new Error(JSON.stringify(done));
      ids.push((done.data as { id: string }).id);
    }
    const { rows } = await h.pools.admin.query<OutboxEvent & { event_id: string; account_id: string; sub_account_id: string | null }>(
      'SELECT event_id, account_id, sub_account_id FROM outbox_events WHERE record_id = ANY($1::uuid[]) ORDER BY seq',
      [ids],
    );
    const [old, young] = rows.map((r) => ({ eventId: r.event_id, accountId: r.account_id, subAccountId: r.sub_account_id }));
    if (!old || !young) throw new Error('no events');
    for (const event of [old, young]) expect(await applyOnce(h.pools.migrator, 'retention', event, () => Promise.resolve())).toBe('applied');
    await h.pools.admin.query(`UPDATE outbox_receipts SET applied_at = now() - interval '8 days 1 minute' WHERE event_id = $1`, [old.eventId]);
    await h.pools.admin.query(`UPDATE outbox_events SET created_at = now() - interval '7 days 1 minute' WHERE event_id = $1`, [old.eventId]);
    expect(await pruneReceipts(h.pools.migrator)).toBe(1);
    expect(await pruneOutbox(h.pools.migrator)).toBe(1);
    const left = await h.pools.admin.query<{ event_id: string }>('SELECT event_id FROM outbox_events WHERE event_id = ANY($1::uuid[])', [[old.eventId, young.eventId]]);
    expect(left.rows.map((r) => r.event_id)).toEqual([young.eventId]);
    expect(await applyOnce(h.pools.migrator, 'retention', young, () => Promise.resolve())).toBe('duplicate');
  });
});
