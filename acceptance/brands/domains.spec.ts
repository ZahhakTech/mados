// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { restDriver } from '../../tests/src/drivers.ts';
import { currentBrandOf } from '../../tests/src/world.ts';
import * as C from '../contracts/contacts.ts';
import * as M from '../contracts/memberships.ts';
import { B, bay, bindDomain, brandNamed, owner, unbindDomain, withBirchInBay } from '../_support/brands.ts';
import { openPortal, portalOf } from '../_support/memberships.ts';
import { KESTREL_OWNER, accountScope, withoutRight } from '../_support/money.ts';
import { BIRCH_ADMIN, OWNER, call, done, forbidden, mentions, refused, rest, userId } from '../_support/steps.ts';
import { expectPortalSignInShows, expectSignInShows } from './web.ts';

const APP = 'app.bay.example';
const PORTAL = 'portal.bay.example';

export const uses: BindingFile['uses'] = {
  'brands.domain.connect.ac1': ['brands.create', 'brands.list', 'clients.update', 'contacts.list'],
  'brands.domain.connect.ac2': ['brands.create', 'brands.list'],
  'brands.domain.connect.ac3': ['brands.create', 'brands.list'],
  'brands.domain.connect.ac4': ['brands.create', 'brands.list'],
  'brands.domain.connect.ac5': ['brands.create', 'brands.list', 'clients.update', 'contacts.list'],
  'brands.domain.connect.ac6': ['brands.create', 'brands.list', 'clients.update', 'memberships.portal.get', 'memberships.portal.update', 'memberships.portal.publish'],
};

export default {
  'brands.domain.connect.ac1': async ({ h, expect }) => {
    await withBirchInBay(h, expect, async (b) => {
      try {
        const bound = await bindDomain(h, expect, b.id, APP);
        expect.equal([bound.status, bound.certificate], ['verified', 'issued'], 'its ownership check passes and its certificate is issued');
        expect.equal((await brandNamed(h, expect, 'Bay'))?.appHost, APP, "Bay's app and sign-in answer on app.bay.example");
        expect.equal((await currentBrandOf(h.pools.migrator, h.world.subAccount('Birch').id))?.host, APP, "Birch's Users sign in there");
        await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), C.ContactList, { limit: 1 }, 'the Admin of Birch reaching Birch on app.bay.example');
        const { rows } = await h.pools.migrator.query<{ principal_id: string }>("SELECT principal_id FROM activity_log WHERE action = 'brands.domains.verify' ORDER BY at DESC, id DESC LIMIT 1");
        expect.equal(rows[0]?.principal_id, userId(h, OWNER), 'the Activity log names the Owner');
        await expectSignInShows(h, expect, APP, { name: 'Bay', logoUrl: b.logoUrl, faviconUrl: b.faviconUrl, primary: b.colours.primary }, 'app.bay.example');
      } finally {
        await unbindDomain(h, expect, b.id, APP);
      }
    });
  },
  'brands.domain.connect.ac4': async ({ h, expect }) => {
    const b = await bay(h, expect);
    await bindDomain(h, expect, b.id, APP);
    try {
      const kestrel = accountScope(h, KESTREL_OWNER);
      const theirs = (await done(expect, kestrel, B.BrandList, {}, "listing Kestrel's Brands")).brands[0];
      if (!theirs) throw new Error('Kestrel has no Brand');
      const message = refused(expect, await call(kestrel, B.DomainAdd, { brandId: theirs.id, host: APP, purpose: 'app' }), 'invalid_input', 'Kestrel adding app.bay.example', 'host');
      mentions(expect, message, ['taken'], 'refused as taken');
      expect.ok(!/harbor|bay\b/i.test(message.replaceAll(APP, '')), `without naming the Account that holds it: ${message}`);
    } finally {
      await unbindDomain(h, expect, b.id, APP);
    }
  },
  'brands.domain.connect.ac5': async ({ h, expect }) => {
    await withBirchInBay(h, expect, async (b) => {
      let removed = false;
      try {
        await bindDomain(h, expect, b.id, APP);
        const birch = h.as(BIRCH_ADMIN, { subAccount: 'Birch', keepSession: true });
        await done(expect, birch.driver('rest'), C.ContactList, { limit: 1 }, 'the Admin of Birch signed in on app.bay.example');
        const signedIn = await birch.token('rest');
        await unbindDomain(h, expect, b.id, APP);
        removed = true;
        const there = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: APP, subAccountId: h.world.subAccount('Birch').id, token: () => Promise.resolve(signedIn) });
        const outcome = await call(there, C.ContactList, { limit: 1 });
        expect.ok(!outcome.ok && ['unauthenticated', 'not_found'].includes(outcome.error.code), `a request to app.bay.example no longer reaches Bay, and its sign-in fails at once: ${JSON.stringify(outcome)}`);
        expect.ok((await brandNamed(h, expect, 'Bay'))?.appHost !== APP, 'Bay no longer answers on app.bay.example');
      } finally {
        if (!removed) await unbindDomain(h, expect, b.id, APP);
      }
    });
  },
  'brands.domain.connect.ac6': async ({ h, expect }) => {
    await withBirchInBay(h, expect, async (b) => {
      const before = await portalOf(h, expect, 'Birch');
      const portal = await openPortal(h, expect, {}, 'Birch');
      try {
        const bound = await bindDomain(h, expect, b.id, PORTAL, 'portal');
        expect.equal([bound.status, bound.certificate], ['verified', 'issued'], 'its ownership check passes and its certificate is issued');
        const url = (await portalOf(h, expect, 'Birch')).url;
        expect.equal(url === null ? null : new URL(url).host, PORTAL, "Birch's Client portal answers on portal.bay.example");
        await expectPortalSignInShows(h, expect, PORTAL, portal.slug, { name: 'Bay', logoUrl: b.logoUrl, faviconUrl: b.faviconUrl, primary: b.colours.primary }, "Birch's Client portal on portal.bay.example");
      } finally {
        await unbindDomain(h, expect, b.id, PORTAL);
        if (!before.enabled) await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), M.PortalUpdate, { enabled: false }, "turning Birch's portal off again");
      }
    });
  },
  'brands.domain.connect.ac2': async ({ h, expect }) => {
    const b = await bay(h, expect);
    const added = await done(expect, owner(h), B.DomainAdd, { brandId: b.id, host: 'app.bay.example', purpose: 'app' }, "adding app.bay.example as Bay's app domain");
    try {
      expect.equal(added.status, 'pending', 'it waits for its ownership check');
      expect.ok(added.verification.name.length > 0 && added.verification.value.length > 0, 'with the record to add');
      const message = refused(expect, await call(owner(h), B.DomainVerify, { brandId: b.id, host: 'app.bay.example' }), 'invalid_input', 'checking ownership with no record in DNS', 'host');
      mentions(expect, message, [added.verification.value], 'the error gives the record to add');
      const after = await brandNamed(h, expect, 'Bay');
      expect.equal(after?.appHost, b.appHost, 'Bay keeps its current host');
      expect.ok(after?.domains.every((d) => d.host !== 'app.bay.example' || d.status === 'pending'), 'the domain is not bound');
    } finally {
      await done(expect, owner(h), B.DomainRemove, { brandId: b.id, host: 'app.bay.example' }, 'removing the pending domain');
    }
  },
  'brands.domain.connect.ac3': async ({ h, expect }) => {
    const b = await bay(h, expect);
    await withoutRight(h, 'brands', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) {
        forbidden(expect, await call(d, B.DomainAdd, { brandId: b.id, host: 'app.bay.example', purpose: 'app' }), `adding a domain over ${d.surface}`);
      }
    });
    expect.ok(!(await brandNamed(h, expect, 'Bay'))?.domains.some((d) => d.host === 'app.bay.example'), 'nothing is bound');
  },
} satisfies Bindings;
