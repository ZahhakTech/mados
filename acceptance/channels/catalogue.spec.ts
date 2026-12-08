// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_CHANNEL_TOOLS, castAccount } from '../_support/channels.ts';
import type { z } from '../contracts/shared.ts';
import { USER, without } from '../_support/messaging.ts';
import { BIRCH_ADMIN, call, done, forbidden, mentions, refused, rest, withRole } from '../_support/steps.ts';
import { CH, TG } from './helpers.ts';

type ChannelInfo = z.output<typeof CH.ChannelInfo>;

const LAUNCH = ['sms', 'email', 'whatsapp', 'facebook', 'instagram', 'telegram', 'tiktok', 'live-chat'] as const;

async function list(h: Harness, expect: Expect, who = USER, subAccount = 'Acme'): Promise<ChannelInfo[]> {
  return (await done(expect, rest(h, who, subAccount), CH.ChannelList, {}, 'listing the Channels')).channels;
}

function one(expect: Expect, channels: readonly ChannelInfo[], channel: string): ChannelInfo {
  const found = channels.find((c) => c.channel === channel);
  expect.ok(found !== undefined, `the list shows ${channel}`);
  return found as ChannelInfo;
}

export const uses: BindingFile['uses'] = {
  'channels.catalogue.ac1': ['channels.list', ...CAST_CHANNEL_TOOLS],
  'channels.catalogue.ac2': ['channels.list'],
  'channels.catalogue.ac3': ['channels.list'],
  'channels.catalogue.ac4': ['channels.list'],
  'channels.catalogue.ac5': ['channels.list'],
  'channels.catalogue.ac6': ['channels.list'],
  'channels.catalogue.ac7': ['channels.list', ...CAST_CHANNEL_TOOLS],
};

export default {
  'channels.catalogue.ac1': async ({ h, expect }) => {
    await castAccount(h, expect, TG);
    const channels = await list(h, expect);
    for (const channel of LAUNCH) {
      const c = one(expect, channels, channel);
      expect.equal(c.tier, 'built-in', `${channel} is built in`);
      expect.ok(c.abilities.includes('text'), `${channel} says it can send text`);
    }
    expect.ok(one(expect, channels, 'whatsapp').abilities.includes('templates'), 'WhatsApp says it sends approved templates');
    expect.ok(one(expect, channels, 'facebook').abilities.includes('comments'), 'Messenger says it answers comments');
    expect.equal(one(expect, channels, 'telegram').connectedAccounts, 1, 'Telegram shows one connected Channel account');
  },

  'channels.catalogue.ac2': async ({ h, expect }) => {
    const channels = await list(h, expect);
    const tiktok = one(expect, channels, 'tiktok');
    for (const place of ['GB', 'EEA', 'CH']) expect.ok(tiktok.unavailableIn.includes(place), `TikTok says it is not offered in ${place}`);
    expect.ok(tiktok.replyWindowHours !== null, 'TikTok has a reply window');
    mentions(expect, tiktok.rules, ['window'], 'TikTok says replies must go within its window');
    const whatsapp = one(expect, channels, 'whatsapp');
    expect.equal(whatsapp.replyWindowHours, 24, 'WhatsApp free-form replies go within 24 hours');
    mentions(expect, whatsapp.rules, ['24', 'template'], 'WhatsApp says approved templates go after the window');
    expect.equal(whatsapp.unavailableIn, [], 'WhatsApp is offered everywhere');
  },

  'channels.catalogue.ac3': async ({ h, expect }) => {
    const channels = await list(h, expect);
    const telegram = one(expect, channels, 'telegram');
    const instagram = one(expect, channels, 'instagram');
    expect.ok(telegram.personWritesFirst, 'Telegram says the person must write first');
    expect.ok(instagram.personWritesFirst, 'Instagram says the person must write first');
    mentions(expect, instagram.rules, ['first'], 'Instagram says the business cannot start a conversation');
    expect.ok(!one(expect, channels, 'sms').personWritesFirst, 'SMS lets the business write first');
  },

  'channels.catalogue.ac4': async ({ h, expect }) => {
    await withRole(h, USER, without('conversations', ['view', 'edit', 'delete', 'export', 'send']), async () => {
      forbidden(expect, await call(rest(h, USER), CH.ChannelList, {}), 'listing the Channels without view in Conversations');
    });
  },

  'channels.catalogue.ac5': async ({ h, expect }) => {
    const text = refused(expect, await call(rest(h, USER), CH.ChannelList, { channel: 'linkedin' }), 'invalid_input', "asking for the Channel 'linkedin'", 'channel');
    mentions(expect, text, ['channel'], 'the error says it is not a Channel here');
  },

  'channels.catalogue.ac6': async ({ h, expect }) => {
    const theirs = await list(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme', tools: ['channels.list', 'conversations.list', 'conversations.get'] });
    const its = await done(expect, assistant.driver('mcp'), CH.ChannelList, {}, 'the assistant lists the Channels');
    const shape = (cs: readonly ChannelInfo[]) => cs.map((c) => [c.channel, c.abilities, c.replyWindowHours, c.personWritesFirst, c.unavailableIn]).sort();
    expect.equal(shape(its.channels), shape(theirs), 'the assistant gets the same Channels, abilities and reply windows the User sees');
  },

  'channels.catalogue.ac7': async ({ h, expect }) => {
    await castAccount(h, expect, TG);
    const telegram = one(expect, await list(h, expect, BIRCH_ADMIN, 'Birch'), 'telegram');
    expect.equal(telegram.connectedAccounts, 0, 'Telegram shows no connected Channel account in Birch');
  },
} satisfies Bindings;

