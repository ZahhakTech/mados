// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { OWNER, bootPhone, buy, ok, rest } from './attack-phone.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootPhone();
}, 10 * 60_000);
afterAll(async () => {
  await Promise.race([h?.close(), new Promise((resolve) => setTimeout(resolve, 60_000))]);
});

function within<T>(work: Promise<T>, ms: number): Promise<T | 'stuck'> {
  return Promise.race([work, new Promise<'stuck'>((resolve) => setTimeout(() => resolve('stuck'), ms))]);
}

describe('numbers moved at once', () => {
  it('regression: ten numbers moved at once into Sub-accounts with no carrier account take every database connection and never finish', async () => {
    const owner = rest(h, OWNER, null);
    const numbers = [];
    for (let i = 0; i < 10; i++) numbers.push(await buy(h, 'Acme'));
    const targets: string[] = [];
    for (let i = 0; i < 10; i++) targets.push(ok<{ id: string }>(await owner.call('clients.create', { name: `Mover ${i} ${randomUUID().slice(0, 6)}`, timeZone: 'Europe/London' }), 'adding a client').id);
    const moves = numbers.map((n, i) => owner.call('phone-numbers.move', { id: n.id, toSubAccountId: targets[i] ?? '' }));
    const answered = await within(Promise.all(moves), 90_000);
    const results = answered === 'stuck' ? 'stuck' : answered.map((r: Outcome) => (r.ok ? 'ok' : r.error.code));
    expect(results).toEqual(Array.from({ length: 10 }, () => 'ok'));
    const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM phone.objects WHERE kind = 'number' AND id = ANY($1::uuid[]) AND sub_account_id = ANY($2::uuid[])", [numbers.map((n) => n.id), targets]);
    expect(Number(rows[0]?.n)).toBe(10);
  }, 5 * 60_000);
});

describe("an undo at Account scope that puts back a Sub-account's gated connection", () => {
  interface Channel { id: string; address: string | null; status: string; disconnectedAt: string | null }
  const state = (c: Channel) => (c.disconnectedAt === null && c.status !== 'disconnected' ? 'live' : c.status);
  async function channelsOf(subAccount: string, number: string): Promise<Channel[]> {
    const listed = ok<{ channelAccounts: Channel[] }>(await rest(h, `${subAccount} Admin`, subAccount).call('channel-accounts.list', { includeDisconnected: true }), `listing ${subAccount}'s Channel accounts`);
    return listed.channelAccounts.filter((c) => c.address === number);
  }

  it("the Owner moves Acme's number into Birch at Account scope and undoes it: the number is Acme's again, Acme's Channel account for it connected and Birch's not", async () => {
    const owner = rest(h, OWNER, null);
    const n = await buy(h, 'Acme');
    const birch = h.world.subAccount('Birch').id;
    const moved = await owner.call('phone-numbers.move', { id: n.id, toSubAccountId: birch });
    const entryId = moved.ok ? moved.operation?.entryId : undefined;
    expect(entryId, `the move leaves an entry to undo: ${JSON.stringify(moved).slice(0, 300)}`).toBeTruthy();
    expect((await channelsOf('Birch', n.number)).map(state), "after the move Birch's Channel account for it is connected").toContain('live');
    const undone = await owner.call('activity-log.undo', { entryId: entryId ?? '' });
    expect(undone.ok, `the Owner's undo at Account scope succeeds: ${JSON.stringify(undone).slice(0, 400)}`).toBe(true);
    const { rows } = await h.pools.admin.query<{ sub_account_id: string }>("SELECT sub_account_id FROM phone.objects WHERE kind = 'number' AND id = $1", [n.id]);
    expect(rows[0]?.sub_account_id, 'the number is back in Acme').toBe(h.world.subAccount('Acme').id);
    expect((await channelsOf('Acme', n.number)).map(state), "Acme's Channel account for it is connected again").toContain('live');
    expect((await channelsOf('Birch', n.number)).map(state), "Birch's is not").not.toContain('live');
  }, 5 * 60_000);
});
