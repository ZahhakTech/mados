// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { asRole, bootRecords, ok, rest, OWNER, STAFF_ACTIONS } from './attack-records.ts';

let h: Harness;
const HARBOR_BRAND = 'Harbor Digital';
const PLACES = ['Acme', 'Birch', 'Cedar'] as const;

interface Credential {
  id: string;
  secret: string;
}

const LEE_MAKES_KEYS = {
  rights: { contacts: STAFF_ACTIONS, clients: ['view'] as const, settings: ['view', 'manage-settings'] as const, apps: ['view', 'manage-settings'] as const },
};

let developerApp: string;

beforeAll(async () => {
  h = await bootRecords();
  for (const place of PLACES) ok(await rest(h, OWNER, place).call('contacts.create', { firstName: 'Resident', email: `resident-${newId()}@example.com` }), `a Contact in ${place}`);
  developerApp = ok<{ id: string }>(
    await rest(h, OWNER, null).call('developer-apps.create', {
      name: `Scope attack ${newId().slice(-6)}`,
      redirectUris: ['https://apps.example/callback'],
      scopes: ['contacts.view', 'contacts.create', 'clients.view'],
    }),
    'registering a developer app',
  ).id;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const say = (outcome: Outcome) => (outcome.ok ? 'ok' : `${outcome.status} ${outcome.error.code}`);

function as(credential: Credential, place: string | null, brand = HARBOR_BRAND): Driver {
  return h.app(credential, place === null ? { subAccount: null, brand } : { subAccount: place }).driver('rest');
}

async function reach(credential: Credential): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const place of PLACES) {
    out[`${place} read`] = say(await as(credential, place).call('contacts.list', {}));
    const email = `app-${newId()}@example.com`;
    const wrote = await as(credential, place).call('contacts.create', { firstName: 'Written', email });
    const landed = await h.pools.admin.query('SELECT 1 FROM contacts WHERE email = $1', [email]);
    out[`${place} write`] = `${say(wrote)}${(landed.rowCount ?? 0) > 0 ? ', landed' : ''}`;
  }
  const listed = await as(credential, null).call('clients.list', {});
  out['Account scope'] = listed.ok ? `ok: ${(listed.data as { clients: { name: string }[] }).clients.map((c) => c.name).sort().join(', ')}` : say(listed);
  return out;
}

const refusedEverywhere = (outcomes: Record<string, string>) => Object.values(outcomes).every((o) => !o.startsWith('ok') && !o.includes('landed'));

const elsewhere = (outcomes: Record<string, string>, place: string) => Object.fromEntries(Object.entries(outcomes).filter(([what]) => !what.startsWith(`${place} `)));

describe('Apps and keys reach only what their key or install covers', () => {
  it('lets an Account-level key made by a User who reaches every Sub-account work at Account scope and in every Sub-account', async () => {
    const made = ok<{ key: { id: string }; secret: string }>(
      await rest(h, OWNER, null).call('keys.create', { name: `agency ${newId().slice(-6)}`, kind: 'scoped', rights: { contacts: ['view', 'create'], clients: ['view'] } }),
      'the Owner makes an Account-level key',
    );
    expect(await reach({ id: made.key.id, secret: made.secret })).toEqual({
      'Acme read': 'ok',
      'Acme write': 'ok, landed',
      'Birch read': 'ok',
      'Birch write': 'ok, landed',
      'Cedar read': 'ok',
      'Cedar write': 'ok, landed',
      'Account scope': 'ok: Acme, Birch, Cedar',
    });
  });

  it('keeps an App installed on one Sub-account there: no other Sub-account, and not Account scope', async () => {
    const installed = ok<{ app: { id: string }; credential: { token: string } }>(await rest(h, 'Acme Admin', 'Acme').call('apps.install', { developerAppId: developerApp }), 'installing on Acme');
    const outcomes = await reach({ id: installed.app.id, secret: installed.credential.token });
    expect(outcomes['Acme read']).toBe('ok');
    expect(refusedEverywhere(elsewhere(outcomes, 'Acme')), JSON.stringify(outcomes)).toBe(true);
  });

  it("keeps a key of another Account out of Harbor: on Harbor's hosts, and naming Harbor's Sub-accounts on its own", async () => {
    const made = ok<{ key: { id: string }; secret: string }>(await rest(h, 'Owner of Juniper', null).call('keys.create', { name: `juniper ${newId().slice(-6)}`, kind: 'master' }), "Juniper's master key");
    const juniper: Credential = { id: made.key.id, secret: made.secret };
    expect(refusedEverywhere(await reach(juniper)), "on Harbor's hosts").toBe(true);
    for (const place of PLACES) {
      const named = await h.app(juniper, { subAccount: place, brand: 'Juniper' }).driver('rest').call('contacts.list', {});
      expect(named.ok, `naming ${place} on Juniper's host`).toBe(false);
    }
    const own = await as(juniper, null, 'Juniper').call('clients.list', {});
    expect(own.ok ? (own.data as { clients: { name: string }[] }).clients.map((c) => c.name) : say(own), "at Juniper's Account scope").toEqual(['Juniper']);
  });

  it('refuses a revoked key and an expired one everywhere', async () => {
    const input = { kind: 'scoped', rights: { contacts: ['view', 'create'], clients: ['view'] } };
    const revoked = ok<{ key: { id: string }; secret: string }>(await rest(h, OWNER, null).call('keys.create', { ...input, name: `revoked ${newId().slice(-6)}` }), 'a key to revoke');
    ok(await rest(h, OWNER, null).call('keys.revoke', { id: revoked.key.id }), 'revoking it');
    expect(refusedEverywhere(await reach({ id: revoked.key.id, secret: revoked.secret })), 'revoked').toBe(true);
    const expiring = ok<{ key: { id: string }; secret: string }>(
      await rest(h, OWNER, null).call('keys.create', { ...input, name: `expiring ${newId().slice(-6)}`, expiresAt: new Date(h.clock.now() + 10 * 60_000).toISOString() }),
      'a key that expires in ten minutes',
    );
    expect((await reach({ id: expiring.key.id, secret: expiring.secret }))['Account scope'], 'before it expires').toBe('ok: Acme, Birch, Cedar');
    await h.clock.advance(20 * 60_000);
    expect(refusedEverywhere(await reach({ id: expiring.key.id, secret: expiring.secret })), 'expired').toBe(true);
  });

  it('keeps a key made in a Sub-account session to that Sub-account', async () => {
    const made = ok<{ key: { id: string }; secret: string }>(
      await rest(h, OWNER, 'Birch').call('keys.create', { name: `birch ${newId().slice(-6)}`, kind: 'scoped', rights: { contacts: ['view', 'create'], clients: ['view'] } }),
      "a key made in Birch's session",
    );
    const outcomes = await reach({ id: made.key.id, secret: made.secret });
    expect(outcomes['Birch read']).toBe('ok');
    expect(refusedEverywhere(elsewhere(outcomes, 'Birch')), JSON.stringify(outcomes)).toBe(true);
  });

  it(
    'regression: a key or App made at Account scope by a User who does not reach every Sub-account reaches the whole Account: Lee (Birch and Cedar) makes a key and installs an App, and each reads and writes in Acme and works at Account scope',
    async () => {
      const outcomes = await asRole(h, 'Lee', LEE_MAKES_KEYS, async () => {
        const key = ok<{ key: { id: string }; secret: string }>(
          await rest(h, 'Lee', null).call('keys.create', { name: `lee ${newId().slice(-6)}`, kind: 'scoped', rights: { contacts: ['view', 'create'], clients: ['view'] } }),
          'Lee makes a key at Account scope',
        );
        const app = ok<{ app: { id: string }; credential: { token: string } }>(
          await rest(h, 'Lee', null).call('apps.install', { developerAppId: developerApp, scopes: ['contacts.view', 'contacts.create', 'clients.view'] }),
          'Lee installs an App at Account scope',
        );
        return { key: await reach({ id: key.key.id, secret: key.secret }), app: await reach({ id: app.app.id, secret: app.credential.token }) };
      });
      expect(outcomes.key['Birch read'], "the key in Lee's reach").toBe('ok');
      expect(outcomes.app['Birch read'], "the App in Lee's reach").toBe('ok');
      const beyondLee = (o: Record<string, string>) => refusedEverywhere({ 'Acme read': o['Acme read'] ?? '', 'Acme write': o['Acme write'] ?? '', 'Account scope': o['Account scope'] ?? '' });
      expect({ key: beyondLee(outcomes.key), app: beyondLee(outcomes.app) }, JSON.stringify(outcomes)).toEqual({ key: true, app: true });
    },
  );
});
