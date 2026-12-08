// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { P as PAY, PAY_TOOLS, draft, paidInvoice, send } from '../_support/payments.ts';
import type { In } from '../contracts/shared.ts';
import { ADMIN, OWNER, P, USER, about, type Act, account, as, attention, bearer, lacking, listedForApproval, seenNotManagedFromAcme, staffManager, sub, uid, waits } from '../_support/platform.ts';
import { ada, call, cast, done, field, forbidden, loggedBy, mentions, refused, unknownField, withRole } from '../_support/steps.ts';
import * as WF from '../_support/workflows.ts';
import { S, firstPage, savePage, springSale } from '../_support/sites.ts';

type Role = Awaited<ReturnType<typeof frontDesk>>;
const FRONT_DESK: Record<string, Act[]> = { contacts: ['view', 'create'] };

async function roles(h: Harness, expect: Expect) {
  return (await done(expect, as(h, ADMIN), P.RoleList, {}, "listing Acme's Roles")).roles;
}

async function frontDesk(h: Harness, expect: Expect) {
  const found = (await roles(h, expect)).find((r) => r.name === 'Front desk');
  return found ?? done(expect, as(h, ADMIN), P.RoleCreate, { name: 'Front desk', rights: { ...FRONT_DESK } }, "creating 'Front desk'");
}

const ACCOUNT_STAFF = new Set([USER, 'Kim']);
const roleSetter = (h: Harness, who: string) => (ACCOUNT_STAFF.has(who) ? staffManager(h) : as(h, ADMIN));

async function giveRole<T>(h: Harness, expect: Expect, who: string, role: In<typeof P.UsersRoleSet>['role'], fn: () => Promise<T>): Promise<T> {
  await done(expect, roleSetter(h, who), P.UsersRoleSet, { userId: uid(h, who), role }, `giving ${who} a Role`);
  try {
    return await fn();
  } finally {
    await done(expect, roleSetter(h, who), P.UsersRoleSet, { userId: uid(h, who), role: { builtIn: 'user' } }, `giving ${who} the User Role back`);
  }
}

const LEE_REACH = (h: Harness) => ({ subAccountIds: [sub(h, 'Birch'), sub(h, 'Cedar')] });
async function setLeeReach(h: Harness, expect: Expect, names: string[]) {
  return done(expect, account(h), P.UsersReachSet, { userId: uid(h, 'Lee'), reach: { subAccountIds: names.map((n) => sub(h, n)) } }, `Lee reaching ${names.join(', ')}`);
}
const restoreLee = (h: Harness, expect: Expect) => done(expect, account(h), P.UsersReachSet, { userId: uid(h, 'Lee'), reach: LEE_REACH(h) }, "Lee's reach set back");

const DESK = 'Acme User';

const contactsIn = (h: Harness, who: string, subAccount: string) => call(as(h, who, subAccount), C.ContactList, { limit: 1 });

async function keyOfFrontDesk(h: Harness, expect: Expect) {
  const role = await frontDesk(h, expect);
  await done(expect, as(h, ADMIN), P.RoleUpdate, { id: role.id, rights: { ...FRONT_DESK, settings: ['view', 'manage-settings'] } }, "letting 'Front desk' make keys");
  const made = await giveRole(h, expect, DESK, { roleId: role.id }, () =>
    done(expect, as(h, DESK), P.KeyCreate, { name: 'front desk adds', kind: 'scoped', rights: { contacts: ['create'] } }, `${DESK} making a key that adds Contacts`),
  );
  return { role, secret: made.secret, key: made.key };
}

const addContact = (h: Harness, secret: string, n: string) => call(bearer(h, secret), C.ContactCreate, { firstName: `Keyed ${n}`, email: `keyed-${n}@example.com` });

export const uses: BindingFile['uses'] = {
  'platform.role.custom.ac1': ['roles.list'],
  'platform.role.custom.ac3': ['roles.list'],
  'platform.role.custom.ac5': ['users.role.set', 'contacts.export.start', 'contacts.create'],
  'platform.role.custom.ac6': ['users.role.set', 'contacts.create', 'contacts.update', 'contacts.get', 'contacts.list', 'custom-fields.create', 'custom-fields.list'],
  'platform.role.custom.ac7': ['roles.list', 'approvals.list'],
  'platform.role.custom.ac8': ['roles.list', 'users.list', 'users.role.set', 'contacts.create', 'activity-log.list', 'activity-log.undo'],
  'platform.role.custom.ac9': ['roles.create', 'roles.list', 'users.role.set', 'workflows.create', 'workflows.update', 'workflows.publish', 'sites.projects.create', 'sites.pages.update', 'sites.projects.publish'],
  'platform.role.custom.ac11': ['roles.list'],
  'platform.role.assign.ac1': ['contacts.list'],
  'platform.role.assign.ac3': ['roles.create', 'roles.delete'],
  'platform.role.assign.ac4': ['contacts.create', 'contacts.get', 'contacts.list'],
  'platform.role.assign.ac5': ['approvals.list', 'roles.create'],
  'platform.role.assign.ac6': ['contacts.list', 'activity-log.list', 'activity-log.undo'],
  'platform.role.delete.ac1': ['roles.list', 'roles.create'],
  'platform.role.delete.ac2': ['roles.list', 'roles.create', 'users.role.set'],
  'platform.role.custom.ac10': [...PAY_TOOLS, 'payments.refunds.create', 'roles.create', 'users.role.set'],
  'platform.role.delete.ac3': ['roles.list', 'roles.create'],
  'platform.role.delete.ac4': ['roles.list'],
  'platform.role.delete.ac5': ['roles.list', 'roles.create', 'roles.update', 'users.role.set', 'keys.create', 'contacts.create', 'needs-attention.list'],
  'platform.role.delete.ac6': ['roles.list', 'roles.create', 'roles.update', 'users.role.set', 'keys.create', 'contacts.create', 'activity-log.list', 'activity-log.undo'],
};


export default {
  'platform.role.custom.ac1': async ({ h, expect }) => {
    const role: Role = await frontDesk(h, expect);
    expect.equal(role.rights, { ...FRONT_DESK }, 'view and create in Contacts and nothing else');
    expect.ok((await roles(h, expect)).some((r) => r.id === role.id), 'the Role is listed');
    await loggedBy(h, expect, role.id, ADMIN, 'creating the Role');
  },

  'platform.role.custom.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, USER), P.RoleCreate, { name: 'Sam role', rights: { contacts: ['view'] } }), 'Sam creating a Role');
  },

  'platform.role.custom.ac3': async ({ h, expect }) => {
    await frontDesk(h, expect);
    const before = (await roles(h, expect)).length;
    const text = refused(expect, await call(as(h, ADMIN), P.RoleCreate, { name: 'Front desk', rights: { contacts: ['view'] } }), 'invalid_input', "a second 'Front desk'", 'name');
    mentions(expect, text, ['Front desk'], 'the error names the clash');
    expect.equal((await roles(h, expect)).length, before, 'nothing is saved');
  },

  'platform.role.custom.ac4': async ({ h, expect }) => {
    await withRole(h, USER, lacking('contacts', ['export']), async () => {
      const outcome = await call(as(h, USER), P.RoleCreate, { name: 'Exporters', rights: { contacts: ['view', 'export'] } });
      mentions(expect, refused(expect, outcome, 'forbidden', 'creating a Role that can export Contacts'), ['export'], 'a Role cannot allow more than its creator');
    });
  },

  'platform.role.custom.ac5': async ({ h, expect }) => {
    const role = await done(expect, roleSetter(h, USER), P.RoleCreate, { name: `Exporters ${Date.now()}`, rights: { contacts: ['view', 'create', 'export'] } }, 'a Role that exports');
    const a = await ada(h, expect);
    const exportAda = { selection: { ids: [a.id] }, columns: ['email'] };
    await giveRole(h, expect, USER, { roleId: role.id }, async () => {
      const assistant = h.assistant(USER, { subAccount: 'Acme' });
      expect.done(await call(as(h, USER), C.ExportStart, exportAda), 'Sam can export before');
      await done(expect, roleSetter(h, USER), P.RoleUpdate, { id: role.id, rights: { contacts: ['view', 'create'] } }, 'removing export from the Role');
      forbidden(expect, await call(as(h, USER), C.ExportStart, exportAda), "Sam's next export");
      forbidden(expect, await call(assistant.driver('mcp'), C.ExportStart, exportAda), "his assistant's next export");
    });
  },

  'platform.role.custom.ac6': async ({ h, expect }) => {
    const extras = await field(h, expect, 'Extras');
    const a = await ada(h, expect, { fields: { [extras.key]: 120 } });
    const role = await done(expect, as(h, ADMIN), P.RoleCreate, { name: `No extras ${Date.now()}`, rights: { contacts: ['view', 'create', 'edit', 'export'] }, hiddenFields: [extras.key] }, 'a Role that hides Extras');
    await giveRole(h, expect, DESK, { roleId: role.id }, async () => {
      const got = await done(expect, as(h, DESK), C.ContactGet, { id: a.id }, `${DESK} reading Ada through REST`);
      expect.ok(!(extras.key in got.fields), 'no Extras on her page');
      const listed = await done(expect, as(h, DESK), C.ContactList, { limit: 500 }, `${DESK} listing Contacts`);
      expect.ok(listed.contacts.every((c) => !(extras.key in c.fields)), 'no Extras in lists');
      unknownField(expect, await call(as(h, DESK), C.ContactList, { columns: [extras.key], limit: 500 }), 'columns', 'no Extras column is offered');
      const viaAssistant = await done(expect, h.assistant(DESK, { subAccount: 'Acme' }).driver('mcp'), C.ContactGet, { id: a.id }, `${DESK}'s assistant reading Ada`);
      expect.ok(!(extras.key in viaAssistant.fields), 'no Extras in assistant answers');
    });
  },

  'platform.role.custom.ac7': async ({ h, expect }) => {
    const role = await frontDesk(h, expect);
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const id = waits(expect, await call(assistant.driver('mcp'), P.RoleUpdate, { id: role.id, rights: { contacts: ['view', 'create', 'delete'] } }), "the assistant adding delete to 'Front desk'");
    await listedForApproval(h, expect, id);
    expect.equal((await roles(h, expect)).find((r) => r.id === role.id)?.rights, role.rights, 'the Role is unchanged');
  },

  'platform.role.custom.ac9': async ({ h, expect }) => {
    const rights = { workflows: ['view', 'edit'], sites: ['view', 'edit'] } satisfies Record<string, Act[]>;
    const listed = (await done(expect, roleSetter(h, 'Kim'), P.RoleList, {}, 'listing the Roles')).roles.find((r) => r.name === 'Client editor');
    const role = listed ?? (await done(expect, roleSetter(h, 'Kim'), P.RoleCreate, { name: 'Client editor', rights }, "creating 'Client editor'"));
    expect.equal(role.rights, rights, 'view and edit, but not publish, in Workflows and the sites module');
    const welcome = await WF.draft(h, expect, 'Welcome series', WF.manual([WF.note('Welcome')]));
    const sale = await springSale(h, expect);
    await giveRole(h, expect, 'Kim', { roleId: role.id }, async () => {
      await WF.save(h, expect, welcome.id, WF.manual([WF.note('Welcome aboard')]), { who: 'Kim' });
      await savePage(h, expect, sale, firstPage(sale).id, { name: 'Spring sale, by Kim' }, 'Kim');
      forbidden(expect, await call(as(h, 'Kim'), WF.W.WorkflowPublish, { id: welcome.id }), "Kim publishing 'Welcome series'");
      forbidden(expect, await call(as(h, 'Kim'), S.ProjectPublish, { id: sale.id }), "Kim publishing 'Spring sale'");
    });
    expect.equal((await WF.get(h, expect, welcome.id)).status, 'draft', "'Welcome series' stays a draft, with Kim's change saved");
  },

  'platform.role.custom.ac8': async ({ h, expect }) => {
    const role = await frontDesk(h, expect);
    await seenNotManagedFromAcme(h, expect, 'Kim', (d) => call(d, P.UsersRoleSet, { userId: uid(h, 'Kim'), role: { roleId: role.id } }), "giving Kim 'Front desk'");
    await giveRole(h, expect, DESK, { roleId: role.id }, async () => {
      await done(expect, as(h, ADMIN), P.RoleUpdate, { id: role.id, rights: { contacts: ['view'] } }, "removing create from 'Front desk'");
      forbidden(expect, await call(as(h, DESK), C.ContactCreate, { firstName: 'Undo', email: 'undo@example.com' }), `${DESK} cannot create meanwhile`);
      const log = await done(expect, as(h, ADMIN), P.ActivityList, { recordId: role.id, limit: 1 }, 'the change in the log');
      await done(expect, as(h, ADMIN), P.ActivityUndo, { entryId: log.entries[0]!.id }, 'undoing it');
      expect.done(await call(as(h, DESK), C.ContactCreate, { firstName: 'Undo', email: `undo-${Date.now()}@example.com` }), "Users with 'Front desk' create Contacts again");
    });
  },

  'platform.role.custom.ac10': async ({ h, expect }) => {
    const clerk = await done(
      expect,
      roleSetter(h, 'Kim'),
      P.RoleCreate,
      { name: `Billing clerk ${Date.now()}`, rights: { payments: ['view', 'edit', 'send'], contacts: ['view'] } },
      "creating 'Billing clerk' with view, edit and send, but not refund, in Payments",
    );
    const { payment } = await paidInvoice(h, expect);
    const { id: adaId } = await ada(h, expect);
    const invoice = await draft(h, expect, adaId);
    await giveRole(h, expect, 'Kim', { roleId: clerk.id }, async () => {
      const sent = await send(h, expect, invoice.id, ['email'], 'Kim');
      expect.ok(sent.invoice.status !== 'draft', `Kim can send Ada an invoice, got ${sent.invoice.status}`);
      forbidden(expect, await call(as(h, 'Kim'), PAY.RefundCreate, { paymentId: payment.id }), "Kim refunding Ada's payment");
    });
  },

  'platform.role.custom.ac11': async ({ h, expect }) => {
    const user = (await roles(h, expect)).find((r) => r.builtIn === 'user');
    expect.ok(user, 'the built-in User Role is listed');
    for (const [module, action] of [['workflows', 'publish'], ['sites', 'publish'], ['payments', 'refund']] as const) {
      expect.ok(user!.rights[module]?.includes(action), `the User Role allows ${action} in ${module}`);
    }
  },

  'platform.role.assign.ac1': async ({ h, expect }) => {
    try {
      await setLeeReach(h, expect, ['Birch', 'Cedar', 'Acme']);
      expect.done(await contactsIn(h, 'Lee', 'Acme'), 'Lee can open Acme');
      await loggedBy(h, expect, uid(h, 'Lee'), OWNER, "Acme's Activity log records the change");
    } finally {
      await restoreLee(h, expect);
    }
  },

  'platform.role.assign.ac2': async ({ h, expect }) => {
    const outcome = await call(as(h, ADMIN), P.UsersReachSet, { userId: uid(h, 'Lee'), reach: { subAccountIds: [sub(h, 'Birch'), sub(h, 'Cedar'), sub(h, 'Acme')] } });
    forbidden(expect, outcome, "Acme's Admin changing Lee's reach");
  },

  'platform.role.assign.ac3': async ({ h, expect }) => {
    const gone = await done(expect, roleSetter(h, USER), P.RoleCreate, { name: `Gone ${Date.now()}`, rights: { contacts: ['view'] } }, 'a Role to delete');
    await done(expect, roleSetter(h, USER), P.RoleDelete, { id: gone.id }, 'deleting it');
    const text = refused(expect, await call(roleSetter(h, USER), P.UsersRoleSet, { userId: uid(h, USER), role: { roleId: gone.id } }), 'invalid_input', 'giving Sam the deleted Role', 'role');
    mentions(expect, text, ['not exist'], 'the error says the Role does not exist');
    forbidden(expect, await call(as(h, USER), P.RoleCreate, { name: 'still a User', rights: {} }), 'Sam keeps his Role');
  },

  'platform.role.assign.ac4': async ({ h, expect }) => {
    const zygmunt = await cast(h, expect, 'Zygmunt');
    expect.done(await call(as(h, 'Lee', 'Birch'), C.ContactGet, { id: zygmunt.id }), 'Lee has Zygmunt open');
    try {
      await setLeeReach(h, expect, ['Cedar']);
      expect.refused(await call(as(h, 'Lee', 'Birch'), C.ContactGet, { id: zygmunt.id }), 'not_found', "Lee's next action in Birch");
      expect.done(await contactsIn(h, 'Lee', 'Cedar'), 'without signing him out');
    } finally {
      await restoreLee(h, expect);
    }
  },

  'platform.role.assign.ac5': async ({ h, expect }) => {
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const id = waits(expect, await call(assistant.driver('mcp'), P.UsersRoleSet, { userId: uid(h, USER), role: { builtIn: 'admin' } }), 'the assistant making Sam an Admin');
    await listedForApproval(h, expect, id);
    forbidden(expect, await call(as(h, USER), P.RoleCreate, { name: 'still a User', rights: {} }), 'Sam keeps the User Role');
  },

  'platform.role.assign.ac6': async ({ h, expect }) => {
    try {
      await setLeeReach(h, expect, ['Cedar']);
      const log = await done(expect, account(h), P.ActivityList, { recordId: uid(h, 'Lee'), wholeAccount: true, limit: 1 }, 'the change in the log');
      await done(expect, account(h), P.ActivityUndo, { entryId: log.entries[0]!.id }, 'undoing it');
      expect.done(await contactsIn(h, 'Lee', 'Birch'), 'Lee reaches Birch again');
    } finally {
      await restoreLee(h, expect);
    }
  },

  'platform.role.delete.ac1': async ({ h, expect }) => {
    const role = await frontDesk(h, expect);
    await done(expect, as(h, ADMIN), P.RoleDelete, { id: role.id }, "deleting 'Front desk'");
    expect.ok(!(await roles(h, expect)).some((r) => r.id === role.id), 'it is gone from the list');
    await loggedBy(h, expect, role.id, ADMIN, 'deleting it');
  },

  'platform.role.delete.ac2': async ({ h, expect }) => {
    const admin = staffManager(h);
    const role = await done(expect, admin, P.RoleCreate, { name: `Front desk ${Date.now()}`, rights: { ...FRONT_DESK } }, "the Account's 'Front desk'");
    await giveRole(h, expect, USER, { roleId: role.id }, async () => {
      mentions(expect, refused(expect, await call(admin, P.RoleDelete, { id: role.id }), 'invalid_input', "deleting 'Front desk' while Sam has it", 'id'), ['Sam'], 'the error names Sam');
    });
    await done(expect, admin, P.RoleDelete, { id: role.id }, 'deleting it once Sam no longer has it');
  },

  'platform.role.delete.ac3': async ({ h, expect }) => {
    const role = await frontDesk(h, expect);
    forbidden(expect, await call(as(h, USER), P.RoleDelete, { id: role.id }), 'Sam deleting it');
  },

  'platform.role.delete.ac4': async ({ h, expect }) => {
    const user = (await roles(h, expect)).find((r) => r.builtIn === 'user');
    mentions(expect, refused(expect, await call(as(h, ADMIN), P.RoleDelete, { id: user!.id }), 'invalid_input', 'deleting the built-in User Role', 'id'), ['built-in'], 'built-in Roles cannot be deleted');
  },

  'platform.role.delete.ac5': async ({ h, expect }) => {
    const { role, secret, key } = await keyOfFrontDesk(h, expect);
    expect.done(await addContact(h, secret, 'a'), 'the key adds Contacts before');
    await done(expect, as(h, ADMIN), P.RoleDelete, { id: role.id }, "deleting 'Front desk'");
    expect.ok(!(await addContact(h, secret, 'b')).ok, "the key's calls are refused");
    expect.ok(about(await attention(h, expect, ADMIN), [key.name]).length > 0, 'Needs attention asks an Admin to approve the key again');
  },

  'platform.role.delete.ac6': async ({ h, expect }) => {
    const { role, secret } = await keyOfFrontDesk(h, expect);
    await done(expect, as(h, ADMIN), P.RoleDelete, { id: role.id }, "deleting 'Front desk'");
    const log = await done(expect, as(h, ADMIN), P.ActivityList, { recordId: role.id, limit: 1 }, 'the delete in the log');
    await done(expect, as(h, ADMIN), P.ActivityUndo, { entryId: log.entries[0]!.id }, 'undoing the delete');
    expect.ok((await roles(h, expect)).some((r) => r.id === role.id), 'the Role is back');
    expect.done(await addContact(h, secret, 'c'), "the key's calls work again");
  },
} satisfies Bindings;
