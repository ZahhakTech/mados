// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_SENDER, E, LOG_TOOLS, SENDER_TOOLS, recordOf, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { V, type Message } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, C, ada, bob, call, cast, done, forbidden, loggedBy, mentions, poll, refused, rest, ident } from '../_support/steps.ts';

type Suppression = { id: string; scope: string; reason: string; bounceKind: string | null; at: string; clearedAt: string | null; expired: boolean };

async function email(h: Harness, expect: Expect, contactId: string, who = ADMIN, subAccount = 'Acme'): Promise<Message> {
  await sender(h, expect);
  return done(expect, rest(h, who, subAccount), V.Send, { contactId, channel: 'email', ...(subAccount === 'Acme' ? { from: CAST_SENDER } : {}), subject: `Hello ${Date.now()}`, body: 'Hello' }, `${who} emails the Contact`);
}

async function report(h: Harness, expect: Expect, contactId: string, address: string, event: 'bounced' | 'complained', bounce?: 'mailbox-does-not-exist' | 'permanent-other' | 'temporary') {
  const sent = await email(h, expect, contactId);
  const record = await recordOf(h, expect, address, sent.id);
  if (!record.providerId) throw new Error('the email has no provider id');
  await fake(h, 'email').report(record.providerId, event, bounce ? { bounce } : {});
  return record;
}

async function suppressions(h: Harness, expect: Expect, filter: { address?: string; contactId?: string }, who = ADMIN, subAccount = 'Acme'): Promise<Suppression[]> {
  return (await done(expect, rest(h, who, subAccount), E.SuppressionList, { ...filter, limit: 200 }, 'listing suppressions')).suppressions.filter((s) => s.clearedAt === null && !s.expired);
}

async function waitSuppressed(h: Harness, expect: Expect, address: string, match: (s: Suppression) => boolean): Promise<Suppression> {
  return poll(async () => (await suppressions(h, expect, { address })).find(match) ?? null, `a suppression on ${address}`);
}

async function acmeBounce(h: Harness, expect: Expect) {
  const a = await ada(h, expect);
  const found = (await suppressions(h, expect, { address: ident(h, 'ada@example.com') })).find((s) => s.reason === 'bounce' && s.scope === 'sending-business');
  if (found) return { a, s: found };
  await report(h, expect, a.id, ident(h, 'ada@example.com'), 'bounced', 'permanent-other');
  return { a, s: await waitSuppressed(h, expect, ident(h, 'ada@example.com'), (s) => s.reason === 'bounce' && s.scope === 'sending-business') };
}

async function complaint(h: Harness, expect: Expect) {
  const found = (await suppressions(h, expect, { address: ident(h, 'cy@example.com') })).find((s) => s.reason === 'complaint');
  if (found) return found;
  const cy = await cast(h, expect, 'Cy');
  await report(h, expect, cy.id, ident(h, 'cy@example.com'), 'complained');
  return waitSuppressed(h, expect, ident(h, 'cy@example.com'), (s) => s.reason === 'complaint');
}

const SEND = [...SENDER_TOOLS, ...LOG_TOOLS, 'contacts.create', 'conversations.send'];

export const uses: BindingFile['uses'] = {
  'email.suppression.ac1': [...SEND],
  'email.suppression.ac2': [...SEND],
  'email.suppression.ac3': [...SEND],
  'email.suppression.ac4': [...SEND],
  'email.suppression.ac5': [...SEND],
  'email.suppression.ac6': [...SEND],
  'email.suppression.ac7': [...SEND, 'email-logs.get'],
};

export default {
  'email.suppression.ac1': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await report(h, expect, b.id, ident(h, 'bob@example.com'), 'bounced', 'mailbox-does-not-exist');
    const s = await waitSuppressed(h, expect, ident(h, 'bob@example.com'), (x) => x.bounceKind === 'mailbox-does-not-exist');
    expect.equal(s.scope, 'platform', 'a mailbox that does not exist is suppressed for every Sub-account');
    const acme = await email(h, expect, b.id);
    expect.equal(acme.status, 'blocked', "Acme's email to Bob is skipped");
    mentions(expect, acme.statusDetail ?? '', ['bounce'], 'with the reason');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await done(expect, birch, C.ContactCreate, { firstName: 'Bob', email: ident(h, 'bob@example.com') }, "Birch's own Contact with bob@example.com");
    const fromBirch = await email(h, expect, theirs.id, BIRCH_ADMIN, 'Birch');
    expect.equal(fromBirch.status, 'blocked', "Birch's email is skipped too");
    mentions(expect, fromBirch.statusDetail ?? '', ['bounce'], 'with the reason');
    const onPage = await suppressions(h, expect, { contactId: b.id });
    expect.ok(onPage.some((x) => x.bounceKind === 'mailbox-does-not-exist' && x.at.length > 0), "Bob's page in Acme shows the bounce and its date");
  },
  'email.suppression.ac2': async ({ h, expect }) => {
    const s = await complaint(h, expect);
    expect.equal(s.scope, 'sending-business', "the complaint stays with Acme's Sending business");
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await done(expect, birch, C.ContactCreate, { firstName: 'Cy', email: ident(h, 'cy@example.com') }, 'a Birch Contact with cy@example.com');
    const sent = await email(h, expect, theirs.id, BIRCH_ADMIN, 'Birch');
    expect.ok(sent.status !== 'blocked', `Birch's email goes (${sent.statusDetail ?? ''})`);
  },
  'email.suppression.ac3': async ({ h, expect }) => {
    const b = await bob(h, expect);
    if (!(await suppressions(h, expect, { address: ident(h, 'bob@example.com') })).some((x) => x.bounceKind === 'mailbox-does-not-exist')) {
      await report(h, expect, b.id, ident(h, 'bob@example.com'), 'bounced', 'mailbox-does-not-exist');
      await waitSuppressed(h, expect, ident(h, 'bob@example.com'), (x) => x.bounceKind === 'mailbox-does-not-exist');
    }
    if (!h.engine) throw new Error('the harness has no clock to move');
    await h.engine.advance(366 * 86_400_000);
    const sent = await email(h, expect, b.id);
    expect.ok(sent.status !== 'blocked', `Acme's email to Bob goes (${sent.status}: ${sent.statusDetail ?? ''})`);
    const all = (await done(expect, rest(h, ADMIN), E.SuppressionList, { address: ident(h, 'bob@example.com'), limit: 200 }, 'listing suppressions')).suppressions;
    expect.ok(all.some((x) => x.bounceKind === 'mailbox-does-not-exist' && x.expired), 'the old bounce shows as expired');
  },
  'email.suppression.ac4': async ({ h, expect }) => {
    const { s } = await acmeBounce(h, expect);
    forbidden(expect, await call(rest(h, 'Sam'), E.SuppressionClear, { id: s.id }), 'a User without manage settings in Email clears it');
    expect.ok((await suppressions(h, expect, { address: ident(h, 'ada@example.com') })).some((x) => x.id === s.id), 'the address stays suppressed');
  },
  'email.suppression.ac5': async ({ h, expect }) => {
    const s = await complaint(h, expect);
    const message = refused(expect, await call(rest(h, ADMIN), E.SuppressionClear, { id: s.id }), 'invalid_input', 'the Admin clears the complaint', 'id');
    mentions(expect, message, ['complaint'], 'it says complaints cannot be cleared');
  },
  'email.suppression.ac6': async ({ h, expect }) => {
    const { a, s } = await acmeBounce(h, expect);
    const cleared = await done(expect, rest(h, ADMIN), E.SuppressionClear, { id: s.id }, 'the Admin clears the bounce');
    expect.ok(cleared.clearedAt !== null, 'it is cleared');
    await loggedBy(h, expect, s.id, ADMIN, 'clearing the bounce');
    expect.ok((await email(h, expect, a.id)).status !== 'blocked', 'Acme can email Ada again');
  },
  'email.suppression.ac7': async ({ h, expect }) => {
    const address = `ada.temp.${Date.now()}@example.com`;
    const a = await ada(h, expect, { email: address });
    const record = await report(h, expect, a.id, address, 'bounced', 'temporary');
    const before = fake(h, 'email').sent.filter((m) => m.to.includes(address)).length;
    const shown = await poll(async () => {
      const r = await done(expect, rest(h, ADMIN), E.LogGet, { id: record.id }, 'reading the email');
      return r.bounce ? r : null;
    }, 'the bounce on the email');
    expect.equal(shown.bounce?.kind, 'temporary', "the temporary bounce is recorded on Ada's email");
    expect.equal(await suppressions(h, expect, { address }), [], 'nothing is suppressed');
    expect.equal(fake(h, 'email').sent.filter((m) => m.to.includes(address)).length, before, 'and we do not resend the email');
  },
} satisfies Bindings;
