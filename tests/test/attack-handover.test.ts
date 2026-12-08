// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { code, ok, rest, said, JUNIPER, OWNER } from './attack-account.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
});
afterAll(async () => {
  await h.close();
});

const sub = (name: string) => h.world.subAccount(name).id;
const staff = 'Birch Admin';

describe('a handover while one of its staff also works elsewhere', () => {
  it("Birch's Admin, who also works in Cedar, still signs in to Harbor for Cedar and no longer reaches Birch there", async () => {
    const admin = h.world.user(staff).id;
    ok(await rest(h, OWNER).call('users.reach.set', { userId: admin, reach: { subAccountIds: [sub('Birch'), sub('Cedar')] } }), "Harbor lets Birch's Admin work in Cedar");
    ok(await rest(h, OWNER, 'Cedar').call('users.role.set', { userId: admin, role: { builtIn: 'admin' } }), 'and gives them the Admin Role in Cedar');
    ok(await rest(h, staff, 'Cedar').call('contacts.list', { limit: 1 }), "Birch's Admin works in Cedar before");

    await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [h.world.account('Juniper').id]);
    const offer = ok<{ id: string }>(await rest(h, OWNER).call('handovers.start', { subAccountId: sub('Birch'), toAccountId: h.world.account('Juniper').id }), 'Harbor offers Birch');
    ok(await rest(h, JUNIPER).call('handovers.accept', { id: offer.id }), 'Juniper accepts Birch');
    const { rows } = await h.pools.admin.query<{ account_id: string }>('SELECT account_id FROM sub_accounts WHERE id = $1', [sub('Birch')]);
    expect(rows[0]?.account_id, 'Birch moved').toBe(h.world.account('Juniper').id);

    const cedar = await rest(h, staff, 'Cedar').call('contacts.list', { limit: 1 });
    expect(code(cedar), `still signing in to Harbor for Cedar: ${said(cedar)}`).toBe('ok');
    expect(['not_found', 'forbidden', 'unauthenticated']).toContain(code(await rest(h, staff, 'Birch').call('contacts.list', { limit: 1 })));
  });

  it("regression: Birch's moved staff cannot sign in to Juniper at all: the copy has no sign-in subject in Juniper", async () => {
    for (const who of [staff, 'Birch Owner']) {
      const out = await h.as(who, { subAccount: 'Birch', brand: 'Juniper' }).driver('rest').call('contacts.list', { limit: 1 });
      expect(code(out), `${who} signing in to Juniper for Birch: ${said(out)}`).toBe('ok');
    }
  });
});
