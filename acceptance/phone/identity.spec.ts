// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, USER, V, channelAccount } from '../_support/messaging.ts';
import { P, callOut } from '../_support/phone.ts';
import { ADMIN, ada, call, done, forbidden, mentions, refused, rest } from '../_support/steps.ts';

const OFFICE = '+12025550155';
const verified = new WeakMap<Harness, string>();

async function startKeypad(h: Harness, expect: Expect, number: string, what: string) {
  fake(h, 'carrier').keypad(number);
  const started = await done(expect, rest(h, USER), P.VerifiedCreate, { number }, what);
  expect.equal(started.flow, 'keypad', 'the code goes on the keypad');
  expect.equal(started.status, 'pending', 'pending until the carrier reports');
  expect.ok(started.code !== null && /^\d{4,10}$/.test(started.code), `the app shows the code to type (${started.code ?? 'none'})`);
  return { id: started.id, code: started.code ?? '' };
}

async function listed(h: Harness, expect: Expect, id: string) {
  const list = await done(expect, rest(h, USER), P.VerifiedList, {}, 'listing the verified numbers');
  const found = list.verifiedNumbers.find((v) => v.id === id);
  expect.ok(found !== undefined, 'the number is listed');
  return found;
}

async function office(h: Harness, expect: Expect): Promise<string> {
  const known = verified.get(h);
  if (known) return known;
  const started = await startKeypad(h, expect, OFFICE, 'Sam starts verifying his office line');
  const report = await fake(h, 'carrier').type(OFFICE, started.code);
  expect.ok(report.status >= 200 && report.status < 300, `the carrier's report is taken (${report.status})`);
  expect.equal((await listed(h, expect, started.id))?.status, 'verified', "the carrier's report marks the office line verified");
  verified.set(h, started.id);
  return started.id;
}

export const uses: BindingFile['uses'] = {
  'phone.outbound-identity.ac1': [...ACCOUNT_TOOLS, 'contacts.create', 'calls.start'],
  'phone.outbound-identity.ac2': [...ACCOUNT_TOOLS, 'contacts.create', 'calls.start', 'verified-numbers.list'],
  'phone.outbound-identity.ac3': ['verified-numbers.list'],
  'phone.outbound-identity.ac4': [...ACCOUNT_TOOLS, 'contacts.create', 'conversations.send', 'verified-numbers.list'],
  'phone.outbound-identity.ac5': ACCOUNT_TOOLS,
  'phone.outbound-identity.ac6': ACCOUNT_TOOLS,
};

export default {
  'phone.outbound-identity.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    const named = await done(expect, rest(h, ADMIN), P.DisplayNameSet, { id: main.id, name: 'Acme Plumbing' }, "registering 'Acme Plumbing'");
    expect.equal(named.displayName, { name: 'Acme Plumbing', status: 'pending' }, 'it shows as pending');
    await fake(h, 'carrier').decide('display-name', 'approved', { subject: 'Acme Plumbing' });
    const { carrierId } = await callOut(h, expect, { contactId: a.id, channelAccountId: main.id }, 'Sam calls Ada');
    expect.equal(fake(h, 'voice').calls.find((c) => c.id === carrierId)?.callerName, 'Acme Plumbing', 'once active, outbound calls carry the name');
  },
  'phone.outbound-identity.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const id = await office(h, expect);
    const { carrierId } = await callOut(h, expect, { contactId: a.id, verifiedNumberId: id }, 'Sam calls Ada showing his office line');
    expect.equal(fake(h, 'voice').calls.find((c) => c.id === carrierId)?.from, OFFICE, "Ada's phone shows +12025550155");
  },
  'phone.outbound-identity.ac3': async ({ h, expect }) => {
    const line = '+12025550156';
    const started = await startKeypad(h, expect, line, 'Sam starts verifying a line');
    const wrong = started.code === '000000' ? '111111' : '000000';
    const report = await fake(h, 'carrier').type(line, wrong);
    expect.ok(report.status >= 200 && report.status < 300, `the carrier's report is taken (${report.status})`);
    const after = await listed(h, expect, started.id);
    expect.equal(after?.status, 'failed', "the carrier's report marks the number failed: it is not verified");
    expect.ok((after?.reason ?? '').length > 0, `it says why (${after?.reason ?? 'no reason'})`);
    const again = await startKeypad(h, expect, line, 'Sam starts again');
    expect.equal(again.id, started.id, 'the same number is verified again, not a second one');
    expect.ok(again.code !== started.code, 'starting again gives a new code');
  },
  'phone.outbound-identity.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const id = await office(h, expect);
    const mark = h.fakes.sms.sent.length;
    const message = refused(expect, await call(rest(h, USER), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: id, body: 'Hi Ada' }), 'invalid_input', 'texting from a verified number', 'channelAccountId');
    mentions(expect, message, ['call'], 'the error says a verified number is shown on calls only');
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing is sent');
  },
  'phone.outbound-identity.ac5': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    forbidden(expect, await call(rest(h, USER), P.DisplayNameSet, { id: main.id, name: 'Acme Plumbing' }), 'a User registers a business name');
  },
  'phone.outbound-identity.ac6': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    const message = refused(expect, await call(rest(h, ADMIN), P.DisplayNameSet, { id: main.id, name: 'Acme Plumbing and Heating' }), 'invalid_input', 'a name longer than 15 characters', 'name');
    mentions(expect, message, ['15'], 'the error names the 15-character limit');
  },
} satisfies Bindings;
