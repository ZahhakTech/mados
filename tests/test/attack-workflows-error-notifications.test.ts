// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, asRole, code, entryOf, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Setting {
  enabled: boolean;
  admins: boolean;
  userIds: string[];
}

const get = async (subAccount = 'Acme') => ok<Setting>(await rest(h, OWNER, subAccount).call('workflows.error-notifications.get', {}), `reading ${subAccount}'s setting`);

describe('workflow error notifications', () => {
  it('a User of Birch only cannot be named in Acme; the setting is unchanged', async () => {
    const before = await get();
    const out = await rest(h, OWNER).call('workflows.error-notifications.set', { enabled: true, userIds: [h.world.user('Lee').id] });
    expect(code(out), "naming Lee, who works only in Birch").toBe('invalid_input');
    expect(JSON.stringify(out), 'the refusal names the field').toContain('userIds.0');
    expect(await get(), 'nothing changed').toEqual(before);
  });

  it('a Role with every Workflows right but manage-settings cannot change it', async () => {
    const before = await get();
    const spec = { rights: { workflows: ROLE_ACTIONS.filter((a) => a !== 'manage-settings'), contacts: ROLE_ACTIONS } };
    const out = await asRole(h, 'Kim', spec, async () => rest(h, 'Kim').call('workflows.error-notifications.set', { enabled: !before.enabled }));
    expect(code(out), 'Kim switching it').toBe('forbidden');
    expect(await get(), 'nothing changed').toEqual(before);
  });

  it("Acme's setting is its own: switching it on in Acme leaves Birch's off", async () => {
    const birch = await get('Birch');
    ok(await rest(h, OWNER).call('workflows.error-notifications.set', { enabled: true, userIds: [h.world.user('Sam').id] }), "switching Acme's on");
    expect(await get('Birch'), "Birch's is unchanged").toEqual(birch);
    expect(JSON.stringify(await get('Birch')), "Birch's names no User of Acme").not.toContain(h.world.user('Sam').id);
  });

  it('an undo of a change puts the setting back as it was', async () => {
    const before = await get();
    const sam = h.world.user('Sam').id;
    const kim = h.world.user('Kim').id;
    const target = { enabled: !before.enabled, admins: !before.admins, userIds: before.userIds.includes(kim) ? [sam] : [kim] };
    ok(await rest(h, OWNER).call('workflows.error-notifications.set', target), 'changing it');
    expect(await get(), 'guard: it changed').toEqual(target);
    const sub = h.world.subAccount('Acme');
    const entry = await entryOf(h, 'workflows.error-notifications.set', sub.id);
    ok(await rest(h, OWNER).call('activity-log.undo', { entryId: entry }), 'undoing the change');
    expect(await get(), 'it is back as it was').toEqual(before);
  });
});
