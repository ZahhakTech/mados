// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, CO, O, OWNER, R, VIEW_ONLY, ada, call, done, forbidden, getContact, loggedBy, mentions, northwind, notFound, notified, opportunity, pipeline, refused, rest, undoLast, userId,
  withRole,
} from '../_support/crm.ts';
import * as M from '../contracts/marketing.ts';

export const uses: BindingFile['uses'] = {
  'records.owner.assign.ac1': ['contacts.get', 'notifications.list', 'contacts.create'],
  'records.owner.assign.ac2': ['contacts.get', 'contacts.create'],
  'records.owner.assign.ac3': ['contacts.get', 'contacts.create'],
  'records.owner.assign.ac4': ['contacts.get', 'contacts.create'],
  'records.owner.assign.ac6': ['contacts.get', 'activity-log.undo', 'contacts.create'],
  'records.owner.assign.ac5': ['contacts.get', 'contacts.create', 'pipelines.create', 'opportunities.create', 'opportunities.get'],
  'records.owner.assign.ac7': ['companies.create', 'companies.get', 'notifications.list'],
  'records.owner.assign.ac8': ['contacts.get', 'contacts.create', 'pipelines.create', 'opportunities.create', 'opportunities.get'],
  'records.owner.assign.ac9': ['prospects.create', 'prospects.get', 'notifications.list'],
};


export default {
  'records.owner.assign.ac1': async ({ h, expect }) => {
    for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
      const a = await ada(h, expect);
      const set = await done(expect, d, R.OwnerSet, { recordId: a.id, ownerId: userId(h, 'Sam') }, `making Sam the owner over ${d.surface}`);
      expect.equal(set.ownerId, userId(h, 'Sam'), 'Sam is the owner');
      await loggedBy(h, expect, a.id, 'Kim', 'assigning the owner');
      expect.equal((await getContact(expect, rest(h, OWNER), a.id)).ownerId, userId(h, 'Sam'), 'Sam shows as owner');
      expect.ok((await notified(h, expect, 'Sam', a.id)) > 0, 'Sam gets a Notification');
    }
  },
  'records.owner.assign.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.OwnerSet, { recordId: a.id, ownerId: userId(h, 'Sam') }), `over ${d.surface}`);
    });
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).ownerId, null, 'Ada is unchanged');
  },
  'records.owner.assign.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const message = refused(expect, await call(rest(h, 'Kim'), R.OwnerSet, { recordId: a.id, ownerId: userId(h, 'Lee') }), 'invalid_input', 'making Lee the owner', 'ownerId');
    mentions(expect, message, ['Lee'], 'the error names Lee');
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).ownerId, null, 'the owner is unchanged');
  },
  'records.owner.assign.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Sam', 'assigned', async () => {
      const sam = rest(h, 'Sam');
      await getContact(expect, sam, a.id, 'Sam sees the Ada he owns');
      await done(expect, rest(h, ADMIN), R.OwnerSet, { recordId: a.id, ownerId: userId(h, 'Kim') }, 'an Admin makes Kim the owner');
      await notFound(expect, sam, a.id, "Sam's next read of Ada");
    });
  },
  'records.owner.assign.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, 'Sam') });
    const kim = rest(h, 'Kim');
    await done(expect, kim, R.OwnerSet, { recordId: a.id, ownerId: userId(h, 'Kim') }, 'changing the owner to Kim');
    await undoLast(h, expect, kim, a.id, 'undoing the change');
    expect.equal((await getContact(expect, kim, a.id)).ownerId, userId(h, 'Sam'), 'Sam is the owner again');
  },
  'records.owner.assign.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const deal = await opportunity(h, expect, await pipeline(h, expect), 'New', { name: 'Ada website', contactId: a.id, ownerId: userId(h, 'Sam') });
    await done(expect, rest(h, ADMIN), R.OwnerSet, { recordId: a.id, ownerId: userId(h, 'Kim') }, "making Kim Ada's owner");
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).ownerId, userId(h, 'Kim'), 'Kim owns Ada');
    expect.equal((await done(expect, rest(h, OWNER), O.OpportunityGet, { id: deal.id }, 'reading the Opportunity')).ownerId, userId(h, 'Sam'), "the Opportunity's owner stays Sam");
  },
  'records.owner.assign.ac7': async ({ h, expect }) => {
    const n = await northwind(h, expect);
    expect.equal(n.ownerId, null, 'Northwind has no owner');
    await done(expect, rest(h, 'Kim'), R.OwnerSet, { recordId: n.id, ownerId: userId(h, 'Sam') }, 'making Sam the owner of Northwind');
    expect.equal((await done(expect, rest(h, OWNER), CO.CompanyGet, { id: n.id }, 'reading Northwind')).ownerId, userId(h, 'Sam'), "Sam shows as Northwind's owner");
    expect.ok((await notified(h, expect, 'Sam', n.id)) > 0, 'Sam gets a Notification');
  },
  'records.owner.assign.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, 'Sam') });
    const deal = await opportunity(h, expect, await pipeline(h, expect), 'New', { name: 'Ada website', contactId: a.id, ownerId: userId(h, 'Sam') });
    await done(expect, rest(h, 'Sam'), R.OwnerSet, { recordId: deal.id, ownerId: userId(h, 'Kim') }, "making Kim the owner of 'Ada website'");
    expect.equal((await done(expect, rest(h, OWNER), O.OpportunityGet, { id: deal.id }, 'reading the Opportunity')).ownerId, userId(h, 'Kim'), "Kim owns 'Ada website'");
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).ownerId, userId(h, 'Sam'), "Ada's owner is still Sam");
  },
  'records.owner.assign.ac9': async ({ h, expect }) => {
    const p = await done(expect, rest(h, 'Sam'), M.ProspectCreate, { name: `Boulangerie ${Date.now().toString(36)}`, category: 'bakery', city: 'Lyon' }, 'a prospect for a bakery in Lyon');
    expect.equal(p.ownerId, null, 'it has no owner');
    await done(expect, rest(h, 'Sam'), R.OwnerSet, { recordId: p.id, ownerId: userId(h, 'Kim') }, 'making Kim its owner');
    expect.equal((await done(expect, rest(h, OWNER), M.ProspectGet, { id: p.id }, 'reading the prospect')).ownerId, userId(h, 'Kim'), "Kim shows as the prospect's owner");
    expect.ok((await notified(h, expect, 'Kim', p.id)) > 0, 'Kim gets a Notification');
  },
} satisfies Bindings;
