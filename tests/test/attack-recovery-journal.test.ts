// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest, OWNER } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function journaledSince(seq: number): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ event_type: string }>('SELECT event_type FROM recovery.journal WHERE seq > $1 ORDER BY seq', [seq]);
  return rows.map((r) => r.event_type);
}

const lastSeq = async () => Number((await h.pools.admin.query<{ n: string | null }>('SELECT max(seq)::text AS n FROM recovery.journal')).rows[0]?.n ?? 0);

describe('the recovery journal', () => {
  it('regression: every journaled event type has an applier a restore runs again', async () => {
    const { rows } = await h.pools.admin.query<{ event_type: string; applier: string | null }>('SELECT event_type, applier::text AS applier FROM recovery.journal_types ORDER BY event_type');
    expect(rows.length, 'journaled types').toBeGreaterThan(5);
    expect(rows.filter((r) => r.applier === null).map((r) => r.event_type)).toEqual([]);
  });

  it('regression: revoking and rotating a key and removing a staff User each write their journal entry', async () => {
    const owner = rest(h, OWNER, null);
    const start = await lastSeq();
    const revoked = ok<{ key: { id: string } }>(await owner.call('keys.create', { name: `journal ${newId().slice(-6)}`, kind: 'master' }), 'a key to revoke');
    ok(await owner.call('keys.revoke', { id: revoked.key.id }), 'revoking it');
    const rotated = ok<{ key: { id: string } }>(await owner.call('keys.create', { name: `journal ${newId().slice(-6)}`, kind: 'master' }), 'a key to rotate');
    ok(await owner.call('keys.rotate', { id: rotated.key.id }), 'rotating it');
    const kim = h.world.user('Kim');
    ok(await owner.call('users.remove', { userId: kim.id }), 'removing Kim');
    try {
      const written = await journaledSince(start);
      expect(['keys.revoked', 'keys.rotated', 'users.removed'].filter((t) => !written.includes(t)), `journaled since: ${written.join(', ')}`).toEqual([]);
    } finally {
      ok(await owner.call('users.restore', { userId: kim.id }), 'restoring Kim');
    }
  });
});
