// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { signedUp } from '../account/helpers-accounts.ts';
import { OWNER, rest } from '../_support/steps.ts';

const what = (outcome: Outcome) =>
  outcome.ok
    ? 'ok'
    : outcome.error.message.includes('Start a Plan to add Sub-accounts')
      ? 'start a plan'
      : outcome.error.code === 'invalid_input' && outcome.error.message.includes('The Free Plan allows 1 Sub-account open and not paused') && outcome.error.message.includes('Upgrade to the Studio Plan')
        ? 'Free holds 1: upgrade to Studio'
        : `${outcome.error.code}: ${outcome.error.message.slice(0, 160)}`;

const checks: AttackChecks = {
  async 'a Free agency attempts two client workspaces; a seeded account on no Plan adds one'({ h, expect }) {
    const email = `owner-${randomUUID().slice(0, 8)}@example.com`;
    const made = await signedUp(h, { accountName: `Free Agency ${randomUUID().slice(0, 6)}`, email });
    const plan = (await h.pools.migrator.query<{ plan_id: string | null; status: string }>('SELECT plan_id, status FROM billing.accounts WHERE account_id = $1', [made.id])).rows[0];
    const session = await h.signedIn(email, { subAccountId: null });
    const places = async () => expect.done<{ clients: { id: string; operatingBusiness?: true }[] }>(
      await session.driver('rest').call('clients.list', {}), 'read the signed-up agency workspaces',
    ).clients;
    const original = await places();
    const first = await session.driver('rest').call('clients.create', { name: 'First client', timeZone: 'Europe/London' });
    const second = await session.driver('rest').call('clients.create', { name: 'Second client', timeZone: 'Europe/London' });
    const seeded = await rest(h, OWNER, null).call('clients.create', { name: `Seeded ${randomUUID().slice(0, 6)}`, timeZone: 'Europe/London' });
    const remaining = await places();
    const ownKept = original.length === 1 && original[0]?.operatingBusiness === true && remaining.length === 1 && remaining[0]?.id === original[0].id;
    return { plan: `${plan?.plan_id ?? 'none'} ${plan?.status ?? ''}`, ownKept, first: what(first), second: what(second), seeded: what(seeded) };
  },
};

export default checks;
