// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, USER, channelAccount } from '../_support/messaging.ts';
import { P, callOut } from '../_support/phone.ts';
import { ADMIN, BIRCH_ADMIN, ada, call, done, forbidden, mentions, refused, rest } from '../_support/steps.ts';

async function withLocalPresence<T>(h: Harness, expect: Expect, fn: () => Promise<T>): Promise<T> {
  await channelAccount(h, expect, 'Acme main number');
  await channelAccount(h, expect, 'Acme sales number');
  await done(expect, rest(h, ADMIN), P.SettingsUpdate, { localPresence: true }, 'turning local presence on');
  try {
    return await fn();
  } finally {
    await done(expect, rest(h, ADMIN), P.SettingsUpdate, { localPresence: false }, 'turning local presence off again');
  }
}

async function shown(h: Harness, expect: Expect, input: Parameters<typeof callOut>[2]): Promise<string> {
  const { carrierId } = await callOut(h, expect, input, 'Sam calls');
  if (!carrierId) throw new Error('the call was blocked');
  const from = fake(h, 'voice').calls.find((c) => c.id === carrierId)?.from ?? '';
  await fake(h, 'voice').hangup(carrierId);
  return from;
}

const TOOLS = [...ACCOUNT_TOOLS, 'contacts.create', 'phone-numbers.assign'];

export const uses: BindingFile['uses'] = {
  'phone.local-presence.ac1': TOOLS,
  'phone.local-presence.ac2': TOOLS,
  'phone.local-presence.ac3': TOOLS,
  'phone.local-presence.ac4': ACCOUNT_TOOLS,
};

export default {
  'phone.local-presence.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withLocalPresence(h, expect, async () => {
      expect.equal(await shown(h, expect, { contactId: a.id }), '+12025550100', 'the call to +12025550143 goes from Acme main number, area code 202');
    });
  },
  'phone.local-presence.ac2': async ({ h, expect }) => {
    await withLocalPresence(h, expect, async () => {
      expect.equal(await shown(h, expect, { to: '+13125550177' }), '+13125550100', 'the call to +13125550177 goes from Acme sales number, area code 312');
    });
  },
  'phone.local-presence.ac3': async ({ h, expect }) => {
    await withLocalPresence(h, expect, async () => {
      const main = await channelAccount(h, expect, 'Acme main number');
      await done(expect, rest(h, ADMIN), P.NumberAssign, { id: main.id, default: true }, 'making Acme main number the default');
      expect.equal(await shown(h, expect, { to: '+14155550177' }), '+12025550100', 'the call to +14155550177 goes from the default, Acme main number');
    });
  },
  'phone.local-presence.ac4': async ({ h, expect }) => {
    await channelAccount(h, expect, 'Birch main number');
    const message = refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), P.SettingsUpdate, { localPresence: true }), 'invalid_input', 'local presence with one voice number', 'localPresence');
    mentions(expect, message, ['two'], 'the error says it needs at least two voice numbers');
  },
  'phone.local-presence.ac5': async ({ h, expect }) => {
    forbidden(expect, await call(rest(h, USER), P.SettingsUpdate, { localPresence: true }), 'a User turns local presence on');
  },
} satisfies Bindings;
