// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as PL from '../contracts/platform.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, USER, V, waitFor } from '../_support/messaging.ts';
import { ATTENTION, attention } from '../_support/phone.ts';
import { person } from '../conversations/people.ts';
import { ADMIN, R, approvalOf, call, done, mentions, refused, rest, userId } from '../_support/steps.ts';

const WORDING = 'own-phone-carrier-v1';
const OWN = ['+12025550190', '+12025550191'];

function connect(d: Driver, provider: 'twilio' | 'telnyx', keys: Record<string, string>) {
  return call(d, PL.OwnProviderConnect, { kind: 'phone', provider, keys, accepted: { wordingVersion: WORDING } });
}

const connections = new WeakMap<Harness, { id: string; data: unknown }>();

async function twilio(h: Harness, expect: Expect): Promise<{ id: string; data: unknown }> {
  const known = connections.get(h);
  if (known) return known;
  const data = expect.done<{ id: string }>(await connect(rest(h, ADMIN), 'twilio', fake(h, 'carrier').ownAccount('twilio', OWN)), "connecting Acme's own Twilio account");
  const found = { id: data.id, data };
  connections.set(h, found);
  return found;
}

async function accounts(h: Harness, expect: Expect) {
  return (await done(expect, rest(h, ADMIN), V.ChannelAccountList, {}, 'listing Channel accounts')).channelAccounts;
}

export const uses: BindingFile['uses'] = {
  'phone.own-carrier.ac1': ['channel-accounts.list'],
  'phone.own-carrier.ac2': ['channel-accounts.list'],
  'phone.own-carrier.ac3': ['channel-accounts.list'],
  'phone.own-carrier.ac4': ['approvals.get', 'channel-accounts.list'],
  'phone.own-carrier.ac5': ['channel-accounts.list', ...ATTENTION, 'contacts.create', 'conversations.send'],
  'phone.own-carrier.ac6': [...ACCOUNT_TOOLS, 'contacts.create', 'conversations.send', 'conversations.list', 'conversations.messages.list'],
};

export default {
  'phone.own-carrier.ac1': async ({ h, expect }) => {
    const { data } = await twilio(h, expect);
    const own = (await accounts(h, expect)).filter((a) => OWN.includes(a.address ?? ''));
    expect.equal(own.length, 2, 'both numbers show as Channel accounts');
    const stored = JSON.stringify(data);
    expect.ok(OWN.every((n) => stored.includes(n)), "they are marked as Acme's own account");
    expect.ok(stored.includes(userId(h, ADMIN)) && stored.includes(WORDING) && /"(acceptedAt|at)":"\d{4}-/.test(stored), 'the acceptance is stored with the Admin, the time and the wording version');
  },
  'phone.own-carrier.ac2': async ({ h, expect }) => {
    const message = refused(expect, await connect(rest(h, ADMIN), 'twilio', { accountSid: 'AC0000', authToken: 'wrong' }), 'invalid_input', 'connecting with a wrong key');
    mentions(expect, message, ['rejected'], 'the error says the provider rejected the key');
    expect.ok(!(await accounts(h, expect)).some((a) => a.address === '+12025550192'), 'nothing is connected');
  },
  'phone.own-carrier.ac3': async ({ h, expect }) => {
    const keys = fake(h, 'carrier').ownAccount('twilio', ['+12025550193']);
    refused(expect, await connect(rest(h, USER), 'twilio', keys), 'forbidden', 'a User connects an own carrier');
    expect.ok(!(await accounts(h, expect)).some((a) => a.address === '+12025550193'), 'nothing is stored');
  },
  'phone.own-carrier.ac4': async ({ h, expect }) => {
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const keys = fake(h, 'carrier').ownAccount('telnyx', ['+12025550194']);
    const approvalId = approvalOf(expect, await connect(assistant, 'telnyx', keys), 'the assistant connects the Telnyx keys');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the connection waits for a person');
    expect.ok(!(await accounts(h, expect)).some((a) => a.address === '+12025550194'), 'nothing is stored until someone approves');
  },
  'phone.own-carrier.ac5': async ({ h, expect }) => {
    const a = await person(h, expect);
    const { id } = await twilio(h, expect);
    fake(h, 'carrier').suspend('twilio');
    try {
      const health = JSON.stringify(await done(expect, rest(h, ADMIN), PL.OwnProviderCheck, { id }, 'the health check runs')).toLowerCase();
      expect.ok(health.includes('suspend'), 'the check finds the account suspended');
      const text = await attention(h, expect, ADMIN);
      expect.ok(text.includes('suspend') && text.includes('reconnect'), 'Needs attention says the account is suspended, with the fixes');
      const from = (await accounts(h, expect)).find((x) => x.address === OWN[0]);
      if (!from) throw new Error('the own number is not a Channel account');
      const mark = h.fakes.sms.sent.length;
      const sent = await done(expect, rest(h, USER), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: from.id, body: 'Hello' }, 'texting from an own number');
      expect.ok(sent.status === 'blocked' || sent.status === 'failed', 'texts from its numbers stop');
      mentions(expect, sent.statusDetail ?? '', ['suspend'], 'with that reason');
      expect.equal(h.fakes.sms.sent.length, mark, 'nothing reaches Twilio');
    } finally {
      for (const own of h.fakes.carrier.ownAccounts) if (own.provider === 'twilio') own.suspended = false;
      await done(expect, rest(h, ADMIN), PL.OwnProviderCheck, { id }, 'the health check once Twilio lifts the suspension');
    }
  },
  'phone.own-carrier.ac6': async ({ h, expect }) => {
    const a = await person(h, expect);
    await twilio(h, expect);
    const from = (await accounts(h, expect)).find((x) => x.address === OWN[1]);
    if (!from) throw new Error('the own number is not a Channel account');
    await fake(h, 'sms').receive({ from: a.phone ?? '', to: OWN[1] ?? '', body: 'STOP' });
    await waitFor(h, expect, a.id, (m) => m.direction === 'inbound' && m.body === 'STOP', "Ada's STOP to reach her conversation");
    const mark = h.fakes.sms.sent.length;
    const sent = await done(expect, rest(h, USER), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: from.id, body: 'Our offer', purpose: 'marketing' }, 'texting Ada from the own number');
    expect.equal(sent.status, 'blocked', 'our consent check blocks it');
    expect.ok(!/suspend/i.test(sent.statusDetail ?? ''), `the consent check blocks it, not the account's suspension: ${sent.statusDetail ?? ''}`);
    expect.equal(h.fakes.sms.sent.length, mark, 'before Twilio receives anything');
  },
  'phone.own-carrier.ac7': async ({ h, expect }) => {
    const { id } = await twilio(h, expect);
    const health = JSON.stringify(await done(expect, rest(h, ADMIN), PL.OwnProviderCheck, { id }, 'opening the connection'));
    const keys = h.fakes.carrier.ownAccounts.flatMap((own) => Object.values(own.keys));
    expect.ok(keys.length > 0, 'the connected account has keys to hide');
    expect.ok(!health.includes('authToken') && !/(?<![0-9a-f])AC[0-9a-f]{32}(?![0-9a-f])/i.test(health) && !keys.some((key) => health.includes(key)), 'the keys are not shown');
    expect.ok(health.includes(userId(h, ADMIN)) && /\d{4}-\d{2}-\d{2}T/.test(health), 'only when and by whom they were saved');
  },
} satisfies Bindings;
