// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, CONTACT_RIGHTS, NO_BACKUP, OWNER, P, USER, about, account, as, attention, bearer, lacking, scopedKey, waits, listedForApproval } from '../_support/platform.ts';
import { call, cast, done, forbidden, loggedBy, mentions, poll, refused, withRole } from '../_support/steps.ts';

const DAY = 24 * 60 * 60 * 1000;
const list = (d: ReturnType<typeof bearer>) => call(d, C.ContactList, { limit: 1 });

async function keys(h: Harness, expect: Expect) {
  return (await done(expect, as(h, ADMIN), P.KeyList, {}, "listing Acme's keys")).keys;
}
const revoke = (h: Harness, expect: Expect, id: string) => done(expect, as(h, ADMIN), P.KeyRevoke, { id }, 'revoking the key');

export const uses: BindingFile['uses'] = {
  'platform.key.create.ac1': ['contacts.list'],
  'platform.key.create.ac3': ['contacts.list'],
  'platform.key.create.ac5': ['approvals.list'],
  'platform.key.create.ac6': ['contacts.create', 'contacts.get', 'keys.revoke'],
  'platform.key.create.ac7': ['contacts.list', 'keys.revoke'],
  'platform.key.revoke.ac1': ['contacts.list', 'keys.create'],
  'platform.key.revoke.ac2': ['contacts.list', 'keys.create'],
  'platform.key.revoke.ac3': ['keys.create'],
  'platform.key.revoke.ac4': ['keys.create'],
  'platform.key.revoke.ac6': ['keys.create', 'activity-log.list', 'activity-log.undo', 'contacts.list'],
  'platform.key.revoke.ac7': ['keys.create', 'needs-attention.list'],
};

export const pending: BindingFile['pending'] = {
  'platform.key.revoke.ac5': NO_BACKUP,
};

export default {
  'platform.key.create.ac1': async ({ h, expect }) => {
    const made = await scopedKey(h, expect, { contacts: ['view'] });
    try {
      const listed = (await keys(h, expect)).find((k) => k.id === made.key.id);
      expect.equal(listed?.lastFour, made.secret.slice(-4), 'the list shows only its last four characters');
      expect.ok(!JSON.stringify(await keys(h, expect)).includes(made.secret), 'the secret never shows again');
      expect.done(await list(made.driver), "the key lists Acme's Contacts");
    } finally {
      await revoke(h, expect, made.key.id);
    }
  },

  'platform.key.create.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, ADMIN), P.KeyCreate, { name: 'master', kind: 'master' }), 'the Admin creating a master key');
  },

  'platform.key.create.ac3': async ({ h, expect }) => {
    await withRole(h, USER, lacking('contacts', ['delete']), async () => {
      const text = refused(expect, await call(as(h, USER), P.KeyCreate, { name: 'deleter', kind: 'scoped', rights: { contacts: ['view', 'delete'] } }), 'forbidden', 'a key that can delete Contacts');
      mentions(expect, text, ['delete'], 'a key cannot do more than its maker');
    });
  },

  'platform.key.create.ac4': async ({ h, expect }) => {
    const yesterday = new Date(Date.now() - DAY).toISOString();
    const before = (await keys(h, expect)).length;
    const text = refused(expect, await call(as(h, ADMIN), P.KeyCreate, { name: 'stale', kind: 'scoped', rights: CONTACT_RIGHTS, expiresAt: yesterday }), 'invalid_input', 'a key that expired yesterday', 'expiresAt');
    mentions(expect, text, [yesterday.slice(0, 10)], 'the error names the date');
    expect.equal((await keys(h, expect)).length, before, 'no key is made');
  },

  'platform.key.create.ac5': async ({ h, expect }) => {
    const before = (await keys(h, expect)).length;
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const id = waits(expect, await call(assistant.driver('mcp'), P.KeyCreate, { name: 'by the assistant', kind: 'scoped', rights: CONTACT_RIGHTS }), 'the assistant creating a scoped key');
    await listedForApproval(h, expect, id);
    expect.equal((await keys(h, expect)).length, before, 'no key exists until a person approves');
  },

  'platform.key.create.ac6': async ({ h, expect }) => {
    const zygmunt = await cast(h, expect, 'Zygmunt');
    const made = await scopedKey(h, expect, { contacts: ['view'] });
    try {
      expect.refused(await call(made.driver, C.ContactGet, { id: zygmunt.id }), 'not_found', 'the Acme key reading Zygmunt in Birch');
    } finally {
      await revoke(h, expect, made.key.id);
    }
  },

  'platform.key.create.ac7': async ({ h, expect }) => {
    const made = await done(expect, account(h, OWNER), P.KeyCreate, { name: 'Harbor master', kind: 'master' }, 'the Owner creating a master key');
    try {
      expect.equal(made.key.subAccountIds, null, 'it reaches the whole Account');
      for (const name of ['Acme', 'Birch', 'Cedar']) expect.done(await list(bearer(h, made.secret, name)), `the master key lists Contacts in ${name}`);
    } finally {
      await done(expect, account(h, OWNER), P.KeyRevoke, { id: made.key.id }, 'revoking it');
    }
  },

  'platform.key.revoke.ac1': async ({ h, expect }) => {
    const made = await scopedKey(h, expect, { contacts: ['view'] });
    expect.done(await list(made.driver), 'the key is in use');
    await revoke(h, expect, made.key.id);
    await poll(async () => ((await list(made.driver)).ok ? null : true), 'its next call refused', 5_000);
    await loggedBy(h, expect, made.key.id, ADMIN, 'revoking it');
  },

  'platform.key.revoke.ac2': async ({ h, expect }) => {
    const made = await scopedKey(h, expect, { contacts: ['view'] });
    try {
      const rotated = await done(expect, as(h, ADMIN), P.KeyRotate, { id: made.key.id }, 'rotating it');
      expect.done(await list(bearer(h, rotated.secret)), 'the new secret works at once');
      expect.done(await list(made.driver), 'the old one keeps working for now');
      const overlap = Date.parse(rotated.oldSecretValidUntil) - Date.now();
      expect.ok(overlap > DAY - 60_000 && overlap <= DAY, `the old secret is refused after 24 hours (${overlap} ms left)`);
    } finally {
      await revoke(h, expect, made.key.id);
    }
  },

  'platform.key.revoke.ac3': async ({ h, expect }) => {
    const made = await scopedKey(h, expect, { contacts: ['view'] });
    try {
      forbidden(expect, await call(as(h, USER), P.KeyRevoke, { id: made.key.id }), 'Sam revoking it');
    } finally {
      await revoke(h, expect, made.key.id);
    }
  },

  'platform.key.revoke.ac4': async ({ h, expect }) => {
    const made = await scopedKey(h, expect, { contacts: ['view'] });
    await revoke(h, expect, made.key.id);
    expect.equal((await done(expect, as(h, ADMIN), P.KeyRevoke, { id: made.key.id }, 'revoking it again')).status, 'revoked', 'it stays revoked');
  },

  'platform.key.revoke.ac6': async ({ h, expect }) => {
    const made = await scopedKey(h, expect, { contacts: ['view'] });
    await revoke(h, expect, made.key.id);
    const log = await done(expect, as(h, ADMIN), P.ActivityList, { recordId: made.key.id, limit: 1 }, 'the revoke in the log');
    refused(expect, await call(as(h, ADMIN), P.ActivityUndo, { entryId: log.entries[0]!.id }), 'invalid_input', 'undoing the revoke', 'entryId');
    expect.ok(!(await list(made.driver)).ok, 'the key stays revoked');
  },

  'platform.key.revoke.ac7': async ({ h, expect }) => {
    const name = `expiring ${Date.now()}`;
    const made = await scopedKey(h, expect, { contacts: ['view'] }, { name, expiresAt: new Date(Date.now() + 7 * DAY - 60 * 60 * 1000).toISOString() });
    try {
      const items = about(await attention(h, expect, ADMIN), [name]);
      expect.ok(items.length === 1, `one item names the key, got ${items.length}`);
      expect.equal(items[0]?.fix.tool, P.KeyRotate.name, 'and offers to rotate it');
    } finally {
      await revoke(h, expect, made.key.id);
    }
  },
} satisfies Bindings;
