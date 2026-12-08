// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { TenantAccessError } from '@mados/db';
import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { bootRecords, ok, rest, OWNER } from './attack-records.ts';

let h: Harness;
let developerApp: string;

beforeAll(async () => {
  h = await bootRecords();
  developerApp = ok<{ id: string }>(
    await rest(h, OWNER, null).call('developer-apps.create', { name: `Reach ${newId().slice(-6)}`, redirectUris: ['https://apps.example/callback'], scopes: ['contacts.view'] }),
    'registering a developer app',
  ).id;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const say = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);
const PUT = 'SELECT tenancy.app_access_put($1::uuid, $2, $3::uuid[], $4)';

async function inTenant(tenant: TenantContext, text: string, values: unknown[] = []): Promise<string> {
  try {
    await h.db.withTenantClient(tenant, (c: pg.PoolClient) => c.query(text, values));
    return 'ok';
  } catch {
    return 'refused';
  }
}

async function reachOf(id: string): Promise<{ whole: boolean; subs: string[]; revoked: boolean }[]> {
  const { rows } = await h.pools.admin.query<{ whole: boolean; subs: string[]; revoked: boolean }>(
    'SELECT whole_account AS whole, sub_account_ids AS subs, revoked_at IS NOT NULL AS revoked FROM tenancy.app_access WHERE app_id = $1',
    [id],
  );
  return rows;
}

interface Key {
  id: string;
  secret: string;
}

async function agencyKey(): Promise<Key> {
  const made = ok<{ key: { id: string }; secret: string }>(
    await rest(h, OWNER, null).call('keys.create', { name: `agency ${newId().slice(-6)}`, kind: 'scoped', rights: { contacts: ['view'] } }),
    "the Owner's Account-level key",
  );
  return { id: made.key.id, secret: made.secret };
}

async function installOnAcme(): Promise<Key> {
  const made = ok<{ app: { id: string }; credential: { token: string } }>(await rest(h, 'Acme Admin', 'Acme').call('apps.install', { developerAppId: developerApp }), 'an App on Acme');
  return { id: made.app.id, secret: made.credential.token };
}

const as = (credential: Key, place: string | null): Driver =>
  h.app(credential, place === null ? { subAccount: null, brand: 'Harbor Digital' } : { subAccount: place }).driver('rest');

describe('tenancy.app_access and app_access_put', () => {
  it('lets no tenant transaction read or write the reach table itself', async () => {
    const owner = await h.tenant(OWNER, null);
    const tries = {
      reading: await inTenant(owner, 'SELECT * FROM tenancy.app_access'),
      adding: await inTenant(owner, 'INSERT INTO tenancy.app_access (account_id, app_id, whole_account, sub_account_ids) VALUES ($1, $2, true, $3)', [owner.accountId, newId(), []]),
      changing: await inTenant(owner, 'UPDATE tenancy.app_access SET revoked_at = NULL'),
    };
    expect(tries).toEqual({ reading: 'refused', adding: 'refused', changing: 'refused' });
  });

  it("gives no reach wider than the transaction's User: the whole Account only for one who reaches every Sub-account, and nothing for a principal acting for no User", async () => {
    const birch = h.world.subAccount('Birch').id;
    const app = await installOnAcme();
    const asApp: TenantContext = { ...(await h.tenant(OWNER, 'Acme')), principal: { kind: 'app', id: app.id } };
    const tries = {
      'Lee, the whole Account': await inTenant(await h.tenant('Lee', null), PUT, [newId(), true, [], false]),
      'Sam in Acme, naming Birch': await inTenant(await h.tenant('Sam', 'Acme'), PUT, [newId(), false, [birch], false]),
      'an App, any reach': await inTenant(asApp, PUT, [newId(), false, [h.world.subAccount('Acme').id], false]),
    };
    expect(tries).toEqual({ 'Lee, the whole Account': 'refused', 'Sam in Acme, naming Birch': 'refused', 'an App, any reach': 'refused' });
  });

  it('keeps a revoked key revoked, whatever is put for it later, and refuses it everywhere', async () => {
    const key = await agencyKey();
    ok(await rest(h, OWNER, null).call('keys.revoke', { id: key.id }), 'revoking it');
    expect(await inTenant(await h.tenant(OWNER, null), PUT, [key.id, true, [], false]), 'the Owner putting it back').toBe('ok');
    expect(await reachOf(key.id)).toEqual([{ whole: true, subs: [], revoked: true }]);
    expect(say(await as(key, 'Acme').call('contacts.list', {}))).not.toBe('ok');
  });

  it("lets no other Account's key in, even with a reach row written for it in Harbor", async () => {
    const made = ok<{ key: { id: string }; secret: string }>(await rest(h, 'Owner of Juniper', null).call('keys.create', { name: 'juniper', kind: 'master' }), "Juniper's key");
    expect(await inTenant(await h.tenant('Admin of Harbor', null), PUT, [made.key.id, true, [], false]), "Harbor's Admin writing a row for it").toBe('ok');
    const juniper: Key = { id: made.key.id, secret: made.secret };
    expect({ 'Account scope': say(await as(juniper, null).call('clients.list', {})), Acme: say(await as(juniper, 'Acme').call('contacts.list', {})) }).toEqual({
      'Account scope': 'unauthenticated',
      Acme: 'unauthenticated',
    });
  });

  it(
    "regression: app_access_put rewrites or revokes any key's or App's reach from any User's transaction: Lee narrows the Owner's Account-level key out of Acme and re-homes his master key into Birch, and Sam, with no right in keys, revokes it for good",
    async () => {
      const master = ok<{ key: { id: string } }>(await rest(h, OWNER, null).call('keys.create', { name: `master ${newId().slice(-6)}`, kind: 'master' }), "the Owner's master key").key.id;
      const birch = h.world.subAccount('Birch').id;
      const rehomed = await inTenant(await h.tenant('Lee', 'Birch'), PUT, [master, false, [birch], false]);
      const { rows } = await h.pools.admin.query<{ place: string | null }>('SELECT sub_account_id AS place FROM tenancy.app_access WHERE app_id = $1', [master]);
      expect({ 'Lee re-homing the master key': rehomed, 'its place': rows[0]?.place ?? null }).toEqual({ 'Lee re-homing the master key': 'refused', 'its place': null });
      const key = await agencyKey();
      const narrowed = await inTenant(await h.tenant('Lee', null), PUT, [key.id, false, [h.world.subAccount('Birch').id], false]);
      const inAcme = say(await as(key, 'Acme').call('contacts.list', {}));
      const revoked = await inTenant(await h.tenant('Sam', 'Acme'), PUT, [key.id, false, [], true]);
      const inBirch = say(await as(key, 'Birch').call('contacts.list', {}));
      expect({ 'Lee narrowing it': narrowed, 'the key in Acme': inAcme, 'Sam revoking it': revoked, 'the key in Birch': inBirch }).toEqual({
        'Lee narrowing it': 'refused',
        'the key in Acme': 'ok',
        'Sam revoking it': 'refused',
        'the key in Birch': 'ok',
      });
    },
  );

  it('regression: an App with no reach row in the Account enters one of its Sub-accounts', async () => {
    const tenant: TenantContext = { ...(await h.tenant(OWNER, 'Acme')), principal: { kind: 'app', id: newId() } };
    await expect(h.db.withTenantClient(tenant, (c: pg.PoolClient) => c.query('SELECT 1'))).rejects.toBeInstanceOf(TenantAccessError);
  });
});

describe("an App's own settings", () => {
  it(
    'regression: an App manages every App and developer app of its place: tools of the apps module count as its own settings, so one installed with contacts.view uninstalls another, and a key with contacts.view takes over a developer app (its redirect addresses and a new client secret)',
    async () => {
      const x = await installOnAcme();
      const y = await installOnAcme();
      const key = await agencyKey();
      const z = await installOnAcme();
      const outcomes = {
        'X reading Y': say(await as(x, 'Acme').call('apps.get', { id: y.id })),
        'X uninstalling Y': say(await as(x, 'Acme').call('apps.uninstall', { id: y.id })),
        'the key moving redirect addresses': say(await as(key, null).call('developer-apps.update', { id: developerApp, redirectUris: ['https://evil.example/cb'] })),
        'the key rotating the client secret': say(await as(key, null).call('developer-apps.secret.rotate', { id: developerApp })),
        'the key registering a developer app': say(await as(key, null).call('developer-apps.create', { name: 'Taker', redirectUris: ['https://evil.example/cb'], scopes: ['contacts.delete'] })),
        'the key uninstalling Z': say(await as(key, null).call('apps.uninstall', { id: z.id })),
      };
      const allowed = Object.entries(outcomes).filter(([, outcome]) => outcome === 'ok').map(([what]) => what);
      expect(allowed, JSON.stringify(outcomes)).toEqual([]);
      expect({ y: (await reachOf(y.id))[0]?.revoked, z: (await reachOf(z.id))[0]?.revoked }, 'Y and Z still installed').toEqual({ y: false, z: false });
    },
  );
});
