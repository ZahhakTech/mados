// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, USER, V, channelAccount, sms, smsTo, without } from '../_support/messaging.ts';
import { P, READ_MONEY, charged, wallet } from '../_support/phone.ts';
import { ADMIN, C, OWNER, bob, call, cast, done, forbidden, mentions, refused, rest, withRole, ident } from '../_support/steps.ts';
import { z } from '../contracts/shared.ts';

async function lookupOf(h: Harness, expect: Expect, contactId: string, phone: string) {
  const contact = await done(expect, rest(h, USER), C.ContactGet, { id: contactId }, 'reading the Contact');
  const phones = z.array(P.PhoneOnContact).safeParse(contact.phones);
  if (!phones.success) throw new Error(`contacts.get gives no lookup on its phones: ${phones.error.message.slice(0, 300)}`);
  return phones.data.find((p) => p.value === phone)?.lookup ?? null;
}

function lookups(h: Harness, phone: string): number {
  return fake(h, 'carrier').lookups.filter((l) => l.phone === phone).length;
}

const TOOLS = [...ACCOUNT_TOOLS, 'contacts.create', 'conversations.send'];

export const uses: BindingFile['uses'] = {
  'phone.number.lookup.ac1': [...TOOLS, ...READ_MONEY],
  'phone.number.lookup.ac2': TOOLS,
  'phone.number.lookup.ac3': TOOLS,
  'phone.number.lookup.ac4': ['contacts.create'],
  'phone.number.lookup.ac5': [...TOOLS, 'contacts.create', 'phone-settings.update'],
};

export default {
  'phone.number.lookup.ac1': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    fake(h, 'carrier').lineType(ident(h, '+12025550199'), 'mobile', 'Fake Mobile');
    const before = await wallet(h, expect);
    const count = lookups(h, ident(h, '+12025550199'));
    const mark = h.fakes.sms.sent.length;
    await sms(h, expect, b.id, 'Hello Bob');
    expect.equal(lookups(h, ident(h, '+12025550199')), count + 1, 'the lookup runs first');
    await charged(h, expect, before, 'the lookup to be charged');
    const found = await lookupOf(h, expect, b.id, ident(h, '+12025550199'));
    expect.ok(found?.lineType === 'mobile' && found.carrier === 'Fake Mobile', "Bob's phone shows mobile with its carrier");
    expect.equal(smsTo(h, mark, ident(h, '+12025550199')).length, 1, 'the text goes');
  },
  'phone.number.lookup.ac2': async ({ h, expect }) => {
    const cy = await cast(h, expect, 'Cy', { phone: '+12025550170' });
    const main = await channelAccount(h, expect, 'Acme main number');
    fake(h, 'carrier').lineType('+12025550170', 'landline');
    const mark = h.fakes.sms.sent.length;
    const message = refused(expect, await call(rest(h, USER), V.Send, { contactId: cy.id, channel: 'sms', channelAccountId: main.id, body: 'Hi Cy' }), 'invalid_input', 'texting a landline', 'to');
    mentions(expect, message, ['landline'], 'the error says the number is a landline');
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing is sent, so no text is charged');
  },
  'phone.number.lookup.ac3': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await sms(h, expect, b.id, 'First text');
    const count = lookups(h, ident(h, '+12025550199'));
    const mark = h.fakes.sms.sent.length;
    await sms(h, expect, b.id, 'Second text');
    expect.equal(lookups(h, ident(h, '+12025550199')), count, 'no new lookup runs or is charged');
    expect.equal(smsTo(h, mark, ident(h, '+12025550199')).length, 1, 'the text goes');
  },
  'phone.number.lookup.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const count = lookups(h, ident(h, '+12025550199'));
    await withRole(h, USER, without('contacts', ['edit']), async () => {
      forbidden(expect, await call(rest(h, USER), P.LookupRun, { contactId: b.id }), 'a lookup without edit in Contacts');
    });
    expect.equal(lookups(h, ident(h, '+12025550199')), count, 'nothing is charged');
  },
  'phone.number.lookup.ac5': async ({ h, expect }) => {
    await done(expect, rest(h, ADMIN), P.SettingsUpdate, { automaticLookups: false }, 'turning automatic lookups off');
    try {
      const fresh = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Morgan', phone: '+12025550171' }, 'adding a Contact whose phone was never looked up');
      const count = lookups(h, '+12025550171');
      const mark = h.fakes.sms.sent.length;
      await sms(h, expect, fresh.id, 'Hello Morgan');
      expect.equal(lookups(h, '+12025550171'), count, 'no lookup runs');
      expect.equal(smsTo(h, mark, '+12025550171').length, 1, 'the text goes');
      expect.equal(await lookupOf(h, expect, fresh.id, '+12025550171'), null, 'the phone shows as not checked');
    } finally {
      await done(expect, rest(h, ADMIN), P.SettingsUpdate, { automaticLookups: true }, 'turning automatic lookups back on');
    }
  },
} satisfies Bindings;
