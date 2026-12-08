// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import { newPassword, signIn } from '../../tests/src/sign-in.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, HARBOR_ADMIN, OWNER, P, USER, account, as, connect, lacking, listedForApproval, mailTo, scopedKey, seenNotManagedFromAcme, staffManager, uid, waits } from '../_support/platform.ts';
import { R, ada, call, done, forbidden, ident, loggedBy, mentions, poll, refused, withRole } from '../_support/steps.ts';

const PAT = 'pat@example.com';

function patMail(h: Harness, mark: number) {
  return h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(PAT));
}

const pat = (h: Harness) => ident(h, PAT);

async function invitationLink(h: Harness, expect: Expect, email: string, mark: number, brand: string): Promise<string> {
  const mail = await poll(async () => h.fakes.email.sent.slice(mark).find((m) => m.to.includes(email)) ?? null, `the invitation email to ${email}`, 15_000);
  const body = `${mail.subject} ${mail.text ?? ''} ${mail.html ?? ''}`;
  expect.ok(body.includes(brand), `the email comes in ${brand}'s Brand: ${mail.subject}`);
  const link = /https?:\/\/[^\s"'<>]+/.exec(`${mail.text ?? ''} ${mail.html ?? ''}`)?.[0];
  expect.ok(link !== undefined, `the invitation email has a link to accept it, got: ${(mail.text ?? '').slice(0, 300)}`);
  return link as string;
}

async function signsIn(h: Harness, expect: Expect, host: string, email: string, password: string, what: string) {
  return done(expect, signIn(h).page(host), P.SessionCreate, { email, password }, what);
}

async function withoutKim<T>(h: Harness, expect: Expect, fn: (removed: Awaited<ReturnType<typeof removeKim>>) => Promise<T>): Promise<T> {
  const removed = await removeKim(h, expect);
  try {
    return await fn(removed);
  } finally {
    await done(expect, staffManager(h), P.UsersRestore, { userId: uid(h, 'Kim') }, 'restoring Kim');
  }
}
async function removeKim(h: Harness, expect: Expect) {
  await seenNotManagedFromAcme(h, expect, 'Kim', (d) => call(d, P.UsersRemove, { userId: uid(h, 'Kim') }), 'removing Kim');
  return done(expect, staffManager(h), P.UsersRemove, { userId: uid(h, 'Kim') }, 'the Admin removing Kim');
}

async function kimRefused(h: Harness, what: string): Promise<void> {
  await poll(async () => {
    const outcome = await call(as(h, 'Kim'), C.ContactList, { limit: 1 });
    return !outcome.ok && outcome.error.code === 'unauthenticated' ? true : null;
  }, what, 5_000);
}

export const uses: BindingFile['uses'] = {
  'platform.user.invite.ac7': ['approvals.list'],
  'platform.user.remove.ac1': ['contacts.list', 'users.list', 'users.remove', 'users.restore'],
  'platform.user.remove.ac2': ['keys.create', 'contacts.list', 'users.list', 'users.remove', 'users.restore'],
  'platform.user.remove.ac5': ['contacts.list', 'grants.create', 'grants.list', 'users.list', 'users.remove', 'users.restore'],
  'platform.user.remove.ac6': ['contacts.list', 'approvals.list'],
  'platform.user.remove.ac7': ['contacts.create', 'contacts.get', 'records.owner.set'],
};

export default {
  'platform.user.invite.ac1': async ({ h, expect }) => {
    const email = pat(h);
    const mark = h.fakes.email.sent.length;
    const invitation = await done(expect, as(h, ADMIN), P.UsersInvite, { email, role: { builtIn: 'user' } }, 'inviting pat@example.com to Acme');
    await loggedBy(h, expect, invitation.id, ADMIN, 'inviting');
    const link = await invitationLink(h, expect, email, mark, h.world.brand('Harbor Digital').name);
    const password = newPassword();
    const accepted = await signIn(h).acceptInvitation(link, password);
    expect.ok(accepted.status < 400, `accepting the invitation on the sign-in pages, got ${accepted.status}: ${accepted.text.slice(0, 200)}`);
    const team = await done(expect, as(h, ADMIN), P.UsersList, { query: email, limit: 10 }, "Acme's team");
    const user = team.users.find((u) => u.email === email);
    expect.ok(user !== undefined, 'the new User is in Acme');
    expect.equal(user?.role, { builtIn: 'user' }, 'with the User role');
    const session = await signsIn(h, expect, h.world.brand('Harbor Digital').host, email, password, "the new User signing in on Harbor's host");
    expect.ok(session.subAccountIds.includes(h.world.subAccount('Acme').id), 'and works in Acme');
  },

  'platform.user.invite.ac4': async ({ h, expect }) => {
    const email = pat(h);
    const juniperPassword = newPassword();
    const juniperUser = await signIn(h).addPerson('Juniper', email, juniperPassword);
    const juniperHost = h.world.brands.find((b) => b.accountId === h.world.account('Juniper').id)?.host ?? '';
    const before = await done(expect, as(h, 'Juniper Admin', 'Juniper'), P.UsersList, { query: email, limit: 10 }, "Juniper's team before");
    expect.ok(before.users.some((u) => u.id === juniperUser.id), 'pat@example.com is a User of Juniper');
    const mark = h.fakes.email.sent.length;
    await done(expect, as(h, ADMIN), P.UsersInvite, { email, role: { builtIn: 'user' } }, 'inviting pat@example.com to Acme');
    const link = await invitationLink(h, expect, email, mark, h.world.brand('Harbor Digital').name);
    const harborPassword = newPassword();
    const accepted = await signIn(h).acceptInvitation(link, harborPassword);
    expect.ok(accepted.status < 400, `accepting with a password of its own, got ${accepted.status}: ${accepted.text.slice(0, 200)}`);
    const team = await done(expect, as(h, ADMIN), P.UsersList, { query: email, limit: 10 }, "Acme's team");
    const harborUser = team.users.find((u) => u.email === email);
    expect.ok(harborUser !== undefined && harborUser.id !== juniperUser.id, 'a separate User is made in Harbor');
    const harbor = await signsIn(h, expect, h.world.brand('Harbor Digital').host, email, harborPassword, "the Harbor User's own password on Harbor's host");
    expect.equal(harbor.userId, harborUser?.id, "it signs in as Harbor's User");
    expect.refused(await call(signIn(h).page(h.world.brand('Harbor Digital').host), P.SessionCreate, { email, password: juniperPassword }), 'unauthenticated', "Juniper's password on Harbor's host");
    const juniper = await signsIn(h, expect, juniperHost, email, juniperPassword, "Juniper's password on Juniper's host");
    expect.equal(juniper.userId, juniperUser.id, "Juniper's User signs in as before");
    const after = await done(expect, as(h, 'Juniper Admin', 'Juniper'), P.UsersList, { query: email, limit: 10 }, "Juniper's team after");
    expect.equal(after.users.find((u) => u.id === juniperUser.id), before.users.find((u) => u.id === juniperUser.id), "Juniper's User is unchanged");
  },

  'platform.user.invite.ac5': async ({ h, expect }) => {
    const email = pat(h);
    const mark = h.fakes.email.sent.length;
    const invitation = await done(expect, as(h, ADMIN), P.UsersInvite, { email, role: { builtIn: 'user' } }, 'inviting pat@example.com');
    await h.clock.advance(8 * 86_400_000);
    const cancelled = await done(expect, as(h, ADMIN), P.InvitationCancel, { id: invitation.id }, 'reading the invitation 8 days on (cancelling an expired one is kept)');
    expect.equal(cancelled.status, 'expired', 'the invitation sent 8 days ago has expired');
    const link = await invitationLink(h, expect, email, mark, h.world.brand('Harbor Digital').name);
    const opened = await signIn(h).open(link);
    mentions(expect, opened.text, ['expired'], 'opening its link says the invitation expired');
    const accepted = await signIn(h).acceptInvitation(link, newPassword());
    expect.ok(accepted.status >= 400, `and it cannot be accepted, got ${accepted.status}`);
    const team = await done(expect, as(h, ADMIN), P.UsersList, { query: email, limit: 10 }, "Acme's team");
    expect.equal(team.users.filter((u) => u.email === email).length, 0, 'no User is made');
  },

  'platform.user.invite.ac2': async ({ h, expect }) => {
    const mark = h.fakes.email.sent.length;
    forbidden(expect, await call(as(h, USER), P.UsersInvite, { email: PAT, role: { builtIn: 'user' } }), 'Sam inviting pat@example.com');
    expect.equal(patMail(h, mark).length, 0, 'no email is sent');
  },

  'platform.user.invite.ac3': async ({ h, expect }) => {
    const mark = h.fakes.email.sent.length;
    const kim = h.world.user('Kim').email;
    const text = refused(expect, await call(as(h, ADMIN), P.UsersInvite, { email: kim, role: { builtIn: 'user' } }), 'invalid_input', 'inviting a User of Harbor again', 'email');
    mentions(expect, text, ['already'], 'the error says that person is already a User');
    expect.equal(mailTo(h, 'Kim', mark).length, 0, 'no invitation is sent');
  },

  'platform.user.invite.ac6': async ({ h, expect }) => {
    const invitation = await done(expect, as(h, ADMIN), P.UsersInvite, { email: PAT, role: { builtIn: 'user' } }, 'inviting pat@example.com');
    const cancelled = await done(expect, as(h, ADMIN), P.InvitationCancel, { id: invitation.id }, 'cancelling the invitation');
    expect.equal(cancelled.status, 'cancelled', 'the invitation is cancelled, so its link stops working');
    await loggedBy(h, expect, invitation.id, ADMIN, 'cancelling');
  },

  'platform.user.invite.ac7': async ({ h, expect }) => {
    const mark = h.fakes.email.sent.length;
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const id = waits(expect, await call(assistant.driver('mcp'), P.UsersInvite, { email: PAT, role: { builtIn: 'admin' } }), 'the assistant inviting pat@example.com as an Admin');
    await listedForApproval(h, expect, id);
    expect.equal(patMail(h, mark).length, 0, 'nothing is sent until someone approves');
  },

  'platform.user.remove.ac1': async ({ h, expect }) => {
    expect.done(await call(as(h, 'Kim'), C.ContactList, { limit: 1 }), 'Kim works before');
    await withoutKim(h, expect, async (removed) => {
      expect.equal(removed.status, 'removed', 'Kim is removed');
      await kimRefused(h, "Kim's next request refused within 5 seconds");
      await loggedBy(h, expect, uid(h, 'Kim'), HARBOR_ADMIN, 'removing Kim');
    });
  },

  'platform.user.remove.ac2': async ({ h, expect }) => {
    const all = lacking('none', []);
    const { key, assistant } = await withRole(h, 'Kim', all, async () => ({
      key: await scopedKey(h, expect, { contacts: ['view'] }, { who: 'Kim' }),
      assistant: h.assistant('Kim', { subAccount: 'Acme' }),
    }));
    expect.done(await call(assistant.driver('mcp'), C.ContactList, { limit: 1 }), "Kim's assistant works before");
    await withoutKim(h, expect, async () => {
      expect.done(await call(key.driver, C.ContactList, { limit: 1 }), 'the key keeps working');
      expect.ok(!(await call(assistant.driver('mcp'), C.ContactList, { limit: 1 })).ok, "the assistant's next call is refused");
    });
    await done(expect, as(h, ADMIN), P.KeyRevoke, { id: key.key.id }, 'revoking the key afterwards');
  },

  'platform.user.remove.ac3': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, USER), P.UsersRemove, { userId: uid(h, 'Kim') }), 'Sam removing Kim');
  },

  'platform.user.remove.ac4': async ({ h, expect }) => {
    const text = refused(expect, await call(account(h, OWNER), P.UsersRemove, { userId: uid(h, OWNER) }), 'invalid_input', "Harbor's only Owner removing themselves", 'userId');
    mentions(expect, text, ['Owner'], 'an Account needs at least one Owner');
  },

  'platform.user.remove.ac5': async ({ h, expect }) => {
    const { grant } = await connect(h, expect, 'Kim');
    await removeKim(h, expect);
    await seenNotManagedFromAcme(h, expect, 'Kim', (d) => call(d, P.UsersRestore, { userId: uid(h, 'Kim') }), 'restoring Kim', true);
    const restored = await done(expect, staffManager(h), P.UsersRestore, { userId: uid(h, 'Kim') }, 'restoring Kim');
    expect.equal(restored.status, 'active', 'Kim is back');
    expect.done(await call(as(h, 'Kim'), C.ContactList, { limit: 1 }), 'Kim works again with her Role');
    const grants = await done(expect, as(h, 'Kim'), P.GrantList, {}, "Kim's Grants");
    expect.equal(grants.grants.find((g) => g.id === grant.id)?.status, 'ended', "her assistant's Grant stays ended");
  },

  'platform.user.remove.ac6': async ({ h, expect }) => {
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const id = waits(expect, await call(assistant.driver('mcp'), P.UsersRemove, { userId: uid(h, 'Kim') }), 'the assistant removing Kim');
    await listedForApproval(h, expect, id);
    expect.done(await call(as(h, 'Kim'), C.ContactList, { limit: 1 }), 'Kim keeps working');
  },

  'platform.user.remove.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, as(h, ADMIN), R.OwnerSet, { recordId: a.id, ownerId: uid(h, 'Kim') }, 'Kim owns Ada');
    await withoutKim(h, expect, async () => {
      const seen = await done(expect, as(h, ADMIN), C.ContactGet, { id: a.id }, 'reading Ada');
      expect.equal(seen.ownerId, uid(h, 'Kim'), 'Ada still shows Kim as owner until someone reassigns her');
    });
  },
} satisfies Bindings;
