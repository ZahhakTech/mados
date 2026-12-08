// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import { newPassword, signIn } from '../../tests/src/sign-in.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, SALE_TOOLS, owner, plan, subId, subscribe } from '../_support/account.ts';
import { ACME_ADMIN, ACME_USER, OWNER, usd } from '../_support/money.ts';
import { C, approvalOf, call, done, forbidden, ident, many, mentions, poll, refused, rest, userId } from '../_support/steps.ts';
import * as P from '../contracts/platform.ts';

const newEmail = () => `seat-${randomUUID().slice(0, 8)}@example.com`;

async function seats(h: Harness, expect: Expect) {
  return done(expect, owner(h), A.SeatsGet, { subAccountId: subId(h, 'Acme') }, "Acme's seats");
}

async function onTeam(h: Harness, expect: Expect) {
  const team = await plan(h, expect, 'Team', { perSeat: true, price: usd(25) });
  await subscribe(h, expect, 'Acme', team.id);
  return team;
}

const INVITE = ['users.invite'];

export const uses: BindingFile['uses'] = {
  'account.client-plan.seats.ac1': [...SALE_TOOLS, ...INVITE],
  'account.client-plan.seats.ac3': [...SALE_TOOLS, 'contacts.create', 'contacts.list'],
  'account.client-plan.seats.ac2': [...SALE_TOOLS, ...INVITE],
  'account.client-plan.seats.ac4': [...SALE_TOOLS, ...INVITE],
  'account.client-plan.seats.ac5': [...SALE_TOOLS, 'users.remove', 'users.restore', 'contacts.list'],
  'account.client-plan.seats.ac6': [...SALE_TOOLS, ...INVITE, 'approvals.get'],
};

export default {
  'account.client-plan.seats.ac1': async ({ h, expect }) => {
    await onTeam(h, expect);
    const before = await seats(h, expect);
    const seatsBefore = before.subscription?.seats ?? before.users.used;
    const email = ident(h, 'pat@example.com');
    const browser = await h.browser();
    const page = await browser.page({ as: ACME_ADMIN, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', 'settings/staff'));
    await page.getByTestId('invite-open').click({ timeout: 15_000 });
    await page.locator('#invite-email').fill(email);
    const dialog = page.getByTestId('invite');
    const shown = (await dialog.textContent({ timeout: 5_000 })) ?? '';
    expect.ok(/25(\.00)?\b/.test(shown), `the extra charge of 25 a month shows in the invite dialog before they confirm, got: ${shown.replace(/\s+/g, ' ').slice(0, 300)}`);
    const mark = h.fakes.email.sent.length;
    await dialog.getByRole('button', { name: /invite|send/i }).last().click();
    const mail = await poll(async () => h.fakes.email.sent.slice(mark).find((m) => m.to.includes(email)) ?? null, 'the invitation email', 15_000);
    const link = /https?:\/\/[^\s"'<>]+/.exec(`${mail.text ?? ''} ${mail.html ?? ''}`)?.[0];
    expect.ok(link !== undefined, `the invitation email has a link to accept it, got: ${(mail.text ?? '').slice(0, 200)}`);
    const accepted = await signIn(h).acceptInvitation(link as string, newPassword());
    expect.ok(accepted.status < 400, `accepting the invitation on the sign-in pages, got ${accepted.status}: ${accepted.text.slice(0, 200)}`);
    const after = await seats(h, expect);
    expect.equal(after.users.used, before.users.used + 1, 'the User is added');
    expect.equal(after.subscription?.seats ?? null, seatsBefore + 1, `Acme's subscription has ${seatsBefore + 1} seats`);
  },
  'account.client-plan.seats.ac2': async ({ h, expect }) => {
    const used = (await seats(h, expect)).users.used;
    const full = await plan(h, expect, `Pro ${used} seats`, { seats: used });
    await subscribe(h, expect, 'Acme', full.id);
    const drivers = [...h.as(ACME_ADMIN, { subAccount: 'Acme' }).drivers, h.assistant(ACME_ADMIN, { subAccount: 'Acme' }).driver('mcp')];
    for (const d of drivers) {
      const outcome = await call(d, P.UsersInvite, { email: newEmail(), role: { builtIn: 'user' } });
      const message = refused(expect, outcome, 'invalid_input', `adding a User over ${d.surface}`);
      mentions(expect, message, [String(used)], `the error names the ${used}-seat limit`);
    }
    expect.equal((await seats(h, expect)).users.used, used, 'no User is added');
  },
  'account.client-plan.seats.ac4': async ({ h, expect }) => {
    await onTeam(h, expect);
    const before = await seats(h, expect);
    forbidden(expect, await call(rest(h, 'Sam', 'Acme'), P.UsersInvite, { email: newEmail(), role: { builtIn: 'user' } }), 'Sam adds a User to Acme');
    expect.equal((await seats(h, expect)).subscription?.seats ?? null, before.subscription?.seats ?? null, 'no seat is added');
  },
  'account.client-plan.seats.ac5': async ({ h, expect }) => {
    await onTeam(h, expect);
    const before = await seats(h, expect);
    const seatsNow = before.subscription?.seats ?? before.users.used;
    await done(expect, rest(h, ACME_USER, 'Acme'), C.ContactList, { limit: 1 }, `${ACME_USER} works in Acme`);
    await done(expect, rest(h, ACME_ADMIN, 'Acme'), P.UsersRemove, { userId: userId(h, ACME_USER) }, `the Admin removes ${ACME_USER}`);
    try {
      expect.ok(!(await call(rest(h, ACME_USER, 'Acme'), C.ContactList, { limit: 1 })).ok, 'the User loses access at once');
      const after = await seats(h, expect);
      expect.equal(after.seatsAtRenewal, seatsNow - 1, 'the subscription drops one seat at the next renewal');
      expect.equal(after.subscription?.seats ?? null, before.subscription?.seats ?? null, 'and keeps its seats until then');
    } finally {
      await done(expect, rest(h, ACME_ADMIN, 'Acme'), P.UsersRestore, { userId: userId(h, ACME_USER) }, `${ACME_USER} back for later steps`);
    }
  },
  'account.client-plan.seats.ac6': async ({ h, expect }) => {
    await onTeam(h, expect);
    const before = await seats(h, expect);
    const assistant = h.assistant(ACME_ADMIN, { subAccount: 'Acme', spendingLeftMicros: 10_000_000 }).driver('mcp');
    const outcome = await call(assistant, P.UsersInvite, { email: newEmail(), role: { builtIn: 'user' } });
    approvalOf(expect, outcome, 'the assistant adds a User');
    if (!outcome.ok) mentions(expect, outcome.error.message, ['cap'], 'because the charge is above its spending cap');
    expect.equal((await seats(h, expect)).users.used, before.users.used, 'the User is not added');
  },
  'account.client-plan.seats.ac3': async ({ h, expect }) => {
    const held = (await done(expect, rest(h, OWNER, 'Acme'), C.ContactList, { limit: 1 }, "counting Acme's Contacts")).count;
    const limit = Math.max(200, held);
    if (held < limit) await many(h, expect, limit - held);
    const p = await plan(h, expect, 'Pro 200', { limits: { contacts: limit } });
    await subscribe(h, expect, 'Acme', p.id);
    const seats = await done(expect, owner(h), A.SeatsGet, { subAccountId: subId(h, 'Acme') }, "Acme's limits");
    expect.equal([seats.contacts.used, seats.contacts.limit], [limit, limit], `'Pro' allows ${limit} Contacts, and Acme holds ${limit}`);
    const message = refused(expect, await call(rest(h, ACME_ADMIN, 'Acme'), C.ContactCreate, { firstName: 'One', lastName: 'Too Many', email: 'one-too-many@example.com' }), 'invalid_input', 'adding a Contact');
    mentions(expect, message, ['limit'], 'the error names the Contact limit');
    expect.equal((await done(expect, rest(h, OWNER, 'Acme'), C.ContactList, { limit: 1 }, 'counting again')).count, limit, 'nothing is written');
  },
} satisfies Bindings;
