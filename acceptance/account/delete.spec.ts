// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, SALE_TOOLS, brandId, client, listed, owner, plan, revive, subId, subscribe, unsubscribe } from '../_support/account.ts';
import { OWNER, accountScope, withoutRight } from '../_support/money.ts';
import { C, R, approvalOf, call, clock, done, forbidden, loggedBy, mentions, passTo, refused, rest } from '../_support/steps.ts';

const DAY = 86_400_000;

async function contactCount(h: Harness, expect: Expect): Promise<number> {
  return (await done(expect, rest(h, OWNER, 'Cedar'), C.ContactList, { limit: 1 }, "counting Cedar's Contacts")).count;
}

async function live(h: Harness, expect: Expect, name: string): Promise<boolean> {
  const c = await client(h, expect, subId(h, name));
  return c !== null && c.deletedAt === null;
}

export const uses: BindingFile['uses'] = {
  'account.client.delete.ac1': ['clients.list', 'clients.resume'],
  'account.client.delete.ac2': ['clients.list'],
  'account.client.delete.ac3': ['clients.list'],
  'account.client.delete.ac4': [...SALE_TOOLS, 'clients.list', 'client-plans.cancel'],
  'account.client.delete.ac5': ['clients.list', 'clients.resume', 'contacts.list'],
  'account.client.delete.ac6': ['clients.list', 'approvals.get'],
  'account.client.delete.ac8': ['clients.list'],
  'account.client.delete.ac7': ['clients.create', 'clients.list'],
};

export default {
  'account.client.delete.ac1': async ({ h, expect }) => {
    const id = subId(h, 'Cedar');
    try {
      const deleted = await done(expect, owner(h), A.ClientsDelete, { id, confirmName: 'Cedar' }, 'deleting Cedar, typing its name');
      expect.ok(!(await listed(expect, owner(h))).names.includes('Cedar'), 'Cedar leaves the client list and switcher');
      const trashed = await client(h, expect, id);
      expect.ok(trashed?.deletedAt !== null, 'Cedar shows in the trash');
      const purge = Date.parse(deleted.purgeAt ?? '') - Date.parse(deleted.deletedAt ?? '');
      expect.ok(Math.abs(purge - 30 * DAY) < DAY, `with its purge date 30 days on (${deleted.purgeAt})`);
      await loggedBy(h, expect, id, OWNER, 'the delete');
    } finally {
      await revive(h, expect, id);
    }
  },
  'account.client.delete.ac2': async ({ h, expect }) => {
    await withoutRight(h, 'clients', 'delete', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.ClientsDelete, { id: subId(h, 'Cedar'), confirmName: 'Cedar' }), `over ${d.surface}`);
    });
    expect.ok(await live(h, expect, 'Cedar'), 'Cedar is unchanged');
  },
  'account.client.delete.ac3': async ({ h, expect }) => {
    refused(expect, await call(owner(h), A.ClientsDelete, { id: subId(h, 'Cedar'), confirmName: 'Cedarr' }), 'invalid_input', 'the wrong name typed', 'confirmName');
    expect.ok(await live(h, expect, 'Cedar'), 'Cedar is unchanged');
  },
  'account.client.delete.ac4': async ({ h, expect }) => {
    const basic = await plan(h, expect, 'Basic');
    await subscribe(h, expect, 'Birch', basic.id);
    try {
      const message = refused(expect, await call(owner(h), A.ClientsDelete, { id: subId(h, 'Birch'), confirmName: 'Birch' }), 'invalid_input', 'deleting Birch', 'id');
      mentions(expect, message, ['subscription', 'cancel'], "the error says to cancel Birch's subscription first");
      expect.ok(await live(h, expect, 'Birch'), 'nothing changes');
    } finally {
      await unsubscribe(h, expect, 'Birch');
    }
  },
  'account.client.delete.ac5': async ({ h, expect }) => {
    const id = subId(h, 'Cedar');
    const contacts = await contactCount(h, expect);
    await done(expect, owner(h), A.ClientsDelete, { id, confirmName: 'Cedar' }, 'deleting Cedar');
    try {
      const back = await done(expect, owner(h), A.ClientsRestore, { id }, 'restoring Cedar');
      expect.ok(back.deletedAt === null && back.pausedAt !== null, 'Cedar returns paused');
      expect.equal(await contactCount(h, expect), contacts, 'with its Contacts');
      await loggedBy(h, expect, id, OWNER, 'the restore');
    } finally {
      await revive(h, expect, id);
    }
  },
  'account.client.delete.ac6': async ({ h, expect }) => {
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, A.ClientsDelete, { id: subId(h, 'Cedar'), confirmName: 'Cedar' }), 'the assistant deletes Cedar');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.ok(await live(h, expect, 'Cedar'), 'Cedar stays as it is');
  },
  'account.client.delete.ac7': async ({ h, expect }) => {
    const name = `Cedar copy ${Date.now()}`;
    const made = await done(expect, owner(h), A.ClientsCreate, { name, timeZone: 'Europe/Paris', brandId: brandId(h) }, `creating '${name}'`);
    await done(expect, owner(h), A.ClientsDelete, { id: made.id, confirmName: name }, `deleting '${name}'`);
    await passTo(h, clock(h) + 31 * DAY);
    expect.equal(await client(h, expect, made.id), null, 'it is gone from the trash 31 days on');
    expect.refused(await call(owner(h), A.ClientsRestore, { id: made.id }), 'not_found', 'it cannot be restored');
    const again = await done(expect, owner(h), A.ClientsCreate, { name, timeZone: 'Europe/Paris', brandId: brandId(h) }, 'creating a Sub-account of the same name');
    expect.equal(again.name, name, 'its name can be used again');
  },
  'account.client.delete.ac8': async ({ h, expect }) => {
    refused(expect, await call(accountScope(h, 'Sam'), A.ClientsDelete, { id: subId(h, 'Cedar'), confirmName: 'Cedar' }), 'forbidden', 'Sam deletes Cedar by its id');
    expect.ok(await live(h, expect, 'Cedar'), 'Cedar is unchanged');
  },
} satisfies Bindings;
