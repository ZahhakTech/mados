// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, P, USER, as, lacking, listedForApproval, scopedKey, waits } from '../_support/platform.ts';
import { fake } from '../_support/fakes.ts';
import { ada, call, done, field, forbidden, mentions, poll, refused, withRole, ident } from '../_support/steps.ts';

const today = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

export const uses: BindingFile['uses'] = {
  'platform.activity-log.search.ac1': ['keys.create', 'keys.revoke', 'contacts.create', 'contacts.update'],
  'platform.activity-log.search.ac3': ['contacts.create', 'contacts.update', 'custom-fields.create', 'custom-fields.list'],
  'platform.activity-log.search.ac4': ['contacts.create'],
  'platform.activity-log.search.ac6': ['approvals.list'],
  'platform.activity-log.search.ac7': ['contacts.create', 'contacts.update', 'contacts.erase', 'contacts.erasures.get'],
  'platform.activity-log.search.ac8': ['own-providers.connect', 'own-providers.disconnect'],
};

export default {
  'platform.activity-log.search.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const key = await scopedKey(h, expect, { contacts: ['view', 'edit'] });
    try {
      await done(expect, key.driver, C.ContactUpdate, { id: a.id, city: 'Paris' }, 'the App changing Ada');
      await done(expect, as(h, USER), C.ContactUpdate, { id: a.id, city: 'Lyon' }, 'Sam changing Ada');
      const app = { kind: 'app', id: key.key.id };
      const log = await done(expect, as(h, ADMIN), P.ActivityList, { principal: app, from: today() }, "filtering Acme's log by the App");
      expect.ok(log.entries.length >= 1, 'the App changes show');
      for (const entry of log.entries) {
        expect.equal(entry.principal, app, 'only the App changes show');
        expect.ok(entry.lines.every((l) => 'before' in l && 'after' in l), 'each with before and after');
      }
    } finally {
      await done(expect, as(h, ADMIN), P.KeyRevoke, { id: key.key.id }, 'revoking the key');
    }
  },

  'platform.activity-log.search.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, USER), P.ActivityList, {}), "Sam opening Acme's Activity log");
  },

  'platform.activity-log.search.ac3': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const a = await ada(h, expect, { fields: { [budget.key]: 1111 } });
    await done(expect, as(h, ADMIN), C.ContactUpdate, { id: a.id, fields: { [budget.key]: 2222 } }, "changing Ada's Budget");
    await withRole(h, USER, lacking('none', [], { hiddenFields: [budget.key] }), async () => {
      const log = await done(expect, as(h, USER), P.ActivityList, { recordId: a.id }, 'opening that entry');
      const text = JSON.stringify(log.entries);
      expect.ok(!text.includes('1111') && !text.includes('2222'), 'the Budget before and after values are blank');
    });
  },

  'platform.activity-log.search.ac4': async ({ h, expect }) => {
    const made: Record<string, string> = {};
    for (const name of ['Acme', 'Birch', 'Cedar']) {
      made[name] = (await done(expect, as(h, `${name} Admin`, name), C.ContactCreate, { firstName: `Log ${name}`, email: `log-${name.toLowerCase()}-${Date.now()}@example.com` }, `a change in ${name}`)).id;
    }
    await withRole(h, 'Lee', lacking('none', []), async () => {
      const log = await done(expect, as(h, 'Lee', null), P.ActivityList, { wholeAccount: true, from: today(), limit: 200 }, "Lee searching the Account's log");
      const acme = h.world.subAccount('Acme').id;
      expect.ok(log.entries.every((e) => e.subAccountId !== undefined), 'each entry names its Sub-account');
      expect.ok(!log.entries.some((e) => e.subAccountId === acme), 'no entry from Acme appears');
      expect.ok(log.entries.some((e) => e.lines.some((l) => l.recordId === made['Birch'])), "Birch's change is there");
    });
  },

  'platform.activity-log.search.ac5': async ({ h, expect }) => {
    const from = new Date().toISOString();
    const to = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const text = refused(expect, await call(as(h, ADMIN), P.ActivityList, { from, to }), 'invalid_input', 'an end date before the start date', 'to');
    mentions(expect, text, [from.slice(0, 10), to.slice(0, 10)], 'the error names the dates');
  },

  'platform.activity-log.search.ac6': async ({ h, expect }) => {
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const from = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const id = waits(expect, await call(assistant.driver('mcp'), P.ActivityExport, { from }), 'the assistant exporting a month of entries');
    await listedForApproval(h, expect, id);
  },

  'platform.activity-log.search.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect, { city: 'Paris' });
    await done(expect, as(h, ADMIN), C.ContactUpdate, { id: a.id, city: 'Nice' }, "changing Ada's city");
    await done(expect, as(h, ADMIN), C.ContactErase, { id: a.id }, 'erasing Ada');
    await poll(async () => ((await done(expect, as(h, ADMIN), C.ErasureGet, { id: a.id }, 'the erasure')).completedAt === null ? null : true), 'the erasure to complete');
    const log = await done(expect, as(h, ADMIN), P.ActivityList, { recordId: a.id }, 'searching her old changes');
    expect.ok(log.entries.length >= 2, 'the entries remain');
    const text = JSON.stringify(log.entries.map((e) => e.lines));
    expect.ok(![ident(h, 'ada@example.com'), 'Lovelace', 'Nice', 'Paris'].some((v) => text.includes(v)), 'with before and after values blank');
  },

  'platform.activity-log.search.ac8': async ({ h, expect }) => {
    const keys = fake(h, 'carrier').ownAccount('twilio', ['+12025550190']);
    const own = await done(expect, as(h, ADMIN), P.OwnProviderConnect, { kind: 'phone', provider: 'twilio', keys, accepted: { wordingVersion: 'own-phone-carrier-v1' } }, 'an Admin connecting a provider key');
    try {
      const log = await done(expect, as(h, ADMIN), P.ActivityList, { recordId: own.id }, 'opening that entry');
      const text = JSON.stringify(log.entries);
      expect.ok(log.entries.some((e) => e.action === P.OwnProviderConnect.name), 'it shows that the key was set');
      for (const value of Object.values(keys)) expect.ok(!text.includes(value), 'never its value');
    } finally {
      await done(expect, as(h, ADMIN), P.OwnProviderDisconnect, { id: own.id }, 'disconnecting it');
    }
  },
} satisfies Bindings;

