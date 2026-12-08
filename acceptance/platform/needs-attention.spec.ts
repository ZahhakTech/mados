// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, USER, about, attention, waits, without } from '../_support/platform.ts';
import { RECONNECT_TOOLS, castAccount, reconnect } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, V, asWritten, channelAccount } from '../_support/messaging.ts';
import { R, ada, call, done, many, poll } from '../_support/steps.ts';

const WHATSAPP = 'Acme WhatsApp';

async function revoked<T>(h: Harness, expect: Expect, fn: () => Promise<T>): Promise<T> {
  await castAccount(h, expect, WHATSAPP);
  await fake(h, 'whatsapp').revoke(WHATSAPP, 'The business removed the app');
  try {
    return await fn();
  } finally {
    await reconnect(h, expect, WHATSAPP);
  }
}

const disconnectedItems = async (h: Harness, expect: Expect, who = ADMIN, subAccount = 'Acme') =>
  about(await attention(h, expect, who, subAccount), ['whatsapp']).filter((i) => i.subAccountId === null || i.subAccountId === h.world.subAccount('Acme').id);

const TOOLS = [...RECONNECT_TOOLS, 'channel-accounts.list'];

export const uses: BindingFile['uses'] = {
  'platform.needs-attention.list.ac1': TOOLS,
  'platform.needs-attention.list.ac2': TOOLS,
  'platform.needs-attention.list.ac3': TOOLS,
  'platform.needs-attention.list.ac4': TOOLS,
  'platform.needs-attention.list.ac5': ['contacts.create', 'conversations.send', ...ACCOUNT_TOOLS],
  'platform.needs-attention.list.ac6': TOOLS,
  'platform.needs-attention.list.ac7': ['contacts.create', 'records.bulk.start'],
};

export default {
  'platform.needs-attention.list.ac1': async ({ h, expect }) => {
    await revoked(h, expect, async () => {
      const items = await poll(async () => {
        const found = await disconnectedItems(h, expect);
        return found.length ? found : null;
      }, 'an item about the WhatsApp account', 10_000);
      expect.equal(items.length, 1, 'one item says the account cannot send');
      expect.ok(/connect/i.test(items[0]!.fix.label), `with a button to reconnect, got ${items[0]!.fix.label}`);
    });
  },

  'platform.needs-attention.list.ac2': async ({ h, expect }) => {
    await revoked(h, expect, async () => {
      await poll(async () => ((await disconnectedItems(h, expect)).length ? true : null), 'the item', 10_000);
    });
    await poll(async () => ((await disconnectedItems(h, expect)).length === 0 ? true : null), 'the item gone once reconnected', 10_000);
  },

  'platform.needs-attention.list.ac3': async ({ h, expect }) => {
    await revoked(h, expect, async () => {
      await poll(async () => ((await disconnectedItems(h, expect)).length ? true : null), "the Admin's item", 10_000);
      await without(h, USER, 'conversations', ['manage-settings'], async () => {
        expect.equal((await disconnectedItems(h, expect, USER)).length, 0, 'the item is not shown to someone who cannot reconnect');
      });
    });
  },

  'platform.needs-attention.list.ac4': async ({ h, expect }) => {
    await revoked(h, expect, async () => {
      await poll(async () => ((await disconnectedItems(h, expect)).length ? true : null), "Acme's item", 10_000);
      const birch = await attention(h, expect, BIRCH_ADMIN, 'Birch');
      expect.ok(!birch.some((i) => i.subAccountId === h.world.subAccount('Acme').id) && about(birch, ['whatsapp']).length === 0, "Acme's item is not shown to Birch's Admin");
    });
  },

  'platform.needs-attention.list.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const number = await channelAccount(h, expect, 'Acme main number');
    h.fakes.sms.failNext({ code: 'temporarily_unavailable', message: 'Try again shortly' });
    await done(expect, h.as(USER, { subAccount: 'Acme' }).driver('rest'), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: number.id, body: 'Retried text' }, 'texting Ada');
    await poll(async () => (h.fakes.sms.sent.some((m) => asWritten(m.body, { first: true }) === 'Retried text') ? true : null), 'the text going out after a retry');
    const items = await attention(h, expect, ADMIN);
    expect.ok(!items.some((i) => JSON.stringify(i).includes(a.id) || /retr/i.test(`${i.title} ${i.detail}`)), 'nothing about the retried send appears');
  },

  'platform.needs-attention.list.ac6': async ({ h, expect }) => {
    await revoked(h, expect, async () => {
      fake(h, 'whatsapp').failNext({ code: 'access_denied', message: 'The business account is restricted' });
      const outcome = await call(h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest'), V.ChannelAccountConnect, { channel: 'whatsapp', name: WHATSAPP, credentials: { code: 'refused' } });
      expect.ok(!outcome.ok, 'the reconnect fails');
      const items = await poll(async () => {
        const found = about(await disconnectedItems(h, expect), ['restricted']);
        return found.length ? found : null;
      }, "the item giving the provider's reason", 10_000);
      expect.equal(items.length, 1, "the item stays and gives the provider's reason");
    });
  },

  'platform.needs-attention.list.ac7': async ({ h, expect }) => {
    const ids = await many(h, expect, 21);
    const id = waits(expect, await call(h.assistant(USER, { subAccount: 'Acme' }).driver('mcp'), R.BulkStart, { selection: { ids }, action: { type: 'delete' } }), 'an assistant asking to delete 21 Contacts');
    const items = (await attention(h, expect, ADMIN)).filter((i) => i.about?.id === id || JSON.stringify(i.fix.input ?? null).includes(id));
    expect.equal(items.length, 1, 'an item links to the waiting request');
  },
} satisfies Bindings;
