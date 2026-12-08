// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STALE_PERMISSIONS, canSeeRecord, visibilityFor, type Role, type RoleRef } from '@mados/roles';
import type { TenantContext } from '@mados/shared';
import { ToolError } from '@mados/tools';
import { boot, type Harness, type Outcome, type Session } from '../../src/index.ts';
import { FORBIDDEN, NOT_FOUND, SURFACES, noteId } from './support.ts';

let h: Harness;

beforeEach(async () => {
  h = await boot();
});

afterEach(async () => {
  await h.close();
});

const id = (name: string): string => h.world.user(name).id;

function everyWay(user: string, subAccount: string): Session[] {
  return [h.as(user, { subAccount }), h.assistant(user, { subAccount })];
}

async function callEverywhere(user: string, subAccount: string, tool: string, input: unknown): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (const session of everyWay(user, subAccount)) for (const driver of session.drivers) outcomes.push(await driver.call(tool, input));
  expect(outcomes).toHaveLength(SURFACES.length);
  return outcomes;
}

async function refusal(work: Promise<unknown>): Promise<{ code: string; message: string }> {
  const error = await work.then(
    () => null,
    (err: unknown) => err,
  );
  if (!(error instanceof ToolError)) throw new Error(`expected a refusal, got ${error === null ? 'success' : error instanceof Error ? error.message : 'a non-error'}`);
  return error.body;
}

async function accountRole(name: string, rights: Record<string, string[]>, extra: { onlyAssigned?: boolean; hiddenFields?: string[] } = {}): Promise<Role> {
  return h.roles.create(await h.tenant('Owner of Harbor', null), { name, rights, ...extra });
}

async function giveAccountRole(user: string, ref: RoleRef): Promise<void> {
  await h.roles.assign(await h.tenant('Owner of Harbor', null), id(user), ref);
}

const seedRole = async (name: string): Promise<Role> => {
  const found = (await h.roles.list(await h.tenant('Owner of Harbor', null))).find((role) => role.name === name);
  if (!found?.id) throw new Error(`no Role ${name}`);
  return found;
};

describe('a Role change', () => {
  it('reaches the very next call on REST, the CLI and MCP', async () => {
    expect((await callEverywhere('Kim', 'Acme', 'notes.add', { body: 'before' })).every((o) => o.ok)).toBe(true);
    const reader = await accountRole('Note reader', { notes: ['view'] });
    await giveAccountRole('Kim', { roleId: reader.id ?? '' });
    for (const outcome of await callEverywhere('Kim', 'Acme', 'notes.add', { body: 'after' })) expect(outcome).toMatchObject(FORBIDDEN);
    const samsNote = noteId(await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('notes.add', { body: "Sam's" }));
    for (const outcome of await callEverywhere('Kim', 'Acme', 'notes.get', { id: samsNote })) expect(outcome).toMatchObject({ ok: true });
  });

  it('to the rights of a Role someone holds reaches them at once, without a new assignment', async () => {
    const reader = await accountRole('Note reader', { notes: ['view'] });
    await giveAccountRole('Kim', { roleId: reader.id ?? '' });
    for (const outcome of await callEverywhere('Kim', 'Acme', 'notes.add', { body: 'x' })) expect(outcome).toMatchObject(FORBIDDEN);
    await h.roles.update(await h.tenant('Owner of Harbor', null), reader.id ?? '', { rights: { notes: ['view', 'create'] } });
    for (const outcome of await callEverywhere('Kim', 'Acme', 'notes.add', { body: 'x' })) expect(outcome).toMatchObject({ ok: true });
  });
});

describe('a stale permission version', () => {
  async function run(tenant: TenantContext, tool = 'notes.add', input: unknown = { body: 'x' }) {
    return h.runtime.run(tool, input, { tenant, surface: 'rest' });
  }

  it('is refused after a Role change, for the User and for an assistant acting for them; a fresh one follows the new Role', async () => {
    const stale = await h.tenant('Kim', 'Acme');
    const assistant = h.assistant('Kim', { subAccount: 'Acme' });
    const staleAgent: TenantContext = { ...stale, principal: assistant.principal };
    expect(await run(stale)).toMatchObject({ ok: true });
    expect(await run(staleAgent)).toMatchObject({ ok: true });
    const wider = await accountRole('Wider', { notes: ['view', 'create', 'edit', 'delete'] });
    await giveAccountRole('Kim', { roleId: wider.id ?? '' });
    expect(await run(stale)).toEqual({ ok: false, error: { code: 'forbidden', message: STALE_PERMISSIONS } });
    expect(await run(staleAgent)).toEqual({ ok: false, error: { code: 'forbidden', message: STALE_PERMISSIONS } });
    expect(await run(await h.tenant('Kim', 'Acme'))).toMatchObject({ ok: true });
  });

  it('is refused after a change to the rights, "assigned to me only" or hidden fields of the Role held', async () => {
    const role = await accountRole('Desk', { notes: ['view', 'create'] });
    await giveAccountRole('Kim', { roleId: role.id ?? '' });
    const owner = await h.tenant('Owner of Harbor', null);
    for (const patch of [{ rights: { notes: ['view', 'create', 'edit'] } }, { onlyAssigned: true }, { hiddenFields: ['budget'] }]) {
      const stale = await h.tenant('Kim', 'Acme');
      await h.roles.update(owner, role.id ?? '', patch);
      expect(await run(stale), JSON.stringify(patch)).toMatchObject({ ok: false, error: { message: STALE_PERMISSIONS } });
    }
  });

  it("is refused for every holder of an Account Role, even in a Sub-account outside the editor's reach", async () => {
    const desk = await accountRole('Desk', { notes: ['view', 'create'] });
    await h.roles.assign(await h.tenant('Birch Admin', 'Birch'), id('Birch User'), { roleId: desk.id ?? '' });
    const lead = await accountRole('Team lead', { roles: ['view', 'edit'], notes: ['view', 'create'] });
    await giveAccountRole('Kim', { roleId: lead.id ?? '' });
    const stale = await h.tenant('Birch User', 'Birch');
    await h.roles.update(await h.tenant('Kim', null), desk.id ?? '', { rights: { notes: ['view'] } });
    expect(await run(stale)).toMatchObject({ ok: false, error: { message: STALE_PERMISSIONS } });
    for (const outcome of await callEverywhere('Birch User', 'Birch', 'notes.add', { body: 'x' })) expect(outcome).toMatchObject(FORBIDDEN);
  });

  it('claiming a newer version than the current one is refused too', async () => {
    const ctx = await h.tenant('Kim', 'Acme');
    expect(await run({ ...ctx, permissionVersion: ctx.permissionVersion + 1 })).toMatchObject({ ok: false, error: { message: STALE_PERMISSIONS } });
  });

  it("is refused after the User's reach changes, and the Sub-account then looks missing on every surface", async () => {
    const stale = await h.tenant('Sam', 'Acme');
    const sam = h.world.user('Sam');
    await h.pools.migrator.query('INSERT INTO user_reach (sub_account_id, account_id, user_id) VALUES ($1, $2, $3)', [
      h.world.subAccount('Cedar').id,
      sam.accountId,
      sam.id,
    ]);
    await h.pools.migrator.query('DELETE FROM user_reach WHERE account_id = $1 AND user_id = $2 AND sub_account_id = $3', [
      sam.accountId,
      sam.id,
      h.world.subAccount('Acme').id,
    ]);
    expect(await run(stale)).toMatchObject({ ok: false });
    for (const outcome of await callEverywhere('Sam', 'Acme', 'notes.add', { body: 'x' })) expect(outcome).toEqual(NOT_FOUND);
  });
});

describe('a Role is never wider than its maker', () => {
  async function teamLead(): Promise<{ kim: TenantContext; lead: Role }> {
    const lead = await accountRole(
      'Team lead',
      { roles: ['view', 'create', 'edit', 'delete'], users: ['view', 'edit'], notes: ['view', 'create'] },
      { onlyAssigned: true, hiddenFields: ['budget'] },
    );
    await giveAccountRole('Kim', { roleId: lead.id ?? '' });
    return { kim: await h.tenant('Kim', null), lead };
  }

  it('refuses a new Role with a right, Records or fields its maker lacks, and makes a narrower one', async () => {
    const { kim } = await teamLead();
    const base = { onlyAssigned: true, hiddenFields: ['budget'] };
    const wider = [
      { name: 'Deleter', rights: { notes: ['view', 'delete'] }, ...base },
      { name: 'Settings', rights: { roles: ['manage-settings'] }, ...base },
      { name: 'Keys', rights: { keys: ['view'] }, ...base },
      { name: 'All Records', rights: { notes: ['view'] }, onlyAssigned: false, hiddenFields: ['budget'] },
      { name: 'Shows Budget', rights: { notes: ['view'] }, onlyAssigned: true, hiddenFields: [] },
    ];
    for (const input of wider) expect(await refusal(h.roles.create(kim, input)), input.name).toMatchObject({ code: 'forbidden' });
    const narrow = await h.roles.create(kim, { name: 'Viewer', rights: { notes: ['view'] }, ...base });
    expect(narrow.rights).toEqual({ notes: ['view'] });
  });

  it('refuses widening a Role by editing it, the one its editor holds included', async () => {
    const { kim, lead } = await teamLead();
    const viewer = await h.roles.create(kim, { name: 'Viewer', rights: { notes: ['view'] }, onlyAssigned: true, hiddenFields: ['budget'] });
    expect(await refusal(h.roles.update(kim, viewer.id ?? '', { rights: { notes: ['view', 'delete'] } }))).toMatchObject({ code: 'forbidden' });
    expect(await refusal(h.roles.update(kim, viewer.id ?? '', { onlyAssigned: false }))).toMatchObject({ code: 'forbidden' });
    expect(await refusal(h.roles.update(kim, lead.id ?? '', { rights: { notes: ['view', 'create', 'delete'] } }))).toMatchObject({ code: 'forbidden' });
    const note = noteId(await h.as('Kim', { subAccount: 'Acme' }).driver('rest').call('notes.add', { body: 'mine' }));
    for (const outcome of await callEverywhere('Kim', 'Acme', 'notes.remove', { id: note })) expect(outcome).toMatchObject(FORBIDDEN);
  });

  it('refuses giving a built-in Role, or any Role, wider than the giver', async () => {
    const { kim } = await teamLead();
    for (const builtIn of ['user', 'admin', 'owner'] as const) {
      expect(await refusal(h.roles.assign(kim, id('Sam'), { builtIn })), builtIn).toMatchObject({ code: 'forbidden' });
    }
    const admin = await h.tenant('Admin of Harbor', null);
    expect(await refusal(h.roles.assign(admin, id('Sam'), { builtIn: 'owner' }))).toMatchObject({ code: 'forbidden' });
    const acmeAdmin = await h.tenant('Acme Admin', 'Acme');
    expect(await refusal(h.roles.assign(acmeAdmin, id('Acme User'), { builtIn: 'owner' }))).toMatchObject({ code: 'forbidden' });
  });

  it('the built-in User Role makes no Role that touches administration, and a Sub-account Admin makes no Account Role', async () => {
    const sam = await h.tenant('Sam', null);
    expect(await refusal(h.roles.create(sam, { name: 'Role viewer', rights: { roles: ['view'] } }))).toMatchObject({ code: 'forbidden' });
    expect(await refusal(h.roles.create(sam, { name: 'Note admin', rights: { notes: ['manage-settings'] } }))).toMatchObject({ code: 'forbidden' });
    expect(await refusal(h.roles.create(await h.tenant('Acme Admin', null), { name: 'Anything', rights: { notes: ['view'] } }))).toMatchObject({
      code: 'forbidden',
    });
  });

  it('regression: restoring a deleted Role skips the check, so a narrower maker brings back a wider Role', async () => {
    const owner = await h.tenant('Owner of Harbor', null);
    const power = await h.roles.create(owner, { name: 'Power', rights: { notes: ['view', 'create', 'edit', 'delete', 'export'] } });
    await h.roles.delete(owner, power.id ?? '');
    const { kim } = await teamLead();
    expect(await refusal(h.roles.restore(kim, power.id ?? ''))).toMatchObject({ code: 'forbidden' });
  });
});

describe('Role records', () => {
  it('refuse the built-in names, unknown actions and malformed module names', async () => {
    const owner = await h.tenant('Owner of Harbor', null);
    for (const name of ['Owner', ' admin ', 'USER']) {
      expect(await refusal(h.roles.create(owner, { name, rights: { notes: ['view'] } })), name).toMatchObject({ code: 'invalid_input' });
    }
    expect(await refusal(h.roles.create(owner, { name: 'Flyer', rights: { notes: ['fly'] } }))).toMatchObject({ code: 'invalid_input' });
    expect(await refusal(h.roles.create(owner, { name: 'Odd', rights: { 'Notes Module': ['view'] } }))).toMatchObject({ code: 'invalid_input' });
    expect(await refusal(h.roles.create(owner, { name: 'Odd', rights: { 'notes:view': ['view'] } }))).toMatchObject({ code: 'invalid_input' });
  });

  it('a held Role cannot be deleted, by the store or by a direct write; a deleted one cannot be given, and comes back on restore', async () => {
    const owner = await h.tenant('Owner of Harbor', null);
    const desk = await accountRole('Desk', { notes: ['view', 'create'] });
    await giveAccountRole('Kim', { roleId: desk.id ?? '' });
    expect(await refusal(h.roles.delete(owner, desk.id ?? ''))).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('Kim') as unknown });
    await expect(h.pools.migrator.query('UPDATE roles SET deleted_at = now() WHERE id = $1', [desk.id])).rejects.toMatchObject({ code: '23001' });
    await giveAccountRole('Kim', { builtIn: 'user' });
    await h.roles.delete(owner, desk.id ?? '');
    expect(await refusal(h.roles.assign(owner, id('Kim'), { roleId: desk.id ?? '' }))).toMatchObject({ code: 'invalid_input' });
    await h.roles.restore(owner, desk.id ?? '');
    await giveAccountRole('Kim', { roleId: desk.id ?? '' });
    for (const outcome of await callEverywhere('Kim', 'Acme', 'notes.add', { body: 'x' })) expect(outcome).toMatchObject({ ok: true });
  });

  it("a User's Role in a Sub-account wins over their Account Role there, and only there", async () => {
    const reader = await h.roles.create(await h.tenant('Birch Admin', 'Birch'), { name: 'Birch reader', rights: { notes: ['view'] } });
    await h.roles.assign(await h.tenant('Birch Admin', 'Birch'), id('Lee'), { roleId: reader.id ?? '' });
    for (const outcome of await callEverywhere('Lee', 'Birch', 'notes.add', { body: 'x' })) expect(outcome).toMatchObject(FORBIDDEN);
    for (const outcome of await callEverywhere('Lee', 'Cedar', 'notes.add', { body: 'x' })) expect(outcome).toMatchObject({ ok: true });
  });

  it("row-level security keeps one Sub-account's Roles out of another's reach, whatever the app writes", async () => {
    const acmeAdmin = await h.tenant('Acme Admin', 'Acme');
    await h.roles.create(acmeAdmin, { name: 'Acme desk', rights: { notes: ['view'] } });
    const birch = await h.tenant('Birch Admin', 'Birch');
    expect((await h.roles.list(birch)).map((role) => role.name)).not.toContain('Acme desk');
    expect((await h.roles.list(await h.tenant('Acme User', 'Acme'))).map((role) => role.name)).toContain('Acme desk');
    const harbor = h.world.account('Harbor').id;
    for (const target of [h.world.subAccount('Acme').id, null]) {
      const client = await h.pools.app.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT tenancy.enter($1, $2, $3, $4, NULL)', [harbor, birch.subAccountId, 'user', id('Birch Admin')]);
        await expect(
          client.query("INSERT INTO roles (account_id, id, sub_account_id, name, rights) VALUES ($1, gen_random_uuid(), $2, 'Planted', '{}')", [harbor, target]),
          String(target),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
  });
});

describe('the Owner and people wider than the actor', () => {
  it("regression: an Admin removes the Role of the Account's only Owner", async () => {
    const admin = await h.tenant('Admin of Harbor', null);
    expect(await refusal(h.roles.unassign(admin, id('Owner of Harbor')))).toMatchObject({ code: expect.any(String) as unknown });
  });

  it('regression: the last Owner removes their own Role, leaving the Account with no Owner', async () => {
    const owner = await h.tenant('Owner of Harbor', null);
    expect(await refusal(h.roles.unassign(owner, id('Owner of Harbor')))).toMatchObject({ code: expect.any(String) as unknown });
  });

  it("regression: an Admin demotes the Account's only Owner to the User Role", async () => {
    const admin = await h.tenant('Admin of Harbor', null);
    expect(await refusal(h.roles.assign(admin, id('Owner of Harbor'), { builtIn: 'user' }))).toMatchObject({ code: expect.any(String) as unknown });
  });

  it("regression: a Sub-account Admin overrides the Account Owner's Role in their Sub-account with the User Role", async () => {
    const acmeAdmin = await h.tenant('Acme Admin', 'Acme');
    expect(await refusal(h.roles.assign(acmeAdmin, id('Owner of Harbor'), { builtIn: 'user' }))).toMatchObject({ code: 'forbidden' });
  });

  it("regression: a Role manager narrower than an Admin takes the Admin's Role away", async () => {
    const lead = await accountRole('Team lead', { roles: ['view', 'create', 'edit', 'delete'], users: ['view', 'edit'], notes: ['view'] });
    await giveAccountRole('Kim', { roleId: lead.id ?? '' });
    const kim = await h.tenant('Kim', null);
    expect(await refusal(h.roles.unassign(kim, id('Admin of Harbor')))).toMatchObject({ code: 'forbidden' });
  });

  it('after a refused removal the Owner still acts on every surface and the Account keeps its Owner', async () => {
    const admin = await h.tenant('Admin of Harbor', null);
    await refusal(h.roles.unassign(admin, id('Owner of Harbor')));
    for (const outcome of await callEverywhere('Owner of Harbor', 'Acme', 'notes.add', { body: 'x' })) expect(outcome).toMatchObject({ ok: true });
    const { rows } = await h.pools.migrator.query<{ owners: string }>(
      "SELECT count(*) AS owners FROM account_user_roles WHERE account_id = $1 AND built_in = 'owner'",
      [h.world.account('Harbor').id],
    );
    expect(Number(rows[0]?.owners)).toBe(1);
  });
});

describe('Roles and reach', () => {
  it('a Role in a Sub-account outside the User\'s reach gives nothing there: it looks missing', async () => {
    await h.roles.assign(await h.tenant('Birch Admin', 'Birch'), id('Sam'), { builtIn: 'admin' });
    for (const outcome of await callEverywhere('Sam', 'Birch', 'notes.add', { body: 'x' })) expect(outcome).toEqual(NOT_FOUND);
  });

  it("no one assigns a Role to another Account's User, or in another Account's Sub-account", async () => {
    const juniperOwner = await h.tenant('Owner of Juniper', null);
    expect(await refusal(h.roles.assign(juniperOwner, id('Sam'), { builtIn: 'admin' }))).toMatchObject({ code: 'not_found' });
    const crossed: TenantContext = { ...juniperOwner, subAccountId: h.world.subAccount('Acme').id };
    await expect(h.roles.assign(crossed, id('Sam'), { builtIn: 'admin' })).rejects.toThrow(/not in this Account/);
    for (const outcome of await callEverywhere('Sam', 'Acme', 'notes.add', { body: 'still a User' })) expect(outcome).toMatchObject({ ok: true });
  });

  it("a Sub-account's own Role is unusable from another Sub-account", async () => {
    const acmeAdmin = await h.tenant('Acme Admin', 'Acme');
    const acmeOnly = await h.roles.create(acmeAdmin, { name: 'Acme desk', rights: { notes: ['view', 'create'] } });
    const birchAdmin = await h.tenant('Birch Admin', 'Birch');
    expect(await refusal(h.roles.assign(birchAdmin, id('Birch User'), { roleId: acmeOnly.id ?? '' }))).toMatchObject({ code: 'invalid_input' });
    expect(await refusal(h.roles.update(birchAdmin, acmeOnly.id ?? '', { rights: { notes: ['view'] } }))).toMatchObject({ code: 'not_found' });
  });
});

describe('"assigned to me only" and hidden fields', () => {
  async function kimAssignedOnly(): Promise<string> {
    const role = await seedRole('Assigned to me only');
    await giveAccountRole('Kim', { roleId: role.id ?? '' });
    return noteId(await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('notes.add', { body: "Sam's private note" }));
  }

  it('the read-path helper gives an agent exactly its User\'s visibility, and follows a Role change at once', async () => {
    await kimAssignedOnly();
    const kim = await h.tenant('Kim', 'Acme');
    const agent: TenantContext = { ...kim, principal: h.assistant('Kim', { subAccount: 'Acme' }).principal };
    for (const ctx of [kim, agent]) {
      const visibility = await h.db.withTenant(ctx, (tx) => visibilityFor(tx, ctx));
      expect(visibility?.onlyAssigned).toBe(true);
      expect([...(visibility?.hiddenFields ?? [])]).toEqual(['budget']);
      expect(visibility && canSeeRecord(visibility, { ownerIds: [id('Sam')], followerIds: [] })).toBe(false);
      expect(visibility && canSeeRecord(visibility, { ownerIds: [], followerIds: [id('Kim')] })).toBe(true);
    }
    await giveAccountRole('Kim', { builtIn: 'user' });
    const after = await h.db.withTenant(agent, (tx) => visibilityFor(tx, agent));
    expect(after).toMatchObject({ onlyAssigned: false });
    expect([...(after?.hiddenFields ?? [])]).toEqual([]);
  });

  it('a User with "assigned to me only" still reads their own notes on every surface', async () => {
    await kimAssignedOnly();
    const own = noteId(await h.as('Kim', { subAccount: 'Acme' }).driver('rest').call('notes.add', { body: "Kim's" }));
    for (const outcome of await callEverywhere('Kim', 'Acme', 'notes.get', { id: own })) expect(outcome).toMatchObject({ ok: true });
  });

  it("regression: notes.get ignores \"assigned to me only\": Kim reads Sam's note on REST, the CLI and MCP", async () => {
    const samsNote = await kimAssignedOnly();
    for (const outcome of await callEverywhere('Kim', 'Acme', 'notes.get', { id: samsNote })) expect(outcome).toEqual(NOT_FOUND);
  });
});
