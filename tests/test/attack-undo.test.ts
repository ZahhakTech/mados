// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { undoAction, type RecordRef, type UndoTarget } from '@mados/outbox';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';

let h: Harness;

beforeAll(async () => {
  const { boot } = await import('../src/index.ts');
  h = await boot();
});
afterAll(async () => {
  await h.close();
});

const notesTarget: UndoTarget = {
  async lockVersion(tx, ref: RecordRef) {
    const { rows } = await tx.query<{ version: string }>('SELECT version::text AS version FROM notes WHERE sub_account_id = $1 AND id = $2 FOR UPDATE', [
      ref.subAccountId,
      ref.recordId,
    ]);
    return rows[0] ? Number(rows[0].version) : null;
  },
  async restore(tx, ref, state) {
    const removedAt = state === null ? new Date().toISOString() : (state['removedAt'] as string | null);
    const { rows } = await tx.query<{ version: string }>(
      'UPDATE notes SET removed_at = $3, version = version + 1 WHERE sub_account_id = $1 AND id = $2 RETURNING version::text AS version',
      [ref.subAccountId, ref.recordId, removedAt],
    );
    return { version: Number(rows[0]?.version ?? 0) };
  },
};

async function removedNote(): Promise<{ id: string; entry: string }> {
  const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
  const added = await owner.call('notes.add', { body: 'to undo' });
  if (!added.ok) throw new Error(JSON.stringify(added));
  const id = (added.data as { id: string }).id;
  expect(await owner.call('notes.remove', { id })).toMatchObject({ ok: true });
  const { rows } = await h.pools.admin.query<{ entry: string }>(
    `SELECT a.id AS entry FROM activity_log a JOIN activity_log_lines l ON l.account_id = a.account_id AND l.entry_id = a.id
     WHERE l.record_id = $1 AND a.action = 'notes.remove'`,
    [id],
  );
  const entry = rows[0]?.entry;
  if (!entry) throw new Error('no entry for the removal');
  return { id, entry };
}

const removedAt = async (id: string) => (await h.pools.admin.query<{ r: Date | null }>('SELECT removed_at AS r FROM notes WHERE id = $1', [id])).rows[0]?.r ?? null;

describe('undo through the tools', () => {
  it('restores a removed note once, however many restores race, and refuses a second', async () => {
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' });
    const { id } = await removedNote();
    const outcomes = await Promise.all([
      ...Array.from({ length: 3 }, () => owner.driver('rest').call('notes.restore', { id })),
      owner.driver('cli').call('notes.restore', { id }),
      h.assistant('Owner of Harbor', { subAccount: 'Acme' }).driver('mcp').call('notes.restore', { id }),
    ]);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    for (const o of outcomes.filter((x) => !x.ok)) expect(o).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    const entries = await h.pools.admin.query<{ n: string }>(
      `SELECT count(*) AS n FROM activity_log a JOIN activity_log_lines l ON l.account_id = a.account_id AND l.entry_id = a.id
       WHERE l.record_id = $1 AND a.action = 'notes.restore'`,
      [id],
    );
    expect(entries.rows[0]?.n).toBe('1');
  });

  it('refuses to undo a note from another Sub-account or Account, as if it did not exist', async () => {
    const { id } = await removedNote();
    for (const who of [h.as('Lee', { subAccount: 'Birch' }), h.as('Owner of Juniper', { subAccount: 'Juniper' }), h.assistant('Lee', { subAccount: 'Birch' })]) {
      for (const driver of who.drivers) expect(await driver.call('notes.restore', { id }), `${who.label} ${driver.surface}`).toMatchObject({ ok: false, error: { code: 'not_found' } });
    }
    expect(await removedAt(id)).not.toBeNull();
  });
});

describe('undoAction', () => {
  it(
    'regression: undoAction cannot run as the app role: it opens its own transaction without entering the tenant, and locks the entry FOR UPDATE, which the append-only Activity log does not grant',
    async () => {
      const { id, entry } = await removedNote();
      const owner = await h.tenant('Owner of Harbor', 'Acme');
      await expect(undoAction(h.pools.app, owner, entry, notesTarget)).resolves.toMatchObject({ ok: true });
      expect(await removedAt(id)).toBeNull();
    },
  );

  it(
    "regression: on the migration role, the only one it can run on, undoAction in Account scope undoes an entry in a Sub-account outside the User's reach",
    async () => {
      const { id, entry } = await removedNote();
      const lee = await h.tenant('Lee', null);
      const result = await undoAction(h.pools.migrator, lee, entry, notesTarget);
      expect(result).toEqual({ ok: false, reason: 'not-found' });
      expect(await removedAt(id)).not.toBeNull();
    },
  );

  it('finds no entry of another Account or another Sub-account', async () => {
    const { id, entry } = await removedNote();
    for (const ctx of [await h.tenant('Owner of Juniper', 'Juniper'), await h.tenant('Owner of Juniper', null), await h.tenant('Owner of Harbor', 'Birch')]) {
      expect(await undoAction(h.pools.migrator, ctx, entry, notesTarget)).toEqual({ ok: false, reason: 'not-found' });
    }
    expect(await removedAt(id)).not.toBeNull();
  });

  it('undoes an entry at most once, even when undos race', async () => {
    const { id, entry } = await removedNote();
    const owner = await h.tenant('Owner of Harbor', 'Acme');
    const results = await Promise.all(Array.from({ length: 4 }, () => undoAction(h.pools.migrator, owner, entry, notesTarget)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    for (const r of results.filter((x) => !x.ok)) expect(r).toEqual({ ok: false, reason: 'already-undone' });
    expect(await removedAt(id)).toBeNull();
    expect(await undoAction(h.pools.migrator, owner, entry, notesTarget)).toEqual({ ok: false, reason: 'already-undone' });
  });

  it('reports a conflict and changes nothing when the note changed after the entry', async () => {
    const { id, entry } = await removedNote();
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    expect(await owner.call('notes.restore', { id })).toMatchObject({ ok: true });
    const ctx = await h.tenant('Owner of Harbor', 'Acme');
    expect(await undoAction(h.pools.migrator, ctx, entry, notesTarget)).toMatchObject({ ok: false, reason: 'conflict' });
    expect(await removedAt(id)).toBeNull();
  });
});
