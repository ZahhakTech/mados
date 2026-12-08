// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake, since } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, USER, channelAccount, without } from '../_support/messaging.ts';
import { ADDRESS, ATTENTION, P, bareNumber, carrierCall, lastBy, logCount } from '../_support/phone.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, ada, call, done, forbidden, mentions, poll, refused, rest, userId, withRole } from '../_support/steps.ts';
import { withEmptyWallet } from '../_support/wallet.ts';

const ACCOUNT_ADMIN = 'Admin of Harbor';
const NO_MOBILE = 'acts in the mobile app, and the harness has no mobile session or phone dialer yet';
const BUY = ['wallet.topups.create', 'phone-numbers.buy'];

async function contacts(h: Harness, expect: Expect): Promise<void> {
  await done(expect, rest(h, ACCOUNT_ADMIN, null), P.EmergencyContactsSet, { userIds: [userId(h, USER), userId(h, OWNER)] }, 'choosing the 911 email contacts');
}

async function emergencyAddressOf(h: Harness, expect: Expect, id: string) {
  const list = await done(expect, rest(h, ADMIN), P.NumberList, {}, "listing Acme's numbers");
  const found = list.numbers.find((n) => n.id === id);
  if (!found) throw new Error(`the number ${id} is not in Acme's list`);
  return found.emergencyAddress;
}

async function dial911(h: Harness, expect: Expect, d = rest(h, USER)) {
  const main = await channelAccount(h, expect, 'Acme main number');
  const placed = await done(expect, d, P.CallStart, { to: '911', channelAccountId: main.id }, 'dialling 911 from the softphone');
  expect.equal(placed.emergency, true, 'the call is an emergency call');
  const carried = await carrierCall(h, (c) => c.to === '911', 'the 911 call at the carrier');
  return { placed, carried: fake(h, 'voice').calls.find((c) => c.id === carried.id) };
}

export const uses: BindingFile['uses'] = {
  'phone.emergency.address.ac1': BUY,
  'phone.emergency.address.ac2': [...BUY, 'phone-numbers.list'],
  'phone.emergency.address.ac3': [...ACCOUNT_TOOLS],
  'phone.emergency.address.ac5': [...BUY, 'calls.start', 'contacts.create', 'phone-numbers.list'],
  'phone.emergency.address.ac6': [...ACCOUNT_TOOLS],
  'phone.emergency.call.ac1': [...ACCOUNT_TOOLS, 'emergency-contacts.set'],
  'phone.emergency.call.ac2': [...ACCOUNT_TOOLS],
  'phone.emergency.call.ac3': [...ACCOUNT_TOOLS],
  'phone.emergency.call.ac4': [...ACCOUNT_TOOLS],
  'phone.emergency.call.ac5': [...ACCOUNT_TOOLS, 'emergency-contacts.set', ...ATTENTION],
};

export const pending: BindingFile['pending'] = {
  'phone.emergency.call.ac6': NO_MOBILE,
};


export default {
  'phone.emergency.address.ac1': async ({ h, expect }) => {
    const bought = await bareNumber(h, expect, ['sms', 'voice']);
    const saved = await done(expect, rest(h, ADMIN), P.EmergencyAddressSet, { id: bought.id, address: ADDRESS }, 'saving the business address as its emergency address');
    expect.equal(saved.emergencyAddress?.status, 'approved', 'the fake carrier accepts it');
    expect.equal(saved.emergencyAddress?.address, ADDRESS, "it is the number's emergency address");
    expect.equal(saved.canCall, true, 'the number can place calls');
  },
  'phone.emergency.address.ac2': async ({ h, expect }) => {
    const bought = await bareNumber(h, expect, ['sms', 'voice']);
    fake(h, 'carrier').rejectAddressNext('The street address could not be found.');
    const message = refused(expect, await call(rest(h, ADMIN), P.EmergencyAddressSet, { id: bought.id, address: { ...ADDRESS, lines: ['999 Nowhere Road'] } }), 'invalid_input', 'an address the carrier cannot validate', 'address');
    mentions(expect, message, ['could not be found'], "the error gives the carrier's reason");
    expect.equal(await emergencyAddressOf(h, expect, bought.id), null, 'the number keeps no emergency address');
  },
  'phone.emergency.address.ac3': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    const lines = await logCount(h, main.id);
    forbidden(expect, await call(rest(h, USER), P.EmergencyAddressSet, { id: main.id, address: { ...ADDRESS, lines: ['2 Other Street'] } }), 'a User changes the emergency address');
    expect.equal(await logCount(h, main.id), lines, 'the address is unchanged');
  },
  'phone.emergency.address.ac4': async ({ h, expect }) => {
    const saved = await done(expect, rest(h, ACCOUNT_ADMIN, null), P.EmergencyContactsSet, { userIds: [userId(h, USER), userId(h, OWNER)] }, 'choosing Sam and the Owner');
    expect.equal(new Set(saved.userIds), new Set([userId(h, USER), userId(h, OWNER)]), 'both are saved');
    expect.equal(await lastBy(h, 'emergency-contacts.set'), { kind: 'user', id: userId(h, ACCOUNT_ADMIN) }, 'the Activity log names the Admin');
  },
  'phone.emergency.address.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const bare = await bareNumber(h, expect, ['sms', 'voice']);
    const mark = fake(h, 'voice').calls.length;
    await done(expect, rest(h, USER), P.CallStart, { contactId: a.id, channelAccountId: bare.id }, 'Sam calls Ada from a number with no emergency address');
    expect.equal(since(fake(h, 'voice').calls, mark).length, 1, 'the call is placed');
    expect.equal(await emergencyAddressOf(h, expect, bare.id), null, 'and the number still has no emergency address');
  },
  'phone.emergency.address.ac6': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), P.EmergencyAddressSet, { id: main.id, address: ADDRESS }), 'not_found', "the Admin of Birch reaches Acme main number's emergency address by id");
  },

  'phone.emergency.call.ac1': async ({ h, expect }) => {
    await contacts(h, expect);
    const mark = h.fakes.email.sent.length;
    const { carried } = await dial911(h, expect);
    expect.ok(carried && carried.from === '+12025550100' && carried.emergency && JSON.stringify(carried.emergencyAddress).includes('1 Main Street'), 'the fake carrier receives a 911 call from Acme main number with its address');
    const mails = since(h.fakes.email.sent, mark).filter((m) => /\b911\b/.test(m.subject ?? ''));
    for (const who of [USER, OWNER]) {
      const mail = mails.find((m) => m.to.includes(h.world.user(who).email));
      expect.ok(mail, `${who} gets an email about the 911 call`);
      const text = `${mail?.subject ?? ''} ${mail?.text ?? ''} ${mail?.html ?? ''}`;
      mentions(expect, text, ['+12025550100', 'Sam', '1 Main Street'], `${who}'s email names the number, Sam and the address`);
      expect.ok(/\d{1,2}:\d{2}/.test(text), `${who}'s email gives the time`);
    }
  },
  'phone.emergency.call.ac2': async ({ h, expect }) => {
    await withEmptyWallet(h, async () => {
      const { placed, carried } = await dial911(h, expect);
      expect.ok(placed.status !== 'blocked' && carried?.emergency === true, `the call goes through with Acme's Wallet empty, with no Wallet check: ${placed.status} ${placed.blockedReason ?? ''}`);
    });
  },
  'phone.emergency.call.ac3': async ({ h, expect }) => {
    await withRole(h, USER, without('conversations', ['send']), async () => {
      const { carried } = await dial911(h, expect);
      expect.ok(carried?.emergency, 'the call goes through, because no Role setting blocks 911');
    });
  },
  'phone.emergency.call.ac4': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    const mark = fake(h, 'voice').calls.length;
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    forbidden(expect, await call(assistant, P.CallStart, { to: '911', channelAccountId: main.id }), 'an assistant starts a call to 911');
    expect.ok(!since(fake(h, 'voice').calls, mark).some((c) => c.to === '911'), 'no 911 call is placed');
  },
  'phone.emergency.call.ac5': async ({ h, expect }) => {
    await contacts(h, expect);
    h.fakes.email.failNext({ code: 'unavailable', message: 'The email provider is down.' });
    const { carried } = await dial911(h, expect);
    expect.ok(carried?.emergency, 'the call goes through unaffected');
    const says = (text: string) => text.includes('911') && text.includes('email');
    let last = '';
    await poll(async () => {
      last = JSON.stringify(expect.done(await rest(h, ACCOUNT_ADMIN, null).call('needs-attention.list', { wholeAccount: true }), 'reading Needs attention')).toLowerCase();
      return says(last) ? true : null;
    }, 'Needs attention to name the 911 email', 15_000).catch(() => undefined);
    expect.ok(says(last), `Needs attention says the 911 email could not be sent: ${last.slice(0, 600)}`);
  },
} satisfies Bindings;
