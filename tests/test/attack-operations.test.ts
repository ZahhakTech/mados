// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { DERIVED_REPLAY_NOTE } from '@mados/tools';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import type { Outcome } from '../src/drivers.ts';
import { attackHooks, bootWithAttackTools, callDb, resetHooks } from './attack-tools.ts';
import { idsKeptApart, sameIdActsOnce } from './attack-checks.ts';

const hooks = attackHooks();
let h: Harness;

beforeAll(async () => {
  h = await bootWithAttackTools(hooks);
});
afterAll(async () => {
  await h.close();
});
afterEach(() => {
  resetHooks(hooks);
});

const opId = () => `attack-${newId()}`;
const notesWithBody = async (body: string) =>
  Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM notes WHERE body = $1', [body])).rows[0]?.n ?? 0);
const dataOf = (outcome: Outcome) => (outcome.ok ? (outcome.data as { id: string }) : null);

function pokeAddsNotes(): void {
  hooks.poke = async (context, input) => {
    const id = newId();
    await callDb(context).query(
      `INSERT INTO notes (sub_account_id, account_id, id, body, created_at, created_by_kind, created_by_id)
       VALUES ($1, $2, $3, $4, now(), $5, $6)`,
      [context.tenant.subAccountId, context.tenant.accountId, id, typeof input['note'] === 'string' ? input['note'] : 'poke', context.tenant.principal.kind, context.tenant.principal.id],
    );
    context.activity.change({ recordKind: 'note', recordId: id, before: null, after: { id }, versionBefore: null, versionAfter: 1 });
    return { result: id };
  };
}

describe('operation ids', () => {
  it('acts once when the same id arrives several times at once, and every reply carries the one result', async () => {
    await sameIdActsOnce(h);
  });

  it("keeps one principal's id apart from another's, from another Grant of the same User, and from another Sub-account", async () => {
    await idsKeptApart(h);
  });

  it('checks rights afresh on a replay: an id cannot fetch a saved result once the caller lost reach or the right', async () => {
    const sam = h.as('Sam', { subAccount: 'Acme' }).driver('rest');
    const samId = h.world.user('Sam').id;
    const acme = h.world.subAccount('Acme');
    const operationId = opId();
    const first = await sam.call('notes.add', { body: `rights ${operationId}` }, { operationId });
    expect(first).toMatchObject({ ok: true });

    await h.pools.admin.query('DELETE FROM user_reach WHERE user_id = $1 AND sub_account_id = $2', [samId, acme.id]);
    try {
      const again = await sam.call('notes.add', { body: `rights ${operationId}` }, { operationId });
      expect(again.ok).toBe(false);
      expect(JSON.stringify(again)).not.toContain(dataOf(first)?.id ?? 'none');
    } finally {
      await h.pools.admin.query('INSERT INTO user_reach (sub_account_id, account_id, user_id) VALUES ($1, $2, $3)', [acme.id, acme.accountId, samId]);
    }

    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const viaGrant = await assistant.driver('mcp').call('notes.add', { body: `grant ${operationId}` }, { operationId });
    expect(viaGrant).toMatchObject({ ok: true });
    assistant.grant.revoked = true;
    const revoked = await assistant.driver('mcp').call('notes.add', { body: `grant ${operationId}` }, { operationId });
    expect(revoked).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('frees an id whose call failed, so a retry with it acts', async () => {
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    const added = dataOf(await owner.call('notes.add', { body: 'to restore' }));
    if (!added) throw new Error('setup failed');
    const operationId = opId();
    expect(await owner.call('notes.restore', { id: added.id }, { operationId })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await owner.call('notes.remove', { id: added.id })).toMatchObject({ ok: true });
    expect(await owner.call('notes.restore', { id: added.id }, { operationId })).toMatchObject({ ok: true, operation: { replayed: false } });
  });

  it('derives an id for an irreversible call sent without one: the same input replays, other input, another principal or another Sub-account acts', async () => {
    pokeAddsNotes();
    const note = `derived ${newId()}`;
    const mine = h.assistant('Owner of Harbor', { subAccount: 'Acme' }).driver('mcp');
    const first = await mine.call('attack.poke', { note });
    expect(first).toMatchObject({ ok: true, operation: { derived: true, replayed: false } });
    const again = await mine.call('attack.poke', { note });
    expect(again).toMatchObject({ ok: true, data: first.ok ? first.data : null, operation: { derived: true, replayed: true, note: DERIVED_REPLAY_NOTE } });
    expect(await mine.call('attack.poke', { note: `${note} other` })).toMatchObject({ ok: true, operation: { replayed: false } });
    expect(await h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp').call('attack.poke', { note })).toMatchObject({ ok: true, operation: { replayed: false } });
    expect(await h.assistant('Owner of Harbor', { subAccount: 'Birch' }).driver('mcp').call('attack.poke', { note })).toMatchObject({
      ok: true,
      operation: { replayed: false },
    });
    expect(await notesWithBody(note)).toBe(3);
  });
});
